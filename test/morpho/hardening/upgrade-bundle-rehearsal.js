// Rehearsal of a strategy upgrade bundle exactly as the governance Safe will run it.
//
// The bundle (scripts/bundles/*.js) lists live vaults and the implementation each strategy
// proxy moves to. This file
//   1. deploys those implementations on the fork - or takes the addresses already deployed on
//      mainnet - and has scripts/lib/strategy-upgrade-batch.js build the two Safe batches;
//   2. executes batch 1/2 (scheduleUpgrade) through the real Safe's execTransaction;
//   3. shows that upgrade() on its own changes nothing in any vault or strategy;
//   4. executes batch 2/2 (upgrade, then the stop-investing and hard-work follow-ups) through
//      the Safe and checks what each follow-up did - once with only the gas a wallet would
//      estimate, once with a generous limit, and compares the two;
//   5. runs a deposit, two keeper hard works and the depositor's exit on every vault.
//
// It pins its own fork block, so hardhat.config.js does not need editing:
//   npx hardhat test ./test/morpho/hardening/upgrade-bundle-rehearsal.js
// Before each real Safe execution, rehearse at the head of the chain with the deployed code:
//   FORK_BLOCK=latest BUNDLE_IMPLS=./safe-transactions/<bundle name>-implementations.json \
//     npx hardhat test ./test/morpho/hardening/upgrade-bundle-rehearsal.js
// UPGRADE_BUNDLE=<file> picks another bundle; FORK_URL=<rpc> forks another node.
//
// Developed and tested at blockNumber 26553048

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers, network } = hre;
const BigNumber = require("bignumber.js");
const addresses = require("../../test-config.js");
const { AUDIT_BLOCK, restoreFork, setTokenBalance } = require("./upgrade-utils.js");
const batchLib = require("../../../scripts/lib/strategy-upgrade-batch.js");

const bundle = require(
  process.env.UPGRADE_BUNDLE
    ? path.resolve(process.env.UPGRADE_BUNDLE)
    : "../../../scripts/bundles/2026-12-morpho-hardening.js"
);

const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
// Tokens whose balances cannot be written by storage slot are taken from a holder instead.
const WHALES = {
  "0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a": "0x080f646713bce0da8c08770d407818de47639cf5", // AUSD
};
// Since Fusaka (EIP-7825) one transaction can use at most 2^24 gas.
const TX_GAS_CAP = 16777216;

const SAFE_ABI = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function approveHash(bytes32 hashToApprove)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
];

const VAULT_ABI = [
  "function strategy() view returns (address)",
  "function governance() view returns (address)",
  "function controller() view returns (address)",
  "function underlying() view returns (address)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function getPricePerFullShare() view returns (uint256)",
  "function underlyingBalanceInVault() view returns (uint256)",
  "function underlyingBalanceWithInvestment() view returns (uint256)",
  "function vaultFractionToInvestNumerator() view returns (uint256)",
  "function vaultFractionToInvestDenominator() view returns (uint256)",
  "function deposit(uint256 amount)",
  "function withdraw(uint256 numberOfShares)",
];

const STRATEGY_ABI = [
  "function implementation() view returns (address)",
  "function nextImplementation() view returns (address)",
  "function nextImplementationTimestamp() view returns (uint256)",
  "function underlying() view returns (address)",
  "function vault() view returns (address)",
  "function morphoVault() view returns (address)",
  "function rewardToken() view returns (address)",
  "function strategist() view returns (address)",
  "function sell() view returns (bool)",
  "function pausedInvesting() view returns (bool)",
  "function pendingFee() view returns (uint256)",
  "function storedSupplied() view returns (uint256)",
  "function currentSupplied() view returns (uint256)",
  "function investedUnderlyingBalance() view returns (uint256)",
  "function feeFloor() view returns (uint256)",
  "event SupplyDeferred(uint256 amount)",
  "event FeeRedeemDeferred(uint256 amount)",
];

const CONTROLLER_ABI = [
  "function doHardWork(address _vault)",
  "function nextImplementationDelay() view returns (uint256)",
];

describe(`Upgrade bundle ${bundle.name}: rehearsal through the governance Safe`, function () {
  let accounts, governance, depositor;
  let vaults = []; // one entry per bundle item, see before()
  let batches;
  let readyToUpgrade; // snapshot: both batches built, batch 1 executed, delay waited out
  let executeAt; // block time both runs of batch 2/2 are mined at, so they accrue the same interest
  let onEstimate; // what batch 2/2 did when given only the estimated gas
  let onGenerousGas;
  let rolledOut = false;
  const strategyEvents = new ethers.utils.Interface(STRATEGY_ABI);

  const send = (method, params = []) => network.provider.send(method, params);
  const snapshot = () => send("evm_snapshot");
  const revertTo = id => send("evm_revert", [id]);
  const increaseTime = async seconds => { await send("evm_increaseTime", [seconds]); await send("evm_mine"); };
  const str = async promise => (await promise).toString();
  // a getter that may not exist on the live implementation reads as "n/a" rather than failing
  const orNA = promise => promise.then(v => v.toString(), () => "n/a");

  async function impersonate(address) {
    await send("hardhat_impersonateAccount", [address]);
    await send("hardhat_setBalance", [address, "0x56BC75E2D63100000"]); // 100 ETH for gas
    return ethers.provider.getSigner(address);
  }

  // Executes a batch the way the Safe does: enough owners approve the transaction hash and one
  // of them calls execTransaction (a direct call for one transaction, MultiSendCallOnly for
  // several). With safeTxGas and gasPrice at zero a failing inner call reverts it all (GS013).
  async function safeExecution(batch) {
    const safe = new ethers.Contract(governance, SAFE_ABI, ethers.provider);
    const threshold = (await safe.getThreshold()).toNumber();
    const owners = [...(await safe.getOwners())]
      .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
      .slice(0, threshold);
    const p = batchLib.safeExecParams(batch);
    const zero = ethers.constants.AddressZero;
    const hash = await safe.getTransactionHash(p.to, p.value, p.data, p.operation, 0, 0, 0, zero, zero, await safe.nonce());
    const executor = owners[0];
    for (const owner of owners) {
      const signer = await impersonate(owner);
      if (owner !== executor) await (await safe.connect(signer).approveHash(hash)).wait();
    }
    const signatures = ethers.utils.hexConcat(
      owners.map(o => ethers.utils.hexConcat([ethers.utils.hexZeroPad(o, 32), ethers.constants.HashZero, "0x01"]))
    );
    const connected = safe.connect(ethers.provider.getSigner(executor));
    const args = [p.to, p.value, p.data, p.operation, 0, 0, 0, zero, zero, signatures];
    return { safe: connected, args, threshold };
  }

  async function execBatchThroughSafe(batch, { gasLimit = 16000000, timestamp } = {}) {
    const { safe, args, threshold } = await safeExecution(batch);
    if (timestamp) await send("evm_setNextBlockTimestamp", [timestamp]);
    const tx = await safe.execTransaction(...args, { gasLimit });
    return { receipt: await tx.wait(), threshold };
  }

  // What a Safe execution left behind: every vault's state and the deferrals its strategy logged.
  async function outcome(receipt) {
    const out = [];
    for (const v of vaults) {
      out.push({ id: v.item.id, state: await readState(v), deferrals: deferrals(receipt, v.proxy) });
    }
    return out;
  }

  // Everything an upgrade must leave exactly as it found it.
  async function readState(v) {
    const state = {
      sharePrice: await orNA(v.vault.getPricePerFullShare()),
      totalValue: await orNA(v.vault.underlyingBalanceWithInvestment()),
      vaultIdle: await str(v.vault.underlyingBalanceInVault()),
      vaultTotalSupply: await str(v.vault.totalSupply()),
      vaultStrategy: await v.vault.strategy(),
      fraction: `${await str(v.vault.vaultFractionToInvestNumerator())}/${await str(v.vault.vaultFractionToInvestDenominator())}`,
      strategyIdle: (await v.underlying.balanceOf(v.proxy)).toString(),
      morphoShares: (await v.morphoShares.balanceOf(v.proxy)).toString(),
    };
    for (const key of ["underlying", "vault", "morphoVault", "rewardToken", "strategist", "sell", "pausedInvesting", "pendingFee", "storedSupplied", "investedUnderlyingBalance"]) {
      state[key] = await orNA(v.strategy[key]());
    }
    // Sequential slots hold the Initializable flags and the rewardTokens array; everything else
    // lives in hashed slots that the getters above read.
    state.slots = [];
    for (let i = 0; i < 32; i++) {
      state.slots.push(await ethers.provider.getStorageAt(v.proxy, i));
    }
    return state;
  }

  function deferrals(receipt, proxy) {
    const out = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== proxy.toLowerCase()) continue;
      try {
        const parsed = strategyEvents.parseLog(log);
        out.push(`${parsed.name}(${parsed.args.amount.toString()})`);
      } catch (e) { /* another event of the strategy */ }
    }
    return out;
  }

  async function liveHardWorkReverts(v) {
    const controller = new ethers.Contract(v.controller, CONTROLLER_ABI, ethers.provider);
    return controller.callStatic.doHardWork(v.item.vault, { from: governance, gasLimit: 15000000 }).then(() => false, () => true);
  }

  async function fund(v, amount) {
    try {
      await setTokenBalance(v.underlying, depositor, amount);
    } catch (e) {
      const whale = WHALES[ethers.utils.getAddress(v.underlying.address)];
      if (!whale) throw new Error(`cannot fund the depositor with ${v.underlying.address}: add a holder to WHALES`);
      await impersonate(whale);
      await v.underlying.transfer(depositor, amount, { from: whale });
    }
  }

  function depositAmount(v) {
    if (v.decimals === 8) return "1000000"; // 0.01 WBTC
    if (v.underlying.address.toLowerCase() === WETH.toLowerCase()) return "1000000000000000000"; // 1 WETH
    return new BigNumber(1000).times(new BigNumber(10).pow(v.decimals)).toFixed(); // 1000 of a dollar token
  }

  before(async function () {
    const forkBlock = process.env.FORK_BLOCK || AUDIT_BLOCK;
    const forking = { jsonRpcUrl: process.env.FORK_URL || hre.config.networks.hardhat.forking.url };
    if (forkBlock === "latest") {
      // Resolved here rather than left to hardhat, which would fork some blocks behind the head
      // and so miss an implementation that was deployed a moment ago.
      const head = await new ethers.providers.JsonRpcProvider(forking.jsonRpcUrl).getBlockNumber();
      forking.blockNumber = process.env.FORK_URL ? head : head - 2;
    } else {
      forking.blockNumber = Number(forkBlock);
    }
    await send("hardhat_reset", [{ forking }]);
    console.log("      fork block:", await web3.eth.getBlockNumber());

    accounts = await web3.eth.getAccounts();
    depositor = accounts[3];

    for (const item of bundle.items) {
      const vault = new ethers.Contract(item.vault, VAULT_ABI, ethers.provider);
      const proxy = await vault.strategy();
      const strategy = new ethers.Contract(proxy, STRATEGY_ABI, ethers.provider);
      vaults.push({
        item,
        vault,
        proxy,
        strategy,
        controller: await vault.controller(),
        underlying: await IERC20.at(await vault.underlying()),
        morphoShares: await IERC20.at(await strategy.morphoVault()),
        decimals: await vault.decimals(),
        liveImpl: await strategy.implementation(),
      });
    }
    governance = await vaults[0].vault.governance();
    assert.equal(governance.toLowerCase(), addresses.Governance.toLowerCase(), "unexpected governance");
    await impersonate(governance);
  });

  after(restoreFork);

  it("builds the two Safe batches from the bundle", async function () {
    const deployed = process.env.BUNDLE_IMPLS ? JSON.parse(fs.readFileSync(path.resolve(process.env.BUNDLE_IMPLS))) : null;
    const items = [];
    let deployGas = 0;
    for (const v of vaults) {
      const artifact = await hre.artifacts.readArtifact(v.item.implName);
      let newImpl;
      if (deployed) {
        assert.isOk(deployed[v.item.implName], `no deployed address for ${v.item.implName} in BUNDLE_IMPLS`);
        newImpl = ethers.utils.getAddress(deployed[v.item.implName]);
      } else {
        const instance = await artifacts.require(v.item.implName).new({ from: accounts[0] });
        newImpl = ethers.utils.getAddress(instance.address);
        deployGas += (await web3.eth.getTransactionReceipt(instance.transactionHash)).gasUsed;
      }
      v.newImpl = newImpl;
      items.push({ ...v.item, newImpl, artifact });
    }
    console.log(deployed
      ? `      using the ${items.length} implementations in ${process.env.BUNDLE_IMPLS}`
      : `      ${items.length} implementations deployed on the fork, ${deployGas} gas in total`);

    batches = await batchLib.buildUpgradeBatches({
      provider: ethers.provider,
      items,
      name: `${bundle.name} (rehearsal)`,
      expectedSafe: addresses.Governance,
      createdAt: 0,
    });

    const flagged = flag => bundle.items.filter(i => i[flag]).length;
    assert.equal(batches.schedule.transactions.length, items.length);
    assert.equal(batches.upgrade.transactions.length, items.length + 2 * flagged("stopInvesting") + flagged("hardWork"));
    assert.equal(batches.schedule.meta.createdFromSafeAddress.toLowerCase(), governance.toLowerCase());
    // every upgrade() comes before the first follow-up
    const names = batches.upgrade.transactions.map(tx => tx.contractMethod.name);
    assert.deepEqual(names.slice(0, items.length), items.map(() => "upgrade"));
    assert.isFalse(names.slice(items.length).includes("upgrade"));

    for (const v of vaults) {
      const row = batches.report.find(r => r.vault.toLowerCase() === v.item.vault.toLowerCase());
      assert.equal(row.strategyProxy.toLowerCase(), v.proxy.toLowerCase());
      v.liveHardWorkReverts = await liveHardWorkReverts(v);
      console.log(
        `      ${v.item.id.padEnd(17)} ${v.proxy} -> ${row.newImpl} (${row.codeMatch})` +
        ` invest ${row.vaultFractionToInvest}, live hard work ${v.liveHardWorkReverts ? "REVERTS" : "ok"}` +
        `${v.item.hardWork ? ", +hardWork" : ""}${v.item.stopInvesting ? ", +stopInvesting" : ""}`
      );
    }
    // A vault whose hard work fails today has stale books, and the upgrade is what lets the next
    // hard work through: that hard work belongs in the same transaction as the upgrade.
    const unflagged = vaults.filter(v => v.liveHardWorkReverts && !v.item.hardWork).map(v => v.item.id);
    assert.deepEqual(unflagged, [], "live hard work reverts on vaults the bundle does not flag `hardWork`");
  });

  it("batch 1/2: the Safe schedules every upgrade, and batch 2/2 cannot run before the delay", async function () {
    assert.isOk(batches, "the batches were not built");
    // only governance can schedule
    const first = batches.schedule.transactions[0];
    let strangerScheduled = true;
    try {
      await web3.eth.sendTransaction({ from: accounts[2], to: first.to, data: batchLib.encodeBatchTx(first), gas: 3000000 });
    } catch (e) { strangerScheduled = false; }
    assert.isFalse(strangerScheduled, "a stranger scheduled an upgrade");

    const scheduled = await execBatchThroughSafe(batches.schedule);
    console.log(`      batch 1/2 executed by the Safe (${scheduled.threshold} owner approvals), gas ${scheduled.receipt.gasUsed.toString()}`);
    const now = (await web3.eth.getBlock("latest")).timestamp;
    for (const v of vaults) {
      assert.equal((await v.strategy.nextImplementation()).toLowerCase(), v.newImpl.toLowerCase(), `${v.item.id}: not scheduled`);
      assert.equal((await v.strategy.nextImplementationTimestamp()).toNumber() - now, batches.delaySeconds, `${v.item.id}: delay is not the controller's`);
    }

    let early = true;
    try { await execBatchThroughSafe(batches.upgrade); } catch (e) { early = false; }
    assert.isFalse(early, "batch 2/2 went through before the delay");
    for (const v of vaults) {
      assert.equal((await v.strategy.implementation()).toLowerCase(), v.liveImpl.toLowerCase(), `${v.item.id}: upgraded early`);
    }

    await increaseTime(batches.delaySeconds + 60);
    readyToUpgrade = await snapshot();
  });

  it("upgrade() on its own changes nothing in any vault or strategy", async function () {
    assert.isOk(readyToUpgrade, "batch 1/2 did not complete");
    const before = [];
    for (const v of vaults) before.push(await readState(v));

    const upgradesOnly = batchLib.makeBatch({
      name: "upgrade only",
      description: "",
      safe: governance,
      transactions: batches.upgrade.transactions.filter(tx => tx.contractMethod.name === "upgrade"),
      createdAt: 0,
    });
    const executed = await execBatchThroughSafe(upgradesOnly);
    console.log(`      ${upgradesOnly.transactions.length} upgrade() calls, gas ${executed.receipt.gasUsed.toString()}`);

    for (let i = 0; i < vaults.length; i++) {
      const v = vaults[i];
      assert.equal((await v.strategy.implementation()).toLowerCase(), v.newImpl.toLowerCase(), `${v.item.id}: implementation not switched`);
      assert.equal(await v.strategy.nextImplementation(), ethers.constants.AddressZero, `${v.item.id}: schedule not cleared`);
      assert.deepEqual(await readState(v), before[i], `${v.item.id}: state changed across the upgrade`);
    }
    await revertTo(readyToUpgrade);
    readyToUpgrade = await snapshot();
  });

  it("batch 2/2: the Safe upgrades every proxy and runs the follow-ups in the same transaction", async function () {
    assert.isOk(readyToUpgrade, "batch 1/2 did not complete");
    for (const v of vaults) v.before = await readState(v);
    executeAt = (await web3.eth.getBlock("latest")).timestamp + 3600;

    // First with exactly the gas limit a wallet would propose. The estimate is the least gas the
    // whole transaction completes with - which can still leave a call the strategy wraps in
    // try/catch (a deposit, a fee redemption) short of gas, so that it is skipped.
    const prepared = await safeExecution(batches.upgrade);
    await send("evm_setNextBlockTimestamp", [executeAt]);
    const estimate = (await prepared.safe.estimateGas.execTransaction(...prepared.args)).toNumber();
    try {
      const receipt = await (await prepared.safe.execTransaction(...prepared.args, { gasLimit: estimate })).wait();
      onEstimate = { estimate, outcome: await outcome(receipt) };
    } catch (e) {
      onEstimate = { estimate, outcome: "reverted" };
    }
    await revertTo(readyToUpgrade);
    readyToUpgrade = await snapshot();

    // Then for real, with a generous limit.
    const executed = await execBatchThroughSafe(batches.upgrade, { timestamp: executeAt });
    const gasUsed = executed.receipt.gasUsed.toNumber();
    onGenerousGas = await outcome(executed.receipt);
    const recommended = Math.min(Math.max(2 * gasUsed, Math.ceil(1.5 * estimate)), 16000000);
    console.log(`      batch 2/2 executed by the Safe: ${batches.upgrade.transactions.length} calls, gas used ${gasUsed}, node estimate ${estimate}`);
    console.log(`      execute it on mainnet with an explicit gas limit of ${recommended}`);
    assert.isBelow(gasUsed * 2, TX_GAS_CAP, "batch 2/2 needs splitting: twice its gas does not fit under the per-transaction cap");

    for (let i = 0; i < vaults.length; i++) {
      const v = vaults[i];
      const id = v.item.id;
      const after = onGenerousGas[i].state;
      assert.equal((await v.strategy.implementation()).toLowerCase(), v.newImpl.toLowerCase(), `${id}: implementation not switched`);
      assert.equal(await v.strategy.nextImplementation(), ethers.constants.AddressZero, `${id}: schedule not cleared`);
      assert.equal((await v.strategy.nextImplementationTimestamp()).toString(), "0");
      assert.equal(after.vaultTotalSupply, v.before.vaultTotalSupply, `${id}: vault shares changed`);

      if (!v.item.hardWork && !v.item.stopInvesting) {
        assert.deepEqual(after, v.before, `${id}: state changed although the bundle asks for no follow-up`);
        continue;
      }
      if (v.item.stopInvesting) {
        assert.equal(after.fraction.split("/")[0], "0", `${id}: the vault still sends funds to the strategy`);
        assert.equal(after.pausedInvesting, "true", `${id}: investing is not paused`);
        // nothing new went into the Morpho vault
        assert.isTrue(new BigNumber(after.morphoShares).lte(v.before.morphoShares), `${id}: supplied to a vault that cannot pay out`);
      }
      if (v.item.hardWork) {
        const events = onGenerousGas[i].deferrals;
        const drop = new BigNumber(after.sharePrice).lt(v.before.sharePrice);
        console.log(
          `      ${id.padEnd(17)} share price ${v.before.sharePrice} -> ${after.sharePrice}, stored ${v.before.storedSupplied} -> ${after.storedSupplied},` +
          ` pendingFee ${v.before.pendingFee} -> ${after.pendingFee}${events.length ? ", " + events.join(" ") : ""}`
        );
        assert.notEqual(after.sharePrice, "n/a", `${id}: share price unreadable after the hard work`);
        if (v.item.reprices) {
          assert.isTrue(drop, `${id}: expected the first hard work to mark the share price down`);
        } else {
          assert.isFalse(drop, `${id}: the first hard work marked the share price down - flag it \`reprices\` if that is expected`);
        }
      }
    }
    rolledOut = true;
  });

  it("batch 2/2 ends the same way when it is given only the estimated gas", async function () {
    if (!rolledOut) this.skip(); // batch 2/2 did not complete
    // If this fails, the wallet's gas estimate is not enough: with it, a strategy skipped a call
    // it would have made. Nothing is lost by that, but the follow-ups did less than rehearsed.
    // Execute batch 2/2 with the explicit gas limit printed above.
    assert.notEqual(onEstimate.outcome, "reverted", `batch 2/2 reverts with the estimated gas limit of ${onEstimate.estimate}`);
    for (let i = 0; i < vaults.length; i++) {
      assert.deepEqual(onEstimate.outcome[i], onGenerousGas[i], `${vaults[i].item.id}: the estimated gas limit changes what batch 2/2 does`);
    }
  });

  for (const item of bundle.items) {
    it(`after the rollout, ${item.id}: deposit, two hard works, the depositor's exit`, async function () {
      if (!rolledOut) this.skip(); // batch 2/2 did not complete
      const v = vaults.find(x => x.item === item);
      const id = await snapshot();
      try {
        const controller = new ethers.Contract(v.controller, CONTROLLER_ABI, ethers.provider.getSigner(governance));
        const farmer = ethers.provider.getSigner(depositor);
        const amount = depositAmount(v);
        await fund(v, amount);
        await v.underlying.approve(item.vault, amount, { from: depositor });
        const sharesBefore = await v.vault.balanceOf(depositor);
        await (await v.vault.connect(farmer).deposit(amount)).wait();
        const shares = (await v.vault.balanceOf(depositor)).sub(sharesBefore);
        const morphoSharesBefore = new BigNumber((await v.morphoShares.balanceOf(v.proxy)).toString());

        const notes = [];
        let price = new BigNumber(await str(v.vault.getPricePerFullShare()));
        for (const wait of [0, 24 * 3600]) {
          if (wait) await increaseTime(wait);
          const receipt = await (await controller.doHardWork(item.vault, { gasLimit: 15000000 })).wait();
          const next = new BigNumber(await str(v.vault.getPricePerFullShare()));
          notes.push(`hard work gas ${receipt.gasUsed.toString()}${deferrals(receipt, v.proxy).map(e => " " + e).join("")}`);
          assert.isTrue(next.gte(price), `${item.id}: share price fell on a hard work`);
          price = next;
        }
        const morphoSharesAfter = new BigNumber((await v.morphoShares.balanceOf(v.proxy)).toString());

        const balanceBefore = new BigNumber((await v.underlying.balanceOf(depositor)).toString());
        const tolerance = new BigNumber(amount).times(1e-6).plus(2);
        if (item.stopInvesting) {
          // The Morpho vault cannot pay out: the deposit must not have gone into it, and it is
          // the vault's own balance that has to cover the depositor.
          assert.isTrue(morphoSharesAfter.lte(morphoSharesBefore), `${item.id}: a deposit was supplied to a vault that cannot pay out`);
          assert.isTrue(new BigNumber(await str(v.vault.underlyingBalanceInVault())).gte(amount), `${item.id}: the deposit left the vault`);
          let exit = "ok";
          try {
            await (await v.vault.connect(farmer).withdraw(shares, { gasLimit: 15000000 })).wait();
          } catch (e) {
            // the claim outgrew the vault's balance by interest that is stuck in the Morpho vault
            exit = "reverts for all shares";
            const part = shares.mul(999).div(1000);
            await (await v.vault.connect(farmer).withdraw(part, { gasLimit: 15000000 })).wait();
          }
          const got = new BigNumber((await v.underlying.balanceOf(depositor)).toString()).minus(balanceBefore);
          notes.push(`exit ${exit}, got ${got.toFixed()} of ${amount}`);
          assert.isTrue(got.gte(new BigNumber(amount).times(0.998)), `${item.id}: the depositor got back less than 99.8%`);
        } else {
          await (await v.vault.connect(farmer).withdraw(shares, { gasLimit: 15000000 })).wait();
          const got = new BigNumber((await v.underlying.balanceOf(depositor)).toString()).minus(balanceBefore);
          notes.push(`got ${got.toFixed()} of ${amount}`);
          assert.isTrue(got.plus(tolerance).gte(amount), `${item.id}: the depositor got back less than they put in`);
        }
        console.log(`      ${notes.join(" | ")}`);
      } finally {
        await revertTo(id);
      }
    });
  }
});
