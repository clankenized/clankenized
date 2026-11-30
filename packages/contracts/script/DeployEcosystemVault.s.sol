// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {EcosystemVault} from "../src/EcosystemVault.sol";

/**
 * @notice Deploys the ecosystem staking vault on Base.
 *
 * The vault stakes CLANKENIZED and shares the ecosystem tokens that the
 * project buys with the Clanker fees it collects. Three values decide the
 * deployment:
 *
 *   ECOSYSTEM_STAKE_TOKEN      the CLANKENIZED token that is staked
 *   ECOSYSTEM_ALLOWANCE_HOLDER the 0x AllowanceHolder the vault buys with
 *   ECOSYSTEM_ADMIN            the address that buys, claims and recovers
 *
 * Usage:
 *   ECOSYSTEM_ADMIN=0x… \
 *   CLANKENIZED_PK=0x… forge script script/DeployEcosystemVault.s.sol:DeployEcosystemVault \
 *     --rpc-url "$BASE_RPC_URL" --broadcast --private-key "$CLANKENIZED_PK"
 *
 * The private key is only ever read from the environment. It is never
 * hardcoded here and never printed.
 */
contract DeployEcosystemVault is Script {
    /// @notice The CLANKENIZED token on Base.
    address constant CLANKENIZED_TOKEN = 0x4A2036917F388A340a79D317B9B962358401cCcc;
    /// @notice The 0x AllowanceHolder on Base.
    address constant ALLOWANCE_HOLDER = 0x0000000000001fF3684f28c67538d4D072C22734;
    /// @notice The default admin: the creator of the CLANKENIZED launch.
    address constant ADMIN = 0x6E81796d901BABa5BFAF000B38824d5a15e72875;

    function run() external returns (EcosystemVault vault) {
        uint256 deployerKey;
        try vm.envUint("CLANKENIZED_PK") returns (uint256 key) {
            deployerKey = key;
        } catch {
            deployerKey = vm.envUint("KEEPER_PRIVATE_KEY");
        }
        address deployer = vm.addr(deployerKey);

        address stakeToken = vm.envOr("ECOSYSTEM_STAKE_TOKEN", CLANKENIZED_TOKEN);
        address allowanceHolder = vm.envOr("ECOSYSTEM_ALLOWANCE_HOLDER", ALLOWANCE_HOLDER);
        address admin = vm.envOr("ECOSYSTEM_ADMIN", ADMIN);

        // a wrong address would only fail later, in the middle of a swap
        require(stakeToken.code.length > 0, "stake token has no code");
        require(allowanceHolder.code.length > 0, "allowance holder has no code");
        require(admin != address(0), "admin is the zero address");

        vm.startBroadcast(deployerKey);

        vault = new EcosystemVault(stakeToken, allowanceHolder, admin);

        vm.stopBroadcast();

        console2.log("deployer", deployer);
        console2.log("EcosystemVault", address(vault));
        console2.log("stakeToken", vault.stakeToken());
        console2.log("allowanceHolder", vault.allowanceHolder());
        console2.log("admin", vault.admin());
    }
}
