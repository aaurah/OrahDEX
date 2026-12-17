// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract FeeOnTransferToken is ERC20 {
    address public immutable feeCollector;
    uint16 public feeBps;

    constructor(address collector) ERC20("Fee Token", "FEE") {
        feeCollector = collector;
        _mint(msg.sender, 1_000_000 ether);
    }

    function setFeeBps(uint16 nextFeeBps) external {
        require(nextFeeBps <= 1_000, "fee too high");
        feeBps = nextFeeBps;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 amount) internal override {
        if (from != address(0) && to != address(0) && feeBps > 0) {
            uint256 fee = (amount * feeBps) / 10_000;
            super._update(from, to, amount - fee);
            if (fee > 0) super._update(from, feeCollector, fee);
            return;
        }
        super._update(from, to, amount);
    }
}
