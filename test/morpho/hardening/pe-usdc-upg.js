const { roundTripSuite } = require("./upgrade-utils.js");

// Developed and tested at blockNumber 26553048

// Pendle Ecosystem USDC is a Morpho Vault V2 (the `morpho/v2/` base): in-place upgrade of
// the live strategy, then the ordinary deposit / hard work / withdraw path.
roundTripSuite({
  title: "Mainnet Morpho PE USDC: in-place upgrade and round trip",
  vaultAddress: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE",
  underlyingAddress: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_PE_USDC_V2"),
  depositAmount: 100000e6,
  expectedFloor: 1e4,
  exitRightAfterHardWork: true,
});
