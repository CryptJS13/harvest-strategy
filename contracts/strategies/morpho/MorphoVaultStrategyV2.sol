// SPDX-License-Identifier: Unlicense
pragma solidity 0.8.26;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/math/SafeMath.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "../../base/interface/IUniversalLiquidator.sol";
import "../../base/upgradability/BaseUpgradeableStrategy.sol";
import "../../base/interface/morpho/IMorphoVault.sol";
import "../../base/interface/IERC4626.sol";
import "../../base/interface/IRewardPrePay.sol";

contract MorphoVaultStrategyV2 is BaseUpgradeableStrategy {

  using SafeMath for uint256;
  using SafeERC20 for IERC20;

  /// @notice Emitted when the Morpho vault would not take a deposit and the underlying was left idle.
  event SupplyDeferred(uint256 amount);

  address public constant harvestMSIG = address(0xF49440C1F012d041802b25A73e5B0B9166a75c02);

  // additional storage slots (on top of BaseUpgradeableStrategy ones) are defined here
  bytes32 internal constant _MORPHO_VAULT_SLOT = 0xf5b51c17c9e35d4327e4aa5b82628726ecdd06e6cb73d4658ac1e871f3879ea3;
  bytes32 internal constant _STORED_SUPPLIED_SLOT = 0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2;
  bytes32 internal constant _PENDING_FEE_SLOT = 0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97;
  bytes32 internal constant _PRE_PAY_SLOT = 0xe180f2889f5981f1caaf808c7622138447eebb1465f259a8b806e6f390c14884;

    // this would be reset on each upgrade
  address[] public rewardTokens;

  mapping(address => uint256) public rewardBalanceLast;
  mapping(address => uint256) public lastRewardTime;
  mapping(address => uint256) public rewardPerSec;
  mapping(address => uint256) public distributionTime;

  modifier onlyRewardPrePayOrGovernance() {
    require(msg.sender == morphoPrePay() || (msg.sender == governance()),
      "only rewardPrePay can call this");
    _;
  }

  constructor() BaseUpgradeableStrategy() {
    assert(_MORPHO_VAULT_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.morphoVault")) - 1));
    assert(_STORED_SUPPLIED_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.storedSupplied")) - 1));
    assert(_PENDING_FEE_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.pendingFee")) - 1));
    assert(_PRE_PAY_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.prePay")) - 1));
  }

  function initializeBaseStrategy(
    address _storage,
    address _underlying,
    address _vault,
    address _morphoVault,
    address _rewardToken,
    address _morphoPrePay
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
    setAddress(_PRE_PAY_SLOT, _morphoPrePay);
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
    return strategistFeeNumerator().add(platformFeeNumerator()).add(profitSharingNumerator());
  }

  function pendingFee() public view returns (uint256) {
    return getUint256(_PENDING_FEE_SLOT);
  }

  function _accrueFee() internal {
    uint256 fee;
    if (currentSupplied() > storedSupplied()) {
      uint256 balanceIncrease = currentSupplied().sub(storedSupplied());
      fee = balanceIncrease.mul(totalFeeNumerator()).div(feeDenominator());
    }
    setUint256(_PENDING_FEE_SLOT, pendingFee().add(fee));
  }

  /**
  * A pending fee at or below this is left to accumulate instead of being redeemed and sent to
  * the reward forwarder: that path is a Morpho withdrawal plus a notify that swaps the fee,
  * over half a million gas on the mainnet WETH vault, which is not worth spending on a
  * wei-sized fee. A hundred-thousandth of one whole token (1e13 wei on an 18-decimal asset),
  * but never less than 1e3 base units, so 6- and 8-decimal assets get a floor of 1e3. Leaves
  * may override it.
  */
  function feeFloor() public view virtual returns (uint256) {
    uint256 decimals = IERC20Metadata(underlying()).decimals();
    return decimals > 8 ? 10 ** (decimals - 5) : 1e3;
  }

  function _handleFee() internal {
    _accrueFee();
    uint256 fee = pendingFee();
    if (fee > feeFloor()) {
      _redeem(fee);
      address _underlying = underlying();
      fee = Math.min(fee, IERC20(_underlying).balanceOf(address(this)));
      uint256 balanceIncrease = fee.mul(feeDenominator()).div(totalFeeNumerator());
      _notifyProfitInRewardToken(_underlying, balanceIncrease);
      setUint256(_PENDING_FEE_SLOT, pendingFee().sub(fee));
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
  * Exits Moonwell and transfers everything to the vault.
  */
  function withdrawAllToVault() public restricted {
    address _underlying = underlying();
    _handleFee();
    _liquidateRewards();
    _redeemAll();
    // Every Morpho share has been redeemed, so the idle balance is the whole position. The
    // only fee still pending is one `_handleFee` left alone because it was at or below
    // `feeFloor()` (a refused fee redemption reverts this whole call instead). It is kept back
    // here, idle, and nowhere else - nothing stays supplied - so the strategy is left holding
    // exactly that fee and `investedUnderlyingBalance()` reads zero. Handing it to the vault
    // as well would leave `pendingFee` with nothing behind it.
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    uint256 fee = pendingFee();
    if (balance > fee) {
      IERC20(_underlying).safeTransfer(vault(), balance.sub(fee));
    }
    _updateStoredSupplied();
  }

  function emergencyExit() external onlyGovernance {
    _accrueFee();
    _redeemAll();
    _updateStoredSupplied();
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
    uint256 toRedeem = amountUnderlying.sub(balance);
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
      uint256 balance = IERC20(token).balanceOf(address(this));
      if (balance > rewardBalanceLast[token] || rewardBalanceLast[token] == 0) {
        _updateDist(balance, token);
      }
      balance = _getAmt(token);
      if (balance > 0 && token != _rewardToken){
        IERC20(token).safeApprove(_universalLiquidator, 0);
        IERC20(token).safeApprove(_universalLiquidator, balance);
        IUniversalLiquidator(_universalLiquidator).swap(token, _rewardToken, balance, 1, address(this));
      }
    }
    uint256 rewardBalance = IERC20(_rewardToken).balanceOf(address(this));
    _notifyProfitInRewardToken(_rewardToken, rewardBalance);
    uint256 remainingRewardBalance = IERC20(_rewardToken).balanceOf(address(this));

    if (remainingRewardBalance <= 1e3) {
      return;
    }
  
    address _underlying = underlying();
    if (_underlying != _rewardToken) {
      IERC20(_rewardToken).safeApprove(_universalLiquidator, 0);
      IERC20(_rewardToken).safeApprove(_universalLiquidator, remainingRewardBalance);
      IUniversalLiquidator(_universalLiquidator).swap(_rewardToken, _underlying, remainingRewardBalance, 1, address(this));
    }
  }

  function _updateDist(uint256 balance, address token) internal {
    rewardBalanceLast[token] = balance;
    if (distributionTime[token] > 0) {
      lastRewardTime[token] = lastRewardTime[token] < block.timestamp.sub(distributionTime[token]) ? 
        block.timestamp.sub(distributionTime[token].div(20)) : lastRewardTime[token];
      rewardPerSec[token] = balance.div(distributionTime[token]);
    }
  }

  function _getAmt(address token) internal returns (uint256) {
    uint256 balance = IERC20(token).balanceOf(address(this));
    if (distributionTime[token] == 0) {
      return balance;
    }
    uint256 earned = Math.min(block.timestamp.sub(lastRewardTime[token]).mul(rewardPerSec[token]), balance);
    rewardBalanceLast[token] = balance.sub(earned);
    lastRewardTime[token] = block.timestamp;
    return earned;
  }

  function morphoClaim(
    address distr,
    bytes calldata txData
  ) external onlyRewardPrePayOrGovernance {
    address _morphoPrePay = morphoPrePay();
    address morpho = IRewardPrePay(_morphoPrePay).MORPHO();
    uint256 balanceBefore = IERC20(morpho).balanceOf(address(this));
    (bool success,) = distr.call(txData);
    require(success, "Claim failed");
    uint256 claimed = IERC20(morpho).balanceOf(address(this)).sub(balanceBefore);
    IERC20(morpho).safeTransfer(_morphoPrePay, claimed);
  }

  /**
  * Withdraws all assets, liquidates XVS, and invests again in the required ratio.
  */
  function doHardWork() public restricted {
    _handleFee();
    _claimGeneralIncentives();
    _liquidateRewards();
    _supply(IERC20(underlying()).balanceOf(address(this)));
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
    uint256 total = IERC20(underlying()).balanceOf(address(this)).add(storedSupplied());
    uint256 fee = pendingFee();
    // Clamped rather than subtracted outright: this is read by every vault entrypoint, so
    // an underflow here would take deposits, withdrawals and the share price down with it.
    return total > fee ? total.sub(fee) : 0;
  }

  /**
  * Supplies to the Morpho vault, as much of `amount` as it will take. Whatever it will not take
  * stays idle in the strategy - still counted by `investedUnderlyingBalance()`, still
  * withdrawable, and offered again by the next hard work.
  */
  function _supply(uint256 amount) internal {
    if (amount == 0){
      return;
    }
    address _underlying = underlying();
    address _morphoVault = morphoVault();
    // A MetaMorpho vault reverts a deposit outright once every market in its supply queue is
    // at its cap, or when the curator has emptied the queue, and that would take
    // `doHardWork()` down with it. `maxDeposit` is computed from the same post-accrual cap
    // headroom `deposit` checks, so offering no more than the quote is exact. A quote that
    // cannot be read is not trusted either way: the deposit below decides.
    uint256 toSupply = amount;
    try IERC4626(_morphoVault).maxDeposit(address(this)) returns (uint256 headroom) {
      toSupply = Math.min(amount, headroom);
    } catch {}
    uint256 deferred = amount.sub(toSupply);
    if (toSupply > 0) {
      IERC20(_underlying).safeApprove(_morphoVault, 0);
      IERC20(_underlying).safeApprove(_morphoVault, toSupply);
      // The deposit itself is also allowed to fail - a paused or otherwise restricted vault
      // refuses in ways no quote covers - and the underlying then simply stays idle.
      try IERC4626(_morphoVault).deposit(toSupply, address(this)) returns (uint256) {
      } catch {
        IERC20(_underlying).safeApprove(_morphoVault, 0);
        deferred = amount;
      }
    }
    if (deferred > 0) {
      emit SupplyDeferred(deferred);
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
      IERC4626(_morphoVault).redeem(shares, address(this), address(this));
    }
  }

  function _setMorphoVault (address _target) internal {
    setAddress(_MORPHO_VAULT_SLOT, _target);
  }

  function morphoVault() public view returns (address) {
    return getAddress(_MORPHO_VAULT_SLOT);
  }

  function setMorphoPrePay (address _target) public onlyGovernance {
    setAddress(_PRE_PAY_SLOT, _target);
  }

  function morphoPrePay() public view returns (address) {
    return getAddress(_PRE_PAY_SLOT);
  }

  function finalizeUpgrade() external virtual onlyGovernance {
    _finalizeUpgrade();
  }

  function setDistributionTime(address token, uint256 time) external onlyGovernance {
    require(time > 10, "Distribution time must be greater than 10");
    distributionTime[token] = time;
  }

  receive() external payable {}
}