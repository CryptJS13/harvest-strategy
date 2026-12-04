// Utilities
const Utils = require("../../utilities/Utils.js");
const { impersonates, depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, forkAt, fundEth, setTokenBalance, upgradeInPlace, decodeEvents,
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
//   the final transfer, so the strategy's fee redemption fails inside its try and must be
//   deferred until liquidity returns.
describe("Mainnet Morpho PE USDC: refused deposits and fee redemptions after an in-place upgrade", function() {
  const vaultAddress = "0xf0358e8c3CD5Fa238a29301d0bEa3D63A17bEdBE";
  const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const allocator = "0x73b40e49eb625e6b2ee8e41c8a5509f3e206a53b";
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
    await setTokenBalance(underlying, farmer, deposit);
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

  async function setAdapter(adapter, data) {
    const call = web3.eth.abi.encodeFunctionCall({
      name: "setLiquidityAdapterAndData", type: "function",
      inputs: [{ name: "newLiquidityAdapter", type: "address" }, { name: "newLiquidityData", type: "bytes" }],
    }, [adapter, data]);
    await web3.eth.sendTransaction({ from: allocator, to: morphoVault, data: call, gas: 1e6 });
  }

  it("A deposit refused inside the try is deferred, with the approval cleared", async function() {
    await depositVault(farmer, underlying, vault, deposit.toFixed());
    // an address that is not an enabled adapter: allocateInternal reverts on every deposit
    await setAdapter("0x0000000000000000000000000000000000000001", "0x");

    const suppliedBefore = new BigNumber(await strategy.currentSupplied());
    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    const deferred = decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred");
    const idle = new BigNumber(await underlying.balanceOf(strategy.address));
    console.log("SupplyDeferred:", deferred.map((e) => e.amount), " idle USDC:", idle.toFixed());
    assert.equal(deferred.length, 1, "expected one SupplyDeferred event");
    Utils.assertBNEq(deferred[0].amount, idle);
    Utils.assertBNGte(idle, deposit.times(0.99));
    // the approval made for the refused deposit was taken back
    Utils.assertBNEq(await underlying.allowance(strategy.address, morphoVault), 0);
    Utils.assertBNGte(new BigNumber(await strategy.currentSupplied()), suppliedBefore);
    Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
  });

  it("The next hard work supplies the deferred deposit once the vault takes it again", async function() {
    await setAdapter(liquidityAdapter, liquidityData);
    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred").length, 0);
    Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
    Utils.assertBNGte(new BigNumber(await strategy.storedSupplied()), deposit);
  });

  it("A refused fee redemption is deferred and the hard work still succeeds", async function() {
    await Utils.waitHours(24);
    // no adapter and no idle USDC in the Morpho vault: every withdrawal fails on transfer
    await setAdapter("0x0000000000000000000000000000000000000000", "0x");
    const morphoIdle = new BigNumber(await underlying.balanceOf(morphoVault));
    Utils.assertBNEq(morphoIdle, 0);

    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    const deferred = decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred");
    const fee = new BigNumber(await strategy.pendingFee());
    console.log("FeeRedeemDeferred:", deferred.map((e) => e.amount), " pendingFee:", fee.toFixed(),
      " floor:", new BigNumber(await strategy.feeFloor()).toFixed());
    assert.equal(deferred.length, 1, "expected one FeeRedeemDeferred event");
    Utils.assertBNEq(deferred[0].amount, fee);
    Utils.assertBNGt(fee, new BigNumber(await strategy.feeFloor()));
    Utils.assertBNGt(new BigNumber(await vault.getPricePerFullShare()), 0);
  });

  it("The deferred fee is paid once liquidity returns", async function() {
    await setAdapter(liquidityAdapter, liquidityData);
    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred").length, 0);
    const fee = new BigNumber(await strategy.pendingFee());
    console.log("pendingFee after liquidity returned:", fee.toFixed());
    Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), fee);
  });
});
