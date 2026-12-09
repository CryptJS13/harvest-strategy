const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_USDC");

// Developed and tested at blockNumber 26586800

const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const fluid = "0x6f40d4A6237C257fff2dB00FA0510DeEECd303eb";

runMinOperateSuite({
  name: "Mainnet Fluid Lend USDC - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0xfc1c3E7b62181f9A66AEc94C9bE54dc525e2838F",
  strategy: "0x7A81584ba9529ec95563305a0101a3e61ADA8819",
  underlying: usdc,
  underlyingWhale: "0x8EB8a3b98659Cce290402893d0123abb75E3ab28",
  // the vault's share holders at the pinned block, the largest first
  holders: ["0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2"],
  // a real holder whose whole position is worth less than the Fluid minimum
  dustHolder: "0x3151cee0cdb517c0e7db2b55ff5085e7d1809d90",
  // FLUID is listed twice on the live strategy (once per earlier upgrade)
  liveRewardTokens: 2,
  fluid: fluid,
  fluidWhale: "0xf42aac93ab142090db9fdc0bc86aab73cb36f173",
  fluidMin: "10000",           // 0.01 USDC
  dust: "5000",                // above the strategy's own 1e2 threshold, below the Fluid minimum
  farmerBalance: "50000000000", // 50,000 USDC
  seedAmount: "20000000000",   // 20,000 USDC
  depositAmount: "5000000000", // 5,000 USDC
  tinyDeposit: "100",          // a holder worth far less than the Fluid minimum
  liquidation: [
    {"uniV3": [fluid, weth]},
    {"uniV3": [fluid, weth, usdc]},
  ],
  uniV3Fee: [
    [fluid, weth, 3000],
  ],
});
