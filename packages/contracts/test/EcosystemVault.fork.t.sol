// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EcosystemVault} from "../src/EcosystemVault.sol";

interface IERC20Fork {
    function balanceOf(address account) external view returns (uint256);

    function approve(address spender, uint256 amount) external returns (bool);
}

interface IFeeSlotHook {
    struct FeeSlot {
        address recipient;
        address admin;
        uint256 weightBps;
        bool isCreator;
    }

    function poolFeeSlots(bytes32 poolId) external view returns (FeeSlot[] memory);

    function updateFeeSlotRecipient(bytes32 poolId, uint256 slotIndex, address newRecipient) external;
}

/**
 * @notice Checks the ecosystem vault against the real contracts on Base: the
 *         CLANKENIZED token, the 0x AllowanceHolder and the Clanker v5 hook
 *         that holds the fee slots.
 * @dev Run it with:
 *      forge test --fork-url $BASE_RPC_URL --match-contract EcosystemVaultForkTest
 */
contract EcosystemVaultForkTest is Test {
    address internal constant CLANKENIZED = 0x4A2036917F388A340a79D317B9B962358401cCcc;
    address internal constant ALLOWANCE_HOLDER = 0x0000000000001fF3684f28c67538d4D072C22734;
    address internal constant ADMIN = 0x6E81796d901BABa5BFAF000B38824d5a15e72875;
    address internal constant HOOK = 0x5E320eA6278107968C119942E57d876c5F922AcC;
    address internal constant FEE_ESCROW = 0x5dd237d1f716C65426CCd2FAe82B95109825FA61;
    /// @notice The pool of the CLANKENIZED launch (CLANKENIZED / native ETH).
    bytes32 internal constant POOL_ID = 0x0958d007e4e8f5166d7bbd6d9c0ea80cf52872b6d2a3f7097c554b4b685e9c99;

    EcosystemVault internal vault;

    function setUp() public {
        // the fork is created here so the suite also runs without
        // `forge test --fork-url ...` — it skips itself when no RPC is set
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);

        vault = new EcosystemVault(CLANKENIZED, ALLOWANCE_HOLDER, ADMIN);
    }

    /// @notice The addresses have to be the real ones — a wrong constant here
    ///         would make every buyback fail in production.
    function test_TheBaseAddressesAreRealContracts() public view {
        assertGt(CLANKENIZED.code.length, 0, "no CLANKENIZED token on Base");
        assertGt(ALLOWANCE_HOLDER.code.length, 0, "no AllowanceHolder on Base");
        assertGt(HOOK.code.length, 0, "no launch hook on Base");
        assertGt(FEE_ESCROW.code.length, 0, "no fee escrow on Base");
        assertEq(vault.stakeToken(), CLANKENIZED);
        assertEq(vault.allowanceHolder(), ALLOWANCE_HOLDER);
        assertEq(vault.admin(), ADMIN);
    }

    /// @notice The Clanker fees arrive as native ETH from the fee escrow. The
    ///         escrow pays the recipient directly, so the vault only needs a
    ///         payable receive() that books the amount.
    function test_TheClankerFeePayoutCreditsTheReserve() public {
        vm.deal(FEE_ESCROW, 1 ether);
        vm.prank(FEE_ESCROW);
        (bool ok,) = address(vault).call{value: 0.4 ether}("");

        assertTrue(ok, "the vault did not accept the fee");
        assertEq(vault.buybackReserve(), 0.4 ether);
        assertEq(address(vault).balance, 0.4 ether);
    }

    /// @notice The project owns the second fee slot of its own launch — 50% of
    ///         the creator tax — and can point its recipient at the vault.
    function test_TheCreatorCanPointTheFeeSlotAtTheVault() public {
        IFeeSlotHook hook = IFeeSlotHook(HOOK);
        IFeeSlotHook.FeeSlot[] memory slots = hook.poolFeeSlots(POOL_ID);
        assertEq(slots.length, 2, "unexpected number of fee slots");
        assertEq(slots[0].recipient, ADMIN, "the creator slot moved");
        assertTrue(slots[0].isCreator, "slot 0 is not the creator slot");
        assertEq(slots[1].admin, ADMIN, "the project is not the slot admin");
        assertFalse(slots[1].isCreator, "slot 1 is the creator slot");
        assertEq(slots[1].weightBps, 5000, "the project slot is not half");

        vm.prank(ADMIN);
        hook.updateFeeSlotRecipient(POOL_ID, 1, address(vault));

        slots = hook.poolFeeSlots(POOL_ID);
        assertEq(slots[1].recipient, address(vault), "the slot was not redirected");
    }

    /// @notice The real CLANKENIZED token has no transfer tax, so staking
    ///         moves the exact amount and the vault can give it back.
    function test_TheRealStakeTokenCanBeStakedAndWithdrawn() public {
        uint256 balance = IERC20Fork(CLANKENIZED).balanceOf(ADMIN);
        assertGt(balance, 0, "the creator holds no CLANKENIZED");

        vm.prank(ADMIN);
        IERC20Fork(CLANKENIZED).approve(address(vault), type(uint256).max);

        vm.prank(ADMIN);
        vault.stake(1000 ether);

        assertEq(vault.staked(ADMIN), 1000 ether);
        assertEq(vault.totalStaked(), 1000 ether);
        assertEq(IERC20Fork(CLANKENIZED).balanceOf(address(vault)), 1000 ether);

        vm.prank(ADMIN);
        vault.requestUnstake(1000 ether);
        assertEq(vault.totalStaked(), 0);
        assertEq(vault.totalUnstaking(), 1000 ether);

        vm.warp(block.timestamp + 24 hours);
        vm.prank(ADMIN);
        vault.withdrawUnstaked();

        assertEq(IERC20Fork(CLANKENIZED).balanceOf(ADMIN), balance);
        assertEq(vault.totalUnstaking(), 0);
    }
}
