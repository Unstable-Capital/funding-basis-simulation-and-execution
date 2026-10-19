/** Numeric assertions shared by the tests. */
import assert from "node:assert/strict";
import type { EpisodeState } from "../../src/engine/episode.ts";
import { UNHEDGED_BUDGET } from "../../src/engine/recover.ts";

/** `a` within `eps` (absolute) of `b`. */
export const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/** `a` within `eps` of `b`, relative to |b| (absolute below 1). */
export const closeRel = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);

/**
 * A step's attempts until its rung (a `reject until`, a refused route, a partial fill's remainders): 1 + maxRetries,
 * or fewer and at least one when the unhedged budget took the rung early (recover.ts overBudget: while the episode's own
 * steps have the hedge off, a retry that would leave too little of engine.maxUnhedgedSeconds for the restore is not
 * made, and the rung's reason begins with UNHEDGED_BUDGET). Sim-world's clock moves only by its sleeps; a fork's and a
 * live run's are real, so the later retries there may be cut.
 */
export function assertAttempts(n: number, maxRetries: number, ep: Pick<EpisodeState, "recoveries">, step: number, what = "attempts"): void {
  const cut = ep.recoveries.some((r) => r.step === step && r.reason.startsWith(UNHEDGED_BUDGET));
  if (cut) assert.ok(n >= 1 && n < 1 + maxRetries, `${what}: ${n}, the unhedged budget cutting the retries (1 to ${maxRetries})`);
  else assert.equal(n, 1 + maxRetries, `${what}: 1 + maxRetries`);
}
