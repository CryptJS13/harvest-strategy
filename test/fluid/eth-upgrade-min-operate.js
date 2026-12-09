const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_ETH");

// Developed and tested at blockNumber 26586800

const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const fluid = "0x6f40d4A6237C257fff2dB00FA0510DeEECd303eb";

runMinOperateSuite({
  name: "Mainnet Fluid Lend ETH - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0xf1203b6154e856557cBd97A38B6d0587232E3Fb9",
  strategy: "0x553EeEce079E154107e7dcc2808d84897e0c18a0",
  underlying: weth,
  underlyingWhale: "0x8EB8a3b98659Cce290402893d0123abb75E3ab28",
  // the vault's only share holder at the pinned block
  holders: ["0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2"],
  dustHolder: null,
  // FLUID is listed once on the live strategy
  liveRewardTokens: 1,
  fluid: fluid,
  fluidWhale: "0xf42aac93ab142090db9fdc0bc86aab73cb36f173",
  fluidMin: "1000000000000",   // 1e12 wei
  dust: "500000000000",        // above the strategy's own 1e2 threshold, below the Fluid minimum
  farmerBalance: "50000000000000000000", // 50 WETH
  seedAmount: "20000000000000000000",    // 20 WETH
  depositAmount: "5000000000000000000",  // 5 WETH
  tinyDeposit: "1000000",                // a holder worth far less than the Fluid minimum
  liquidation: [
    {"uniV3": [fluid, weth]},
  ],
  uniV3Fee: [
    [fluid, weth, 3000],
  ],
});
