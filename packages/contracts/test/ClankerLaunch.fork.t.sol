// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";

/**
 * @notice The launch of the Bankr migration on a fork of Base.
 * @dev The vault calls the Clanker factory from inside `execute()`. The
 *      struct widths decide the selector of that call, so this test pins
 *      the real one: `0x527abb34`. With the wrong width the factory has no
 *      matching function and the call reverts with empty data.
 *
 *      forge test --fork-url $BASE_RPC_URL --match-contract ClankerLaunchForkTest -vv
 */
interface IClankerFactoryFork {
    struct FeeSlotInput {
        address recipient;
        address admin;
        uint16 relativeWeightBps;
        bool isCreator;
    }

    struct TaxConfiguration {
        uint32 buyTaxRate;
        uint32 sellTaxRate;
        uint32 creatorAllocationShare;
        uint32 burnAllocationShare;
        uint32 dividendAllocationShare;
        uint32 integratorAllocationShare;
        uint256 minimumDividendHolding;
    }

    struct LaunchParams {
        address creator;
        FeeSlotInput[] feeSlots;
        string tokenName;
        string tokenSymbol;
        string tokenContractURI;
        bytes32 creatorSalt;
        address quoteToken;
        uint64 expectedConfigVersion;
        uint64 deadline;
        bool metadataEditable;
        string[] metadataKeys;
        string[] metadataValues;
        TaxConfiguration taxConfiguration;
        address creatorFeeRecipient;
        address integratorFeeRecipient;
        bool antiSnipeEnabled;
    }

    struct LaunchBuyParams {
        address fundingToken;
        uint256 amountIn;
        uint256 minAmountOut;
        bytes routeData;
    }

    function createLaunchAndBuy(LaunchParams calldata, LaunchBuyParams calldata)
        external
        payable
        returns (address token, bytes32 poolId, uint256 amountOut);

    function configVersion() external view returns (uint16);
}

interface IMigrationVaultFork {
    struct MigrationTerms {
        address oldToken;
        uint16 taxBps;
        address feeSlotRecipient;
        address feeSlotAdmin;
        uint16 minSupplyBps;
        uint64 collectionDeadline;
    }

    function migrationTerms() external view returns (MigrationTerms memory);

    function launchTermsView()
        external
        view
        returns (
            address oldToken,
            string memory tokenName,
            string memory tokenSymbol,
            string memory tokenContractURI,
            bool metadataEditable,
            bytes32 creatorSalt,
            address quoteToken,
            bool antiSnipeEnabled,
            uint64 collectionDeadline,
            uint256 minSwapOut,
            uint256 minPrebuyRate
        );

    function launchMetadata() external view returns (string[] memory keys, string[] memory values);
    function launchRouteData() external view returns (bytes memory);
}

contract ClankerLaunchForkTest is Test {
    address constant FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    address constant VAULT = 0xa165212E79edBd00fDf0200C3fB98EafA8263Ee7;

    /// @dev the prebuy of the Bankr migration
    uint256 constant PREBUY = 5585284627917602;

    /// @dev the block where the keeper prepared the route the last time
    uint256 constant KEEPER_BLOCK = 61505176;

    function _params() internal view returns (IClankerFactoryFork.LaunchParams memory) {
        IMigrationVaultFork vault = IMigrationVaultFork(VAULT);
        (
            , string memory tokenName, string memory tokenSymbol, string memory tokenContractURI, bool metadataEditable,
            bytes32 creatorSalt, address quoteToken, bool antiSnipeEnabled, uint64 deadline, ,
        ) = vault.launchTermsView();
        (string[] memory keys, string[] memory values) = vault.launchMetadata();
        IMigrationVaultFork.MigrationTerms memory mt = vault.migrationTerms();

        IClankerFactoryFork.FeeSlotInput[] memory feeSlots = new IClankerFactoryFork.FeeSlotInput[](1);
        feeSlots[0] = IClankerFactoryFork.FeeSlotInput({
            recipient: mt.feeSlotRecipient,
            admin: VAULT,
            relativeWeightBps: 10_000,
            isCreator: false
        });

        uint32 taxRate = uint32(uint256(mt.taxBps) * 10_000);

        return IClankerFactoryFork.LaunchParams({
            creator: VAULT,
            feeSlots: feeSlots,
            tokenName: tokenName,
            tokenSymbol: tokenSymbol,
            tokenContractURI: tokenContractURI,
            creatorSalt: creatorSalt,
            quoteToken: quoteToken,
            expectedConfigVersion: IClankerFactoryFork(FACTORY).configVersion(),
            deadline: deadline,
            metadataEditable: metadataEditable,
            metadataKeys: keys,
            metadataValues: values,
            taxConfiguration: IClankerFactoryFork.TaxConfiguration({
                buyTaxRate: taxRate,
                sellTaxRate: taxRate,
                creatorAllocationShare: 100_000_000,
                burnAllocationShare: 0,
                dividendAllocationShare: 0,
                integratorAllocationShare: 0,
                minimumDividendHolding: 0
            }),
            creatorFeeRecipient: mt.feeSlotRecipient,
            integratorFeeRecipient: address(0),
            antiSnipeEnabled: antiSnipeEnabled
        });
    }

    /// @dev The launch works on the fork: the token is deployed and the
    ///      prebuy is bought. This is the call the vault makes inside
    ///      `execute()` — with the selector the factory really has.
    function test_theLaunchSucceedsOnTheFork() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"), KEEPER_BLOCK);

        IClankerFactoryFork.LaunchParams memory params = _params();
        IClankerFactoryFork.LaunchBuyParams memory buy = IClankerFactoryFork.LaunchBuyParams({
            fundingToken: address(0),
            amountIn: PREBUY,
            minAmountOut: 1,
            routeData: IMigrationVaultFork(VAULT).launchRouteData()
        });

        vm.deal(VAULT, PREBUY);
        vm.prank(VAULT, VAULT);
        (bool ok, bytes memory ret) = FACTORY.call{value: PREBUY}(
            abi.encodeWithSelector(IClankerFactoryFork.createLaunchAndBuy.selector, params, buy)
        );
        assertTrue(ok);
        (address token,, uint256 bought) =
            abi.decode(ret, (address, bytes32, uint256));
        console.log("token", token);
        console.log("bought", bought);
        assertGt(bought, 0);
    }

    /// @dev The bug this fork test was written for: with
    ///      `minimumDividendHolding` as `uint32` the selector changes and
    ///      the factory does not know the function any more.
    function test_theWrongSelectorIsNotAFunction() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"), KEEPER_BLOCK);

        IClankerFactoryFork.LaunchParams memory params = _params();
        IClankerFactoryFork.LaunchBuyParams memory buy = IClankerFactoryFork.LaunchBuyParams({
            fundingToken: address(0),
            amountIn: PREBUY,
            minAmountOut: 1,
            routeData: IMigrationVaultFork(VAULT).launchRouteData()
        });

        // the selector of the same call with `uint32 minimumDividendHolding`
        bytes4 wrong = bytes4(0x8832be18);
        vm.deal(VAULT, PREBUY);
        vm.prank(VAULT, VAULT);
        (bool ok, bytes memory ret) = FACTORY.call{value: PREBUY}(
            abi.encodeWithSelector(wrong, params, buy)
        );
        assertFalse(ok);
        // the factory has no such function: it reverts with empty data
        assertEq(ret.length, 0);
    }
}
