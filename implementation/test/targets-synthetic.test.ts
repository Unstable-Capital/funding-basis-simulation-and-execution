import test from "node:test";
import { strict as assert } from "node:assert";
import { deriveTargets, lendingDistance, perpDistance } from "../src/strategy/targets.ts";
import type { Config } from "../src/config/schema.ts";

test("independently constructed hedge targets conserve capital across both legs", () => {
  const side = (n: number) => ({ trigger: n / 100, gap: n / 250, target: n / 100 + n / 250, emergency: n / 300 });
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10);
  for (const n of [7, 11, 19]) {
    const policy: Config["rebalance"] = { lending: side(n), perp: side(n + 2), relever: 0.031 };
    const result = deriveTargets(policy, 0.81, 16);
    close(lendingDistance(result.targetLtv, 0.81), policy.lending.target);
    close(perpDistance(result.perpMarginRatio, result.maintenanceMargin), policy.perp.target);
    close(result.leverage * (1 - result.targetLtv), result.lendingShare);
    close(result.leverage * result.perpMarginRatio + result.lendingShare, 1);
  }
});
