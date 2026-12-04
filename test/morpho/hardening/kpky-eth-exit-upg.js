// Utilities
const Utils = require("../../utilities/Utils.js");
const {
  AUDIT_BLOCK, forkAt, strategyState, upgradeInPlace,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

const Strategy = artifacts.require("MorphoVaultStrategyMainnet_KPKY_ETH_V2");

// Developed and tested at blockNumber 26553048

// The WETH vault sits on KPK ETH Yield, a Morpho Vault V2. Shortly after a hard work the fee
// accrued is tiny - under the floor - so `withdrawAllToVault` has to keep it back. The old
// exit withdrew `currentSupplied() - pendingFee()` by assets, which burns shares rounded up
// and could leave the remaining position worth `pendingFee() - 1`: less than the fee it was
// meant to back, which is what took `getPricePerFullShare()` down. The exit now redeems every
// share and keeps the fee idle, so the strategy holds exactly one fee and reads zero.
describe("Mainnet Morpho KPKY ETH: exits shortly after a hard work, after an in-place upgrade", function() {
  const vaultAddress = "0xFE09e53A81Fe2808bc493ea64319109B5bAa573e";
  const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  // seconds after a hard work at which governance pulls everything out
  const offsets = [0, 12, 60, 180, 300, 420, 600, 780, 900];

  let governance;
  let underlying, vault, controller, strategy;
  let upgraded;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    underlying = await IERC20.at(weth);
    vault = await IVault.at(vaultAddress);
    controller = await IController.at(addresses.Controller);
  });

  it("Upgrades in place without moving the share price", async function() {
    const liveStrategy = await Strategy.at(await vault.strategy());
    const before = await strategyState(vault, liveStrategy);
    console.log("before upgrade:", before);

    ({ strategy, governance } = await upgradeInPlace(vault, Strategy));

    const after = await strategyState(vault, strategy);
    console.log("after upgrade: ", after);
    assert.deepEqual(after, before, "the upgrade changed the strategy's state");
    console.log("fee floor:", new BigNumber(await strategy.feeFloor()).toFixed());
    Utils.assertBNEq(await strategy.feeFloor(), 1e13);
    upgraded = await hre.network.provider.send("evm_snapshot", []);
  });

  for (const offset of offsets) {
    it(`withdrawAll ${offset}s after a hard work keeps at most one fee and never bricks the vault`, async function() {
      await hre.network.provider.send("evm_revert", [upgraded]);
      upgraded = await hre.network.provider.send("evm_snapshot", []);

      await controller.doHardWork(vault.address, { from: governance });
      if (offset > 0) {
        await Utils.waitTime(offset);
      }
      const totalBefore = new BigNumber(await vault.underlyingBalanceWithInvestment());

      await vault.withdrawAll({ from: governance });

      // never reverts - this is the read that used to brick
      const sharePrice = new BigNumber(await vault.getPricePerFullShare());
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      const supplied = new BigNumber(await strategy.currentSupplied());
      const stored = new BigNumber(await strategy.storedSupplied());
      const fee = new BigNumber(await strategy.pendingFee());
      const floor = new BigNumber(await strategy.feeFloor());
      const inVault = new BigNumber(await vault.underlyingBalanceInVault());
      console.log(
        `offset ${offset}s: pendingFee ${fee.toFixed()} (floor ${floor.toFixed()}), idle ${idle.toFixed()},`,
        `supplied ${supplied.toFixed()}, stored ${stored.toFixed()}, share price ${sharePrice.toFixed()}`
      );
      Utils.assertBNGt(sharePrice, 0);

      // what is left behind is the unpaid fee, exactly, and only once
      Utils.assertBNEq(supplied, 0);
      Utils.assertBNEq(stored, 0);
      Utils.assertBNGte(fee, idle.plus(supplied));
      Utils.assertBNEq(idle, fee);
      Utils.assertBNGte(floor, fee);
      Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      // and everything else reached the vault
      Utils.assertBNGte(inVault, totalBefore);

      // the strategy picks up again normally afterwards
      await controller.doHardWork(vault.address, { from: governance });
      Utils.assertBNGt(new BigNumber(await strategy.currentSupplied()), 0);
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
    });
  }
});
