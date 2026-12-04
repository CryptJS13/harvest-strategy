// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, fundEth, setTokenBalance, upgradeInPlace, decodeEvents,
  drainWithdrawQueue, restoreSlots, setLiquidityAdapter, liquidityAdapterOf,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

// Developed and tested at blockNumber 26553048

// After `emergencyExit` the strategy holds no Morpho shares and its pending fee is backed by idle
// underlying alone. Anyone can still hand it Morpho shares. If the Morpho vault then refuses to pay
// out, a hard work takes the refusal path - and must not hand back the idle that backs the fee:
// that would leave `pendingFee` unbacked and the vault's total too high by it, so holders exiting
// before the next completed hard work would be paid part of the fee by those who stay. The
// refused hard work keeps back whatever part of the fee `storedSupplied()` does not cover - here,
// all of it.
function exitedDonationSuite({ title, vaultAddress, StrategyArtifact, deposit, donation, refuse }) {
  describe(title, function() {
    let holder, donor, governance;
    let underlying, vault, controller, strategy, morphoVault;

    before(async function() {
      await forkAt(AUDIT_BLOCK);
      const accounts = await web3.eth.getAccounts();
      [holder, donor] = [accounts[7], accounts[8]];
      vault = await IVault.at(vaultAddress);
      controller = await IController.at(addresses.Controller);
      underlying = await IERC20.at(await vault.underlying());
      ({ strategy, governance } = await upgradeInPlace(vault, StrategyArtifact));
      morphoVault = await strategy.morphoVault();

      await setTokenBalance(underlying, holder, deposit);
      await depositVault(holder, underlying, vault, deposit.toFixed());
      await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      await Utils.waitHours(24);
      await strategy.emergencyExit({ from: governance, gas: 15e6 });
      const fee = new BigNumber(await strategy.pendingFee());
      console.log("    after emergencyExit: pendingFee", fee.toFixed(), "floor", new BigNumber(await strategy.feeFloor()).toFixed(),
        "idle", new BigNumber(await underlying.balanceOf(strategy.address)).toFixed());
      Utils.assertBNGt(fee, new BigNumber(await strategy.feeFloor()));
      Utils.assertBNEq(await strategy.storedSupplied(), 0);
    });

    after(restoreFork);

    async function holderExits() {
      const before = new BigNumber(await underlying.balanceOf(holder));
      await vault.withdraw(new BigNumber(await vault.balanceOf(holder)).toFixed(), { from: holder, gas: 15e6 });
      return new BigNumber(await underlying.balanceOf(holder)).minus(before);
    }

    it("A refused hard work keeps the fee's idle backing, and a holder exiting meanwhile is not overpaid", async function() {
      // a third party hands the exited strategy some Morpho vault shares
      await setTokenBalance(underlying, donor, donation);
      await underlying.approve(morphoVault, donation.toFixed(), { from: donor });
      const deposit4626 = web3.eth.abi.encodeFunctionCall({ name: "deposit", type: "function",
        inputs: [{ name: "assets", type: "uint256" }, { name: "receiver", type: "address" }] }, [donation.toFixed(), strategy.address]);
      await web3.eth.sendTransaction({ from: donor, to: morphoVault, data: deposit4626, gas: 3e6 });
      Utils.assertBNGt(new BigNumber(await (await IERC20.at(morphoVault)).balanceOf(strategy.address)), 0);

      let windowGot;
      const restore = await refuse({ morphoVault, underlying });
      try {
        const fee = new BigNumber(await strategy.pendingFee());
        const priceBefore = new BigNumber(await vault.getPricePerFullShare());
        const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
        const feeDeferred = decodeEvents(receipt, strategy.address, StrategyArtifact, "FeeRedeemDeferred");
        const handedBack = decodeEvents(receipt, strategy.address, StrategyArtifact, "SupplyDeferred");
        const idle = new BigNumber(await underlying.balanceOf(strategy.address));
        console.log("    refused hard work: FeeRedeemDeferred", feeDeferred.map((e) => e.amount), "handed back", handedBack.map((e) => e.amount),
          "| idle", idle.toFixed(), "pendingFee", new BigNumber(await strategy.pendingFee()).toFixed(),
          "| share price", priceBefore.toFixed(), "->", new BigNumber(await vault.getPricePerFullShare()).toFixed());
        assert.equal(feeDeferred.length, 1, "expected the fee redemption to be refused");
        // the fee keeps exactly its idle backing; everything else went back to the vault
        Utils.assertBNEq(await strategy.pendingFee(), fee);
        Utils.assertBNEq(idle, fee);
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);

        const snapshot = await hre.network.provider.send("evm_snapshot", []);
        windowGot = await holderExits();
        await hre.network.provider.send("evm_revert", [snapshot]);
      } finally {
        await restore();
      }

      // liquidity returns: the donated position pays what it can, then the rest comes from idle
      for (let i = 0; i < 2; i++) {
        await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      }
      Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), new BigNumber(await strategy.pendingFee()));
      const afterGot = await holderExits();
      console.log("    holder exiting in the window gets", windowGot.toFixed(), "| after the fee is charged", afterGot.toFixed());
      // no more in the window than once the fee has been charged (a millionth for rounding)
      Utils.assertBNGte(afterGot.plus(deposit.times(1e-6)), windowGot);
    });
  });
}

exitedDonationSuite({
  title: "Mainnet Morpho PE USDC: exited strategy, donated shares, refusing Morpho vault",
  vaultAddress: "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyMainnet_PE_USDC_V2"),
  deposit: new BigNumber(100000e6),
  donation: new BigNumber(1e6),
  refuse: async ({ morphoVault, underlying }) => {
    const allocator = "0x73b40e49eb625e6b2ee8e41c8a5509f3e206a53b";
    await impersonates([allocator]);
    await fundEth(allocator);
    const original = await liquidityAdapterOf(morphoVault);
    await setLiquidityAdapter(morphoVault, allocator, "0x0000000000000000000000000000000000000000", "0x");
    Utils.assertBNEq(await underlying.balanceOf(morphoVault), 0);
    return async () => setLiquidityAdapter(morphoVault, allocator, original.adapter, original.data);
  },
});

exitedDonationSuite({
  title: "Mainnet Morpho GC DAI (MetaMorpho): exited strategy, donated shares, drained withdraw queue",
  vaultAddress: "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c",
  StrategyArtifact: artifacts.require("MorphoVaultStrategyV2Mainnet_GC_DAI"),
  deposit: new BigNumber("100000000000000000000000"),
  donation: new BigNumber("1000000000000000000"),
  refuse: async ({ morphoVault }) => {
    const saved = [];
    try {
      await drainWithdrawQueue(morphoVault, saved);
    } catch (e) {
      await restoreSlots(saved);
      throw e;
    }
    return async () => restoreSlots(saved);
  },
});
