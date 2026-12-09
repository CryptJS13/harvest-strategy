const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_USDT");

// Developed and tested at blockNumber 26586800

const usdt = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const fluid = "0x6f40d4A6237C257fff2dB00FA0510DeEECd303eb";

runMinOperateSuite({
  name: "Mainnet Fluid Lend USDT - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0x555495529852821368d3D4ee677914B3Dbc3ed63",
  strategy: "0x1D75Fe2E66d382cbbd56b180455825cafD8eCd57",
  underlying: usdt,
  underlyingWhale: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
  // the vault's only share holder at the pinned block
  holders: ["0x6a74649aCFD7822ae8Fb78463a9f2192752E5Aa2"],
  dustHolder: null,
  // FLUID is listed twice on the live strategy (once per earlier upgrade)
  liveRewardTokens: 2,
  fluid: fluid,
  fluidWhale: "0xf42aac93ab142090db9fdc0bc86aab73cb36f173",
  fluidMin: "10000",           // 0.01 USDT
  dust: "5000",                // above the strategy's own 1e2 threshold, below the Fluid minimum
  farmerBalance: "50000000000", // 50,000 USDT
  seedAmount: "20000000000",   // 20,000 USDT
  depositAmount: "5000000000", // 5,000 USDT
  tinyDeposit: "100",          // a holder worth far less than the Fluid minimum
  liquidation: [
    {"uniV3": [fluid, weth]},
    {"uniV3": [fluid, weth, usdt]},
  ],
  uniV3Fee: [
    [fluid, weth, 3000],
  ],
});
