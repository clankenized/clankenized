// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdStorage, stdStorage} from "forge-std/StdStorage.sol";
import {EcosystemVault} from "../src/EcosystemVault.sol";

interface IFeeEscrowFork {
    function owed(address recipient, address currency) external view returns (uint256);

    function claimFor(address recipient, address currency) external;

    function claimTo(address currency, address destination) external;
}

interface IFeeSlotHookFork {
    function updateFeeSlotRecipient(bytes32 poolId, uint256 slotIndex, address newRecipient) external;
}

/**
 * @notice Proves that the Clanker v5 fees of the CLANKENIZED pool can really
 *         be collected by the ecosystem vault — against the real FeeEscrow and
 *         the real Uniswap v4 PoolManager on Base.
 * @dev The fee is credited to the escrow by the hook, not paid out, so the
 *      test writes the escrow's ledger with stdstore and then claims it the
 *      way the project will: `FeeEscrow.claimFor(vault, native)`.
 *      Run it with:
 *      forge test --fork-url $BASE_RPC_URL --match-contract EcosystemVaultFeeForkTest
 */
contract EcosystemVaultFeeForkTest is Test {
    using stdStorage for StdStorage;

    address internal constant VAULT = 0xBE8a04Fc99c1Da8265674c22bd1AEDecD9942613;
    address internal constant ADMIN = 0x6E81796d901BABa5BFAF000B38824d5a15e72875;
    address internal constant HOOK = 0x5E320eA6278107968C119942E57d876c5F922AcC;
    address internal constant FEE_ESCROW = 0x5dd237d1f716C65426CCd2FAe82B95109825FA61;
    address internal constant NATIVE = 0x0000000000000000000000000000000000000000;
    bytes32 internal constant POOL_ID = 0x0958d007e4e8f5166d7bbd6d9c0ea80cf52872b6d2a3f7097c554b4b685e9c99;

    EcosystemVault internal vault;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);

        vault = EcosystemVault(payable(VAULT));
    }

    /// @notice The project points its 50% fee slot at the vault, the hook
    ///         credits the escrow, and the escrow pays the vault on the claim.
    function test_TheClankerFeeReachesTheVault() public {
        // 1. the slot is redirected to the vault
        vm.prank(ADMIN);
        IFeeSlotHookFork(HOOK).updateFeeSlotRecipient(POOL_ID, 1, VAULT);

        // 2. the hook credits the escrow instead of paying out — the ledger
        //    entry a real trade would create is written here
        uint256 amount = 0.001 ether;
        stdstore.target(FEE_ESCROW).sig("owed(address,address)").with_key(VAULT).with_key(NATIVE).checked_write(amount);
        assertEq(IFeeEscrowFork(FEE_ESCROW).owed(VAULT, NATIVE), amount);

        // 3. anybody may claim, the money always goes to the recipient
        IFeeEscrowFork(FEE_ESCROW).claimFor(VAULT, NATIVE);

        // 4. the vault booked it as buyback reserve
        assertEq(IFeeEscrowFork(FEE_ESCROW).owed(VAULT, NATIVE), 0);
        assertEq(vault.buybackReserve(), amount);
        assertEq(VAULT.balance, amount);
    }

    /// @notice The claim is permissionless — a holder can trigger it for the
    ///         project, and the money still lands in the vault.
    function test_AnybodyCanTriggerTheClaim() public {
        uint256 amount = 0.001 ether;
        stdstore.target(FEE_ESCROW).sig("owed(address,address)").with_key(VAULT).with_key(NATIVE).checked_write(amount);

        vm.prank(address(0xb0b));
        IFeeEscrowFork(FEE_ESCROW).claimFor(VAULT, NATIVE);

        assertEq(vault.buybackReserve(), amount);
        assertEq(VAULT.balance, amount);
    }

    /// @notice The escrow still holds the fees of the previous recipient. Any
    ///         call can trigger the payout, but the money always goes to that
    ///         recipient — it never ends up in the vault.
    function test_TheOldRecipientKeepsItsOwnFees() public {
        address oldRecipient = 0x4D9cB5c5889C6a1d0BBEe52F0642eAE3e4e780d4;
        // the ledger entry the earlier recipient would have — the live value
        // depends on what has been claimed already
        uint256 owed = 0.001 ether;
        stdstore.target(FEE_ESCROW).sig("owed(address,address)").with_key(oldRecipient).with_key(NATIVE).checked_write(owed);

        uint256 vaultBefore = VAULT.balance;
        uint256 oldBefore = oldRecipient.balance;

        vm.prank(address(0xb0b));
        IFeeEscrowFork(FEE_ESCROW).claimFor(oldRecipient, NATIVE);

        assertEq(IFeeEscrowFork(FEE_ESCROW).owed(oldRecipient, NATIVE), 0);
        assertEq(oldRecipient.balance - oldBefore, owed);
        assertEq(VAULT.balance, vaultBefore, "the vault received the old fees");
        assertEq(vault.buybackReserve(), vaultBefore);
    }
}
