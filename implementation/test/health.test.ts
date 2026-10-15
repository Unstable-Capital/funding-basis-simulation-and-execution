import { test } from "node:test";
import assert from "node:assert/strict";
import { bandFor, computeHealth, type HealthInput } from "../src/monitor/health.ts";

const thresholds = { lending: { trigger: 0.2, emergency: 0.1 }, perp: { trigger: 0.12, emergency: 0.06 } };
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const MM = 0.02;

// 1.2 ETH of collateral (3000 USD at 2500) against 2000 debt; a 1.2 ETH isolated short holding 1000 of margin.
const base: HealthInput = {
  lending: { collateralValueUsd: 3000, debtUsd: 2000, priceDropToLiquidation: 1 - 2 / 3 / 0.86, lltv: 0.86 },
  longExposure: 1.2,
  short: { size: 1.2, equityUsd: 1000 },
  freeUsd: 0,
  markPrice: 2500,
  maintenanceMargin: MM,
  fundingRateHourly: 0.0000125, // 10.95% APR
  borrowApy: 0.04,
  stakingApy: 0.025,
  thresholds,
};
/** The short's margin (unrealized PnL included) once the mark has moved from 2500. */
const at = (mark: number): HealthInput => ({ ...base, markPrice: mark, short: { size: 1.2, equityUsd: 1000 - 1.2 * (mark - 2500) } });

test("balanced position: both distances as simulated, delta neutral, 1.5x on total equity, ok band", () => {
  const h = computeHealth(base);
  close(h.longRoom, 1 - 2 / 3 / 0.86); // d_L = 1 − LTV / LLTV at the oracle
  close(h.shortRoom, (1000 / 3000 - MM) / (1 + MM)); // d_P = (margin / notional − mm) / (1 + mm)
  assert.equal(h.tightestLeg, "long"); // 22.5% over a 20% trigger is closer than 30.7% over 12%
  assert.equal(h.band, "ok");
  close(h.netDelta, 0);
  close(h.equityUsd, 2000);
  close(h.leverage, 1.5); // 3000 notional on 2000 total equity
  // funding 3000×10.95% + staking 3000×2.5% − interest 2000×4% = 328.5 + 75 − 80 = 323.5 on 2000.
  close(h.carryApr, 323.5 / 2000, 1e-6);
  // Free USDC beside the positions is equity too (as the rebalancing policy counts it).
  const cash = computeHealth({ ...base, freeUsd: 1000 });
  close(cash.equityUsd, 3000);
  close(cash.leverage, 1);
});

test("the perp distance is the price rise left to Hyperliquid's isolated liquidation price; bands per leg", () => {
  // liq = P + (E − mm·N) / (S·(1 + mm)) is where the price rise ends, whatever mark it is computed at.
  const liq = 2500 + (1000 - MM * 3000) / (1.2 * (1 + MM));
  const h = computeHealth(at(3000));
  close(h.shortRoom, liq / 3000 - 1);
  assert.equal(h.tightestLeg, "short");
  assert.equal(h.band, "rebalance"); // 8.9%: below the 12% perp trigger, above its 6% emergency
  assert.equal(computeHealth(at(3100)).band, "emergency");
  assert.equal(computeHealth(at(liq + 1)).shortRoom, 0);
});

test("the worse band decides the tightest leg, then the room relative to each trigger", () => {
  const legs = (longRoom: number, shortRoom: number) => {
    // A short margin that gives `shortRoom`: margin / notional = mm + room × (1 + mm).
    const equityUsd = (MM + shortRoom * (1 + MM)) * 3000;
    return computeHealth({ ...base, lending: { ...base.lending, priceDropToLiquidation: longRoom }, short: { size: 1.2, equityUsd } });
  };
  assert.equal(legs(0.21, 0.13).tightestLeg, "long"); // both ok: 1.05 vs 1.08 of the trigger
  assert.equal(legs(0.19, 0.07).tightestLeg, "short"); // both rebalance: 0.95 vs 0.58
  const h = legs(0.09, 0.07); // the long in emergency outranks a short with less room
  assert.deepEqual([h.tightestLeg, h.band], ["long", "emergency"]);
  close(h.room, 0.09);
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
  close(naked.room, (1000 / 3000 - MM) / (1 + MM));
});

test("an accidental perp long (negative short size) adds to the delta and is liquidated on a fall", () => {
  const h = computeHealth({ ...base, short: { size: -0.5, equityUsd: 500 } });
  close(h.netDelta, 1.7);
  // A long's liquidation price is P − (E − mm·N) / (S·(1 − mm)): (0.4 − mm) / (1 − mm) below the mark.
  close(h.shortRoom, (500 / 1250 - MM) / (1 - MM));
});

test("the long's room is the oracle's; the mark's room only raises a flag while the oracle lags", () => {
  // Oracle still at 2500 (Morpho room 22.5%), mark already at 2300: 2000 / (1.2 × 2300 × 0.86) of LLTV used.
  const h = computeHealth({ ...at(2300) });
  close(h.longRoom, 1 - 2 / 3 / 0.86);
  close(h.longMarkRoom, 1 - 2000 / (1.2 * 2300 * 0.86));
  assert.equal(h.markInsideTrigger, true);
  assert.equal(h.band, "ok");
  // Once the oracle is inside the trigger too, the band says so and the flag drops.
  const both = computeHealth({ ...at(2300), lending: { ...base.lending, priceDropToLiquidation: 0.16 } });
  assert.deepEqual([both.band, both.markInsideTrigger], ["rebalance", false]);
  // A mark above the oracle never flags.
  assert.equal(computeHealth(at(2700)).markInsideTrigger, false);
});

test("band thresholds are exclusive lower bounds", () => {
  const t = thresholds.lending;
  assert.equal(bandFor(0.2, t), "ok");
  assert.equal(bandFor(0.1999, t), "rebalance");
  assert.equal(bandFor(0.1, t), "rebalance");
  assert.equal(bandFor(0.0999, t), "emergency");
  assert.equal(bandFor(NaN, t), "emergency"); // a bad reading is never "ok"
});
