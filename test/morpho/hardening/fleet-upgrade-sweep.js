// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, forkAt, fundEth, strategyState,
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
// out; from that same moment a hard work and a governance withdrawAll are run twice - once on
// the live implementation, once after `upgrade()` - with an explicit, generous gas limit
// (estimates have come in short on these paths). The new build must change nothing at upgrade
// time and must never be worse than the live one: whatever succeeds live succeeds here, and
// after an exit nothing is left supplied and at most the pending fee is left idle. Share-price
// moves are logged rather than asserted: RL_USDC and 9S_USDC re-price on their first hard work
// on this build, because their live builds cannot complete one.
const fleet = [
  { name: "USDC (PE_USDC, Vault V2)", vault: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE", artifact: "MorphoVaultStrategyMainnet_PE_USDC_V2" },
  { name: "USDT (SHP_USDT, Vault V2)", vault: "0x053c80eA73Dc6941F518a68E2FC52Ac45BDE7c9C", artifact: "MorphoVaultStrategyMainnet_SHP_USDT_V2" },
  { name: "WETH (KPKY_ETH, Vault V2)", vault: "0xFE09e53A81Fe2808bc493ea64319109B5bAa573e", artifact: "MorphoVaultStrategyMainnet_KPKY_ETH_V2" },
  { name: "KPKY_USDC (Vault V2)", vault: "0x180f6E72A19dA2A791d40433c619C553FE268d94", artifact: "MorphoVaultStrategyMainnet_KPKY_USDC_V2" },
  // the live morpho_FA_USDC proxy runs the leaf master now calls AC_USDC (same Morpho vault)
  { name: "morpho_FA_USDC (AC_USDC artifact, Vault V2)", vault: "0x6D84799f874918A7762625805d68Cf3181d8d5f2", artifact: "MorphoVaultStrategyMainnet_AC_USDC_V2" },
  { name: "DAI (GC_DAI, MetaMorpho V2 base)", vault: "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c", artifact: "MorphoVaultStrategyV2Mainnet_GC_DAI" },
  { name: "WBTC (GC_WBTC, MetaMorpho V2 base)", vault: "0x5d9d25c7C457dD82fc8668FFC6B9746b674d4EcB", artifact: "MorphoVaultStrategyV2Mainnet_GC_WBTC" },
  { name: "morpho_RL_USDC (MetaMorpho V2 base)", vault: "0x74935AF6714cDED7f7637dCEA30614B4341f432c", artifact: "MorphoVaultStrategyV2Mainnet_RL_USDC" },
  { name: "morpho_9S_USDC (MetaMorpho V2 base)", vault: "0x401a6262edaB0a4Fb2319ca29205aeC9e35E5f9B", artifact: "MorphoVaultStrategyV2Mainnet_9S_USDC" },
  { name: "morpho_GauntletDAI (MetaMorpho V1 base)", vault: "0x2827DdabE84691def2cdA14FD8FF817009093212", artifact: "MorphoVaultStrategyMainnet_GC_DAI" },
];

describe("Mainnet Morpho fleet: in-place upgrade rehearsal", function() {
  let controller;
  let start;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    controller = await IController.at(addresses.Controller);
    start = await hre.network.provider.send("evm_snapshot", []);
  });

  // Runs a hard work then a governance withdrawAll, recording what succeeded.
  async function exercise(vault, strategy, underlying, governance) {
    const outcome = {};
    try {
      const r = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      outcome.hardWork = `ok (${r.receipt.gasUsed} gas)`;
    } catch (e) {
      outcome.hardWork = "REVERTS: " + e.message.split("\n")[0].slice(0, 120);
    }
    try {
      outcome.priceAfterHardWork = new BigNumber(await vault.getPricePerFullShare()).toFixed();
    } catch (e) {
      outcome.priceAfterHardWork = "REVERTS";
    }
    try {
      const r = await vault.withdrawAll({ from: governance, gas: 15e6 });
      outcome.withdrawAll = `ok (${r.receipt.gasUsed} gas)`;
    } catch (e) {
      outcome.withdrawAll = "REVERTS: " + e.message.split("\n")[0].slice(0, 120);
    }
    try {
      outcome.priceAfterExit = new BigNumber(await vault.getPricePerFullShare()).toFixed();
    } catch (e) {
      outcome.priceAfterExit = "REVERTS";
    }
    outcome.idle = new BigNumber(await underlying.balanceOf(strategy.address)).toFixed();
    outcome.supplied = new BigNumber(await strategy.currentSupplied()).toFixed();
    outcome.pendingFee = new BigNumber(await strategy.pendingFee()).toFixed();
    return outcome;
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

      const live = await exercise(vault, strategy, underlying, governance);
      console.log("  live:", JSON.stringify(live));
      await hre.network.provider.send("evm_revert", [ready]);

      await upgradable.upgrade({ from: governance });
      assert.equal(await proxy.implementation(), implementation.address, "proxy was not upgraded");
      assert.deepEqual(await strategyState(vault, strategy), before, "the upgrade changed the strategy's state");
      const upgraded = await exercise(vault, strategy, underlying, governance);
      console.log("  new: ", JSON.stringify(upgraded), "floor", new BigNumber(await strategy.feeFloor()).toFixed());

      // never worse than live
      for (const step of ["hardWork", "withdrawAll"]) {
        if (live[step].startsWith("ok")) {
          assert.isTrue(upgraded[step].startsWith("ok"), `${step} succeeds live but reverts on the new build`);
        }
      }
      for (const read of ["priceAfterHardWork", "priceAfterExit"]) {
        if (live[read] !== "REVERTS") {
          assert.notEqual(upgraded[read], "REVERTS", `${read} is readable live but reverts on the new build`);
        }
      }
      // and a completed exit leaves nothing supplied and at most the pending fee idle
      if (upgraded.withdrawAll.startsWith("ok")) {
        assert.notEqual(upgraded.priceAfterExit, "REVERTS");
        Utils.assertBNEq(upgraded.supplied, 0);
        Utils.assertBNGte(new BigNumber(upgraded.pendingFee), new BigNumber(upgraded.idle));
      }
    });
  }
});
