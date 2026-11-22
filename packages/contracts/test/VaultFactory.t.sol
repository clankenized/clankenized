// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MigrationVault} from "../src/MigrationVault.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockERC20} from "./mocks/MockTokens.sol";
import {MockClankerFactory, MockSwapExecutor} from "./mocks/MockClanker.sol";

contract VaultFactoryTest is Test {
    MockClankerFactory internal clanker;
    MockSwapExecutor internal executor;
    VaultFactory internal vaultFactory;

    address internal commission = makeAddr("commission");
    address internal operator = makeAddr("operator");

    bytes32 internal id = keccak256("migration-1");

    function setUp() public {
        clanker = new MockClankerFactory();
        executor = new MockSwapExecutor();
        vaultFactory = new VaultFactory(address(clanker), address(executor), commission, 100, operator);
    }

    /// @notice The address the creator is given has to be the address the
    ///         migration ends up at.
    function test_ThePredictedAddressIsTheDeployedOne() public {
        address predicted = vaultFactory.predictMigration(id);

        address vault = vaultFactory.deployMigration(id);

        assertEq(vault, predicted);
        assertEq(vaultFactory.migrationVault(id), vault);
        assertTrue(vaultFactory.deployed(id));
        assertTrue(vaultFactory.isMigrationVault(id, vault));
    }

    /// @notice Two migrations never share an address.
    function test_EveryMigrationGetsItsOwnAddress() public {
        address first = vaultFactory.deployMigration(id);
        address second = vaultFactory.deployMigration(keccak256("migration-2"));

        assertTrue(first != second);
        assertEq(vaultFactory.migrationVault(id), first);
        assertEq(vaultFactory.migrationVault(keccak256("migration-2")), second);
    }

    /// @notice The id is the CREATE2 salt, so it can never be reused.
    function test_RevertWhen_TheSameIdIsDeployedTwice() public {
        vaultFactory.deployMigration(id);

        vm.expectRevert(abi.encodeWithSelector(VaultFactory.AlreadyDeployed.selector, id));
        vaultFactory.deployMigration(id);
    }

    /// @notice The vault knows which migration it belongs to.
    function test_TheVaultKnowsItsMigration() public {
        address vault = vaultFactory.deployMigration(id);

        assertEq(MigrationVault(payable(vault)).migrationId(), id);
        assertEq(MigrationVault(payable(vault)).deployer(), address(vaultFactory));
        assertEq(MigrationVault(payable(vault)).commissionRecipient(), commission);
        assertEq(MigrationVault(payable(vault)).swapOperator(), operator);
        assertEq(MigrationVault(payable(vault)).commissionBps(), 100);
    }

    /// @notice Nobody can hand out a vault that this factory did not deploy.
    function test_RevertWhen_TheVaultIsDeployedOutsideTheFactory() public {
        vm.expectRevert(MigrationVault.NotFactory.selector);
        new MigrationVault(
            address(clanker), address(executor), commission, 100, operator, address(0xdead), id
        );
    }

    /// @notice A migration that was never deployed has no vault.
    function test_AnUnknownIdHasNoVault() public view {
        assertEq(vaultFactory.migrationVault(keccak256("nope")), address(0));
        assertFalse(vaultFactory.deployed(keccak256("nope")));
        assertFalse(vaultFactory.isMigrationVault(keccak256("nope"), address(0xdead)));
    }

    /// @notice The creator can deploy their own vault — the factory does not
    ///         need permission from anybody.
    function test_DeployingIsPermissionless() public {
        vm.prank(makeAddr("anyone"));
        address vault = vaultFactory.deployMigration(id);

        assertGt(vault.code.length, 0);
    }
}
