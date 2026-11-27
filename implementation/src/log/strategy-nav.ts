/** Restricted-basis observed NAV. Diagnostic only; never input to planning, admission or execution. */
import { z } from "zod";
import { formatUnits } from "viem";
import type { EngineSnapshot } from "../engine/types.ts";

export const NAV_BASIS = "marked-lending-wallet-stables-entire-perp-equity-free-spot-ex-native-v1";
export const NAV_MAX_READ_AGE_MS = 30_000;
const finite = z.number().finite();
const measuredComponents = z.object({ collateralUsd: finite.nonnegative(), debtUsd: finite.nonnegative(), walletStablesUsd: finite.nonnegative(), perpEquityUsd: finite, freeSpotUsdc: finite.nonnegative() }).strict();
export const strategyNavSchema = z.object({
  schemaVersion: z.literal(1), basis: z.literal(NAV_BASIS), observationScopeId: z.uuid(),
  status: z.enum(["observed", "unavailable"]), usd: finite.nullable(),
  reason: z.enum(["active-or-unresolved", "venue-unavailable", "in-flight", "bridge-credit-unverified", "unsupported-account", "invalid-clock", "stale-read", "invalid-balances"]).nullable(),
  abstraction: z.enum(["default", "disabled", "unifiedAccount"]).nullable(),
  readWindow: z.object({ startedAtMs: finite.nullable(), completedAtMs: finite.nullable(), elapsedMs: finite.nullable(), observedAtMs: finite.nullable(), maxAgeMs: z.literal(NAV_MAX_READ_AGE_MS) }).strict(),
  components: measuredComponents.optional(),
  /** Measured inputs held back solely for destination-credit verification. The live value stays null. */
  deferred: z.object({ account: z.string().regex(/^0x[0-9a-f]{40}$/), throughSeq: z.number().int().positive().safe(),
    inventorySha256: z.string().regex(/^[0-9a-f]{64}$/), components: measuredComponents }).strict().optional(),
}).strict().superRefine((v, ctx) => {
  const observed = v.status === "observed";
  if (observed !== (v.usd !== null && v.reason === null && v.abstraction !== null && v.components !== undefined) ||
    (!observed && (v.usd !== null || v.reason === null || v.components !== undefined))) {
    ctx.addIssue({ code: "custom", message: "inconsistent NAV status" }); return;
  }
  if (v.deferred && (observed || v.reason !== "bridge-credit-unverified" || v.abstraction === null))
    ctx.addIssue({ code: "custom", message: "invalid deferred NAV evidence" });
  if (observed || v.deferred) {
    const w = v.readWindow, c = v.components!;
    if ([w.startedAtMs, w.completedAtMs, w.elapsedMs, w.observedAtMs].some(x => x === null || x < 0) ||
      w.completedAtMs! < w.startedAtMs! || w.observedAtMs! < w.completedAtMs! || w.elapsedMs! > w.maxAgeMs || w.observedAtMs! - w.startedAtMs! > w.maxAgeMs)
      ctx.addIssue({ code: "custom", message: "invalid observed read window" });
    if (!observed) return;
    const sum = c.collateralUsd - c.debtUsd + c.walletStablesUsd + c.perpEquityUsd + c.freeSpotUsdc;
    if (!Number.isFinite(sum) || Math.abs(sum - v.usd!) > 1e-8 * Math.max(1, Math.abs(sum))) ctx.addIssue({ code: "custom", message: "inconsistent NAV components" });
  }
});
export type StrategyNav = z.infer<typeof strategyNavSchema>;
export interface NavObservation {
  collateralDecimals: number; loanDecimals: number; quiescent: boolean; creditsVisible: boolean; observationScopeId: string;
  readStartedAtMs: number; readCompletedAtMs: number; readElapsedMs: number; observedAtMs: number;
}
export function diagnosticClock(now: () => number): number { try { return now(); } catch { return NaN; } }
const nonnegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const nullable = (n: number) => Number.isFinite(n) ? n : null;
export type NavReadWindow = Pick<NavObservation, "readStartedAtMs" | "readCompletedAtMs" | "readElapsedMs" | "observedAtMs">;
export function localReadQualification(o: NavReadWindow): "invalid-clock" | "stale-read" | undefined {
  if (![o.readStartedAtMs, o.readCompletedAtMs, o.readElapsedMs, o.observedAtMs].every(nonnegative) || o.readCompletedAtMs < o.readStartedAtMs || o.observedAtMs < o.readCompletedAtMs) return "invalid-clock";
  if (o.readElapsedMs > NAV_MAX_READ_AGE_MS || o.observedAtMs - o.readStartedAtMs > NAV_MAX_READ_AGE_MS) return "stale-read";
}
/** A conservative bound on all actual readbacks made inside one action; mark is that result's own, when supplied. */
export const observedActionReadSchema = z.object({ readStartedAtMs: finite.nonnegative(), readCompletedAtMs: finite.nonnegative(), readElapsedMs: finite.nonnegative(), mark: finite.positive().optional() })
  .strict().refine(v => localReadQualification({ ...v, observedAtMs: v.readCompletedAtMs }) === undefined, "unqualified action read window");

/** Shared by NAV emission and provenance captured for later credit-visibility reconstruction. */
export function navReadQualification(s: EngineSnapshot, o: NavReadWindow): "invalid-clock" | "stale-read" | undefined {
  const local = localReadQualification(o); if (local) return local;
  const clocks = [o.readStartedAtMs, o.readCompletedAtMs, o.readElapsedMs, o.observedAtMs, s.hlAt, s.prices.ts];
  if (!clocks.every(nonnegative) || o.readCompletedAtMs < o.readStartedAtMs || o.observedAtMs < o.readCompletedAtMs || s.hlAt! > o.readCompletedAtMs || s.prices.ts > o.readCompletedAtMs) return "invalid-clock";
  if (o.readElapsedMs > NAV_MAX_READ_AGE_MS || o.observedAtMs - Math.min(o.readStartedAtMs, s.hlAt!, s.prices.ts) > NAV_MAX_READ_AGE_MS) return "stale-read";
}

export function observedStrategyNav(s: EngineSnapshot, o: NavObservation): StrategyNav {
  const account = s.balances.hyperliquid;
  const abstraction: StrategyNav["abstraction"] = account.abstraction === "default" || account.abstraction === "disabled" || account.abstraction === "unifiedAccount" ? account.abstraction : null;
  const base = { schemaVersion: 1 as const, basis: NAV_BASIS, observationScopeId: o.observationScopeId, abstraction,
    readWindow: { startedAtMs: nullable(o.readStartedAtMs), completedAtMs: nullable(o.readCompletedAtMs), elapsedMs: nullable(o.readElapsedMs), observedAtMs: nullable(o.observedAtMs), maxAgeMs: NAV_MAX_READ_AGE_MS } } as const;
  const missing = (reason: NonNullable<StrategyNav["reason"]>): StrategyNav => ({ ...base, status: "unavailable", usd: null, reason });
  if (!o.quiescent) return missing("active-or-unresolved");
  if (s.down.base !== undefined || s.down.hl !== undefined) return missing("venue-unavailable");
  if (s.inFlight.length || s.policy.inFlight) return missing("in-flight");
  if (!o.creditsVisible) return missing("bridge-credit-unverified");
  if (!abstraction) return missing("unsupported-account");
  const readReason = navReadQualification(s, o);
  if (readReason) return missing(readReason);
  if (![o.collateralDecimals, o.loanDecimals].every(n => Number.isInteger(n) && n >= 0 && n <= 36)) return missing("invalid-balances");
  const raw = s.balances.lendingPosition;
  if (typeof raw.collateral !== "bigint" || raw.collateral < 0n || typeof raw.debt !== "bigint" || raw.debt < 0n) return missing("invalid-balances");
  const collateral = Number(formatUnits(raw.collateral, o.collateralDecimals)), debt = Number(formatUnits(raw.debt, o.loanDecimals));
  const p = s.policy, b = s.balances;
  if (![collateral, debt, p.walletCollateral, b.walletUsdc, account.spotUsdc, ...b.otherStables.map(x => x.amount)].every(nonnegative) ||
    !Number.isFinite(account.perpEquity) || !(Number.isFinite(p.mark) && p.mark > 0 && Number.isFinite(p.ratio) && p.ratio > 0)) return missing("invalid-balances");
  const components = { collateralUsd: (collateral + p.walletCollateral!) * p.mark * p.ratio, debtUsd: debt,
    walletStablesUsd: b.walletUsdc + b.otherStables.reduce((a, x) => a + x.amount, 0), perpEquityUsd: account.perpEquity, freeSpotUsdc: account.spotUsdc };
  const usd = components.collateralUsd - debt + components.walletStablesUsd + account.perpEquity + account.spotUsdc;
  if (!Number.isFinite(usd) || !Object.values(components).every(Number.isFinite)) return missing("invalid-balances");
  return { ...base, status: "observed", usd, reason: null, components };
}
