// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {VaultFactory} from "../src/VaultFactory.sol";

/**
 * @notice Deploys the vault factory on Base — the swap executor stays as it
 *         is, only the factory is redeployed.
 *
 * The commission recipient and the keeper are immutable in the factory and
 * in every vault it deploys, so changing them means deploying a new
 * factory. Both can be given separately:
 *
 *   COMMISSION_RECIPIENT=0x…   where our 1% goes  (default: the deployer)
 *   SWAP_OPERATOR=0x…          the keeper         (default: the deployer)
 *
 * Usage:
 *   COMMISSION_RECIPIENT=0x… SWAP_OPERATOR=0x… \
 *   CLANKENIZED_PK=0x… forge script script/DeployFactory.s.sol:DeployFactory \
 *     --rpc-url "$BASE_RPC_URL" --broadcast --private-key "$CLANKENIZED_PK"
 *
 * The private key is only ever read from the environment. It is never
 * hardcoded here and never printed.
 */
contract DeployFactory is Script {
    /// @notice The Clanker v5 factory on Base.
    address constant CLANKER_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    /// @notice The shared swap executor that is already deployed.
    address constant SWAP_EXECUTOR = 0xF69888E6045Da85140d6b199b5F2F0936b1Bd141;
    /// @notice Our cut in basis points (100 = 1%).
    uint16 constant COMMISSION_BPS = 100;

    function run() external returns (VaultFactory vaultFactory) {
        // the key comes from the environment — never hardcoded, never printed
        uint256 deployerKey;
        try vm.envUint("CLANKENIZED_PK") returns (uint256 key) {
            deployerKey = key;
        } catch {
            deployerKey = vm.envUint("KEEPER_PRIVATE_KEY");
        }
        address deployer = vm.addr(deployerKey);
        // where the commission goes — the deployer by default
        address commissionRecipient = vm.envOr("COMMISSION_RECIPIENT", deployer);
        // the keeper that prepares the swap route — the deployer by default
        address swapOperator = vm.envOr("SWAP_OPERATOR", deployer);

        vm.startBroadcast(deployerKey);

        vaultFactory = new VaultFactory(
            CLANKER_FACTORY,
            SWAP_EXECUTOR,
            commissionRecipient,
            COMMISSION_BPS,
            swapOperator
        );

        vm.stopBroadcast();

        console2.log("deployer", deployer);
        console2.log("VaultFactory", address(vaultFactory));
        console2.log("clankerFactory", vaultFactory.clankerFactory());
        console2.log("swapExecutor", vaultFactory.swapExecutor());
        console2.log("commissionRecipient", vaultFactory.commissionRecipient());
        console2.log("commissionBps", vaultFactory.commissionBps());
        console2.log("swapOperator", vaultFactory.swapOperator());
    }
}
