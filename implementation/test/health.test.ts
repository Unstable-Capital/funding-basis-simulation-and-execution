import { test } from "node:test";
import assert from "node:assert/strict";
import { bandFor, computeHealth, type HealthInput } from "../src/monitor/health.ts";

const bands = { warn: 0.15, rebalance: 0.12, emergency: 0.07 };
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// 3x on 1000 USDC per side at ETH = 2500: 1.2 ETH long (3000 USD), 2000 debt; 1.2 ETH short with 1000 margin.
const base: HealthInput = {
  lending: { collateralValueUsd: 3000, debtUsd: 2000, priceDropToLiquidation: 1 - 2 / 3 / 0.86, lltv: 0.86 },
  longExposure: 1.2,
  short: { size: 1.2, liquidationPrice: 3250, equityUsd: 1000 },
  markPrice: 2500,
  fundingRateHourly: 0.0000125, // 10.95% APR
  borrowApy: 0.04,
  stakingApy: 0.025,
  bands,
};

test("balanced 3x position: both rooms, delta neutral, 1.5x on total equity, ok band", () => {
  const h = computeHealth(base);
  close(h.longRoom, 1 - 2 / 3 / 0.86);
  close(h.shortRoom, 0.3);
  assert.equal(h.tightestLeg, "long");
  assert.equal(h.band, "ok");
  close(h.netDelta, 0);
  close(h.equityUsd, 2000);
  close(h.leverage, 1.5); // 3000 notional on 2000 total equity
  // funding 3000×10.95% + staking 3000×2.5% − interest 2000×4% = 328.5 + 75 − 80 = 323.5 on 2000.
  close(h.carryApr, 323.5 / 2000, 1e-6);
});

test("a price rise eats the short's room; bands escalate by the tighter leg", () => {
  const h = computeHealth({ ...base, markPrice: 3000 }); // short liquidates at 3250: 8.3% left
  assert.equal(h.tightestLeg, "short");
  close(h.shortRoom, 3250 / 3000 - 1);
  assert.equal(h.band, "rebalance");
  assert.equal(computeHealth({ ...base, markPrice: 3100 }).band, "emergency");
  assert.equal(computeHealth({ ...base, markPrice: 3250 }).shortRoom, 0);
});

test("missing or partial hedge shows up as net delta; no short means no short room limit", () => {
  const unhedged = computeHealth({ ...base, short: null });
  close(unhedged.netDelta, 1.2);
  close(unhedged.netDeltaRatio, 1);
  assert.equal(unhedged.shortRoom, 1);
  const partial = computeHealth({ ...base, short: { ...base.short!, size: 0.9 } });
  close(partial.netDeltaRatio, 0.25);
});

test("a short left without its long is fully net short, with its leverage and room still measured", () => {
  const naked = computeHealth({ ...base, lending: { collateralValueUsd: 0, debtUsd: 0, priceDropToLiquidation: 1, lltv: 0.86 }, longExposure: 0 });
  close(naked.netDeltaRatio, -1);
  close(naked.leverage, 3); // 1.2 × 2500 on the short's 1000
  assert.equal(naked.tightestLeg, "short");
  close(naked.room, 0.3);
});

test("an accidental perp long (negative short size) adds to the delta and is liquidated on a fall", () => {
  const h = computeHealth({ ...base, short: { size: -0.5, liquidationPrice: 2000, equityUsd: 500 } });
  close(h.netDelta, 1.7);
  close(h.shortRoom, 0.2);
});

test("long room is the smaller of the oracle's and the mark's: a lagging oracle does not hide a fall", () => {
  // Oracle still at 2500 (Morpho room 22.5%), mark already at 2300: 2000 / (1.2 × 2300 × 0.86) of LLTV used.
  const h = computeHealth({ ...base, markPrice: 2300 });
  close(h.longRoom, 1 - 2000 / (1.2 * 2300 * 0.86));
  assert.equal(h.band, "ok");
  assert.equal(computeHealth({ ...base, markPrice: 2250 }).band, "warn");
  // A mark above the oracle never widens it.
  close(computeHealth({ ...base, markPrice: 2700 }).longRoom, 1 - 2 / 3 / 0.86);
});

test("band thresholds are exclusive lower bounds", () => {
  assert.equal(bandFor(0.15, bands), "ok");
  assert.equal(bandFor(0.1499, bands), "warn");
  assert.equal(bandFor(0.12, bands), "warn");
  assert.equal(bandFor(0.1199, bands), "rebalance");
  assert.equal(bandFor(0.0699, bands), "emergency");
  assert.equal(bandFor(NaN, bands), "emergency"); // a bad reading is never "ok"
});
