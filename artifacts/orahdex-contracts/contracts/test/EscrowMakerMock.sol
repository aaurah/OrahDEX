// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IOrderbookEscrow {
    enum Side { Buy, Sell }
    function openOrder(
        bytes32 nonce, Side side, address baseToken, address quoteToken,
        uint256 baseAmount, uint256 quoteAmount, uint256 limitPriceX18,
        uint64 expiresAt
    ) external payable;
    function cancel(bytes32 orderId) external;
    function deriveOrderId(address maker, bytes32 nonce) external view returns (bytes32);
}

/// @notice Test maker whose native-coin acceptance can be toggled, to prove
/// ESC-02 behaviour: a rejecting maker blocks settle/cancel atomically
/// (accounting unchanged) and recovery is possible once it accepts again.
contract EscrowMakerMock {
    bool public acceptsNative = true;

    function setAcceptsNative(bool next) external {
        acceptsNative = next;
    }

    function openBuy(
        address escrow, bytes32 nonce, address baseToken,
        uint256 baseAmount, uint256 quoteAmount, uint256 limitPriceX18,
        uint64 expiresAt
    ) external payable {
        IOrderbookEscrow(escrow).openOrder{value: msg.value}(
            nonce, IOrderbookEscrow.Side.Buy, baseToken, address(0),
            baseAmount, quoteAmount, limitPriceX18, expiresAt
        );
    }

    function cancel(address escrow, bytes32 orderId) external {
        IOrderbookEscrow(escrow).cancel(orderId);
    }

    receive() external payable {
        require(acceptsNative, "native payment rejected");
    }
}
