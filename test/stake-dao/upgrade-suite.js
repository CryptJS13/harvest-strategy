// Shared body for the in-place upgrade tests of the live WETH-deposit StakeDAO strategies.
// Not a test file on its own: required by cvx-eth-upg.js and steth-ng-upg.js.
const BigNumber = require("bignumber.js");
const Utils = require("../utilities/Utils.js");
const { resetForkTo, loadLive, scheduleAndUpgrade, giveToken } = require("../utilities/upgrade-utils.js");

const CRV = "0xD533a949740bb3306d119CC777fa900bA034cd52";
const VECRV = "0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2"; // holds most locked CRV; used as a CRV source on the fork
const CRV_INJECTION = new BigNumber(50e18); // enough to clear the 1e13 WETH floor and reach depositCurve

const CONFIG_GETTERS = [
  "underlying", "vault", "rewardPool", "rewardToken", "depositToken",
  "depositArrayPosition", "curveDeposit", "nTokens", "metaPool", "sell",
];

async function snapshotConfig(strategy) {
  const out = {};
  for (const g of CONFIG_GETTERS) {
    out[g] = (await strategy[g]()).toString();
  }
  out["rewardTokens(0)"] = (await strategy.rewardTokens(0)).toString();
  return out;
}

async function evmSnapshot() {
  return hre.network.provider.send("evm_snapshot", []);
}

async function evmRevert(id) {
  await hre.network.provider.send("evm_revert", [id]);
}

// Claims (whatever accrued), injects CRV, runs doHardWork through the controller
// and checks that ETH was added to Curve and re-staked without the share price falling.
async function hardWorkAndCheck(ctx, strategy) {
  const { vault, controller, governance } = ctx;
  await giveToken(CRV, VECRV, strategy.address, CRV_INJECTION.toFixed());
  const ppfsBefore = new BigNumber(await vault.getPricePerFullShare());
  const investedBefore = new BigNumber(await strategy.investedUnderlyingBalance());
  await controller.doHardWork(vault.address, { from: governance });
  const ppfsAfter = new BigNumber(await vault.getPricePerFullShare());
  const investedAfter = new BigNumber(await strategy.investedUnderlyingBalance());
  console.log("  ppfs     ", ppfsBefore.toFixed(), "->", ppfsAfter.toFixed());
  console.log("  invested ", investedBefore.toFixed(), "->", investedAfter.toFixed());
  Utils.assertBNGte(ppfsAfter, ppfsBefore);
  // Strictly more LP staked proves the WETH -> ETH -> add_liquidity branch actually ran.
  Utils.assertBNGt(investedAfter, investedBefore);
}

function stakeDaoUpgradeSuite({ name, block, vaultAddress, expectedStrategy, Strategy, revertingStrategy, revertingLabel }) {
  describe(name, function () {
    let ctx;

    before(async function () {
      await resetForkTo(block);
      ctx = await loadLive(vaultAddress);
      if (expectedStrategy) {
        assert.equal(ctx.strategyAddress.toLowerCase(), expectedStrategy.toLowerCase(), "vault strategy changed");
      }
      console.log("Fork block", block, "vault", vaultAddress, "strategy", ctx.strategyAddress, "governance", ctx.governance);
    });

    if (revertingStrategy) {
      it(`regression guard: ${revertingLabel} reverts on this pool`, async function () {
        const snap = await evmSnapshot();
        try {
          const impl = await revertingStrategy.new();
          await scheduleAndUpgrade(ctx.strategyAddress, impl.address, ctx.controller, ctx.governance);
          const strategy = await Strategy.at(ctx.strategyAddress);
          await giveToken(CRV, VECRV, strategy.address, CRV_INJECTION.toFixed());
          let reverted = false;
          try {
            await ctx.controller.doHardWork(ctx.vault.address, { from: ctx.governance });
          } catch (e) {
            reverted = true;
            console.log("  doHardWork reverted as expected:", e.message.split("\n")[0]);
          }
          assert.equal(reverted, true, `${revertingLabel} unexpectedly succeeded on this pool`);
        } finally {
          await evmRevert(snap);
        }
      });
    }

    it("upgrades in place, keeps share price and config, and doHardWork works", async function () {
      const strategy = await Strategy.at(ctx.strategyAddress);
      const configBefore = await snapshotConfig(strategy);
      const ppfsBefore = new BigNumber(await ctx.vault.getPricePerFullShare());
      const investedBefore = new BigNumber(await strategy.investedUnderlyingBalance());
      const tvlBefore = new BigNumber(await ctx.vault.underlyingBalanceWithInvestment());

      const impl = await Strategy.new();
      await scheduleAndUpgrade(ctx.strategyAddress, impl.address, ctx.controller, ctx.governance);
      console.log("Upgraded to", impl.address);

      const ppfsAfter = new BigNumber(await ctx.vault.getPricePerFullShare());
      console.log("  ppfs across upgrade", ppfsBefore.toFixed(), "->", ppfsAfter.toFixed());
      Utils.assertBNEq(ppfsAfter, ppfsBefore);
      Utils.assertBNEq(await strategy.investedUnderlyingBalance(), investedBefore);
      Utils.assertBNEq(await ctx.vault.underlyingBalanceWithInvestment(), tvlBefore);
      assert.deepEqual(await snapshotConfig(strategy), configBefore, "strategy storage read differently after upgrade");

      for (let i = 0; i < 3; i++) {
        await Utils.waitHours(12); // let StakeDAO / gauge rewards accrue
        console.log("hardwork", i);
        await hardWorkAndCheck(ctx, strategy);
      }

      // exit path still works after the upgrade
      const ppfsPreExit = new BigNumber(await ctx.vault.getPricePerFullShare());
      await strategy.withdrawAllToVault({ from: ctx.governance });
      Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      Utils.assertBNGte(await ctx.vault.getPricePerFullShare(), ppfsPreExit);
    });
  });
}

module.exports = { stakeDaoUpgradeSuite };
