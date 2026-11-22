// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {ZeroExSwapExecutor} from "../src/swap/ZeroExSwapExecutor.sol";

/**
 * @notice Deploys the shared swap executor and the vault factory on Base.
 *
 * Usage:
 *   CLANKENIZED_PK=0x... forge script script/Deploy.s.sol:Deploy \
 *     --rpc-url "$BASE_RPC_URL" --broadcast --private-key "$CLANKENIZED_PK"
 *
 * The private key is only ever read from the environment. It is never
 * hardcoded here and never printed.
 */
contract Deploy is Script {
    /// @notice The Clanker v5 factory on Base.
    address constant CLANKER_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    /// @notice The 0x AllowanceHolder on Base.
    address constant ALLOWANCE_HOLDER = 0x0000000000001fF3684f28c67538d4D072C22734;
    /// @notice WETH on Base.
    address constant WETH = 0x4200000000000000000000000000000000000006;
    /// @notice Our cut in basis points (100 = 1%).
    uint16 constant COMMISSION_BPS = 100;

    function run() external returns (ZeroExSwapExecutor swapExecutor, VaultFactory vaultFactory) {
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

        vm.startBroadcast(deployerKey);

        swapExecutor = new ZeroExSwapExecutor(ALLOWANCE_HOLDER, WETH);

        // The keeper that prepares the swap route is the deployer itself.
        vaultFactory = new VaultFactory(
            CLANKER_FACTORY,
            address(swapExecutor),
            commissionRecipient,
            COMMISSION_BPS,
            deployer
        );

        vm.stopBroadcast();

        console2.log("deployer", deployer);
        console2.log("ZeroExSwapExecutor", address(swapExecutor));
        console2.log("VaultFactory", address(vaultFactory));
        console2.log("clankerFactory", vaultFactory.clankerFactory());
        console2.log("swapExecutor", vaultFactory.swapExecutor());
        console2.log("commissionRecipient", vaultFactory.commissionRecipient());
        console2.log("commissionBps", vaultFactory.commissionBps());
        console2.log("swapOperator", vaultFactory.swapOperator());
    }
}
