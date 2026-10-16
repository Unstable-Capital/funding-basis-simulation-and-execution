/**
 * The local clock against Hyperliquid's (SERVICE-PLAN P7b, failure matrix row 26): Hyperliquid judges every signed
 * action's `expiresAfter` and nonce on its own clock. The daemon measures the skew at start-up and every
 * CLOCK_CHECK_MS. It refuses to start, or alerts while it runs, when the local clock runs more than
 * HL_CLOCK_BEHIND_MAX_MS (20 s) behind Hyperliquid's (the actions refuse every Hyperliquid action then: an
 * expiresAfter would already have passed), more than EXECUTION.hlClockSkewMs (2 s) ahead (the settle horizons assume
 * at most that), or when the skew cannot be measured.
 *
 * KeyedHyperliquid.clockSkew() overstates how far we run ahead (whole seconds of a Date header, plus the reply's
 * transit), never understates it: the smallest of a few samples is the best estimate, so a slow reply (this host's
 * proxy, an info API taking seconds) does not read as a clock running ahead.
 */
import { errorLine } from "../chain/rpc.ts";
import { EXECUTION } from "../engine/types.ts";
import { HL_CLOCK_BEHIND_MAX_MS } from "../exec/actions.ts";
import type { KeyedHyperliquid } from "../perp/keyed.ts";

/** How often the running daemon measures the skew again. */
export const CLOCK_CHECK_MS = 10 * 60_000;
/** Samples per measurement; the smallest counts. */
export const SKEW_SAMPLES = 3;

export interface SkewVerdict {
  ok: boolean;
  /** How far the local clock runs ahead of Hyperliquid's (ms; negative: behind), when measured. */
  skewMs?: number;
  /** Which bound it is off by, when not ok: the condition the daemon alerts on (once while it lasts, whatever the value). */
  bound?: "behind" | "ahead" | "unmeasured";
  /** Why it is not ok; `critical` when Hyperliquid actions are refused (behind) or nothing could be measured. */
  reason?: string;
  critical?: boolean;
}

/** The smallest of `samples` measurements (see the module comment); throws when none succeeded. */
export async function measureSkew(hl: Pick<KeyedHyperliquid, "clockSkew">, samples = SKEW_SAMPLES): Promise<number> {
  let best: number | undefined;
  let last: unknown;
  for (let i = 0; i < samples; i++) {
    try {
      const s = await hl.clockSkew();
      if (Number.isFinite(s)) best = best === undefined ? s : Math.min(best, s);
    } catch (err) {
      last = err;
    }
  }
  if (best === undefined) throw new Error(`cannot measure the clock against Hyperliquid's: ${last === undefined ? "no finite reading" : errorLine(last)}`);
  return best;
}

/** Whether a measured skew is within bounds (see the module comment). */
export function judgeSkew(skewMs: number): SkewVerdict {
  const s = Math.round(skewMs);
  if (skewMs < -HL_CLOCK_BEHIND_MAX_MS)
    return { ok: false, skewMs: s, bound: "behind", critical: true, reason: `the local clock runs ${(-skewMs / 1000).toFixed(1)} s behind Hyperliquid's (at most ${HL_CLOCK_BEHIND_MAX_MS / 1000} s): every Hyperliquid action is refused until it is fixed (NTP)` };
  if (skewMs > EXECUTION.hlClockSkewMs)
    return { ok: false, skewMs: s, bound: "ahead", reason: `the local clock runs ${(skewMs / 1000).toFixed(1)} s ahead of Hyperliquid's (at most ${EXECUTION.hlClockSkewMs / 1000} s): Hyperliquid may see an action expire before its settle horizon; fix the clock (NTP)` };
  return { ok: true, skewMs: s };
}

/** Measure and judge; an unmeasurable skew is not ok (critical). */
export async function checkSkew(hl: Pick<KeyedHyperliquid, "clockSkew">, samples = SKEW_SAMPLES): Promise<SkewVerdict> {
  try {
    return judgeSkew(await measureSkew(hl, samples));
  } catch (err) {
    return { ok: false, bound: "unmeasured", critical: true, reason: errorLine(err) };
  }
}
