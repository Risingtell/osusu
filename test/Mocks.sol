// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/// @dev A 6-decimal stablecoin like USDC, with a blocklist so a failed payout can be tested.
contract MockUSDC {
    string public constant name = "USD Coin";
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public blocked;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Transfer(address(0), to, amount);
    }

    function setBlocked(address who, bool on) external {
        blocked[who] = on;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        require(a >= amount, "allowance");
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(!blocked[from] && !blocked[to], "blocked");
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @dev Stands in for Reactive Network's system contract at 0x8888...8888: records subscriptions and callback
/// requests so tests can check them and deliver them.
contract MockSystem {
    struct Request {
        uint256 chainId;
        address sender;
        address recipient;
        uint64 gasLimit;
        bytes payload;
    }

    mapping(bytes32 => bool) public subscribed;
    uint256 public subscriptionCount;
    Request[] internal _requests;

    function key(uint256 chainId, address c, uint256 t0, uint256 t1, uint256 t2, uint256 t3)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(chainId, c, t0, t1, t2, t3));
    }

    function subscribe(uint256 chainId, address c, uint256 t0, uint256 t1, uint256 t2, uint256 t3) external {
        bytes32 k = key(chainId, c, t0, t1, t2, t3);
        if (!subscribed[k]) subscriptionCount += 1;
        subscribed[k] = true;
    }

    function unsubscribe(uint256 chainId, address c, uint256 t0, uint256 t1, uint256 t2, uint256 t3) external {
        bytes32 k = key(chainId, c, t0, t1, t2, t3);
        require(subscribed[k], "unsubscribe must match a subscription exactly");
        subscribed[k] = false;
        subscriptionCount -= 1;
    }

    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory config_) external {
        require(config_.gasLimit >= 100_000, "below the network's minimum callback gas");
        _requests.push(Request(config_.chainId, msg.sender, config_.recipient, config_.gasLimit, config_.payload));
    }

    function debt(address) external pure returns (uint256) {
        return 0;
    }

    receive() external payable { }

    function requestCount() external view returns (uint256) {
        return _requests.length;
    }

    function request(uint256 i) external view returns (Request memory) {
        return _requests[i];
    }
}
