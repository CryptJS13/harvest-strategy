// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, fundEth, setTokenBalance, upgradeInPlace, decodeEvents,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

const Strategy = artifacts.require("MorphoVaultStrategyMainnet_HY_USDC_V2");

// Developed and tested at blockNumber 26553048

// morpho_HY_USDC as it is live: its Morpho Vault V2 (0x093272C0) has no liquidity adapter and
// no idle USDC, so it refuses every withdrawal but still takes deposits. A keeper hard work
// right after a fresh deposit must neither pay the fee out of that deposit nor supply it into
// a vault it could not come back out of. The live build gets there by accident - its fee
// redemption reverts the whole hard work - and the depositor can exit; the new build must
// leave the depositor at least as well off.
describe("Mainnet Morpho HY USDC: a Morpho vault that refuses withdrawals, after an in-place upgrade", function() {
  const vaultAddress = "0xD02daFa6E9145ce1FAA786F80A50202E8a4255f8";
  const deposit = new BigNumber(1000e6);

  let farmer, governance;
  let underlying, vault, controller, strategy;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    const accounts = await web3.eth.getAccounts();
    farmer = accounts[1];
    vault = await IVault.at(vaultAddress);
    controller = await IController.at(addresses.Controller);
    underlying = await IERC20.at(await vault.underlying());
    governance = await vault.governance();
    await impersonates([governance]);
    await fundEth(governance);
  });

  after(restoreFork);

  async function farmerExitsInFull() {
    const before = new BigNumber(await underlying.balanceOf(farmer));
    await vault.withdraw(new BigNumber(await vault.balanceOf(farmer)).toFixed(), { from: farmer, gas: 15e6 });
    const withdrawn = new BigNumber(await underlying.balanceOf(farmer)).minus(before);
    console.log("farmer deposited", deposit.toFixed(), "withdrew", withdrawn.toFixed());
    Utils.assertBNGte(withdrawn, deposit.minus(2));
  }

  it("Live: the hard work reverts and the depositor exits in full", async function() {
    const snapshot = await hre.network.provider.send("evm_snapshot", []);
    try {
      await setTokenBalance(underlying, farmer, deposit);
      await depositVault(farmer, underlying, vault, deposit.toFixed());
      let reverted = false;
      try {
        await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      } catch (e) {
        reverted = true;
        console.log("live hard work reverted:", e.message.split("\n")[0]);
      }
      assert.isTrue(reverted, "expected the live hard work to revert on the refused fee redemption");
      await farmerExitsInFull();
    } finally {
      await hre.network.provider.send("evm_revert", [snapshot]);
    }
  });

  it("emergencyExit cannot run here, but pauseInvesting can", async function() {
    ({ strategy } = await upgradeInPlace(vault, Strategy));
    const snapshot = await hre.network.provider.send("evm_snapshot", []);
    try {
      let error = null;
      try {
        await strategy.emergencyExit({ from: governance, gas: 15e6 });
      } catch (e) {
        error = e;
      }
      assert.notEqual(error, null, "emergencyExit should revert on a vault that refuses withdrawals");
      // the revert starts in the Morpho vault (0x093272c0), not in the strategy
      const frame = (error.stack || "").split("\n").find((line) => line.trim().startsWith("at ")) || "";
      console.log("emergencyExit reverts at:", frame.trim());
      assert.include(frame.toLowerCase(), "0x093272c07700d3ca5301c3bf9b3a392624179e2f");
      assert.equal(await strategy.pausedInvesting(), false);

      const morphoShares = await IERC20.at(await strategy.morphoVault());
      const shares = new BigNumber(await morphoShares.balanceOf(strategy.address));
      await strategy.pauseInvesting({ from: governance });
      assert.equal(await strategy.pausedInvesting(), true);
      Utils.assertBNEq(await morphoShares.balanceOf(strategy.address), shares);
    } finally {
      await hre.network.provider.send("evm_revert", [snapshot]);
    }
  });

  it("New: the hard work succeeds, keeps the fee pending, supplies nothing, and the depositor exits in full", async function() {
    await setTokenBalance(underlying, farmer, deposit);
    await depositVault(farmer, underlying, vault, deposit.toFixed());
    const morphoShares = await IERC20.at(await strategy.morphoVault());
    const sharesBefore = new BigNumber(await morphoShares.balanceOf(strategy.address));
    const morphoBalanceBefore = new BigNumber(await underlying.balanceOf(await strategy.morphoVault()));
    const pendingBefore = new BigNumber(await strategy.pendingFee());
    const storedBefore = new BigNumber(await strategy.storedSupplied());
    const sharePriceBefore = new BigNumber(await vault.getPricePerFullShare());
    const bufferBefore = new BigNumber(await vault.underlyingBalanceInVault());

    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    const feeDeferred = decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred");
    const supplyDeferred = decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred");
    const fee = new BigNumber(await strategy.pendingFee());
    const idle = new BigNumber(await underlying.balanceOf(strategy.address));
    console.log("FeeRedeemDeferred:", feeDeferred.map((e) => e.amount), " SupplyDeferred:", supplyDeferred.map((e) => e.amount),
      " pendingFee:", fee.toFixed(), " idle:", idle.toFixed());
    assert.equal(feeDeferred.length, 1, "expected the fee redemption to be refused");
    Utils.assertBNGt(new BigNumber(feeDeferred[0].amount), new BigNumber(await strategy.feeFloor()));
    // nothing is recognised: no fee accrued, storedSupplied and the share price unchanged
    Utils.assertBNEq(fee, pendingBefore);
    Utils.assertBNEq(await strategy.storedSupplied(), storedBefore);
    Utils.assertBNEq(await vault.getPricePerFullShare(), sharePriceBefore);
    assert.equal(supplyDeferred.length, 1);
    // what the vault invested came straight back to its buffer
    Utils.assertBNEq(idle, 0);
    Utils.assertBNGt(new BigNumber(supplyDeferred[0].amount), 0);
    Utils.assertBNGte(new BigNumber(await vault.underlyingBalanceInVault()), bufferBefore);
    Utils.assertBNGte(new BigNumber(await strategy.storedSupplied()), fee);
    // nothing went into the Morpho vault: no new shares, and the vault holds no new USDC
    Utils.assertBNEq(await morphoShares.balanceOf(strategy.address), sharesBefore);
    Utils.assertBNEq(await underlying.balanceOf(await strategy.morphoVault()), morphoBalanceBefore);

    await farmerExitsInFull();
  });
});
