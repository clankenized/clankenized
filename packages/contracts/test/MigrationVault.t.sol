// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MigrationVault} from "../src/MigrationVault.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockERC20, MockNewToken} from "./mocks/MockTokens.sol";
import {MockClankerFactory, MockSwapExecutor, MockClankerHook } from "./mocks/MockClanker.sol";
import {IClankerFactory} from "../src/interfaces/IClankerFactory.sol";

contract MigrationVaultTest is Test {
    MockERC20 internal oldToken;
    MockClankerFactory internal factory;
    MockSwapExecutor internal executor;
    VaultFactory internal vaultFactory;
    MigrationVault internal vault;
    bytes32 internal migrationId = keccak256("migration-1");

    uint256 internal creatorPk = 0xA11CE;
    address internal creator;
    address internal admin = makeAddr("admin");
    address internal commission = makeAddr("commission");
    address internal holder = makeAddr("holder");
    address internal operator = makeAddr("operator");
    uint256 internal constant TOTAL_SUPPLY = 2_000_000e18; // minted to the holder and to this contract
    uint256 internal constant MIN_COLLECTED = (TOTAL_SUPPLY * MIN_SUPPLY_BPS) / 10_000;
    uint16 internal constant TAX_BPS = 150; // 1.5%
    uint16 internal constant MIN_SUPPLY_BPS = 1000; // 10% of the supply

    /// @dev An address that is empty on the chain we fork from.
    ///
    ///      `makeAddr` derives a fixed address from the label, and one of
    ///      those addresses is a real contract on Base — it forwards the
    ///      money it receives, so the balance of the recipient is 0 again
    ///      right after the sweep. A fresh address keeps the test honest on
    ///      a fork and off it.
    function _emptyAddress(string memory tag) internal returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(tag, block.timestamp, address(this))))));
    }

    function setUp() public {
        // the creator signs with creatorPk, so its address has to match
        creator = vm.addr(creatorPk);

        oldToken = new MockERC20();
        factory = new MockClankerFactory();
        executor = new MockSwapExecutor();
        // one vault per migration, deployed by the factory
        vaultFactory = new VaultFactory(address(factory), address(executor), commission, 100, operator); // 1% commission
        vault = MigrationVault(payable(vaultFactory.deployMigration(migrationId)));
        // the hook owns the fee slots of every pool
        factory.setHook(new MockClankerHook());

        oldToken.mint(address(this), TOTAL_SUPPLY / 2);
        oldToken.mint(holder, TOTAL_SUPPLY / 2);
        vm.deal(address(executor), 100 ether);
        executor.setEthPerToken(1e11); // 1 old token -> 1e11 wei
    }

    /* ── helpers ──────────────────────────────────────────────────────── */

    function _migrationTerms(uint64 deadline) internal view returns (MigrationVault.MigrationTerms memory) {
        return MigrationVault.MigrationTerms({
            oldToken: address(oldToken),
            taxBps: TAX_BPS,
            feeSlotRecipient: creator,
            feeSlotAdmin: admin,
            minSupplyBps: MIN_SUPPLY_BPS,
            collectionDeadline: deadline
        });
    }

    function _launchTerms(uint64 deadline) internal view returns (MigrationVault.LaunchTerms memory) {
        string[] memory keys = new string[](1);
        string[] memory values = new string[](1);
        keys[0] = "description";
        values[0] = "migrated token";
        return MigrationVault.LaunchTerms({
            oldToken: address(oldToken),
            tokenName: "Migrated",
            tokenSymbol: "MIG",
            tokenContractURI: "ipfs://Qm-test",
            metadataEditable: true,
            metadataKeys: keys,
            metadataValues: values,
            creatorSalt: keccak256("salt"),
            quoteToken: address(0),
            antiSnipeEnabled: false,
            collectionDeadline: deadline,
            routeData: _canonicalRoute(),
            minSwapOut: 1,
            // the mock buys 1,000,000 tokens per ETH — a tenth of that is a
            // floor the launch can clear
            minPrebuyRate: 1e23
        });
    }

    /// @dev The launch buy route the vault accepts: one hop, native ETH into
    ///      the launch pool of the token that is about to be created.
    function _canonicalRoute() internal view returns (bytes memory) {
        return _route(address(factory.newToken()));
    }

    function _route(address tokenOut) internal view returns (bytes memory) {
        return _customRoute(
            2, address(0), tokenOut, address(0), 0, factory.tickSpacing(), address(factory.hookContract()), ""
        );
    }

    function _customRoute(
        uint8 swapType,
        address tokenIn,
        address tokenOut,
        address poolAddress,
        uint24 fee,
        int24 tickSpacing,
        address hooks,
        bytes memory hookData
    ) internal pure returns (bytes memory) {
        MigrationVault.SwapDesc[] memory descs = new MigrationVault.SwapDesc[](1);
        descs[0] = MigrationVault.SwapDesc({
            swapType: swapType,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            poolAddress: poolAddress,
            fee: fee,
            tickSpacing: tickSpacing,
            hooks: hooks,
            hookData: hookData
        });
        return abi.encode(descs);
    }

    /// @dev the launch terms without a slippage floor — the vault refuses them.
    function _launchTermsWithoutFloor(uint64 deadline) internal view returns (MigrationVault.LaunchTerms memory) {
        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.minSwapOut = 0;
        return terms;
    }

    /// @dev the launch terms without a prebuy floor — the vault refuses them.
    function _launchTermsWithoutPrebuyFloor(uint64 deadline) internal view returns (MigrationVault.LaunchTerms memory) {
        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.minPrebuyRate = 0;
        return terms;
    }

    /// @dev forge-std returns (v, r, s); the contract wants the 65-byte form.
    function _sign(uint256 pk, bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _submitMigrationTerms(uint64 deadline) internal {
        MigrationVault.MigrationTerms memory terms = _migrationTerms(deadline);
        vault.submitMigrationTerms(terms, _sign(creatorPk, vault.migrationTermsDigest(terms)));
    }

    function _submitLaunchTerms(uint64 deadline) internal {
        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        vault.submitLaunchTerms(terms, _sign(creatorPk, vault.launchTermsDigest(terms)));
    }

    function _signAndSubmitLaunchTerms(MigrationVault.LaunchTerms memory terms, uint64 deadline) internal {
        vault.submitLaunchTerms(terms, _sign(creatorPk, vault.launchTermsDigest(terms)));
    }

    /// @dev The keeper runs the migration — only the keeper and the creator
    ///      may call execute().
    function _execute() internal {
        vm.prank(operator);
        vault.execute();
    }

    function _prepareRoute() internal {
        vm.prank(operator);
        vault.prepareSwap(hex"1234", block.timestamp + 5 minutes);
    }

    function _deposit(address who, uint256 amount) internal {
        vm.startPrank(who);
        oldToken.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    /* ── the migration terms ──────────────────────────────────────────── */

    function test_SubmitMigrationTerms_SnapshotsTheSupply() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        assertTrue(vault.migrationTermsSet());
        assertEq(vault.supplySnapshot(), TOTAL_SUPPLY);
        assertEq(vault.minCollected(), MIN_COLLECTED);
        (address oldToken_, uint16 taxBps, address feeSlotRecipient, address feeSlotAdmin, uint16 minSupplyBps, uint64 dl) =
            vault.migrationTerms();
        assertEq(oldToken_, address(oldToken));
        assertEq(taxBps, TAX_BPS);
        assertEq(feeSlotRecipient, creator);
        assertEq(feeSlotAdmin, admin);
        assertEq(minSupplyBps, MIN_SUPPLY_BPS);
        assertEq(dl, deadline);
    }

    function test_RevertWhen_MigrationTermsAreSignedBySomebodyElse() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        MigrationVault.MigrationTerms memory terms = _migrationTerms(deadline);
        bytes memory sig = _sign(0xB0B, vault.migrationTermsDigest(terms));

        vm.expectRevert(MigrationVault.InvalidSignature.selector);
        vault.submitMigrationTerms(terms, sig);
    }

    function test_RevertWhen_MigrationTermsAreSubmittedTwice() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        MigrationVault.MigrationTerms memory terms = _migrationTerms(deadline);
        bytes memory sig = _sign(creatorPk, vault.migrationTermsDigest(terms));
        vm.expectRevert(MigrationVault.AlreadySubmitted.selector);
        vault.submitMigrationTerms(terms, sig);
    }

    function test_RevertWhen_TheOldTokenHasNoSupply() public {
        address empty = address(new MockERC20());
        uint64 deadline = uint64(block.timestamp + 1 days);
        MigrationVault.MigrationTerms memory terms = _migrationTerms(deadline);
        terms.oldToken = empty;
        bytes memory sig = _sign(creatorPk, vault.migrationTermsDigest(terms));

        vm.expectRevert(MigrationVault.ZeroSupply.selector);
        vault.submitMigrationTerms(terms, sig);
    }

    function test_RevertWhen_TheTaxIsOutOfBounds() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        MigrationVault.MigrationTerms memory terms = _migrationTerms(deadline);
        terms.taxBps = 50; // 0.5% — below the 1% floor
        bytes memory sig = _sign(creatorPk, vault.migrationTermsDigest(terms));

        vm.expectRevert(MigrationVault.InvalidTax.selector);
        vault.submitMigrationTerms(terms, sig);
    }

    /* ── the collection ───────────────────────────────────────────────── */

    function test_Deposit() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        _deposit(holder, MIN_COLLECTED);

        assertEq(vault.deposits(holder), MIN_COLLECTED);
        assertEq(vault.totalDeposited(), MIN_COLLECTED);
        assertEq(oldToken.balanceOf(address(vault)), MIN_COLLECTED);
    }

    function test_RevertWhen_TheTokenTakesAFeeOnTransfer() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        oldToken.setTransferFeeBps(100); // 1%

        vm.startPrank(holder);
        oldToken.approve(address(vault), 100_000e18);
        vm.expectRevert(MigrationVault.FeeOnTransferToken.selector);
        vault.deposit(100_000e18);
        vm.stopPrank();
    }

    function test_RevertWhen_RefundingBeforeTheDeadline() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        vm.prank(holder);
        vm.expectRevert(MigrationVault.TooEarly.selector);
        vault.refund();
    }

    function test_RefundAfterTheDeadline() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        vm.warp(deadline + 1);

        vm.prank(holder);
        vault.refund();

        assertEq(vault.deposits(holder), 0);
        assertEq(vault.totalDeposited(), 0);
        assertEq(oldToken.balanceOf(holder), TOTAL_SUPPLY / 2);
    }

    function test_CancelThenRefund() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        vm.prank(creator);
        vault.cancel();

        vm.prank(holder);
        vault.refund();
        assertEq(oldToken.balanceOf(holder), TOTAL_SUPPLY / 2);
    }

    function test_RevertWhen_SomebodyElseCancels() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        vm.prank(holder);
        vm.expectRevert(MigrationVault.NotCreator.selector);
        vault.cancel();
    }

    /* ── the launch terms ─────────────────────────────────────────────── */

    function test_RevertWhen_TheLaunchTermsComeBeforeTheMinimum() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, 1e18); // far below 10%

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.MinimumNotReached.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /// @notice A launch without a slippage floor is refused — the single swap
    ///         that turns the holders' deposit into ETH has to have a floor.
    function test_RevertWhen_TheLaunchTermsHaveNoSlippageFloor() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTermsWithoutFloor(deadline);
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.NoSlippageFloor.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /// @notice The vault is the creator of the new token, so the creator rights
    ///         live in it — the old creator can hand them over.
    function test_TheOldCreatorCanHandOverTheCreatorRights() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        // the vault is the creator
        assertEq(factory.lastCreatorRights(), address(vault));

        address newCreator = makeAddr("newCreator");
        vm.prank(creator);
        vault.proposeCreatorRightsTransfer(newCreator);

        // the receiver accepts it on the Clanker factory itself — the factory
        // only accepts a transfer from the pending creator
        address newToken = vault.newToken();
        vm.prank(newCreator);
        factory.acceptCreatorRightsTransfer(newToken);
        assertEq(factory.lastCreatorRights(), newCreator);
    }

    /// @notice Only the old creator may hand over the rights.
    function test_RevertWhen_SomebodyElseHandsOverTheCreatorRights() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MigrationVault.NotCreator.selector);
        vault.proposeCreatorRightsTransfer(makeAddr("newCreator"));
    }

    /// @notice The creator's own share of the tax can be moved, e.g. to a
    ///         multisig.
    function test_TheOldCreatorCanMoveTheCreatorFeeRecipient() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        address to = _emptyAddress("multisig");
        vm.prank(creator);
        vault.setCreatorFeeRecipient(to);
        assertEq(factory.creatorFeeRecipient(), to);
    }

    /// @notice The ETH the vault holds can be sent out once the migration is
    ///         over — otherwise it would sit in the contract forever.
    function test_TheCreatorCanSweepTheEthAfterTheDeadline() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        vm.deal(address(vault), 1 ether);

        address to = _emptyAddress("treasury");
        vm.warp(deadline + 1);
        vm.prank(creator);
        vault.sweepEth(to);

        assertEq(to.balance, 1 ether);
        assertEq(address(vault).balance, 0);
    }

    /// @notice The same after the launch.
    function test_TheCreatorCanSweepTheEthAfterTheLaunch() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        vm.deal(address(vault), 2 ether);
        address to = _emptyAddress("treasury");
        vm.prank(creator);
        vault.sweepEth(to);

        assertEq(to.balance, 2 ether);
    }

    /// @notice The same after a cancellation.
    function test_TheCreatorCanSweepTheEthAfterACancel() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        vm.deal(address(vault), 1 ether);

        vm.prank(creator);
        vault.cancel();

        address to = _emptyAddress("treasury");
        vm.prank(creator);
        vault.sweepEth(to);
        assertEq(to.balance, 1 ether);
    }

    /// @notice While the migration is still running the ETH may be needed for
    ///         the launch, so it stays.
    function test_RevertWhen_TheEthIsSweptWhileTheMigrationIsRunning() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        vm.deal(address(vault), 1 ether);

        vm.prank(creator);
        vm.expectRevert(MigrationVault.TooEarly.selector);
        vault.sweepEth(_emptyAddress("treasury"));
    }

    /// @notice Only the creator may move the ETH.
    function test_RevertWhen_SomebodyElseSweepsTheEth() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        vm.deal(address(vault), 1 ether);
        vm.warp(deadline + 1);

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MigrationVault.NotCreator.selector);
        vault.sweepEth(_emptyAddress("treasury"));
    }

    /// @notice The collection closes with the launch terms: the route is fixed
    ///         by then, so the balance it was built for must not change.
    function test_RevertWhen_ADepositComesAfterTheLaunchTerms() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);

        vm.startPrank(holder);
        oldToken.approve(address(vault), 1e18);
        vm.expectRevert(MigrationVault.CollectionClosed.selector);
        vault.deposit(1e18);
        vm.stopPrank();
    }

    /// @notice A route that does not sell the whole balance must not strand
    ///         the old tokens in the vault — the execution reverts instead.
    function test_Execute_RevertsWhenTheRouteLeavesTokensBehind() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        // the route only sells half of the balance
        executor.setSellBps(5_000);

        vm.expectRevert(MigrationVault.SwapFailed.selector);
        _execute();
    }

    function test_RevertWhen_TheLaunchTermsChangeTheDeadline() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline + 1 hours);
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.TermsMismatch.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    function test_RevertWhen_TheLaunchTermsAreSignedBySomebodyElse() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        bytes memory sig = _sign(0xB0B, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.InvalidSignature.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /* ── the execution ────────────────────────────────────────────────── */

    function test_Execute_SwapsLaunchesAndDistributes() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        assertTrue(vault.executed());
        assertEq(vault.newToken(), address(factory.newToken()));
        assertEq(vault.totalDeposited(), MIN_COLLECTED);

        // MIN_COLLECTED old tokens at 1e14 wei each -> 0.02 ETH
        uint256 expectedSwap = 0.02 ether;
        uint256 expectedCommission = (expectedSwap * 100) / 10_000;
        uint256 expectedPrebuy = expectedSwap - expectedCommission;

        assertEq(commission.balance, expectedCommission);

        // the prebuy bought tokens at 1,000,000 tokens per ETH
        uint256 expectedTokens = (expectedPrebuy * 1_000_000e18) / 1e18;
        assertEq(vault.totalDistributed(), expectedTokens);
        assertEq(factory.newToken().balanceOf(address(vault)), expectedTokens);
    }

    function test_Execute_UsesOnlyTheCommittedParameters() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        (
            address launchCreator,
            string memory tokenName,
            string memory tokenSymbol,
            string memory tokenContractURI,
            bytes32 creatorSalt,
            address quoteToken,
            uint64 expectedConfigVersion,
            uint64 launchDeadline,
            bool metadataEditable,
            IClankerFactory.TaxConfiguration memory tax,
            address creatorFeeRecipient,
            address integratorFeeRecipient,
            bool antiSnipeEnabled
        ) = factory.lastLaunchParams();

        // the vault is the creator of the new token
        assertEq(factory.lastCaller(), address(vault));
        assertEq(launchCreator, address(vault));

        // the fee slot is the old creator, as a reward slot
        IClankerFactory.FeeSlotInput[] memory slots = factory.lastFeeSlots();
        assertEq(slots.length, 1);
        assertEq(slots[0].recipient, creator);
        // the vault administers the slot, so the creator can move it through
        // the vault — and nobody else can
        assertEq(slots[0].admin, address(vault));
        assertEq(slots[0].relativeWeightBps, 10_000);
        assertFalse(slots[0].isCreator);
        assertEq(creatorFeeRecipient, creator);
        assertEq(integratorFeeRecipient, address(0));

        // the tax comes from the migration terms: 1.5% in the factory's 1e-6 scale
        assertEq(tax.buyTaxRate, 1_500_000);
        assertEq(tax.sellTaxRate, 1_500_000);
        assertEq(tax.creatorAllocationShare, 100_000_000);
        assertEq(tax.integratorAllocationShare, 0);
        assertEq(tax.burnAllocationShare, 0);
        assertEq(tax.dividendAllocationShare, 0);

        // the identity comes from the launch terms
        assertEq(tokenName, "Migrated");
        assertEq(tokenSymbol, "MIG");
        assertEq(tokenContractURI, "ipfs://Qm-test");
        assertEq(creatorSalt, keccak256("salt"));
        assertFalse(antiSnipeEnabled);
        assertTrue(metadataEditable);
        assertEq(quoteToken, address(0));
        assertEq(launchDeadline, deadline);
        assertEq(expectedConfigVersion, factory.configVersion());
        assertEq(factory.lastMetadataKeys().length, 1);
        assertEq(factory.lastMetadataKeys()[0], "description");
        assertEq(factory.lastMetadataValues()[0], "migrated token");

        // the buy is funded with the prebuy and uses the committed route
        assertEq(factory.lastAmountIn(), 0.02 ether - (0.02 ether * 100) / 10_000);
        assertEq(factory.lastRouteData(), _canonicalRoute());
        assertEq(factory.lastFundingToken(), address(0));
    }

    function test_Execute_RevertsWhenTheMinimumIsNotReached() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, 1e18);

        // the launch terms cannot be submitted below the minimum, so this
        // migration can never be executed
        assertFalse(vault.launchTermsSet());
        vm.expectRevert(MigrationVault.TermsNotSubmitted.selector);
        _execute();
    }

    function test_Execute_CannotRunTwice() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        vm.expectRevert(MigrationVault.AlreadyExecuted.selector);
        _execute();
    }

    function test_Execute_RevertsAfterTheDeadline() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);

        vm.warp(deadline + 1);

        vm.expectRevert(MigrationVault.DeadlinePassed.selector);
        _execute();
    }

    /* ── the swap route ───────────────────────────────────────────────── */

    function test_RevertWhen_SomebodyElsePreparesTheRoute() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        vm.prank(holder);
        vm.expectRevert(MigrationVault.NotSwapPreparer.selector);
        vault.prepareSwap(hex"1234", block.timestamp + 5 minutes);
    }

    function test_TheCreatorCanPrepareTheRoute() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        vm.prank(creator);
        vault.prepareSwap(hex"1234", block.timestamp + 5 minutes);
        assertTrue(vault.routePrepared());
    }

    function test_RevertWhen_TheRouteIsEmptyOrTooFarInTheFuture() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        vm.prank(operator);
        vm.expectRevert(MigrationVault.InvalidRoute.selector);
        vault.prepareSwap("", block.timestamp + 5 minutes);

        vm.prank(operator);
        vm.expectRevert(MigrationVault.InvalidRoute.selector);
        vault.prepareSwap(hex"1234", block.timestamp + 1 hours);

        vm.prank(operator);
        vm.expectRevert(MigrationVault.InvalidRoute.selector);
        vault.prepareSwap(hex"1234", block.timestamp);
    }

    function test_RevertWhen_TheExecutionHasNoPreparedRoute() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);

        vm.expectRevert(MigrationVault.RouteNotPrepared.selector);
        _execute();
    }

    function test_RevertWhen_TheRouteHasExpired() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        vm.warp(block.timestamp + 6 minutes);

        vm.expectRevert(MigrationVault.RouteExpired.selector);
        _execute();
    }


    /* ── who may run the migration ───────────────────────────────────── */

    /// @notice Only the keeper and the creator may execute — the execution is
    ///         the moment the holders' money turns into the new token.
    function test_RevertWhen_SomebodyElseExecutesTheMigration() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MigrationVault.NotExecutor.selector);
        vault.execute();
    }

    /// @notice The creator may run it themselves — the keeper is only there
    ///         to run it on the creator's behalf.
    function test_TheCreatorCanRunTheMigration() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        vm.prank(creator);
        vault.execute();

        assertTrue(vault.executed());
    }

    /* ── the distribution ─────────────────────────────────────────────── */

    function test_Claim_IsProRata() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);

        address holder2 = makeAddr("holder2");
        oldToken.mint(holder2, TOTAL_SUPPLY);
        _deposit(holder, MIN_COLLECTED);
        _deposit(holder2, MIN_COLLECTED * 3); // 3x more
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        uint256 total = vault.totalDistributed();
        vm.prank(holder);
        vault.claim();
        vm.prank(holder2);
        vault.claim();

        assertEq(factory.newToken().balanceOf(holder), (total * MIN_COLLECTED) / (MIN_COLLECTED * 4));
        assertEq(factory.newToken().balanceOf(holder2), (total * MIN_COLLECTED * 3) / (MIN_COLLECTED * 4));
        assertEq(vault.totalClaimed(), total);
    }

    function test_RevertWhen_ClaimingTwice() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        vm.prank(holder);
        vault.claim();

        vm.prank(holder);
        vm.expectRevert(MigrationVault.AlreadyClaimed.selector);
        vault.claim();
    }

    function test_RevertWhen_ClaimingBeforeTheExecution() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        vm.prank(holder);
        vm.expectRevert(MigrationVault.NotExecuted.selector);
        vault.claim();
    }

    /// @notice A holder that has not claimed yet keeps its share — the creator
    ///         cannot take it. This is the reason the dust sweep is gone: the
    ///         difference between the tokens bought and the tokens claimed is
    ///         not dust, it is what the holders have not picked up yet.
    function test_TheUnclaimedSharesStayWithTheHolders() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        uint256 share = vault.claimable(holder);
        assertGt(share, 0);

        // long after the deadline the holder can still pick it up
        vm.warp(deadline + 30 days);
        vm.prank(holder);
        vault.claim();

        assertEq(factory.newToken().balanceOf(holder), share);
    }

    /* ── the reward slot ──────────────────────────────────────────────── */

    /// @notice The creator moves the tax to another address.
    function test_TheCreatorCanMoveTheRewardRecipient() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        (address recipient,) = factory.hookContract().slot(vault.poolId(), 0);
        assertEq(recipient, creator);

        address to = _emptyAddress("treasury");
        vm.prank(creator);
        vault.setRewardRecipient(to);

        (recipient,) = factory.hookContract().slot(vault.poolId(), 0);
        assertEq(recipient, to);
    }

    /// @notice The creator hands the slot over to a multisig.
    function test_TheCreatorCanMoveTheRewardAdmin() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        address multisig = _emptyAddress("multisig");
        vm.prank(creator);
        vault.setRewardAdmin(multisig);

        (, address admin) = factory.hookContract().slot(vault.poolId(), 0);
        assertEq(admin, multisig);
    }

    /// @notice Nobody else may touch the slot.
    function test_RevertWhen_SomebodyElseMovesTheRewardSlot() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();
        _execute();

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MigrationVault.NotCreator.selector);
        vault.setRewardRecipient(_emptyAddress("thief"));

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MigrationVault.NotCreator.selector);
        vault.setRewardAdmin(_emptyAddress("thief"));
    }


    /* ── the execution takes no free parameters ───────────────────────── */

    /// @notice The execution takes no value: an attached value would shrink
    ///         the prebuy the holders' allocation is computed from.
    function test_RevertWhen_TheExecutionIsCalledWithAValue() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        vm.deal(operator, 1 ether);
        vm.prank(operator);
        vm.expectRevert(MigrationVault.UnexpectedValue.selector);
        vault.execute{value: 1 wei}();
    }

    /// @notice The prebuy is the swap proceeds — nothing else. The vault's
    ///         balance is zero after the execution, so no value can hide in
    ///         it.
    function test_Execute_LeavesNoEthBehind() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        _execute();

        assertEq(address(vault).balance, 0);
    }

    /* ── the terms have to be launchable ─────────────────────────────── */

    /// @notice The prebuy is funded with native ETH, so a launch for another
    ///         quote token could never be executed.
    function test_RevertWhen_TheLaunchTermsUseAnotherQuoteToken() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.quoteToken = address(0xBEEF);
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.InvalidQuoteToken.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /// @notice A migration never enables the anti-snipe premium.
    function test_RevertWhen_TheLaunchTermsEnableAntiSnipe() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.antiSnipeEnabled = true;
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.AntiSnipeNotAllowed.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /// @notice The minimum is a share of the supply — more than the whole
    ///         supply could never be collected.
    function test_RevertWhen_TheMinimumIsMoreThanTheSupply() public {
        uint64 deadline = uint64(block.timestamp + 1 days);

        MigrationVault.MigrationTerms memory terms = _migrationTerms(deadline);
        terms.minSupplyBps = 10_001;
        bytes memory sig = _sign(creatorPk, vault.migrationTermsDigest(terms));

        vm.expectRevert(MigrationVault.InvalidMinimum.selector);
        vault.submitMigrationTerms(terms, sig);
    }

    /* ── the launch terms may be signed again ─────────────────────────── */

    /// @notice The prebuy floor is the one number that can go stale between
    ///         the signing and the launch, so the creator may sign it again.
    function test_TheLaunchTermsCanBeSignedAgainWithALowerPrebuyFloor() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.minPrebuyRate = 1e22;
        _signAndSubmitLaunchTerms(terms, deadline);

        (, , , , , , , , , , uint256 minPrebuyRate) = vault.launchTermsView();
        assertEq(minPrebuyRate, 1e22);
        // the route the keeper had prepared belongs to the old terms
        assertEq(vault.routePrepared(), false);
    }

    /// @notice The route may not change: it decides where the holders' money
    ///         goes, so it is part of what they signed up for.
    function test_RevertWhen_TheLaunchTermsAreSignedAgainWithAnotherRoute() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.routeData = _route(makeAddr("someOtherToken"));
        bytes memory signature = _sign(creatorPk, vault.launchTermsDigest(terms));
        vm.expectRevert(MigrationVault.TermsMismatch.selector);
        vault.submitLaunchTerms(terms, signature);
    }

    /// @notice Everything but the prebuy floor stays as the holders signed it.
    function test_RevertWhen_TheLaunchTermsAreSignedAgainWithAnotherIdentity() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.tokenName = "Something else";
        bytes memory signature = _sign(creatorPk, vault.launchTermsDigest(terms));
        vm.expectRevert(MigrationVault.TermsMismatch.selector);
        vault.submitLaunchTerms(terms, signature);
    }

    /* ── the launch buy route ─────────────────────────────────────────── */

    /// @notice A launch without a prebuy floor is refused — the holders' ETH
    ///         buys the new token, and that buy has to have a floor too.
    function test_RevertWhen_TheLaunchTermsHaveNoPrebuyFloor() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTermsWithoutPrebuyFloor(deadline);
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));

        vm.expectRevert(MigrationVault.NoPrebuyFloor.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /// @notice The prebuy may only ever be the plain buy in the new token's
    ///         own launch pool. Anything else could route the holders' money
    ///         through a venue the creator picks.
    function test_RevertWhen_TheLaunchRouteIsNotCanonical() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        address token = address(factory.newToken());
        address hook = address(factory.hookContract());

        // more than one hop
        MigrationVault.SwapDesc[] memory two = new MigrationVault.SwapDesc[](2);
        two[0] = MigrationVault.SwapDesc({
            swapType: 2, tokenIn: address(0), tokenOut: token, poolAddress: address(0),
            fee: 0, tickSpacing: factory.tickSpacing(), hooks: hook, hookData: ""
        });
        two[1] = MigrationVault.SwapDesc({
            swapType: 2, tokenIn: token, tokenOut: token, poolAddress: address(0),
            fee: 0, tickSpacing: factory.tickSpacing(), hooks: hook, hookData: ""
        });
        _expectRouteRefused(abi.encode(two));

        // a v3 pool instead of the launch pool
        _expectRouteRefused(
            _customRoute(1, address(0), token, address(0), 3000, 0, address(0), "")
        );
        // a pool that is addressed by address
        _expectRouteRefused(
            _customRoute(2, address(0), token, makeAddr("somePool"), 0, factory.tickSpacing(), hook, "")
        );
        // a fee the launch pool does not have
        _expectRouteRefused(
            _customRoute(2, address(0), token, address(0), 500, factory.tickSpacing(), hook, "")
        );
        // a spacing the factory does not use
        _expectRouteRefused(
            _customRoute(2, address(0), token, address(0), 0, factory.tickSpacing() + 1, hook, "")
        );
        // a hook that is not the Clanker hook
        _expectRouteRefused(
            _customRoute(2, address(0), token, address(0), 0, factory.tickSpacing(), makeAddr("otherHook"), "")
        );
        // hook data the launch pool does not take
        _expectRouteRefused(
            _customRoute(2, address(0), token, address(0), 0, factory.tickSpacing(), hook, hex"1234")
        );
    }

    function _expectRouteRefused(bytes memory route) internal {
        MigrationVault.LaunchTerms memory terms = _launchTerms(uint64(block.timestamp + 1 days));
        terms.routeData = route;
        bytes memory sig = _sign(creatorPk, vault.launchTermsDigest(terms));
        vm.expectRevert(MigrationVault.InvalidLaunchRoute.selector);
        vault.submitLaunchTerms(terms, sig);
    }

    /// @notice The route has to buy the token that was launched — a route that
    ///         points somewhere else would leave the holders with nothing.
    function test_Execute_RevertsWhenTheRouteBuysAnotherToken() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        // the route buys another token — the launch pool does not exist yet,
        // so this can only be caught at the execution
        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        terms.routeData = _route(makeAddr("someOtherToken"));
        _signAndSubmitLaunchTerms(terms, deadline);
        _prepareRoute();

        vm.expectRevert(MigrationVault.LaunchVerificationFailed.selector);
        _execute();
    }

    /// @notice The prebuy has to buy at the rate the creator signed.
    function test_Execute_RevertsWhenThePrebuyMissesItsFloor() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);

        MigrationVault.LaunchTerms memory terms = _launchTerms(deadline);
        // the mock buys 1,000,000 tokens per ETH — ask for ten times that
        terms.minPrebuyRate = 1e25;
        _signAndSubmitLaunchTerms(terms, deadline);
        _prepareRoute();

        vm.expectRevert(MigrationVault.PrebuyFloorNotMet.selector);
        _execute();
    }

    /* ── the deposited amount is what gets swapped ───────────────────── */

    /// @notice A donation to the vault may not brick the migration: the swap
    ///         sells the deposited amount, and the donation is left alone.
    function test_Execute_SurvivesADonation() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        // somebody sends a single wei to the vault
        oldToken.mint(address(vault), 1);

        _execute();

        assertTrue(vault.executed());
        // the donation is still there — it is nobody's money
        assertEq(oldToken.balanceOf(address(vault)), 1);
    }

    /// @notice Only the deposited amount is swapped — the donation is not.
    function test_Execute_SellsOnlyTheDepositedAmount() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        oldToken.mint(address(vault), 1e18);

        _execute();

        // the swap was worth the deposit only
        assertEq(commission.balance, (0.02 ether * 100) / 10_000);
        assertEq(oldToken.balanceOf(address(vault)), 1e18);
    }

    /// @notice The fee the protocol charges for the launch comes out of the
    ///         swap — the vault never asks for more than it has.
    function test_TheNativeLaunchFeeComesOutOfTheSwap() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _submitMigrationTerms(deadline);
        _deposit(holder, MIN_COLLECTED);
        _submitLaunchTerms(deadline);
        _prepareRoute();

        // the protocol starts charging for the launch
        factory.setNativeLaunchFee(0.01 ether);

        _execute();

        // the launch happened and no ETH is left over in the vault
        assertTrue(vault.executed());
        assertEq(address(vault).balance, 0);
    }
}
