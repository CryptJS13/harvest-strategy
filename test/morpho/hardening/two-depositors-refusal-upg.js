// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, fundEth, setTokenBalance, decodeEvents,
  drainWithdrawQueue, restoreSlots, setLiquidityAdapter, liquidityAdapterOf,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");
const IUpgradeableStrategy = artifacts.require("IUpgradeableStrategy");

// Developed and tested at blockNumber 26553048

// Two fresh depositors on a Morpho vault that refuses withdrawals. A refused hard work hands the
// invested deposits straight back to the Harvest vault, so they sit in its buffer exactly as
// they do on the live build after its hard work reverts, and every withdrawal is served from
// there. If they stayed idle in the strategy instead, the first withdrawal to reach the
// strategy would book the interest stuck in the Morpho vault, the share price would step up, and
// the second depositor's claim would outgrow what is liquid - their full exit would revert.
//
// For each vault, from the same moment, the live and the new build both run:
//   an old holder C deposits and a hard work runs (before the refusal);
//   the Morpho vault starts refusing; A and B deposit; a hard work; a day; another hard work
//   (the vault re-invests the buffer and, on the new build, gets it back again); then C takes 10%
//   of their shares, A exits (in one step, or in two) and B exits - with C either first or last.
// Every withdrawal that works live must work on the new build and pay at least as much. A must
// not get more than their shares were worth at the share price right after the last hard work:
// that price includes reward proceeds the refused hard work sold and handed back (live, whose
// hard work reverts, sells none), but none of the interest stuck in the Morpho vault - booking
// that on the way out is exactly what would short the next depositor. With C last, A and B must both get
// their deposits back in full. (With C first, on a vault that invests everything, C's slice
// comes out of the buffer that holds A's and B's cash, so B's full exit needs the illiquid Morpho
// vault on either build: that is pooling, not the strategy, and the rule above covers it.)
function twoDepositorSuite({ title, vaultAddress, StrategyArtifact, deposit, refuse }) {
  describe(title, function() {
    let A, B, C, governance;
    let underlying, vault, controller, strategy, upgradable, implementation;
    let ready;

    before(async function() {
      await forkAt(AUDIT_BLOCK);
      const accounts = await web3.eth.getAccounts();
      [A, B, C] = [accounts[4], accounts[5], accounts[6]];
      vault = await IVault.at(vaultAddress);
      controller = await IController.at(addresses.Controller);
      underlying = await IERC20.at(await vault.underlying());
      governance = await vault.governance();
      await impersonates([governance]);
      await fundEth(governance);
      strategy = await StrategyArtifact.at(await vault.strategy());

      // C is an existing holder from before the trouble
      await setTokenBalance(underlying, C, deposit);
      await depositVault(C, underlying, vault, deposit.toFixed());
      try {
        await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      } catch (e) {
        // HY_USDC already refuses on the live build; C then simply stays in the buffer
      }

      implementation = await StrategyArtifact.new();
      upgradable = await IUpgradeableStrategy.at(strategy.address);
      await upgradable.scheduleUpgrade(implementation.address, { from: governance });
      await Utils.waitTime(new BigNumber(await controller.nextImplementationDelay()).plus(1).toNumber());
      ready = await hre.network.provider.send("evm_snapshot", []);
    });

    after(restoreFork);

    // a withdrawal that may revert: { ok, got }
    async function withdrawShares(who, shares) {
      const before = new BigNumber(await underlying.balanceOf(who));
      try {
        await vault.withdraw(shares.toFixed(), { from: who, gas: 15e6 });
        return { ok: true, got: new BigNumber(await underlying.balanceOf(who)).minus(before) };
      } catch (e) {
        return { ok: false, got: new BigNumber(0), reason: e.message.split("\n")[0].slice(0, 90) };
      }
    }

    async function oldHolderTakesASlice(out) {
      out.c = await withdrawShares(C, new BigNumber(await vault.balanceOf(C)).div(10).integerValue(BigNumber.ROUND_DOWN));
    }

    async function scenario({ upgraded, aInTwoSteps, oldHolderFirst }) {
      await hre.network.provider.send("evm_revert", [ready]);
      ready = await hre.network.provider.send("evm_snapshot", []);
      if (upgraded) {
        await upgradable.upgrade({ from: governance });
      }
      const out = { hardWorks: [] };
      const restore = await refuse({ strategy, underlying });
      try {
        for (const who of [A, B]) {
          await setTokenBalance(underlying, who, deposit);
          await depositVault(who, underlying, vault, deposit.toFixed());
        }
        for (let round = 0; round < 2; round++) {
          const pendingBefore = new BigNumber(await strategy.pendingFee());
          const storedBefore = new BigNumber(await strategy.storedSupplied());
          let receipt = null;
          try {
            receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
          } catch (e) {
            out.hardWorks.push("reverts");
          }
          if (receipt) {
            out.hardWorks.push("ok");
            const feeDeferred = decodeEvents(receipt, strategy.address, StrategyArtifact, "FeeRedeemDeferred");
            const supplyDeferred = decodeEvents(receipt, strategy.address, StrategyArtifact, "SupplyDeferred");
            console.log(`    hard work ${round + 1}: FeeRedeemDeferred ${feeDeferred.map((e) => e.amount)}, handed back ${supplyDeferred.map((e) => e.amount)},`,
              `vault buffer ${new BigNumber(await vault.underlyingBalanceInVault()).toFixed()}`);
            assert.equal(feeDeferred.length, 1, "expected the fee redemption to be refused");
            assert.equal(supplyDeferred.length, 1, "expected the invested deposits to be handed back");
            // nothing stays in the strategy, the accounting does not move, and the position alone
            // still backs the pending fee
            Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
            Utils.assertBNEq(await strategy.pendingFee(), pendingBefore);
            Utils.assertBNEq(await strategy.storedSupplied(), storedBefore);
            Utils.assertBNGte(storedBefore, pendingBefore);
            Utils.assertBNGte(new BigNumber(await vault.underlyingBalanceInVault()), deposit.times(2));
          }
          if (round === 0) {
            await Utils.waitHours(24);
          }
        }

        out.priceAfterHardWorks = new BigNumber(await vault.getPricePerFullShare());
        if (oldHolderFirst) {
          await oldHolderTakesASlice(out);
        }
        const aShares = new BigNumber(await vault.balanceOf(A));
        out.aWorth = aShares.times(out.priceAfterHardWorks).div(new BigNumber(10).pow(await vault.decimals()));
        if (aInTwoSteps) {
          const first = aShares.div(10).integerValue(BigNumber.ROUND_DOWN);
          const one = await withdrawShares(A, first);
          const two = await withdrawShares(A, aShares.minus(first));
          out.a = { ok: one.ok && two.ok, got: one.got.plus(two.got) };
        } else {
          out.a = await withdrawShares(A, aShares);
        }
        out.b = await withdrawShares(B, new BigNumber(await vault.balanceOf(B)));
        if (!oldHolderFirst) {
          await oldHolderTakesASlice(out);
        }
      } finally {
        await restore();
      }
      return out;
    }

    for (const oldHolderFirst of [false, true]) {
      for (const aInTwoSteps of [false, true]) {
        const label = `old holder ${oldHolderFirst ? "first" : "last"}, A in ${aInTwoSteps ? "two steps" : "one step"}`;
        it(`${label}: every exit that works live works on the new build, for at least as much`, async function() {
          const live = await scenario({ upgraded: false, aInTwoSteps, oldHolderFirst });
          const upgraded = await scenario({ upgraded: true, aInTwoSteps, oldHolderFirst });
          const show = (x) => (x.ok ? x.got.toFixed() : "REVERTS");
          const fmt = (o) => `hard works ${o.hardWorks.join("/")}, C ${show(o.c)}, A ${show(o.a)}, B ${show(o.b)}`;
          console.log("    live:", fmt(live));
          console.log("    new: ", fmt(upgraded));
          assert.deepEqual(live.hardWorks, ["reverts", "reverts"], "the live hard work should revert on the refusal");
          assert.deepEqual(upgraded.hardWorks, ["ok", "ok"]);
          const tolerance = deposit.times(1e-6).plus(2);
          for (const who of ["c", "a", "b"]) {
            if (live[who].ok) {
              assert.isTrue(upgraded[who].ok, `${who.toUpperCase()}'s withdrawal works live but reverts on the new build`);
              Utils.assertBNGte(upgraded[who].got.plus(tolerance), live[who].got);
            }
          }
          // A does not walk off with more than their shares were worth right after the hard works,
          // however they split the exit - no stuck interest is booked on the way out
          console.log(`    new: A's shares were worth ${upgraded.aWorth.toFixed()} after the hard works`);
          Utils.assertBNGte(upgraded.aWorth.plus(tolerance), upgraded.a.got);
          if (!oldHolderFirst) {
            // nobody has dipped into the buffer first: both fresh depositors get out in full
            assert.isTrue(upgraded.a.ok && upgraded.b.ok);
            Utils.assertBNGte(upgraded.a.got, deposit.minus(2));
            Utils.assertBNGte(upgraded.b.got, deposit.minus(2));
          }
        });
      }
    }
  });
}

// HY_USDC as it is live: its Morpho Vault V2 has no liquidity adapter and refuses every withdrawal.
twoDepositorSuite({
  title: "Mainnet Morpho HY USDC (as live): two depositors after refused hard works",
  vaultAddress: "0xD02daFa6E9145ce1FAA786F80A50202E8a4255f8",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_HY_USDC_V2"),
  deposit: new BigNumber(1000e6),
  refuse: async () => async () => {},
});

// PE_USDC with its liquidity adapter removed through the allocator (no timelock).
twoDepositorSuite({
  title: "Mainnet Morpho PE USDC (liquidity adapter removed): two depositors after refused hard works",
  vaultAddress: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_PE_USDC_V2"),
  deposit: new BigNumber(10000e6),
  refuse: async ({ strategy, underlying }) => {
    const allocator = "0x73b40e49eb625e6b2ee8e41c8a5509f3e206a53b";
    await impersonates([allocator]);
    await fundEth(allocator);
    const morphoVault = await strategy.morphoVault();
    const original = await liquidityAdapterOf(morphoVault);
    await setLiquidityAdapter(morphoVault, allocator, "0x0000000000000000000000000000000000000000", "0x");
    Utils.assertBNEq(await underlying.balanceOf(morphoVault), 0);
    return async () => setLiquidityAdapter(morphoVault, allocator, original.adapter, original.data);
  },
});

// GC_DAI (MetaMorpho V2 base) with its withdraw-queue markets drained in Morpho Blue's storage.
twoDepositorSuite({
  title: "Mainnet Morpho GC DAI (withdraw queue drained): two depositors after refused hard works",
  vaultAddress: "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyV2Mainnet_GC_DAI"),
  // large enough that part of it is invested at all: the vault sits below its 3% buffer
  deposit: new BigNumber("20000000000000000000000"),
  refuse: async ({ strategy }) => {
    const saved = [];
    try {
      await drainWithdrawQueue(await strategy.morphoVault(), saved);
    } catch (e) {
      await restoreSlots(saved);
      throw e;
    }
    return async () => restoreSlots(saved);
  },
});
