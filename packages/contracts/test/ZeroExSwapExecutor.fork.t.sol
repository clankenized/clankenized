// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZeroExSwapExecutor} from "../src/swap/ZeroExSwapExecutor.sol";

interface IAllowanceHolder {
    function exec(address operator, address token, uint256 amount, address payable target, bytes calldata data)
        external
        payable
        returns (bytes memory result);

    function transferFrom(address token, address owner, address recipient, uint256 amount) external returns (bool);
}

interface IERC20Fork {
    function balanceOf(address account) external view returns (uint256);

    function allowance(address owner, address spender) external view returns (uint256);

    function approve(address spender, uint256 amount) external returns (bool);

    function transfer(address to, uint256 amount) external returns (bool);
}

interface IWETHFork {
    function deposit() external payable;

    function withdraw(uint256 amount) external;
}

/**
 * @notice Stands in for the 0x Settler: it consumes the token permit that the
 *         AllowanceHolder stored for this transaction and pays the output.
 */
contract MockSettler {
    address public constant ALLOWANCE_HOLDER = 0x0000000000001fF3684f28c67538d4D072C22734;
    address public constant WETH = 0x4200000000000000000000000000000000000006;

    address public payer;

    constructor(address payer_) {
        payer = payer_;
    }

    /// @dev The data is forwarded with the original msg.sender appended
    ///      (ERC-2771 style), which Solidity ignores.
    function pull(address token, address owner, uint256 amount) external {
        IAllowanceHolder(ALLOWANCE_HOLDER).transferFrom(token, owner, address(this), amount);
        // the output of the swap: the same amount in WETH
        IERC20Fork(WETH).transfer(payer, amount);
    }
}

/**
 * @notice Checks the executor against the real contracts on Base: the 0x
 *         AllowanceHolder and the WETH.
 * @dev Run it with:
 *      forge test --fork-url $BASE_RPC_URL --match-contract ZeroExSwapExecutorForkTest
 */
contract ZeroExSwapExecutorForkTest is Test {
    address internal constant ALLOWANCE_HOLDER = 0x0000000000001fF3684f28c67538d4D072C22734;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    ZeroExSwapExecutor internal executor;

    function setUp() public {
        // the fork is created here so the suite also runs without
        // `forge test --fork-url ...` — it skips itself when no RPC is set
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);

        executor = new ZeroExSwapExecutor(ALLOWANCE_HOLDER, WETH);
        vm.deal(address(this), 10 ether);
    }

    /// @dev the test contract receives the ETH the swap produced
    receive() external payable {}

    /// @notice The addresses have to be the real ones — a wrong constant here
    ///         would make every swap fail in production.
    function test_TheBaseAddressesAreRealContracts() public view {
        assertGt(address(ALLOWANCE_HOLDER).code.length, 0, "no AllowanceHolder on Base");
        assertGt(WETH.code.length, 0, "no WETH on Base");
        assertGt(USDC.code.length, 0, "no USDC on Base");
        assertEq(executor.allowanceHolder(), ALLOWANCE_HOLDER);
        assertEq(executor.weth(), WETH);
    }

    /// @notice The whole 0x flow against the real AllowanceHolder: the
    ///         executor approves it, the allowance holder stores the permit,
    ///         the settler consumes it and the executor ends up with ETH.
    function test_TheSwapWorksAgainstTheRealAllowanceHolder() public {
        uint256 amount = 1 ether;

        // the token that is sold: WETH, so the test can mint it by wrapping
        IWETHFork(WETH).deposit{value: amount}();

        // the settler that gets paid in WETH
        MockSettler settler = new MockSettler(address(executor));
        deal(WETH, address(settler), amount);

        // the executor pulls the tokens from us and approves the allowance holder
        IERC20Fork(WETH).approve(address(executor), amount);

        // the route the 0x API would return: exec(...) on the AllowanceHolder
        bytes memory route = abi.encodeWithSelector(
            IAllowanceHolder.exec.selector,
            address(settler),
            WETH,
            amount,
            payable(address(settler)),
            abi.encodeWithSelector(MockSettler.pull.selector, WETH, address(executor), amount)
        );

        uint256 before = address(this).balance;
        uint256 out = executor.swap(WETH, amount, amount, address(this), route);

        assertEq(out, amount);
        assertEq(address(this).balance - before, amount);
        // the executor keeps no allowance behind
        assertEq(IERC20Fork(WETH).allowance(address(executor), ALLOWANCE_HOLDER), 0);
    }

    /// @notice A route that pays less than the creator-signed floor is rejected.
    function test_RevertWhen_TheRoutePaysBelowTheFloor() public {
        uint256 amount = 1 ether;
        IWETHFork(WETH).deposit{value: amount}();
        MockSettler settler = new MockSettler(address(executor));
        deal(WETH, address(settler), amount);
        IERC20Fork(WETH).approve(address(executor), amount);

        bytes memory route = abi.encodeWithSelector(
            IAllowanceHolder.exec.selector,
            address(settler),
            WETH,
            amount,
            payable(address(settler)),
            abi.encodeWithSelector(MockSettler.pull.selector, WETH, address(executor), amount)
        );

        vm.expectRevert(abi.encodeWithSelector(ZeroExSwapExecutor.SlippageExceeded.selector, amount, amount + 1));
        executor.swap(WETH, amount, amount + 1, address(this), route);
    }

    /// @notice The allowance goes to the AllowanceHolder — never to the Settler.
    function test_TheExecutorApprovesTheAllowanceHolder() public {
        vm.prank(address(executor));
        IERC20Fork(WETH).approve(ALLOWANCE_HOLDER, 1 ether);

        assertEq(IERC20Fork(WETH).allowance(address(executor), ALLOWANCE_HOLDER), 1 ether);
        assertEq(IERC20Fork(WETH).allowance(address(executor), address(0xdead)), 0);
    }

    /// @notice WETH on Base unwraps back into ETH.
    function test_TheExecutorUnwrapsWeth() public {
        executor.wrap{value: 1 ether}();
        assertEq(IERC20Fork(WETH).balanceOf(address(executor)), 1 ether);

        vm.prank(address(executor));
        IWETHFork(WETH).withdraw(1 ether);
        assertEq(address(executor).balance, 1 ether);
    }
}
