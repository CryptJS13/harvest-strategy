# Factory Scripts

The scripts allow for a whitelisted party to deploy components of Harvest, such as vaults, pools, and strategies.
Important:
1. Set gas limit to VERY high (~9,000,000)
2. Deployments are pretty expensive: please make sure there is enough Ether (1 ETH, or more for one deployment).
3. Always simulate the transaction first by appending the flag `--network hardhat` (or omitting `--network`)
4. Once simulation is successful, use the mainnet flag: `--network mainnet`
5. Take prerequisites into account (such as, creating a position token for Uniswap V3)

Latest factory addresses are located in `./test/test-config.js`, under `Factory`.

### Regular vault (with upgradable strategy)

Deploying a new vault with the standard reward PotPool, using an upgradable strategy implementation (that was deployed earlier):

```
npx hardhat run ./scripts/01-deploy-vault-regular-with-upgradable-strategy.js --network hardhat
Regular vault deployment with upgradable strategy.
> Prerequisite: deploy upgradable strategy implementation
Specify a unique ID (for the JSON), vault's underlying token address, and upgradable strategy implementation address
prompt: id:  test_YEL_WETH
prompt: underlying:  0xc83cE8612164eF7A13d17DDea4271DD8e8EEbE5d
prompt: strategyImpl:  0xBa6b43ae8Ea74a5D7F4e65904aAf80bFB1Bc59CB
======
test_YEL_WETH: {
  "Underlying": "0xc83cE8612164eF7A13d17DDea4271DD8e8EEbE5d",
  "NewVault": "0xd1c9CE4C3D87B2B9dDc500F6f47E65FB7d426Ac2",
  "NewStrategy": "0x908B743A405F23Ea5877C14E32d76B1B7A97369D",
  "NewPool": "0x9b2C5A51adac687867C19Bd76656702b47A24e16"
}
======
Deployment complete. Add the JSON above to `harvest-api` (https://github.com/harvest-finance/harvest-api/blob/master/data/mainnet/addresses.json) repo and add entries to `tokens.js` and `pools.js`.
```

### Regular vault (no strategy)

Deploying a regular vault with the standard reward PotPool (no pre-defined strategy, but can be added later by Governance):

```
npx hardhat run ./scripts/02-deploy-vault-regular.js --network hardhat
Regular vault deployment (no strategy).
Specify a unique ID (for the JSON) and the vault's underlying token address
prompt: id:  dai_test
prompt: underlying:  0x6B175474E89094C44Da98b954EedeAC495271d0F
======
dai_test: {
  "Underlying": "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  "NewVault": "0xd1c9CE4C3D87B2B9dDc500F6f47E65FB7d426Ac2",
  "NewStrategy": "0x0000000000000000000000000000000000000000",
  "NewPool": "0x9b2C5A51adac687867C19Bd76656702b47A24e16"
}
======
Deployment complete. Add the JSON above to `harvest-api` (https://github.com/harvest-finance/harvest-api/blob/master/data/mainnet/addresses.json) repo and add entries to `tokens.js` and `pools.js`.
```

### UniV3 Vault

Deploying a new UNI V3 vault (you must create a position token and SEND it to the specified factory (NOT MegaFactory: UniV3VaultFactory), before running the script):

```
npx hardhat run ./scripts/03-deploy-vault-univ3.js
Uniswap V3 vault deployment.
Prerequisite: create a position token using Uniswap V3, and SEND it to 0x5eaAb98ce0Ca4EE3e0dF52EDb8f0EA02fC86038c.
For this, go to https://etherscan.io/address/0xC36442b4a4522E871399CD717aBDD847Ab11FE88#writeProxyContract and do transferFrom(yourAddress, 0x5eaAb98ce0Ca4EE3e0dF52EDb8f0EA02fC86038c, <position-number>)
Specify a unique ID (for the JSON) and position token's number
prompt: id:  test_univ3
prompt: positionTokenNumber:  156967
======
test_univ3: {
  "Underlying": [
    "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
  ],
  "NewVault": "0x1AaB18Ef934bdB906b46673a59d698048742Ec32",
  "NewStrategy": "0x0000000000000000000000000000000000000000",
  "NewPool": "0xdF9db1EcdBCd590ECc5155998C14de35666EEc8f",
  "DataContract": "0x780E6B1055315a45770117a69999a8E262996e24",
  "FeeAmount": 3000,
  "PosId": [
    "26527"
  ]
}
======
Deployment complete. Add the JSON above to `harvest-api` (https://github.com/harvest-finance/harvest-api/blob/master/data/mainnet/addresses.json) repo and add entries to `tokens.js` and `pools.js`.
```

### In-place strategy upgrades through the governance Safe

An upgradable strategy proxy moves to a new implementation in two Safe transactions: `scheduleUpgrade(newImpl)`, then, more than the controller's `nextImplementationDelay()` (12 hours) later, `upgrade()`. Script 12 deploys the new implementations; script 11 writes both transactions as Safe Transaction Builder files. Neither signs anything for the Safe.

A bundle file (`./scripts/bundles/*.js`) lists the vaults, the implementation each strategy proxy moves to, and which vaults need a follow-up in the same transaction as their upgrade: a first hard work (`hardWork`), or a stop to investing (`stopInvesting`). It also pins the build of every implementation (`codeHash`): both scripts refuse an artifact compiled from another state of the source.

1. Deploy the implementations. Without `--network` this is a simulation that records nothing and prints the gas (about 4,000,000 per Morpho implementation):
```
UPGRADE_BUNDLE=./scripts/bundles/2026-12-morpho-hardening.js npx hardhat run ./scripts/12-deploy-upgrade-bundle.js --network mainnet
```
The addresses are recorded in `./safe-transactions/<bundle name>-implementations.json`. The script can be re-run after a failure; what is already deployed is skipped. If a recorded address does not hold the build it stops, because that address may already be scheduled; `UPGRADE_REDEPLOY=1` replaces it, and batch 1 then has to be written and executed again.

2. Write the two batches. This compares each deployed implementation with the compiled artifact, checks that it is the proxy's own leaf, and checks every proxy against the chain (run it without `--network`):
```
UPGRADE_BUNDLE=./scripts/bundles/2026-12-morpho-hardening.js npx hardhat run ./scripts/11-safe-batch-strategy-upgrade.js
```
It writes `<bundle name>-1-schedule.json` and `<bundle name>-2-upgrade.json` to `./safe-transactions`, and says what is already scheduled on chain. For a single strategy, leave `UPGRADE_BUNDLE` out and answer the prompts.

3. Rehearse on a fork at the head of the chain, with the deployed implementations and those two files, before each of the two Safe executions:
```
FORK_BLOCK=latest BUNDLE_IMPLS=./safe-transactions/2026-12-morpho-hardening-implementations.json npx hardhat test ./test/morpho/hardening/upgrade-bundle-rehearsal.js
```
The rehearsal executes the batch files through the real Safe contract, shows that `upgrade()` alone changes nothing, and then deposits, hard-works and withdraws on every vault. Once batch 1 is on chain it rehearses batch 2 against what is really scheduled, and fails if that is not the bundle's implementation (`upgrade()` takes no argument). It also fails if a vault whose hard work reverts today is not flagged `hardWork`, or one whose Morpho vault pays out nothing is not flagged `stopInvesting`. Any of those failures, and any failure in the batch tests themselves, means do not execute. The per-vault tests after the rollout can additionally fail because a Morpho vault's deposit behaviour changed since the bundle was written (the rehearsal-only `depositsDeferred` flag is then out of date); that changes neither batch, as long as that vault's depositor still gets out in full.

The first run at a new block fetches a lot of chain state and can take half an hour. Hardhat caches only blocks more than 32 behind the head, so a run at `FORK_BLOCK=<a block a few minutes old>` can be repeated quickly and one at `latest` cannot.

4. Load the files in the Safe's Transaction Builder. Execute batch 2 with the explicit gas limit the rehearsal prints, not the wallet's estimate, and leave `safeTxGas` at 0.

A dry run of all of this against a local fork node: `--network localhost` for script 12, `UPGRADE_RPC_URL=http://127.0.0.1:8545 UPGRADE_IMPLS_FILE=<the .localhost.json file script 12 wrote>` for script 11 (it then names its files `.dryrun.json`), and `FORK_URL=http://127.0.0.1:8545 FORK_BLOCK=latest` with `BUNDLE_IMPLS=<the .localhost.json file>` for the rehearsal.
