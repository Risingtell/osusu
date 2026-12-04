// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";

/// @title Osusu's automation on Reactive Network
/// @notice Watches an OsusuHub on another chain and asks it to close a round:
///  - at once, when the event for a round's last payment arrives;
///  - on a clock tick, when a round's time is up and nobody has closed it.
///
/// Reactive proposes, the hub decides. This contract holds no money and no truth: what it knows about rounds is a
/// cache built from the hub's events, used only to decide when to ask. Every request is
/// `closeRoundIfReady(circleId, round)`, which the hub checks against its own storage, so a request that is early,
/// late or repeated changes nothing. A missed event heals itself, because every payment event carries the round's
/// deadline again, and a request that did not lead to a close is retried with growing gaps until one does.
///
/// Clock ticks are billed whether or not they do anything, so the contract subscribes to the slowest Reactive
/// Network clock that still meets the nearest deadline, and to no clock at all when no round is open.
contract OsusuReactive is AbstractReactive {
    // ------------------------------------------------------------ the hub's events (topic 0)
    uint256 internal constant PAID_TOPIC = uint256(keccak256("Paid(uint256,uint256,address,uint256,uint256,uint256)"));
    uint256 internal constant ROUND_OPENED_TOPIC = uint256(keccak256("RoundOpened(uint256,uint256,address,uint256)"));
    uint256 internal constant ROUND_CLOSED_TOPIC =
        uint256(keccak256("RoundClosed(uint256,uint256,address,uint256,uint256,address,address,bool)"));

    // ------------------------------------------------------------ Reactive Network's clock
    address internal constant CRON_SOURCE = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON100 = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70; // ~2 min
    uint256 internal constant CRON1000 = 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4; // ~17 min
    uint256 internal constant CRON10000 = 0xd214e1d84db704ed42d37f538ea9bf71e44ba28bc1cc088b2f5deca654677a56; // ~3 h

    /// @notice Gas for one close on the hub, including the refunds when the last round closes.
    uint64 public constant CALLBACK_GAS_LIMIT = 2_000_000;
    /// @notice First wait before asking again when a request did not lead to a close; it doubles each time.
    uint256 public constant RETRY_SECONDS = 300;
    uint256 public constant MAX_RETRY_SECONDS = 6 hours;
    /// @notice Rounds watched for the clock at once, and requests sent per tick: bounds on one reactive transaction.
    uint256 public constant MAX_WATCHED = 20;
    uint256 public constant MAX_ASKS_PER_TICK = 4;
    /// @notice A tick stops asking when less gas than this is left, so it never runs into the 900,000 gas cap.
    uint256 public constant MIN_GAS_TO_ASK = 300_000;
    /// @notice Requests for a round before this contract stops asking about it. The round can still be closed by
    /// its last payment's request or by anyone on the hub.
    uint8 public constant MAX_TRIES = 8;
    /// @notice Seconds past a deadline before asking, so a request never reaches the hub just before the deadline.
    uint256 public constant GRACE_SECONDS = 15;

    enum Reason {
        AllPaid,
        TimeUp,
        Retry
    }

    struct Watch {
        uint64 round;
        uint64 endsAt;
        uint64 askedAt;
        uint8 tries;
        bool allPaid;
        bool active; // in the watch list
        bool closed; // the hub reported this round closed
    }

    uint256 public immutable HUB_CHAIN_ID;
    address public owner;
    address public hub;
    bool public paused;
    /// @notice The clock this contract is subscribed to (a cron topic), or 0 for none.
    uint256 public cronTopic;

    mapping(uint256 => Watch) public watchOf;
    uint256[] internal _watched;
    mapping(uint256 => uint256) internal _slot; // circleId => index in _watched + 1

    event HubSet(uint256 indexed chainId, address indexed hub);
    event Watching(uint256 indexed circleId, uint256 indexed round, uint256 endsAt);
    event Unwatched(uint256 indexed circleId, uint256 indexed round);
    event WatchListFull(uint256 indexed circleId, uint256 indexed round);
    event Evicted(uint256 indexed circleId, uint256 indexed round);
    event GaveUp(uint256 indexed circleId, uint256 indexed round);
    event Asked(uint256 indexed circleId, uint256 indexed round, Reason reason);
    event ClockChanged(uint256 from, uint256 to);
    event Paused();
    event Resumed();

    error NotOwner();
    error HubAlreadySet();
    error NoHub();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param hubChainId_ The chain the hub lives on (84532 for Base Sepolia).
    constructor(uint256 hubChainId_) payable {
        HUB_CHAIN_ID = hubChainId_;
        owner = msg.sender;
    }

    // ------------------------------------------------------------ owner: wiring and the off switch

    /// @notice Points this contract at its hub, once. The hub is deployed after this contract because it needs
    /// this contract's address, which is why this is a setter and not a constructor argument.
    function setHub(address hub_) external onlyOwner {
        if (hub != address(0)) revert HubAlreadySet();
        if (hub_ == address(0)) revert NoHub();
        hub = hub_;
        if (!paused) _subscribeHub();
        emit HubSet(HUB_CHAIN_ID, hub_);
    }

    /// @notice Switches the automation off. It holds no money, so this stops nothing but the requests: members can
    /// still pay, and anyone can still close a ready round on the hub.
    function pause() external onlyOwner {
        if (paused) return;
        paused = true;
        if (hub != address(0)) _unsubscribeHub();
        _setClock(0);
        emit Paused();
    }

    /// @notice Switches the automation back on. A contract in debt receives nothing, so settle any debt first
    /// (depositTo on the system contract, or fund this contract and call coverDebt).
    function resume() external onlyOwner {
        if (!paused) return;
        paused = false;
        if (hub != address(0)) _subscribeHub();
        _retune();
        emit Resumed();
    }

    /// @notice Pays any debt to the system contract from this contract's balance. Anyone may call it, so anyone can
    /// fund and restart the automation.
    function coverDebt() external {
        _coverDebt();
    }

    // ------------------------------------------------------------ react

    /// @inheritdoc IReactive
    function react(LogRecord calldata log_) external onlySystem {
        if (paused) return;
        if (log_.contractAddress == CRON_SOURCE) {
            if (log_.chainId == block.chainid && _isClock(log_.topic0)) _onTick();
        } else if (log_.chainId == HUB_CHAIN_ID && log_.contractAddress == hub && log_.opCode == 4) {
            uint256 circleId = log_.topic1;
            uint256 round = log_.topic2;
            if (log_.topic0 == PAID_TOPIC) {
                (uint256 paidCount, uint256 size, uint256 endsAt) = abi.decode(log_.data, (uint256, uint256, uint256));
                _note(circleId, round, endsAt);
                Watch storage w = watchOf[circleId];
                // Ask when the last payment lands, unless the event is for a round already known to be over.
                if (paidCount == size && round >= w.round && !(round == w.round && w.closed)) {
                    if (w.round == round) w.allPaid = true;
                    _ask(circleId, round, Reason.AllPaid);
                }
            } else if (log_.topic0 == ROUND_OPENED_TOPIC) {
                _note(circleId, round, abi.decode(log_.data, (uint256)));
            } else if (log_.topic0 == ROUND_CLOSED_TOPIC) {
                Watch storage w = watchOf[circleId];
                // A close for the watched round, or a later one (its open was missed), ends the watch. Remembering
                // the round as closed makes late events for it harmless.
                if (round >= w.round) {
                    if (w.active) _unwatch(circleId);
                    w.round = uint64(round);
                    w.closed = true;
                }
            } else {
                return;
            }
        } else {
            return;
        }
        _retune();
    }

    // ------------------------------------------------------------ views

    function watched() external view returns (uint256[] memory) {
        return _watched;
    }

    /// @notice When this contract will next ask about a circle's round (0 when it is not watching the circle).
    function nextAskAt(uint256 circleId) public view returns (uint256) {
        Watch storage w = watchOf[circleId];
        if (!w.active) return 0;
        uint256 due = w.allPaid ? 0 : w.endsAt + GRACE_SECONDS;
        if (w.askedAt != 0) {
            uint256 wait = RETRY_SECONDS << (w.tries > 10 ? 10 : w.tries - 1);
            if (wait > MAX_RETRY_SECONDS) wait = MAX_RETRY_SECONDS;
            uint256 retryAt = w.askedAt + wait;
            if (retryAt > due) due = retryAt;
        }
        return due;
    }

    // ------------------------------------------------------------ internals

    /// @dev Learn a round from an event. A newer round replaces the old one; an older one is ignored.
    function _note(uint256 circleId, uint256 round, uint256 endsAt) internal {
        Watch storage w = watchOf[circleId];
        if (round <= w.round) return;
        if (_slot[circleId] == 0) {
            if (_watched.length >= MAX_WATCHED) {
                // The watch due last makes way for a round due sooner, so nobody can crowd out near deadlines by
                // opening many far-off rounds.
                (uint256 victim, uint256 latest) = _dueLast();
                if (endsAt + GRACE_SECONDS >= latest) {
                    emit WatchListFull(circleId, round);
                    return;
                }
                emit Evicted(victim, watchOf[victim].round);
                _unwatch(victim);
            }
            _watched.push(circleId);
            _slot[circleId] = _watched.length;
        }
        watchOf[circleId] = Watch({
            round: uint64(round),
            endsAt: uint64(endsAt),
            askedAt: 0,
            tries: 0,
            allPaid: false,
            active: true,
            closed: false
        });
        emit Watching(circleId, round, endsAt);
    }

    function _dueLast() internal view returns (uint256 victim, uint256 latest) {
        uint256 n = _watched.length;
        for (uint256 i; i < n; ++i) {
            uint256 due = nextAskAt(_watched[i]);
            if (due >= latest) {
                latest = due;
                victim = _watched[i];
            }
        }
    }

    function _unwatch(uint256 circleId) internal {
        Watch storage w = watchOf[circleId];
        w.active = false;
        uint256 slot = _slot[circleId];
        uint256 last = _watched[_watched.length - 1];
        _watched[slot - 1] = last;
        _slot[last] = slot;
        _watched.pop();
        delete _slot[circleId];
        emit Unwatched(circleId, w.round);
    }

    function _onTick() internal {
        uint256 asks;
        uint256 i;
        while (i < _watched.length && asks < MAX_ASKS_PER_TICK && gasleft() >= MIN_GAS_TO_ASK) {
            uint256 circleId = _watched[i];
            if (block.timestamp < nextAskAt(circleId)) {
                ++i; // not all paid and time not up, or asked recently
                continue;
            }
            Watch storage w = watchOf[circleId];
            if (w.tries >= MAX_TRIES) {
                emit GaveUp(circleId, w.round);
                _unwatch(circleId); // the last watch moves into slot i, so i stays
                continue;
            }
            _ask(circleId, w.round, w.askedAt != 0 ? Reason.Retry : Reason.TimeUp);
            ++asks;
            ++i;
        }
    }

    function _ask(uint256 circleId, uint256 round, Reason reason) internal {
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: HUB_CHAIN_ID,
                recipient: hub,
                gasLimit: CALLBACK_GAS_LIMIT,
                // The first argument is a placeholder: Reactive Network writes this contract's address into it.
                payload: abi.encodeWithSignature(
                    "closeRoundIfReady(address,uint256,uint256)", address(0), circleId, round
                )
            })
        );
        Watch storage w = watchOf[circleId];
        if (w.active && w.round == round) {
            w.askedAt = uint64(block.timestamp);
            if (w.tries < type(uint8).max) w.tries += 1;
        }
        emit Asked(circleId, round, reason);
    }

    /// @dev Pick the slowest clock whose next tick still comes before the nearest ask is due.
    function _retune() internal {
        uint256 n = _watched.length;
        if (n == 0) {
            _setClock(0);
            return;
        }
        uint256 nearest = type(uint256).max;
        for (uint256 i; i < n; ++i) {
            uint256 due = nextAskAt(_watched[i]);
            if (due < nearest) nearest = due;
        }
        uint256 wait = nearest > block.timestamp ? nearest - block.timestamp : 0;
        _setClock(wait > 20_000 ? CRON10000 : wait > 2_000 ? CRON1000 : CRON100);
    }

    function _setClock(uint256 topic) internal {
        uint256 old = cronTopic;
        if (topic == old) return;
        if (old != 0) {
            SYSTEM.unsubscribe(block.chainid, CRON_SOURCE, old, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
        if (topic != 0) {
            SYSTEM.subscribe(block.chainid, CRON_SOURCE, topic, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        }
        cronTopic = topic;
        emit ClockChanged(old, topic);
    }

    function _isClock(uint256 topic0) internal pure returns (bool) {
        return topic0 == CRON100 || topic0 == CRON1000 || topic0 == CRON10000;
    }

    function _subscribeHub() internal {
        SYSTEM.subscribe(HUB_CHAIN_ID, hub, PAID_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(HUB_CHAIN_ID, hub, ROUND_OPENED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(HUB_CHAIN_ID, hub, ROUND_CLOSED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }

    function _unsubscribeHub() internal {
        SYSTEM.unsubscribe(HUB_CHAIN_ID, hub, PAID_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.unsubscribe(HUB_CHAIN_ID, hub, ROUND_OPENED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.unsubscribe(HUB_CHAIN_ID, hub, ROUND_CLOSED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }
}
