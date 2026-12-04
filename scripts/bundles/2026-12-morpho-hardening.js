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
//   depositsDeferred (rehearsal only) the Morpho vault takes no deposit, or only part of one;
//                 what it does not take stays idle in the strategy and remains withdrawable
//
// codeHash pins the build: the hash of the implementation's runtime code without its metadata,
// as compiled from dev with harvestfi/harvest-strategy#28 merged. Scripts 11 and 12 refuse an
// artifact compiled from any other state of the source.
//
// Deliberately not here: morpho_AR_USDC_mainnet (runs the sunset strategy), morpho_FA_USDC and
// morpho_AP_USDC (illiquid dust), and the dust vaults whose live build already behaves.
module.exports = {
  name: "2026-12-morpho-hardening",
  items: [
    // Morpho Vault V2 base (contracts/strategies/morpho/v2)
    {
      id: "USDC", vault: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE",
      implName: "MorphoVaultStrategyMainnet_PE_USDC_V2",
      codeHash: "0xa8851604e567252bd814954525d70eeafb203ea29119a004d0bd75ad512129af",
    },
    {
      id: "USDT", vault: "0x053c80eA73Dc6941F518a68E2FC52Ac45BDE7c9C",
      implName: "MorphoVaultStrategyMainnet_SHP_USDT_V2",
      codeHash: "0xc9ac5c3eb8b73614f0bbafbb99b458d3c77594e6cab80c81985a98f7164a1711",
    },
    {
      id: "WETH", vault: "0xFE09e53A81Fe2808bc493ea64319109B5bAa573e",
      implName: "MorphoVaultStrategyMainnet_KPKY_ETH_V2",
      codeHash: "0x4114a1eb228822a135af2d85bb926164cdf8c398caddb15059de44bffbba0302",
    },
    {
      id: "morpho_BW_AUSD", vault: "0xCaBc1b2A7d623459Dfa029c25a38847F0B13d049",
      implName: "MorphoVaultStrategyMainnet_BW_AUSD_V2",
      codeHash: "0x31b87153dc0779107e855ba569e15ebafe519a626b76fcc84cc564b9b1731799",
    },
    {
      id: "morpho_CR_USDC", vault: "0x99671dbf3D87C0b8f23E7Ea5B20CFAA6175578ca",
      implName: "MorphoVaultStrategyMainnet_CR_USDC_V2",
      codeHash: "0xf8e53ddefc869ce231f31e092feeafea7308d96281238893caefc8dfd493263d",
    },
    {
      id: "morpho_KPKY_USDC", vault: "0x180f6E72A19dA2A791d40433c619C553FE268d94",
      implName: "MorphoVaultStrategyMainnet_KPKY_USDC_V2",
      codeHash: "0x2cb6ff6f4c351d9c3f77c3fdc95dcbf5d41bb0680f003aeed3cc2f25fd68666a",
    },
    {
      id: "morpho_KPKP_USDC", vault: "0x4292059EA6de854733C38f65259b9e8516FEB214",
      implName: "MorphoVaultStrategyMainnet_KPKP_USDC_V2",
      codeHash: "0xedd95ab7e91c75d9000e97c4bb4e8b9d201ef6437d74edffd9dd857052235f9a",
    },
    {
      id: "morpho_KPKP_ETH", vault: "0xaFE99218186DF27a44F40Da4249e9E5cbDf712A8",
      implName: "MorphoVaultStrategyMainnet_KPKP_ETH_V2",
      codeHash: "0x072a163b974a7ccab457bd634be2a8399445dea033e63bdaeaccee1a6762978d",
    },
    {
      id: "morpho_SHP_ETH", vault: "0xbf4C718EAEf89bA7ba330a256533d381EeD09Fe3",
      implName: "MorphoVaultStrategyMainnet_SHP_ETH_V2",
      codeHash: "0x29ca94bac1c394c8de214b3bb5e4db6d550038396aa28a84bb1f9fbf5a9ccd12",
    },
    {
      id: "morpho_GP_ETH", vault: "0x73515227DB81b4F506cb24f077d391886DA789c9",
      implName: "MorphoVaultStrategyMainnet_GP_ETH_V2",
      codeHash: "0x32257b75a5437d98f80796c758a6c1f913ccc0fd64239d2d864e2331bcce9abc",
    },
    {
      id: "morpho_AD_USDC", vault: "0xb8251D5031b64DeCE863eA72a715F7b410659d87",
      implName: "MorphoVaultStrategyMainnet_AD_USDC_V2",
      codeHash: "0x35773502b519cc6c1eb51422a07c840abd388c8c010a58545929d0fdd14b1fa0",
      hardWork: true, depositsDeferred: true,
    },
    {
      id: "morpho_API3_USDC", vault: "0x47B8cdAe3BcEb0DA3236ACF2B288A01A81672AcC",
      implName: "MorphoVaultStrategyMainnet_API3_USDC_V2",
      codeHash: "0x6948e3297a605a2dd30ceb9fbf56682bbc61c99c3809fffedc7b7d7fc0d31d6e",
      hardWork: true, stopInvesting: true,
    },
    {
      id: "morpho_HY_USDC", vault: "0xD02daFa6E9145ce1FAA786F80A50202E8a4255f8",
      implName: "MorphoVaultStrategyMainnet_HY_USDC_V2",
      codeHash: "0xa395adc76d64d0ef360720ba0566caddefffd18b48dca1b49f3e8f99d89cf3fc",
      hardWork: true, stopInvesting: true,
    },
    // MetaMorpho base (contracts/strategies/morpho/MorphoVaultStrategyV2.sol)
    {
      id: "DAI", vault: "0xab7FA2B2985BCcfC13c6D86b1D5A17486ab1e04C",
      implName: "MorphoVaultStrategyV2Mainnet_GC_DAI",
      codeHash: "0xe7ab5d0b05f15cfc9d12af2dbbbfd3726bde8504c2f543efc0cda0b432eed5bf",
    },
    {
      id: "WBTC", vault: "0x5d9d25c7C457dD82fc8668FFC6B9746b674d4EcB",
      implName: "MorphoVaultStrategyV2Mainnet_GC_WBTC",
      codeHash: "0x7d1125ad4383af912c0f4eff8c73a8bfff09c2218e635774855d119a56427ee7",
      depositsDeferred: true,
    },
    {
      id: "morpho_RL_USDC", vault: "0x74935AF6714cDED7f7637dCEA30614B4341f432c",
      implName: "MorphoVaultStrategyV2Mainnet_RL_USDC",
      codeHash: "0x493d68497b6b0c6903b6a295fe2cd1b82c0e913d03ffd247aabf24771d0c19d0",
      hardWork: true, reprices: true, depositsDeferred: true,
    },
    {
      id: "morpho_9S_USDC", vault: "0x401a6262edaB0a4Fb2319ca29205aeC9e35E5f9B",
      implName: "MorphoVaultStrategyV2Mainnet_9S_USDC",
      codeHash: "0x5be7b947d4b9233f469f1b1330206d2d5263eb2931041e4127ab8951ec4a007d",
      hardWork: true, depositsDeferred: true,
    },
  ],
};
