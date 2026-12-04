// Utilities
const Utils = require("../../utilities/Utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, strategyState, upgradeInPlace, decodeEvents, deployFreshStrategy,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

// Developed and tested at blockNumber 26553048

// `emergencyExit` pulls the whole position out of the Morpho vault and accrues the fee without
// paying it, so afterwards the pending fee is backed only by idle underlying and is normally
// above the floor. Everything that runs `_handleFee` next - a hard work, `withdrawAll`, a
// strategy migration - has to pay that fee out of the idle balance rather than ask an empty
// Morpho position for it. The exit also pauses investing, so the next keeper hard work does
// not put everything straight back into the vault that was just exited.
//
// One suite per base: Morpho Vault V2 (KPKY USDC), MetaMorpho through the V2 base (Gauntlet
// DAI Core) and MetaMorpho through the V1 base (the live morpho_GauntletDAI vault).
function emergencyExitSuite({ title, vaultAddress, StrategyArtifact, backlog, waitHours = 24 }) {
  describe(title, function() {
    let governance;
    let underlying, vault, controller, strategy;
    let exited;

    before(async function() {
      await forkAt(AUDIT_BLOCK);
      vault = await IVault.at(vaultAddress);
      controller = await IController.at(addresses.Controller);
      underlying = await IERC20.at(await vault.underlying());
    });

    after(restoreFork);

    it("Upgrades in place without moving the share price", async function() {
      const liveStrategy = await StrategyArtifact.at(await vault.strategy());
      const before = await strategyState(vault, liveStrategy);
      ({ strategy, governance } = await upgradeInPlace(vault, StrategyArtifact));
      assert.deepEqual(await strategyState(vault, strategy), before, "the upgrade changed the strategy's state");
      console.log("fee floor:", new BigNumber(await strategy.feeFloor()).toFixed(), "pending fee:", before.pendingFee);
    });

    if (backlog) {
      it("The first hard work pays the fee backlog the live floor never released", async function() {
        const pending = new BigNumber(await strategy.pendingFee());
        console.log("pending fee backlog before the first hard work:", pending.toFixed());
        Utils.assertBNGte(pending, backlog);
        const sharePrice = new BigNumber(await vault.getPricePerFullShare());
        const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
        console.log("first hard work gas used:", receipt.receipt.gasUsed);
        const after = new BigNumber(await strategy.pendingFee());
        console.log("pending fee after:", after.toFixed(), " share price:", sharePrice.toFixed(), "->",
          new BigNumber(await vault.getPricePerFullShare()).toFixed());
        Utils.assertBNEq(after, 0);
        Utils.assertBNGte(new BigNumber(await vault.getPricePerFullShare()), sharePrice);
      });
    }

    it("emergencyExit leaves a fee above the floor backed only by idle underlying, and pauses", async function() {
      await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      await Utils.waitHours(waitHours);
      await strategy.emergencyExit({ from: governance });

      const fee = new BigNumber(await strategy.pendingFee());
      const floor = new BigNumber(await strategy.feeFloor());
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      console.log("after emergencyExit: pendingFee", fee.toFixed(), "floor", floor.toFixed(), "idle", idle.toFixed());
      Utils.assertBNEq(await strategy.currentSupplied(), 0);
      Utils.assertBNGt(fee, floor);
      Utils.assertBNGte(idle, fee);
      assert.equal(await strategy.pausedInvesting(), true, "emergencyExit should pause investing");
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
      exited = await hre.network.provider.send("evm_snapshot", []);
    });

    it("A hard work after the exit pays the fee from idle and does not reinvest", async function() {
      const priceBefore = new BigNumber(await vault.getPricePerFullShare());
      const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      const deferred = decodeEvents(receipt, strategy.address, StrategyArtifact, "FeeRedeemDeferred");
      assert.equal(deferred.length, 0, "the fee should have been paid from idle, not deferred");
      Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), new BigNumber(await strategy.pendingFee()));
      Utils.assertBNEq(await strategy.currentSupplied(), 0);
      Utils.assertBNGte(new BigNumber(await vault.getPricePerFullShare()), priceBefore);
    });

    it("withdrawAll after the exit succeeds and keeps at most one fee", async function() {
      await vault.withdrawAll({ from: governance, gas: 15e6 });
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      const fee = new BigNumber(await strategy.pendingFee());
      console.log("after withdrawAll: idle", idle.toFixed(), "pendingFee", fee.toFixed());
      Utils.assertBNEq(idle, fee);
      Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
    });

    it("continueInvesting lets the next hard work supply again", async function() {
      await strategy.continueInvesting({ from: governance });
      assert.equal(await strategy.pausedInvesting(), false);
      await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      Utils.assertBNGt(new BigNumber(await strategy.currentSupplied()), 0);
    });

    it("The vault can migrate away from an exited strategy", async function() {
      await hre.network.provider.send("evm_revert", [exited]);
      const replacement = await deployFreshStrategy(StrategyArtifact, vault, governance);
      await vault.announceStrategyUpdate(replacement.address, { from: governance });
      await Utils.waitHours(13);
      const totalBefore = new BigNumber(await vault.underlyingBalanceWithInvestment());
      await vault.setStrategy(replacement.address, { from: governance, gas: 15e6 });
      assert.equal(await vault.strategy(), replacement.address);

      const left = new BigNumber(await underlying.balanceOf(strategy.address));
      const fee = new BigNumber(await strategy.pendingFee());
      console.log("retired strategy keeps", left.toFixed(), "pendingFee", fee.toFixed());
      // the exit left no shares, so the migration's withdrawAllToVault pays the above-floor fee
      // out of idle and hands over the rest: nothing at all stays behind
      Utils.assertBNEq(left, 0);
      Utils.assertBNEq(fee, 0);
      Utils.assertBNGte(new BigNumber(await vault.underlyingBalanceWithInvestment()), totalBefore);
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
    });
  });
}

emergencyExitSuite({
  title: "Mainnet Morpho KPKY USDC (Vault V2 base): emergency exit after an in-place upgrade",
  vaultAddress: "0x180f6E72A19dA2A791d40433c619C553FE268d94",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_KPKY_USDC_V2"),
  // about 9.9k units of fee a day on this small vault: wait long enough to clear the 1e4 floor
  waitHours: 72,
  backlog: 20e6, // about 20.57 USDC the live 1e13 floor never released
});

emergencyExitSuite({
  title: "Mainnet Morpho GC DAI (MetaMorpho V2 base): emergency exit after an in-place upgrade",
  vaultAddress: "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyV2Mainnet_GC_DAI"),
});

emergencyExitSuite({
  title: "Mainnet Morpho GauntletDAI (MetaMorpho V1 base): emergency exit after an in-place upgrade",
  vaultAddress: "0x2827DdabE84691def2cdA14FD8FF817009093212",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_GC_DAI"),
});
