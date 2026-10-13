import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, erc20Abi, type Address } from "viem";
import { approvalCalls } from "../src/markets/approval.ts";
import { accrue, positionMetrics, rateToApy, toAssetsDown, toAssetsUp, toSharesDown, WAD, wTaylorCompounded } from "../src/markets/morpho/math.ts";

const TOKEN: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const SPENDER: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";

test("share conversion rounds in the protocol's favour and includes virtual shares", () => {
  // 1000 assets over 1000e6 shares (+1 virtual asset, +1e6 virtual shares): 1.5e6 shares = 1.5 assets.
  assert.equal(toAssetsDown(1_500_000n, 1000n, 1_000_000_000n), 1n);
  assert.equal(toAssetsUp(1_500_000n, 1000n, 1_000_000_000n), 2n);
  assert.equal(toAssetsUp(1_000_000n, 1000n, 1_000_000_000n), 1n); // exact: no rounding up
  assert.equal(toAssetsUp(0n, 1000n, 1_000_000_000n), 0n);
  assert.equal(toSharesDown(1n, 1000n, 1_000_000_000n), 1_000_000n);
  assert.equal(toSharesDown(1n, 1001n, 1_000_000_000n), 999_001n); // (1e9 + 1e6) / 1002, rounded down
});

test("Taylor compounding tracks e^x − 1 over a year", () => {
  const rate = 953_154_825n; // ~3.05% APY, read from the live wstETH/USDT market
  const year = 31_536_000n;
  const taylor = Number(wTaylorCompounded(rate, year)) / 1e18;
  assert.ok(Math.abs(taylor - rateToApy(rate)) < 1e-6);
  assert.ok(Math.abs(rateToApy(rate) - 0.0305) < 0.0005);
});

test("accrue adds interest to borrow and supply totals", () => {
  const m = { totalSupplyAssets: 2000n * 10n ** 6n, totalSupplyShares: 0n, totalBorrowAssets: 1000n * 10n ** 6n, totalBorrowShares: 0n, lastUpdate: 0n, fee: 0n };
  const a = accrue(m, 953_154_825n, 31_536_000n);
  const interest = a.totalBorrowAssets - m.totalBorrowAssets;
  assert.equal(a.totalSupplyAssets - m.totalSupplyAssets, interest);
  assert.ok(interest > 30n * 10n ** 6n && interest < 31n * 10n ** 6n);
  assert.equal(a.totalSupplyShares, m.totalSupplyShares); // no fee, no fee shares
  assert.equal(accrue(m, 953_154_825n, 0n).totalBorrowAssets, m.totalBorrowAssets); // no time, no interest
});

test("accrue pays the fee as supply shares worth the fee amount", () => {
  const m = { totalSupplyAssets: 2000n * 10n ** 6n, totalSupplyShares: 2000n * 10n ** 12n, totalBorrowAssets: 1000n * 10n ** 6n, totalBorrowShares: 1000n * 10n ** 12n, lastUpdate: 0n, fee: WAD / 10n };
  const a = accrue(m, 953_154_825n, 31_536_000n);
  const interest = a.totalBorrowAssets - m.totalBorrowAssets;
  assert.equal(a.totalSupplyAssets - m.totalSupplyAssets, interest); // fee doesn't change asset totals
  const feeShares = a.totalSupplyShares - m.totalSupplyShares;
  const feeValue = toAssetsDown(feeShares, a.totalSupplyAssets, a.totalSupplyShares);
  const feeAmount = interest / 10n;
  assert.ok(feeValue <= feeAmount && feeValue >= feeAmount - 1n, `fee shares worth ${feeValue}, fee ${feeAmount}`);
});

test("position metrics at 3x leverage on an 86% LLTV market", () => {
  // 1 wstETH (18 dp) at 3000 USDT (6 dp): price = 3000e6 * 1e36 / 1e18.
  const price = 3000n * 10n ** 6n * 10n ** 18n;
  const lltv = (86n * WAD) / 100n;
  const debt = 2000n * 10n ** 6n; // LTV 66.7%
  const m = positionMetrics(10n ** 18n, debt, price, lltv);
  assert.equal(m.collateralValue, 3000n * 10n ** 6n);
  assert.ok(Math.abs(m.ltv - 2 / 3) < 1e-9);
  assert.ok(Math.abs(m.healthFactor - 0.86 * 1.5) < 1e-9);
  assert.ok(Math.abs(m.priceDropToLiquidation - (1 - 2 / 3 / 0.86)) < 1e-9);
  assert.equal(m.borrowCapacityToLltv, 2580n * 10n ** 6n - debt);

  const empty = positionMetrics(10n ** 18n, 0n, price, lltv);
  assert.equal(empty.healthFactor, Infinity);
  assert.equal(empty.priceDropToLiquidation, 1);
  const underwater = positionMetrics(10n ** 18n, 2700n * 10n ** 6n, price, lltv);
  assert.ok(underwater.healthFactor < 1);
  assert.equal(underwater.priceDropToLiquidation, 0);
  assert.equal(underwater.borrowCapacityToLltv, 0n);
  const worthless = positionMetrics(10n ** 18n, debt, 0n, lltv); // oracle reads 0
  assert.equal(worthless.ltv, Infinity);
  assert.equal(worthless.healthFactor, 0);
  assert.equal(worthless.priceDropToLiquidation, 0);
});

test("approvals: none when sufficient, reset to zero first when changing a non-zero allowance", () => {
  const decode = (c: { data: `0x${string}` }) => decodeFunctionData({ abi: erc20Abi, data: c.data }).args;
  assert.deepEqual(approvalCalls(TOKEN, SPENDER, 100n, 100n), []);
  const fresh = approvalCalls(TOKEN, SPENDER, 0n, 100n);
  assert.equal(fresh.length, 1);
  assert.deepEqual(decode(fresh[0]!), [SPENDER, 100n]);
  const reset = approvalCalls(TOKEN, SPENDER, 5n, 100n);
  assert.deepEqual(reset.map(decode), [[SPENDER, 0n], [SPENDER, 100n]]);
  assert.ok(reset.every((c) => c.to === TOKEN));
});
