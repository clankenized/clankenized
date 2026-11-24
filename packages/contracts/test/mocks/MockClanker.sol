// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IClankerFactory} from "../../src/interfaces/IClankerFactory.sol";
import {IClankerHook} from "../../src/interfaces/IClankerHook.sol";
import {MockNewToken} from "./MockTokens.sol";

/// @notice A stand-in for the Clanker v5 factory: it records what it was
///         called with and hands out a mock token.
contract MockClankerFactory is IClankerFactory {
    uint64 public configVersion = 26;
    address public tokenDeployer = address(0xD3);
    uint256 public nativeLaunchFee = 0;

    /// @notice tokens minted per wei of prebuy (1 ETH -> 1,000,000 tokens)
    uint256 public tokensPerEth = 1_000_000 * 1e18;

    LaunchParams public lastLaunchParams;
    LaunchBuyParams public lastLaunchBuyParams;
    address public lastCaller;
    bool public called;

    MockNewToken public newToken;

    error InsufficientValue();

    /// @notice The hook that owns the fee slots.
    MockClankerHook public hookContract;

    /// @notice The tick spacing every launch pool uses.
    int24 public tickSpacing = 200;

    function setNativeLaunchFee(uint256 fee) external {
        nativeLaunchFee = fee;
    }

    function setHook(MockClankerHook hook_) external {
        hookContract = hook_;
    }

    function hook() external view returns (address) {
        return address(hookContract);
    }

    function isLaunchToken(address token) external view returns (bool) {
        return token == address(newToken);
    }

    function currentCreatorOf(address token) external view returns (address) {
        require(token == address(newToken), "not a launch token");
        return rightsHolder;
    }

    /// @notice The creator rights of the last launch — the vault is the creator.
    function lastCreatorRights() external view returns (address) {
        return rightsHolder;
    }

    // ── the creator rights ──
    address public pendingCreator;
    address public creatorFeeRecipient;
    address public rightsHolder;

    function proposeCreatorRightsTransfer(address token, address newCreator) external {
        require(msg.sender == rightsHolder, "not the creator");
        pendingCreator = newCreator;
    }

    function acceptCreatorRightsTransfer(address token) external {
        require(msg.sender == pendingCreator, "not the pending creator");
        rightsHolder = pendingCreator;
        pendingCreator = address(0);
    }

    function setCreatorFeeRecipient(address token, address newRecipient) external {
        require(msg.sender == rightsHolder, "not the creator");
        creatorFeeRecipient = newRecipient;
    }

    /// @notice The auto-getters skip array members, so expose them explicitly.
    function lastFeeSlots() external view returns (FeeSlotInput[] memory) {
        return lastLaunchParams.feeSlots;
    }

    function lastMetadataKeys() external view returns (string[] memory) {
        return lastLaunchParams.metadataKeys;
    }

    function lastMetadataValues() external view returns (string[] memory) {
        return lastLaunchParams.metadataValues;
    }

    function lastRouteData() external view returns (bytes memory) {
        return lastLaunchBuyParams.routeData;
    }

    function lastAmountIn() external view returns (uint256) {
        return lastLaunchBuyParams.amountIn;
    }

    function lastFundingToken() external view returns (address) {
        return lastLaunchBuyParams.fundingToken;
    }

    constructor() {
        newToken = new MockNewToken();
    }

    function launchTokenInitCodeHash(LaunchParams calldata) external pure returns (bytes32) {
        return keccak256("initcode");
    }

    function createLaunchAndBuy(LaunchParams calldata launchParams, LaunchBuyParams calldata launchBuyParams)
        external
        payable
        returns (address token, bytes32 poolId, uint256 tokensBought)
    {
        if (msg.value < launchBuyParams.amountIn + nativeLaunchFee) revert InsufficientValue();

        lastLaunchParams = launchParams;
        lastLaunchBuyParams = launchBuyParams;
        lastCaller = msg.sender;
        called = true;
        // the creator of the new token holds the creator rights
        rightsHolder = launchParams.creator;
        creatorFeeRecipient = launchParams.creatorFeeRecipient;

        tokensBought = (launchBuyParams.amountIn * tokensPerEth) / 1e18;
        newToken.mint(msg.sender, tokensBought);

        token = address(newToken);
        poolId = keccak256(abi.encode(token, block.timestamp));

        // the hook owns the fee slots — the launch created one
        if (address(hookContract) != address(0) && launchParams.feeSlots.length > 0) {
            hookContract.setSlot(
                poolId, 0, launchParams.feeSlots[0].recipient, launchParams.feeSlots[0].admin
            );
        }
    }
}

/// @notice A stand-in for the Clanker hook: it keeps the fee slots.
contract MockClankerHook is IClankerHook {
    struct Slot {
        address recipient;
        address admin;
    }

    mapping(bytes32 => Slot[]) public slots;

    function setSlot(bytes32 poolId, uint256 index, address recipient, address admin) external {
        Slot[] storage list = slots[poolId];
        while (list.length <= index) {
            list.push(Slot({recipient: address(0), admin: address(0)}));
        }
        list[index] = Slot({recipient: recipient, admin: admin});
    }

    /// @notice The auto-getter of a struct array omits the members, so the
    ///         slot is read through this one.
    function slot(bytes32 poolId, uint256 slotIndex) external view returns (address recipient, address admin) {
        Slot storage s = slots[poolId][slotIndex];
        return (s.recipient, s.admin);
    }

    function updateFeeSlotRecipient(bytes32 poolId, uint256 slotIndex, address newRecipient) external {
        Slot storage slot = slots[poolId][slotIndex];
        require(msg.sender == slot.admin, "not the slot admin");
        slot.recipient = newRecipient;
    }

    function updateFeeSlotAdmin(bytes32 poolId, uint256 slotIndex, address newAdmin) external {
        Slot storage slot = slots[poolId][slotIndex];
        require(msg.sender == slot.admin, "not the slot admin");
        slot.admin = newAdmin;
    }
}

/// @notice A stand-in for the swap executor: it takes the old tokens and
///         pays out ETH at a fixed rate.
contract MockSwapExecutor {
    uint256 public ethPerToken = 1e12; // 1 token -> 1e12 wei (a 1e-6 price)
    /// @dev how much of the balance the route sells — below 10000 the rest is
    ///      left behind, which is what a route that does not match the balance
    ///      looks like
    uint256 public sellBps = 10_000;

    function setEthPerToken(uint256 value) external {
        ethPerToken = value;
    }

    function setSellBps(uint256 value) external {
        sellBps = value;
    }

    error BadPrice();
    error TransferFailed();

    function swap(address tokenIn, uint256 amountIn, uint256 minAmountOut, address recipient, bytes calldata)
        external
        payable
        returns (uint256 amountOut)
    {
        uint256 sold = (amountIn * sellBps) / 10_000;
        amountOut = (sold * ethPerToken) / 1e18;
        if (amountOut < minAmountOut) revert BadPrice();

        (bool ok,) = tokenIn.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), sold));
        if (!ok) revert TransferFailed();

        (bool sent,) = payable(recipient).call{value: amountOut}("");
        if (!sent) revert TransferFailed();
    }

    receive() external payable {}
}
