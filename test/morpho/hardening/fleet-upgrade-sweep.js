// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, fundEth, setTokenBalance, strategyState,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");
const IUpgradeableStrategy = artifacts.require("IUpgradeableStrategy");
const StrategyProxy = artifacts.require("StrategyProxy");

// Developed and tested at blockNumber 26553048

// Rehearsal of the rollout. For each live proxy the upgrade is scheduled and its delay waited
// out; from that same moment the same sequence runs twice - once on the live implementation,
// once after `upgrade()` - with an explicit, generous gas limit (estimates have come in short on
// these paths):
//   a depositor deposits, a keeper hard work runs, the depositor withdraws everything, then
//   governance runs withdrawAll.
// The new build must change nothing at upgrade time and must never be worse than the live one:
// - whatever succeeds live succeeds on the new build, the depositor's exit included - a hard
//   work that only succeeds on the new build is not counted as better unless the depositor can
//   still get out afterwards;
// - the depositor gets at least what they get live, and on the new build never less than their
//   shares are worth at the share price right after the hard work. Where the vault re-prices on
//   its first hard work (`reprices`: RL_USDC), the price must really drop, and only the second
//   rule applies;
// - when both exits succeed, the vault plus the depositor end up with at least as much as live,
//   once the fee the new build deliberately keeps idle is added back. The depositor's proceeds
//   are part of the total because a hard work that completes on the new build (and reverts
//   live) recognises the strategy's earnings before the depositor leaves, so the depositor takes
//   a slice of them that live would have left in the vault;
// - when both exits revert, the revert starts on the Morpho side, not inside the strategy.
const fleet = [
  { name: "USDC (PE_USDC, Vault V2)", vault: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE", artifact: "MorphoVaultStrategyMainnet_PE_USDC_V2", deposit: "1000000000" },
  { name: "USDT (SHP_USDT, Vault V2)", vault: "0x053c80eA73Dc6941F518a68E2FC52Ac45BDE7c9C", artifact: "MorphoVaultStrategyMainnet_SHP_USDT_V2", deposit: "1000000000" },
  { name: "WETH (KPKY_ETH, Vault V2)", vault: "0xFE09e53A81Fe2808bc493ea64319109B5bAa573e", artifact: "MorphoVaultStrategyMainnet_KPKY_ETH_V2", deposit: "1000000000000000000" },
  { name: "KPKY_USDC (Vault V2)", vault: "0x180f6E72A19dA2A791d40433c619C553FE268d94", artifact: "MorphoVaultStrategyMainnet_KPKY_USDC_V2", deposit: "1000000000" },
  { name: "KPKP_USDC (Vault V2)", vault: "0x4292059EA6de854733C38f65259b9e8516FEB214", artifact: "MorphoVaultStrategyMainnet_KPKP_USDC_V2", deposit: "1000000000" },
  { name: "CR_USDC (Vault V2)", vault: "0x99671dbf3D87C0b8f23E7Ea5B20CFAA6175578ca", artifact: "MorphoVaultStrategyMainnet_CR_USDC_V2", deposit: "1000000000" },
  { name: "BW_AUSD (Vault V2)", vault: "0xCaBc1b2A7d623459Dfa029c25a38847F0B13d049", artifact: "MorphoVaultStrategyMainnet_BW_AUSD_V2", deposit: "1000000000",
    whale: "0x080f646713bce0da8c08770d407818de47639cf5" },
  // Morpho vaults that refuse withdrawals at this block
  { name: "HY_USDC (Vault V2, illiquid)", vault: "0xD02daFa6E9145ce1FAA786F80A50202E8a4255f8", artifact: "MorphoVaultStrategyMainnet_HY_USDC_V2", deposit: "1000000000" },
  { name: "API3_USDC (Vault V2, illiquid)", vault: "0x47B8cdAe3BcEb0DA3236ACF2B288A01A81672AcC", artifact: "MorphoVaultStrategyMainnet_API3_USDC_V2", deposit: "1000000000" },
  { name: "AP_USDC (Vault V2, illiquid)", vault: "0x32DE5CC930A193bdd130E377c38c7053c90EB360", artifact: "MorphoVaultStrategyMainnet_AP_USDC_V2", deposit: "1000000000" },
  // the live morpho_FA_USDC proxy runs the leaf master now calls AC_USDC (same Morpho vault)
  { name: "morpho_FA_USDC (AC_USDC artifact, Vault V2, illiquid)", vault: "0x6D84799f874918A7762625805d68Cf3181d8d5f2", artifact: "MorphoVaultStrategyMainnet_AC_USDC_V2", deposit: "1000000000" },
  { name: "DAI (GC_DAI, MetaMorpho V2 base)", vault: "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c", artifact: "MorphoVaultStrategyV2Mainnet_GC_DAI", deposit: "1000000000000000000000" },
  { name: "WBTC (GC_WBTC, MetaMorpho V2 base)", vault: "0x5d9d25c7C457dD82fc8668FFC6B9746b674d4EcB", artifact: "MorphoVaultStrategyV2Mainnet_GC_WBTC", deposit: "1000000" },
  { name: "morpho_RL_USDC (MetaMorpho V2 base)", vault: "0x74935AF6714cDED7f7637dCEA30614B4341f432c", artifact: "MorphoVaultStrategyV2Mainnet_RL_USDC", deposit: "1000000000", reprices: true },
  { name: "morpho_9S_USDC (MetaMorpho V2 base)", vault: "0x401a6262edaB0a4Fb2319ca29205aeC9e35E5f9B", artifact: "MorphoVaultStrategyV2Mainnet_9S_USDC", deposit: "1000000000" },
  { name: "morpho_GauntletDAI (MetaMorpho V1 base)", vault: "0x2827DdabE84691def2cdA14FD8FF817009093212", artifact: "MorphoVaultStrategyMainnet_GC_DAI", deposit: "1000000000000000000000" },
];

const ok = (step) => step.status === "ok";

describe("Mainnet Morpho fleet: in-place upgrade rehearsal, live against new", function() {
  let controller, depositor;
  let start;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    controller = await IController.at(addresses.Controller);
    depositor = (await web3.eth.getAccounts())[3];
    start = await hre.network.provider.send("evm_snapshot", []);
  });

  after(restoreFork);

  async function attempt(fn) {
    try {
      const receipt = await fn();
      return { status: "ok", gas: receipt && receipt.receipt ? receipt.receipt.gasUsed : undefined };
    } catch (e) {
      // the first frame of hardhat's Solidity stack trace says where the revert started
      const frame = (e.stack || "").split("\n").find((line) => line.trim().startsWith("at ")) || "";
      return { status: "reverts", reason: e.message.split("\n")[0].slice(0, 110), frame: frame.trim() };
    }
  }

  async function fund(entry, underlying) {
    try {
      await setTokenBalance(underlying, depositor, entry.deposit);
    } catch (e) {
      await impersonates([entry.whale]);
      await fundEth(entry.whale);
      await underlying.transfer(depositor, entry.deposit, { from: entry.whale });
    }
  }

  // deposit, keeper hard work, depositor exit, governance exit
  async function exercise(entry, vault, strategy, underlying, governance) {
    const out = {};
    await fund(entry, underlying);
    await depositVault(depositor, underlying, vault, entry.deposit);
    out.hardWork = await attempt(() => controller.doHardWork(vault.address, { from: governance, gas: 15e6 }));
    try {
      out.priceAfterHardWork = new BigNumber(await vault.getPricePerFullShare()).toFixed();
    } catch (e) {
      out.priceAfterHardWork = "REVERTS";
    }
    out.shares = new BigNumber(await vault.balanceOf(depositor)).toFixed();
    const before = new BigNumber(await underlying.balanceOf(depositor));
    out.depositorExit = await attempt(async () =>
      vault.withdraw(new BigNumber(await vault.balanceOf(depositor)).toFixed(), { from: depositor, gas: 15e6 }));
    out.depositorGot = new BigNumber(await underlying.balanceOf(depositor)).minus(before).toFixed();
    out.withdrawAll = await attempt(() => vault.withdrawAll({ from: governance, gas: 15e6 }));
    try {
      out.price = new BigNumber(await vault.getPricePerFullShare()).toFixed();
    } catch (e) {
      out.price = "REVERTS";
    }
    out.inVault = new BigNumber(await vault.underlyingBalanceInVault()).toFixed();
    out.idle = new BigNumber(await underlying.balanceOf(strategy.address)).toFixed();
    out.supplied = new BigNumber(await strategy.currentSupplied()).toFixed();
    out.pendingFee = new BigNumber(await strategy.pendingFee()).toFixed();
    return out;
  }

  for (const entry of fleet) {
    it(entry.name, async function() {
      await hre.network.provider.send("evm_revert", [start]);
      start = await hre.network.provider.send("evm_snapshot", []);

      const Strategy = artifacts.require(entry.artifact);
      const vault = await IVault.at(entry.vault);
      const underlying = await IERC20.at(await vault.underlying());
      const governance = await vault.governance();
      await impersonates([governance]);
      await fundEth(governance);
      const proxyAddress = await vault.strategy();
      const proxy = await StrategyProxy.at(proxyAddress);
      const strategy = await Strategy.at(proxyAddress);
      const before = await strategyState(vault, strategy);

      const implementation = await Strategy.new();
      const upgradable = await IUpgradeableStrategy.at(proxyAddress);
      await upgradable.scheduleUpgrade(implementation.address, { from: governance });
      await Utils.waitTime(new BigNumber(await controller.nextImplementationDelay()).plus(1).toNumber());
      const ready = await hre.network.provider.send("evm_snapshot", []);

      const live = await exercise(entry, vault, strategy, underlying, governance);
      await hre.network.provider.send("evm_revert", [ready]);

      await upgradable.upgrade({ from: governance });
      assert.equal(await proxy.implementation(), implementation.address, "proxy was not upgraded");
      assert.deepEqual(await strategyState(vault, strategy), before, "the upgrade changed the strategy's state");
      const upgraded = await exercise(entry, vault, strategy, underlying, governance);
      console.log("  live:", JSON.stringify(live));
      console.log("  new: ", JSON.stringify(upgraded), "floor", new BigNumber(await strategy.feeFloor()).toFixed());

      // whatever succeeds live succeeds on the new build
      for (const step of ["hardWork", "depositorExit", "withdrawAll"]) {
        if (ok(live[step])) {
          assert.isTrue(ok(upgraded[step]), `${step} succeeds live but reverts on the new build`);
        }
      }
      if (live.priceAfterHardWork !== "REVERTS") {
        assert.notEqual(upgraded.priceAfterHardWork, "REVERTS", "the share price after the hard work reverts on the new build only");
      }
      if (live.price !== "REVERTS") {
        assert.notEqual(upgraded.price, "REVERTS", "the share price is readable live but reverts on the new build");
      }

      // a hard work that newly succeeds must not trap the depositor
      if (ok(upgraded.hardWork) && !ok(live.hardWork)) {
        assert.isTrue(ok(upgraded.depositorExit), "the new hard work succeeds but the depositor can no longer exit");
      }
      // and the depositor is not short-changed
      const tolerance = new BigNumber(entry.deposit).times(1e-6).plus(2);
      if (ok(upgraded.depositorExit) && upgraded.priceAfterHardWork !== "REVERTS") {
        const unit = new BigNumber(10).pow(await vault.decimals());
        const worth = new BigNumber(upgraded.shares).times(upgraded.priceAfterHardWork).div(unit);
        Utils.assertBNGte(new BigNumber(upgraded.depositorGot).plus(tolerance), worth);
      }
      if (entry.reprices) {
        // the first completed hard work really does mark the vault down to what it holds
        Utils.assertBNGt(new BigNumber(before.sharePrice), new BigNumber(upgraded.priceAfterHardWork));
      } else if (ok(live.depositorExit)) {
        Utils.assertBNGte(new BigNumber(upgraded.depositorGot).plus(tolerance), new BigNumber(live.depositorGot));
      }

      if (ok(live.withdrawAll) && ok(upgraded.withdrawAll)) {
        // vault plus depositor get at least what they get live, counting the fee the new build keeps idle
        const liveTotal = new BigNumber(live.inVault).plus(live.depositorGot);
        const newTotal = new BigNumber(upgraded.inVault).plus(upgraded.depositorGot).plus(upgraded.pendingFee);
        const tolerance = liveTotal.times(1e-9).plus(10);
        Utils.assertBNGte(newTotal.plus(tolerance), liveTotal);
        // and a completed exit leaves nothing supplied and at most the pending fee idle
        Utils.assertBNEq(upgraded.supplied, 0);
        Utils.assertBNGte(new BigNumber(upgraded.pendingFee), new BigNumber(upgraded.idle));
      } else if (!ok(live.withdrawAll) && !ok(upgraded.withdrawAll)) {
        // expected-both-revert: the Morpho vault cannot pay out on either build
        console.log("  expected-both-revert; new build's revert starts at:", upgraded.withdrawAll.frame);
        assert.include(upgraded.withdrawAll.frame, "UnrecognizedContract",
          "both builds revert, but the new build's revert starts inside the strategy rather than on the Morpho side");
      }
    });
  }
});
