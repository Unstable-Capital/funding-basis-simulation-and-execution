import test from "node:test";
import assert from "node:assert/strict";
import { replay, type Golden } from "./replay/simulate.ts";

// An analytical invariant: constant prices with no interest, funding, fees, or gas cannot change equity.
test("a flat, cost-free path preserves equity without a rebalance", () => {
  const step = (x: number): [number[], number[]] => [[x], [4]];
  const sample: Golden = {
    name: "synthetic-flat", from: "2000-01-01", to: "2000-01-01", market: "synthetic", steps: 4,
    setup: { trig_l: 0.12, tgt_l: 0.20, em_l: 0.04, trig_p: 0.15, tgt_p: 0.23, em_p: 0.04, relever: 0.5,
      e0: 1000, lat: 1, bridge_blocks: 1, bridge_flat: 0, bridge_bps: 0, swap_mult: 0, gas_mult: 0,
      swap_sizes: [1, 10000], swap_bps: [0, 0], lltv: 0.8, lif: 1.05, maint_margin: 0.05, taker_fee: 0, hl_withdraw_fee: 0,
      gas: {resize: 0, borrow: 0, repay: 0, bridge: 0, mint: 0} },
    inputs: {po: step(100), mkc: step(100), mkh: step(100), r: step(1), fund: step(0), hour_idx: step(0),
      borrow_pb: step(0), gas75: step(0), gas90: step(0)}, events: [], final: {}
  };
  const result = replay(sample);
  assert.equal(result.events.length, 0);
  assert.ok(Math.abs(result.stats.final_equity - sample.setup.e0) < 1e-8);
});
