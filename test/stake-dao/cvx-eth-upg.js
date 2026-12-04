// In-place upgrade of the live CVX-ETH StakeDAO strategy proxy to the current build.
const { stakeDaoUpgradeSuite } = require("./upgrade-suite.js");

const Strategy = artifacts.require("StakeDaoStrategyMainnet_CVX_ETH");
// Built from the base's default 2-arg ETH add_liquidity hook: the code master shipped for
// this vault before the hook existed. The CVX/ETH cryptoswap pool must reject it.
const DefaultEthPathStrategy = artifacts.require("StakeDaoStrategyMainnet_stETH_ng");

stakeDaoUpgradeSuite({
  name: "Mainnet StakeDao CVX-ETH: upgrade live proxy",
  block: 26553048,
  vaultAddress: "0x549fAd7794d331eA0E1675CD7e60cE6931914457",
  expectedStrategy: "0x6c515140deca00a20da44f125d7d69e880e25be6",
  Strategy,
  poolNeedsUseEth: true,
  revertingStrategy: DefaultEthPathStrategy,
  revertingLabel: "the base default add_liquidity(uint256[2],uint256) with ETH",
});
