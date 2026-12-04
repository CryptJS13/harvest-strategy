const { roundTripSuite } = require("./upgrade-utils.js");

// Developed and tested at blockNumber 26553048

// Gauntlet DAI Core is a MetaMorpho v1 vault with an open supply queue (the
// `MorphoVaultStrategyV2` base): in-place upgrade of the live strategy, then the ordinary
// deposit / hard work / withdraw path through the `maxDeposit` clamp.
roundTripSuite({
  title: "Mainnet Morpho GC DAI: in-place upgrade and round trip",
  vaultAddress: "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c",
  underlyingAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyV2Mainnet_GC_DAI"),
  depositAmount: "100000000000000000000000", // 100k DAI
  expectedFloor: 1e13,
});
