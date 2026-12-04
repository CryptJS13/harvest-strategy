// Deploys the implementation of every strategy in an upgrade bundle (scripts/bundles/*.js) and
// records the addresses where scripts/11-safe-batch-strategy-upgrade.js and the rehearsal test
// pick them up: safe-transactions/<bundle name>-implementations.json.
//
//   UPGRADE_BUNDLE=./scripts/bundles/2026-12-morpho-hardening.js \
//     npx hardhat run ./scripts/12-deploy-upgrade-bundle.js --network mainnet
//
// Without --network it deploys on the in-process fork and records nothing - a simulation that
// also prints the gas each deployment takes. On any other network than mainnet (a local fork
// node, say) the addresses go to <bundle name>-implementations.<network>.json.
//
// Nothing is deployed unless every compiled artifact is the build the bundle pins (codeHash).
//
// It can be re-run after a failure: an implementation that is already recorded, and whose code
// on chain matches the compiled artifact, is not deployed again. A recorded address that does
// not hold the build stops the script: scheduling may already point at it. UPGRADE_REDEPLOY=1
// deploys a replacement and records it instead - batch 1/2 then has to be written and executed
// again.
//
//   UPGRADE_OUT_DIR=./safe-transactions   (default)

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { codeHash, redactUrls, verifyImplementation } = require("./lib/strategy-upgrade-batch.js");

async function main() {
  if (!process.env.UPGRADE_BUNDLE) {
    throw new Error("Set UPGRADE_BUNDLE to the bundle file, e.g. ./scripts/bundles/2026-12-morpho-hardening.js");
  }
  const bundle = require(path.resolve(process.env.UPGRADE_BUNDLE));
  const networkName = hre.network.name;
  const record = networkName !== "hardhat";
  const outDir = path.resolve(process.env.UPGRADE_OUT_DIR || path.join(__dirname, "..", "safe-transactions"));
  const outFile = path.join(
    outDir,
    networkName === "mainnet" ? `${bundle.name}-implementations.json` : `${bundle.name}-implementations.${networkName}.json`
  );
  const recorded = record && fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile)) : {};

  // Every artifact first, before a single deployment is paid for.
  const artifacts_ = {};
  for (const item of bundle.items) {
    if (artifacts_[item.implName]) throw new Error(`${item.implName} appears twice in the bundle`);
    const artifact = await hre.artifacts.readArtifact(item.implName);
    if (!item.codeHash) throw new Error(`${item.implName}: the bundle does not pin its build (codeHash)`);
    if (codeHash(artifact.deployedBytecode) !== item.codeHash.toLowerCase()) {
      throw new Error(
        `${item.implName}: the compiled artifact is not the build this bundle pins ` +
        `(code hash ${codeHash(artifact.deployedBytecode)}, expected ${item.codeHash}). ` +
        "Compile the checkout the bundle was reviewed against."
      );
    }
    artifacts_[item.implName] = artifact;
  }
  const implNames = Object.keys(artifacts_);

  console.log(`Bundle ${bundle.name}: ${implNames.length} implementations, network ${networkName}${record ? "" : " (simulation, nothing is recorded)"}`);

  let totalGas = 0;
  const deployedNow = [];
  for (const implName of implNames) {
    if (recorded[implName]) {
      try {
        const match = await verifyImplementation(hre.ethers.provider, recorded[implName], artifacts_[implName]);
        console.log(`${implName}: already deployed at ${recorded[implName]} (${match})`);
        continue;
      } catch (e) {
        // NO_CODE / CODE_MISMATCH are answers; anything else is the RPC failing and says nothing
        if (e.code !== "NO_CODE" && e.code !== "CODE_MISMATCH") throw e;
        if (!process.env.UPGRADE_REDEPLOY) {
          throw new Error(
            `${implName}: ${e.message}. The recorded address may already be scheduled on the proxy. ` +
            "Set UPGRADE_REDEPLOY=1 to deploy a replacement and record that instead; batch 1/2 must then be written and executed again."
          );
        }
        console.log(`${implName}: ${recorded[implName]} does not hold this build and is being replaced (UPGRADE_REDEPLOY)`);
      }
    }
    const impl = await artifacts.require(implName).new();
    const receipt = await web3.eth.getTransactionReceipt(impl.transactionHash);
    totalGas += receipt.gasUsed;
    recorded[implName] = impl.address;
    deployedNow.push(implName);
    if (record) {
      // written after every deployment, so a failure further down loses nothing
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify(recorded, null, 2) + "\n");
    }
    console.log(`${implName}: deployed at ${impl.address}, gas ${receipt.gasUsed}`);
  }
  console.log(`Deployed ${deployedNow.length} of ${implNames.length}, ${totalGas} gas in total.`);

  if (networkName === "mainnet") {
    for (const implName of implNames) {
      try {
        await hre.run("verify:verify", { address: recorded[implName] });
      } catch (e) {
        console.log(`${implName}: verification did not complete - ${redactUrls((e.message || String(e)).split("\n")[0])}`);
      }
    }
  }
  if (record) {
    console.log(`Addresses: ${outFile}`);
    console.log("Next: scripts/11-safe-batch-strategy-upgrade.js with the same UPGRADE_BUNDLE.");
  }
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(redactUrls(error.message || error));
    process.exit(1);
  });
