// Builds the two Safe Transaction Builder batches for an in-place strategy implementation
// upgrade: (1) scheduleUpgrade(newImpl) on each strategy proxy, (2) upgrade() on each, to be
// executed once controller.nextImplementationDelay() has elapsed.
//
// An item can ask for follow-up calls that go into batch 2, after every upgrade() and in this
// order, so that they take effect in the same transaction as the upgrade:
//   stopInvesting: vault.setVaultFractionToInvest(0, denominator) and strategy.pauseInvesting()
//                  - for a yield source that cannot pay out, so nothing new is sent into it;
//   hardWork:      controller.doHardWork(vault) - for a vault whose hard work reverts on the live
//                  implementation, so its books are brought up to date before anyone can deposit
//                  or withdraw at the stale share price.
//
// Everything here is read-only. It takes an ethers v5 provider (mainnet, or a fork in the
// rehearsal test) and never needs a signer.

const { ethers } = require("ethers");

const TX_BUILDER_VERSION = "1.18.3";

const ABI = {
  vault: [
    "function strategy() view returns (address)",
    "function governance() view returns (address)",
    "function controller() view returns (address)",
    "function underlying() view returns (address)",
    "function vaultFractionToInvestNumerator() view returns (uint256)",
    "function vaultFractionToInvestDenominator() view returns (uint256)",
  ],
  strategy: [
    "function implementation() view returns (address)",
    "function nextImplementation() view returns (address)",
    "function nextImplementationTimestamp() view returns (uint256)",
    "function vault() view returns (address)",
    "function underlying() view returns (address)",
    "function morphoVault() view returns (address)",
    "function governance() view returns (address)",
    "function scheduleUpgrade(address impl)",
    "function upgrade()",
  ],
  controller: [
    "function nextImplementationDelay() view returns (uint256)",
    "function governance() view returns (address)",
  ],
};

// ---- Transaction Builder checksum (same algorithm as safe-react-apps tx-builder) ----

const stringifyReplacer = (_, value) => (value === undefined ? null : value);

function serializeJSONObject(json) {
  if (Array.isArray(json)) {
    return `[${json.map(el => serializeJSONObject(el)).join(",")}]`;
  }
  if (typeof json === "object" && json !== null) {
    let acc = "";
    const keys = Object.keys(json).sort();
    acc += `{${JSON.stringify(keys, stringifyReplacer)}`;
    for (let i = 0; i < keys.length; i++) {
      acc += `${serializeJSONObject(json[keys[i]])},`;
    }
    return `${acc}}`;
  }
  return `${JSON.stringify(json, stringifyReplacer)}`;
}

// The checksum covers the file without its own `checksum` field and with `meta.name` nulled.
function calculateChecksum(batchFile) {
  const { checksum, ...meta } = batchFile.meta;
  const serialized = serializeJSONObject({ ...batchFile, meta: { ...meta, name: null } });
  return ethers.utils.keccak256(ethers.utils.toUtf8Bytes(serialized));
}

function makeBatch({ name, description, safe, transactions, createdAt }) {
  const batch = {
    version: "1.0",
    chainId: "1",
    createdAt,
    meta: {
      name,
      description,
      txBuilderVersion: TX_BUILDER_VERSION,
      createdFromSafeAddress: ethers.utils.getAddress(safe),
      createdFromOwnerAddress: "",
    },
    transactions,
  };
  batch.meta.checksum = calculateChecksum(batch);
  return batch;
}

// ---- Transactions ----

function scheduleTx(strategyProxy, newImpl) {
  return {
    to: ethers.utils.getAddress(strategyProxy),
    value: "0",
    data: null,
    contractMethod: {
      inputs: [{ internalType: "address", name: "impl", type: "address" }],
      name: "scheduleUpgrade",
      payable: false,
    },
    contractInputsValues: { impl: ethers.utils.getAddress(newImpl) },
  };
}

function upgradeTx(strategyProxy) {
  return {
    to: ethers.utils.getAddress(strategyProxy),
    value: "0",
    data: null,
    contractMethod: { inputs: [], name: "upgrade", payable: false },
    contractInputsValues: {},
  };
}

function setVaultFractionToInvestTx(vault, numerator, denominator) {
  return {
    to: ethers.utils.getAddress(vault),
    value: "0",
    data: null,
    contractMethod: {
      inputs: [
        { internalType: "uint256", name: "numerator", type: "uint256" },
        { internalType: "uint256", name: "denominator", type: "uint256" },
      ],
      name: "setVaultFractionToInvest",
      payable: false,
    },
    contractInputsValues: { numerator: String(numerator), denominator: String(denominator) },
  };
}

function pauseInvestingTx(strategyProxy) {
  return {
    to: ethers.utils.getAddress(strategyProxy),
    value: "0",
    data: null,
    contractMethod: { inputs: [], name: "pauseInvesting", payable: false },
    contractInputsValues: {},
  };
}

function doHardWorkTx(controller, vault) {
  return {
    to: ethers.utils.getAddress(controller),
    value: "0",
    data: null,
    contractMethod: {
      inputs: [{ internalType: "address", name: "_vault", type: "address" }],
      name: "doHardWork",
      payable: false,
    },
    contractInputsValues: { _vault: ethers.utils.getAddress(vault) },
  };
}

// The calldata the Transaction Builder derives from a batch entry. Used to replay a batch
// on a fork exactly as the Safe would send it.
function encodeBatchTx(tx) {
  if (tx.data) return tx.data;
  const inputs = tx.contractMethod.inputs || [];
  const iface = new ethers.utils.Interface([
    { type: "function", name: tx.contractMethod.name, inputs, outputs: [], stateMutability: "nonpayable" },
  ]);
  const values = inputs.map(i => tx.contractInputsValues[i.name]);
  return iface.encodeFunctionData(tx.contractMethod.name, values);
}

// What the Safe actually executes for a batch: a direct call for a single transaction, or a
// delegatecall to MultiSendCallOnly 1.3.0 for several. Returns { to, value, data, operation }.
const MULTI_SEND_CALL_ONLY = "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D";

function safeExecParams(batch) {
  const txs = batch.transactions;
  if (txs.length === 1) {
    return { to: txs[0].to, value: txs[0].value, data: encodeBatchTx(txs[0]), operation: 0 };
  }
  const packed = ethers.utils.hexConcat(
    txs.map(tx => {
      const data = encodeBatchTx(tx);
      return ethers.utils.solidityPack(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [0, tx.to, tx.value, ethers.utils.hexDataLength(data), data]
      );
    })
  );
  const iface = new ethers.utils.Interface(["function multiSend(bytes transactions)"]);
  return { to: MULTI_SEND_CALL_ONLY, value: "0", data: iface.encodeFunctionData("multiSend", [packed]), operation: 1 };
}

// ---- Checks ----

// An RPC error from ethers quotes the URL it was talking to, API key included.
function redactUrls(text) {
  return String(text).replace(/https?:\/\/[^\s"')]+/g, "<url>");
}

// Solidity appends CBOR metadata to runtime code; its length is in the last two bytes.
function stripMetadata(code) {
  const hex = code.toLowerCase().replace(/^0x/, "");
  if (hex.length < 4) return hex;
  const cborLength = parseInt(hex.slice(-4), 16);
  const cut = hex.length - 4 - cborLength * 2;
  return cut > 0 ? hex.slice(0, cut) : hex;
}

// Identifies compiled logic whichever checkout it was built in: the hash of the runtime code
// without its metadata. A bundle pins it per implementation, so that a build from another
// state of the source cannot be deployed or scheduled under the same contract name.
function codeHash(code) {
  return ethers.utils.keccak256("0x" + stripMetadata(code));
}

// Compares the code at `address` with the compiled artifact.
// Returns "exact", "metadata-only" (same code, different source/metadata hash) or throws an
// error whose `code` is NO_CODE or CODE_MISMATCH; anything else thrown is the RPC failing.
async function verifyImplementation(provider, address, artifact) {
  const live = (await provider.getCode(address)).toLowerCase();
  if (live === "0x") throw Object.assign(new Error(`No code at ${address}`), { code: "NO_CODE" });
  const expected = artifact.deployedBytecode.toLowerCase();
  if (live === expected) return "exact";
  if (stripMetadata(live) === stripMetadata(expected)) return "metadata-only";
  throw Object.assign(
    new Error(
      `Code at ${address} does not match artifact ${artifact.contractName} ` +
      `(${(live.length - 2) / 2} bytes on chain, ${(expected.length - 2) / 2} bytes compiled)`
    ),
    { code: "CODE_MISMATCH" }
  );
}

// Fails unless `tx` would go through when sent by `from` right now. This estimates gas rather
// than using eth_call: ethers v5 hands back the revert data of a failed eth_call as if it were
// the call's result, so an eth_call "check" can never fail.
async function mustSucceed(provider, from, tx, what) {
  try {
    await provider.estimateGas({ from, to: tx.to, data: encodeBatchTx(tx) });
  } catch (e) {
    const reason = e.reason || (e.error && e.error.reason) || e.code || "reverted";
    throw new Error(`${what} would revert when sent by ${from}: ${redactUrls(reason)}`);
  }
}

// An address as it appears in compiled code: the optimizer drops leading zero bytes.
const asLiteral = address => address.toLowerCase().replace(/^0x/, "").replace(/^(00)+/, "");

// The function selectors a contract answers to, read off solc's dispatcher
// (DUP1 PUSH4 <selector> EQ PUSH2 <destination> JUMPI).
function dispatchedSelectors(code) {
  return new Set([...code.toLowerCase().matchAll(/8063([0-9a-f]{8})1461[0-9a-f]{4}57/g)].map(m => m[1]));
}

// items: [{ vault, implName, newImpl, artifact, codeHash, stopInvesting, hardWork, skipLeafCheck }]
// Verifies every item against chain state and returns { schedule, upgrade, report }.
async function buildUpgradeBatches({ provider, items, name, expectedSafe, createdAt }) {
  const report = [];
  const scheduleTxs = [];
  const upgradeTxs = [];
  const stopTxs = [];
  const hardWorkTxs = [];
  const seen = new Set();
  let safe = null;
  let delay = null;

  for (const item of items) {
    const vault = new ethers.Contract(item.vault, ABI.vault, provider);
    const proxyAddress = await vault.strategy();
    const proxy = new ethers.Contract(proxyAddress, ABI.strategy, provider);
    const governance = await vault.governance();
    const controllerAddress = await vault.controller();
    const controller = new ethers.Contract(controllerAddress, ABI.controller, provider);
    const itemDelay = (await controller.nextImplementationDelay()).toNumber();

    // Twice in one bundle, the second upgrade() finds nothing scheduled and takes batch 2 down.
    for (const address of [item.vault, proxyAddress]) {
      if (seen.has(address.toLowerCase())) throw new Error(`${address} appears twice in the bundle`);
      seen.add(address.toLowerCase());
    }

    if (expectedSafe && governance.toLowerCase() !== expectedSafe.toLowerCase()) {
      throw new Error(`${item.vault}: governance ${governance} is not the expected Safe ${expectedSafe}`);
    }
    if (safe && governance.toLowerCase() !== safe.toLowerCase()) {
      throw new Error(`${item.vault}: governance ${governance} differs from ${safe}; one batch needs one Safe`);
    }
    safe = governance;
    delay = delay === null ? itemDelay : Math.max(delay, itemDelay);

    if ((await proxy.vault()).toLowerCase() !== item.vault.toLowerCase()) {
      throw new Error(`${proxyAddress}: strategy.vault() does not point back at ${item.vault}`);
    }
    const currentImpl = await proxy.implementation();
    if (currentImpl.toLowerCase() === item.newImpl.toLowerCase()) {
      throw new Error(`${proxyAddress}: already running ${item.newImpl}`);
    }
    const pending = await proxy.nextImplementation();

    // The artifact is the reviewed build, and the code on chain is the artifact.
    if (item.codeHash && codeHash(item.artifact.deployedBytecode) !== item.codeHash.toLowerCase()) {
      throw new Error(
        `${item.implName}: the compiled artifact is not the build this bundle pins ` +
        `(code hash ${codeHash(item.artifact.deployedBytecode)}, expected ${item.codeHash}) - wrong checkout?`
      );
    }
    const codeMatch = await verifyImplementation(provider, item.newImpl, item.artifact);
    const code = (await provider.getCode(item.newImpl)).toLowerCase();

    // The new implementation must expose the functions the proxy needs to complete an upgrade.
    const selectors = ["shouldUpgrade()", "finalizeUpgrade()", "scheduleUpgrade(address)"].map(
      s => ethers.utils.id(s).slice(2, 10)
    );
    for (const s of selectors) {
      if (!code.includes(s)) throw new Error(`${item.newImpl}: selector ${s} not found in code`);
    }

    // And it must be this proxy's own leaf, on the base the proxy already runs - another base
    // would read the proxy's storage differently. Two checks, neither of them proof (in a
    // bundle the pinned codeHash is what settles it):
    // - a leaf hard-codes its underlying and, for a Morpho strategy, its Morpho vault, so those
    //   addresses must occur in the new code;
    // - the new code must still answer every function the live implementation answers, which a
    //   leaf of the same market on another base does not.
    if (!item.skipLeafCheck) {
      const literals = { underlying: await proxy.underlying() };
      try {
        literals.morphoVault = await proxy.morphoVault();
      } catch (e) {
        if (e.code !== "CALL_EXCEPTION") throw e; // only "no such function" means not a Morpho strategy
      }
      for (const [what, address] of Object.entries(literals)) {
        if (!code.includes(asLiteral(address))) {
          throw new Error(
            `${item.implName} at ${item.newImpl} is not the leaf of ${proxyAddress}: ` +
            `the proxy's ${what} ${address} does not occur in its code`
          );
        }
      }
      const liveFunctions = dispatchedSelectors(await provider.getCode(currentImpl));
      const newFunctions = dispatchedSelectors(code);
      if (liveFunctions.size === 0) {
        throw new Error(`${currentImpl}: cannot read the live implementation's functions off its code (skipLeafCheck: true to go without)`);
      }
      const removed = [...liveFunctions].filter(s => !newFunctions.has(s));
      if (removed.length > 0) {
        throw new Error(
          `${item.implName} at ${item.newImpl} lacks ${removed.length} function(s) the live implementation ${currentImpl} ` +
          `of ${proxyAddress} has (selectors ${removed.join(", ")}): another base? (skipLeafCheck: true if they were removed on purpose)`
        );
      }
    }

    // scheduleUpgrade must be callable by the Safe right now.
    const schedule = scheduleTx(proxyAddress, item.newImpl);
    await mustSucceed(provider, governance, schedule, `${proxyAddress}: scheduleUpgrade`);

    scheduleTxs.push(schedule);
    upgradeTxs.push(upgradeTx(proxyAddress));

    const numerator = await vault.vaultFractionToInvestNumerator();
    const denominator = await vault.vaultFractionToInvestDenominator();
    if (item.stopInvesting) {
      // pauseInvesting() only exists once the proxy runs the new implementation, so all that can
      // be checked beforehand is that the new code has it.
      if (!code.includes(ethers.utils.id("pauseInvesting()").slice(2, 10))) {
        throw new Error(`${item.newImpl}: no pauseInvesting() in the new implementation`);
      }
      const setFraction = setVaultFractionToInvestTx(item.vault, 0, denominator.toString());
      await mustSucceed(provider, governance, setFraction, `${item.vault}: setVaultFractionToInvest`);
      stopTxs.push(setFraction, pauseInvestingTx(proxyAddress));
    }
    if (item.hardWork) {
      // Not simulated here: these are the vaults whose hard work reverts until the upgrade.
      const controllerGovernance = await controller.governance();
      if (controllerGovernance.toLowerCase() !== governance.toLowerCase()) {
        throw new Error(`${item.vault}: controller governance ${controllerGovernance} is not ${governance}`);
      }
      hardWorkTxs.push(doHardWorkTx(controllerAddress, item.vault));
    }

    const scheduled = pending === ethers.constants.AddressZero ? null : ethers.utils.getAddress(pending);
    report.push({
      vault: ethers.utils.getAddress(item.vault),
      strategyProxy: ethers.utils.getAddress(proxyAddress),
      implName: item.implName,
      currentImpl: ethers.utils.getAddress(currentImpl),
      newImpl: ethers.utils.getAddress(item.newImpl),
      codeMatch,
      // what upgrade() would move the proxy to if it were called now: null, newImpl, or another address
      alreadyScheduled: scheduled,
      scheduledIsNewImpl: scheduled !== null && scheduled.toLowerCase() === item.newImpl.toLowerCase(),
      upgradeableAt: (await proxy.nextImplementationTimestamp()).toNumber(),
      delaySeconds: itemDelay,
      vaultFractionToInvest: `${numerator.toString()}/${denominator.toString()}`,
      stopInvesting: Boolean(item.stopInvesting),
      hardWork: Boolean(item.hardWork),
    });
  }

  const list = report.map(r => `${r.implName} ${r.strategyProxy} -> ${r.newImpl}`).join("; ");
  const names = flag => report.filter(r => r[flag]).map(r => r.implName).join(", ");
  const followUps =
    (stopTxs.length ? ` Then setVaultFractionToInvest(0) and pauseInvesting() for: ${names("stopInvesting")}.` : "") +
    (hardWorkTxs.length ? ` Then controller.doHardWork(vault) for: ${names("hardWork")}.` : "");
  const schedule = makeBatch({
    name: `${name}: 1/2 scheduleUpgrade`,
    description: `scheduleUpgrade(newImpl) on ${report.length} strategy prox${report.length === 1 ? "y" : "ies"}: ${list}`,
    safe,
    transactions: scheduleTxs,
    createdAt,
  });
  const upgrade = makeBatch({
    name: `${name}: 2/2 upgrade`,
    description:
      `upgrade() on ${report.length} strategy prox${report.length === 1 ? "y" : "ies"}.${followUps} ` +
      `Execute only more than ${delay} s after batch 1/2 was executed: ${list}`,
    safe,
    transactions: [...upgradeTxs, ...stopTxs, ...hardWorkTxs],
    createdAt,
  });
  return { schedule, upgrade, report, safe: ethers.utils.getAddress(safe), delaySeconds: delay };
}

module.exports = {
  ABI,
  buildUpgradeBatches,
  calculateChecksum,
  codeHash,
  doHardWorkTx,
  encodeBatchTx,
  makeBatch,
  MULTI_SEND_CALL_ONLY,
  mustSucceed,
  pauseInvestingTx,
  redactUrls,
  safeExecParams,
  scheduleTx,
  setVaultFractionToInvestTx,
  stripMetadata,
  upgradeTx,
  verifyImplementation,
};
