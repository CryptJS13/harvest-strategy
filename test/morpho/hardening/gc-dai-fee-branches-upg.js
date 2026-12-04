// Utilities
const Utils = require("../../utilities/Utils.js");
const { depositVault } = require("../../utilities/hh-utils.js");
const {
  AUDIT_BLOCK, restoreFork, forkAt, setTokenBalance, upgradeInPlace, decodeEvents, drainWithdrawQueue, restoreSlots,
} = require("./upgrade-utils.js");

const addresses = require("../../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20");
const IVault = artifacts.require("IVault");
const IController = artifacts.require("IController");

const Strategy = artifacts.require("MorphoVaultStrategyV2Mainnet_GC_DAI");

// Developed and tested at blockNumber 26553048

// The fee branches on a MetaMorpho-base leaf (Gauntlet DAI Core through MorphoVaultStrategyV2):
// - a refused fee redemption. Gauntlet DAI Core cannot be drained by borrowing (its first
//   withdraw-queue market is an idle market with no collateral), so each withdraw-queue
//   market's `totalBorrowAssets` in Morpho Blue's storage is set equal to its supply, leaving no
//   liquidity, and the exact slots are written back afterwards. Nothing writes to those markets
//   in between - every Morpho call in the window reverts - so the restore is exact.
// - the redeem-every-share branch, reached when the fee is at least `storedSupplied()`: after a
//   full exit (`storedSupplied() == 0`), Morpho vault shares are given to the strategy and a
//   hard work must redeem all of them, pay 15% of their value as the fee, and re-supply the rest.
describe("Mainnet Morpho GC DAI: fee branches on a MetaMorpho-base leaf after an in-place upgrade", function() {
  const vaultAddress = "0xab7fa2b2985bccfc13c6d86b1d5a17486ab1e04c";
  const dai = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const deposit = new BigNumber("1000000000000000000000"); // 1000 DAI, the donation
  // the Harvest vault sits below its 3% buffer, so a deposit must be large enough for part of it
  // to be invested into the strategy at all
  const farmerDeposit = new BigNumber("20000000000000000000000"); // 20k DAI

  let farmer, donor, governance;
  let underlying, vault, controller, strategy, morphoVault;

  before(async function() {
    await forkAt(AUDIT_BLOCK);
    const accounts = await web3.eth.getAccounts();
    farmer = accounts[1];
    donor = accounts[2];
    underlying = await IERC20.at(dai);
    vault = await IVault.at(vaultAddress);
    controller = await IController.at(addresses.Controller);
    ({ strategy, governance } = await upgradeInPlace(vault, Strategy));
    morphoVault = await strategy.morphoVault();
    await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
  });

  after(restoreFork);

  it("A refused fee redemption keeps the fee pending and supplies nothing; the depositor exits in full", async function() {
    await Utils.waitHours(24);
    await setTokenBalance(underlying, farmer, farmerDeposit);
    await depositVault(farmer, underlying, vault, farmerDeposit.toFixed());
    const morphoShares = await IERC20.at(morphoVault);
    const sharesBefore = new BigNumber(await morphoShares.balanceOf(strategy.address));
    const pendingBefore = new BigNumber(await strategy.pendingFee());
    const storedBefore = new BigNumber(await strategy.storedSupplied());
    const toInvest = new BigNumber(await vault.availableToInvestOut());
    console.log("vault buffer", new BigNumber(await vault.underlyingBalanceInVault()).toFixed(), "available to invest", toInvest.toFixed());
    Utils.assertBNGt(toInvest, 0);
    const saved = [];
    try {
      await drainWithdrawQueue(morphoVault, saved);
      const bufferBefore = new BigNumber(await vault.underlyingBalanceInVault());
      const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
      const feeDeferred = decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred");
      const supplyDeferred = decodeEvents(receipt, strategy.address, Strategy, "SupplyDeferred");
      const fee = new BigNumber(await strategy.pendingFee());
      const idle = new BigNumber(await underlying.balanceOf(strategy.address));
      console.log("FeeRedeemDeferred:", feeDeferred.map((e) => e.amount), " SupplyDeferred:", supplyDeferred.map((e) => e.amount),
        " pendingFee:", fee.toFixed(), " idle:", idle.toFixed());
      assert.equal(feeDeferred.length, 1, "expected the fee redemption to be refused");
      Utils.assertBNGt(new BigNumber(feeDeferred[0].amount), new BigNumber(await strategy.feeFloor()));
      Utils.assertBNEq(fee, pendingBefore);
      Utils.assertBNEq(await strategy.storedSupplied(), storedBefore);
      assert.equal(supplyDeferred.length, 1);
      // what the vault invested came straight back to its buffer; nothing stays in the strategy
      Utils.assertBNEq(idle, 0);
      Utils.assertBNGte(new BigNumber(supplyDeferred[0].amount), toInvest);
      // (reward proceeds sold in the same hard work come back with it)
      Utils.assertBNGte(new BigNumber(await vault.underlyingBalanceInVault()), bufferBefore);
      // the pending fee is still fully backed by the position the strategy holds
      Utils.assertBNGte(new BigNumber(await strategy.storedSupplied()), fee);
      Utils.assertBNEq(await morphoShares.balanceOf(strategy.address), sharesBefore);

      const before = new BigNumber(await underlying.balanceOf(farmer));
      await vault.withdraw(new BigNumber(await vault.balanceOf(farmer)).toFixed(), { from: farmer, gas: 15e6 });
      const withdrawn = new BigNumber(await underlying.balanceOf(farmer)).minus(before);
      console.log("farmer deposited", farmerDeposit.toFixed(), "withdrew", withdrawn.toFixed());
      Utils.assertBNGte(withdrawn, farmerDeposit.minus(2));
    } finally {
      await restoreSlots(saved);
    }

    // with liquidity back, the next hard work pays the fee
    const receipt = await controller.doHardWork(vault.address, { from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred").length, 0);
    Utils.assertBNGte(new BigNumber(await strategy.feeFloor()), new BigNumber(await strategy.pendingFee()));
  });

  it("When the fee is at least storedSupplied(), every share is redeemed, 15% is paid and the rest re-supplied", async function() {
    await vault.withdrawAll({ from: governance, gas: 15e6 });
    Utils.assertBNEq(await strategy.storedSupplied(), 0);
    const kept = new BigNumber(await strategy.pendingFee());

    // give the strategy Morpho vault shares out of nowhere
    await setTokenBalance(underlying, donor, deposit);
    await underlying.approve(morphoVault, deposit.toFixed(), { from: donor });
    const metaMorpho = new web3.eth.Contract([{ name: "deposit", type: "function", stateMutability: "nonpayable",
      inputs: [{ name: "assets", type: "uint256" }, { name: "receiver", type: "address" }], outputs: [{ name: "", type: "uint256" }] }], morphoVault);
    await metaMorpho.methods.deposit(deposit.toFixed(), strategy.address).send({ from: donor, gas: 3e6 });
    const morphoShares = await IERC20.at(morphoVault);
    const donated = new BigNumber(await morphoShares.balanceOf(strategy.address));
    Utils.assertBNGt(donated, 0);

    // straight on the strategy, so the vault does not push its own balance in first
    const value = new BigNumber(await strategy.currentSupplied());
    const receipt = await strategy.doHardWork({ from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred").length, 0);

    // the redemption took every donated share
    const withdrawTopic = web3.utils.keccak256("Withdraw(address,address,address,uint256,uint256)");
    const ownerTopic = web3.eth.abi.encodeParameter("address", strategy.address);
    const withdrawals = receipt.receipt.rawLogs.filter((l) => l.address.toLowerCase() === morphoVault.toLowerCase()
      && l.topics[0] === withdrawTopic && l.topics[3] === ownerTopic);
    assert.equal(withdrawals.length, 1, "expected one Morpho withdrawal by the strategy");
    const redeemed = web3.eth.abi.decodeParameters(["uint256", "uint256"], withdrawals[0].data);
    Utils.assertBNEq(redeemed[1], donated);

    // the fee paid is the old kept fee plus 15% of the donation's value
    // ProfitLogInReward(address indexed rewardToken, uint256 profitAmount, uint256 feeAmount, uint256 timestamp)
    const profitTopic = web3.utils.keccak256("ProfitLogInReward(address,uint256,uint256,uint256)");
    const daiTopic = web3.eth.abi.encodeParameter("address", dai);
    const profits = receipt.receipt.rawLogs.filter((l) => l.address.toLowerCase() === strategy.address.toLowerCase()
      && l.topics[0] === profitTopic && l.topics[1] === daiTopic)
      .map((l) => web3.eth.abi.decodeParameters(["uint256", "uint256", "uint256"], l.data));
    assert.equal(profits.length, 1, "expected one fee notification in DAI");
    const paid = new BigNumber(profits[0][0]).times(1500).div(10000);
    const expected = kept.plus(value.times(1500).div(10000));
    console.log("donated value", value.toFixed(), "kept fee", kept.toFixed(), "fee paid", paid.toFixed(), "expected", expected.toFixed());
    // within a millionth: the donation earns a block of interest between the read and the hard work
    assert.isTrue(paid.minus(expected).abs().lte(expected.times(1e-6)), `fee paid ${paid.toFixed()} vs expected ${expected.toFixed()}`);
    Utils.assertBNEq(await strategy.pendingFee(), 0);

    // and the rest went back into the Morpho vault
    const supplied = new BigNumber(await strategy.currentSupplied());
    console.log("re-supplied", supplied.toFixed());
    Utils.assertBNGte(supplied, value.minus(expected).times(0.99999));
    Utils.assertBNGte(value.plus(kept).times(1.01), supplied);
  });

  it("When the whole position is worth less than the pending fee, all of it is paid and the rest stays pending", async function() {
    // Stands in for a loss: a pending fee larger than everything the strategy holds, which is
    // the only way the redeem-every-share branch can come up short.
    await vault.withdrawAll({ from: governance, gas: 15e6 });
    const PENDING_FEE_SLOT = "0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97";
    const owed = deposit.times(2); // 2000 DAI owed against a 1000 DAI position
    await hre.network.provider.send("hardhat_setStorageAt", [strategy.address, PENDING_FEE_SLOT,
      web3.utils.padLeft(web3.utils.numberToHex(owed.toFixed()), 64)]);
    // the vault keeps nothing in the strategy, so only the donated shares back the fee
    await setTokenBalance(underlying, donor, deposit);
    await underlying.approve(morphoVault, deposit.toFixed(), { from: donor });
    const metaMorpho = new web3.eth.Contract([{ name: "deposit", type: "function", stateMutability: "nonpayable",
      inputs: [{ name: "assets", type: "uint256" }, { name: "receiver", type: "address" }], outputs: [{ name: "", type: "uint256" }] }], morphoVault);
    await metaMorpho.methods.deposit(deposit.toFixed(), strategy.address).send({ from: donor, gas: 3e6 });
    const morphoShares = await IERC20.at(morphoVault);
    const donated = new BigNumber(await morphoShares.balanceOf(strategy.address));
    const idleBefore = new BigNumber(await underlying.balanceOf(strategy.address));
    const value = new BigNumber(await strategy.currentSupplied());
    const accrued = value.times(1500).div(10000);

    const receipt = await strategy.doHardWork({ from: governance, gas: 15e6 });
    assert.equal(decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred").length, 0);
    const pending = new BigNumber(await strategy.pendingFee());
    console.log("owed", owed.toFixed(), "+ accrued", accrued.toFixed(), "position", value.toFixed(), "-> still pending", pending.toFixed());
    // every donated share was redeemed (reward proceeds may be supplied again afterwards)...
    const withdrawTopic = web3.utils.keccak256("Withdraw(address,address,address,uint256,uint256)");
    const ownerTopic = web3.eth.abi.encodeParameter("address", strategy.address);
    const withdrawals = receipt.receipt.rawLogs.filter((l) => l.address.toLowerCase() === morphoVault.toLowerCase()
      && l.topics[0] === withdrawTopic && l.topics[3] === ownerTopic);
    assert.equal(withdrawals.length, 1);
    Utils.assertBNEq(web3.eth.abi.decodeParameters(["uint256", "uint256"], withdrawals[0].data)[1], donated);
    // ...all of it went to the fee, and what the position could not cover stays owed
    const expectedLeft = owed.plus(accrued).minus(value);
    assert.isTrue(pending.minus(expectedLeft).abs().lte(expectedLeft.times(1e-6)), `pending ${pending.toFixed()} vs ${expectedLeft.toFixed()}`);
    // the payment is exactly what the redemption brought in: idle underlying that was already
    // there (idleBefore) is not taken towards the fee while the strategy holds shares
    const profitTopic = web3.utils.keccak256("ProfitLogInReward(address,uint256,uint256,uint256)");
    const daiTopic = web3.eth.abi.encodeParameter("address", dai);
    const profits = receipt.receipt.rawLogs.filter((l) => l.address.toLowerCase() === strategy.address.toLowerCase()
      && l.topics[0] === profitTopic && l.topics[1] === daiTopic)
      .map((l) => web3.eth.abi.decodeParameters(["uint256", "uint256", "uint256"], l.data));
    assert.equal(profits.length, 1);
    const paid = new BigNumber(profits[0][0]).times(1500).div(10000);
    const received = new BigNumber(web3.eth.abi.decodeParameters(["uint256", "uint256"], withdrawals[0].data)[0]);
    console.log("idle before", idleBefore.toFixed(), "redeemed", received.toFixed(), "fee paid", paid.toFixed());
    assert.isTrue(paid.minus(received).abs().lte(2), `fee paid ${paid.toFixed()} vs redeemed ${received.toFixed()}`);
  });

  it("After a loss, a stale-high storedSupplied does not make a liquid vault look like a refusal", async function() {
    // Stands in for a large loss: storedSupplied far above what the position is worth, and a
    // pending fee in between. withdraw(fee) is then refused for want of shares, not liquidity;
    // the strategy must fall back to redeeming the whole position instead of deferring forever.
    await vault.withdrawAll({ from: governance, gas: 15e6 });
    await setTokenBalance(underlying, donor, deposit);
    await underlying.approve(morphoVault, deposit.toFixed(), { from: donor });
    const metaMorpho = new web3.eth.Contract([{ name: "deposit", type: "function", stateMutability: "nonpayable",
      inputs: [{ name: "assets", type: "uint256" }, { name: "receiver", type: "address" }], outputs: [{ name: "", type: "uint256" }] }], morphoVault);
    await metaMorpho.methods.deposit(deposit.toFixed(), strategy.address).send({ from: donor, gas: 3e6 });
    const morphoShares = await IERC20.at(morphoVault);
    const donated = new BigNumber(await morphoShares.balanceOf(strategy.address));
    const STORED_SUPPLIED_SLOT = "0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2";
    const PENDING_FEE_SLOT = "0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97";
    const word = (v) => web3.utils.padLeft(web3.utils.numberToHex(new BigNumber(v).toFixed()), 64);
    await hre.network.provider.send("hardhat_setStorageAt", [strategy.address, STORED_SUPPLIED_SLOT, word(deposit.times(1e6))]);
    await hre.network.provider.send("hardhat_setStorageAt", [strategy.address, PENDING_FEE_SLOT, word(deposit.times(2))]);
    const value = new BigNumber(await strategy.currentSupplied());

    const receipt = await strategy.doHardWork({ from: governance, gas: 15e6 });
    const deferred = decodeEvents(receipt, strategy.address, Strategy, "FeeRedeemDeferred");
    const pending = new BigNumber(await strategy.pendingFee());
    console.log("stale storedSupplied", deposit.times(1e6).toFixed(), "position", value.toFixed(), "owed", deposit.times(2).toFixed(),
      "-> FeeRedeemDeferred", deferred.length, "still pending", pending.toFixed());
    assert.equal(deferred.length, 0, "a liquid vault must not be reported as refusing");
    const withdrawTopic = web3.utils.keccak256("Withdraw(address,address,address,uint256,uint256)");
    const ownerTopic = web3.eth.abi.encodeParameter("address", strategy.address);
    const withdrawals = receipt.receipt.rawLogs.filter((l) => l.address.toLowerCase() === morphoVault.toLowerCase()
      && l.topics[0] === withdrawTopic && l.topics[3] === ownerTopic);
    assert.equal(withdrawals.length, 1);
    Utils.assertBNEq(web3.eth.abi.decodeParameters(["uint256", "uint256"], withdrawals[0].data)[1], donated);
    const expectedLeft = deposit.times(2).minus(value);
    assert.isTrue(pending.minus(expectedLeft).abs().lte(expectedLeft.times(1e-6)), `pending ${pending.toFixed()} vs ${expectedLeft.toFixed()}`);
    // and the completed hard work brings storedSupplied back to what the position is worth
    Utils.assertBNGte(deposit, new BigNumber(await strategy.storedSupplied()));
  });
});
