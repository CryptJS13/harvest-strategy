// Rehearsal of a strategy upgrade bundle exactly as the governance Safe will run it.
//
// The bundle (scripts/bundles/*.js) lists live vaults and the implementation each strategy
// proxy moves to. This file
//   1. deploys those implementations on the fork - or takes the addresses already deployed on
//      mainnet - and has scripts/lib/strategy-upgrade-batch.js build the two Safe batches. With
//      deployed addresses it then loads the batch files written by script 11, checks they are
//      those same batches, and it is the files that get executed;
//   2. executes batch 1/2 (scheduleUpgrade) through the real Safe's execTransaction - unless
//      it is already on chain, in which case what is scheduled there must be what the bundle
//      expects, and batch 2/2 is rehearsed against that real schedule;
//   3. shows that upgrade() on its own changes nothing in any vault or strategy;
//   4. executes batch 2/2 (upgrade, then the stop-investing and hard-work follow-ups) through
//      the Safe and checks what each follow-up did - once with only the gas a wallet would
//      estimate, once with a generous limit, and compares the two;
//   5. runs a deposit, two keeper hard works and the depositor's exit on every vault.
//
// It pins its own fork block, so hardhat.config.js does not need editing:
//   npx hardhat test ./test/morpho/hardening/upgrade-bundle-rehearsal.js
// Before each real Safe execution, rehearse at the head of the chain with the deployed code and
// the batch files (looked for next to BUNDLE_IMPLS, or in BUNDLE_BATCH_DIR):
//   FORK_BLOCK=latest BUNDLE_IMPLS=./safe-transactions/<bundle name>-implementations.json \
//     npx hardhat test ./test/morpho/hardening/upgrade-bundle-rehearsal.js
// UPGRADE_BUNDLE=<file> picks another bundle; FORK_URL=<rpc> forks another node.
// BUNDLE_RESCHEDULE=1: another implementation is scheduled on chain and batch 1/2 is about to be
// executed (again) to replace it - without it, that state fails the rehearsal.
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
  "function availableToInvestOut() view returns (uint256)",
  "function deposit(uint256 amount)",
  "function withdraw(uint256 numberOfShares)",
  "function withdrawAll()",
];

const STRATEGY_ABI = [
  "function implementation() view returns (address)",
  "function nextImplementation() view returns (address)",
  "function nextImplementationTimestamp() view returns (uint256)",
  "function governance() view returns (address)",
  "function controller() view returns (address)",
  "function underlying() view returns (address)",
  "function vault() view returns (address)",
  "function morphoVault() view returns (address)",
  "function rewardToken() view returns (address)",
  "function rewardTokens(uint256) view returns (address)",
  "function strategist() view returns (address)",
  "function sell() view returns (bool)",
  "function pausedInvesting() view returns (bool)",
  "function pendingFee() view returns (uint256)",
  "function storedSupplied() view returns (uint256)",
  "function currentSupplied() view returns (uint256)",
  "function investedUnderlyingBalance() view returns (uint256)",
  "function feeFloor() view returns (uint256)",
  "function withdrawToVault(uint256 amount)",
  "event SupplyDeferred(uint256 amount)",
  "event FeeRedeemDeferred(uint256 amount)",
];

const CONTROLLER_ABI = [
  "function doHardWork(address _vault)",
  "function nextImplementationDelay() view returns (uint256)",
];

// The batch files script 11 wrote for the implementations in `implsFile`. Off mainnet script 12
// adds the network to the implementations file's name, and script 11 marks its files as a dry run.
function batchFilesFor(implsFile) {
  const dir = process.env.BUNDLE_BATCH_DIR ? path.resolve(process.env.BUNDLE_BATCH_DIR) : path.dirname(implsFile);
  const suffix = path.basename(implsFile).endsWith("-implementations.json") ? ".json" : ".dryrun.json";
  return {
    schedule: path.join(dir, `${bundle.name}-1-schedule${suffix}`),
    upgrade: path.join(dir, `${bundle.name}-2-upgrade${suffix}`),
  };
}

describe(`Upgrade bundle ${bundle.name}: rehearsal through the governance Safe`, function () {
  let accounts, governance, depositor;
  let vaults = []; // one entry per bundle item, see before()
  let batches;
  let readyToUpgrade; // snapshot: both batches built, batch 1 on chain, delay waited out
  let executeAt; // block time both runs of batch 2/2 are mined at, so they accrue the same interest
  let onEstimate; // what batch 2/2 did when given only the estimated gas
  let onGenerousGas;
  let rolledOut = false;
  const implsFile = process.env.BUNDLE_IMPLS ? path.resolve(process.env.BUNDLE_IMPLS) : null;
  const strategyEvents = new ethers.utils.Interface(STRATEGY_ABI);

  const send = (method, params = []) => network.provider.send(method, params);
  const snapshot = () => send("evm_snapshot");
  const revertTo = id => send("evm_revert", [id]);
  const increaseTime = async seconds => { await send("evm_increaseTime", [seconds]); await send("evm_mine"); };
  const latestTime = async () => Number((await web3.eth.getBlock("latest")).timestamp);
  const str = async promise => (await promise).toString();
  // a getter that reverts reads as "n/a" rather than failing the whole read
  const orNA = promise => promise.then(v => v.toString(), () => "n/a");
  const errorText = e => [e.message, e.reason, e.error && e.error.message].filter(Boolean).join(" | ");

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

  // What an upgrade must leave exactly as it found it, read through whichever implementation
  // the proxy runs at the time: the vault's and the strategy's accounting, the strategy's
  // configuration, and its balances. (The time-dependent `currentSupplied` is left out.)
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
    for (const key of ["governance", "controller", "underlying", "vault", "morphoVault", "rewardToken", "strategist", "sell", "pausedInvesting", "pendingFee", "storedSupplied", "investedUnderlyingBalance"]) {
      state[key] = await orNA(v.strategy[key]());
    }
    state.rewardTokens = [];
    for (let i = 0; i < 16; i++) {
      const token = await orNA(v.strategy.rewardTokens(i));
      if (token === "n/a") break;
      state.rewardTokens.push(token);
    }
    // the sequential slots, raw: the Initializable flags and what the bases declare in order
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

  // Sends the transaction for real and takes it back: a revert with no reason looks like a
  // success to an eth_call made through ethers.
  async function reverts(sendTx) {
    const id = await snapshot();
    try {
      await (await sendTx()).wait();
      return false;
    } catch (e) {
      return true;
    } finally {
      await revertTo(id);
    }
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
      const head = await new ethers.providers.JsonRpcProvider(forking.jsonRpcUrl).getBlockNumber()
        .catch(e => { throw new Error(batchLib.redactUrls(e.message)); });
      forking.blockNumber = process.env.FORK_URL ? head : head - 2;
    } else {
      forking.blockNumber = Number(forkBlock);
    }
    await send("hardhat_reset", [{ forking }]);
    console.log("      fork block:", await web3.eth.getBlockNumber());
    // Until a block has been mined locally, "latest" is the forked block and a call on it runs
    // with the forked chain's id, while transactions run with hardhat's. The hash a Safe owner
    // approves depends on the chain id, so it has to be read and executed on the same side.
    await send("evm_mine");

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
    const deployed = implsFile ? JSON.parse(fs.readFileSync(implsFile)) : null;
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
      ? `      using the ${items.length} implementations in ${implsFile}`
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

    if (implsFile) {
      // The files the Safe will be given must be these batches; from here on it is the files
      // that are executed.
      const files = batchFilesFor(implsFile);
      for (const [which, file] of Object.entries(files)) {
        assert.isTrue(fs.existsSync(file), `${file} not found: write the batches with scripts/11-safe-batch-strategy-upgrade.js first`);
        const loaded = JSON.parse(fs.readFileSync(file));
        assert.equal(batchLib.calculateChecksum(loaded), loaded.meta.checksum, `${file}: checksum does not match the content`);
        assert.equal(loaded.chainId, "1", `${file}: not a mainnet batch`);
        assert.equal(loaded.meta.createdFromSafeAddress.toLowerCase(), governance.toLowerCase(), `${file}: made for another Safe`);
        assert.deepEqual(loaded.transactions, batches[which].transactions, `${file} is not what the bundle and BUNDLE_IMPLS produce now: write it again with script 11`);
        batches[which] = loaded;
        console.log(`      executing ${file}`);
      }
    }

    const governanceSigner = ethers.provider.getSigner(governance);
    for (const v of vaults) {
      const row = batches.report.find(r => r.vault.toLowerCase() === v.item.vault.toLowerCase());
      assert.equal(row.strategyProxy.toLowerCase(), v.proxy.toLowerCase());
      const controller = new ethers.Contract(v.controller, CONTROLLER_ABI, governanceSigner);
      v.liveHardWorkReverts = await reverts(() => controller.doHardWork(v.item.vault, { gasLimit: 15000000 }));
      // Can the strategy get out of its Morpho vault - all of it, and failing that, 1% of it? A
      // lending market at high utilization refuses the first for a while and is no cause for
      // alarm; one that refuses the second is not paying out.
      v.liveExitReverts = await reverts(() => v.vault.connect(governanceSigner).withdrawAll({ gasLimit: 15000000 }));
      v.livePayoutReverts = false;
      if (v.liveExitReverts) {
        // on top of what the strategy holds idle, so that the Morpho vault has to pay something
        const onePercent = (await v.strategy.currentSupplied()).div(100);
        const idle = (await v.underlying.balanceOf(v.proxy)).toString();
        v.livePayoutReverts = !onePercent.isZero() &&
          await reverts(() => v.strategy.connect(governanceSigner).withdrawToVault(onePercent.add(idle), { gasLimit: 15000000 }));
      }
      const exit = !v.liveExitReverts ? "ok" : v.livePayoutReverts ? "REVERTS, as does withdrawing 1%" : "REVERTS (1% can be withdrawn)";
      console.log(
        `      ${v.item.id.padEnd(17)} ${v.proxy} -> ${row.newImpl} (${row.codeMatch}) invest ${row.vaultFractionToInvest},` +
        ` live hard work ${v.liveHardWorkReverts ? "REVERTS" : "ok"}, live withdrawAll ${exit}` +
        `${v.item.hardWork ? ", +hardWork" : ""}${v.item.stopInvesting ? ", +stopInvesting" : ""}`
      );
      if (v.item.stopInvesting && !v.livePayoutReverts) {
        console.log(`      NOTE ${v.item.id}: its Morpho vault pays out again, at least in part - stopInvesting may no longer be wanted`);
      } else if (v.liveExitReverts && !v.item.stopInvesting) {
        console.log(`      NOTE ${v.item.id}: its Morpho vault cannot pay the whole position out right now`);
      }
    }
    // A vault whose hard work fails today has stale books, and the upgrade is what lets the next
    // hard work through: that hard work belongs in the same transaction as the upgrade.
    const noHardWork = vaults.filter(v => v.liveHardWorkReverts && !v.item.hardWork).map(v => v.item.id);
    assert.deepEqual(noHardWork, [], "live hard work reverts on vaults the bundle does not flag `hardWork`");
    // A strategy whose Morpho vault is not paying out must not be sent more.
    const stillInvesting = vaults.filter(v => v.livePayoutReverts && !v.item.stopInvesting).map(v => v.item.id);
    assert.deepEqual(stillInvesting, [], "the Morpho vault pays out nothing, not even 1% of the position, on vaults the bundle does not flag `stopInvesting`");
  });

  it("batch 1/2: the Safe schedules every upgrade, and batch 2/2 cannot run before the delay", async function () {
    assert.isOk(batches, "the batches were not built");

    // What is scheduled on chain already? upgrade() takes no argument: it moves a proxy to
    // whatever is scheduled, so with deployed implementations that must be the bundle's.
    let onChain = 0;
    for (const v of vaults) {
      const pending = await v.strategy.nextImplementation();
      if (pending === ethers.constants.AddressZero) continue;
      if (pending.toLowerCase() === v.newImpl.toLowerCase()) {
        onChain++;
      } else if (implsFile && !process.env.BUNDLE_RESCHEDULE) {
        assert.fail(
          `${v.item.id}: ${pending} is scheduled on chain, the bundle expects ${v.newImpl}. ` +
          "Batch 2/2 would upgrade to what is scheduled. If batch 1/2 is about to be executed to replace it, set BUNDLE_RESCHEDULE=1."
        );
      } else if (implsFile) {
        console.log(
          `      WARNING ${v.item.id}: ${pending} is scheduled on chain, not ${v.newImpl}. BUNDLE_RESCHEDULE is set, so this run ` +
          "executes batch 1/2 over it - it says nothing about a batch 2/2 executed without batch 1/2 first."
        );
      } else {
        console.log(`      NOTE ${v.item.id}: ${pending} is scheduled on chain; this run schedules its own fork deployment over it`);
      }
    }

    let readyAt;
    if (onChain === vaults.length) {
      readyAt = 0;
      for (const v of vaults) readyAt = Math.max(readyAt, (await v.strategy.nextImplementationTimestamp()).toNumber());
      console.log(`      batch 1/2 is already on chain for all ${onChain} proxies: rehearsing batch 2/2 against that schedule (upgradeable after ${readyAt})`);
    } else {
      // only governance can schedule
      const first = batches.schedule.transactions[0];
      let stranger = "scheduled";
      try {
        await web3.eth.sendTransaction({ from: accounts[2], to: first.to, data: batchLib.encodeBatchTx(first), gas: 3000000 });
      } catch (e) { stranger = errorText(e); }
      assert.isTrue(stranger.includes("Not governance"), `a stranger's scheduleUpgrade did not fail on the governance check: ${stranger.slice(0, 300)}`);

      const scheduled = await execBatchThroughSafe(batches.schedule);
      console.log(`      batch 1/2 executed by the Safe (${scheduled.threshold} owner approvals), gas ${scheduled.receipt.gasUsed.toString()}`);
      const now = await latestTime();
      readyAt = now + batches.delaySeconds;
      for (const v of vaults) {
        assert.equal((await v.strategy.nextImplementation()).toLowerCase(), v.newImpl.toLowerCase(), `${v.item.id}: not scheduled`);
        assert.equal((await v.strategy.nextImplementationTimestamp()).toNumber(), readyAt, `${v.item.id}: delay is not the controller's`);
      }
    }

    if ((await latestTime()) < readyAt) {
      let early = "executed";
      try { await execBatchThroughSafe(batches.upgrade); } catch (e) { early = errorText(e); }
      assert.isTrue(early.includes("GS013"), `batch 2/2 before the delay did not fail inside the Safe: ${early.slice(0, 300)}`);
      for (const v of vaults) {
        assert.equal((await v.strategy.implementation()).toLowerCase(), v.liveImpl.toLowerCase(), `${v.item.id}: upgraded early`);
      }
      await increaseTime(readyAt - (await latestTime()) + 60);
    } else {
      console.log("      the delay has already passed on chain");
    }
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
    executeAt = (await latestTime()) + 3600;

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
    console.log(`      execute it on mainnet with an explicit gas limit of ${recommended} (safeTxGas left at 0)`);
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
        assert.isTrue(new BigNumber(after.sharePrice).gt(0), `${id}: share price is zero after the hard work`);
        if (events.some(e => e.startsWith("FeeRedeemDeferred"))) {
          // the Morpho vault refused the fee: the hard work rolls its accrual back and books nothing
          assert.equal(after.storedSupplied, v.before.storedSupplied, `${id}: a refused hard work moved the books`);
          assert.equal(after.pendingFee, v.before.pendingFee, `${id}: a refused hard work left a fee accrued`);
        } else {
          // a completed hard work books exactly what the Morpho vault says the position is worth
          assert.equal(after.storedSupplied, await str(v.strategy.currentSupplied()), `${id}: the books do not match the Morpho position after the hard work`);
        }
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
        const morphoShares = async () => new BigNumber((await v.morphoShares.balanceOf(v.proxy)).toString());
        const amount = depositAmount(v);
        await fund(v, amount);
        await v.underlying.approve(item.vault, amount, { from: depositor });
        const sharesBefore = await v.vault.balanceOf(depositor);
        await (await v.vault.connect(farmer).deposit(amount)).wait();
        const shares = (await v.vault.balanceOf(depositor)).sub(sharesBefore);
        const suppliedBefore = await morphoShares();
        // what the first hard work will offer the Morpho vault: the part of the deposit the
        // vault does not keep as its buffer, plus whatever the strategy already holds idle
        const offered = new BigNumber(await str(v.vault.availableToInvestOut()))
          .plus((await v.underlying.balanceOf(v.proxy)).toString());

        const notes = [];
        let price = new BigNumber(await str(v.vault.getPricePerFullShare()));
        for (const wait of [0, 24 * 3600]) {
          if (wait) await increaseTime(wait);
          const receipt = await (await controller.doHardWork(item.vault, { gasLimit: 15000000 })).wait();
          const events = deferrals(receipt, v.proxy);
          const next = new BigNumber(await str(v.vault.getPricePerFullShare()));
          notes.push(`hard work gas ${receipt.gasUsed.toString()}${events.map(e => " " + e).join("")}`);
          assert.isTrue(next.gte(price), `${item.id}: share price fell on a hard work`);
          price = next;

          if (wait) continue;
          // where did the deposit go on the first hard work?
          const supplied = await morphoShares();
          const deferred = events.some(e => e.startsWith("SupplyDeferred"));
          if (item.stopInvesting) {
            // The Morpho vault cannot pay out: the deposit must not go into it, and it is the
            // vault's own balance that has to cover the depositor.
            assert.isTrue(supplied.lte(suppliedBefore), `${item.id}: a deposit was supplied to a vault that cannot pay out`);
            assert.isTrue(new BigNumber(await str(v.vault.underlyingBalanceInVault())).gte(amount), `${item.id}: the deposit left the vault`);
          } else if (offered.eq(0)) {
            notes.push("nothing to invest: the deposit stays in the vault's buffer");
            assert.isFalse(deferred, `${item.id}: a supply was deferred although nothing was offered`);
          } else if (item.depositsDeferred) {
            assert.isTrue(deferred, `${item.id}: its Morpho vault takes deposits again - drop \`depositsDeferred\``);
          } else {
            assert.isFalse(deferred, `${item.id}: the Morpho vault did not take the deposit - flag it \`depositsDeferred\` if that is expected`);
            assert.isTrue(supplied.gt(suppliedBefore), `${item.id}: the hard work supplied nothing`);
          }
        }

        // Whatever the Morpho vault did with it, the depositor gets out in full.
        const balanceBefore = new BigNumber((await v.underlying.balanceOf(depositor)).toString());
        await (await v.vault.connect(farmer).withdraw(shares, { gasLimit: 15000000 })).wait();
        const got = new BigNumber((await v.underlying.balanceOf(depositor)).toString()).minus(balanceBefore);
        notes.push(`got ${got.toFixed()} of ${amount}`);
        const tolerance = new BigNumber(amount).times(1e-6).plus(2);
        assert.isTrue(got.plus(tolerance).gte(amount), `${item.id}: the depositor got back less than they put in`);
        console.log(`      ${notes.join(" | ")}`);
      } finally {
        await revertTo(id);
      }
    });
  }
});
