// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title OrahNativeStaking
 * @notice Non-custodial ERC-20 staking with separately funded rewards.
 *         The 0.30% protocol fee is taken from rewards at claim time, never
 *         from the user's staked principal.
 *
 * This contract is source-only until explicitly deployed and configured.
 * Rewards must be funded by the owner before claims can succeed.
 */
contract OrahNativeStaking is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_BPS = 30;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MAX_ANNUAL_RATE_BPS = 10_000;
    uint256 public constant YEAR_DAYS = 365;

    address public constant FEE_RECIPIENT =
        0x67C7f23eE49B6417661748F23F743C0B274039e2;

    struct PoolConfig {
        uint16 annualRateBps;
        bool enabled;
    }

    struct Position {
        address owner;
        address token;
        uint256 amount;
        uint64 startedAt;
        uint64 unlocksAt;
        uint16 lockDays;
        uint16 annualRateBps;
        bool principalWithdrawn;
        bool rewardsClaimed;
    }

    uint256 public nextPositionId = 1;
    mapping(address token => mapping(uint16 lockDays => PoolConfig)) public pools;
    mapping(uint256 positionId => Position) public positions;
    mapping(address token => uint256 amount) public availableRewardBalance;

    event PoolConfigured(
        address indexed token,
        uint16 indexed lockDays,
        uint16 annualRateBps,
        bool enabled
    );
    event RewardsFunded(address indexed token, address indexed funder, uint256 amount);
    event Staked(
        uint256 indexed positionId,
        address indexed owner,
        address indexed token,
        uint256 amount,
        uint16 lockDays,
        uint16 annualRateBps,
        uint64 unlocksAt
    );
    event PrincipalWithdrawn(uint256 indexed positionId, address indexed owner, uint256 amount);
    event RewardsClaimed(
        uint256 indexed positionId,
        address indexed owner,
        address indexed token,
        uint256 grossReward,
        uint256 fee,
        uint256 netReward
    );

    error InvalidToken();
    error InvalidLockDuration();
    error InvalidRate();
    error PoolDisabled();
    error InvalidAmount();
    error UnsupportedFeeOnTransferToken();
    error PositionNotFound();
    error NotPositionOwner();
    error PositionStillLocked();
    error AlreadyWithdrawn();
    error AlreadyClaimed();
    error InsufficientRewardReserve();

    constructor() Ownable(msg.sender) {}

    /**
     * @notice Configure one supported ERC-20 pool and fixed lock duration.
     * @dev Only the four product lock periods are accepted.
     */
    function configurePool(
        address token,
        uint16 lockDays,
        uint16 annualRateBps,
        bool enabled
    ) external onlyOwner {
        if (token == address(0) || token.code.length == 0) revert InvalidToken();
        if (!_isSupportedLock(lockDays)) revert InvalidLockDuration();
        if (annualRateBps == 0 || annualRateBps > MAX_ANNUAL_RATE_BPS) revert InvalidRate();

        pools[token][lockDays] = PoolConfig({
            annualRateBps: annualRateBps,
            enabled: enabled
        });

        emit PoolConfigured(token, lockDays, annualRateBps, enabled);
    }

    /**
     * @notice Prefund a token's reward reserve. Staked principal is not counted
     *         as reward liquidity and cannot be spent by this function.
     */
    function fundRewards(address token, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(0) || token.code.length == 0) revert InvalidToken();
        if (amount == 0) revert InvalidAmount();

        IERC20 rewardToken = IERC20(token);
        uint256 beforeBalance = rewardToken.balanceOf(address(this));
        rewardToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = rewardToken.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert UnsupportedFeeOnTransferToken();

        availableRewardBalance[token] += amount;
        emit RewardsFunded(token, msg.sender, amount);
    }

    /**
     * @notice Stake an allowlisted ERC-20 for one supported fixed period.
     */
    function stake(
        address token,
        uint256 amount,
        uint16 lockDays
    ) external nonReentrant returns (uint256 positionId) {
        PoolConfig memory config = pools[token][lockDays];
        if (!config.enabled) revert PoolDisabled();
        if (amount == 0) revert InvalidAmount();

        IERC20 stakeToken = IERC20(token);
        uint256 beforeBalance = stakeToken.balanceOf(address(this));
        stakeToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = stakeToken.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert UnsupportedFeeOnTransferToken();

        uint64 startedAt = uint64(block.timestamp);
        uint64 unlocksAt = uint64(block.timestamp + uint256(lockDays) * 1 days);
        positionId = nextPositionId++;
        positions[positionId] = Position({
            owner: msg.sender,
            token: token,
            amount: amount,
            startedAt: startedAt,
            unlocksAt: unlocksAt,
            lockDays: lockDays,
            annualRateBps: config.annualRateBps,
            principalWithdrawn: false,
            rewardsClaimed: false
        });

        emit Staked(
            positionId,
            msg.sender,
            token,
            amount,
            lockDays,
            config.annualRateBps,
            unlocksAt
        );
    }

    /**
     * @notice Return the fixed gross reward owed at maturity, before protocol fee.
     */
    function grossReward(uint256 positionId) public view returns (uint256) {
        Position memory position = positions[positionId];
        if (position.owner == address(0)) revert PositionNotFound();
        return (
            position.amount *
            uint256(position.annualRateBps) *
            uint256(position.lockDays)
        ) / (BPS_DENOMINATOR * YEAR_DAYS);
    }

    /**
     * @notice Withdraw principal after maturity. This is independent of reward
     *         funding, so an underfunded reward reserve cannot trap principal.
     */
    function withdrawPrincipal(uint256 positionId) external nonReentrant {
        Position storage position = _ownedPosition(positionId);
        if (block.timestamp < position.unlocksAt) revert PositionStillLocked();
        if (position.principalWithdrawn) revert AlreadyWithdrawn();

        position.principalWithdrawn = true;
        IERC20(position.token).safeTransfer(msg.sender, position.amount);
        emit PrincipalWithdrawn(positionId, msg.sender, position.amount);
    }

    /**
     * @notice Claim matured rewards. 0.30% of gross rewards is sent directly to
     *         FEE_RECIPIENT; the remaining reward goes to the position owner.
     */
    function claimRewards(uint256 positionId) external nonReentrant {
        Position storage position = _ownedPosition(positionId);
        if (block.timestamp < position.unlocksAt) revert PositionStillLocked();
        if (position.rewardsClaimed) revert AlreadyClaimed();

        uint256 reward = grossReward(positionId);
        if (availableRewardBalance[position.token] < reward) {
            revert InsufficientRewardReserve();
        }

        position.rewardsClaimed = true;
        availableRewardBalance[position.token] -= reward;

        uint256 fee = (reward * FEE_BPS) / BPS_DENOMINATOR;
        uint256 netReward = reward - fee;
        IERC20 rewardToken = IERC20(position.token);
        if (fee > 0) rewardToken.safeTransfer(FEE_RECIPIENT, fee);
        if (netReward > 0) rewardToken.safeTransfer(msg.sender, netReward);

        emit RewardsClaimed(positionId, msg.sender, position.token, reward, fee, netReward);
    }

    function _ownedPosition(uint256 positionId) private view returns (Position storage position) {
        position = positions[positionId];
        if (position.owner == address(0)) revert PositionNotFound();
        if (position.owner != msg.sender) revert NotPositionOwner();
    }

    function _isSupportedLock(uint16 lockDays) private pure returns (bool) {
        return lockDays == 30 || lockDays == 60 || lockDays == 90 || lockDays == 180;
    }
}
