// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IEcosystemToken {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/**
 * @title EcosystemVault
 * @notice Stakes CLANKENIZED and distributes ecosystem ERC20 tokens bought
 *         with ETH received by the vault. The admin chooses each buyback.
 * @dev Point the existing Clanker reward slot at this contract. Claim fees
 *      through the Clanker interface; the resulting ETH is recorded by receive().
 */
contract EcosystemVault {
    uint256 public constant ACC_PRECISION = 1e30;
    uint256 public constant MAX_ACTIVE_REWARD_TOKENS = 12;
    uint256 public constant MAX_TRACKED_REWARD_TOKENS = 32;
    uint256 public constant UNSTAKE_DELAY = 24 hours;

    address public immutable stakeToken;
    address public immutable allowanceHolder;
    address public admin;
    address public pendingAdmin;

    uint256 public totalStaked;
    uint256 public totalUnstaking;
    uint256 public buybackReserve;

    struct UnstakeRequest {
        uint256 amount;
        uint64 unlockTime;
    }

    // The active list can be edited. The historical list stays in the
    // accounting loop so delisted tokens remain claimable after stake changes.
    address[] public rewardTokens;
    address[] public trackedRewardTokens;
    mapping(address => bool) public isRewardToken;
    mapping(address => bool) public isTrackedRewardToken;
    mapping(address => uint256) private activeIndexPlusOne;
    mapping(address => uint256) public accRewardPerShare;
    mapping(address => uint256) public rewardLiability;
    mapping(address => uint256) public staked;
    mapping(address => UnstakeRequest) public unstakeRequests;
    // These two mappings store ACC_PRECISION-scaled token amounts.
    mapping(address => mapping(address => uint256)) public rewardDebt;
    mapping(address => mapping(address => uint256)) public accrued;

    uint256 private entered;
    bool private buybackInProgress;

    error Unauthorized();
    error InvalidAddress();
    error InvalidToken();
    error InvalidAmount();
    error TooManyTokens();
    error Reentrancy();
    error TransferFailed();
    error InexactTransfer();
    error Slippage();
    error Expired();
    error InvalidRefund();
    error SwapFailed();
    error AlreadyUnstaking();
    error NotUnstaking();
    error CooldownActive();
    error ProtectedBalance();

    event ETHReceived(address indexed sender, uint256 amount);
    event ReserveFunded(address indexed sender, uint256 amount);
    event RewardTokenAdded(address indexed token);
    event RewardTokenRemoved(address indexed token);
    event AdminTransferStarted(address indexed oldAdmin, address indexed proposedAdmin);
    event AdminTransferred(address indexed oldAdmin, address indexed newAdmin);
    event EmergencyETHWithdrawn(address indexed to, uint256 amount);
    event EmergencyTokenWithdrawn(address indexed token, address indexed to, uint256 amount);
    event Staked(address indexed holder, uint256 amount);
    event UnstakeRequested(address indexed holder, uint256 amount, uint64 unlockTime);
    event UnstakeCancelled(address indexed holder, uint256 amount);
    event Withdrawn(address indexed holder, uint256 amount);
    event Bought(address indexed token, uint256 ethSpent, uint256 tokensReceived);
    event Claimed(address indexed holder, address indexed token, uint256 amount);

    modifier nonReentrant() {
        if (entered != 0) revert Reentrancy();
        entered = 1;
        _;
        entered = 0;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert Unauthorized();
        _;
    }

    constructor(address stakeToken_, address allowanceHolder_, address admin_) {
        if (stakeToken_ == address(0) || allowanceHolder_ == address(0) || admin_ == address(0)) {
            revert InvalidAddress();
        }
        if (stakeToken_.code.length == 0 || allowanceHolder_.code.length == 0) revert InvalidAddress();
        stakeToken = stakeToken_;
        allowanceHolder = allowanceHolder_;
        admin = admin_;
    }

    /**
     * @notice Credit ETH paid to the vault by Clanker, or sent directly.
     * @dev Refunds received during buyback are accounted once at the end of
     *      that transaction rather than being credited again here.
     */
    receive() external payable {
        if (!buybackInProgress) {
            buybackReserve += msg.value;
            emit ETHReceived(msg.sender, msg.value);
        }
    }

    function fundBuybackReserve() external payable onlyAdmin {
        if (msg.value == 0) revert InvalidAmount();
        buybackReserve += msg.value;
        emit ReserveFunded(msg.sender, msg.value);
    }

    /** @notice Approve a token for future purchases; existing claims survive delisting. */
    function addRewardToken(address token) external onlyAdmin {
        if (token == address(0) || token == stakeToken || isRewardToken[token] || token.code.length == 0) {
            revert InvalidToken();
        }
        if (rewardTokens.length == MAX_ACTIVE_REWARD_TOKENS) revert TooManyTokens();
        if (!isTrackedRewardToken[token]) {
            if (trackedRewardTokens.length == MAX_TRACKED_REWARD_TOKENS) revert TooManyTokens();
            isTrackedRewardToken[token] = true;
            trackedRewardTokens.push(token);
        }
        isRewardToken[token] = true;
        rewardTokens.push(token);
        activeIndexPlusOne[token] = rewardTokens.length;
        emit RewardTokenAdded(token);
    }

    /** @notice Free one of the 12 active slots without cancelling past rewards. */
    function removeRewardToken(address token) external onlyAdmin {
        if (!isRewardToken[token]) revert InvalidToken();
        uint256 index = activeIndexPlusOne[token] - 1;
        uint256 last = rewardTokens.length - 1;
        if (index != last) {
            address moved = rewardTokens[last];
            rewardTokens[index] = moved;
            activeIndexPlusOne[moved] = index + 1;
        }
        rewardTokens.pop();
        delete activeIndexPlusOne[token];
        isRewardToken[token] = false;
        emit RewardTokenRemoved(token);
    }

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert InvalidAddress();
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert Unauthorized();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        _settle(msg.sender);
        uint256 beforeBalance = IEcosystemToken(stakeToken).balanceOf(address(this));
        _transferFrom(stakeToken, msg.sender, address(this), amount);
        if (IEcosystemToken(stakeToken).balanceOf(address(this)) - beforeBalance != amount) {
            revert InexactTransfer();
        }
        staked[msg.sender] += amount;
        totalStaked += amount;
        _checkpoint(msg.sender);
        emit Staked(msg.sender, amount);
    }

    /** @notice Requested principal stops earning immediately and unlocks in 24 hours. */
    function requestUnstake(uint256 amount) external nonReentrant {
        if (amount == 0 || amount > staked[msg.sender]) revert InvalidAmount();
        if (unstakeRequests[msg.sender].amount != 0) revert AlreadyUnstaking();
        _settle(msg.sender);
        staked[msg.sender] -= amount;
        totalStaked -= amount;
        totalUnstaking += amount;
        _checkpoint(msg.sender);
        uint64 unlockTime = uint64(block.timestamp + UNSTAKE_DELAY);
        unstakeRequests[msg.sender] = UnstakeRequest({amount: amount, unlockTime: unlockTime});
        emit UnstakeRequested(msg.sender, amount, unlockTime);
    }

    function cancelUnstake() external nonReentrant {
        uint256 amount = unstakeRequests[msg.sender].amount;
        if (amount == 0) revert NotUnstaking();
        _settle(msg.sender);
        delete unstakeRequests[msg.sender];
        totalUnstaking -= amount;
        staked[msg.sender] += amount;
        totalStaked += amount;
        _checkpoint(msg.sender);
        emit UnstakeCancelled(msg.sender, amount);
    }

    function withdrawUnstaked() external nonReentrant returns (uint256 amount) {
        UnstakeRequest memory request = unstakeRequests[msg.sender];
        amount = request.amount;
        if (amount == 0) revert NotUnstaking();
        if (block.timestamp < request.unlockTime) revert CooldownActive();
        delete unstakeRequests[msg.sender];
        totalUnstaking -= amount;
        uint256 beforeBalance = IEcosystemToken(stakeToken).balanceOf(msg.sender);
        _transfer(stakeToken, msg.sender, amount);
        if (IEcosystemToken(stakeToken).balanceOf(msg.sender) - beforeBalance != amount) {
            revert InexactTransfer();
        }
        emit Withdrawn(msg.sender, amount);
    }

    /**
     * @notice The admin triggers a buyback directly from the vault.
     * @dev Obtain a fresh native ETH quote with taker and recipient equal to
     *      this vault. Require the quoted transaction.to to be the immutable
     *      AllowanceHolder and transaction.value to equal ethAmount.
     */
    function buyback(address token, uint256 ethAmount, uint256 minOut, uint256 deadline, bytes calldata route)
        external
        onlyAdmin
        nonReentrant
    {
        if (!isRewardToken[token]) revert InvalidToken();
        if (totalStaked == 0 || ethAmount == 0 || ethAmount > buybackReserve || minOut == 0 || route.length == 0) {
            revert InvalidAmount();
        }
        if (block.timestamp > deadline) revert Expired();

        uint256 ethBefore = address(this).balance;
        uint256 tokenBefore = IEcosystemToken(token).balanceOf(address(this));
        buybackReserve -= ethAmount;
        buybackInProgress = true;
        (bool ok,) = allowanceHolder.call{value: ethAmount}(route);
        if (!ok) revert SwapFailed();
        buybackInProgress = false;
        uint256 ethAfter = address(this).balance;
        if (ethAfter > ethBefore || ethBefore - ethAfter > ethAmount) revert InvalidRefund();
        uint256 ethSpent = ethBefore - ethAfter;
        if (ethSpent == 0) revert InvalidRefund();
        buybackReserve += ethAmount - ethSpent;

        uint256 received = IEcosystemToken(token).balanceOf(address(this)) - tokenBefore;
        if (received < minOut) revert Slippage();
        rewardLiability[token] += received;
        accRewardPerShare[token] += (received * ACC_PRECISION) / totalStaked;
        emit Bought(token, ethSpent, received);
    }

    function pending(address holder, address token) external view returns (uint256) {
        if (!isTrackedRewardToken[token]) return 0;
        return (accrued[holder][token] + staked[holder] * accRewardPerShare[token] - rewardDebt[holder][token])
            / ACC_PRECISION;
    }

    function claim(address token) external nonReentrant returns (uint256 amount) {
        if (!isTrackedRewardToken[token]) revert InvalidToken();
        uint256 scaled = accrued[msg.sender][token] + staked[msg.sender] * accRewardPerShare[token]
            - rewardDebt[msg.sender][token];
        amount = scaled / ACC_PRECISION;
        if (amount == 0) revert InvalidAmount();
        accrued[msg.sender][token] = scaled % ACC_PRECISION;
        rewardDebt[msg.sender][token] = staked[msg.sender] * accRewardPerShare[token];
        rewardLiability[token] -= amount;
        uint256 beforeBalance = IEcosystemToken(token).balanceOf(msg.sender);
        _transfer(token, msg.sender, amount);
        if (IEcosystemToken(token).balanceOf(msg.sender) - beforeBalance != amount) revert InexactTransfer();
        emit Claimed(msg.sender, token, amount);
    }

    /** @notice Recover ETH, including unused buyback funds. */
    function emergencyWithdrawETH(address payable to, uint256 amount) external onlyAdmin nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 balance = address(this).balance;
        if (amount == 0 || amount > balance) revert InvalidAmount();
        uint256 surplus = balance - buybackReserve;
        if (amount > surplus) buybackReserve -= amount - surplus;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit EmergencyETHWithdrawn(to, amount);
    }

    /**
     * @notice Recover only ERC20 assets beyond protected user principal and
     *         unpaid rewards, including for tokens removed from the active list.
     */
    function emergencyWithdrawERC20Token(address token, address to, uint256 amount)
        external
        onlyAdmin
        nonReentrant
    {
        if (token.code.length == 0 || to == address(0)) revert InvalidAddress();
        if (amount == 0) revert InvalidAmount();
        uint256 protectedAmount = token == stakeToken
            ? totalStaked + totalUnstaking
            : (isTrackedRewardToken[token] ? rewardLiability[token] : 0);
        uint256 balance = IEcosystemToken(token).balanceOf(address(this));
        if (balance < protectedAmount || amount > balance - protectedAmount) revert ProtectedBalance();
        _transfer(token, to, amount);
        if (IEcosystemToken(token).balanceOf(address(this)) < protectedAmount) revert ProtectedBalance();
        emit EmergencyTokenWithdrawn(token, to, amount);
    }

    function rewardTokenCount() external view returns (uint256) {
        return rewardTokens.length;
    }

    function trackedRewardTokenCount() external view returns (uint256) {
        return trackedRewardTokens.length;
    }

    function _settle(address holder) private {
        uint256 balance = staked[holder];
        for (uint256 i; i < trackedRewardTokens.length; ++i) {
            address token = trackedRewardTokens[i];
            accrued[holder][token] += balance * accRewardPerShare[token] - rewardDebt[holder][token];
        }
    }

    function _checkpoint(address holder) private {
        for (uint256 i; i < trackedRewardTokens.length; ++i) {
            address token = trackedRewardTokens[i];
            rewardDebt[holder][token] = staked[holder] * accRewardPerShare[token];
        }
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IEcosystemToken.transfer.selector, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _transferFrom(address token, address from, address to, uint256 amount) private {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(IEcosystemToken.transferFrom.selector, from, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
