// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISwapExecutor} from "../interfaces/ISwapExecutor.sol";

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);

    function transfer(address to, uint256 amount) external returns (bool);

    function approve(address spender, uint256 amount) external returns (bool);

    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IWETH {
    function deposit() external payable;

    function withdraw(uint256 amount) external;
}

/**
 * @title ZeroExSwapExecutor
 * @notice Sells the collected old tokens for ETH through the 0x Swap API.
 *
 * How 0x works today (the "allowance holder" flow):
 *   - the **AllowanceHolder** is a per-chain contract that is both the
 *     allowance target and the entry point: the swap is executed by calling
 *     it with the calldata that the 0x API returned in `transaction.data`;
 *   - the Settler behind it is redeployed from time to time, which is why
 *     the entry point address is taken from the API — but with the allowance
 *     holder flow that address is the AllowanceHolder, which is constant per
 *     chain and can be hardcoded;
 *   - an allowance must NEVER be set on the Settler itself, only on the
 *     AllowanceHolder.
 *
 * So the executor:
 *   1. pulls the old tokens from the vault (the vault approves the executor);
 *   2. approves the AllowanceHolder for exactly that amount;
 *   3. calls the AllowanceHolder with the prepared route;
 *   4. clears the approval;
 *   5. unwraps the WETH it received and sends the ETH to the vault.
 *
 * The route is prepared right before the execution because a 0x quote expires
 * within seconds. It cannot be signed by the creator in advance, so its
 * freedom is bounded instead: the executor only ever calls the canonical
 * AllowanceHolder, it only ever sells `amountIn`, and the vault rejects any
 * outcome below the creator-signed `minSwapOut`.
 */
contract ZeroExSwapExecutor is ISwapExecutor {
    /// @notice The 0x AllowanceHolder on Base (Cancun chains).
    address public immutable allowanceHolder;
    /// @notice WETH on Base.
    address public immutable weth;

    error TransferFailed();
    error SwapFailed();
    error SlippageExceeded(uint256 got, uint256 minAmountOut);
    error NothingToUnwrap();

    event Swapped(address indexed tokenIn, uint256 amountIn, uint256 amountOut, address indexed recipient);

    constructor(address allowanceHolder_, address weth_) {
        allowanceHolder = allowanceHolder_;
        weth = weth_;
    }

    /**
     * @notice Sell `amountIn` of `tokenIn` for ETH and send it to `recipient`.
     * @param routeData The calldata the 0x API returned in `transaction.data`.
     * @dev The caller (the vault) has to approve this contract for the tokens
     *      and the quote has to name this contract as the taker.
     */
    function swap(address tokenIn, uint256 amountIn, uint256 minAmountOut, address recipient, bytes calldata routeData)
        external
        payable
        override
        returns (uint256 amountOut)
    {
        if (routeData.length == 0) revert SwapFailed();

        // 1. pull the tokens from the vault
        _transferFrom(tokenIn, msg.sender, address(this), amountIn);

        // 2. the 0x flow: approve the AllowanceHolder, never the Settler.
        //    The old allowance is cleared first — some tokens refuse to change
        //    a non-zero allowance — and the result is checked.
        _approve(tokenIn, allowanceHolder, 0);
        _approve(tokenIn, allowanceHolder, amountIn);

        // 3. execute the route
        (bool ok,) = allowanceHolder.call{value: msg.value}(routeData);
        if (!ok) revert SwapFailed();

        // 4. no allowance is left behind
        _approve(tokenIn, allowanceHolder, 0);

        // 5. the bought WETH becomes ETH
        uint256 wethBalance = IERC20Minimal(weth).balanceOf(address(this));
        if (wethBalance > 0) {
            IWETH(weth).withdraw(wethBalance);
        }

        // 5b. whatever the route did not sell goes back to the vault — a route
        //      that sells less than the balance must not strand the tokens.
        //      This runs after the unwrap, so the bought WETH is never
        //      mistaken for a leftover.
        uint256 left = IERC20Minimal(tokenIn).balanceOf(address(this));
        if (left > 0) {
            IERC20Minimal(tokenIn).transfer(recipient, left);
        }

        uint256 balance = address(this).balance;
        amountOut = balance;

        // 6. the creator-signed floor
        if (amountOut < minAmountOut) revert SlippageExceeded(amountOut, minAmountOut);

        // 7. the vault gets the ETH
        (bool sent,) = payable(recipient).call{value: amountOut}("");
        if (!sent) revert TransferFailed();

        emit Swapped(tokenIn, amountIn, amountOut, recipient);
    }

    /// @notice Wrap ETH into WETH — used by the tests and by the keeper.
    function wrap() external payable {
        IWETH(weth).deposit{value: msg.value}();
    }

    /// @dev The unwrapped WETH arrives here before it is forwarded to the vault.
    receive() external payable {}

    /// @dev Set an allowance and check the result — a token that returns
    ///      false would otherwise keep the old allowance.
    function _approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20Minimal.approve.selector, spender, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _transferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
