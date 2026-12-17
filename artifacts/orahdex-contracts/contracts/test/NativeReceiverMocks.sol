// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract AcceptNativeReceiver {
    uint256 public received;

    receive() external payable {
        received += msg.value;
    }
}

contract RejectNativeReceiver {
    receive() external payable {
        revert("native payment rejected");
    }
}
