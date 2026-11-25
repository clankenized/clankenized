// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IClankerFactory
 * @notice The slice of the Clanker v5 factory that the vault needs.
 * @dev Only the v5 tax-launchpad factory on Base is supported.
 */
interface IClankerFactory {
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
        // uint256, not uint32: the width is part of the function selector.
        // A narrower type here changes the selector of `createLaunchAndBuy`
        // and the factory would not recognise the call at all.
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

    function configVersion() external view returns (uint64);

    function nativeLaunchFee() external view returns (uint256);

    function tokenDeployer() external view returns (address);

    /// @notice The tax launch hook — it owns the fee slots of every pool.
    function hook() external view returns (address);

    /// @notice The tick spacing every launch pool uses.
    function tickSpacing() external view returns (int24);

    /// @notice Whether this factory has recorded a completed launch.
    function isLaunchToken(address token) external view returns (bool);

    /// @notice The creator of a launched token.
    function currentCreatorOf(address token) external view returns (address currentCreator);

    function createLaunchAndBuy(LaunchParams calldata launchParams, LaunchBuyParams calldata launchBuyParams)
        external
        payable
        returns (address token, bytes32 poolId, uint256 tokensBought);

    function launchTokenInitCodeHash(LaunchParams calldata launchParams) external view returns (bytes32);

    /// @notice The creator proposes to hand the creator rights over.
    function proposeCreatorRightsTransfer(address token, address newCreator) external;

    /// @notice Where the creator's own share of the tax goes.
    function setCreatorFeeRecipient(address token, address newCreatorFeeRecipient) external;
}
