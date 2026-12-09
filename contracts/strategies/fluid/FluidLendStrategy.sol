// SPDX-License-Identifier: Unlicense
pragma solidity 0.8.26;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/math/SafeMath.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "../../base/interface/IUniversalLiquidator.sol";
import "../../base/upgradability/BaseUpgradeableStrategy.sol";
import "../../base/interface/IERC4626.sol";
import "../../base/interface/fluid/IFluidMerkleDistributor.sol";

contract FluidLendStrategy is BaseUpgradeableStrategy {

  using SafeMath for uint256;
  using SafeERC20 for IERC20;

  address public constant weth = address(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
  address public constant harvestMSIG = address(0xF49440C1F012d041802b25A73e5B0B9166a75c02);

  // additional storage slots (on top of BaseUpgradeableStrategy ones) are defined here
  bytes32 internal constant _FTOKEN_SLOT = 0x462e4d44c9bae3e0ee3d71929710bef82ca7c929ce31980e75572ea415835b0e;
  bytes32 internal constant _STORED_SUPPLIED_SLOT = 0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2;
  bytes32 internal constant _PENDING_FEE_SLOT = 0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97;

  // kept across upgrades (proxy storage), see finalizeUpgrade
  address[] public rewardTokens;

  // The fee could not be taken out of Fluid, or Fluid refused the supply (see _handleFee and _supply):
  // nothing is lost, the amount is retried by a later hard work
  event FeeRedeemSkipped(uint256 fee);
  event SupplySkipped(uint256 amount);

  constructor() BaseUpgradeableStrategy() {
    assert(_FTOKEN_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.fToken")) - 1));
    assert(_STORED_SUPPLIED_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.storedSupplied")) - 1));
    assert(_PENDING_FEE_SLOT == bytes32(uint256(keccak256("eip1967.strategyStorage.pendingFee")) - 1));
  }

  function initializeBaseStrategy(
    address _storage,
    address _underlying,
    address _vault,
    address _fToken,
    address _rewardToken
  )
  public initializer {
    BaseUpgradeableStrategy.initialize(
      _storage,
      _underlying,
      _vault,
      _fToken,
      _rewardToken,
      harvestMSIG
    );

    require(IERC4626(_fToken).asset() == _underlying, "Underlying mismatch");
    _setFToken(_fToken);
  }

  function currentBalance() public view returns (uint256) {
    address _fToken = fToken();
    uint256 underlyingBalance = IERC4626(_fToken).previewRedeem(IERC20(_fToken).balanceOf(address(this)));
    return underlyingBalance;
  }

  function storedBalance() public view returns (uint256) {
    return getUint256(_STORED_SUPPLIED_SLOT);
  }

  function _updateStoredBalance() internal {
    uint256 balance = currentBalance();
    setUint256(_STORED_SUPPLIED_SLOT, balance);
  }

  function totalFeeNumerator() public view returns (uint256) {
    return strategistFeeNumerator().add(platformFeeNumerator()).add(profitSharingNumerator());
  }

  function pendingFee() public view returns (uint256) {
    return getUint256(_PENDING_FEE_SLOT);
  }

  function _accrueFee() internal {
    uint256 fee;
    if (currentBalance() > storedBalance()) {
      uint256 balanceIncrease = currentBalance().sub(storedBalance());
      fee = balanceIncrease.mul(totalFeeNumerator()).div(feeDenominator());
    }
    setUint256(_PENDING_FEE_SLOT, pendingFee().add(fee));
    _updateStoredBalance();
  }

  function feeFloor() public view virtual returns (uint256) {
    return 0;
  }

  /**
  * Fluid refuses any supply or withdrawal below a per-token minimum, so a position below it could not be
  * taken out anymore. The strategy does not supply when its Fluid position would stay below minPosition(),
  * and takes the whole position out rather than redeem part of it and leave less than minPosition() behind
  * (withdrawToVault, _handleFee). The wrappers set it with a margin above Fluid's minimum, for rounding.
  */
  function minPosition() public view virtual returns (uint256) {
    return 0;
  }

  function _handleFee() internal {
    _accrueFee();
    uint256 fee = pendingFee();
    if (fee > feeFloor()) {
      // Fluid rejects any supply or withdraw below a per-token minimum (FluidLiquidityError 11024,
      // OperateAmountTooSmall). A fee that cannot be redeemed yet stays pending and is collected later,
      // so collecting it never makes its caller revert (the hard work, the full exit). When redeeming
      // only the fee would leave less than minPosition() in Fluid, the whole position is taken out
      // instead. What is left after the fee is still counted: a hard work supplies it again through
      // _investAllUnderlying when it is enough, and a full exit (withdrawAllToVault) hands it to the vault.
      bool redeemed = fee.add(minPosition()) > currentBalance() ? _tryRedeemAll() : _tryRedeem(fee);
      if (!redeemed) {
        emit FeeRedeemSkipped(fee);
        return;
      }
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
    return (token == rewardToken() || token == underlying());
  }

  /**
  * The strategy invests by supplying the underlying as a collateral.
  */
  function _investAllUnderlying() internal onlyNotPausedInvesting {
    address _underlying = underlying();
    uint256 underlyingBalance = IERC20(_underlying).balanceOf(address(this));
    // Fluid rounds the new position down: a supply that would leave the position below minPosition()
    // waits in the strategy, still counted, until it can be supplied together with later funds
    if (underlyingBalance > 1e2 && underlyingBalance.add(currentBalance()) >= minPosition()) {
      _supply(underlyingBalance);
    }
  }

  /**
  * Exits Moonwell and transfers everything to the vault.
  */
  function withdrawAllToVault() public restricted {
    _liquidateRewards();
    address _underlying = underlying();
    _redeemAll();
    // Keep back whatever fee `_handleFee` could not pay out - it is below the dust floor,
    // or the yield source refused the redemption. Handing it to the vault along with
    // everything else would leave `pendingFee` with nothing behind it, and
    // `investedUnderlyingBalance()` would then report less than zero.
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    uint256 fee = pendingFee();
    if (balance > fee) {
      IERC20(_underlying).safeTransfer(vault(), balance.sub(fee));
    }
    _updateStoredBalance();
  }

  function emergencyExit() external onlyGovernance {
    _accrueFee();
    _redeemAll();
    _setPausedInvesting(true);
    _updateStoredBalance();
  }

  function continueInvesting() public onlyGovernance {
    _setPausedInvesting(false);
  }

  function withdrawToVault(uint256 amountUnderlying) public restricted {
    _accrueFee();
    // What backs the pending fee is not the vault's to take, whichever way the funds are freed below.
    // The vault never asks for more than investedUnderlyingBalance(), so this only limits a direct call.
    amountUnderlying = Math.min(amountUnderlying, investedUnderlyingBalance());
    address _underlying = underlying();
    uint256 balance = IERC20(_underlying).balanceOf(address(this));
    if (amountUnderlying <= balance) {
      IERC20(_underlying).safeTransfer(vault(), amountUnderlying);
      return;
    }
    uint256 toRedeem = amountUnderlying.sub(balance);
    // get some of the underlying
    if (toRedeem.add(minPosition()) > currentBalance() || !_tryRedeem(toRedeem)) {
      // Fluid refuses a withdrawal below its minimum, and a position left below it could not be taken
      // out later (the last holder's exit, withdrawAll, emergencyExit): in both cases take everything
      // out instead. What the vault did not ask for is supplied again below when it is enough for
      // _investAllUnderlying; otherwise, and while investing is paused, it stays here, still counted
      _redeemAll();
    }
    balance = IERC20(_underlying).balanceOf(address(this));
    // transfer the amount requested (or the amount we have) back to vault()
    IERC20(_underlying).safeTransfer(vault(), Math.min(amountUnderlying, balance));
    balance = IERC20(_underlying).balanceOf(address(this));
    if (balance > 1e1 && !pausedInvesting()) {
      _investAllUnderlying();
    }
    _updateStoredBalance();
  }

  /**
  * Withdraws all assets, liquidates XVS, and invests again in the required ratio.
  */
  function doHardWork() public restricted {
    _liquidateRewards();
    _investAllUnderlying();
    _updateStoredBalance();
  }

  /**
  * Salvages a token.
  */
  function salvage(address recipient, address token, uint256 amount) public onlyGovernance {
    // To make sure that governance cannot come in and take away the coins
    require(!unsalvagableTokens(token), "token is defined as not salvagable");
    IERC20(token).safeTransfer(recipient, amount);
  }

  function addRewardToken(address _token) public onlyGovernance {
    rewardTokens.push(_token);
  }

  function claimReward(
    uint256 _amount,
    uint8 _positoinType,
    bytes32 _positionId,
    uint256 _cycle,
    bytes32[] calldata _merkleProof,
    bytes memory _metadata
  ) external {
    IFluidMerkleDistributor(rewardPool()).claim(
      address(this),
      _amount,
      _positoinType,
      _positionId,
      _cycle,
      _merkleProof,
      _metadata
    );
  }

  function _liquidateRewards() internal {
    if (!sell()) {
      // Profits can be disabled for possible simplified and rapid exit
      emit ProfitsNotCollected(sell(), false);
      return;
    }
    _handleFee();

    address _rewardToken = rewardToken();
    address _universalLiquidator = universalLiquidator();
    for (uint256 i; i < rewardTokens.length; i++) {
      address token = rewardTokens[i];
      uint256 balance = IERC20(token).balanceOf(address(this));
      if (balance > 0 && token != _rewardToken){
        IERC20(token).safeApprove(_universalLiquidator, 0);
        IERC20(token).safeApprove(_universalLiquidator, balance);
        IUniversalLiquidator(_universalLiquidator).swap(token, _rewardToken, balance, 1, address(this));
      }
    }
    uint256 rewardBalance = IERC20(_rewardToken).balanceOf(address(this));
    _notifyProfitInRewardToken(_rewardToken, rewardBalance);
    uint256 remainingRewardBalance = IERC20(_rewardToken).balanceOf(address(this));

    if (remainingRewardBalance == 0) {
      return;
    }
  
    address _underlying = underlying();
    if (_underlying != _rewardToken) {
      IERC20(_rewardToken).safeApprove(_universalLiquidator, 0);
      IERC20(_rewardToken).safeApprove(_universalLiquidator, remainingRewardBalance);
      IUniversalLiquidator(_universalLiquidator).swap(_rewardToken, _underlying, remainingRewardBalance, 1, address(this));
    }
  }

  /**
  * Returns the current balance.
  */
  function investedUnderlyingBalance() public view returns (uint256) {
    uint256 total = IERC20(underlying()).balanceOf(address(this)).add(storedBalance());
    uint256 fee = pendingFee();
    // Clamped rather than subtracted outright: this is read by every vault entrypoint, so
    // an underflow here would take deposits, withdrawals and the share price down with it.
    return total > fee ? total.sub(fee) : 0;
  }

  function _supply(uint256 amount) internal {
    address _underlying = underlying();
    address _fToken = fToken();
    IERC20(_underlying).safeApprove(_fToken, 0);
    IERC20(_underlying).safeApprove(_fToken, amount);
    // Fluid rejects a supply below its per-token minimum. An amount that cannot be supplied yet stays in the
    // strategy, where investedUnderlyingBalance() still counts it, and is supplied together with later funds.
    try IERC4626(_fToken).deposit(amount, address(this)) {} catch {
      IERC20(_underlying).safeApprove(_fToken, 0);
      emit SupplySkipped(amount);
    }
  }

  function _redeem(uint256 amountUnderlying) internal {
    address _fToken = fToken();
    IERC4626(_fToken).withdraw(amountUnderlying, address(this), address(this));
  }

  /**
  * Same as _redeem, but reports a failed withdrawal instead of reverting.
  */
  function _tryRedeem(uint256 amountUnderlying) internal returns (bool) {
    try IERC4626(fToken()).withdraw(amountUnderlying, address(this), address(this)) {
      return true;
    } catch {
      return false;
    }
  }

  /**
  * Same as _redeemAll, but reports a failed redemption instead of reverting. Nothing to redeem counts as failed.
  */
  function _tryRedeemAll() internal returns (bool) {
    address _fToken = fToken();
    uint256 shares = IERC20(_fToken).balanceOf(address(this));
    if (shares == 0) {
      return false;
    }
    try IERC4626(_fToken).redeem(shares, address(this), address(this)) {
      return true;
    } catch {
      return false;
    }
  }

  function _redeemAll() internal {
    address _fToken = fToken();
    if (IERC20(_fToken).balanceOf(address(this)) > 0) {
      IERC4626(_fToken).redeem(
        IERC20(_fToken).balanceOf(address(this)),
        address(this),
        address(this)
      );
    }
  }

  function _setFToken (address _target) internal {
    setAddress(_FTOKEN_SLOT, _target);
  }

  function fToken() public view returns (address) {
    return getAddress(_FTOKEN_SLOT);
  }

  function finalizeUpgrade() external onlyGovernance {
    address fluid = address(0x6f40d4A6237C257fff2dB00FA0510DeEECd303eb);
    address fluidMerkle = address(0x7060FE0Dd3E31be01EFAc6B28C8D38018fD163B0);
    // Safe to run again on a later upgrade: FLUID is listed only once
    bool listed;
    for (uint256 i; i < rewardTokens.length; i++) {
      if (rewardTokens[i] == fluid) {
        listed = true;
      }
    }
    if (!listed) {
      rewardTokens.push(fluid);
    }
    _setRewardToken(fluid);
    _setRewardPool(fluidMerkle);
    _finalizeUpgrade();
  }

  receive() external payable {}
}