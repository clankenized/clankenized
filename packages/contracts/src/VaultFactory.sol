// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MigrationVault} from "./MigrationVault.sol";

/**
 * @title VaultFactory
 * @notice Deploys one MigrationVault per migration, with CREATE2.
 *
 * Why a factory:
 *
 * - **The vault address is known before anything is deployed.** It is
 *   `CREATE2(factory, id, initCodeHash)`, so the creator can be given the
 *   address, check the bytecode on a block explorer and sign against it
 *   before a single wei is spent.
 * - **One bytecode to trust.** The vault's implementation is embedded in the
 *   factory's init code, so the creator verifies this contract once and
 *   every migration after that uses the very same code.
 * - **Isolation.** Each migration's deposits sit in their own contract. A bug
 *   in one migration cannot reach the deposits of another one.
 *
 * The migration id is the CREATE2 salt, so it has to be fixed before the
 * deployment. The creator picks it (a hash of the old token and an attempt
 * number works well) and it is the label the backend tracks.
 *
 * `deployMigration()` is permissionless: the creator can call it and pay the
 * gas themselves, so they never have to trust anybody else to deploy it.
 */
contract VaultFactory {
    /// @notice The Clanker v5 factory the vaults launch through.
    address public immutable clankerFactory;
    /// @notice The swap executor every vault uses.
    address public immutable swapExecutor;
    /// @notice Where the vaults send our commission.
    address public immutable commissionRecipient;
    /// @notice Our cut in basis points (100 = 1%).
    uint16 public immutable commissionBps;
    /// @notice The keeper that prepares the swap route.
    address public immutable swapOperator;

    /// @notice The vault of every migration that was deployed.
    mapping(bytes32 => address) public migrationVault;
    /// @notice Whether a migration was deployed already.
    mapping(bytes32 => bool) public deployed;

    event MigrationDeployed(bytes32 indexed id, address indexed vault);
    event MigrationNotDeployed(bytes32 indexed id, address vault);

    error AlreadyDeployed(bytes32 id);
    error ZeroAddress();

    constructor(
        address clankerFactory_,
        address swapExecutor_,
        address commissionRecipient_,
        uint16 commissionBps_,
        address swapOperator_
    ) {
        if (clankerFactory_ == address(0) || swapExecutor_ == address(0) || commissionRecipient_ == address(0)) {
            revert ZeroAddress();
        }
        clankerFactory = clankerFactory_;
        swapExecutor = swapExecutor_;
        commissionRecipient = commissionRecipient_;
        commissionBps = commissionBps_;
        swapOperator = swapOperator_;
    }

    /**
     * @notice Deploy the vault of a migration.
     * @param id The migration id — the CREATE2 salt, so it can never be reused.
     */
    function deployMigration(bytes32 id) external returns (address vault) {
        if (deployed[id]) revert AlreadyDeployed(id);

        vault = address(
            new MigrationVault{salt: id}(
                clankerFactory,
                swapExecutor,
                commissionRecipient,
                commissionBps,
                swapOperator,
                address(this),
                id
            )
        );

        deployed[id] = true;
        migrationVault[id] = vault;

        emit MigrationDeployed(id, vault);
    }

    /**
     * @notice The address a migration would get, before it is deployed.
     * @dev This is what the creator is given: they can check the bytecode at
     *      this address and sign against it before anything is deployed.
     */
    function predictMigration(bytes32 id) public view returns (address) {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(MigrationVault).creationCode,
                abi.encode(clankerFactory, swapExecutor, commissionRecipient, commissionBps, swapOperator, address(this), id)
            )
        );
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), id, initCodeHash)))));
    }

    /**
     * @notice Whether an address is the vault of a migration.
     * @dev The check the creator should make before signing: the address has
     *      to be the one this factory deployed for that id.
     */
    function isMigrationVault(bytes32 id, address vault) external view returns (bool) {
        return migrationVault[id] == vault && vault != address(0);
    }
}
