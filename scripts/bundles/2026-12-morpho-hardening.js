// December 2026: in-place upgrade of 17 live mainnet Morpho strategies to the hardened bases
// (deposit tolerance, single fee reserve, decimals-scaled fee floor, pauseInvesting).
//
// The list is every live Morpho vault that holds real money or whose hard work or exit fails on
// its live implementation. Each proxy takes the leaf it already runs, rebuilt from this tree.
//
// Flags (see scripts/lib/strategy-upgrade-batch.js), all applied in the same Safe transaction
// as the upgrade:
//   hardWork      the live hard work reverts, so the vault's books are stale; the first hard
//                 work runs right behind upgrade()
//   stopInvesting the Morpho vault refuses withdrawals; the vault stops sending funds to the
//                 strategy and the strategy stops supplying
//   reprices      (rehearsal only) that first hard work is expected to mark the share price
//                 down to what the strategy really holds
//
// Deliberately not here: morpho_AR_USDC_mainnet (runs the sunset strategy), morpho_FA_USDC and
// morpho_AP_USDC (illiquid dust), and the dust vaults whose live build already behaves.
module.exports = {
  name: "2026-12-morpho-hardening",
  items: [
    // Morpho Vault V2 base (contracts/strategies/morpho/v2)
    { id: "USDC", vault: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE", implName: "MorphoVaultStrategyMainnet_PE_USDC_V2" },
    { id: "USDT", vault: "0x053c80eA73Dc6941F518a68E2FC52Ac45BDE7c9C", implName: "MorphoVaultStrategyMainnet_SHP_USDT_V2" },
    { id: "WETH", vault: "0xFE09e53A81Fe2808bc493ea64319109B5bAa573e", implName: "MorphoVaultStrategyMainnet_KPKY_ETH_V2" },
    { id: "morpho_BW_AUSD", vault: "0xCaBc1b2A7d623459Dfa029c25a38847F0B13d049", implName: "MorphoVaultStrategyMainnet_BW_AUSD_V2" },
    { id: "morpho_CR_USDC", vault: "0x99671dbf3D87C0b8f23E7Ea5B20CFAA6175578ca", implName: "MorphoVaultStrategyMainnet_CR_USDC_V2" },
    { id: "morpho_KPKY_USDC", vault: "0x180f6E72A19dA2A791d40433c619C553FE268d94", implName: "MorphoVaultStrategyMainnet_KPKY_USDC_V2" },
    { id: "morpho_KPKP_USDC", vault: "0x4292059EA6de854733C38f65259b9e8516FEB214", implName: "MorphoVaultStrategyMainnet_KPKP_USDC_V2" },
    { id: "morpho_KPKP_ETH", vault: "0xaFE99218186DF27a44F40Da4249e9E5cbDf712A8", implName: "MorphoVaultStrategyMainnet_KPKP_ETH_V2" },
    { id: "morpho_SHP_ETH", vault: "0xbf4C718EAEf89bA7ba330a256533d381EeD09Fe3", implName: "MorphoVaultStrategyMainnet_SHP_ETH_V2" },
    { id: "morpho_GP_ETH", vault: "0x73515227DB81b4F506cb24f077d391886DA789c9", implName: "MorphoVaultStrategyMainnet_GP_ETH_V2" },
    { id: "morpho_AD_USDC", vault: "0xb8251D5031b64DeCE863eA72a715F7b410659d87", implName: "MorphoVaultStrategyMainnet_AD_USDC_V2", hardWork: true },
    { id: "morpho_API3_USDC", vault: "0x47B8cdAe3BcEb0DA3236ACF2B288A01A81672AcC", implName: "MorphoVaultStrategyMainnet_API3_USDC_V2", hardWork: true, stopInvesting: true },
    { id: "morpho_HY_USDC", vault: "0xD02daFa6E9145ce1FAA786F80A50202E8a4255f8", implName: "MorphoVaultStrategyMainnet_HY_USDC_V2", hardWork: true, stopInvesting: true },
    // MetaMorpho base (contracts/strategies/morpho/MorphoVaultStrategyV2.sol)
    { id: "DAI", vault: "0xab7FA2B2985BCcfC13c6D86b1D5A17486ab1e04C", implName: "MorphoVaultStrategyV2Mainnet_GC_DAI" },
    { id: "WBTC", vault: "0x5d9d25c7C457dD82fc8668FFC6B9746b674d4EcB", implName: "MorphoVaultStrategyV2Mainnet_GC_WBTC" },
    { id: "morpho_RL_USDC", vault: "0x74935AF6714cDED7f7637dCEA30614B4341f432c", implName: "MorphoVaultStrategyV2Mainnet_RL_USDC", hardWork: true, reprices: true },
    { id: "morpho_9S_USDC", vault: "0x401a6262edaB0a4Fb2319ca29205aeC9e35E5f9B", implName: "MorphoVaultStrategyV2Mainnet_9S_USDC", hardWork: true },
  ],
};
