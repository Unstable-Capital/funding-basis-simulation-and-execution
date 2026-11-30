/** Offline health projection. Source journals remain private; signed payloads never enter the report. */
import { growthOrderSchema, type GrowthOrder } from "../log/growth-order.ts";
import { prefundedSellRefusalSchema, type PrefundedSellRefusal } from "../log/prefunded-sell.ts";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { observedActionReadSchema, strategyNavSchema, type StrategyNav } from "../log/strategy-nav.ts";

export type Row = Record<string, unknown>;
export const object = (x: unknown): Row => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Row : {};
export const array = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
export const number = (x: unknown): number | undefined => typeof x === "number" && Number.isFinite(x) ? x : undefined;
export const decimal = (x: unknown): number | undefined => typeof x === "string" && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(x) && x.length <= 100 ? number(Number(x)) : number(x);
export const label = (x: unknown): string | undefined => typeof x === "string" && /^[a-zA-Z0-9_.:+-]{1,180}$/.test(x) ? x : undefined;
export const timestamp = (x: unknown): number | undefined => typeof x === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(x) ? number(Date.parse(x)) : undefined;
export const LIMITS = { inputBytes: 128 * 1024 * 1024, totalBytes: 512 * 1024 * 1024, rows: 500_000, outputBytes: 64 * 1024 * 1024, logFiles: 40 } as const;
export interface InputFile { sha256: string; bytes: number; completeBytes: number; tornTailBytes: number; rows: Row[]; prefixHash?: (throughSeq: number) => string | undefined }

/** A concurrent writer's incomplete last line is excluded, never repaired or silently treated as a valid record. */
export function readLines(path: string): InputFile {
  if (statSync(path).size > LIMITS.inputBytes) throw new Error("input_too_large");
  const bytes = readFileSync(path);
  if (bytes.length > LIMITS.inputBytes) throw new Error("input_too_large");
  const complete = bytes.subarray(0, bytes.lastIndexOf(10) + 1);
  const rows: Row[] = [], ends: number[] = [];
  for (let offset = 0; offset < complete.length;) {
    const end = complete.indexOf(10, offset) + 1;
    const line = complete.subarray(offset, end - 1).toString("utf8"); offset = end;
    if (!line.trim()) continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { throw new Error("invalid_ndjson"); }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid_record");
    rows.push(raw as Row);
    ends.push(end);
    if (rows.length > LIMITS.rows) throw new Error("too_many_records");
  }
  return { sha256: createHash("sha256").update(complete).digest("hex"), bytes: bytes.length, completeBytes: complete.length, tornTailBytes: bytes.length - complete.length, rows,
    prefixHash: throughSeq => Number.isSafeInteger(throughSeq) && throughSeq >= 0 && throughSeq <= rows.length ? createHash("sha256").update(complete.subarray(0, throughSeq === 0 ? 0 : ends[throughSeq - 1]!)).digest("hex") : undefined };
}

export interface Window { since: number; until: number }
export interface Sample {
  atMs: number; eventSeq?: number; processRunId?: string; episode?: string; configHash?: string;
  readable: boolean; baseDown: boolean; hlDown: boolean;
  collateral?: number; suppliedCollateral?: number; countedCollateral?: number; short?: number; debtUsd?: number; mark?: number; oracle?: number; ratio?: number; lotCoins?: number;
  walletUsd?: number; marginUsd?: number; freeMarginUsd?: number; inFlight?: boolean;
  equityUsd?: number; leverage?: number; targetLeverage?: number; leverageGapRatio?: number;
  lendingDistance?: number; perpDistance?: number; lendingTrigger?: number; perpTrigger?: number;
  lendingTarget?: number; perpTarget?: number; lendingEmergency?: number; perpEmergency?: number;
  netDeltaCoins?: number; netDeltaUsd?: number; toleranceUsd?: number;
  lendingEquityUsd?: number; lendingTargetEquityUsd?: number; allocationGapUsd?: number;
  baseBlock?: number; hlAccountAtMs?: number; sourceAtMs?: number; borrowAprContinuous?: number; fundingRateHourly?: number;
  strategyNav?: StrategyNav;
}
const OPERATIONS = ["resizeLong", "resizeShort", "borrow", "repay", "bridge", "addMargin", "removeMargin"] as const;
type Operation = typeof OPERATIONS[number];
const operationOf = (x: unknown): Operation | undefined => OPERATIONS.includes(x as Operation) ? x as Operation : undefined;
const STATE_FIELDS = ["collateral", "debt", "short", "margin", "freeMargin", "wallet", "perpLeverage", "rawMargin"] as const;
export type RecordedState = Partial<Record<typeof STATE_FIELDS[number], number>>;
export interface RecordedTarget { kind: Operation; collateral?: number; size?: number; usd?: number; keep?: number; direction?: "toHyperCore" | "fromHyperCore" }
export interface IntentDetail {
  journalSeq: number; index: number; atMs: number; target?: RecordedTarget;
  before: RecordedState; expected: RecordedState; preRead?: { base: boolean; hl: boolean };
  key?: { kind: "baseTx" | "hlOrder" | "hlMargin" | "hlLeverage" | "bridge"; hash?: string; cloid?: string; nonce?: number; cancelOf?: string };
  settlement?: { journalSeq: number; atMs: number; status: "applied" | "none"; transferId?: string };
}
export interface Attempt {
  step: number; attempt: number; operation?: string; firstIntentAtMs?: number; outcomeAtMs?: number; outcome: string;
  prefundedSellRefusal?: PrefundedSellRefusal;
  costEstimateUsd: number; intents: number; failureClass?: string; retryGapObservedMs?: number;
  /** Additive journal observations, not receipt/fill verification. The old intents field remains a count. */
  journalSeq: number; intentDetails: IntentDetail[]; observed?: RecordedState;
  attemptNumberSource: "recorded" | "inferred-no-intent";
  planKind?: string; cause?: string; recoveryLevel?: string;
  observedRead?: { readStartedAtMs: number; readCompletedAtMs: number; readElapsedMs: number; mark?: number };
  transferId?: string;
}
export interface Episode {
  id: string; startMs: number; lastMs: number; outcome: string; growthOrders?: { planIndex: number; atMs: number; decision: GrowthOrder }[]; planKind?: string; cause?: string; configHash?: string;
  cashSources?: { planIndex: number; atMs: number; source: "counted-wallet" | "bridge-arrival"; evidence: "recorded" | "no-intervening-arrival" }[];
  configuredMode?: "fork" | "testnet" | "live";
  stepsPlanned: number; completedSteps: number; failureEvents: number; replans: number; recoveries: string[]; unresolvedKeys: number;
  journalCostEstimateUsd: number; attempts: Attempt[]; triggerSnapshot?: Sample; endingSnapshot?: Sample;
}

/** Deliberately never copies arbitrary keys, signed payloads, error strings or configuration. */
function recordedState(raw: unknown): RecordedState {
  const state = object(raw);
  return Object.fromEntries(STATE_FIELDS.flatMap(k => number(state[k]) === undefined ? [] : [[k, number(state[k])!]]));
}
function recordedTarget(raw: unknown): RecordedTarget | undefined {
  const t = object(raw), kind = operationOf(t.kind); if (!kind) return;
  const out: RecordedTarget = { kind };
  for (const field of kind === "resizeLong" ? ["collateral", "keep"] as const : kind === "resizeShort" ? ["size"] as const : ["usd"] as const) {
    const value = number(t[field]); if (value !== undefined && value >= 0) out[field] = value;
  }
  if (kind === "bridge" && (t.direction === "toHyperCore" || t.direction === "fromHyperCore")) out.direction = t.direction;
  return out;
}
function publicKey(raw: unknown): IntentDetail["key"] {
  const k = object(raw);
  const hex = (x: unknown, length: number): string | undefined => typeof x === "string" && new RegExp(`^0x[0-9a-fA-F]{${length}}$`).test(x) ? x : undefined;
  const nonce = number(k.nonce);
  if (k.kind === "baseTx") return { kind: k.kind, hash: hex(k.hash, 64), cancelOf: hex(k.cancelOf, 64), nonce: nonce !== undefined && Number.isSafeInteger(nonce) && nonce >= 0 ? nonce : undefined };
  if (k.kind === "hlOrder") return { kind: k.kind, cloid: hex(k.cloid, 32) };
  if (k.kind === "hlMargin" || k.kind === "hlLeverage" || k.kind === "bridge") return { kind: k.kind };
}
export interface BridgeRecord {
  id: string; startMs: number; lastMs: number; direction?: string; route?: string; status?: string;
  amountUsd?: number; routeFeeAllowanceUsd?: number; attestedProtocolFeeUsd?: number; attestedProtocolFeeBaseUnits?: string; burnedUsd?: number; sourceTx?: string; destinationTx?: string;
  observedDurationMs?: number; phases: { phase: string; atMs: number }[];
}

/** A conservative contiguous as-of prefix: a clock rollback must not reconnect a future intent to an earlier outcome. */
export function journalAsOf(rows: readonly Row[], until: number) {
  let end = rows.length, clockRegressions = 0, ambiguousCutoff = false;
  for (let i = 0; i < rows.length; i++) {
    const at = timestamp(rows[i]!.at);
    if (at === undefined) throw new Error("invalid_journal_time");
    const prior = i ? timestamp(rows[i - 1]!.at) : undefined;
    if (prior !== undefined && at < prior && at <= until) clockRegressions++;
    if (at > until && end === rows.length) end = i;
    if (i > end && at <= until) ambiguousCutoff = true;
  }
  return { rows: rows.slice(0, end), lastSequence: end ? number(rows[end - 1]!.seq) : 0, clockRegressions, ambiguousCutoff };
}

/** Only explicit numeric state and fixed identities leave a runtime record. No errors, payloads or endpoint URLs. */
export function sampleOf(row: Row): Sample | undefined {
  if (row.event !== "telemetry.snapshot" || row.schemaVersion !== 1) return undefined;
  const atMs = number(row.observedAtMs) ?? timestamp(row.ts);
  if (atMs === undefined) return undefined;
  const p = object(row.policy), t = object(row.targets), d = object(row.distances), down = object(row.down);
  const l = object(t.lending), h = object(t.perp);
  const rawQ = number(p.collateral);
  const Q = rawQ === undefined ? undefined : rawQ + (number(p.walletCollateral) ?? 0);
  const countedQ = number(row.countedCollateral) ?? Q;
  const S = number(p.short), ratio = number(p.ratio), mark = number(p.mark), debt = number(p.debt);
  const delta = Q !== undefined && S !== undefined && ratio !== undefined ? Q * ratio - S : undefined;
  const equity = number(row.equityUsd), leverage = number(row.leverage), target = number(t.leverage);
  const lending = countedQ !== undefined && mark !== undefined && ratio !== undefined && debt !== undefined ? countedQ * mark * ratio - debt : undefined;
  const desired = equity !== undefined && target !== undefined && number(t.targetLtv) !== undefined ? equity * target * (1 - Number(t.targetLtv)) : undefined;
  const maxRatio = number(row.maxNetDeltaRatio);
  const tolerance = number(row.hedgeToleranceUsd) ?? (Q !== undefined && S !== undefined && ratio !== undefined && mark !== undefined && maxRatio !== undefined && number(p.lot) !== undefined ? Math.max(maxRatio * Math.max(Q * ratio, S) * mark, 10 + Number(p.lot) * mark) : undefined);
  const baseDown = down.base === true || row.baseDown === true;
  const hlDown = down.hl === true || row.hlDown === true;
  const nav = strategyNavSchema.safeParse(row.strategyNav);
  return {
    atMs, eventSeq: number(row.eventSeq), processRunId: label(row.processRunId), episode: label(row.episode), configHash: label(row.configHash),
    ...(nav.success && { strategyNav: nav.data }), hlAccountAtMs: number(row.hlAccountAtMs),
    readable: row.status !== "unavailable" && row.status !== "partial" && !baseDown && !hlDown && Q !== undefined && S !== undefined && mark !== undefined,
    baseDown, hlDown, collateral: Q, suppliedCollateral: rawQ, countedCollateral: countedQ, short: S, debtUsd: debt, mark, oracle: number(p.oracle), ratio, lotCoins: number(p.lot),
    walletUsd: number(row.countedWalletUsd) ?? number(p.wallet), marginUsd: number(p.margin), freeMarginUsd: number(p.freeMargin), inFlight: typeof p.inFlight === "boolean" ? p.inFlight : undefined,
    equityUsd: equity, leverage, targetLeverage: target, leverageGapRatio: leverage !== undefined && target && target > 0 ? leverage / target - 1 : undefined,
    lendingDistance: number(d.lending), perpDistance: number(d.perp), lendingTrigger: number(l.trigger), perpTrigger: number(h.trigger),
    lendingTarget: number(l.target), perpTarget: number(h.target), lendingEmergency: number(l.emergency), perpEmergency: number(h.emergency),
    netDeltaCoins: delta, netDeltaUsd: delta !== undefined && mark !== undefined ? delta * mark : undefined, toleranceUsd: tolerance,
    lendingEquityUsd: lending, lendingTargetEquityUsd: desired, allocationGapUsd: lending !== undefined && desired !== undefined ? lending - desired : undefined,
    baseBlock: number(row.baseBlock), sourceAtMs: number(row.hlAt), borrowAprContinuous: number(object(row.rates).borrowAprContinuous), fundingRateHourly: number(object(row.rates).fundingRateHourly),
  };
}

/** Validate the whole journal sequence before projecting selected history; no writer is opened. */
export function episodesOf(rows: readonly Row[], window: Window, samples: readonly Sample[]): Episode[] {
  const groups = new Map<string, Row[]>();
  let seq = 0;
  for (const e of rows) {
    if (e.seq !== ++seq) throw new Error("invalid_journal_sequence");
    if (timestamp(e.at) === undefined) throw new Error("invalid_journal_time");
  }
  const boundary = journalAsOf(rows, window.until);
  // The legacy engine considered only arrivals after the previous episode was planned.
  const withoutArrival = new Set<string>();
  let previousPlan = false, interveningArrival = false;
  for (const e of boundary.rows) {
    if (e.kind === "bridge" && e.step === "arrived") interveningArrival = true;
    if (e.kind !== "episode") continue;
    const id = label(e.id); if (!id) throw new Error("invalid_episode_id");
    const group = groups.get(id) ?? []; group.push(e); groups.set(id, group);
    if (e.step === "planned") {
      const d = object(e.data), p = object(d.plan);
      if (!boundary.ambiguousCutoff && !boundary.clockRegressions && previousPlan && !interveningArrival &&
          p.kind === "arrival" && object(d.goal).kind === "run" && object(array(p.steps)[0]).kind === "repay") withoutArrival.add(id);
      previousPlan = true; interveningArrival = false;
    }
  }
  const out: Episode[] = [];
  for (const [id, events] of groups) {
    const startMs = timestamp(events[0]!.at)!, lastMs = timestamp(events.at(-1)!.at)!;
    const atBoundary = events.filter(e => timestamp(e.at)! <= window.until);
    const ended = atBoundary.some(e => ["completed", "aborted", "aborted:drill"].includes(String(e.step)));
    const touched = atBoundary.some(e => timestamp(e.at)! >= window.since);
    if (startMs > window.until || (lastMs < window.since && ended && !touched)) continue;
    const planEntry = events.find(e => e.step === "planned"), initial = object(planEntry?.data), plan = object(initial.plan);
    const attempts = new Map<string, Attempt>(); const intentions = new Map<number, number>(); const settlements = new Set<string>();
    const intentDetails = new Map<number, IntentDetail[]>();
    const plannedSteps = [...array(plan.steps)];
    const contexts: { planKind?: string; cause?: string; recoveryLevel?: string }[] = plannedSteps.map(() => ({ planKind: label(plan.kind), cause: label(plan.cause) }));
    let completedSteps = 0, failureEvents = 0, replans = 0, cost = 0, steps = array(plan.steps).length;
    const recoveries: string[] = [];
    const growthOrders: NonNullable<Episode["growthOrders"]> = [];
    const cashSources: NonNullable<Episode["cashSources"]> = [];
    let outcome = "pending";
    for (const e of events) {
      const at = timestamp(e.at)!; if (at > window.until) break;
      const d = object(e.data), match = /^step:(\d+):(intent|settled|done|failed)$/.exec(String(e.step));
      if (e.step === "planned" || e.step === "replanned") {
        const atPlan = object(d.plan), planIndex = e.step === "planned" ? 0 : replans + 1;
        const decision = growthOrderSchema.safeParse(atPlan.growthOrder);
        if (decision.success) growthOrders.push({ planIndex, atMs: at, decision: decision.data });
        if (atPlan.kind === "arrival" && (atPlan.cashSource === "counted-wallet" || atPlan.cashSource === "bridge-arrival"))
          cashSources.push({ planIndex, atMs: at, source: atPlan.cashSource, evidence: "recorded" });
        else if (e.step === "planned" && withoutArrival.has(id))
          cashSources.push({ planIndex, atMs: at, source: "counted-wallet", evidence: "no-intervening-arrival" });
      }
      if (match) {
        const step = Number(match[1]), phase = match[2];
        if (phase === "settled") {
          const intent = number(d.intent);
          if (intent !== undefined && (d.status === "applied" || d.status === "none")) {
            settlements.add(`${step}:${intent}`);
            const detail = intentDetails.get(step)?.[intent];
            if (detail) detail.settlement = { journalSeq: Number(e.seq), atMs: at, status: d.status, ...(d.status === "applied" && label(d.transferId) ? { transferId: label(d.transferId) } : {}) };
          }
          continue;
        }
        const latest = [...attempts.values()].filter(a => a.step === step).at(-1), explicit = number(d.attempt);
        // done has no attempt field. A terminal readback after a failed attempt must not rewrite that failure.
        const attempt = explicit ?? (latest ? latest.attempt + (phase === "done" && latest.outcome === "failed" ? 1 : 0) : 0);
        const key = `${step}:${attempt}`;
        const a: Attempt = attempts.get(key) ?? { step, attempt, outcome: "unresolved", costEstimateUsd: 0, intents: 0, journalSeq: Number(e.seq), intentDetails: [], attemptNumberSource: explicit === undefined ? "inferred-no-intent" : "recorded", operation: operationOf(object(plannedSteps[step]).kind), ...contexts[step] };
        if (phase === "intent") {
          a.firstIntentAtMs ??= at; a.intents++; a.operation = operationOf(object(d.target).kind) ?? a.operation;
          const details = intentDetails.get(step) ?? [], pre = object(d.preRead);
          const detail: IntentDetail = { journalSeq: Number(e.seq), index: details.length, atMs: at, target: recordedTarget(d.target), before: recordedState(d.pre), expected: recordedState(d.expectedPost), key: publicKey(d.key),
            ...(typeof pre.base === "boolean" && typeof pre.hl === "boolean" ? { preRead: { base: pre.base, hl: pre.hl } } : {}) };
          details.push(detail); intentDetails.set(step, details); a.intentDetails.push(detail);
          intentions.set(step, (intentions.get(step) ?? 0) + 1);
        } else {
          const paid = number(d.costUsd) ?? 0; a.costEstimateUsd += paid; cost += paid;
          a.outcomeAtMs = at; a.outcome = phase === "done" ? "completed" : "failed";
          a.observed = recordedState(d.observed);
          const read = observedActionReadSchema.safeParse(d.observedRead);
          if (read.success && read.data.readCompletedAtMs <= at && at - read.data.readStartedAtMs <= 30_000) a.observedRead = read.data;
          a.transferId = label(d.transferId);
          if (phase === "failed") {
            failureEvents++; a.failureClass = label(d.class);
            if (a.operation === "resizeShort" && a.failureClass === "infeasible" && d.prefundedSellRefusal) {
              const evidence = prefundedSellRefusalSchema.safeParse(d.prefundedSellRefusal);
              if (evidence.success) a.prefundedSellRefusal = evidence.data;
            }
          } else completedSteps++;
        }
        attempts.set(key, a);
      } else if (e.step === "replanned") {
        replans++; const replanned = object(d.plan), next = array(replanned.steps); steps += next.length; plannedSteps.push(...next);
        contexts.push(...next.map(() => ({ planKind: label(replanned.kind), cause: label(replanned.cause) })));
      } else if (e.step === "recovery") {
        const level = label(d.level); if (level) recoveries.push(level); const next = array(d.steps); steps += next.length; plannedSteps.push(...next);
        contexts.push(...next.map(() => ({ planKind: "recovery", recoveryLevel: level })));
      }
      else if (["completed", "aborted", "aborted:drill", "halted"].includes(String(e.step))) outcome = String(e.step);
    }
    const list = [...attempts.values()];
    for (const a of list) {
      const prior = list.filter(b => b.step === a.step && b.attempt < a.attempt && b.outcomeAtMs !== undefined).at(-1);
      if (prior && a.firstIntentAtMs !== undefined && a.firstIntentAtMs >= prior.outcomeAtMs!) a.retryGapObservedMs = a.firstIntentAtMs - prior.outcomeAtMs!;
    }
    let unresolvedKeys = 0;
    for (const [step, count] of intentions) for (let i = 0; i < count; i++) if (!settlements.has(`${step}:${i}`)) unresolvedKeys++;
    const local = samples.filter(s => s.atMs >= startMs - 30_000 && s.atMs <= Math.min(lastMs, window.until) && (!s.configHash || !initial.configHash || s.configHash === initial.configHash)).toSorted((a, b) => a.atMs - b.atMs);
    const triggerSnapshot = local.findLast(s => s.atMs <= startMs && s.readable);
    const mode = object(initial.config).mode;
    out.push({ id, startMs, lastMs: Math.min(lastMs, window.until), outcome, ...(cashSources.length && { cashSources }),
      ...(growthOrders.length && { growthOrders }), planKind: label(plan.kind), cause: label(plan.cause), configHash: label(initial.configHash),
      ...(mode === "fork" || mode === "testnet" || mode === "live" ? { configuredMode: mode } : {}),
      stepsPlanned: steps, completedSteps, failureEvents, replans, recoveries, unresolvedKeys, journalCostEstimateUsd: cost, attempts: list, triggerSnapshot, endingSnapshot: local.findLast(s => s.readable && s.episode === id) });
  }
  return out;
}

export function bridgesOf(rows: readonly Row[], window: Window): BridgeRecord[] {
  const groups = new Map<string, Row[]>();
  for (const row of journalAsOf(rows, window.until).rows) if (row.kind === "bridge" && label(row.id)) { const list = groups.get(String(row.id)) ?? []; list.push(row); groups.set(String(row.id), list); }
  const out: BridgeRecord[] = [];
  for (const [id, all] of groups) {
    const startMs = timestamp(all[0]!.at)!, lastMs = timestamp(all.at(-1)!.at)!;
    const events = all.filter(e => timestamp(e.at)! <= window.until);
    const touched = events.some(e => timestamp(e.at)! >= window.since);
    if (startMs > window.until || (lastMs < window.since && !touched && ["arrived", "failed"].includes(String(events.at(-1)?.step)))) continue;
    const d = Object.assign({}, ...events.map(e => object(e.data))) as Row;
    const phases = events.map(e => ({ phase: label(e.step) ?? "other", atMs: timestamp(e.at)! }));
    const status = label(events.at(-1)?.step);
    out.push({ id, startMs, lastMs: Math.min(lastMs, window.until), direction: label(d.direction), route: label(d.route), status,
      amountUsd: decimal(d.amount) !== undefined ? decimal(d.amount)! / 1e6 : undefined,
      routeFeeAllowanceUsd: decimal(d.fee) !== undefined ? decimal(d.fee)! / 1e6 : undefined,
      attestedProtocolFeeUsd: decimal(d.feeExecuted) !== undefined ? decimal(d.feeExecuted)! / 1e6 : undefined,
      attestedProtocolFeeBaseUnits: typeof d.feeExecuted === "string" && /^\d+$/.test(d.feeExecuted) ? d.feeExecuted : undefined,
      burnedUsd: decimal(d.burnAmount) !== undefined ? decimal(d.burnAmount)! / 1e6 : undefined,
      sourceTx: label(d.sourceTx), destinationTx: label(d.destinationTx),
      observedDurationMs: status === "arrived" || status === "failed" ? timestamp(events.at(-1)!.at)! - startMs : undefined, phases });
  }
  return out;
}

export function statistics(values: readonly number[]) {
  const xs = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  const percentile = (p: number) => xs.length ? xs[Math.max(0, Math.ceil(p * xs.length) - 1)] : undefined;
  return { count: xs.length, min: xs[0], p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: xs.at(-1) };
}

/** Sampling estimate only: never interpolate over a restart, failed read, reversed clock or long data gap. */
export function exposureOf(samples: readonly Sample[], window: Window, maxGapMs = 60_000, canIntegrate: (from: Sample, to: Sample) => boolean = () => true) {
  let coveredMs = 0, outsideToleranceMs = 0, absoluteUsdSeconds = 0;
  const runs = new Map<string, Sample[]>();
  for (const s of samples) { const id = s.processRunId ?? "unknown"; const row = runs.get(id) ?? []; row.push(s); runs.set(id, row); }
  const ordered = [...runs.values()].flatMap(ss => ss.every(s => s.eventSeq !== undefined) ? ss.toSorted((a, b) => a.eventSeq! - b.eventSeq!) : ss);
  const badClocks = new Set<string>();
  for (let i = 1; i < ordered.length; i++) if (ordered[i]!.processRunId === ordered[i - 1]!.processRunId && ordered[i]!.atMs < ordered[i - 1]!.atMs) badClocks.add(ordered[i]!.processRunId ?? "unknown");
  const intervals: { from: number; to: number; delta: number; tolerance: number }[] = [];
  let equityPeak: number | undefined, maxDrawdownUsd = 0;
  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i]!, next = ordered[i + 1];
    if (s.atMs >= window.since && s.atMs <= window.until && s.readable && s.equityUsd !== undefined) { equityPeak = Math.max(equityPeak ?? s.equityUsd, s.equityUsd); maxDrawdownUsd = Math.max(maxDrawdownUsd, equityPeak - s.equityUsd); }
    if (!next || !s.readable || !next.readable || badClocks.has(s.processRunId ?? "unknown") || s.processRunId !== next.processRunId || next.atMs - s.atMs > maxGapMs || next.atMs <= s.atMs || s.netDeltaUsd === undefined || s.toleranceUsd === undefined || !canIntegrate(s, next)) continue;
    const from = Math.max(s.atMs, window.since), to = Math.min(next.atMs, window.until);
    if (to > from) intervals.push({ from, to, delta: Math.abs(s.netDeltaUsd), tolerance: s.toleranceUsd });
  }
  let coveredUntil = window.since, overlaps = 0;
  for (const x of intervals.sort((a, b) => a.from - b.from)) {
    if (x.from < coveredUntil) overlaps++;
    const ms = Math.max(0, x.to - Math.max(x.from, coveredUntil));
    coveredMs += ms; absoluteUsdSeconds += x.delta * ms / 1000;
    if (x.delta > x.tolerance) outsideToleranceMs += ms;
    coveredUntil = Math.max(coveredUntil, x.to);
  }
  const good = ordered.filter(s => s.atMs >= window.since && s.atMs <= window.until && s.readable).toSorted((a, b) => a.atMs - b.atMs);
  const first = good[0]?.equityUsd, last = good.at(-1)?.equityUsd;
  return { basis: "left-sample estimate, not continuous on-chain exposure" as const, coveredMs, unobservedMs: Math.max(0, window.until - window.since - coveredMs), outsideToleranceMs, absoluteUsdSeconds, clockDiscontinuousRuns: [...badClocks], overlappingSegments: overlaps,
    maxAbsoluteDeltaUsd: good.length ? good.reduce((n, s) => Math.max(n, Math.abs(s.netDeltaUsd ?? 0)), 0) : undefined,
    equityChangeUsd: first !== undefined && last !== undefined ? last - first : undefined, maxObservedDrawdownUsd: equityPeak !== undefined ? maxDrawdownUsd : undefined,
    equityQualification: "Observed counted-equity change; not cash-flow-adjusted P&L. In-flight exclusions and external cash flows can create apparent drawdown." };
}
