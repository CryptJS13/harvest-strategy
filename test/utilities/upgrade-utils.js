// Helpers for in-place upgrade tests of live strategy proxies on a mainnet fork.
const BigNumber = require("bignumber.js");
const Utils = require("./Utils.js");
const { impersonates } = require("./hh-utils.js");

const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");
const IUpgradeableStrategy = artifacts.require("IUpgradeableStrategy");
const StrategyProxy = artifacts.require("StrategyProxy");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");

// Re-fork mainnet at `blockNumber`, reusing the RPC url from hardhat.config.js,
// so an upgrade test can run against current live state without editing the config.
async function resetForkTo(blockNumber) {
  await hre.network.provider.request({
    method: "hardhat_reset",
    params: [{
      forking: {
        jsonRpcUrl: hre.config.networks.hardhat.forking.url,
        blockNumber: blockNumber,
      },
    }],
  });
}

// Put the fork back where hardhat.config.js puts it, so test files that run later in the
// same `npx hardhat test` invocation are not silently left at the upgrade test's block.
async function restoreConfiguredFork() {
  await resetForkTo(hre.config.networks.hardhat.forking.blockNumber);
}

async function fund(account) {
  await hre.network.provider.send("hardhat_setBalance", [account, "0x56BC75E2D63100000"]); // 100 ETH
}

async function loadLive(vaultAddress) {
  const vault = await IVault.at(vaultAddress);
  const governance = await vault.governance();
  const controller = await IController.at(await vault.controller());
  const strategyAddress = await vault.strategy();
  await impersonates([governance]);
  await fund(governance);
  return { vault, governance, controller, strategyAddress };
}

// Schedule `newImpl` on the strategy proxy, wait out the controller's delay and upgrade.
async function scheduleAndUpgrade(strategyAddress, newImpl, controller, governance) {
  const upgradable = await IUpgradeableStrategy.at(strategyAddress);
  await upgradable.scheduleUpgrade(newImpl, { from: governance });
  const delay = new BigNumber(await controller.nextImplementationDelay());
  console.log("Upgrade scheduled, waiting", delay.toFixed(), "seconds");
  await Utils.waitTime(delay.plus(1).toNumber());
  await upgradable.upgrade({ from: governance });
  const proxy = await StrategyProxy.at(strategyAddress);
  assert.equal((await proxy.implementation()).toLowerCase(), newImpl.toLowerCase(), "implementation not switched");
}

// Move `amount` of `token` from `holder` (any address, contracts included) to `to`.
async function giveToken(token, holder, to, amount) {
  await impersonates([holder]);
  await fund(holder);
  const erc20 = await IERC20.at(token);
  await erc20.transfer(to, amount, { from: holder });
}

module.exports = {
  resetForkTo,
  restoreConfiguredFork,
  fund,
  loadLive,
  scheduleAndUpgrade,
  giveToken,
};
