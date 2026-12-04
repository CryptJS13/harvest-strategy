// In-place upgrade of the live crvSTETH (stETH-ng) StakeDAO strategy proxy to the current build.
const { stakeDaoUpgradeSuite } = require("./upgrade-suite.js");

const Strategy = artifacts.require("StakeDaoStrategyMainnet_stETH_ng");
// Built with the CVX_ETH override (3-arg add_liquidity with use_eth). The stETH-ng stableswap
// pool must reject it, which is why the override cannot move into the base.
const UseEthPathStrategy = artifacts.require("StakeDaoStrategyMainnet_CVX_ETH");

stakeDaoUpgradeSuite({
  name: "Mainnet StakeDao stETH-ng: upgrade live proxy",
  block: 26553048,
  vaultAddress: "0xc27bfE32E0a934a12681C1b35acf0DBA0e7460Ba",
  expectedStrategy: "0x600A3bA818CbA3C6033b36eD42660C171cd337d1",
  Strategy,
  poolNeedsUseEth: false,
  revertingStrategy: UseEthPathStrategy,
  revertingLabel: "the CVX_ETH add_liquidity(uint256[2],uint256,bool use_eth)",
});
