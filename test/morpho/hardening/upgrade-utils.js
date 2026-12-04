// Shared helpers for the Morpho base hardening tests: fork pinning, in-place upgrades of live
// strategy proxies, token funding and a snapshot of the strategy state an upgrade must keep.
const Utils = require("../../utilities/Utils.js");
const { impersonates } = require("../../utilities/hh-utils.js");
const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");

const IController = artifacts.require("IController");
const IUpgradeableStrategy = artifacts.require("IUpgradeableStrategy");
const StrategyProxy = artifacts.require("StrategyProxy");

// The audit of 2026-12-04 fork-tested the live Morpho strategies at this block.
const AUDIT_BLOCK = 26553048;

async function forkAt(blockNumber) {
  await hre.network.provider.request({
    method: "hardhat_reset",
    params: [{ forking: { jsonRpcUrl: hre.network.config.forking.url, blockNumber } }],
  });
}

// Puts the network back on the fork the repo config pins, so files that run after a hardening
// file in the same process do not inherit its block or its state.
async function restoreFork() {
  await hre.network.provider.request({
    method: "hardhat_reset",
    params: [{ forking: { jsonRpcUrl: hre.network.config.forking.url, blockNumber: hre.network.config.forking.blockNumber } }],
  });
}

async function fundEth(to) {
  const accounts = await web3.eth.getAccounts();
  await web3.eth.sendTransaction({ from: accounts[9], to, value: 10e18 });
}

// Credits `amount` of `token` to `to` by writing its balance slot directly, so the tests do
// not depend on some whale still holding enough at the pinned block - nor drain a contract
// (Morpho itself holds most of these tokens) whose liquidity the vaults under test rely on.
async function setTokenBalance(token, to, amount) {
  const value = web3.utils.padLeft(web3.utils.numberToHex(new BigNumber(amount).toFixed()), 64);
  for (let slot = 0; slot < 30; slot++) {
    const key = web3.utils.soliditySha3(
      { type: "uint256", v: to },
      { type: "uint256", v: slot }
    );
    const previous = await hre.network.provider.send("eth_getStorageAt", [token.address, key, "latest"]);
    await hre.network.provider.send("hardhat_setStorageAt", [token.address, key, value]);
    if (new BigNumber(await token.balanceOf(to)).eq(amount)) {
      return;
    }
    await hre.network.provider.send("hardhat_setStorageAt", [token.address, key, previous]);
  }
  throw new Error("balance slot not found for " + token.address);
}

// Everything an in-place upgrade must leave exactly as it found it.
async function strategyState(vault, strategy) {
  return {
    sharePrice: new BigNumber(await vault.getPricePerFullShare()).toFixed(),
    totalValue: new BigNumber(await vault.underlyingBalanceWithInvestment()).toFixed(),
    invested: new BigNumber(await strategy.investedUnderlyingBalance()).toFixed(),
    storedSupplied: new BigNumber(await strategy.storedSupplied()).toFixed(),
    pendingFee: new BigNumber(await strategy.pendingFee()).toFixed(),
    morphoVault: await strategy.morphoVault(),
    underlying: await strategy.underlying(),
    vault: await strategy.vault(),
    rewardToken: await strategy.rewardToken(),
  };
}

// The governance flow a real upgrade goes through: schedule on the proxy, wait out the
// controller's implementation delay, upgrade. Returns the proxy wrapped in the new artifact.
async function upgradeInPlace(vault, StrategyArtifact) {
  const governance = await vault.governance();
  await impersonates([governance]);
  await fundEth(governance);

  const proxyAddress = await vault.strategy();
  const proxy = await StrategyProxy.at(proxyAddress);
  const oldImplementation = await proxy.implementation();

  const implementation = await StrategyArtifact.new();
  const upgradable = await IUpgradeableStrategy.at(proxyAddress);
  await upgradable.scheduleUpgrade(implementation.address, { from: governance });
  const controller = await IController.at(addresses.Controller);
  const delay = new BigNumber(await controller.nextImplementationDelay());
  await Utils.waitTime(delay.plus(1).toNumber());
  await upgradable.upgrade({ from: governance });

  assert.equal(await proxy.implementation(), implementation.address, "proxy was not upgraded");
  console.log("upgraded strategy", proxyAddress, "from", oldImplementation, "to", implementation.address);
  return { strategy: await StrategyArtifact.at(proxyAddress), governance, oldImplementation };
}

// Logs emitted by `emitter` in a transaction, decoded with `artifact`'s ABI. Needed because
// the strategy's events surface in a vault or controller transaction, whose ABI truffle uses.
function decodeEvents(receipt, emitter, artifact, eventName) {
  const abi = artifact.abi.find((e) => e.type === "event" && e.name === eventName);
  const topic = web3.eth.abi.encodeEventSignature(abi);
  return receipt.receipt.rawLogs
    .filter((log) => log.address.toLowerCase() === emitter.toLowerCase() && log.topics[0] === topic)
    .map((log) => web3.eth.abi.decodeLog(abi.inputs, log.data, log.topics.slice(1)));
}

// A brand-new proxy of `StrategyArtifact` initialised for `vault`, for strategy migrations.
async function deployFreshStrategy(StrategyArtifact, vault, governance) {
  const implementation = await StrategyArtifact.new();
  const proxy = await StrategyProxy.new(implementation.address);
  const strategy = await StrategyArtifact.at(proxy.address);
  await strategy.initializeStrategy(addresses.Storage, vault.address, { from: governance });
  return strategy;
}

// Mines the next transaction at exactly `timestamp`, so offsets do not drift with test timing.
async function pinNextTimestamp(timestamp) {
  await hre.network.provider.send("evm_setNextBlockTimestamp", [Number(timestamp)]);
}

async function blockTimestamp(receipt) {
  return Number((await web3.eth.getBlock(receipt.receipt.blockNumber)).timestamp);
}


// ---- Making a Morpho vault refuse withdrawals on the fork ----

const MORPHO_BLUE = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const MARKET_MAPPING_SLOT = 3; // Morpho Blue storage: owner, feeRecipient, position, market

async function ethCall(to, signature, types, values, outType) {
  const data = web3.eth.abi.encodeFunctionSignature(signature) +
    (types.length ? web3.eth.abi.encodeParameters(types, values).slice(2) : "");
  return web3.eth.abi.decodeParameter(outType, await web3.eth.call({ to, data }));
}

// Leaves every withdraw-queue market of a MetaMorpho vault with no liquidity by writing
// `totalBorrowAssets = totalSupplyAssets` into Morpho Blue's storage (borrow shares kept). Each
// slot's old word is pushed onto `saved` before it is overwritten, so a caller can drain inside a
// `try` and hand the same array to `restoreSlots` in `finally`. Nothing writes to these markets
// while they are drained - every Morpho call in that window reverts - so the restore is exact.
async function drainWithdrawQueue(metaMorpho, saved) {
  const length = Number(await ethCall(metaMorpho, "withdrawQueueLength()", [], [], "uint256"));
  const mask = (1n << 128n) - 1n;
  for (let i = 0; i < length; i++) {
    const id = await ethCall(metaMorpho, "withdrawQueue(uint256)", ["uint256"], [i], "bytes32");
    const base = BigInt(web3.utils.soliditySha3({ type: "bytes32", v: id }, { type: "uint256", v: MARKET_MAPPING_SLOT }));
    const supplySlot = "0x" + base.toString(16).padStart(64, "0");
    const borrowSlot = "0x" + (base + 1n).toString(16).padStart(64, "0");
    const supplyWord = BigInt(await hre.network.provider.send("eth_getStorageAt", [MORPHO_BLUE, supplySlot, "latest"]));
    const borrowWord = await hre.network.provider.send("eth_getStorageAt", [MORPHO_BLUE, borrowSlot, "latest"]);
    saved.push([MORPHO_BLUE, borrowSlot, borrowWord]);
    const drained = (BigInt(borrowWord) & ~mask) | (supplyWord & mask);
    await hre.network.provider.send("hardhat_setStorageAt", [MORPHO_BLUE, borrowSlot, "0x" + drained.toString(16).padStart(64, "0")]);
  }
}

async function restoreSlots(saved) {
  while (saved.length > 0) {
    const [account, slot, word] = saved.pop();
    await hre.network.provider.send("hardhat_setStorageAt", [account, slot, word]);
  }
}

// Morpho Vault V2: its allocator can repoint the liquidity adapter with no timelock. Pointing it
// at nothing, with no idle assets in the vault, makes every withdrawal fail on the transfer.
async function setLiquidityAdapter(vaultV2, allocator, adapter, data) {
  const call = web3.eth.abi.encodeFunctionCall({
    name: "setLiquidityAdapterAndData", type: "function",
    inputs: [{ name: "newLiquidityAdapter", type: "address" }, { name: "newLiquidityData", type: "bytes" }],
  }, [adapter, data]);
  await web3.eth.sendTransaction({ from: allocator, to: vaultV2, data: call, gas: 1e6 });
}

async function liquidityAdapterOf(vaultV2) {
  return {
    adapter: await ethCall(vaultV2, "liquidityAdapter()", [], [], "address"),
    data: await ethCall(vaultV2, "liquidityData()", [], [], "bytes"),
  };
}

module.exports = {
  AUDIT_BLOCK,
  drainWithdrawQueue,
  restoreSlots,
  setLiquidityAdapter,
  liquidityAdapterOf,
  restoreFork,
  deployFreshStrategy,
  pinNextTimestamp,
  blockTimestamp,
  forkAt,
  fundEth,
  setTokenBalance,
  strategyState,
  upgradeInPlace,
  decodeEvents,
};

// In-place upgrade of a live vault's strategy, then a deposit / hard work / withdraw round trip
// and a full exit. Shared by the vaults whose only check is that the upgrade is a no-op for
// existing holders and that the ordinary path still works.
// `exitRightAfterHardWork`: run the exit in the block after a hard work, so a fee below the
// floor is still pending and the keep-back is exercised; otherwise the exit comes 600 s later
// and, on a large position, the fee has crossed the floor and is simply paid.
function roundTripSuite({ title, vaultAddress, underlyingAddress, StrategyArtifact, depositAmount, expectedFloor, exitRightAfterHardWork }) {
  const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
  const IVault = artifacts.require("IVault");
  const { depositVault } = require("../../utilities/hh-utils.js");
  const deposit = new BigNumber(depositAmount);

  describe(title, function() {
    let farmer, governance;
    let underlying, vault, controller, strategy;

    before(async function() {
      await forkAt(AUDIT_BLOCK);
      const accounts = await web3.eth.getAccounts();
      farmer = accounts[1];
      underlying = await IERC20.at(underlyingAddress);
      vault = await IVault.at(vaultAddress);
      controller = await IController.at(addresses.Controller);
      await setTokenBalance(underlying, farmer, deposit);
    });

    after(restoreFork);

    it("Upgrades in place without moving the share price", async function() {
      const liveStrategy = await StrategyArtifact.at(await vault.strategy());
      const before = await strategyState(vault, liveStrategy);
      console.log("before upgrade:", before);
      ({ strategy, governance } = await upgradeInPlace(vault, StrategyArtifact));
      const after = await strategyState(vault, strategy);
      console.log("after upgrade: ", after);
      assert.deepEqual(after, before, "the upgrade changed the strategy's state");
      console.log("fee floor:", new BigNumber(await strategy.feeFloor()).toFixed());
      Utils.assertBNEq(await strategy.feeFloor(), expectedFloor);
    });

    it("Deposit, hard work, withdraw", async function() {
      await depositVault(farmer, underlying, vault, deposit.toFixed());
      const shares = new BigNumber(await vault.balanceOf(farmer));
      const sharePrice0 = new BigNumber(await vault.getPricePerFullShare());

      let receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      console.log("hard work gas used:", receipt.receipt.gasUsed);
      // the deposit was taken by the Morpho vault, nothing deferred
      assert.equal(decodeEvents(receipt, strategy.address, StrategyArtifact, "SupplyDeferred").length, 0);
      Utils.assertBNGte(new BigNumber(await strategy.storedSupplied()), deposit.times(0.9));

      await Utils.waitHours(24);
      receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      console.log("hard work gas used after 24h:", receipt.receipt.gasUsed);
      const sharePrice1 = new BigNumber(await vault.getPricePerFullShare());
      console.log("share price:", sharePrice0.toFixed(), "->", sharePrice1.toFixed());
      Utils.assertBNGte(sharePrice1, sharePrice0);

      const balanceBefore = new BigNumber(await underlying.balanceOf(farmer));
      await vault.withdraw(shares.toFixed(), { from: farmer });
      const withdrawn = new BigNumber(await underlying.balanceOf(farmer)).minus(balanceBefore);
      console.log("farmer deposited", deposit.toFixed(), "withdrew", withdrawn.toFixed());
      Utils.assertBNGte(withdrawn, deposit.times(0.99999));
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
    });

    it(exitRightAfterHardWork
      ? "withdrawAll right after a hard work keeps back the sub-floor fee and nothing else"
      : "withdrawAll 600 s after a hard work hands the vault everything", async function() {
      await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      if (!exitRightAfterHardWork) {
        await Utils.waitTime(600);
      }
      const totalBefore = new BigNumber(await vault.underlyingBalanceWithInvestment());
      await vault.withdrawAll({ from: governance, gas: 15e6 });
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      const supplied = new BigNumber(await strategy.currentSupplied());
      const fee = new BigNumber(await strategy.pendingFee());
      console.log("after withdrawAll: idle", idle.toFixed(), "supplied", supplied.toFixed(), "pendingFee", fee.toFixed());
      if (exitRightAfterHardWork) {
        // the branch under test: a fee is pending and is kept back exactly once
        Utils.assertBNGt(fee, 0);
      }
      Utils.assertBNEq(supplied, 0);
      Utils.assertBNEq(idle, fee);
      Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), fee);
      Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
      // conservation: everything the vault was worth reached it, less at most the kept fee
      Utils.assertBNGte(new BigNumber(await vault.underlyingBalanceInVault()), totalBefore);

      // and the strategy invests again on the next hard work
      await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      Utils.assertBNGt(new BigNumber(await strategy.currentSupplied()), 0);
    });
  });
}

module.exports.roundTripSuite = roundTripSuite;
