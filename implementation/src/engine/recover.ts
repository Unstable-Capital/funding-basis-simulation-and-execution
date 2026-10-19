/**
 * The recovery ladder (SERVICE-PLAN decision 5, "Recovery ladder"): which rung a failed attempt takes, and L2's
 * hedge-restoring steps. Pure: the engine (engine.ts) journals the rung and acts on it.
 *
 *   L0 retry · L1 re-plan · L2 hedge restore · L3 local · L4 flat · L5 halt
 */
import { TAKER_FEE } from "../perp/venue.ts";
import { MIN_MARGIN_MOVE_USD, type PolicyState, type Step } from "../rebalance/policy.ts";
import { lendingDistance, type Targets } from "../strategy/targets.ts";
import { exposure, onLots } from "./safe.ts";
import { EXECUTION, keyRef, type EpisodePlan, type FailureClass, type Goal, type OpenAction, type RecoveryLevel } from "./types.ts";

/** What the engine does after a failed attempt. */
export type Rung =
  /** Another attempt of the same step (new attempt number, fresh quote and state) after `delayMs`. */
  | { level: "L0"; delayMs: number }
  | { level: "L1" | "L3" | "L4" | "L5"; reason: string }
  /** `failed`: which way the short failed to move ("other": a gap with another cause). */
  | { level: "L2"; reason: string; failed: "growth" | "reduction" | "other" };

export interface Failure {
  cls: FailureClass;
  error: string;
  step: Step;
  /** The short before the step (a resizeShort above it grows the short). */
  preShort: number;
  /** The goal the episode works towards now and its plan's kind. */
  goal: Goal["kind"];
  plan: EpisodePlan["kind"];
  /** Retries (L0) and partial-fill remainders already taken by this step. */
  retries: number;
  remainders: number;
  maxRetries: number;
  /** A removeMargin that frees USDC for a withdrawal planned after it. */
  staging: boolean;
  /** The fresh reading after the attempt is hedged within its tolerance (a short's infeasible remainder then re-plans). */
  hedged?: boolean;
}

const retryDelay = (retries: number) => EXECUTION.retryDelaysMs[Math.min(retries, EXECUTION.retryDelaysMs.length - 1)]!;

/**
 * The rung after a failed attempt:
 * - unknown (a key stays open) → L5: never resent (principle 2); resume keeps settling it.
 * - transient, refused, reverted → L0 while retries remain (a flat's buy-back: one attempt per buy-back slippage);
 *   a partial fill of the short → its remainder while remainders remain. Then, out of them:
 *   - a flat's step → L5 (what is open stays; a stale or diverged one re-plans the flat, L1); a start's short → L4
 *     flat, never L2;
 *   - the bridge, or a removeMargin staging a withdrawal → L3 local;
 *   - the short: growth → L2 shrinks the long; reduction → L2 grows the long back (the venue that just failed is not
 *     retried);
 *   - anything else → L1.
 * - stale, diverged → L1; infeasible → L1 too, but for a start's short (L4), the bridge or a withdrawal's staging
 *   (L3), and the short (L2: it cannot follow the long). A short that is infeasible while the legs are hedged within
 *   the tolerance (a remainder under Hyperliquid's $10 minimum) re-plans instead (L1): nothing needs rewinding.
 */
export function nextRung(f: Failure): Rung {
  const why = `${f.step.kind} ${f.cls}: ${f.error}`;
  if (f.cls === "unknown") return { level: "L5", reason: `outcome unknown, never resent: ${why}` };
  const short = f.step.kind === "resizeShort";
  const startShort = f.goal === "start" && short;
  const flat = f.plan === "flat";
  if (f.cls === "partial" && short && f.remainders < f.maxRetries) return { level: "L0", delayMs: 0 };
  if (f.cls === "transient" || f.cls === "refused" || f.cls === "reverted") {
    const limit = flat && short ? EXECUTION.buyBackSlippageBps.length - 1 : f.maxRetries;
    if (f.retries < limit) return { level: "L0", delayMs: retryDelay(f.retries) };
  }
  // A reading that moved under the step (stale, diverged) re-plans the flat from a fresh one; anything else halts it.
  if (flat) {
    if (f.cls === "stale" || f.cls === "diverged") return { level: "L1", reason: why };
    return { level: "L5", reason: `flat could not complete ${why}; what is open stays open (a leg it left unhedged is the hedge invariant's to restore, which no breaker stops)` };
  }
  if (short && f.cls === "infeasible" && f.hedged) return { level: "L1", reason: `${why} (hedged within the tolerance: re-planned, nothing rewound)` };
  if (startShort && f.cls !== "stale" && f.cls !== "diverged") return { level: "L4", reason: `start's short failed after L0: ${why}` };
  if (f.step.kind === "bridge" || (f.step.kind === "removeMargin" && f.staging)) return { level: "L3", reason: `the transfer cannot go: ${why}` };
  // The short out of retries, remainders, or free USDC: the other leg follows it back (L2, which checks the hedge).
  if (f.step.kind === "resizeShort" && f.cls !== "stale" && f.cls !== "diverged") {
    return { level: "L2", reason: `the short failed: ${why}`, failed: f.step.size > f.preShort ? "growth" : "reduction" };
  }
  return { level: "L1", reason: why };
}

/** How a rung the unhedged budget took (overBudget) begins its reason: what acceptance reads a cut retry by (shortAttempts, bridgeAttempts, A11). */
export const UNHEDGED_BUDGET = "the unhedged budget";

/**
 * Plans whose steps restore the hedge themselves, which the unhedged budget and the hedge first leave alone: an
 * emergency (both legs, its own rules), a hedge restore (L2: its own time limit, l2Since, then L5), a flat (it closes
 * what is open; its buy-back is its restore).
 */
export const restoresHedge = (plan: EpisodePlan["kind"]) => plan === "emergency" || plan === "hedge" || plan === "flat";

/**
 * The unhedged budget (SERVICE-PLAN decision 5, ladder L0): why an L0 retry must not start, or undefined. While this
 * episode's own steps have the hedge off since `since` (safe.ts hedgeOffSince: journaled, so a restart keeps it), a
 * retry that starts after `delayMs` must leave EXECUTION.restoreReserveMs of engine.maxUnhedgedSeconds for itself and,
 * should it fail too, the restore on `restoreOn` (the other venue than the retried step's). Past that, the step takes at
 * once the rung it would take out of retries (outOfRetries: the bridge L3, the short L2, a start's short L4, any other
 * step L1), whose restore then fits in the limit; the engine does so only when that rung can restore the hedge from
 * its reading (engine.ts restores: else the retry is the one restore left). Retries while hedged are not judged here.
 */
export function overBudget(o: { now: number; delayMs: number; since: number; maxUnhedgedSeconds: number; restoreOn: "base" | "hl" }): string | undefined {
  const reserve = EXECUTION.restoreReserveMs[o.restoreOn];
  const limit = o.since + o.maxUnhedgedSeconds * 1000;
  const left = limit - (o.now + o.delayMs);
  if (left >= reserve) return undefined;
  const s = (ms: number) => `${Math.round(ms / 1000)} s`;
  return `${UNHEDGED_BUDGET}: the hedge has been off ${s(o.now - o.since)} by this episode's steps; a retry in ${s(o.delayMs)} would leave ${s(Math.max(0, left))} of engine.maxUnhedgedSeconds (${o.maxUnhedgedSeconds} s), under the ${s(reserve)} it and a restore on ${o.restoreOn === "hl" ? "Hyperliquid" : "Base"} take`;
}

/** The rung `f`'s step takes out of retries and remainders (an L0 the budget refused), `why` before its reason. */
export function outOfRetries(f: Failure, why: string): Rung {
  const r = nextRung({ ...f, retries: Math.max(f.retries, f.maxRetries, EXECUTION.buyBackSlippageBps.length - 1), remainders: Math.max(f.remainders, f.maxRetries) });
  return r.level === "L0" ? r : { ...r, reason: `${why}: ${r.reason}` };
}

/**
 * L2's hedge-restoring steps from a fresh reading, or why there are none (L5). Never the venue whose action just
 * failed:
 * - after a failed short growth (or a remainder out of retries): shrink the long to the short;
 * - after a failed short reduction: grow the long back to the short if the lending distance stays at or above its
 *   trigger, else L5;
 * - a gap with another cause (liquidation, ADL, a Morpho partial liquidation, a crash, a group whose bridge was
 *   refused after its Base steps ran): net long → grow the short (ensureShort moves surplus margin out first), or
 *   shrink the long when Hyperliquid cannot act; net short → reduce-only buy-back, then the margin it releases (and
 *   any other free USDC) back on the position, as the policy does after every reduction (policy.ts perpSteps), so
 *   neither a rewind (goal local: decision 5, "released margin is re-added") nor a run leaves it idle; or grow the long
 *   when Hyperliquid cannot act (and d_L stays at or above its trigger).
 * Neither leg is ever taken below the other: each target is the other leg's size.
 */
export function hedgeSteps(s: PolicyState, t: Targets, failed: "growth" | "reduction" | "other", hlUp: boolean, baseUp: boolean): { steps: Step[] } | { halt: string } {
  const longAtShort: Step = { kind: "resizeLong", collateral: s.short / s.ratio };
  const target = onLots(exposure(s), s.lot ?? 0);
  const shortAtLong: Step = { kind: "resizeShort", size: target };
  const growBack = (): { steps: Step[] } | { halt: string } => {
    if (!baseUp) return { halt: "the hedge is off, Hyperliquid cannot fix it and Base is down" };
    const q = s.short / s.ratio;
    const price = s.mark * s.ratio;
    const debt = s.debt + (q - s.collateral - (s.walletCollateral ?? 0)) * price;
    const after = lendingDistance(debt / (q * s.oracle), t.lltv);
    if (after < t.lending.trigger) return { halt: `growing the long back to the short would leave lending ${(after * 100).toFixed(2)}% from liquidation, under its trigger` };
    return { steps: [longAtShort] };
  };
  if (failed === "growth") return baseUp ? { steps: [longAtShort] } : { halt: "the short could not grow and Base is down" };
  if (failed === "reduction") return growBack();
  const netLong = exposure(s) > s.short;
  if (hlUp) {
    if (netLong || !(target > 0)) return { steps: [shortAtLong] };
    const readd = s.freeMargin + releasedBy(s, target);
    return { steps: readd >= MIN_MARGIN_MOVE_USD ? [shortAtLong, { kind: "addMargin", usd: readd }] : [shortAtLong] };
  }
  if (netLong) return baseUp ? { steps: [longAtShort] } : { halt: "the hedge is off and neither venue can act" };
  return growBack();
}

/**
 * The isolated margin a reduce-only buy-back of the short to `target` releases to free USDC: the same share of the
 * margin, after the taker fee. The policy's rule after a reduction (policy.ts perpSteps, which plans it less an
 * ADVERSE_MOVE cushion): ladder.test.ts holds the two to one formula until perpSteps calls this one (5c-A's
 * cross-phase request). The engine adds at most what is free when the addMargin runs, so a mark that moved before the
 * order leaves nothing planned that is not there.
 */
export function releasedBy(s: Pick<PolicyState, "short" | "margin" | "mark">, target: number): number {
  if (!(s.short > 0 && target < s.short)) return 0;
  return Math.max(0, (s.margin - (s.short - target) * s.mark * TAKER_FEE) * (1 - target / s.short));
}

/** The exact `lfa resolve` commands for the open keys (L5's `resolve`). */
export const resolveCommands = (open: readonly OpenAction[]): string[] =>
  open.flatMap((o) => [`lfa resolve --applied ${keyRef(o)} --note "<what the venue shows>"`, `lfa resolve --none ${keyRef(o)} --note "<what the venue shows>"`]);

/** Rungs as numbers, for "the highest taken this tick". */
export const rungIndex = (l: RecoveryLevel) => Number(l.slice(1));
