// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";

/**
 * @notice The launch on a fork of Base — the call the vault makes.
 * @dev The struct widths decide the selector of `createLaunchAndBuy`, so
 *      this test pins the real one: `0x527abb34`. With the wrong width the
 *      factory has no matching function and the call reverts with empty
 *      data — which is what broke every `execute()` before.
 *
 *      The salt is mined for the creator below, so the token address ends
 *      with "cccc" and the factory accepts it.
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

    /// @dev one hop of the launch buy route — the same shape the app sends
    struct SwapDesc {
        uint8 swapType;
        address tokenIn;
        address tokenOut;
        address poolAddress;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }

    function createLaunchAndBuy(LaunchParams calldata, LaunchBuyParams calldata)
        external
        payable
        returns (address token, bytes32 poolId, uint256 amountOut);

    function configVersion() external view returns (uint16);
    function launchTokenInitCodeHash(LaunchParams calldata) external view returns (bytes32);
    function tokenDeployer() external view returns (address);
    function hook() external view returns (address);
}

contract ClankerLaunchForkTest is Test {
    address constant FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    address constant DEPLOYER = 0xc25FfE6374EdcCb5bFCcA3b9684046a426AbCE6A;
    address constant HOOK = 0x5E320eA6278107968C119942E57d876c5F922AcC;

    /// @dev the creator the salt is mined for
    address constant CREATOR = 0x1234567890123456789012345678901234567890;

    /// @dev mined so that the token address ends with "cccc"
    bytes32 constant CREATOR_SALT = 0x00000000000000000000000000000000000000000000000000000000000074f5;
    address constant PREDICTED = 0x4c5f4c22e8cF41006C276D589dB9E582ca55CcCC;
    bytes32 constant INIT_CODE_HASH = 0x55bb4298c42bf1eebd26ee3dd7ecdc9ee6859d2858da367549ca987ffbdafe12;

    uint256 constant PREBUY = 0.01 ether;

    function _params() internal view returns (IClankerFactoryFork.LaunchParams memory) {
        IClankerFactoryFork.FeeSlotInput[] memory feeSlots = new IClankerFactoryFork.FeeSlotInput[](1);
        feeSlots[0] = IClankerFactoryFork.FeeSlotInput({
            recipient: CREATOR,
            admin: CREATOR,
            relativeWeightBps: 10_000,
            isCreator: false
        });

        string[] memory keys = new string[](1);
        keys[0] = "image";
        string[] memory values = new string[](1);
        values[0] = "ipfs://QmWWBgC1q5zuTNK2uetbw6wtwkkx6yywvaJNwye73VF1C3";

        return IClankerFactoryFork.LaunchParams({
            creator: CREATOR,
            feeSlots: feeSlots,
            tokenName: "Clankenized fork test",
            tokenSymbol: "CLZ",
            tokenContractURI: "ipfs://QmR1c9HWwmt9tWFk1GaPynyEGWF4svtuGYBjR6ysXaG6r8",
            creatorSalt: CREATOR_SALT,
            quoteToken: address(0),
            expectedConfigVersion: IClankerFactoryFork(FACTORY).configVersion(),
            deadline: 4102444800,
            metadataEditable: true,
            metadataKeys: keys,
            metadataValues: values,
            taxConfiguration: IClankerFactoryFork.TaxConfiguration({
                buyTaxRate: 1_500_000,
                sellTaxRate: 1_500_000,
                creatorAllocationShare: 100_000_000,
                burnAllocationShare: 0,
                dividendAllocationShare: 0,
                integratorAllocationShare: 0,
                minimumDividendHolding: 0
            }),
            creatorFeeRecipient: CREATOR,
            integratorFeeRecipient: address(0),
            antiSnipeEnabled: false
        });
    }

    function _route(address token) internal pure returns (bytes memory) {
        IClankerFactoryFork.SwapDesc[] memory hops = new IClankerFactoryFork.SwapDesc[](1);
        hops[0] = IClankerFactoryFork.SwapDesc({
            swapType: 2,
            tokenIn: address(0),
            tokenOut: token,
            poolAddress: address(0),
            fee: 0,
            tickSpacing: 200,
            hooks: HOOK,
            hookData: ""
        });
        return abi.encode(hops);
    }

    /// @dev The launch works on the fork: the token is deployed and the
    ///      prebuy is bought. This is the call the vault makes inside
    ///      `execute()` — with the selector the factory really has.
    function test_theLaunchSucceedsOnTheFork() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));

        IClankerFactoryFork.LaunchParams memory params = _params();

        // the salt is only good for these exact launch parameters
        assertEq(IClankerFactoryFork(FACTORY).launchTokenInitCodeHash(params), INIT_CODE_HASH);
        bytes32 scoped = keccak256(abi.encode(CREATOR, CREATOR_SALT));
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DEPLOYER, scoped, INIT_CODE_HASH)))));
        assertEq(predicted, PREDICTED);
        assertEq(uint16(uint160(predicted)), uint16(0xcccc));

        IClankerFactoryFork.LaunchBuyParams memory buy = IClankerFactoryFork.LaunchBuyParams({
            fundingToken: address(0),
            amountIn: PREBUY,
            minAmountOut: 1,
            routeData: _route(predicted)
        });

        vm.deal(CREATOR, PREBUY);
        vm.prank(CREATOR, CREATOR);
        (bool ok, bytes memory ret) = FACTORY.call{value: PREBUY}(
            abi.encodeWithSelector(IClankerFactoryFork.createLaunchAndBuy.selector, params, buy)
        );
        assertTrue(ok);
        (address token,, uint256 bought) = abi.decode(ret, (address, bytes32, uint256));
        console.log("token", token);
        console.log("bought", bought);
        assertEq(token, predicted);
        assertGt(bought, 0);
    }

    /// @dev The bug this fork test was written for: with
    ///      `minimumDividendHolding` as `uint32` the selector changes and
    ///      the factory does not know the function any more.
    function test_theWrongSelectorIsNotAFunction() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));

        IClankerFactoryFork.LaunchParams memory params = _params();
        IClankerFactoryFork.LaunchBuyParams memory buy = IClankerFactoryFork.LaunchBuyParams({
            fundingToken: address(0),
            amountIn: PREBUY,
            minAmountOut: 1,
            routeData: _route(PREDICTED)
        });

        // the selector of the same call with `uint32 minimumDividendHolding`
        bytes4 wrong = bytes4(0x8832be18);
        vm.deal(CREATOR, PREBUY);
        vm.prank(CREATOR, CREATOR);
        (bool ok, bytes memory ret) = FACTORY.call{value: PREBUY}(
            abi.encodeWithSelector(wrong, params, buy)
        );
        assertFalse(ok);
        // the factory has no such function: it reverts with empty data
        assertEq(ret.length, 0);
    }
}
