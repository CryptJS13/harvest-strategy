// Writes the two Safe Transaction Builder batches for an in-place strategy upgrade, after
// checking the newly deployed implementation(s) against the compiled artifacts.
//
// Read-only: it uses a plain JSON-RPC provider on the mainnet URL from hardhat.config.js and
// never creates a signer. Run it WITHOUT --network:
//
//   npx hardhat run ./scripts/11-safe-batch-strategy-upgrade.js
//
// It prompts for the vault address, the implementation's contract name and the address it
// was deployed at. Several upgrades go into one pair of batches as comma-separated lists.
// The same values can be given through the environment instead:
//
//   UPGRADE_VAULTS=0x...,0x...  UPGRADE_IMPL_NAMES=Name1,Name2  UPGRADE_NEW_IMPLS=0x...,0x...
//   UPGRADE_BATCH_NAME=weth-strategy-upgrade   (file name prefix, default "strategy-upgrade")
//   UPGRADE_OUT_DIR=./safe-transactions        (default)
//
// Or for a whole bundle (scripts/bundles/*.js), whose implementations were deployed with
// scripts/12-deploy-upgrade-bundle.js; the bundle also says which vaults get a hard work or
// stop investing in the same Safe transaction as their upgrade:
//
//   UPGRADE_BUNDLE=./scripts/bundles/2026-12-morpho-hardening.js
//   UPGRADE_IMPLS_FILE=<json of implName -> address>
//                      (default: <out dir>/<bundle name>-implementations.json)
//
// A dry run against a fork: UPGRADE_RPC_URL=http://127.0.0.1:8545. Its files are named
// <name>-1-schedule.dryrun.json and <name>-2-upgrade.dryrun.json, so they can never be taken
// for, or overwrite, the ones meant for the Safe.

const fs = require("fs");
const path = require("path");
const prompt = require("prompt");
const hre = require("hardhat");
const { ethers } = require("ethers");
const addresses = require("../test/test-config.js");
const { ABI, buildUpgradeBatches, redactUrls } = require("./lib/strategy-upgrade-batch.js");

const split = v => v.split(",").map(s => s.trim()).filter(Boolean);

// [{ vault, implName, newImpl, codeHash, stopInvesting, hardWork }] from a bundle file and the
// addresses its implementations were deployed at.
function bundleEntries(bundle, outDir) {
  const implsFile = path.resolve(process.env.UPGRADE_IMPLS_FILE || path.join(outDir, `${bundle.name}-implementations.json`));
  if (!fs.existsSync(implsFile)) {
    throw new Error(`${implsFile} not found: deploy the implementations with scripts/12-deploy-upgrade-bundle.js first`);
  }
  const impls = JSON.parse(fs.readFileSync(implsFile));
  console.log(`Bundle ${bundle.name}: ${bundle.items.length} vaults, implementations from ${implsFile}`);
  return bundle.items.map(item => {
    if (!impls[item.implName]) throw new Error(`${implsFile} has no address for ${item.implName}`);
    if (!item.codeHash) throw new Error(`${item.implName}: the bundle does not pin its build (codeHash)`);
    return { ...item, newImpl: impls[item.implName] };
  });
}

async function promptedEntries() {
  let vaults = process.env.UPGRADE_VAULTS;
  let implNames = process.env.UPGRADE_IMPL_NAMES;
  let newImpls = process.env.UPGRADE_NEW_IMPLS;
  if (!vaults || !implNames || !newImpls) {
    console.log("Specify the vault address(es), the implementation contract name(s) and the deployed implementation address(es)");
    prompt.start();
    ({ vaults, implNames, newImpls } = await prompt.get(["vaults", "implNames", "newImpls"]));
  }
  vaults = split(vaults); implNames = split(implNames); newImpls = split(newImpls);
  if (vaults.length !== implNames.length || vaults.length !== newImpls.length) {
    throw new Error("vaults, implNames and newImpls must have the same number of entries");
  }
  return vaults.map((vault, i) => ({ vault, implName: implNames[i], newImpl: newImpls[i] }));
}

async function main() {
  console.log("Safe batches for an in-place strategy upgrade.");
  const outDir = path.resolve(process.env.UPGRADE_OUT_DIR || path.join(__dirname, "..", "safe-transactions"));
  const bundle = process.env.UPGRADE_BUNDLE ? require(path.resolve(process.env.UPGRADE_BUNDLE)) : null;
  const entries = bundle ? bundleEntries(bundle, outDir) : await promptedEntries();

  const dryRun = Boolean(process.env.UPGRADE_RPC_URL);
  const provider = new ethers.providers.JsonRpcProvider(process.env.UPGRADE_RPC_URL || hre.config.networks.mainnet.url);
  const { chainId } = await provider.getNetwork();
  if (!dryRun && chainId !== 1) throw new Error(`the configured mainnet RPC answers for chain ${chainId}`);
  const block = await provider.getBlock("latest");
  console.log(`Chain ${chainId}, block ${block.number}${dryRun ? " (UPGRADE_RPC_URL - dry run)" : ""}`);

  // Nothing to write once every proxy runs its new implementation.
  let running = 0;
  for (const entry of entries) {
    const strategy = await new ethers.Contract(entry.vault, ABI.vault, provider).strategy();
    const current = await new ethers.Contract(strategy, ABI.strategy, provider).implementation();
    if (current.toLowerCase() === entry.newImpl.toLowerCase()) running++;
  }
  if (running === entries.length) {
    console.log(`Already rolled out: ${running === 1 ? "the proxy runs its" : `all ${running} proxies run their`} new implementation. Nothing written.`);
    return;
  }

  const items = [];
  for (const entry of entries) {
    items.push({
      ...entry,
      vault: ethers.utils.getAddress(entry.vault),
      newImpl: ethers.utils.getAddress(entry.newImpl),
      artifact: await hre.artifacts.readArtifact(entry.implName),
    });
  }

  const name = process.env.UPGRADE_BATCH_NAME || (bundle ? bundle.name : "strategy-upgrade");
  const { schedule, upgrade, report, safe, delaySeconds } = await buildUpgradeBatches({
    provider,
    items,
    name,
    expectedSafe: addresses.Governance,
    createdAt: Date.now(),
  });

  console.table(report.map(r => ({
    implName: r.implName,
    strategyProxy: r.strategyProxy,
    newImpl: r.newImpl,
    code: r.codeMatch,
    invest: r.vaultFractionToInvest,
    followUps: [r.stopInvesting ? "stopInvesting" : "", r.hardWork ? "hardWork" : ""].filter(Boolean).join(" + "),
    scheduled: r.alreadyScheduled === null ? "-" : r.scheduledIsNewImpl ? "newImpl" : r.alreadyScheduled,
  })));
  for (const r of report) {
    if (r.codeMatch !== "exact") {
      console.log(`WARNING ${r.newImpl}: code matches the artifact except for the metadata hash - it was compiled from a different checkout of the same source.`);
    }
    if (r.alreadyScheduled && !r.scheduledIsNewImpl) {
      console.log(
        `WARNING ${r.strategyProxy}: ${r.alreadyScheduled} is scheduled, not ${r.newImpl}. upgrade() takes no argument: ` +
        `batch 2/2 would move the proxy to ${r.alreadyScheduled} unless batch 1/2 is executed (again) first.`
      );
    }
  }
  const scheduled = report.filter(r => r.scheduledIsNewImpl);
  if (scheduled.length === report.length) {
    const from = new Date((Math.max(...report.map(r => r.upgradeableAt)) + 1) * 1000).toISOString();
    console.log(`Batch 1/2 is already on chain for every proxy; batch 2/2 can be executed from ${from}. Executing 1/2 again would restart the delay.`);
  } else if (scheduled.length > 0) {
    console.log(`${scheduled.length} of ${report.length} proxies already have their new implementation scheduled; executing 1/2 restarts the delay for those.`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const suffix = dryRun ? ".dryrun.json" : ".json";
  const scheduleFile = path.join(outDir, `${name}-1-schedule${suffix}`);
  const upgradeFile = path.join(outDir, `${name}-2-upgrade${suffix}`);
  fs.writeFileSync(scheduleFile, JSON.stringify(schedule, null, 2) + "\n");
  fs.writeFileSync(upgradeFile, JSON.stringify(upgrade, null, 2) + "\n");

  console.log(`Safe: ${safe}`);
  console.log(`1/2 ${scheduleFile}`);
  console.log(`2/2 ${upgradeFile}  (execute more than ${delaySeconds} s = ${delaySeconds / 3600} h after 1/2 is executed)`);
  if (report.some(r => r.hardWork)) {
    console.log(
      "2/2 runs hard works. Rehearse it on a fork right before executing and give the execution an explicit\n" +
      "gas limit of about twice what the rehearsal used, leaving safeTxGas at 0: a wallet's estimate can be just\n" +
      "enough for the transaction to go through while starving a call the strategy is allowed to skip."
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(redactUrls(error.message || error));
    process.exit(1);
  });
