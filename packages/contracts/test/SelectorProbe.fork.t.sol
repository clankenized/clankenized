// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";

/**
 * @dev Stands in for the Clanker factory on the fork: it answers the
 *      reads the vault does and hands the launch calldata back as the
 *      revert reason, so the test can see which selector the vault sends.
 */
contract Recorder {
    fallback() external payable {
        bytes4 sel;
        assembly {
            sel := calldataload(0)
        }
        if (sel == bytes4(0xd0c93a7c)) {
            // tickSpacing() -> 200
            assembly {
                mstore(0, 200)
                return(0, 32)
            }
        } else if (sel == bytes4(0x5a449523)) {
            // nativeLaunchFee() -> 0
            assembly {
                mstore(0, 0)
                return(0, 32)
            }
        } else if (sel == bytes4(0xdd64d24d)) {
            // configVersion() -> 29
            assembly {
                mstore(0, 29)
                return(0, 32)
            }
        } else if (sel == bytes4(0x7f5a7c7b)) {
            // hook() -> the Clanker tax hook
            assembly {
                mstore(0, 0x5e320ea6278107968c119942e57d876c5f922acc)
                return(0, 32)
            }
        } else if (sel == bytes4(0x2a2dae0a)) {
            // tokenDeployer()
            assembly {
                mstore(0, 0xc25ffe6374edcbb5bfca3b9684046a426abce6a)
                return(0, 32)
            }
        } else {
            // anything else: hand the calldata back
            assembly {
                mstore(0, calldataload(0))
                revert(0, 32)
            }
        }
    }
}

contract CalldataForkTest is Test {
    address constant FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    address constant VAULT = 0xa165212E79edBd00fDf0200C3fB98EafA8263Ee7;
    address constant KEEPER = 0x3C82Ecd616a96578Ab320c3ecae3D9b3bc59B057;

    /// @dev The vault that is live on Base sends the selector of the old
    ///      interface — one the factory does not have. That is the whole
    ///      reason every execute() reverted with empty data.
    function test_theDeployedVaultSendsTheWrongSelector() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"), 61505176);

        Recorder recorder = new Recorder();
        vm.etch(FACTORY, address(recorder).code);

        vm.deal(KEEPER, 1 ether);
        vm.prank(KEEPER);
        (bool ok, bytes memory ret) = VAULT.call(abi.encodeWithSignature("execute()"));
        console.log("execute ok:", ok);
        console.log("returned", ret.length, "bytes");
        bytes4 sel;
        assembly {
            sel := mload(add(ret, 0x20))
        }
        console.logBytes4(sel);
        assertEq(sel, bytes4(0x8832be18));
        assertTrue(sel != bytes4(0x527abb34));
    }
}
