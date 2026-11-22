// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title ISwapExecutor
 * @notice Turns the collected balance of the old token into ETH.
 * @dev The vault never talks to a DEX directly: it approves the executor for
 * the old tokens and asks it for ETH. Which implementation is behind it —
 * an aggregator wrapper (0x) or a direct Uniswap v4 / Aerodrome router — is
 * a deployment decision, so the route stays open.
 *
 * The executor is expected to:
 *   - pull `amountIn` of `tokenIn` from the vault (pull, not push);
 *   - sell it for ETH, following `routeData`;
 *   - send the ETH to `recipient`;
 *   - revert if it cannot reach `minAmountOut`.
 *
 * `routeData` is the opaque calldata of the swap route. It cannot be signed
 * by the creator in advance — an aggregator quote expires in seconds — so it
 * is prepared right before the execution instead, and the price it produces
 * is bounded by the creator-signed `minSwapOut`.
 */
interface ISwapExecutor {
    function swap(address tokenIn, uint256 amountIn, uint256 minAmountOut, address recipient, bytes calldata routeData)
        external
        payable
        returns (uint256 amountOut);
}
