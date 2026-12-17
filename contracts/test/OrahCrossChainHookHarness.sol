// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../OrahCrossChainHook.sol";

contract OrahCrossChainHookHarness is OrahCrossChainHook {
    constructor(address endpoint) OrahCrossChainHook(endpoint, address(0), address(0)) {}

    function seedLock(
        bytes32 orderId,
        address token,
        uint256 amount,
        address sender,
        uint256 deadline
    ) external {
        lockedToken[orderId] = token;
        lockedAmount[orderId] = amount;
        lockedSender[orderId] = sender;
        lockedDeadline[orderId] = deadline;
    }
}
