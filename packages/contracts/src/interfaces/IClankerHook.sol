// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IClankerHook
 * @notice The slice of the Clanker v5 hook the vault needs.
 * @dev The hook owns the fee slots of every pool. A slot's admin may change
 *      that slot's recipient and its own admin.
 */
interface IClankerHook {
    /// @notice Change the recipient of a fee slot.
    function updateFeeSlotRecipient(bytes32 poolId, uint256 slotIndex, address newRecipient) external;

    /// @notice Change the admin of a fee slot.
    function updateFeeSlotAdmin(bytes32 poolId, uint256 slotIndex, address newAdmin) external;
}
