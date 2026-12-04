// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, setTokenBalance, strategyState, upgradeInPlace, decodeEvents,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

const Strategy = artifacts.require("MorphoVaultStrategyV2Mainnet_GC_WBTC");

// Developed and tested at blockNumber 26553048

// Gauntlet WBTC Core (0x443df5eE…) is a MetaMorpho v1.0 vault whose curator has emptied the
// supply queue, so `maxDeposit` is 0 and every `deposit` reverts with `AllCapsReached`. The
// live strategy deposited unconditionally, so the first hard work after any new deposit into
// the Harvest WBTC vault reverted. This upgrades the live proxy in place and checks that the
// hard work now leaves the new WBTC idle instead, and that depositors can still get out.
describe("Mainnet Morpho GC WBTC: deposit refusal after an in-place upgrade", function() {
  const vaultAddress = "0x5d9d25c7C457dD82fc8668FFC6B9746b674d4EcB";
  const wbtc = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
  const depositAmount = new BigNumber(0.1e8); // 0.1 WBTC

  let accounts, farmer, governance;
  let underlying, vault, controller, strategy;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    accounts = await web3.eth.getAccounts();
    farmer = accounts[1];
    underlying = await IERC20.at(wbtc);
    vault = await IVault.at(vaultAddress);
    controller = await IController.at(addresses.Controller);
    governance = await vault.governance();
    await impersonates([governance]);
    await web3.eth.sendTransaction({ from: accounts[9], to: governance, value: 10e18 });
    await setTokenBalance(underlying, farmer, depositAmount.times(2));
  });

  after(restoreFork);

  it("The live implementation cannot complete a hard work after a deposit", async function() {
    const snapshot = await hre.network.provider.send("evm_snapshot", []);
    try {
      await depositVault(farmer, underlying, vault, depositAmount.toFixed());
      let error = null;
      try {
        await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      } catch (e) {
        error = e;
        console.log("live hard work reverted:", e.message.split("\n")[0]);
      }
      assert.notEqual(error, null, "expected the live implementation to revert");
      // MetaMorpho's AllCapsReached() custom error
      assert.include(error.message, "0xded0652d", "expected the revert to be AllCapsReached");
    } finally {
      await hre.network.provider.send("evm_revert", [snapshot]);
    }
  });

  it("Upgrades in place without moving the share price", async function() {
    const liveStrategy = await Strategy.at(await vault.strategy());
    const before = await strategyState(vault, liveStrategy);
    console.log("before upgrade:", before);

    ({ strategy } = await upgradeInPlace(vault, Strategy));

    const after = await strategyState(vault, strategy);
    console.log("after upgrade: ", after);
    assert.deepEqual(after, before, "the upgrade changed the strategy's state");
    console.log("fee floor:", new BigNumber(await strategy.feeFloor()).toFixed());
    Utils.assertBNEq(await strategy.feeFloor(), 1e3);
  });

  it("Hard work leaves the refused deposit idle and emits SupplyDeferred", async function() {
    const sharePriceBefore = new BigNumber(await vault.getPricePerFullShare());
    await depositVault(farmer, underlying, vault, depositAmount.toFixed());

    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    console.log("hard work gas used:", receipt.receipt.gasUsed);
    const deferred = decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred");
    assert.equal(deferred.length, 1, "expected one SupplyDeferred event");
    const idle = new BigNumber(await underlying.balanceOf(strategy.address));
    console.log("SupplyDeferred amount:", deferred[0].amount, " idle WBTC in strategy:", idle.toFixed());
    Utils.assertBNEq(deferred[0].amount, idle);
    // the vault invests everything it is allowed to, and all of it stayed idle
    Utils.assertBNGte(idle, depositAmount.times(0.9));

    const sharePriceAfter = new BigNumber(await vault.getPricePerFullShare());
    console.log("share price before/after:", sharePriceBefore.toFixed(), sharePriceAfter.toFixed());
    Utils.assertBNGte(sharePriceAfter, sharePriceBefore);

    // a second hard work defers again rather than reverting
    await Utils.waitHours(12);
    await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
  });

  it("The depositor withdraws their WBTC", async function() {
    const before = new BigNumber(await underlying.balanceOf(farmer));
    await vault.withdraw(new BigNumber(await vault.balanceOf(farmer)).toFixed(), { from: farmer });
    const withdrawn = new BigNumber(await underlying.balanceOf(farmer)).minus(before);
    console.log("farmer deposited", depositAmount.toFixed(), "withdrew", withdrawn.toFixed());
    // share rounding may cost the depositor a satoshi, nothing more
    Utils.assertBNGte(withdrawn, depositAmount.minus(2));
    Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
  });

  it("withdrawAllToVault keeps back one fee and nothing else", async function() {
    await vault.withdrawAll({ from: governance, gas: 15e6 });
    const idle = new BigNumber(await underlying.balanceOf(strategy.address));
    const supplied = new BigNumber(await strategy.currentSupplied());
    const fee = new BigNumber(await strategy.pendingFee());
    console.log("after withdrawAll: idle", idle.toFixed(), "supplied", supplied.toFixed(), "pendingFee", fee.toFixed());
    Utils.assertBNEq(supplied, 0);
    Utils.assertBNEq(idle, fee);
    Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
    Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
  });
});
