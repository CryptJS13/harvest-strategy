// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, fundEth, setTokenBalance, upgradeInPlace, decodeEvents,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

const Strategy = artifacts.require("MorphoVaultStrategyMainnet_PE_USDC_V2");

// Developed and tested at blockNumber 26553048

// Pendle Ecosystem USDC is a Morpho Vault V2. Its allocator can repoint the liquidity adapter
// with no timelock, which makes both refusals real rather than mocked:
// - an adapter that is not enabled makes every `deposit` revert in `allocateInternal`, so the
//   strategy's deposit fails inside its try and must be deferred;
// - no adapter at all, with the vault holding no idle USDC, makes every `withdraw` revert on
//   the final transfer, so the strategy's fee redemption is refused. The hard work must then
//   leave the fee pending and supply nothing - not even fresh deposits, which would otherwise
//   go into a vault that cannot pay them back out.
// Every test restores the adapter in a `finally`, so one failure does not cascade.
describe("Mainnet Morpho PE USDC: refused deposits and fee redemptions after an in-place upgrade", function() {
  const vaultAddress = "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE";
  const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const allocator = "0x73b40e49eb625e6b2ee8e41c8a5509f3e206a53b";
  const NOT_AN_ADAPTER = "0x0000000000000000000000000000000000000001";
  const NO_ADAPTER = "0x0000000000000000000000000000000000000000";
  const deposit = new BigNumber(10000e6);

  let farmer, governance;
  let underlying, vault, controller, strategy, morphoVault;
  let liquidityAdapter, liquidityData;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    const accounts = await web3.eth.getAccounts();
    farmer = accounts[1];
    underlying = await IERC20.at(usdc);
    vault = await IVault.at(vaultAddress);
    controller = await IController.at(addresses.Controller);
    ({ strategy, governance } = await upgradeInPlace(vault, Strategy));

    morphoVault = await strategy.morphoVault();
    liquidityAdapter = web3.eth.abi.decodeParameter("address",
      await web3.eth.call({ to: morphoVault, data: web3.eth.abi.encodeFunctionSignature("liquidityAdapter()") }));
    liquidityData = web3.eth.abi.decodeParameter("bytes",
      await web3.eth.call({ to: morphoVault, data: web3.eth.abi.encodeFunctionSignature("liquidityData()") }));
    await impersonates([allocator]);
    await fundEth(allocator);
    // start from a settled position: no vault buffer, no fee carried over
    await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
  });

  after(restoreFork);

  async function setAdapter(adapter, data) {
    const call = web3.eth.abi.encodeFunctionCall({
      name: "setLiquidityAdapterAndData", type: "function",
      inputs: [{ name: "newLiquidityAdapter", type: "address" }, { name: "newLiquidityData", type: "bytes" }],
    }, [adapter, data]);
    await web3.eth.sendTransaction({ from: allocator, to: morphoVault, data: call, gas: 1e6 });
  }

  async function restoreAdapter() {
    await setAdapter(liquidityAdapter, liquidityData);
  }

  async function farmerExitsInFull(amount) {
    const before = new BigNumber(await underlying.balanceOf(farmer));
    await vault.withdraw(new BigNumber(await vault.balanceOf(farmer)).toFixed(), { from: farmer, gas: 15e6 });
    const withdrawn = new BigNumber(await underlying.balanceOf(farmer)).minus(before);
    console.log("farmer deposited", amount.toFixed(), "withdrew", withdrawn.toFixed());
    Utils.assertBNGte(withdrawn, amount.minus(2));
  }

  it("A deposit refused inside the try is deferred, with the approval cleared", async function() {
    await setTokenBalance(underlying, farmer, deposit);
    await depositVault(farmer, underlying, vault, deposit.toFixed());
    try {
      // an address that is not an enabled adapter: allocateInternal reverts on every deposit
      await setAdapter(NOT_AN_ADAPTER, "0x");
      const sharesBefore = new BigNumber(await strategy.currentSupplied());
      // seconds after the settling hard work, so the fee is under the floor: the deposit is
      // what gets refused here, not a fee redemption
      const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      assert.equal(decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred").length, 0);
      const deferred = decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred");
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      console.log("SupplyDeferred:", deferred.map((e) => e.amount), " idle USDC:", idle.toFixed());
      assert.equal(deferred.length, 1, "expected one SupplyDeferred event");
      Utils.assertBNEq(deferred[0].amount, idle);
      Utils.assertBNGte(idle, deposit.times(0.99));
      // the approval made for the refused deposit was taken back
      Utils.assertBNEq(await underlying.allowance(strategy.address, morphoVault), 0);
      Utils.assertBNGte(new BigNumber(await strategy.currentSupplied()), sharesBefore);
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
    } finally {
      await restoreAdapter();
    }
  });

  it("The next hard work supplies the deferred deposit once the vault takes it again", async function() {
    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred").length, 0);
    Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
    await farmerExitsInFull(deposit);
  });

  it("A refused fee redemption keeps the fee pending and supplies nothing, fresh deposits included", async function() {
    await Utils.waitHours(24);
    await setTokenBalance(underlying, farmer, deposit);
    await depositVault(farmer, underlying, vault, deposit.toFixed());
    try {
      // no adapter and no idle USDC in the Morpho vault: every withdrawal fails on transfer
      await setAdapter(NO_ADAPTER, "0x");
      Utils.assertBNEq(await underlying.balanceOf(morphoVault), 0);
      const morphoShares = await IERC20.at(morphoVault);
      const sharesBefore = new BigNumber(await morphoShares.balanceOf(strategy.address));
      const pendingBefore = new BigNumber(await strategy.pendingFee());
      const storedBefore = new BigNumber(await strategy.storedSupplied());
      const bufferBefore = new BigNumber(await vault.underlyingBalanceInVault());

      const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      const feeDeferred = decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred");
      const supplyDeferred = decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred");
      const fee = new BigNumber(await strategy.pendingFee());
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      console.log("FeeRedeemDeferred:", feeDeferred.map((e) => e.amount), " SupplyDeferred:", supplyDeferred.map((e) => e.amount),
        " pendingFee:", fee.toFixed(), " floor:", new BigNumber(await strategy.feeFloor()).toFixed(), " idle:", idle.toFixed());
      assert.equal(feeDeferred.length, 1, "expected one FeeRedeemDeferred event");
      Utils.assertBNGt(new BigNumber(feeDeferred[0].amount), new BigNumber(await strategy.feeFloor()));
      // the accounting stays where the last completed hard work left it: the fee accrued in this
      // call is rolled back and storedSupplied is not moved
      Utils.assertBNEq(fee, pendingBefore);
      Utils.assertBNEq(await strategy.storedSupplied(), storedBefore);
      // the fee was not taken out of the fresh deposit, nothing went into the Morpho vault, and
      // what the vault invested came straight back to its buffer
      assert.equal(supplyDeferred.length, 1, "expected one SupplyDeferred event");
      Utils.assertBNGte(new BigNumber(supplyDeferred[0].amount), deposit.times(0.99));
      Utils.assertBNEq(idle, 0);
      Utils.assertBNGte(new BigNumber(await vault.underlyingBalanceInVault()), bufferBefore);
      // the pending fee is still fully backed by the position
      Utils.assertBNGte(new BigNumber(await strategy.storedSupplied()), fee);
      Utils.assertBNEq(await morphoShares.balanceOf(strategy.address), sharesBefore);
      Utils.assertBNEq(await underlying.balanceOf(morphoVault), 0);
      Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);

      // and the depositor gets all of it back while the Morpho vault is still refusing
      await farmerExitsInFull(deposit);
    } finally {
      await restoreAdapter();
    }
  });

  it("The deferred fee is paid once liquidity returns", async function() {
    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred").length, 0);
    const fee = new BigNumber(await strategy.pendingFee());
    console.log("pendingFee after liquidity returned:", fee.toFixed());
    Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), fee);
  });

  it("pauseInvesting stops supplying without touching the position; continueInvesting resumes", async function() {
    await setTokenBalance(underlying, farmer, deposit);
    await depositVault(farmer, underlying, vault, deposit.toFixed());
    const morphoShares = await IERC20.at(morphoVault);
    const shares = new BigNumber(await morphoShares.balanceOf(strategy.address));
    await strategy.pauseInvesting({ from: governance });
    assert.equal(await strategy.pausedInvesting(), true);
    Utils.assertBNEq(await morphoShares.balanceOf(strategy.address), shares);

    await Utils.waitHours(24);
    await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    const idle = new BigNumber(await underlying.balanceOf(strategy.address));
    console.log("paused hard work: idle", idle.toFixed(), "pendingFee", new BigNumber(await strategy.pendingFee()).toFixed());
    Utils.assertBNGte(idle, deposit.times(0.99));
    // the fee is still paid from the position while paused
    Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), new BigNumber(await strategy.pendingFee()));

    await strategy.continueInvesting({ from: governance });
    await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
  });
});
