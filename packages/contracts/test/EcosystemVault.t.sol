// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EcosystemVault} from "../src/EcosystemVault.sol";
import {MockERC20} from "./mocks/MockTokens.sol";

contract MockEcosystemBuyRouter {
    function swap(address token, uint256 output, uint256 refund) external payable {
        require(refund <= msg.value, "excess refund");
        MockERC20(token).mint(msg.sender, output);
        if (refund != 0) {
            (bool ok,) = payable(msg.sender).call{value: refund}("");
            require(ok, "refund failed");
        }
    }
}

contract EcosystemVaultTest is Test {
    MockERC20 internal stakeToken;
    MockERC20 internal reward;
    MockEcosystemBuyRouter internal router;
    EcosystemVault internal vault;

    address internal constant ADMIN = 0x6E81796d901BABa5BFAF000B38824d5a15e72875;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        stakeToken = new MockERC20();
        reward = new MockERC20();
        router = new MockEcosystemBuyRouter();
        vault = new EcosystemVault(address(stakeToken), address(router), ADMIN);
        vm.prank(ADMIN);
        vault.addRewardToken(address(reward));
        stakeToken.mint(alice, 100 ether);
        stakeToken.mint(bob, 300 ether);
        vm.prank(alice);
        stakeToken.approve(address(vault), type(uint256).max);
        vm.prank(bob);
        stakeToken.approve(address(vault), type(uint256).max);
        vm.deal(address(this), 3 ether);
    }

    function _fund(uint256 amount) internal {
        (bool ok,) = payable(address(vault)).call{value: amount}("");
        assertTrue(ok);
    }

    function _buy(address token, uint256 ethAmount, uint256 output, uint256 minimum, uint256 refund) internal {
        bytes memory route = abi.encodeWithSelector(MockEcosystemBuyRouter.swap.selector, token, output, refund);
        vm.prank(ADMIN);
        vault.buyback(token, ethAmount, minimum, block.timestamp + 10 minutes, route);
    }

    function test_ClankerStyleETHClaimCreditsReserveAutomatically() public {
        _fund(1 ether);
        assertEq(vault.buybackReserve(), 1 ether);
        assertEq(address(vault).balance, 1 ether);
    }

    function test_DelistingFreesActiveSlotWithoutErasingPastClaims() public {
        vm.prank(alice);
        vault.stake(100 ether);
        vm.prank(bob);
        vault.stake(300 ether);
        _fund(0.6 ether);
        _buy(address(reward), 0.4 ether, 400 ether, 390 ether, 0);

        vm.prank(ADMIN);
        vault.removeRewardToken(address(reward));
        assertEq(vault.rewardTokenCount(), 0);
        assertEq(vault.trackedRewardTokenCount(), 1);
        assertFalse(vault.isRewardToken(address(reward)));
        assertTrue(vault.isTrackedRewardToken(address(reward)));

        vm.prank(ADMIN);
        vm.expectRevert(EcosystemVault.InvalidToken.selector);
        vault.buyback(address(reward), 0.1 ether, 1, block.timestamp + 1, hex"12345678");
        vm.prank(ADMIN);
        vm.expectRevert(EcosystemVault.ProtectedBalance.selector);
        vault.emergencyWithdrawERC20Token(address(reward), ADMIN, 1);

        stakeToken.mint(alice, 50 ether);
        vm.prank(alice);
        vault.stake(50 ether);
        assertEq(vault.pending(alice, address(reward)), 100 ether);
        assertEq(vault.pending(bob, address(reward)), 300 ether);

        MockERC20 second = new MockERC20();
        vm.prank(ADMIN);
        vault.addRewardToken(address(second));
        assertEq(vault.rewardTokenCount(), 1);
        _buy(address(second), 0.2 ether, 450 ether, 440 ether, 0);
        assertEq(vault.pending(alice, address(second)), 150 ether);
        assertEq(vault.pending(bob, address(second)), 300 ether);

        vm.prank(alice);
        vault.claim(address(reward));
        assertEq(reward.balanceOf(alice), 100 ether);
        vm.prank(bob);
        vault.claim(address(reward));
        assertEq(reward.balanceOf(bob), 300 ether);
        vm.prank(ADMIN);
        vault.addRewardToken(address(reward));
        assertEq(vault.rewardTokenCount(), 2);
    }

    function test_TwelveActiveSlotsCanBeReusedForAnotherDistinctToken() public {
        for (uint256 i; i < 11; ++i) {
            MockERC20 token = new MockERC20();
            vm.prank(ADMIN);
            vault.addRewardToken(address(token));
        }
        assertEq(vault.rewardTokenCount(), 12);
        MockERC20 overflow = new MockERC20();
        vm.prank(ADMIN);
        vm.expectRevert(EcosystemVault.TooManyTokens.selector);
        vault.addRewardToken(address(overflow));
        vm.prank(ADMIN);
        vault.removeRewardToken(address(reward));
        MockERC20 replacement = new MockERC20();
        vm.prank(ADMIN);
        vault.addRewardToken(address(replacement));
        assertEq(vault.rewardTokenCount(), 12);
        assertEq(vault.trackedRewardTokenCount(), 13);
        assertTrue(vault.isTrackedRewardToken(address(reward)));
    }

    function test_ETHRefundIsCountedOnlyOnceAndAdminTriggersBuyback() public {
        vm.prank(alice);
        vault.stake(100 ether);
        _fund(1 ether);
        bytes memory route = abi.encodeWithSelector(MockEcosystemBuyRouter.swap.selector, address(reward), 100 ether, 0);
        vm.prank(alice);
        vm.expectRevert(EcosystemVault.Unauthorized.selector);
        vault.buyback(address(reward), 0.4 ether, 90 ether, block.timestamp + 1, route);
        _buy(address(reward), 0.4 ether, 100 ether, 90 ether, 0.1 ether);
        assertEq(vault.buybackReserve(), 0.7 ether);
        assertEq(address(vault).balance, 0.7 ether);
        assertEq(vault.pending(alice, address(reward)), 100 ether);
    }

    function test_UnstakeWaits24HoursAndStopsFutureEarnings() public {
        vm.prank(alice);
        vault.stake(100 ether);
        vm.prank(bob);
        vault.stake(300 ether);
        _fund(0.6 ether);
        _buy(address(reward), 0.4 ether, 400 ether, 390 ether, 0);
        vm.prank(bob);
        vault.requestUnstake(100 ether);
        vm.prank(bob);
        vm.expectRevert(EcosystemVault.CooldownActive.selector);
        vault.withdrawUnstaked();
        _buy(address(reward), 0.2 ether, 300 ether, 290 ether, 0);
        assertEq(vault.pending(alice, address(reward)), 200 ether);
        assertEq(vault.pending(bob, address(reward)), 500 ether);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(bob);
        vault.withdrawUnstaked();
        assertEq(stakeToken.balanceOf(bob), 100 ether);
        vm.prank(bob);
        vault.claim(address(reward));
        assertEq(reward.balanceOf(bob), 500 ether);
    }

    function test_AdminCannotWithdrawActivePendingOrDelistedRewardBalances() public {
        vm.prank(alice);
        vault.stake(100 ether);
        vm.prank(bob);
        vault.stake(200 ether);
        vm.prank(bob);
        vault.requestUnstake(50 ether);
        _fund(0.1 ether);
        _buy(address(reward), 0.1 ether, 100 ether, 90 ether, 0);
        vm.prank(ADMIN);
        vault.removeRewardToken(address(reward));
        vm.prank(ADMIN);
        vm.expectRevert(EcosystemVault.ProtectedBalance.selector);
        vault.emergencyWithdrawERC20Token(address(stakeToken), ADMIN, 1);
        vm.prank(ADMIN);
        vm.expectRevert(EcosystemVault.ProtectedBalance.selector);
        vault.emergencyWithdrawERC20Token(address(reward), ADMIN, 1);

        stakeToken.mint(address(vault), 7 ether);
        reward.mint(address(vault), 4 ether);
        vm.prank(ADMIN);
        vault.emergencyWithdrawERC20Token(address(stakeToken), ADMIN, 7 ether);
        vm.prank(ADMIN);
        vault.emergencyWithdrawERC20Token(address(reward), ADMIN, 4 ether);
        assertEq(stakeToken.balanceOf(address(vault)), 300 ether);
        assertEq(reward.balanceOf(address(vault)), 100 ether);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(bob);
        vault.withdrawUnstaked();
        vm.prank(alice);
        vault.claim(address(reward));
        vm.prank(bob);
        vault.claim(address(reward));
        assertEq(reward.balanceOf(alice), 40 ether);
        assertEq(reward.balanceOf(bob), 60 ether);
    }

    function test_EmergencyETHIsAdminOnlyAndAdjustsReserve() public {
        _fund(1 ether);
        vm.prank(alice);
        vm.expectRevert(EcosystemVault.Unauthorized.selector);
        vault.emergencyWithdrawETH(payable(alice), 0.1 ether);
        vm.prank(ADMIN);
        vault.emergencyWithdrawETH(payable(alice), 0.4 ether);
        assertEq(vault.buybackReserve(), 0.6 ether);
    }

    function test_AdminTransferRequiresAcceptance() public {
        vm.prank(ADMIN);
        vault.transferAdmin(alice);
        assertEq(vault.admin(), ADMIN);
        vm.prank(alice);
        vault.acceptAdmin();
        assertEq(vault.admin(), alice);
    }
}
