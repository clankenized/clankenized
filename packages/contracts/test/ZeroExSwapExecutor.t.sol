// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZeroExSwapExecutor} from "../src/swap/ZeroExSwapExecutor.sol";
import {MockERC20} from "./mocks/MockTokens.sol";

interface IAllowanceHolderMock {
    function exec(address operator, address token, uint256 amount, address payable target, bytes calldata data)
        external
        payable
        returns (bytes memory result);

    function transferFrom(address token, address owner, address recipient, uint256 amount) external returns (bool);
}

/**
 * @notice Stands in for the 0x AllowanceHolder: it takes the tokens the
 *         executor approved and forwards the call to the settler.
 */
contract MockAllowanceHolder {
    function exec(address operator, address token, uint256 amount, address payable target, bytes calldata data)
        external
        payable
        returns (bytes memory result)
    {
        // the real AllowanceHolder stores the permit here and forwards the
        // call — the tokens are pulled by the settler, with that permit
        (bool ok, bytes memory out) = target.call(data);
        require(ok, "settler failed");
        return out;
    }

    function transferFrom(address token, address owner, address recipient, uint256 amount) external returns (bool) {
        return IERC20Mock(token).transferFrom(owner, recipient, amount);
    }
}

interface IERC20Mock {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);

    function transfer(address to, uint256 amount) external returns (bool);

    function balanceOf(address account) external view returns (uint256);

    function approve(address spender, uint256 amount) external returns (bool);

    function allowance(address owner, address spender) external view returns (uint256);
}

/**
 * @notice A stand-in for WETH: the settler pays in WETH, the executor unwraps
 *         it into ETH.
 */
contract MockWETH {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "unwrap failed");
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/**
 * @notice Stands in for the 0x Settler: it takes `sold` of the approved
 *         tokens and pays the output in WETH.
 */
contract MockSettler {
    address public immutable allowanceHolder;
    address public immutable weth;

    constructor(address allowanceHolder_, address weth_) {
        allowanceHolder = allowanceHolder_;
        weth = weth_;
    }

    function pull(address token, address owner, uint256 sold, address payer, uint256 amountOut) external {
        IAllowanceHolderMock(allowanceHolder).transferFrom(token, owner, address(this), sold);
        IERC20Mock(weth).transfer(payer, amountOut);
    }
}

/**
 * @notice The executor against a mocked AllowanceHolder — the leftover case
 *         needs a route that sells less than the balance, which the real
 *         contracts never do.
 */
contract ZeroExSwapExecutorTest is Test {
    MockAllowanceHolder internal allowanceHolder;
    MockWETH internal weth;
    ZeroExSwapExecutor internal executor;
    MockERC20 internal token;

    address internal recipient = makeAddr("recipient");
    address internal settler;

    function setUp() public {
        allowanceHolder = new MockAllowanceHolder();
        weth = new MockWETH();
        executor = new ZeroExSwapExecutor(address(allowanceHolder), address(weth));
        settler = address(new MockSettler(address(allowanceHolder), address(weth)));

        token = new MockERC20();
        token.mint(address(this), 100e18);
        vm.deal(address(this), 10 ether);
    }

    receive() external payable {}

    /// @dev the route: the settler takes `sold` and pays `amountOut` in ETH
    function _route(uint256 sold, uint256 amountOut) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            IAllowanceHolderMock.exec.selector,
            address(executor),
            address(token),
            100e18,
            payable(settler),
            abi.encodeWithSelector(
                MockSettler.pull.selector, address(token), address(executor), sold, address(executor), amountOut
            )
        );
    }

    /// @notice The whole flow: the tokens are pulled, the route runs and the
    ///         ETH lands in the recipient.
    function test_TheSwapSendsTheOutputToTheRecipient() public {
        uint256 amount = 100e18;
        token.approve(address(executor), amount);
        weth.deposit{value: 5 ether}();
        weth.transfer(settler, 5 ether);

        uint256 before = recipient.balance;
        uint256 out = executor.swap(address(token), amount, 1e18, recipient, _route(amount, 5 ether));

        assertEq(out, 5 ether);
        assertEq(recipient.balance - before, 5 ether);
        assertEq(token.balanceOf(address(executor)), 0);
        assertEq(token.allowance(address(executor), address(allowanceHolder)), 0);
    }

    /// @notice A route that sells less than the balance hands the rest back
    ///         to the recipient — the tokens must not stay in the executor.
    function test_TheLeftoverGoesBackToTheRecipient() public {
        uint256 amount = 100e18;
        uint256 sold = 60e18;
        token.approve(address(executor), amount);
        weth.deposit{value: 5 ether}();
        weth.transfer(settler, 5 ether);
        uint256 wethBefore = token.balanceOf(recipient);

        executor.swap(address(token), amount, 0, recipient, _route(sold, 5 ether));

        // the 40 tokens the route did not sell came back
        assertEq(token.balanceOf(recipient) - wethBefore, amount - sold);
        assertEq(token.balanceOf(address(executor)), 0);
    }

    /// @notice A route that pays below the creator-signed floor is rejected.
    function test_RevertWhen_TheRoutePaysBelowTheFloor() public {
        uint256 amount = 100e18;
        token.approve(address(executor), amount);
        weth.deposit{value: 5 ether}();
        weth.transfer(settler, 5 ether);

        vm.expectRevert(
            abi.encodeWithSelector(ZeroExSwapExecutor.SlippageExceeded.selector, 5 ether, 5 ether + 1)
        );
        executor.swap(address(token), amount, 5 ether + 1, recipient, _route(amount, 5 ether));
    }

    /// @notice Nothing is left behind in the allowance of the AllowanceHolder.
    function test_TheExecutorApprovesTheAllowanceHolder() public {
        uint256 amount = 100e18;
        token.approve(address(executor), amount);
        weth.deposit{value: 5 ether}();
        weth.transfer(settler, 5 ether);

        executor.swap(address(token), amount, 0, recipient, _route(amount, 5 ether));

        assertEq(token.allowance(address(executor), address(allowanceHolder)), 0);
    }
}
