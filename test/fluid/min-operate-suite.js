// Shared suite for the Fluid "minimum operate amount" upgrade tests.
//
// Since Fluid's Liquidity layer upgrade of 2026-12-07 (mainnet block 26581076) every supply or
// withdraw below a per-token minimum reverts with FluidLiquidityError(11024), OperateAmountTooSmall.
// The minimum is 1e4 for USDC and USDT and 1e12 wei for WETH at the block these tests are pinned to.
//
// Each asset has its own thin test file that calls runMinOperateSuite with its addresses. The suite
// runs against the live vault and strategy proxy: first the live implementation, then the upgrade.
const Utils = require("../utilities/Utils.js");
const {
  impersonates,
  setupCoreProtocol,
  depositVault,
} = require("../utilities/hh-utils.js");
const {
  setStorageAt,
  setBalance,
  takeSnapshot,
  time,
} = require("@nomicfoundation/hardhat-network-helpers");

const addresses = require("../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("IERC20");
const IERC4626 = artifacts.require("contracts/base/interface/IERC4626.sol:IERC4626");
const Vault = artifacts.require("VaultV2");
const IController = artifacts.require("IController");
const IUpgradeableStrategy = artifacts.require("IUpgradeableStrategy");
const StrategyProxy = artifacts.require("StrategyProxy");
const VaultProxy = artifacts.require("VaultProxy");

// eip1967.strategyStorage.pendingFee and eip1967.strategyStorage.storedSupplied
const PENDING_FEE_SLOT = "0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97";
const STORED_SUPPLIED_SLOT = "0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2";
// the rewardTokens array (its length) sits in the first regular slot after Initializable
const REWARD_TOKENS_SLOT = 1;

// FluidLiquidityError(uint256) selector and the OperateAmountTooSmall code (11024 = 0x2b10)
const FLUID_LIQUIDITY_ERROR = "dcab82e2";
const OPERATE_AMOUNT_TOO_SMALL = "2b10";

const FEE_REDEEM_SKIPPED = "FeeRedeemSkipped(uint256)";
const SUPPLY_SKIPPED = "SupplySkipped(uint256)";
const PROFIT_LOG = "ProfitLogInReward(address,uint256,uint256,uint256)";

async function expectOperateAmountTooSmall(promise, what) {
  let message = null;
  try {
    await promise;
  } catch (e) {
    message = e.message;
  }
  assert.notEqual(message, null, what + " was expected to revert but it went through");
  assert.equal(
    message.includes(FLUID_LIQUIDITY_ERROR) && message.includes(OPERATE_AMOUNT_TOO_SMALL),
    true,
    what + " reverted for a different reason: " + message
  );
}

// An address as a 32-byte log topic.
function pad(address) {
  return "0x" + address.slice(2).toLowerCase().padStart(64, "0");
}

// The logs that `emitter` wrote in `tx` for the event with the given signature.
function logsOf(tx, emitter, signature) {
  const topic = web3.utils.keccak256(signature);
  return tx.receipt.rawLogs.filter(
    log => log.address.toLowerCase() == emitter.toLowerCase() && log.topics[0] == topic
  );
}

// The n-th 32-byte word of a log's data, as a number.
function word(log, n) {
  return new BigNumber("0x" + log.data.slice(2 + 64 * n, 2 + 64 * (n + 1)));
}

// Underlying moved from `from` to `to` in `tx`.
function transferred(tx, token, from, to) {
  return logsOf(tx, token, "Transfer(address,address,uint256)")
    .filter(log => log.topics[1] == pad(from) && log.topics[2] == pad(to))
    .reduce((sum, log) => sum.plus(word(log, 0)), new BigNumber(0));
}

function runMinOperateSuite(config) {
  describe(config.name, function() {
    let accounts;
    let underlying;
    let governance;
    let farmer1;
    let farmer2;
    let controller;
    let vault;
    let strategy;
    let stateBeforeUpgrade;
    let stateAfterUpgrade;

    const fluidMin = new BigNumber(config.fluidMin);
    const deposit = new BigNumber(config.depositAmount);
    const seed = new BigNumber(config.seedAmount);

    async function bn(promise) {
      return new BigNumber(await promise);
    }

    // The next transaction is mined one second after the latest block, however long the calls in between
    // take. Keeps the interest that accrues between a read and the transaction it prepares the same on every run.
    async function nextBlockRightAway() {
      await time.setNextBlockTimestamp((await time.latest()) + 1);
    }

    async function writeSlot(target, slot, value) {
      await setStorageAt(target, slot, "0x" + new BigNumber(value).toString(16));
    }

    // Puts the strategy in the state "the pending fee is `fee` and nothing else has accrued yet".
    // The few seconds of interest until the next transaction still add a little to it.
    async function setPendingFee(fee) {
      await writeSlot(strategy.address, STORED_SUPPLIED_SLOT, await bn(strategy.currentBalance()));
      await writeSlot(strategy.address, PENDING_FEE_SLOT, fee);
    }

    // Same, but the next accrual adds nothing at all, so the pending fee is exactly `fee` when the
    // next hard work looks at it. Only to be followed directly by a hard work, which resets the
    // stored balance that is nudged up here.
    async function setPendingFeeExactly(fee) {
      const current = await bn(strategy.currentBalance());
      await writeSlot(strategy.address, STORED_SUPPLIED_SLOT, current.times(10001).idiv(10000).plus(1));
      await writeSlot(strategy.address, PENDING_FEE_SLOT, fee);
    }

    // The pending fee the next accrual would arrive at.
    async function projectedFee() {
      const current = await bn(strategy.currentBalance());
      const stored = await bn(strategy.storedBalance());
      let fee = await bn(strategy.pendingFee());
      if (current.gt(stored)) {
        fee = fee.plus(
          current.minus(stored)
            .times(await bn(strategy.totalFeeNumerator()))
            .idiv(await bn(strategy.feeDenominator()))
        );
      }
      return fee;
    }

    // What the upgrade must leave alone.
    async function readState(target) {
      const length = await web3.eth.getStorageAt(target.address, REWARD_TOKENS_SLOT);
      const rewardTokens = [];
      for (let i = 0; i < new BigNumber(length).toNumber(); i++) {
        rewardTokens.push(await target.methods["rewardTokens(uint256)"](i));
      }
      return {
        fToken: await target.fToken(),
        underlying: await target.underlying(),
        vault: await target.vault(),
        rewardToken: await target.rewardToken(),
        rewardPool: await target.rewardPool(),
        pendingFee: await web3.eth.getStorageAt(target.address, PENDING_FEE_SLOT),
        storedSupplied: await web3.eth.getStorageAt(target.address, STORED_SUPPLIED_SLOT),
        rewardTokensLength: length,
        rewardTokens: rewardTokens,
      };
    }

    // Deposits and withdraws everything again. Returns how much the farmer lost on the way.
    async function roundTripLoss() {
      const farmerOldBalance = await bn(underlying.balanceOf(farmer1));
      await depositVault(farmer1, underlying, vault, deposit.toFixed());
      // these vaults do not invest on deposit: the funds only move on a hard work
      await controller.doHardWork(vault.address, { from: governance });
      await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
      return farmerOldBalance.minus(await bn(underlying.balanceOf(farmer1)));
    }

    // Underlying-side ProfitLogInReward logs with a non-zero profit: the fee being paid out.
    function feePayments(tx) {
      return logsOf(tx, strategy.address, PROFIT_LOG)
        .filter(log => log.topics[1] == pad(underlying.address) && word(log, 0).gt(0));
    }

    // What stays in Fluid can still be taken out: nothing, or at least Fluid's minimum. So governance can
    // still empty the strategy, with vault.withdrawAll() and with an emergency exit. Both are undone again.
    async function expectPositionCanBeEmptied() {
      const position = await bn(strategy.currentBalance());
      console.log("Fluid position left", position.toFixed());
      assert.equal(position.eq(0) || position.gte(fluidMin), true, "Fluid position left below the minimum: " + position.toFixed());
      let snapshot = await takeSnapshot();
      try {
        await vault.withdrawAll({ from: governance });
        Utils.assertBNEq(await strategy.currentBalance(), 0);
      } finally {
        await snapshot.restore();
      }
      snapshot = await takeSnapshot();
      try {
        await strategy.emergencyExit({ from: governance });
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        assert.equal(await strategy.pausedInvesting(), true);
        await strategy.continueInvesting({ from: governance });
        assert.equal(await strategy.pausedInvesting(), false);
      } finally {
        await snapshot.restore();
      }
    }

    // `holder` withdraws all its shares and gets their value, up to rounding and the interest of the
    // seconds in between.
    async function exitFully(holder) {
      const shares = await bn(vault.balanceOf(holder));
      const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(holder));
      const before = await bn(underlying.balanceOf(holder));
      const tx = await vault.withdraw(shares.toFixed(), { from: holder });
      const received = (await bn(underlying.balanceOf(holder))).minus(before);
      console.log("holder", holder, "value", value.toFixed(), "received", received.toFixed());
      Utils.assertBNGte(received.plus(3), value);
      Utils.assertBNGte(value.plus(value.idiv(100000)).plus(3), received);
      Utils.assertBNEq(await vault.balanceOf(holder), 0);
      return tx;
    }

    before(async function() {
      governance = addresses.Governance;
      accounts = await web3.eth.getAccounts();
      farmer1 = accounts[1];
      farmer2 = accounts[2];

      const toImpersonate = [governance, config.underlyingWhale, addresses.ULOwner].concat(config.holders);
      if (config.dustHolder) toImpersonate.push(config.dustHolder);
      if (config.fluidWhale) toImpersonate.push(config.fluidWhale);
      await impersonates(toImpersonate);
      for (const account of toImpersonate) {
        await setBalance(account, "0x8AC7230489E80000"); // 10 ETH for gas
      }

      underlying = await IERC20.at(config.underlying);
      vault = await Vault.at(config.vault);
      controller = await IController.at(addresses.Controller);
      strategy = await config.strategyArtifact.at(await vault.strategy());
      assert.equal(strategy.address.toLowerCase(), config.strategy.toLowerCase());
      stateBeforeUpgrade = await readState(strategy);

      await underlying.transfer(farmer1, config.farmerBalance, { from: config.underlyingWhale });
      await underlying.transfer(farmer2, config.farmerBalance, { from: config.underlyingWhale });
    });

    describe("Live strategy, before the upgrade", function() {
      it("hard work reverts with Fluid's OperateAmountTooSmall", async function() {
        await expectOperateAmountTooSmall(
          controller.doHardWork(vault.address, { from: governance }),
          "hard work"
        );
      });

      it("a deposit goes through, but the hard work that would invest it reverts", async function() {
        const snapshot = await takeSnapshot();
        try {
          const inVaultBefore = await bn(underlying.balanceOf(vault.address));
          await depositVault(farmer1, underlying, vault, deposit.toFixed());
          Utils.assertBNEq(await underlying.balanceOf(vault.address), inVaultBefore.plus(deposit));
          await expectOperateAmountTooSmall(
            controller.doHardWork(vault.address, { from: governance }),
            "hard work after a deposit"
          );
        } finally {
          await snapshot.restore();
        }
      });

      it("a withdrawal that needs less than the minimum from Fluid reverts", async function() {
        const idle = await bn(underlying.balanceOf(strategy.address));
        await expectOperateAmountTooSmall(
          strategy.withdrawToVault(idle.plus(fluidMin.div(2)).toFixed(), { from: governance }),
          "dust withdrawal"
        );
      });

      it("a holder whose withdrawal needs less than the minimum from Fluid cannot withdraw", async function() {
        if (!config.dustHolder) {
          this.skip();
        }
        const shares = await bn(vault.balanceOf(config.dustHolder));
        const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(config.dustHolder));
        Utils.assertBNGt(shares, 0);
        Utils.assertBNGt(fluidMin, value);
        await expectOperateAmountTooSmall(
          vault.withdraw(shares.toFixed(), { from: config.dustHolder }),
          "holder withdrawal"
        );
      });

      it("a full exit reverts", async function() {
        // the live implementation pays the accrued fee out during the exit, which Fluid rejects
        await expectOperateAmountTooSmall(vault.withdrawAll({ from: governance }), "full exit");
      });

      it("the last holder cannot leave", async function() {
        const snapshot = await takeSnapshot();
        try {
          // gather all shares with the first holder, who then is the only one left
          const last = config.holders[0];
          const others = config.holders.slice(1).concat(config.dustHolder ? [config.dustHolder] : []);
          for (const holder of others) {
            const shares = await bn(vault.balanceOf(holder));
            if (shares.gt(0)) {
              await vault.transfer(last, shares.toFixed(), { from: holder });
            }
          }
          const shares = await bn(vault.balanceOf(last));
          Utils.assertBNEq(shares, await vault.totalSupply());
          await expectOperateAmountTooSmall(
            vault.withdraw(shares.toFixed(), { from: last }),
            "last holder's withdrawal"
          );
        } finally {
          await snapshot.restore();
        }
      });

      it("the live strategy's state did not change in this section", async function() {
        assert.deepEqual(await readState(strategy), stateBeforeUpgrade);
      });
    });

    describe("Strategy upgrade alone, on the live vault implementation and invest fraction", function() {
      // The real upgrade replaces the strategy implementation only. The next section's setupCoreProtocol
      // also upgrades the vault and sets it to invest everything; this section leaves the vault as it is
      // live. Everything here is undone afterwards.
      let snapshot;
      let vaultImplementation;
      let fractionNumerator;
      let fractionDenominator;

      before(async function() {
        snapshot = await takeSnapshot();
        vaultImplementation = await (await VaultProxy.at(config.vault)).implementation();
        fractionNumerator = await bn(vault.vaultFractionToInvestNumerator());
        fractionDenominator = await bn(vault.vaultFractionToInvestDenominator());

        const impl = await config.strategyArtifact.new();
        const upgradable = await IUpgradeableStrategy.at(strategy.address);
        await upgradable.scheduleUpgrade(impl.address, { from: governance });
        await Utils.waitHours(13);
        await upgradable.upgrade({ from: governance });
      });

      after(async function() {
        await snapshot.restore();
      });

      it("keeps the vault and the strategy's storage and reward configuration", async function() {
        assert.equal(await (await VaultProxy.at(config.vault)).implementation(), vaultImplementation);
        Utils.assertBNEq(await vault.vaultFractionToInvestNumerator(), fractionNumerator);
        Utils.assertBNEq(await vault.vaultFractionToInvestDenominator(), fractionDenominator);
        assert.deepEqual(await readState(strategy), stateBeforeUpgrade);
      });

      it("the real holders leave, the larger one first, and the last one gets its value out", async function() {
        if (!config.dustHolder) {
          this.skip();
        }
        const snapshot = await takeSnapshot();
        try {
          await controller.doHardWork(vault.address, { from: governance });
          // these are all the holders, the larger ones first
          const holders = config.holders.concat([config.dustHolder]);
          let sharesListed = new BigNumber(0);
          for (const holder of holders) {
            sharesListed = sharesListed.plus(await bn(vault.balanceOf(holder)));
          }
          Utils.assertBNEq(sharesListed, await vault.totalSupply());
          // what the smallest holder leaves behind in Fluid is below the minimum
          Utils.assertBNGt(fluidMin, await vault.underlyingBalanceWithInvestmentForHolder(config.dustHolder));

          for (const holder of config.holders) {
            await exitFully(holder);
          }
          // the strategy did not leave a Fluid position that nobody could take out anymore
          await expectPositionCanBeEmptied();

          // the last holder leaves, through withdrawAllToVault
          Utils.assertBNEq(await vault.balanceOf(config.dustHolder), await vault.totalSupply());
          await exitFully(config.dustHolder);

          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
        } finally {
          await snapshot.restore();
        }
      });

      it("hard works, a deposit, a withdrawal that needs less than the minimum from Fluid and every holder leaving go through", async function() {
        await controller.doHardWork(vault.address, { from: governance });
        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        await controller.doHardWork(vault.address, { from: governance });
        await Utils.waitHours(6);
        await controller.doHardWork(vault.address, { from: governance });

        // shares worth what the vault keeps uninvested plus about half the Fluid minimum
        const inVault = await bn(underlying.balanceOf(vault.address));
        const shares = inVault.plus(fluidMin.div(2))
          .times(await bn(vault.totalSupply()))
          .idiv(await bn(vault.underlyingBalanceWithInvestment()));
        const tx = await vault.withdraw(shares.toFixed(), { from: farmer1 });
        const fromStrategy = transferred(tx, underlying.address, strategy.address, vault.address);
        Utils.assertBNGt(fromStrategy, 0);
        Utils.assertBNGt(fluidMin, fromStrategy);

        // the farmer leaves last, so the last exit goes through withdrawAllToVault
        const holders = config.holders
          .concat(config.dustHolder ? [config.dustHolder] : [])
          .concat([farmer1]);
        let sharesListed = new BigNumber(0);
        for (const holder of holders) {
          sharesListed = sharesListed.plus(await bn(vault.balanceOf(holder)));
        }
        Utils.assertBNEq(sharesListed, await vault.totalSupply());

        for (const holder of holders) {
          const holderShares = await bn(vault.balanceOf(holder));
          const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(holder));
          const before = await bn(underlying.balanceOf(holder));
          await vault.withdraw(holderShares.toFixed(), { from: holder });
          const received = (await bn(underlying.balanceOf(holder))).minus(before);
          console.log("holder", holder, "value", value.toFixed(), "received", received.toFixed());
          Utils.assertBNGte(received.plus(3), value);
          Utils.assertBNGte(value.plus(value.idiv(100000)).plus(3), received);
        }

        Utils.assertBNEq(await vault.totalSupply(), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
        Utils.assertBNEq(await vault.vaultFractionToInvestNumerator(), fractionNumerator);
      });
    });

    describe("Upgraded strategy", function() {
      before(async function() {
        [controller, vault, strategy] = await setupCoreProtocol({
          "existingVaultAddress": config.vault,
          "upgradeStrategy": true,
          "strategyArtifact": config.strategyArtifact,
          "strategyArtifactIsUpgradable": true,
          "underlying": underlying,
          "governance": governance,
          "ULOwner": addresses.ULOwner,
          "liquidation": config.liquidation,
          "uniV3Fee": config.uniV3Fee,
        });
        vault = await Vault.at(config.vault);
        strategy = await config.strategyArtifact.at(await vault.strategy());
        stateAfterUpgrade = await readState(strategy);

        // the live vaults hold very little: a depositor that stays in for the whole section
        await depositVault(farmer2, underlying, vault, seed.toFixed());
        await controller.doHardWork(vault.address, { from: governance });
      });

      it("keeps the strategy's storage and reward configuration across the upgrade", async function() {
        assert.equal(strategy.address.toLowerCase(), config.strategy.toLowerCase());
        assert.deepEqual(stateAfterUpgrade, stateBeforeUpgrade);
        // FLUID is listed once, not once more for this upgrade
        assert.equal(stateAfterUpgrade.rewardTokens.length, config.liveRewardTokens);
      });

      it("a further upgrade leaves the reward configuration alone", async function() {
        const snapshot = await takeSnapshot();
        try {
          const before = await readState(strategy);
          const impl = await (await StrategyProxy.at(strategy.address)).implementation();
          const upgradable = await IUpgradeableStrategy.at(strategy.address);
          await upgradable.scheduleUpgrade(impl, { from: governance });
          await Utils.waitHours(13);
          await upgradable.upgrade({ from: governance });
          const after = await readState(strategy);
          assert.equal(after.rewardToken, before.rewardToken);
          assert.equal(after.rewardPool, before.rewardPool);
          assert.equal(after.rewardTokensLength, before.rewardTokensLength);
          assert.deepEqual(after.rewardTokens, before.rewardTokens);
        } finally {
          await snapshot.restore();
        }
      });

      it("hard work goes through with a fee below the Fluid minimum and keeps the fee pending", async function() {
        const fee = fluidMin.div(2);
        await setPendingFeeExactly(fee);
        const tx = await controller.doHardWork(vault.address, { from: governance });

        Utils.assertBNEq(await strategy.pendingFee(), fee);
        const skipped = logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED);
        assert.equal(skipped.length, 1);
        Utils.assertBNEq(word(skipped[0], 0), fee);
        assert.equal(feePayments(tx).length, 0);
      });

      it("a fee one unit below the minimum stays pending, a fee at the minimum is paid out once", async function() {
        const justBelow = fluidMin.minus(1);
        await setPendingFeeExactly(justBelow);
        let tx = await controller.doHardWork(vault.address, { from: governance });
        Utils.assertBNEq(await strategy.pendingFee(), justBelow);
        assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 1);
        assert.equal(feePayments(tx).length, 0);

        await setPendingFeeExactly(fluidMin);
        const suppliedBefore = await bn(strategy.currentBalance());
        const idleBefore = await bn(underlying.balanceOf(strategy.address));
        await nextBlockRightAway();
        tx = await controller.doHardWork(vault.address, { from: governance });

        Utils.assertBNEq(await strategy.pendingFee(), 0);
        assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 0);

        // the profit that the fee stands for was reported to the reward forwarder, once...
        const profit = fluidMin
          .times(await bn(strategy.feeDenominator()))
          .idiv(await bn(strategy.totalFeeNumerator()));
        const notified = feePayments(tx);
        assert.equal(notified.length, 1);
        Utils.assertBNEq(word(notified[0], 0), profit);

        // ...and the fee left the strategy: the Fluid position is smaller by the fee (interest of
        // the second in between aside) and nothing of it stayed behind as idle balance
        const redeemed = suppliedBefore.minus(await bn(strategy.currentBalance()));
        Utils.assertBNGte(redeemed, fluidMin.times(9).div(10));
        Utils.assertBNGte(fluidMin.plus(2), redeemed);
        Utils.assertBNGte(idleBefore.plus(3), await underlying.balanceOf(strategy.address));

        // the next hard work does not pay it again
        tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(feePayments(tx).length, 0);
      });

      it("an idle amount below the minimum does not block the hard work and stays accounted for", async function() {
        await setPendingFee(0);
        const idleBefore = await bn(underlying.balanceOf(strategy.address));
        const investedBefore = await bn(strategy.investedUnderlyingBalance());
        await underlying.transfer(strategy.address, config.dust, { from: farmer1 });

        const tx = await controller.doHardWork(vault.address, { from: governance });

        const idleAfter = await bn(underlying.balanceOf(strategy.address));
        const investedAfter = await bn(strategy.investedUnderlyingBalance());
        Utils.assertBNEq(idleAfter, idleBefore.plus(config.dust));
        Utils.assertBNGte(investedAfter, investedBefore.plus(config.dust));
        const skipped = logsOf(tx, strategy.address, SUPPLY_SKIPPED);
        assert.equal(skipped.length, 1);
        Utils.assertBNEq(word(skipped[0], 0), idleAfter);
        // nothing is left approved to the fToken
        Utils.assertBNEq(await underlying.allowance(strategy.address, await strategy.fToken()), 0);
      });

      it("a withdrawal that needs less than the minimum from Fluid goes through", async function() {
        await setPendingFee(0);
        const idle = await bn(underlying.balanceOf(strategy.address));
        const amount = idle.plus(fluidMin.div(2));
        const vaultBefore = await bn(underlying.balanceOf(vault.address));
        const investedBefore = await bn(strategy.investedUnderlyingBalance());

        await strategy.withdrawToVault(amount.toFixed(), { from: governance });

        // the vault got exactly what it asked for
        Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
        // everything else went back into Fluid and is still accounted for, up to rounding
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
        const investedAfter = await bn(strategy.investedUnderlyingBalance());
        Utils.assertBNGte(investedAfter, investedBefore.minus(amount).minus(3));
        Utils.assertBNGte(investedBefore.minus(amount).plus(investedBefore.idiv(10000)), investedAfter);
      });

      it("a holder's withdrawal that needs less than the minimum from Fluid pays the right amount", async function() {
        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        await controller.doHardWork(vault.address, { from: governance });
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);

        // shares worth about half the Fluid minimum
        const totalSupply = await bn(vault.totalSupply());
        const shares = fluidMin.div(2)
          .times(totalSupply)
          .idiv(await bn(vault.underlyingBalanceWithInvestment()));
        const expected = (await bn(vault.underlyingBalanceWithInvestment())).times(shares).idiv(totalSupply);
        const farmerBefore = await bn(underlying.balanceOf(farmer1));

        const tx = await vault.withdraw(shares.toFixed(), { from: farmer1 });

        const received = (await bn(underlying.balanceOf(farmer1))).minus(farmerBefore);
        const fromStrategy = transferred(tx, underlying.address, strategy.address, vault.address);
        Utils.assertBNGt(fluidMin, fromStrategy);
        Utils.assertBNEq(received, fromStrategy);
        // the value of the shares, plus at most the interest of the seconds in between
        Utils.assertBNGte(received, expected);
        Utils.assertBNGte(expected.plus(expected.idiv(100000)).plus(1), received);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);

        await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
      });

      it("a real holder whose withdrawal needs less than the minimum from Fluid can leave", async function() {
        if (!config.dustHolder) {
          this.skip();
        }
        // The Fluid position is empty or at least Fluid's minimum. Here farmer2 stays in, so the position is
        // large; the section with the strategy upgrade alone has this holder leave last.
        const position = await bn(strategy.currentBalance());
        assert.equal(position.eq(0) || position.gte(fluidMin), true);
        const shares = await bn(vault.balanceOf(config.dustHolder));
        const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(config.dustHolder));
        Utils.assertBNGt(fluidMin, value);
        const before = await bn(underlying.balanceOf(config.dustHolder));

        await vault.withdraw(shares.toFixed(), { from: config.dustHolder });

        const received = (await bn(underlying.balanceOf(config.dustHolder))).minus(before);
        Utils.assertBNGte(received, value);
        Utils.assertBNGte(value.plus(1), received);
        Utils.assertBNEq(await vault.balanceOf(config.dustHolder), 0);
      });

      it("that withdrawal leaves a pending fee backed, also when more is asked for than there is", async function() {
        const snapshot = await takeSnapshot();
        try {
          // with a pending fee, the vault still gets exactly what it asked for
          await setPendingFee(fluidMin.times(50));
          let idle = await bn(underlying.balanceOf(strategy.address));
          let amount = idle.plus(fluidMin.div(2));
          let vaultBefore = await bn(underlying.balanceOf(vault.address));
          await strategy.withdrawToVault(amount.toFixed(), { from: governance });
          Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
          Utils.assertBNGte(await strategy.investedUnderlyingBalance(), fluidMin);

          // asking for more than the vault's part: the vault gets everything except the fee. Once
          // for an amount that Fluid could pay out directly, once for more than the whole position.
          await setPendingFee(fluidMin.times(50));
          const beforeOverAsk = await takeSnapshot();
          const overAsks = [
            amountHeld => amountHeld.minus(fluidMin.times(25)),
            amountHeld => amountHeld.plus(1000),
          ];
          for (const overAsk of overAsks) {
            await beforeOverAsk.restore();
            idle = await bn(underlying.balanceOf(strategy.address));
            const investedBefore = await bn(strategy.investedUnderlyingBalance());
            vaultBefore = await bn(underlying.balanceOf(vault.address));
            amount = overAsk(idle.plus(await bn(strategy.currentBalance())));
            Utils.assertBNGt(amount, investedBefore);
            await strategy.withdrawToVault(amount.toFixed(), { from: governance });

            const received = (await bn(underlying.balanceOf(vault.address))).minus(vaultBefore);
            Utils.assertBNGte(received, investedBefore.minus(3));
            // no more than the vault's part, plus the interest of the seconds in between
            Utils.assertBNGte(investedBefore.plus(investedBefore.idiv(10000000)).plus(3), received);
            // what backs the fee stayed in the strategy, up to rounding
            const fee = await bn(strategy.pendingFee());
            Utils.assertBNGte(fee, fluidMin.times(50));
            const held = (await bn(underlying.balanceOf(strategy.address))).plus(await bn(strategy.currentBalance()));
            Utils.assertBNGte(held, fee.minus(3));
            Utils.assertBNGte(fluidMin, await strategy.investedUnderlyingBalance());
            // and the vault still prices its shares
            await vault.getPricePerFullShare();
          }
        } finally {
          await snapshot.restore();
        }
      });

      it("deposits and withdrawals work while the fee sits below the minimum", async function() {
        const fee = fluidMin.div(2);
        await setPendingFee(fee);
        const farmerOldBalance = await bn(underlying.balanceOf(farmer1));

        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        // these vaults do not invest on deposit: the funds only move on a hard work
        await controller.doHardWork(vault.address, { from: governance });

        // the deposit is above the minimum, so all of it went to Fluid
        Utils.assertBNGt(new BigNumber(config.dust), await underlying.balanceOf(strategy.address));

        await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
        const farmerNewBalance = await bn(underlying.balanceOf(farmer1));

        // the farmer gets the deposit back, up to rounding: a deposit must never be charged as profit
        const lost = farmerOldBalance.minus(farmerNewBalance);
        console.log("farmer balance change over deposit + withdraw:", lost.negated().toFixed());
        Utils.assertBNGt(deposit.div(100000), lost);
        // the fee stayed pending all the way through
        const pending = await bn(strategy.pendingFee());
        Utils.assertBNGte(pending, fee);
        Utils.assertBNGt(fluidMin, pending);
      });

      it("a full exit with a fee at or above the minimum pays the fee during the exit, once", async function() {
        // here the exit collects the fee itself (_handleFee runs inside _liquidateRewards)
        const snapshot = await takeSnapshot();
        try {
          await setPendingFee(fluidMin.times(3));
          const priceBefore = await bn(vault.getPricePerFullShare());

          const tx = await vault.withdrawAll({ from: governance });

          assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 0);
          const notified = feePayments(tx);
          assert.equal(notified.length, 1);
          Utils.assertBNGte(word(notified[0], 0), fluidMin.times(3)
            .times(await bn(strategy.feeDenominator()))
            .idiv(await bn(strategy.totalFeeNumerator())));
          Utils.assertBNEq(await strategy.pendingFee(), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
          Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

          // the next hard work puts everything back to work and pays nothing again
          const next = await controller.doHardWork(vault.address, { from: governance });
          assert.equal(feePayments(next).length, 0);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);
        } finally {
          await snapshot.restore();
        }
      });

      it("a full exit with a fee below the minimum keeps the fee backed, and a later hard work pays it once", async function() {
        await setPendingFee(fluidMin.div(2));
        const priceBefore = await bn(vault.getPricePerFullShare());

        let tx = await vault.withdrawAll({ from: governance });

        // the fee could not be redeemed: the strategy holds back exactly the fee it still owes
        const skipped = logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED);
        assert.equal(skipped.length, 1);
        const fee = word(skipped[0], 0);
        Utils.assertBNGt(fluidMin, fee);
        Utils.assertBNEq(await strategy.pendingFee(), fee);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), fee);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        // the next hard work puts everything back to work. Nothing is in Fluid yet when it looks at
        // the fee, so the fee is still owed after it
        tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 1);
        assert.equal(feePayments(tx).length, 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        Utils.assertBNGte(await strategy.pendingFee(), fee);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        // once interest has taken the fee to the minimum, a hard work pays it out, once
        let hours = 0;
        while ((await projectedFee()).lt(fluidMin)) {
          assert.isBelow(hours, 96, "the fee did not reach the minimum");
          await Utils.waitHours(1);
          hours++;
        }
        console.log("hours until the fee reached the minimum:", hours);
        tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 0);
        assert.equal(feePayments(tx).length, 1);
        Utils.assertBNGt(word(feePayments(tx)[0], 0), fee);
        Utils.assertBNEq(await strategy.pendingFee(), 0);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(feePayments(tx).length, 0);

        const lost = await roundTripLoss();
        console.log("farmer balance change over deposit + withdraw after the full exit:", lost.negated().toFixed());
        Utils.assertBNGt(deposit.div(100000), lost);
      });

      it("a fee larger than what the strategy holds does not break the vault", async function() {
        const snapshot = await takeSnapshot();
        try {
          await setPendingFee(fluidMin.div(2));
          await vault.withdrawAll({ from: governance });
          const held = await bn(underlying.balanceOf(strategy.address));
          const inVault = await bn(underlying.balanceOf(vault.address));

          // one unit more is owed than the strategy has: a plain subtraction would revert here
          await writeSlot(strategy.address, PENDING_FEE_SLOT, held.plus(1));
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
          await vault.getPricePerFullShare();

          // another full exit goes through and has nothing to hand over
          await vault.withdrawAll({ from: governance });
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), held);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), inVault);
        } finally {
          await snapshot.restore();
        }
      });

      it("hard works, deposits and withdrawals keep going through over 24 hours and the share price does not decrease", async function() {
        const farmerOldBalance = await bn(underlying.balanceOf(farmer1));
        let farmerIn = new BigNumber(0);
        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        farmerIn = farmerIn.plus(deposit);
        await setPendingFee(fluidMin.div(2));
        const steps = 12;
        let sawPending = false;
        let sawCollected = false;
        let sawSmallWithdrawal = false;
        let sharePrice = await bn(vault.getPricePerFullShare());

        async function checkSharePrice(what) {
          const newSharePrice = await bn(vault.getPricePerFullShare());
          Utils.assertBNGte(newSharePrice, sharePrice);
          if (!newSharePrice.eq(sharePrice)) {
            console.log("  ", what, "share price", sharePrice.toFixed(), "->", newSharePrice.toFixed());
          }
          sharePrice = newSharePrice;
        }

        for (let i = 0; i < steps; i++) {
          if (config.fluidWhale && i % 4 == 0) {
            const fluidToken = await IERC20.at(config.fluid);
            await fluidToken.transfer(strategy.address, new BigNumber(10e18).toFixed(), { from: config.fluidWhale });
          }
          if (i % 3 == 1) {
            await depositVault(farmer1, underlying, vault, deposit.div(4).toFixed());
            await checkSharePrice("deposit");
          }
          const pendingBefore = await bn(strategy.pendingFee());
          await controller.doHardWork(vault.address, { from: governance });
          await checkSharePrice("hard work");
          const pendingAfter = await bn(strategy.pendingFee());
          if (pendingAfter.gt(0)) sawPending = true;
          if (pendingAfter.lt(pendingBefore)) sawCollected = true;
          // (the hard work first books the fee on the interest since the last one, then pays the total)
          console.log("step", i, "pending fee before the hard work", pendingBefore.toFixed(), "after it", pendingAfter.toFixed());

          if (i % 3 == 2) {
            // a withdrawal that needs less than the minimum from Fluid
            const shares = fluidMin.div(2)
              .times(await bn(vault.totalSupply()))
              .idiv(await bn(vault.underlyingBalanceWithInvestment()));
            const tx = await vault.withdraw(shares.toFixed(), { from: farmer1 });
            const fromStrategy = transferred(tx, underlying.address, strategy.address, vault.address);
            if (fromStrategy.gt(0) && fromStrategy.lt(fluidMin)) sawSmallWithdrawal = true;
            await checkSharePrice("small withdrawal");
          }
          if (i % 4 == 3) {
            // a larger one
            const shares = (await bn(vault.balanceOf(farmer1))).idiv(4);
            await vault.withdraw(shares.toFixed(), { from: farmer1 });
            await checkSharePrice("withdrawal");
          }

          await Utils.waitHours(2);
          await checkSharePrice("time");
        }
        // the fee was carried over at least once and paid out at least once on the way
        assert.equal(sawPending, true, "the fee never stayed pending");
        assert.equal(sawCollected, true, "the fee was never paid out");
        assert.equal(sawSmallWithdrawal, true, "no withdrawal needed less than the minimum from Fluid");

        // the last hard work was two hours ago: this withdrawal meets interest that has no fee booked yet
        const shares = await bn(vault.balanceOf(farmer1));
        // without a hard work in between, the vault asks the strategy for exactly this much
        const askedFromStrategy = (await bn(vault.underlyingBalanceWithInvestment()))
          .times(shares)
          .idiv(await bn(vault.totalSupply()))
          .minus(await bn(vault.underlyingBalanceInVault()));
        // the withdrawal books the fee on that interest before anything leaves the strategy
        const feeBefore = await bn(strategy.pendingFee());
        const feeExpected = await projectedFee();
        Utils.assertBNGt(feeExpected, feeBefore);
        const withdrawal = await vault.withdraw(shares.toFixed(), { from: farmer1 });
        const feeAfter = await bn(strategy.pendingFee());
        Utils.assertBNGte(feeAfter, feeExpected);
        // plus at most the fee on the interest of the seconds in between
        Utils.assertBNGte(feeExpected.plus(feeExpected.minus(feeBefore).idiv(100)).plus(1), feeAfter);
        // and the strategy hands over all of it: its own limit never cuts into what the vault asks for
        Utils.assertBNGt(askedFromStrategy, 0);
        Utils.assertBNEq(transferred(withdrawal, underlying.address, strategy.address, vault.address), askedFromStrategy);
        await checkSharePrice("final withdrawal");

        const lost = farmerOldBalance.minus(await bn(underlying.balanceOf(farmer1)));
        console.log("farmer balance change over the whole period:", lost.negated().toFixed());
        Utils.assertBNGt(1, lost);
      });

      // Every holder of the vault leaves, then a large and a tiny holder come in and leave again, the large
      // one first, with `feeSet` pending in between.
      async function everyHolderLeaves(feeSet) {
        // a partial withdrawal never leaves a Fluid position that Fluid would refuse to pay out
        Utils.assertBNGte(await strategy.minPosition(), fluidMin);

        // all holders of the vault
        const holders = config.holders
          .concat(config.dustHolder ? [config.dustHolder] : [])
          .concat([farmer1, farmer2]);
        let sharesListed = new BigNumber(0);
        for (const holder of holders) {
          sharesListed = sharesListed.plus(await bn(vault.balanceOf(holder)));
        }
        Utils.assertBNEq(sharesListed, await vault.totalSupply());
        for (const holder of holders) {
          if ((await bn(vault.balanceOf(holder))).gt(0)) {
            await exitFully(holder);
          }
        }
        Utils.assertBNEq(await vault.totalSupply(), 0);

        // a large holder and a tiny one are left
        await depositVault(farmer1, underlying, vault, deposit.toFixed());
        await depositVault(farmer2, underlying, vault, config.tinyDeposit);
        await controller.doHardWork(vault.address, { from: governance });
        await setPendingFee(feeSet);

        // the large holder leaves: the vault asks the strategy for almost everything
        const askedFromStrategy = (await bn(vault.underlyingBalanceWithInvestment()))
          .times(await bn(vault.balanceOf(farmer1)))
          .idiv(await bn(vault.totalSupply()))
          .minus(await bn(vault.underlyingBalanceInVault()));
        const tx = await exitFully(farmer1);
        // and the strategy hands over all of it
        Utils.assertBNGt(askedFromStrategy, 0);
        Utils.assertBNEq(transferred(tx, underlying.address, strategy.address, vault.address), askedFromStrategy);

        // the strategy did not leave a Fluid position that nobody could take out anymore
        await expectPositionCanBeEmptied();

        // the last holder leaves, through withdrawAllToVault
        Utils.assertBNEq(await vault.balanceOf(farmer2), await vault.totalSupply());
        await exitFully(farmer2);

        // nothing is left in the vault, the strategy keeps only what backs the fee
        Utils.assertBNEq(await vault.totalSupply(), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        Utils.assertBNGte(await strategy.pendingFee(), feeSet);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);

        // the strategy can still be emptied for a next switch
        await strategy.withdrawAllToVault({ from: governance });
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      }

      it("every holder can leave, and the last holder gets everything out, with no fee pending", async function() {
        const snapshot = await takeSnapshot();
        try {
          await everyHolderLeaves(new BigNumber(0));
        } finally {
          await snapshot.restore();
        }
      });

      it("every holder can leave, and the last holder gets everything out, with a fee pending", async function() {
        // a fee that a hard work leaves pending is below the minimum: one at or above it is paid out. A fee
        // at or above the minimum that a withdrawal books on the way is covered further below.
        const snapshot = await takeSnapshot();
        try {
          await everyHolderLeaves(fluidMin.div(2));
        } finally {
          await snapshot.restore();
        }
      });

      it("the last holder can leave completely", async function() {
        const holders = config.holders.concat([farmer2]);
        const totalBefore = await bn(vault.totalSupply());
        let sharesListed = new BigNumber(0);
        for (const holder of holders) {
          sharesListed = sharesListed.plus(await bn(vault.balanceOf(holder)));
        }
        // these are all the holders that are left
        Utils.assertBNEq(sharesListed, totalBefore);

        for (let i = 0; i < holders.length; i++) {
          const holder = holders[i];
          const shares = await bn(vault.balanceOf(holder));
          if (shares.eq(0)) continue;
          const value = await bn(vault.underlyingBalanceWithInvestmentForHolder(holder));
          const before = await bn(underlying.balanceOf(holder));
          await vault.withdraw(shares.toFixed(), { from: holder });
          const received = (await bn(underlying.balanceOf(holder))).minus(before);
          console.log("holder", holder, "value", value.toFixed(), "received", received.toFixed());
          // at least the value of the shares up to rounding, and no more than the interest of the seconds in between
          Utils.assertBNGte(received.plus(3), value);
          Utils.assertBNGte(value.plus(value.idiv(100000)).plus(3), received);
        }

        Utils.assertBNEq(await vault.totalSupply(), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        // everything left Fluid; what the strategy still holds is exactly the fee it owes
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      });

      // The tests below start from the empty vault that the test above leaves.

      it("with a fee at or above the minimum booked by a withdrawal, the large holder and then the last holder can leave", async function() {
        // No storage writes: a day of interest, booked by a small withdrawal, then the large holder leaves.
        // What stays in Fluid is the fee and the part of a holder worth less than the minimum. Paying out
        // only the fee would leave that part in Fluid, below the minimum.
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          await depositVault(farmer1, underlying, vault, deposit.toFixed());
          await depositVault(farmer2, underlying, vault, config.tinyDeposit);
          await controller.doHardWork(vault.address, { from: governance });
          await Utils.waitHours(24);
          await vault.withdraw((await bn(vault.balanceOf(farmer1))).idiv(1000).toFixed(), { from: farmer1 });
          // the fee on the day's interest is booked, and it is more than the margin kept in Fluid
          Utils.assertBNGte(await strategy.pendingFee(), await strategy.minPosition());

          await exitFully(farmer1);
          await expectPositionCanBeEmptied();

          // the last holder can leave right away: its exit pays the fee and takes the rest out
          const rightAway = await takeSnapshot();
          try {
            Utils.assertBNEq(await vault.balanceOf(farmer2), await vault.totalSupply());
            const exit = await exitFully(farmer2);
            assert.equal(feePayments(exit).length, 1);
            Utils.assertBNEq(await strategy.pendingFee(), 0);
            Utils.assertBNEq(await strategy.currentBalance(), 0);
            Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          } finally {
            await rightAway.restore();
          }

          // the next hard work pays the fee
          const tx = await controller.doHardWork(vault.address, { from: governance });
          assert.equal(feePayments(tx).length, 1);
          await expectPositionCanBeEmptied();

          // the last holder leaves, through withdrawAllToVault
          Utils.assertBNEq(await vault.balanceOf(farmer2), await vault.totalSupply());
          await exitFully(farmer2);
          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
        } finally {
          await snapshot.restore();
        }
      });

      it("a hard work with a fee larger than everything the strategy holds pays what is there and carries on", async function() {
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          await depositVault(farmer1, underlying, vault, fluidMin.times(3).toFixed());
          await controller.doHardWork(vault.address, { from: governance });
          const position = await bn(strategy.currentBalance());
          Utils.assertBNGte(position, fluidMin.times(3).minus(2));
          await setPendingFeeExactly(position.times(3));

          let tx = await controller.doHardWork(vault.address, { from: governance });

          // the whole position was taken out and went to the fee, what could not be paid stays pending
          assert.equal(feePayments(tx).length, 1);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNGte(new BigNumber(5), await underlying.balanceOf(strategy.address));
          Utils.assertBNGt(await strategy.pendingFee(), position);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
          await vault.getPricePerFullShare();

          // the next hard work finds nothing to redeem and leaves the rest of the fee pending
          const pending = await bn(strategy.pendingFee());
          tx = await controller.doHardWork(vault.address, { from: governance });
          assert.equal(feePayments(tx).length, 0);
          assert.equal(logsOf(tx, strategy.address, FEE_REDEEM_SKIPPED).length, 1);
          Utils.assertBNEq(await strategy.pendingFee(), pending);
        } finally {
          await snapshot.restore();
        }
      });

      it("a supply that would make a Fluid position below minPosition() waits in the strategy until more comes in", async function() {
        // Fluid rounds a new position down: exactly its minimum supplied to an empty position makes a
        // position just below the minimum, which could not be taken out anymore
        const snapshot = await takeSnapshot();
        try {
          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          const idle = await bn(underlying.balanceOf(strategy.address));
          Utils.assertBNGt(fluidMin, idle);
          await depositVault(farmer2, underlying, vault, fluidMin.minus(idle).toFixed());
          await controller.doHardWork(vault.address, { from: governance });

          // nothing was supplied, and all of it is still counted
          Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), fluidMin);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), fluidMin.minus(await bn(strategy.pendingFee())));
          await expectPositionCanBeEmptied();

          // once there is enough, all of it is supplied
          await depositVault(farmer1, underlying, vault, fluidMin.toFixed());
          await controller.doHardWork(vault.address, { from: governance });
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
          await expectPositionCanBeEmptied();

          // both leave, the last one through withdrawAllToVault
          await exitFully(farmer2);
          await expectPositionCanBeEmptied();
          await exitFully(farmer1);
          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
        } finally {
          await snapshot.restore();
        }
      });

      it("while investing is paused, a withdrawal that takes the whole Fluid position out keeps the rest in the strategy", async function() {
        // After an emergency exit the strategy holds no Fluid position of its own. Here someone supplies to
        // Fluid directly and sends the fToken shares to the strategy, worth minPosition().
        const snapshot = await takeSnapshot();
        try {
          const farmer3 = accounts[3];
          const fToken = await IERC4626.at(await strategy.fToken());
          const fTokenShares = await IERC20.at(fToken.address);
          Utils.assertBNEq(await vault.totalSupply(), 0);
          await depositVault(farmer1, underlying, vault, deposit.toFixed());
          await depositVault(farmer2, underlying, vault, config.tinyDeposit);
          await controller.doHardWork(vault.address, { from: governance });
          // the second hard work pays a fee left from before if Fluid accepts it: what is pending stays small
          await controller.doHardWork(vault.address, { from: governance });
          await strategy.emergencyExit({ from: governance });
          Utils.assertBNEq(await strategy.currentBalance(), 0);

          const sent = await bn(strategy.minPosition());
          await underlying.transfer(farmer3, sent.toFixed(), { from: config.underlyingWhale });
          await underlying.approve(fToken.address, sent.toFixed(), { from: farmer3 });
          await fToken.deposit(sent.toFixed(), farmer3, { from: farmer3 });
          await fTokenShares.transfer(strategy.address, (await bn(fTokenShares.balanceOf(farmer3))).toFixed(), { from: farmer3 });
          // any withdrawal books them
          await vault.withdraw("1", { from: farmer2 });

          // the large holder leaves, not as the last one, and needs part of the Fluid position
          const idle = await bn(underlying.balanceOf(strategy.address));
          const askedFromStrategy = (await bn(vault.underlyingBalanceWithInvestment()))
            .times(await bn(vault.balanceOf(farmer1)))
            .idiv(await bn(vault.totalSupply()))
            .minus(await bn(vault.underlyingBalanceInVault()));
          Utils.assertBNGt(askedFromStrategy, idle);
          const tx = await exitFully(farmer1);
          Utils.assertBNEq(transferred(tx, underlying.address, strategy.address, vault.address), askedFromStrategy);

          // everything left Fluid, and what is not the vault's yet stays in the strategy, still counted
          assert.equal(await strategy.pausedInvesting(), true);
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          const held = await bn(underlying.balanceOf(strategy.address));
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), held.minus(await bn(strategy.pendingFee())));
          Utils.assertBNGt(await strategy.investedUnderlyingBalance(), 0);

          // the last holder leaves, through withdrawAllToVault
          await exitFully(farmer2);
          Utils.assertBNEq(await vault.totalSupply(), 0);
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), await strategy.pendingFee());
        } finally {
          await snapshot.restore();
        }
      });
    });
  });
}

module.exports = {
  runMinOperateSuite,
};
