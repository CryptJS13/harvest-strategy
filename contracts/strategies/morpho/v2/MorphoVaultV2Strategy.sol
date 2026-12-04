// SPDX-License-Identifier: Unlicense
pragma solidity 0.8.26;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "../../../base/interface/IUniversalLiquidator.sol";
import "../../../base/upgradability/BaseUpgradeableStrategy.sol";
import "../../../base/interface/morpho/IMorphoVault.sol";

contract MorphoVaultV2Strategy is BaseUpgradeableStrategy {

  using SafeERC20 for IERC20;

  /// @notice Emitted when underlying was not supplied: the Morpho vault would not take it and it was
  /// left idle, or a hard work found the vault refusing to pay out and handed it back to the vault.
  event SupplyDeferred(uint256 amount);
  /// @notice Emitted when the Morpho vault refused the redemption for a fee, which was left pending.
  event FeeRedeemDeferred(uint256 amount);

  address public constant harvestMSIG = address(0xF49440C1F012d041802b25A73e5B0B9166a75c02);

  // additional storage slots (on top of BaseUpgradeableStrategy ones) are defined here
  bytes32 internal constant _MORPHO_VAULT_SLOT = 0xf5b51c17c9e35d4327e4aa5b82628726ecdd06e6cb73d4658ac1e871f3879ea3;
  bytes32 internal constant _STORED_SUPPLIED_SLOT = 0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2;
  bytes32 internal constant _PENDING_FEE_SLOT = 0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97;

    // this would be reset on each upgrade
  address[] public rewardTokens;

  struct Stream {
    uint256 lastUpdate;     // last timestamp we updated unlocked accounting
    uint256 periodFinish;   // end of current stream period
    uint256 rate;          // tokens per second (truncated), in token's natural units

    uint256 accounted;     // how many tokens are reserved/managed by the stream (locked+unlocked-not-yet-sold)
    uint256 unlocked;      // unlocked amount accumulated since last sale (ready to sell)
    uint256 duration;      // distribution duration (seconds). 0 disables streaming (sell all)
  }

  mapping(address => Stream) internal _stream;

  constructor() BaseUpgradeableStrategy() {
    assert(_MORPHO_VAULT_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.morphoVault")) - 1));
    assert(_STORED_SUPPLIED_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.storedSupplied")) - 1));
    assert(_PENDING_FEE_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.pendingFee")) - 1));
  }

  function initializeBaseStrategy(
    address _storage,
    address _underlying,
    address _vault,
    address _morphoVault,
    address _rewardToken
  )
  public initializer {
    BaseUpgradeableStrategy.initialize(
      _storage,
      _underlying,
      _vault,
      _morphoVault,
      _rewardToken,
      harvestMSIG
    );

    require(IMorphoVault(_morphoVault).asset() == _underlying, "Underlying mismatch");
    _setMorphoVault(_morphoVault);
  }

  function currentSupplied() public view returns (uint256) {
    address _morphoVault = morphoVault();
    return IMorphoVault(_morphoVault).convertToAssets(IMorphoVault(_morphoVault).balanceOf(address(this)));
  }

  function storedSupplied() public view returns (uint256) {
    return getUint256(_STORED_SUPPLIED_SLOT);
  }

  function _updateStoredSupplied() internal {
    setUint256(_STORED_SUPPLIED_SLOT, currentSupplied());
  }

  function totalFeeNumerator() public view returns (uint256) {
    return strategistFeeNumerator() + platformFeeNumerator() + profitSharingNumerator();
  }

  function pendingFee() public view returns (uint256) {
    return getUint256(_PENDING_FEE_SLOT);
  }

  function _accrueFee() internal {
    // read once: on a Morpho Vault V2 `currentSupplied()` walks every adapter
    uint256 supplied = currentSupplied();
    uint256 stored = storedSupplied();
    uint256 fee;
    if (supplied > stored) {
      fee = (supplied - stored) * totalFeeNumerator() / feeDenominator();
    }
    setUint256(_PENDING_FEE_SLOT, pendingFee() + fee);
  }

  /**
  * A pending fee at or below this is left to accumulate instead of being redeemed and sent to
  * the reward forwarder, a Morpho withdrawal plus a notify that swaps the fee, which is not
  * worth its gas on a dust-sized fee. Scaled to the underlying: a hundred-thousandth of one
  * whole token above 8 decimals (1e13 wei on an 18-decimal asset), 1e3 base units at 7-8
  * decimals (1e3 sat on WBTC) and 1e4 at 6 decimals or fewer (0.01 USDC). It also caps what
  * `withdrawAllToVault` can leave behind in the strategy, so it must stay small in value.
  */
  function feeFloor() public view virtual returns (uint256) {
    uint256 decimals = IERC20Metadata(underlying()).decimals();
    if (decimals > 8) {
      return 10 ** (decimals - 5);
    }
    return decimals > 6 ? 1e3 : 1e4;
  }

  /**
  * Pays the pending fee to the reward forwarder once it is above `feeFloor()`. Returns true when
  * the Morpho vault refused the redemption: nothing is paid and the caller must not supply
  * anything in this call, because a vault that will not pay out the fee will not pay out
  * whatever goes into it either (see `doHardWork`).
  *
  * While the strategy holds Morpho shares the fee is taken out of that position and never out of
  * idle underlying. Idle underlying at hard-work time is mostly fresh deposits the vault has just
  * invested; paying the fee from them on a Morpho vault that refuses withdrawals would let the
  * hard work carry on and supply the rest into that vault, out of the depositors' reach. Only
  * when there is no position at all - after `emergencyExit` - is the fee paid from idle, which is
  * then all that backs it.
  *
  * The fee redemption is not a liquidity check. It only runs when the pending fee is above
  * `feeFloor()` - below that a hard work supplies without asking the Morpho vault for anything,
  * even one that refuses withdrawals - and even then it only proves the vault can pay out a
  * fee-sized amount. Use `pauseInvesting()` on a vault known to be illiquid.
  */
  function _handleFee() internal returns (bool refused) {
    _accrueFee();
    uint256 fee = pendingFee();
    uint256 floor = feeFloor();
    if (fee <= floor) {
      return false;
    }
    address _underlying = underlying();
    uint256 shares = IMorphoVault(morphoVault()).balanceOf(address(this));
    uint256 available;
    if (shares > 0) {
      uint256 balanceBefore = IERC20(_underlying).balanceOf(address(this));
      if (!_redeemForFee(fee, shares)) {
        return true;
      }
      available = IERC20(_underlying).balanceOf(address(this)) - balanceBefore;
    } else {
      available = IERC20(_underlying).balanceOf(address(this));
    }
    // `available` falls short of the fee only when the whole position was worth less than it
    fee = Math.min(fee, available);
    if (fee <= floor) {
      return false;
    }
    uint256 balanceIncrease = fee * feeDenominator() / totalFeeNumerator();
    _notifyProfitInRewardToken(_underlying, balanceIncrease);
    setUint256(_PENDING_FEE_SLOT, pendingFee() - fee);
    return false;
  }

  /**
  * Redeems `amount` from the Morpho vault towards a fee, or every share when the position is
  * worth no more than that. Returns false, and emits `FeeRedeemDeferred`, when the vault
  * refuses - an illiquid vault, a gate. The position's worth is taken from `storedSupplied()`
  * rather than re-read: on a Morpho Vault V2 `convertToAssets` walks every adapter, ~40k gas on
  * every hard work. A stale figure can only make the `withdraw` below ask for more than the
  * shares cover after a loss, and that refusal is handled like any other.
  */
  function _redeemForFee(uint256 amount, uint256 shares) internal returns (bool) {
    address _morphoVault = morphoVault();
    if (amount >= storedSupplied()) {
      try IMorphoVault(_morphoVault).redeem(shares, address(this), address(this)) returns (uint256) {
        return true;
      } catch {
        emit FeeRedeemDeferred(amount);
        return false;
      }
    }
    try IMorphoVault(_morphoVault).withdraw(amount, address(this), address(this)) {
      return true;
    } catch {
      // After a loss `storedSupplied()` can be stale-high, so the position may really be worth
      // less than the fee: then `withdraw` is refused for want of shares, not of liquidity.
      // Re-read the position (only on this path) and redeem all of it before calling it a refusal.
      if (amount >= IMorphoVault(_morphoVault).convertToAssets(shares)) {
        try IMorphoVault(_morphoVault).redeem(shares, address(this), address(this)) returns (uint256) {
          return true;
        } catch {}
      }
      emit FeeRedeemDeferred(amount);
      return false;
    }
  }

  function depositArbCheck() public pure returns (bool) {
    // there's no arb here.
    return true;
  }

  function unsalvagableTokens(address token) public view returns (bool) {
    return (token == underlying() || token == morphoVault());
  }

  /**
  * Exits the Morpho vault and transfers everything to the vault except the fee still pending,
  * which stays in the strategy as idle underlying.
  */
  function withdrawAllToVault() public restricted {
    address _underlying = underlying();
    _handleFee();
    _liquidateRewards();
    _redeemAll();
    // Every Morpho share has been redeemed, so the idle balance is the whole position. Whatever
    // fee `_handleFee` did not pay - at or below `feeFloor()`, or deferred because the Morpho
    // vault refused the redemption (and a vault that refuses that will normally refuse
    // `_redeemAll` too) - is kept back here, idle, and nowhere else: nothing stays supplied, so
    // the strategy is left holding exactly that fee and `investedUnderlyingBalance()` reads
    // zero. Handing it to the vault as well would leave `pendingFee` with nothing behind it.
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    uint256 fee = pendingFee();
    if (balance > fee) {
      IERC20(_underlying).safeTransfer(vault(), balance - fee);
    }
    _updateStoredSupplied();
  }

  /**
  * Pulls the whole position out of the Morpho vault and pauses investing, so the next hard work
  * does not put it straight back. The fee is accrued but not paid here, so the exit itself never
  * depends on the reward forwarder's swap; it stays backed by the idle underlying, and the next
  * `withdrawAllToVault` or `doHardWork` pays it from there through the forwarder - and reverts
  * if the forwarder's swap does.
  */
  function emergencyExit() external onlyGovernance {
    _accrueFee();
    _redeemAll();
    _updateStoredSupplied();
    _setPausedInvesting(true);
  }

  /**
  * Stops hard works from supplying, without touching the position. For a Morpho vault that
  * cannot pay out, where `emergencyExit` would itself revert and so could never set the pause.
  */
  function pauseInvesting() external onlyGovernance {
    _setPausedInvesting(true);
  }

  function continueInvesting() external onlyGovernance {
    _setPausedInvesting(false);
  }

  function withdrawToVault(uint256 amountUnderlying) public restricted {
    _accrueFee();
    address _underlying = underlying();
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    if (amountUnderlying <= balance) {
      IERC20(_underlying).safeTransfer(vault(), amountUnderlying);
      _updateStoredSupplied();
      return;
    }
    uint256 toRedeem = amountUnderlying - balance;
    // get some of the underlying
    _redeem(toRedeem);
    // transfer the amount requested (or the amount we have) back to vault()
    IERC20(_underlying).safeTransfer(vault(), amountUnderlying);
    balance = IERC20(_underlying).balanceOf(address(this));
    if (balance > 0) {
      _supply(balance);
    }
    _updateStoredSupplied();
  }

  function addRewardToken(address _token) public onlyGovernance {
    rewardTokens.push(_token);
  }

  function _liquidateRewards() internal {
    if (!sell()) {
      // Profits can be disabled for possible simplified and rapid exit
      emit ProfitsNotCollected(sell(), false);
      return;
    }
    address _rewardToken = rewardToken();
    address _universalLiquidator = universalLiquidator();
    for (uint256 i; i < rewardTokens.length; i++) {
      address token = rewardTokens[i];
      if (token == _rewardToken) continue;
      _syncRewardStream(token);
      uint256 toSell = _pullClaimable(token);
      if (toSell > 0){
        IERC20(token).safeApprove(_universalLiquidator, 0);
        IERC20(token).safeApprove(_universalLiquidator, toSell);
        IUniversalLiquidator(_universalLiquidator).swap(token, _rewardToken, toSell, 1, address(this));
      }
    }
    uint256 rewardBalance = IERC20(_rewardToken).balanceOf(address(this));
    _notifyProfitInRewardToken(_rewardToken, rewardBalance);
    uint256 remainingRewardBalance = IERC20(_rewardToken).balanceOf(address(this));

    if (remainingRewardBalance <= 1e12) {
      return;
    }
  
    address _underlying = underlying();
    if (_underlying != _rewardToken) {
      IERC20(_rewardToken).safeApprove(_universalLiquidator, 0);
      IERC20(_rewardToken).safeApprove(_universalLiquidator, remainingRewardBalance);
      IUniversalLiquidator(_universalLiquidator).swap(_rewardToken, _underlying, remainingRewardBalance, 1, address(this));
    }
  }

  function distributionTime(address token) public view returns (uint256) {
    return _stream[token].duration;
  }

  function sellable(address token) public view returns (uint256) {
    Stream memory stream = _stream[token];
    if (stream.duration == 0) {
      return IERC20(token).balanceOf(address(this));
    }
    uint256 unlockedAccrued = stream.unlocked;
    uint256 last = stream.lastUpdate;
    if (last == 0) return unlockedAccrued;

    uint256 nowTs = block.timestamp;
    uint256 effEnd = Math.min(nowTs, stream.periodFinish);
    if (effEnd <= last) return unlockedAccrued;

    uint256 dt = effEnd - last;
    return unlockedAccrued + (dt * stream.rate);
  }

  function _accrueUnlocked(address token) internal {
    Stream storage stream = _stream[token];
    uint256 nowTs = block.timestamp;

    uint256 last = stream.lastUpdate;
    if (last == 0) {
      stream.lastUpdate = nowTs;
      return;
    }

    uint256 effEnd = Math.min(nowTs, uint256(stream.periodFinish));
    if (effEnd <= last) {
      return;
    }

    uint256 dt = effEnd - last;
    uint256 unlockedNow = dt * uint256(stream.rate);

    if (unlockedNow > 0) {
      stream.unlocked += unlockedNow;
    }

    stream.lastUpdate = effEnd;
  }

  function _syncRewardStream(address token) internal {
    Stream storage stream = _stream[token];
    uint256 nowTs = block.timestamp;

    // If streaming is disabled, we don't need to track anything.
    if (stream.duration == 0) {
      // keep accounting minimal: avoid stale accounted/unlocked causing confusion.
      stream.accounted = 0;
      stream.unlocked = 0;
      stream.rate = 0;
      stream.lastUpdate = nowTs;
      stream.periodFinish = nowTs;
      return;
    }

    _accrueUnlocked(token);

    uint256 bal = IERC20(token).balanceOf(address(this));
    uint256 accounted = stream.accounted;
    uint256 newlyArrived = (bal > accounted) ? (bal - accounted) : 0;

    if (newlyArrived == 0) {
      return;
    }

    uint256 duration = stream.duration;

    uint256 leftover = 0;
    if (nowTs < uint256(stream.periodFinish)) {
      uint256 remaining = uint256(stream.periodFinish) - nowTs;
      leftover = remaining * uint256(stream.rate);
    }

    uint256 totalToStream = newlyArrived + leftover;
    uint256 newRate = totalToStream / duration;

    stream.rate = newRate;
    stream.lastUpdate = nowTs;
    stream.periodFinish = nowTs + duration;

    // 4) Increase accounted by the newly arrived amount (we now manage it)
    stream.accounted = accounted + newlyArrived;
  }

  function _pullClaimable(address token) internal returns (uint256 amount) {
    Stream storage stream = _stream[token];

    if (stream.duration == 0) {
      amount = IERC20(token).balanceOf(address(this));
      return amount;
    }

    _accrueUnlocked(token);

    amount = stream.unlocked;
    if (amount == 0) return 0;

    uint256 bal = IERC20(token).balanceOf(address(this));
    amount = Math.min(amount, bal);

    stream.unlocked -= amount;

    if (stream.accounted >= amount) {
      stream.accounted -= amount;
    } else {
      // very defensive; should not happen unless token is weird (rebasing/fee-on-transfer)
      stream.accounted = 0;
    }
  }

  /**
  * Pays the fee, sells rewards into the underlying, and supplies whatever is idle - unless
  * investing is paused, or the Morpho vault has just refused to pay out the fee.
  *
  * On a refusal the hard work leaves the accounting exactly where the last completed one left
  * it: the fee accrued in this call is rolled back and `storedSupplied()` is not moved, so the
  * share price does not start counting earnings the Morpho vault cannot pay out. Nothing is
  * supplied, and the idle underlying - fresh deposits the vault has just invested, plus any
  * reward proceeds - is handed straight back to the vault. That puts it in the vault's buffer,
  * exactly where it sits on the live builds after their hard work reverts: withdrawals are then
  * served from the buffer without calling into the strategy, so nothing books the interest stuck
  * in the Morpho vault until a hard work completes, and every depositor's claim stays covered.
  * The hand-back keeps back whatever part of `pendingFee()` the stored position does not cover.
  * Normally that is nothing - a refusal needs Morpho shares, and the fee is backed by them - but
  * after `emergencyExit` the fee is backed by idle alone, and shares can still turn up (anyone
  * can transfer them to the strategy); handing that idle back would leave the fee unbacked and
  * the vault's total too high by it until the next completed hard work.
  *
  * When the fee is at or below the floor nothing is redeemed and nothing is refused, so a deposit
  * the Morpho vault will not take stays idle in the strategy (see `_supply`), not in the buffer.
  */
  function doHardWork() public restricted {
    uint256 pendingBefore = pendingFee();
    bool feeRefused = _handleFee();
    _claimGeneralIncentives();
    _liquidateRewards();
    uint256 balance = IERC20(underlying()).balanceOf(address(this));
    if (feeRefused) {
      setUint256(_PENDING_FEE_SLOT, pendingBefore);
      uint256 stored = storedSupplied();
      uint256 keep = pendingBefore > stored ? pendingBefore - stored : 0;
      if (balance > keep) {
        uint256 handedBack = balance - keep;
        IERC20(underlying()).safeTransfer(vault(), handedBack);
        emit SupplyDeferred(handedBack);
      }
      return;
    }
    _supply(balance);
    _updateStoredSupplied();
  }

  /**
  * Salvages a token.
  */
  function salvage(address recipient, address token, uint256 amount) public onlyGovernance {
    // To make sure that governance cannot come in and take away the coins
    require(!unsalvagableTokens(token), "token is defined as not salvagable");
    IERC20(token).safeTransfer(recipient, amount);
  }

  /**
  * Returns the current balance.
  */
  function investedUnderlyingBalance() public view returns (uint256) {
    uint256 total = IERC20(underlying()).balanceOf(address(this)) + storedSupplied();
    uint256 fee = pendingFee();
    // Clamped rather than subtracted outright: this is read by every vault entrypoint, so
    // an underflow here would take deposits, withdrawals and the share price down with it.
    return total > fee ? total - fee : 0;
  }

  /**
  * Supplies to the Morpho vault, as much of `amount` as it will take. Whatever it will not take
  * stays idle in the strategy - still counted by `investedUnderlyingBalance()`, still
  * withdrawable, and offered again by the next hard work. Nothing is supplied while investing
  * is paused (see `emergencyExit`), from a hard work or from `withdrawToVault` alike.
  */
  function _supply(uint256 amount) internal {
    if (amount == 0 || pausedInvesting()) {
      return;
    }
    address _underlying = underlying();
    address _morphoVault = morphoVault();
    IERC20(_underlying).safeApprove(_morphoVault, 0);
    IERC20(_underlying).safeApprove(_morphoVault, amount);
    // No `maxDeposit` clamp here: Morpho Vault V2 hard-codes `maxDeposit` to 0 ("gross
    // underestimation because being revert-free cannot be guaranteed when calling the gate"),
    // so the quote carries no information. The deposit is simply allowed to fail - a gate that
    // refuses the strategy, an adapter or cap that rejects the allocation - and the underlying
    // then stays idle instead of taking `doHardWork()` down with it.
    try IMorphoVault(_morphoVault).deposit(amount, address(this)) {
    } catch {
      IERC20(_underlying).safeApprove(_morphoVault, 0);
      emit SupplyDeferred(amount);
    }
  }

  function _redeem(uint256 amountUnderlying) internal {
    if (amountUnderlying == 0){
      return;
    }
    IMorphoVault(morphoVault()).withdraw(amountUnderlying, address(this), address(this));
  }

  /**
  * Redeems every Morpho share the strategy holds. Redeeming by shares rather than withdrawing
  * by assets means nothing is left behind by share rounding: a `withdraw` of
  * `currentSupplied() - pendingFee()` burns shares rounded up and can leave the remainder worth
  * `pendingFee() - 1`, less than the fee it is supposed to back.
  */
  function _redeemAll() internal {
    address _morphoVault = morphoVault();
    uint256 shares = IMorphoVault(_morphoVault).balanceOf(address(this));
    if (shares > 0) {
      IMorphoVault(_morphoVault).redeem(shares, address(this), address(this));
    }
  }

  function _setMorphoVault (address _target) internal {
    setAddress(_MORPHO_VAULT_SLOT, _target);
  }

  function morphoVault() public view returns (address) {
    return getAddress(_MORPHO_VAULT_SLOT);
  }

  function finalizeUpgrade() external virtual onlyGovernance {
    _finalizeUpgrade();
  }

  function _setDistributionTime(address token, uint256 duration) internal {
    require(duration == 0 || duration > 10, "duration > 10 || 0");
    _stream[token].duration = duration;
  }

  function setDistributionTime(address token, uint256 duration) external onlyGovernance {
    _setDistributionTime(token, duration);
  }

  receive() external payable {}
}
