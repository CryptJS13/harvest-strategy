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

// On GC DAI the fee crosses the 1e13 floor within a second, so the case above can only show the
// fee being paid. The live morpho_GauntletDAI vault (the MetaMorpho V1 base, same Morpho vault)
// holds about a dollar, so with a 10 DAI deposit an exit in the block after a hard work leaves a
// real, non-zero fee under the floor - the keep-back case on an 18-decimal MetaMorpho leaf.
roundTripSuite({
  title: "Mainnet Morpho GauntletDAI (MetaMorpho V1 base): in-place upgrade, round trip and sub-floor keep-back",
  vaultAddress: "0x2827DdabE84691def2cdA14FD8FF817009093212",
  underlyingAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_GC_DAI"),
  depositAmount: "10000000000000000000", // 10 DAI
  expectedFloor: 1e13,
  exitRightAfterHardWork: true,
});
