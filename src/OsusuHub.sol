// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title Osusu: a rotating savings circle that closes its own rounds
/// @notice In an osusu (ajo, esusu, adashe, susu) a small group agrees an amount and a round length. Every round
/// each member pays in and one member takes the whole pot, in an agreed order, until everyone has had a turn.
///
/// Base decides. Every rule lives in this contract and is checked here, from its own storage, at the moment a
/// round is closed: who has paid, whether the round is due, and who receives the pot. Reactive Network watches
/// this contract and asks it to close a round the moment the last member pays, or when the round's time is up.
/// Asking is all it can do. `closeRoundIfReady` has no access control, moves money only to the member whose turn
/// it is, and does nothing when the round is not ready. There is no owner, no withdraw and no upgrade. If Reactive
/// ever stops, anyone can close a ready round, so money cannot get stuck.
contract OsusuHub is AbstractPayer {
    struct Circle {
        address token; // the stablecoin members save in
        uint96 amount; // what each member pays per round, in token units; also each member's deposit
        address creator;
        uint32 roundSeconds;
        uint8 size; // members, in payout order
        uint8 joined;
        uint8 round; // 1-based; 0 while waiting for members to join
        uint8 paidCount; // payments received in the current round
        bool done;
        uint64 endsAt; // after this the round may be closed even if someone has not paid
        string name;
    }

    uint256 public constant MIN_MEMBERS = 2;
    uint256 public constant MAX_MEMBERS = 12;
    uint256 public constant MIN_ROUND_SECONDS = 60;
    uint256 public constant MAX_ROUND_SECONDS = 400 days;

    /// @notice The Reactive Network contract whose requests are labelled as automatic in `RoundClosed`. It has no
    /// other power here: anyone may ask for a close, and every close is checked the same way.
    address public immutable REACTIVE;
    /// @notice The account that deployed `REACTIVE`. Reactive Network's proxy fills the first argument of a callback
    /// with the requester's ID; depending on the network version that is the reactive contract or the ReactVM of the
    /// account that deployed it, so either one labels a close as automatic.
    address public immutable REACTIVE_DEPLOYER;
    /// @notice The one stablecoin every circle in this hub saves in, fixed at deployment.
    address public immutable TOKEN;
    /// @notice The smallest amount a circle may set per round, in token units.
    uint256 public immutable MIN_AMOUNT;
    /// @notice ETH each new circle pays. It stays in this contract and can only pay Reactive's callback proxy, so
    /// every circle funds its own automation.
    uint256 public immutable CIRCLE_FEE;

    uint256 public circleCount;
    mapping(uint256 => Circle) internal _circles;
    mapping(uint256 => address[]) internal _members;
    mapping(uint256 => mapping(address => bool)) public isMember;
    mapping(uint256 => mapping(address => bool)) public hasJoined;
    mapping(uint256 => mapping(uint256 => mapping(address => bool))) public hasPaid;
    /// @notice What is left of each member's deposit. A missed payment is covered from it; the rest comes back
    /// when the circle completes.
    mapping(uint256 => mapping(address => uint256)) public depositOf;
    /// @notice Money a transfer could not deliver (for example to a blocked address). It waits here for `claim`,
    /// so one failed transfer never stops a round from closing.
    mapping(address => mapping(address => uint256)) public owed;

    uint256 private _locked = 1;

    event CircleCreated(
        uint256 indexed circleId,
        address indexed creator,
        address indexed token,
        uint256 amount,
        uint256 roundSeconds,
        address[] members,
        string name
    );
    event Joined(uint256 indexed circleId, address indexed member, uint256 joined, uint256 size);
    /// @notice Someone paid a member's deposit (round 0) or contribution for them. The member is credited as if
    /// they had paid; any refund goes to the member.
    event PaidFor(uint256 indexed circleId, uint256 indexed round, address indexed member, address payer);
    event Left(uint256 indexed circleId, address indexed member, uint256 joined, uint256 size);
    event RoundOpened(uint256 indexed circleId, uint256 indexed round, address indexed recipient, uint256 endsAt);
    event Paid(
        uint256 indexed circleId,
        uint256 indexed round,
        address indexed member,
        uint256 paidCount,
        uint256 size,
        uint256 endsAt
    );
    event Covered(uint256 indexed circleId, uint256 indexed round, address indexed member, uint256 amount);
    /// @param requester For a close delivered by Reactive Network's callback proxy, the reactive contract that
    /// asked for it; otherwise address(0).
    event RoundClosed(
        uint256 indexed circleId,
        uint256 indexed round,
        address indexed recipient,
        uint256 pot,
        uint256 paidCount,
        address closer,
        address requester,
        bool byReactive
    );
    event Refunded(uint256 indexed circleId, address indexed member, uint256 amount);
    event CircleCompleted(uint256 indexed circleId);
    event Owed(address indexed token, address indexed to, uint256 amount);

    error BadCircle(string reason);
    error UnknownCircle(uint256 circleId);
    error NotAMember(uint256 circleId, address who);
    error AlreadyJoined(uint256 circleId, address who);
    error NotJoined(uint256 circleId, address who);
    error NotOpen(uint256 circleId);
    error AlreadyPaid(uint256 circleId, uint256 round, address who);
    error WrongRound(uint256 circleId, uint256 round, uint256 currentRound);
    error WrongFee(uint256 sent, uint256 fee);
    error NotReady(uint256 circleId, uint256 round, uint256 endsAt, uint256 paidCount, uint256 size);
    error Reentrancy();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    /// @param callbackProxy_ Reactive Network's callback proxy on this chain. It delivers Reactive's requests and is
    /// paid for them from this contract's ETH (send ETH here, or use the proxy's depositTo, to keep callbacks
    /// running). That ETH can only ever pay callback fees.
    /// @param reactive_ The Osusu reactive contract on Reactive Network, used only to label automatic closes.
    /// @param reactiveDeployer_ The account that deployed it, used the same way.
    /// @param token_ The stablecoin all circles use (Circle's USDC on Base Sepolia).
    /// @param minAmount_ The smallest per-round amount, so a circle cannot be made for a dust amount.
    /// @param circleFee_ ETH paid by each new circle towards its own callbacks.
    constructor(
        IPayable callbackProxy_,
        address reactive_,
        address reactiveDeployer_,
        address token_,
        uint256 minAmount_,
        uint256 circleFee_
    ) AbstractPayer(callbackProxy_) {
        if (token_.code.length == 0) revert BadCircle("token is not a contract");
        REACTIVE = reactive_;
        REACTIVE_DEPLOYER = reactiveDeployer_;
        TOKEN = token_;
        MIN_AMOUNT = minAmount_;
        CIRCLE_FEE = circleFee_;
    }

    // ---------------------------------------------------------------- members

    /// @notice Start a circle. `members_` is the payout order: the first member takes round 1's pot, and so on.
    /// Send exactly `CIRCLE_FEE` in ETH; it pays for this circle's callbacks.
    function createCircle(string calldata name_, uint256 amount_, uint256 roundSeconds_, address[] calldata members_)
        external
        payable
        returns (uint256 circleId)
    {
        if (msg.value != CIRCLE_FEE) revert WrongFee(msg.value, CIRCLE_FEE);
        if (amount_ < MIN_AMOUNT || amount_ > type(uint96).max) revert BadCircle("amount");
        if (roundSeconds_ < MIN_ROUND_SECONDS || roundSeconds_ > MAX_ROUND_SECONDS) revert BadCircle("round length");
        if (members_.length < MIN_MEMBERS || members_.length > MAX_MEMBERS) revert BadCircle("member count");
        if (bytes(name_).length == 0 || bytes(name_).length > 64) revert BadCircle("name");

        circleId = ++circleCount;
        for (uint256 i; i < members_.length; ++i) {
            address m = members_[i];
            if (m == address(0)) revert BadCircle("zero member");
            if (isMember[circleId][m]) revert BadCircle("duplicate member");
            isMember[circleId][m] = true;
            _members[circleId].push(m);
        }
        Circle storage c = _circles[circleId];
        c.token = TOKEN;
        c.amount = uint96(amount_);
        c.creator = msg.sender;
        c.roundSeconds = uint32(roundSeconds_);
        c.size = uint8(members_.length);
        c.name = name_;
        _announce(circleId);
    }

    /// @dev Kept apart from createCircle so the event's many fields fit on the stack.
    function _announce(uint256 circleId) internal {
        Circle storage c = _circles[circleId];
        emit CircleCreated(circleId, c.creator, c.token, c.amount, c.roundSeconds, _members[circleId], c.name);
    }

    /// @notice Join by paying one round's amount as a deposit. The first round opens when the last member joins.
    function join(uint256 circleId) external nonReentrant {
        _join(circleId, msg.sender);
    }

    /// @notice Pay a member's deposit for them. The deposit is theirs: it covers their missed payments and comes
    /// back to them, not to the payer.
    function joinFor(uint256 circleId, address member) external nonReentrant {
        _join(circleId, member);
    }

    /// @notice Leave before the circle starts and take the deposit back. Once round 1 opens, nobody can leave.
    function leave(uint256 circleId) external nonReentrant {
        Circle storage c = _existing(circleId);
        if (c.round != 0) revert NotOpen(circleId);
        if (!hasJoined[circleId][msg.sender]) revert NotJoined(circleId, msg.sender);

        uint256 deposit = depositOf[circleId][msg.sender];
        hasJoined[circleId][msg.sender] = false;
        depositOf[circleId][msg.sender] = 0;
        c.joined -= 1;
        emit Left(circleId, msg.sender, c.joined, c.size);
        if (!_push(c.token, msg.sender, deposit)) revert TransferFailed();
    }

    /// @notice Pay round `round`'s amount. Naming the round means a payment that arrives after its round closed is
    /// refused rather than counted for the next one. A payment is accepted until the round is closed, even after its
    /// time is up.
    function contribute(uint256 circleId, uint256 round) external nonReentrant {
        _contribute(circleId, round, msg.sender);
    }

    /// @notice Pay a member's contribution for them, for example from family abroad.
    function contributeFor(uint256 circleId, uint256 round, address member) external nonReentrant {
        _contribute(circleId, round, member);
    }

    /// @notice Collect money a transfer could not deliver.
    function claim(address token) external nonReentrant {
        uint256 amount = owed[token][msg.sender];
        owed[token][msg.sender] = 0;
        if (amount == 0 || !_push(token, msg.sender, amount)) revert TransferFailed();
    }

    // ---------------------------------------------------------------- closing a round

    /// @notice True when round `round` is the circle's current round and it can be closed: everyone has paid, or
    /// its time is up.
    function isReady(uint256 circleId, uint256 round) public view returns (bool) {
        Circle storage c = _circles[circleId];
        if (c.round == 0 || c.done || c.round != round) return false;
        return c.paidCount == c.size || block.timestamp >= c.endsAt;
    }

    /// @notice What Reactive Network calls. Anyone may call it, at any time, any number of times: it closes the
    /// round only when `isReady` is true and otherwise changes nothing, so a repeated, late or stale request is
    /// harmless. The first argument is the slot Reactive Network fills with the ID of whoever asked; it is only used
    /// to label the close.
    function closeRoundIfReady(address requester, uint256 circleId, uint256 round)
        external
        nonReentrant
        returns (bool closed)
    {
        if (!isReady(circleId, round)) return false;
        bool viaProxy = msg.sender == address(_SERVICE_PROVIDER);
        bool ours = requester == REACTIVE || requester == REACTIVE_DEPLOYER;
        _close(circleId, viaProxy ? requester : address(0), viaProxy && ours);
        return true;
    }

    /// @notice The same close for a person, with the reason when the round is not ready yet.
    function closeRound(uint256 circleId, uint256 round) external nonReentrant {
        if (!isReady(circleId, round)) {
            Circle storage c = _existing(circleId);
            revert NotReady(circleId, c.round, c.endsAt, c.paidCount, c.size);
        }
        _close(circleId, address(0), false);
    }

    /// @notice Pays any debt this contract owes Reactive's callback proxy, from its ETH balance. Anyone may call it.
    function coverDebt() external {
        _coverDebt();
    }

    // ---------------------------------------------------------------- views

    function getCircle(uint256 circleId) external view returns (Circle memory) {
        return _circles[circleId];
    }

    function getMembers(uint256 circleId) external view returns (address[] memory) {
        return _members[circleId];
    }

    /// @notice The member whose turn it is in the current round, or address(0) when no round is open.
    function currentRecipient(uint256 circleId) external view returns (address) {
        Circle storage c = _circles[circleId];
        if (c.round == 0 || c.done) return address(0);
        return _members[circleId][c.round - 1];
    }

    // ---------------------------------------------------------------- internals

    function _join(uint256 circleId, address member) internal {
        Circle storage c = _existing(circleId);
        if (!isMember[circleId][member]) revert NotAMember(circleId, member);
        if (c.round != 0) revert NotOpen(circleId);
        if (hasJoined[circleId][member]) revert AlreadyJoined(circleId, member);

        hasJoined[circleId][member] = true;
        depositOf[circleId][member] = c.amount;
        c.joined += 1;
        _pull(c.token, msg.sender, c.amount);
        emit Joined(circleId, member, c.joined, c.size);
        if (msg.sender != member) emit PaidFor(circleId, 0, member, msg.sender);
        if (c.joined == c.size) _openRound(circleId, c, 1);
    }

    function _contribute(uint256 circleId, uint256 round, address member) internal {
        Circle storage c = _existing(circleId);
        if (!isMember[circleId][member]) revert NotAMember(circleId, member);
        if (c.round == 0 || c.done) revert NotOpen(circleId);
        uint256 r = c.round;
        if (round != r) revert WrongRound(circleId, round, r);
        if (hasPaid[circleId][r][member]) revert AlreadyPaid(circleId, r, member);

        hasPaid[circleId][r][member] = true;
        c.paidCount += 1;
        _pull(c.token, msg.sender, c.amount);
        if (msg.sender != member) emit PaidFor(circleId, r, member, msg.sender);
        emit Paid(circleId, r, member, c.paidCount, c.size, c.endsAt);
    }

    function _existing(uint256 circleId) internal view returns (Circle storage c) {
        c = _circles[circleId];
        if (c.size == 0) revert UnknownCircle(circleId);
    }

    function _openRound(uint256 circleId, Circle storage c, uint256 r) internal {
        c.round = uint8(r);
        c.paidCount = 0;
        c.endsAt = uint64(block.timestamp + c.roundSeconds);
        emit RoundOpened(circleId, r, _members[circleId][r - 1], c.endsAt);
    }

    /// @dev Everything is read from storage here, at call time. State changes come first, transfers last.
    function _close(uint256 circleId, address requester, bool byReactive) internal {
        Circle storage c = _circles[circleId];
        address[] storage m = _members[circleId];
        uint256 r = c.round;
        uint256 amount = c.amount;
        uint256 paidCount = c.paidCount;
        uint256 pot = amount * paidCount;

        // A member who has not paid is covered from their own deposit, as far as it goes.
        for (uint256 i; i < m.length; ++i) {
            if (hasPaid[circleId][r][m[i]]) continue;
            uint256 left = depositOf[circleId][m[i]];
            uint256 take = left < amount ? left : amount;
            if (take == 0) continue;
            depositOf[circleId][m[i]] = left - take;
            pot += take;
            emit Covered(circleId, r, m[i], take);
        }

        address recipient = m[r - 1];
        emit RoundClosed(circleId, r, recipient, pot, paidCount, msg.sender, requester, byReactive);

        bool last = r == c.size;
        if (last) {
            c.done = true;
            c.endsAt = 0;
        } else {
            _openRound(circleId, c, r + 1);
        }

        _send(c.token, recipient, pot);
        if (last) {
            for (uint256 i; i < m.length; ++i) {
                uint256 left = depositOf[circleId][m[i]];
                if (left == 0) continue;
                depositOf[circleId][m[i]] = 0;
                emit Refunded(circleId, m[i], left);
                _send(c.token, m[i], left);
            }
            emit CircleCompleted(circleId);
        }
    }

    function _pull(address token, address from, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Like.transferFrom, (from, address(this), amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _push(address token, address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Like.transfer, (to, amount)));
        // Read the return as a number so an odd return value counts as a failed transfer instead of reverting.
        return ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (uint256)) == 1));
    }

    function _send(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (!_push(token, to, amount)) {
            owed[token][to] += amount;
            emit Owed(token, to, amount);
        }
    }
}
