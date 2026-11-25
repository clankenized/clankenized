// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IClankerFactory} from "../src/interfaces/IClankerFactory.sol";

/**
 * @notice Guards the interface against the Clanker v5 factory on Base.
 * @dev The struct widths are part of the function selector: if one of them
 *      is wrong the factory does not recognise the call and reverts with
 *      empty data, which is nearly impossible to read from the outside.
 */
contract ClankerInterfaceTest is Test {
    /// @dev the selector of the deployed factory's `createLaunchAndBuy`
    bytes4 constant REAL_SELECTOR = 0x527abb34;

    function test_createLaunchAndBuySelectorMatches() public pure {
        assertEq(IClankerFactory.createLaunchAndBuy.selector, REAL_SELECTOR);
    }

    function test_launchBuySelectorMatches() public pure {
        // (address,uint256,uint256,bytes)
        assertEq(
            bytes4(keccak256("createLaunchAndBuy((address,(address,address,uint16,bool)[],string,string,string,bytes32,address,uint64,uint64,bool,string[],string[],(uint32,uint32,uint32,uint32,uint32,uint32,uint256),address,address,bool),(address,uint256,uint256,bytes))")),
            REAL_SELECTOR
        );
    }
}
