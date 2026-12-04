// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {OsusuHub} from "./OsusuHub.sol";

interface IERC20Approve {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title Try Osusu with your own wallet
/// @notice Starts a two-person circle in one transaction: the visitor takes round 1, this contract is the second
/// member, and this contract pays the visitor's deposit and payment, then its own payment last. That last payment
/// is what Reactive Network reacts to, so round 1 closes and the pot lands in the visitor's wallet without them
/// signing anything. Round 2 then closes by itself at its deadline: nobody pays, both deposits cover it, and the pot
/// comes back to this contract.
///
/// This is a demo faucet, separate from the hub: it has an operator (the try-it service) so its test USDC cannot be
/// drained, and each address can try once.
contract OsusuTry {
    OsusuHub public immutable HUB;
    address public immutable TOKEN;
    uint256 public immutable AMOUNT;
    uint256 public immutable ROUND_SECONDS;
    address public operator;
    /// @notice The circle started for each visitor (0 if none).
    mapping(address => uint256) public circleOf;

    event Started(address indexed visitor, uint256 indexed circleId);
    event OperatorChanged(address indexed operator);

    error NotOperator();
    error AlreadyTried(address visitor, uint256 circleId);
    error BadVisitor(address visitor);

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(OsusuHub hub_, uint256 amount_, uint256 roundSeconds_) payable {
        HUB = hub_;
        TOKEN = hub_.TOKEN();
        AMOUNT = amount_;
        ROUND_SECONDS = roundSeconds_;
        operator = msg.sender;
        IERC20Approve(TOKEN).approve(address(hub_), type(uint256).max);
    }

    /// @notice Start a circle that pays `visitor` first.
    function start(address visitor) external onlyOperator returns (uint256 circleId) {
        if (visitor == address(0) || visitor == address(this)) revert BadVisitor(visitor);
        if (circleOf[visitor] != 0) revert AlreadyTried(visitor, circleOf[visitor]);

        address[] memory members = new address[](2);
        members[0] = visitor;
        members[1] = address(this);
        circleId = HUB.createCircle{value: HUB.CIRCLE_FEE()}("Try-it circle", AMOUNT, ROUND_SECONDS, members);
        circleOf[visitor] = circleId;
        emit Started(visitor, circleId);

        HUB.joinFor(circleId, visitor); // the visitor's deposit, paid for them
        HUB.join(circleId); // round 1 opens
        HUB.contributeFor(circleId, 1, visitor);
        HUB.contribute(circleId, 1); // the last payment: Reactive Network closes round 1
    }

    function setOperator(address operator_) external onlyOperator {
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    /// @notice Return what is left of the demo float.
    function sweep(address payable to) external onlyOperator {
        IERC20Approve(TOKEN).transfer(to, IERC20Approve(TOKEN).balanceOf(address(this)));
        (bool ok,) = to.call{value: address(this).balance}("");
        require(ok, "eth");
    }

    /// @notice Takes ETH for circle fees.
    receive() external payable {}
}
