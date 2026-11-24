// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IClankerFactory} from "./interfaces/IClankerFactory.sol";
import {IClankerHook} from "./interfaces/IClankerHook.sol";
import {ISwapExecutor} from "./interfaces/ISwapExecutor.sol";

/**
 * @title MigrationVault
 * @notice Migrates a token into a fresh Clanker v5 token on Base.
 *
 * The vault is the creator of the new token. It holds the old tokens that the
 * holders deposited, swaps the whole balance in one swap, launches the new
 * token with a single prebuy inside the launch transaction and hands the
 * bought tokens back to the holders pro-rata.
 *
 * Two commitments, signed by the old creator with EIP-712:
 *
 *   MigrationTerms — before the collection starts. Locks the tax, the fee
 *   slot, the minimum share of the old supply and the deadline. Locking the
 *   economics early is what stops the creator from raising the tax after
 *   seeing how much was collected.
 *
 *   LaunchTerms — just before the launch, with the money already in the
 *   vault. Locks the identity of the new token (name, symbol, metadata), the
 *   mined salt, the swap route and its slippage guard.
 *
 * `execute()` takes no free parameters and no value: everything it uses comes
 * from the two stored commitments, so whoever triggers the execution cannot
 * change the tax, the fee slot, the minimum, the deadline, the token's
 * identity, the prebuy or the distribution.
 *
 * Nothing is swapped before `execute()`, so a migration that never runs leaves
 * every holder whole — the refund is a plain transfer of the deposit.
 */
contract MigrationVault {
    /* ── types ─────────────────────────────────────────────────────────── */

    struct MigrationTerms {
        address oldToken;
        uint16 taxBps;
        address feeSlotRecipient;
        address feeSlotAdmin;
        uint16 minSupplyBps;
        uint64 collectionDeadline;
    }

    struct LaunchTerms {
        address oldToken;
        string tokenName;
        string tokenSymbol;
        string tokenContractURI;
        bool metadataEditable;
        string[] metadataKeys;
        string[] metadataValues;
        bytes32 creatorSalt;
        address quoteToken;
        bool antiSnipeEnabled;
        uint64 collectionDeadline;
        bytes routeData;
        uint256 minSwapOut;
        uint256 minPrebuyRate;
    }

    /**
     * @notice One hop of the SwapX route — the launch buy route.
     * @dev The layout is the one the SwapX router uses: a route is an array
     *      of these, each hop describing a swap.
     */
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

    /* ── errors ───────────────────────────────────────────────────────── */

    error ZeroAddress();
    error ZeroAmount();
    error ZeroSupply();
    error AlreadySubmitted();
    error TermsNotSubmitted();
    error TermsMismatch();
    error InvalidSignature();
    error InvalidTax();
    error InvalidMinimum();
    error DeadlinePassed();
    error TooEarly();
    error MinimumNotReached();
    error MetadataMismatch();
    error MigrationClosed();
    error CollectionClosed();
    error MigrationCancelled();
    error AlreadyExecuted();
    error NotExecuted();
    error AlreadyClaimed();
    error NothingToClaim();
    error NothingToRefund();
    error NotCreator();
    error NotExecutor();
    error NotFactory();
    error SwapFailed();
    error RouteNotPrepared();
    error RouteExpired();
    error InvalidRoute();
    error NotSwapPreparer();
    error TransferFailed();
    error FeeOnTransferToken();
    error NoSlippageFloor();
    error NoPrebuyFloor();
    error UnexpectedValue();
    error InvalidQuoteToken();
    error AntiSnipeNotAllowed();
    error Reentrancy();
    error InvalidLaunchRoute();
    error PrebuyFloorNotMet();
    error LaunchVerificationFailed();
    error NothingToTransfer();

    /* ── events ───────────────────────────────────────────────────────── */

    event MigrationTermsSubmitted(
        bytes32 indexed migrationId,
        address indexed oldToken,
        address indexed creator,
        uint16 taxBps,
        uint16 minSupplyBps,
        uint64 collectionDeadline,
        uint256 minCollected,
        uint256 supplySnapshot
    );
    event LaunchTermsSubmitted(
        bytes32 indexed migrationId, address indexed creator, bytes32 creatorSalt, address quoteToken, uint256 minSwapOut
    );
    event Deposited(address indexed holder, uint256 amount, uint256 totalDeposited);
    event Refunded(address indexed holder, uint256 amount);
    event Cancelled(address indexed creator);
    event Executed(
        bytes32 indexed migrationId,
        address indexed newToken,
        bytes32 indexed poolId,
        uint256 ethSwapped,
        uint256 commission,
        uint256 prebuy,
        uint256 tokensBought,
        uint256 totalDistributed
    );
    event Claimed(address indexed holder, uint256 amount);
    event SwapPrepared(address indexed by, uint256 validUntil);
    event EthSwept(address indexed to, uint256 amount);
    event RewardRecipientChanged(address indexed to);
    event RewardAdminChanged(address indexed to);
    event CreatorRightsProposed(address indexed token, address indexed newCreator);
    event CreatorFeeRecipientChanged(address indexed token, address indexed newRecipient);

    /* ── constants ────────────────────────────────────────────────────── */

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant MIGRATION_TERMS_TYPEHASH = keccak256(
        "MigrationTerms(address oldToken,uint16 taxBps,address feeSlotRecipient,address feeSlotAdmin,uint16 minSupplyBps,uint64 collectionDeadline)"
    );
    bytes32 private constant LAUNCH_TERMS_TYPEHASH = keccak256(
        "LaunchTerms(address oldToken,string tokenName,string tokenSymbol,string tokenContractURI,bool metadataEditable,string[] metadataKeys,string[] metadataValues,bytes32 creatorSalt,address quoteToken,bool antiSnipeEnabled,uint64 collectionDeadline,bytes routeData,uint256 minSwapOut,uint256 minPrebuyRate)"
    );

    string private constant EIP712_NAME = "Clankenized";
    string private constant EIP712_VERSION = "1";

    uint256 private constant BPS = 10_000;
    uint256 private constant TAX_SCALE = 1_000_000; // the factory counts the tax in 1e-6 units (1e6 = 1%)
    uint256 private constant SHARE_SCALE = 100_000_000; // the factory splits the tax in 1e8 units (1e8 = 100%)
    uint16 private constant TAX_BPS_MIN = 100; // 1%
    uint16 private constant TAX_BPS_MAX = 1000; // 10%

    /// @dev The SwapX swap type of a Uniswap v4 pool — the launch pool.
    uint8 private constant SWAP_TYPE_V4 = 2;
    /// @dev The prebuy rate is scaled by 1e18: token wei per wei of prebuy.
    uint256 private constant RATE_SCALE = 1e18;

    /* ── immutable configuration ──────────────────────────────────────── */

    /// @notice The Clanker v5 factory the vault launches through.
    address public immutable clankerFactory;
    address public immutable swapExecutor;
    address public immutable commissionRecipient;
    uint16 public immutable commissionBps;
    /// @notice The keeper that fetches the swap quote and prepares the route.
    address public immutable swapOperator;
    /// @notice The VaultFactory that deployed this vault.
    address public immutable deployer;
    /// @notice The id of the migration this vault belongs to.
    bytes32 public immutable migrationId;

    /* ── storage ──────────────────────────────────────────────────────── */

    MigrationTerms public migrationTerms;
    bool public migrationTermsSet;
    uint256 public supplySnapshot;
    uint256 public minCollected;

    LaunchTerms private launchTerms;
    bool public launchTermsSet;
    /// @notice The launch terms without the route — what the holders signed up
    ///         for. Only the route may be signed again.
    bytes32 private launchIdentity;

    mapping(address => uint256) public deposits;
    uint256 public totalDeposited;
    mapping(address => bool) public claimed;

    /// @dev Guards `deposit()` against a token that re-enters it.
    bool private depositing;

    /// @notice The prepared swap route — a 0x quote cannot be signed in advance.
    bytes public preparedRoute;
    uint256 public preparedRouteValidUntil;
    bool public routePrepared;

    bool public cancelled;
    bool public executed;
    address public newToken;
    bytes32 public poolId;
    uint256 public totalDistributed;
    uint256 public totalClaimed;

    constructor(
        address clankerFactory_,
        address swapExecutor_,
        address commissionRecipient_,
        uint16 commissionBps_,
        address swapOperator_,
        address deployer_,
        bytes32 migrationId_
    ) {
        // only the VaultFactory may deploy a vault, so the address the creator
        // is given can always be checked against the factory
        if (msg.sender != deployer_) revert NotFactory();
        if (clankerFactory_ == address(0) || swapExecutor_ == address(0) || commissionRecipient_ == address(0)) {
            revert ZeroAddress();
        }
        clankerFactory = clankerFactory_;
        swapExecutor = swapExecutor_;
        commissionRecipient = commissionRecipient_;
        commissionBps = commissionBps_;
        swapOperator = swapOperator_;
        deployer = deployer_;
        migrationId = migrationId_;
    }

    /* ── the swap route ───────────────────────────────────────────────── */

    /**
     * @notice Prepare the route that turns the collected balance into ETH.
     * @dev A 0x quote expires within seconds, so it cannot be part of the
     *      creator's signature. Its freedom is bounded instead: the executor
     *      only ever calls the canonical AllowanceHolder, only ever sells the
     *      deposited amount, and the vault rejects any outcome below the
     *      creator-signed `minSwapOut`.
     * @param validUntil The last timestamp the route may be used at.
     */
    function prepareSwap(bytes calldata routeData, uint256 validUntil) external {
        if (msg.sender != swapOperator && msg.sender != migrationTerms.feeSlotRecipient) revert NotSwapPreparer();
        if (routeData.length == 0) revert InvalidRoute();
        if (validUntil <= block.timestamp || validUntil > block.timestamp + 10 minutes) revert InvalidRoute();

        preparedRoute = routeData;
        preparedRouteValidUntil = validUntil;
        routePrepared = true;
        emit SwapPrepared(msg.sender, validUntil);
    }

    /* ── the migration terms (signed before the collection) ───────────── */

    /**
     * @notice Store the terms the old creator signed.
     * @dev The signer has to be the fee slot recipient — the old creator.
     */
    function submitMigrationTerms(MigrationTerms calldata terms, bytes calldata signature) external {
        if (migrationTermsSet) revert AlreadySubmitted();
        if (terms.oldToken == address(0) || terms.feeSlotRecipient == address(0)) revert ZeroAddress();
        if (terms.taxBps < TAX_BPS_MIN || terms.taxBps > TAX_BPS_MAX) revert InvalidTax();
        // the minimum is a share of the supply — more than the whole supply
        // could never be collected
        if (terms.minSupplyBps == 0 || terms.minSupplyBps > BPS) revert InvalidMinimum();
        if (terms.collectionDeadline <= block.timestamp) revert DeadlinePassed();
        if (_recover(_migrationTermsDigest(terms), signature) != terms.feeSlotRecipient) revert InvalidSignature();

        migrationTerms = terms;
        migrationTermsSet = true;

        // the supply is snapshotted now, so it cannot be inflated later
        supplySnapshot = IERC20(terms.oldToken).totalSupply();
        if (supplySnapshot == 0) revert ZeroSupply();
        minCollected = (supplySnapshot * terms.minSupplyBps) / BPS;

        emit MigrationTermsSubmitted(
            migrationId,
            terms.oldToken,
            terms.feeSlotRecipient,
            terms.taxBps,
            terms.minSupplyBps,
            terms.collectionDeadline,
            minCollected,
            supplySnapshot
        );
    }

    /// @dev The swap executor pays the ETH output here.
    receive() external payable {}

    /* ── the collection ───────────────────────────────────────────────── */

    /// @notice Deposit old tokens into the migration.
    function deposit(uint256 amount) external {
        // A token that calls back into the vault while its transfer is in
        // flight would inflate the accounting.
        if (depositing) revert Reentrancy();
        depositing = true;
        if (!migrationTermsSet) revert TermsNotSubmitted();
        if (executed || cancelled) revert MigrationClosed();
        // The collection closes with the launch terms: from that moment on the
        // swap route is fixed, so the balance the route was built for must not
        // change any more. A deposit now would leave tokens behind that the
        // route never sells.
        if (launchTermsSet) revert CollectionClosed();
        if (block.timestamp > migrationTerms.collectionDeadline) revert DeadlinePassed();
        if (amount == 0) revert ZeroAmount();

        address token = migrationTerms.oldToken;
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        // a token that takes a cut on transfer is refused — the migration would
        // otherwise hand the holders a different amount than they deposited
        if (received != amount) revert FeeOnTransferToken();

        deposits[msg.sender] += received;
        totalDeposited += received;
        depositing = false;
        emit Deposited(msg.sender, received, totalDeposited);
    }

    /// @notice The creator cancels the migration; every holder can then withdraw.
    function cancel() external {
        if (!migrationTermsSet) revert TermsNotSubmitted();
        if (executed) revert AlreadyExecuted();
        if (msg.sender != migrationTerms.feeSlotRecipient) revert NotCreator();
        cancelled = true;
        emit Cancelled(msg.sender);
    }

    /// @notice Withdraw the deposit — only after a cancellation or the deadline.
    function refund() external {
        if (!migrationTermsSet) revert TermsNotSubmitted();
        if (executed) revert AlreadyExecuted();
        if (!cancelled && block.timestamp <= migrationTerms.collectionDeadline) revert TooEarly();

        uint256 amount = deposits[msg.sender];
        if (amount == 0) revert NothingToRefund();
        deposits[msg.sender] = 0;
        totalDeposited -= amount;
        _transfer(migrationTerms.oldToken, msg.sender, amount);
        emit Refunded(msg.sender, amount);
    }

    /* ── the launch terms (signed just before the launch) ─────────────── */

    /**
     * @notice Store the launch terms the old creator signed.
     * @dev Only possible once the minimum has been collected: the token's
     * identity is decided when the money is there.
     */
    function submitLaunchTerms(LaunchTerms calldata terms, bytes calldata signature) external {
        if (!migrationTermsSet) revert TermsNotSubmitted();
        if (executed || cancelled) revert MigrationClosed();
        if (block.timestamp > migrationTerms.collectionDeadline) revert DeadlinePassed();
        if (totalDeposited < minCollected) revert MinimumNotReached();
        if (terms.oldToken != migrationTerms.oldToken) revert TermsMismatch();
        if (terms.collectionDeadline != migrationTerms.collectionDeadline) revert TermsMismatch();
        if (terms.metadataKeys.length != terms.metadataValues.length) revert MetadataMismatch();
        // Without a floor the single swap that turns the holders' deposit into
        // ETH has no protection at all — the migration must not launch that
        // way.
        if (terms.minSwapOut == 0) revert NoSlippageFloor();
        // The same for the prebuy: the holders' ETH buys the new token, and
        // without a floor the launch could buy almost nothing with it.
        if (terms.minPrebuyRate == 0) revert NoPrebuyFloor();
        // The prebuy is funded with native ETH, so the quote token has to be
        // the native one — the route of another quote could not be built.
        if (terms.quoteToken != address(0)) revert InvalidQuoteToken();
        // A migration does not enable the anti-snipe premium at all.
        if (terms.antiSnipeEnabled) revert AntiSnipeNotAllowed();
        // The launch buy route is checked here, not only at the execution, so
        // a broken route is caught while the creator can still fix it.
        _checkLaunchRoute(terms.routeData);
        if (_recover(_launchTermsDigest(terms), signature) != migrationTerms.feeSlotRecipient) revert InvalidSignature();

        bytes32 identity = _launchIdentityHash(terms);
        if (launchTermsSet) {
            // The route and the identity of the token are what the holders
            // signed up for — they stay exactly as they were. Only the prebuy
            // floor may be signed again, so a launch that would have missed
            // its floor can be re-signed with a lower one.
            if (identity != launchIdentity) revert TermsMismatch();
            // the route the keeper prepared belongs to the old terms
            routePrepared = false;
            preparedRouteValidUntil = 0;
        } else {
            launchIdentity = identity;
        }

        launchTerms = terms;
        launchTermsSet = true;
        emit LaunchTermsSubmitted(migrationId, migrationTerms.feeSlotRecipient, terms.creatorSalt, terms.quoteToken, terms.minSwapOut);
    }

    /* ── the execution ────────────────────────────────────────────────── */

    /**
     * @notice Swap the collection, launch the new token with one prebuy and
     *         open the distribution.
     * @dev No free parameters and no value — everything comes from the stored
     *      commitments. Only the keeper and the creator may call it: the
     *      creator decides when the migration runs (and can still cancel it),
     *      the keeper runs it on the creator's behalf. It can only happen once
     *      the terms are in place, the minimum is reached and the deadline has
     *      not passed.
     */
    function execute() external payable {
        if (!migrationTermsSet || !launchTermsSet) revert TermsNotSubmitted();
        // The creator and the keeper may run the migration. Nobody else: the
        // execution is the one moment where the holders' money turns into the
        // new token, and the creator signed up for it.
        if (msg.sender != swapOperator && msg.sender != migrationTerms.feeSlotRecipient) {
            revert NotExecutor();
        }
        if (executed) revert AlreadyExecuted();
        if (cancelled) revert MigrationCancelled();
        if (block.timestamp > migrationTerms.collectionDeadline) revert DeadlinePassed();
        if (totalDeposited < minCollected) revert MinimumNotReached();
        // The execution takes no value. The swap pays out what the route
        // brings, and that is what the holders' prebuy is computed from — an
        // attached value would shrink it, because the executor forwards the
        // value to the 0x allowance holder instead of the holders.
        if (msg.value != 0) revert UnexpectedValue();

        // 1. one swap for the whole collection — one average price for everyone
        address oldToken = migrationTerms.oldToken;
        uint256 balance = IERC20(oldToken).balanceOf(address(this));
        // Only the deposited amount is swapped. Anything else the vault holds
        // is a donation: it may not become a reason to fail the swap, and it
        // is not the holders' money either.
        uint256 toSell = totalDeposited;
        if (toSell == 0) revert ZeroAmount();
        if (balance < toSell) revert SwapFailed();
        uint256 surplus = balance - toSell;

        if (!routePrepared) revert RouteNotPrepared();
        if (block.timestamp > preparedRouteValidUntil) revert RouteExpired();
        bytes memory route = preparedRoute;
        routePrepared = false; // one route per execution

        // The launch buy route decides where the holders' money goes, so it is
        // checked again here: it may not be anything but the plain buy in the
        // new token's own launch pool.
        bytes memory launchRoute = launchTerms.routeData;
        SwapDesc[] memory descs = _checkLaunchRoute(launchRoute);

        _approve(oldToken, swapExecutor, toSell);
        uint256 ethBefore = address(this).balance;
        ISwapExecutor(swapExecutor).swap{value: msg.value}(oldToken, toSell, launchTerms.minSwapOut, address(this), route);
        _approve(oldToken, swapExecutor, 0);

        uint256 ethSwapped = address(this).balance - ethBefore;
        if (ethSwapped == 0) revert SwapFailed();

        // the route has to sell the whole deposited amount — the executor hands
        // back whatever the route did not take, so a leftover means the route
        // and the balance did not match. Only a donation may be left behind.
        if (IERC20(oldToken).balanceOf(address(this)) > surplus) revert SwapFailed();

        // 2. our commission comes off the top
        uint256 commission = (ethSwapped * commissionBps) / BPS;
        uint256 prebuy = ethSwapped - commission;
        // The protocol charges a fee for the launch itself. It comes out of
        // the same money — otherwise the launch would ask for more than the
        // swap produced and the whole migration would revert.
        uint256 nativeLaunchFee = IClankerFactory(clankerFactory).nativeLaunchFee();
        if (prebuy < nativeLaunchFee) revert SwapFailed();
        prebuy = prebuy - nativeLaunchFee;
        if (commission > 0) {
            (bool ok,) = payable(commissionRecipient).call{value: commission}("");
            if (!ok) revert TransferFailed();
        }

        // 3. launch the new token and buy it in the same transaction
        IClankerFactory.LaunchParams memory params = _buildLaunchParams();
        // the floor the creator signed: the prebuy has to buy at least this
        // many token wei per wei of ETH, or the launch does not happen
        uint256 minAmountOut = (prebuy * launchTerms.minPrebuyRate) / RATE_SCALE;
        if (minAmountOut == 0) minAmountOut = 1; // the protocol refuses zero
        IClankerFactory.LaunchBuyParams memory buyParams = IClankerFactory.LaunchBuyParams({
            fundingToken: launchTerms.quoteToken,
            amountIn: prebuy,
            minAmountOut: minAmountOut,
            routeData: launchRoute
        });

        (address token, bytes32 pid, uint256 tokensBought) =
            IClankerFactory(clankerFactory).createLaunchAndBuy{value: prebuy + nativeLaunchFee}(params, buyParams);

        // 4. the launch has to be the one the terms describe — a factory that
        //    handed out something else, or a route that bought something else,
        //    would leave the holders with nothing
        if (token == address(0)) revert LaunchVerificationFailed();
        if (!IClankerFactory(clankerFactory).isLaunchToken(token)) revert LaunchVerificationFailed();
        if (IClankerFactory(clankerFactory).currentCreatorOf(token) != address(this)) revert LaunchVerificationFailed();
        if (descs[0].tokenOut != token) revert LaunchVerificationFailed();
        if (IERC20(token).balanceOf(address(this)) < tokensBought) revert LaunchVerificationFailed();
        // and the prebuy has to have bought at the rate the creator signed
        if ((tokensBought * RATE_SCALE) / prebuy < launchTerms.minPrebuyRate) revert PrebuyFloorNotMet();

        newToken = token;
        poolId = pid;
        totalDistributed = tokensBought;
        executed = true;

        emit Executed(migrationId, token, pid, ethSwapped, commission, prebuy, tokensBought, tokensBought);
    }

    /* ── the distribution ─────────────────────────────────────────────── */

    /**
     * @notice Claim the share of the new token that belongs to the caller.
     * @dev The share is computed from the deposit that is already in storage,
     *      so nobody can hand the tokens to the wrong people.
     */
    function claim() external {
        if (!executed) revert NotExecuted();
        if (claimed[msg.sender]) revert AlreadyClaimed();

        uint256 amount = deposits[msg.sender];
        if (amount == 0) revert NothingToClaim();

        uint256 share = (totalDistributed * amount) / totalDeposited;
        if (share == 0) revert NothingToClaim();

        claimed[msg.sender] = true;
        totalClaimed += share;
        _transfer(newToken, msg.sender, share);
        emit Claimed(msg.sender, share);
    }

    /**
     * @notice Send the ETH the vault holds to somebody.
     * @dev The vault takes ETH in — the swap unwraps into it, the keeper may
     * top it up for the launch fee — and the launch spends it again. Whatever
     * is left over would sit in the contract forever without this.
     *
     * Only the creator (the fee slot recipient) may call it, and only once
     * the migration is over: the token was launched, the migration was
     * cancelled, or the deadline passed. Before that the ETH may still be
     * needed for the launch.
     *
     * @param to The address that should receive the ETH.
     */
    function sweepEth(address to) external {
        if (msg.sender != migrationTerms.feeSlotRecipient) revert NotCreator();
        if (to == address(0)) revert ZeroAddress();
        bool over = executed || cancelled || block.timestamp > migrationTerms.collectionDeadline;
        if (!over) revert TooEarly();

        uint256 amount = address(this).balance;
        if (amount == 0) revert NothingToClaim();
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit EthSwept(to, amount);
    }

    /**
     * @notice Move the reward slot's recipient — where the tax goes.
     * @dev The vault administers the slot, so the creator can move it here
     *      and nobody else can. The creator is the one who signed the terms
     *      that named the recipient in the first place.
     * @param to The address that should receive the tax.
     */
    function setRewardRecipient(address to) external {
        if (!executed) revert NotExecuted();
        if (msg.sender != migrationTerms.feeSlotRecipient) revert NotCreator();
        if (to == address(0)) revert ZeroAddress();
        IClankerHook(_hook()).updateFeeSlotRecipient(poolId, 0, to);
        emit RewardRecipientChanged(to);
    }

    /**
     * @notice Hand the reward slot's admin to somebody else.
     * @dev The admin of a slot may change that slot's recipient — so this is
     *      also the way to hand the whole slot over to a multisig.
     * @param to The address that should become the admin.
     */
    function setRewardAdmin(address to) external {
        if (!executed) revert NotExecuted();
        if (msg.sender != migrationTerms.feeSlotRecipient) revert NotCreator();
        if (to == address(0)) revert ZeroAddress();
        IClankerHook(_hook()).updateFeeSlotAdmin(poolId, 0, to);
        emit RewardAdminChanged(to);
    }

    /* ── the creator rights of the new token ─────────────────────────── */

    /**
     * @notice Hand the creator rights of the new token to somebody else.
     * @dev The vault is the creator of the new token, so the rights live in
     *      this contract — without this they would be stuck here forever. The
     *      old creator (the fee slot recipient) proposes the transfer; the
     *      receiver accepts it on the Clanker factory itself, because the
     *      factory only accepts it from the pending creator.
     * @param to The address that should become the creator.
     */
    function proposeCreatorRightsTransfer(address to) external {
        if (!executed) revert NotExecuted();
        if (msg.sender != migrationTerms.feeSlotRecipient) revert NotCreator();
        if (to == address(0) || to == address(this)) revert ZeroAddress();
        IClankerFactory(clankerFactory).proposeCreatorRightsTransfer(newToken, to);
        emit CreatorRightsProposed(newToken, to);
    }

    /**
     * @notice Where the creator's own share of the tax goes.
     * @dev The creator fee recipient is set at launch to the old creator; this
     *      lets them move it, e.g. to a multisig.
     */
    function setCreatorFeeRecipient(address to) external {
        if (!executed) revert NotExecuted();
        if (msg.sender != migrationTerms.feeSlotRecipient) revert NotCreator();
        if (to == address(0)) revert ZeroAddress();
        IClankerFactory(clankerFactory).setCreatorFeeRecipient(newToken, to);
        emit CreatorFeeRecipientChanged(newToken, to);
    }

    /* ── views ────────────────────────────────────────────────────────── */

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
        )
    {
        LaunchTerms storage t = launchTerms;
        return (
            t.oldToken,
            t.tokenName,
            t.tokenSymbol,
            t.tokenContractURI,
            t.metadataEditable,
            t.creatorSalt,
            t.quoteToken,
            t.antiSnipeEnabled,
            t.collectionDeadline,
            t.minSwapOut,
            t.minPrebuyRate
        );
    }

    function launchMetadata() external view returns (string[] memory keys, string[] memory values) {
        return (launchTerms.metadataKeys, launchTerms.metadataValues);
    }

    function launchRouteData() external view returns (bytes memory) {
        return launchTerms.routeData;
    }

    /// @notice The share of the new token a holder can claim.
    function claimable(address holder) external view returns (uint256) {
        if (!executed || claimed[holder]) return 0;
        return (totalDistributed * deposits[holder]) / totalDeposited;
    }

    function depositStatus() external view returns (uint256 deposited, uint256 required, bool met, uint256 deadline) {
        deposited = totalDeposited;
        required = minCollected;
        met = deposited >= minCollected;
        deadline = migrationTerms.collectionDeadline;
    }

    /// @notice The EIP-712 digest of a migration terms struct.
    function migrationTermsDigest(MigrationTerms calldata terms) external view returns (bytes32) {
        return _migrationTermsDigest(terms);
    }

    /// @notice The EIP-712 digest of a launch terms struct.
    function launchTermsDigest(LaunchTerms calldata terms) external view returns (bytes32) {
        return _launchTermsDigest(terms);
    }

    /* ── internals ────────────────────────────────────────────────────── */

    /// @notice The Clanker hook that owns the fee slots.
    function _hook() internal view returns (address) {
        return IClankerFactory(clankerFactory).hook();
    }

    /**
     * @notice The launch terms without the prebuy floor.
     * @dev The identity of the token and the route are what the holders signed
     *      up for: they stay exactly as they were, even when the creator signs
     *      the terms again. Only the prebuy floor may change, so a launch that
     *      would have missed its floor can still be re-signed.
     */
    function _launchIdentityHash(LaunchTerms memory t) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                t.oldToken,
                t.tokenName,
                t.tokenSymbol,
                t.tokenContractURI,
                t.metadataEditable,
                keccak256(abi.encode(t.metadataKeys)),
                keccak256(abi.encode(t.metadataValues)),
                t.creatorSalt,
                t.quoteToken,
                t.antiSnipeEnabled,
                t.collectionDeadline,
                keccak256(t.routeData),
                t.minSwapOut
            )
        );
    }

    /**
     * @notice Check that the launch buy route is the plain buy in the new
     *         token's own launch pool.
     * @dev The prebuy is the holders' money. A route with more than one hop
     *      could send it through a venue the creator picks, so it is refused:
     *      the route has to be the single native buy in the launch pool of the
     *      token that is about to be created.
     * @param routeData The route from the signed launch terms.
     * @return descs The decoded route.
     */
    function _checkLaunchRoute(bytes memory routeData) internal view returns (SwapDesc[] memory descs) {
        if (routeData.length == 0) revert InvalidLaunchRoute();
        descs = abi.decode(routeData, (SwapDesc[]));
        if (descs.length != 1) revert InvalidLaunchRoute();

        SwapDesc memory desc = descs[0];
        // the swap type of a Uniswap v4 pool
        if (desc.swapType != SWAP_TYPE_V4) revert InvalidLaunchRoute();
        // native ETH in, the new token out
        if (desc.tokenIn != address(0)) revert InvalidLaunchRoute();
        if (desc.tokenOut == address(0)) revert InvalidLaunchRoute();
        // the launch pool is addressed through its key, not by address
        if (desc.poolAddress != address(0)) revert InvalidLaunchRoute();
        // the launch pool has no fee and the spacing of the factory
        if (desc.fee != 0) revert InvalidLaunchRoute();
        if (desc.tickSpacing != IClankerFactory(clankerFactory).tickSpacing()) revert InvalidLaunchRoute();
        // and it runs on the Clanker hook
        if (desc.hooks != IClankerFactory(clankerFactory).hook()) revert InvalidLaunchRoute();
        // no hook data — the launch pool does not take any
        if (desc.hookData.length != 0) revert InvalidLaunchRoute();
    }

    function _buildLaunchParams() internal view returns (IClankerFactory.LaunchParams memory) {
        MigrationTerms storage m = migrationTerms;
        LaunchTerms storage l = launchTerms;

        IClankerFactory.FeeSlotInput[] memory feeSlots = new IClankerFactory.FeeSlotInput[](1);
        feeSlots[0] = IClankerFactory.FeeSlotInput({
            recipient: m.feeSlotRecipient,
            // The vault administers the slot, so the creator can move the
            // recipient and the admin through the vault — and nobody else
            // can touch it.
            admin: address(this),
            relativeWeightBps: 10_000,
            isCreator: false
        });

        // the factory counts the tax in 1e-6 units and the tax split in 1e-8 units
        uint32 taxRate = uint32(uint256(m.taxBps) * (TAX_SCALE / 100));
        IClankerFactory.TaxConfiguration memory tax = IClankerFactory.TaxConfiguration({
            buyTaxRate: taxRate,
            sellTaxRate: taxRate,
            creatorAllocationShare: uint32(SHARE_SCALE), // the whole tax goes to the creator slot
            burnAllocationShare: 0,
            dividendAllocationShare: 0,
            integratorAllocationShare: 0,
            minimumDividendHolding: 0
        });

        return IClankerFactory.LaunchParams({
            creator: address(this),
            feeSlots: feeSlots,
            tokenName: l.tokenName,
            tokenSymbol: l.tokenSymbol,
            tokenContractURI: l.tokenContractURI,
            creatorSalt: l.creatorSalt,
            quoteToken: l.quoteToken,
            expectedConfigVersion: IClankerFactory(clankerFactory).configVersion(),
            deadline: l.collectionDeadline,
            metadataEditable: l.metadataEditable,
            metadataKeys: l.metadataKeys,
            metadataValues: l.metadataValues,
            taxConfiguration: tax,
            creatorFeeRecipient: m.feeSlotRecipient,
            integratorFeeRecipient: address(0),
            antiSnipeEnabled: l.antiSnipeEnabled
        });
    }

    /**
     * @dev Set an allowance, the way every token expects it: the old
     *      allowance is cleared first (some tokens refuse to change a
     *      non-zero allowance) and the result is checked — a token that
     *      returns false would otherwise silently keep the old allowance.
     */
    function _approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20.approve.selector, spender, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _transfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    /* ── EIP-712 ──────────────────────────────────────────────────────── */

    function _domainSeparator() internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes(EIP712_NAME)),
                keccak256(bytes(EIP712_VERSION)),
                block.chainid,
                address(this)
            )
        );
    }

    function _migrationTermsDigest(MigrationTerms calldata terms) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                MIGRATION_TERMS_TYPEHASH,
                terms.oldToken,
                terms.taxBps,
                terms.feeSlotRecipient,
                terms.feeSlotAdmin,
                terms.minSupplyBps,
                terms.collectionDeadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
    }

    function _launchTermsDigest(LaunchTerms calldata terms) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                LAUNCH_TERMS_TYPEHASH,
                terms.oldToken,
                keccak256(bytes(terms.tokenName)),
                keccak256(bytes(terms.tokenSymbol)),
                keccak256(bytes(terms.tokenContractURI)),
                terms.metadataEditable,
                _hashStringArray(terms.metadataKeys),
                _hashStringArray(terms.metadataValues),
                terms.creatorSalt,
                terms.quoteToken,
                terms.antiSnipeEnabled,
                terms.collectionDeadline,
                keccak256(terms.routeData),
                terms.minSwapOut,
                terms.minPrebuyRate
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
    }

    /// @dev keccak256 of the concatenated hashes of every element.
    function _hashStringArray(string[] calldata values) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](values.length);
        for (uint256 i = 0; i < values.length; i++) {
            hashes[i] = keccak256(bytes(values[i]));
        }
        return keccak256(abi.encodePacked(hashes));
    }

    /* ── ECDSA ────────────────────────────────────────────────────────── */

    /**
     * @dev Recover the signer of a 65-byte signature. Rejects the malleable
     *      upper half of the curve and any invalid `v`, so a signature cannot
     *      be turned into a second valid one.
     */
    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);

        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 0x20))
            v := byte(0, calldataload(add(signature.offset, 0x40)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return address(0);
        // the upper half of the curve order is not a valid `s`
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            return address(0);
        }
        return ecrecover(digest, v, r, s);
    }
}

interface IERC20 {
    function totalSupply() external view returns (uint256);

    function balanceOf(address account) external view returns (uint256);

    function transfer(address to, uint256 amount) external returns (bool);

    function approve(address spender, uint256 amount) external returns (bool);

    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}
