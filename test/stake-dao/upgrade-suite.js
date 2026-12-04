// Shared body for the in-place upgrade tests of the live WETH-deposit StakeDAO strategies.
// Not a test file on its own: required by cvx-eth-upg.js and steth-ng-upg.js.
const BigNumber = require("bignumber.js");
const Utils = require("../utilities/Utils.js");
const { impersonates } = require("../utilities/hh-utils.js");
const {
  resetForkTo, restoreConfiguredFork, fund, loadLive, scheduleAndUpgrade, giveToken,
} = require("../utilities/upgrade-utils.js");

const CRV = "0xD533a949740bb3306d119CC777fa900bA034cd52";
const VECRV = "0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2"; // holds most locked CRV; used as a CRV source on the fork
const CRV_INJECTION = new BigNumber(50e18); // enough to clear the 1e13 WETH floor and reach depositCurve

// The two ETH add_liquidity forms the 2-token, non-meta branch can use.
const ADD_LIQ_2ARG = {
  name: "add_liquidity", type: "function",
  inputs: [{ type: "uint256[2]", name: "amounts" }, { type: "uint256", name: "min_mint_amount" }],
};
const ADD_LIQ_USE_ETH = {
  name: "add_liquidity", type: "function",
  inputs: [{ type: "uint256[2]", name: "amounts" }, { type: "uint256", name: "min_mint_amount" }, { type: "bool", name: "use_eth" }],
};
const PROBE_ETH = "1000000000000000000"; // 1 ETH
const NO_REASON_REVERT = /reverted without a reason string/;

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

// eth_call the pool directly from the strategy address with 1 ETH, the way depositCurve does.
async function probePool(from, pool, abi, amounts) {
  const args = abi.inputs.length === 3 ? [amounts, 1, true] : [amounts, 1];
  const data = web3.eth.abi.encodeFunctionCall(abi, args);
  return web3.eth.call({ from, to: pool, value: web3.utils.toHex(PROBE_ETH), data });
}

// poolNeedsUseEth: true when the pool only takes ETH through add_liquidity(uint256[2],uint256,bool).
// revertingStrategy: a build whose ETH hook uses the other form, which this pool must reject.
function stakeDaoUpgradeSuite({ name, block, vaultAddress, expectedStrategy, Strategy, poolNeedsUseEth, revertingStrategy, revertingLabel }) {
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

    after(async function () {
      await restoreConfiguredFork();
    });

    if (revertingStrategy) {
      it(`regression guard: ${revertingLabel} reverts on this pool, and only because of that call`, async function () {
        const snap = await evmSnapshot();
        try {
          const strategy = await Strategy.at(ctx.strategyAddress);
          const pool = await strategy.curveDeposit();
          const amounts = ["0", "0"];
          amounts[Number(await strategy.depositArrayPosition())] = PROBE_ETH;
          const rightAbi = poolNeedsUseEth ? ADD_LIQ_USE_ETH : ADD_LIQ_2ARG;
          const wrongAbi = poolNeedsUseEth ? ADD_LIQ_2ARG : ADD_LIQ_USE_ETH;

          // 1. The pool itself: from the strategy address, the other form reverts and this form mints LP.
          await impersonates([strategy.address]);
          await fund(strategy.address);
          let wrongError = null;
          try {
            await probePool(strategy.address, pool, wrongAbi, amounts);
          } catch (e) {
            wrongError = e;
          }
          assert.notEqual(wrongError, null, `pool accepted ${revertingLabel}`);
          console.log("  pool rejects the other form:", wrongError.message.split("\n")[0]);
          const minted = new BigNumber(web3.eth.abi.decodeParameter("uint256", await probePool(strategy.address, pool, rightAbi, amounts)));
          console.log("  pool accepts this leaf's form, LP minted for 1 ETH:", minted.toFixed());
          Utils.assertBNGt(minted, 0);

          // 2. End to end: with the other form compiled in, doHardWork fails with the pool's no-reason revert.
          const badImpl = await revertingStrategy.new();
          await scheduleAndUpgrade(ctx.strategyAddress, badImpl.address, ctx.controller, ctx.governance);
          await giveToken(CRV, VECRV, strategy.address, CRV_INJECTION.toFixed());
          let hardWorkError = null;
          try {
            await ctx.controller.doHardWork(ctx.vault.address, { from: ctx.governance });
          } catch (e) {
            hardWorkError = e;
          }
          assert.notEqual(hardWorkError, null, `doHardWork with ${revertingLabel} unexpectedly succeeded`);
          console.log("  doHardWork with the other form:", hardWorkError.message.split("\n")[0]);
          assert.match(hardWorkError.message, NO_REASON_REVERT, "doHardWork reverted for a different reason");

          // 3. Same state, same CRV, only the implementation swapped back: doHardWork succeeds.
          const goodImpl = await Strategy.new();
          await scheduleAndUpgrade(ctx.strategyAddress, goodImpl.address, ctx.controller, ctx.governance);
          console.log("  same state with this leaf's build:");
          await hardWorkAndCheck(ctx, strategy);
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
