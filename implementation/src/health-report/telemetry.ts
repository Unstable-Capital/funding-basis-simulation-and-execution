/** Pure decoding of private log input. Only known, validated fields leave this boundary. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { telemetrySchemas, type TelemetryKind } from "../log/telemetry.ts";

type Row = Record<string, unknown>;
const finite = z.number().finite();
const integer = finite.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const runId = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const iso = z.string().datetime({ precision: 3 });
const coreIdentity = z.object({ processRunId: runId, eventSeq: integer.positive() }).strict();
const identity = z.object({ processRunId: runId, eventSeq: integer.positive(),
  episode: z.string().regex(/^episode-[A-Za-z0-9-]+$/).optional(), step: integer.optional(), attempt: integer.optional() }).strict();
const metaKeys = new Set(["event", "schemaVersion", "observedAtMs", "processRunId", "eventSeq", "episode", "step", "attempt", "ts", "level"]);
const object = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
const digest = (x: unknown): string => createHash("sha256").update(JSON.stringify(canonical(x))).digest("hex");
function canonical(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(canonical);
  return object(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
}
function pick(row: Row, keys: readonly string[]): Row { return Object.fromEntries(keys.filter(k => row[k] !== undefined).map(k => [k, row[k]])); }

const rpcMethods = new Set("eth_chainId eth_blockNumber eth_getBlockByNumber eth_getBlockByHash eth_call eth_estimateGas eth_getBalance eth_getCode eth_getStorageAt eth_getTransactionCount eth_getTransactionByHash eth_getTransactionReceipt eth_getLogs eth_sendRawTransaction eth_gasPrice eth_maxPriorityFeePerGas eth_feeHistory eth_fillTransaction net_version web3_clientVersion other".split(" "));
const hlMethods = new Set("meta metaAndAssetCtxs allMids userAbstraction clearinghouseState spotClearinghouseState activeAssetData userRole userFunding orderStatus openOrders frontendOpenOrders userFills userFillsByTime historicalOrders userNonFundingLedgerUpdates order cancel cancelByCloid updateLeverage updateIsolatedMargin usdClassTransfer withdraw3 clockSkew other".split(" "));
const requestSchema = z.object({ venue: z.enum(["rpc", "hyperliquid"]), endpoint: z.string(), method: z.string(), outcome: z.enum(["ok", "error"]), durationMs: finite.nonnegative() }).strict().refine(r => r.venue === "rpc"
  ? /^rpc:(?:[1-9][0-9]{0,14}|unknown)$/.test(r.endpoint) && rpcMethods.has(r.method)
  : (r.endpoint === "mainnet" || r.endpoint === "testnet") && hlMethods.has(r.method));
const engineOperations: Record<string, readonly string[]> = { tick: ["tick"], action: ["resizeLong", "resizeShort", "borrow", "repay", "addMargin", "removeMargin", "bridge", "quoteBridge"], settlement: ["settle-key", "poll-transfer"], read: ["snapshot"], wait: ["read-retry", "step-retry", "bridge-retry"], other: ["other"] };
const engineSchema = z.object({ phase: z.enum(["tick", "action", "settlement", "read", "wait", "other"]), operation: z.string(), mode: z.enum(["execution", "recovery", "other"]), outcome: z.enum(["ok", "error"]), durationMs: finite.nonnegative() }).strict().refine(r => r.operation === "other" || engineOperations[r.phase]!.includes(r.operation));
const daemonSchemas = {
  "daemon.start": z.object({ goal: z.enum(["run", "start", "local", "flat", "emergency-only", "image"]), configHash: hash, skewMs: finite }).strict(),
  "daemon.reload": z.object({ from: hash, to: hash }).strict(),
  "daemon.clock": z.object({ ok: z.boolean().optional(), skewMs: finite.optional(), errorPresent: z.boolean() }).strict(),
  "daemon.tick": z.object({ errorPresent: z.boolean() }).strict(),
  "daemon.alert": z.object({ errorPresent: z.boolean() }).strict(),
} as const;

export interface SequenceRange { from: number; through: number }
export interface TelemetryRunCoverage {
  processRunId: string; firstEventSeq: number; lastEventSeq: number; acceptedRows: number;
  gaps: SequenceRange[]; rejectedSequences: number[]; conflictingSequences: number[];
  clockReversals: { beforeEventSeq: number; afterEventSeq: number }[];
  /** A supplied log slice cannot establish that a process began/ended or that logging stayed healthy. */
  prefixAndSuffix: "unproven";
}
export interface TelemetrySpan {
  kind: "attempt" | "wait" | "evm_submission"; processRunId: string; episode?: string; step?: number; attempt?: number;
  operation?: string; submissionId?: number; chainId?: number; txHash?: string;
  startEventSeq?: number; endEventSeq?: number; startAtMs?: number; endAtMs?: number;
  durationMs?: number; requestedMs?: number; actualMs?: number; outcome?: string;
  status: "complete" | "censored" | "ambiguous";
  reasons: ("missing-start" | "missing-end" | "missing-correlation" | "overlapping-starts" | "correlation-conflict" | "sequence-gap" | "clock-reversal")[];
}
export type TelemetryReason = "invalid_record" | "unsupported_version" | "unknown_kind" | "missing_identity" | "invalid_envelope" | "invalid_payload" | "identity_conflict" | "sequence_gap" | "clock_reversal" | "legacy_uncorrelated" | "unpaired_start" | "unpaired_end" | "ambiguous_span";
export interface DecodedTelemetry {
  rows: Row[]; spans: TelemetrySpan[];
  coverage: {
    inputRows: number; acceptedRows: number; ignoredRows: number; duplicates: number; legacyRows: number;
    invalidRecords: number; unsupportedVersions: number; unknownKinds: number; missingIdentity: number;
    identityConflicts: number; sequenceGapEvents: number; unpairedStarts: number; unpairedEnds: number;
    reasons: { code: TelemetryReason; count: number }[]; runs: TelemetryRunCoverage[];
    limitation: string;
  };
}

/** A continuous sample estimate must not cross missing, rejected or conflicting event identities. */
export function intervalHasTelemetryBreak(run: TelemetryRunCoverage | undefined, fromSeq: number, toSeq: number): boolean {
  if (!run || !Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < run.firstEventSeq || toSeq > run.lastEventSeq || fromSeq >= toSeq || run.clockReversals.length) return true;
  const contains = (xs: readonly number[]) => {
    let lo = 0, hi = xs.length;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (xs[m]! < fromSeq) lo = m + 1; else hi = m; }
    return lo < xs.length && xs[lo]! <= toSeq;
  };
  if (contains(run.rejectedSequences) || contains(run.conflictingSequences)) return true;
  let lo = 0, hi = run.gaps.length;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (run.gaps[m]!.through < fromSeq) lo = m + 1; else hi = m; }
  return lo < run.gaps.length && run.gaps[lo]!.from <= toSeq;
}

function semantics(kind: TelemetryKind, p: Row): boolean {
  if (kind === "attempt" || kind === "evm_submission") return p.phase === "start" ? p.durationMs === undefined && p.outcome === undefined : p.durationMs !== undefined && p.outcome !== undefined;
  if (kind === "wait") return p.phase === "start" ? p.actualMs === undefined && p.outcome === undefined : p.actualMs !== undefined && p.outcome !== undefined;
  if (kind === "swap_quote") return p.stage !== "signed" || p.txHash !== undefined;
  if (kind === "gas_valuation") return p.status !== "priced" || (typeof p.ethUsd === "number" && p.ethUsd > 0 && p.usd !== undefined && p.priceAtMs !== undefined && p.priceSource !== undefined);
  if (kind === "snapshot") {
    const down = p.down as { base: boolean; hl: boolean };
    const nav = p.strategyNav as { status: string; deferred?: unknown } | undefined;
    if ((nav?.status === "observed" || nav?.deferred) && (p.status !== "fresh" || (p.policy as { inFlight?: boolean } | undefined)?.inFlight !== false)) return false;
    return p.status === "unavailable" ? p.policy === undefined && p.equityUsd === undefined : p.policy !== undefined && p.targets !== undefined && p.distances !== undefined && p.equityUsd !== undefined && (p.status === "partial" ? down.base || down.hl : !down.base && !down.hl);
  }
  return true;
}

/** Decode ALL supplied rows before selecting a report window; otherwise legitimate endpoints become censored. */
export function decodeTelemetry(input: readonly unknown[]): DecodedTelemetry {
  if (input.length > 500_000) throw new Error("too_many_telemetry_records");
  const counts = new Map<TelemetryReason, number>();
  const note = (code: TelemetryReason, n = 1) => counts.set(code, (counts.get(code) ?? 0) + n);
  type Seen = { seq: number; row?: Row; fingerprint?: string; conflict: boolean; rejected: boolean };
  const processes = new Map<string, Map<number, Seen>>();
  const legacy: Row[] = [];
  let duplicates = 0, ignoredRows = 0;
  for (const raw of input) {
    if (!object(raw)) { note("invalid_record"); continue; }
    const isTelemetry = typeof raw.event === "string" && raw.event.startsWith("telemetry."), isProfile = typeof raw.event === "string" && raw.event.startsWith("profile."), isDaemon = typeof raw.event === "string" && raw.event.startsWith("daemon.");
    const core = coreIdentity.safeParse(pick(raw, ["processRunId", "eventSeq"]));
    const ids = identity.safeParse(pick(raw, ["processRunId", "eventSeq", "episode", "step", "attempt"]));
    const hasEnvelope = isTelemetry || raw.schemaVersion !== undefined || raw.processRunId !== undefined || raw.eventSeq !== undefined;
    let seen: Seen | undefined;
    if (hasEnvelope && core.success) {
      const run = processes.get(core.data.processRunId) ?? new Map<number, Seen>(); processes.set(core.data.processRunId, run);
      seen = run.get(core.data.eventSeq);
      if (!seen) { seen = { seq: core.data.eventSeq, conflict: false, rejected: false }; run.set(core.data.eventSeq, seen); }
    }
    const reject = (code: TelemetryReason) => {
      note(code);
      if (seen) {
        seen.rejected = true;
        if (seen.row && !seen.conflict) { seen.conflict = true; note("identity_conflict"); }
      }
    };
    if (typeof raw.event !== "string") { reject("invalid_record"); continue; }
    if (!isTelemetry && !isProfile && !isDaemon && !hasEnvelope) { ignoredRows++; continue; }
    if (hasEnvelope && raw.schemaVersion !== 1) { reject("unsupported_version"); continue; }
    if (hasEnvelope && !ids.success) { reject("missing_identity"); continue; }
    const ts = raw.ts === undefined ? undefined : iso.safeParse(raw.ts);
    const observed = integer.safeParse(raw.observedAtMs);
    if ((ts && !ts.success) || (raw.level !== undefined && !["info", "warn", "error"].includes(String(raw.level))) || (isTelemetry ? !observed.success : !ts?.success)) { reject("invalid_envelope"); continue; }
    const common: Row = { event: raw.event, ...(hasEnvelope && ids.success ? { schemaVersion: 1, ...ids.data } : {}), ...(ts?.success ? { ts: ts.data } : {}), ...(raw.level !== undefined ? { level: raw.level } : {}), ...(observed.success ? { observedAtMs: observed.data } : {}) };
    let payload: Row | undefined;
    if (isTelemetry) {
      const kind = raw.event.slice("telemetry.".length);
      if (!Object.hasOwn(telemetrySchemas, kind)) { reject("unknown_kind"); continue; }
      const parsed = telemetrySchemas[kind as TelemetryKind].safeParse(Object.fromEntries(Object.entries(raw).filter(([k]) => !metaKeys.has(k))));
      if (!parsed.success || !semantics(kind as TelemetryKind, parsed.data)) { reject("invalid_payload"); continue; }
      payload = parsed.data;
    } else if (raw.event === "profile.request" || raw.event === "profile.engine") {
      const parsed = raw.event === "profile.request" ? requestSchema.safeParse(pick(raw, ["venue", "endpoint", "method", "outcome", "durationMs"])) : engineSchema.safeParse(pick(raw, ["phase", "operation", "mode", "outcome", "durationMs"]));
      if (!parsed.success) { reject("invalid_payload"); continue; }
      payload = parsed.data;
    } else if (Object.hasOwn(daemonSchemas, raw.event)) {
      const kind = raw.event as keyof typeof daemonSchemas;
      const p = pick(raw, kind === "daemon.start" ? ["goal", "configHash", "skewMs"] : kind === "daemon.reload" ? ["from", "to"] : kind === "daemon.clock" ? ["ok", "skewMs"] : []);
      if (kind !== "daemon.start" && kind !== "daemon.reload") p.errorPresent = raw.error !== undefined;
      const parsed = daemonSchemas[kind].safeParse(p);
      if (!parsed.success) { reject("invalid_payload"); continue; }
      payload = parsed.data;
    } else { reject("unknown_kind"); continue; }
    const row = { ...common, ...payload }, fingerprint = digest(row);
    if (seen) {
      if (seen.rejected && !seen.conflict) { seen.conflict = true; note("identity_conflict"); }
      if (seen.fingerprint !== undefined) {
        if (seen.fingerprint === fingerprint) duplicates++;
        else { if (!seen.conflict) note("identity_conflict"); seen.conflict = true; }
      } else { seen.row = row; seen.fingerprint = fingerprint; }
    } else {
      // Identical legacy records can be distinct calls in the same millisecond. Do not guess a deduplication identity.
      legacy.push(row); note("legacy_uncorrelated");
    }
  }
  const rows: Row[] = [], runs: TelemetryRunCoverage[] = [];
  for (const [processRunId, seen] of processes) {
    const ordered = [...seen.values()].sort((a, b) => a.seq - b.seq);
    const run: TelemetryRunCoverage = { processRunId, firstEventSeq: ordered[0]!.seq, lastEventSeq: ordered.at(-1)!.seq, acceptedRows: 0, gaps: [], rejectedSequences: [], conflictingSequences: [], clockReversals: [], prefixAndSuffix: "unproven" };
    let priorSeq: number | undefined, priorTime: number | undefined, priorTimedSeq: number | undefined;
    for (const item of ordered) {
      if (priorSeq !== undefined && item.seq > priorSeq + 1) { run.gaps.push({ from: priorSeq + 1, through: item.seq - 1 }); note("sequence_gap", item.seq - priorSeq - 1); }
      priorSeq = item.seq;
      if (item.conflict) run.conflictingSequences.push(item.seq);
      if (item.rejected) run.rejectedSequences.push(item.seq);
      if (!item.row || item.conflict || item.rejected) continue;
      const time = typeof item.row.observedAtMs === "number" ? item.row.observedAtMs : Date.parse(String(item.row.ts));
      if (priorTime !== undefined && time < priorTime) { run.clockReversals.push({ beforeEventSeq: priorTimedSeq!, afterEventSeq: item.seq }); note("clock_reversal"); }
      priorTime = time; priorTimedSeq = item.seq;
      rows.push(item.row); run.acceptedRows++;
    }
    runs.push(run);
  }
  rows.push(...legacy);
  const spans = spansOf(rows, runs);
  for (const span of spans) {
    if (span.startEventSeq !== undefined && span.endEventSeq === undefined) note("unpaired_start");
    if (span.startEventSeq === undefined && span.endEventSeq !== undefined) note("unpaired_end");
    if (span.status === "ambiguous") note("ambiguous_span");
  }
  return { rows, spans, coverage: { inputRows: input.length, acceptedRows: rows.length, ignoredRows, duplicates, legacyRows: legacy.length,
    invalidRecords: (counts.get("invalid_record") ?? 0) + (counts.get("invalid_envelope") ?? 0) + (counts.get("invalid_payload") ?? 0), unsupportedVersions: counts.get("unsupported_version") ?? 0, unknownKinds: counts.get("unknown_kind") ?? 0, missingIdentity: counts.get("missing_identity") ?? 0, identityConflicts: counts.get("identity_conflict") ?? 0, sequenceGapEvents: counts.get("sequence_gap") ?? 0, unpairedStarts: counts.get("unpaired_start") ?? 0, unpairedEnds: counts.get("unpaired_end") ?? 0,
    reasons: [...counts].map(([code, count]) => ({ code, count })), runs,
    limitation: "Sequence continuity covers supplied versioned records only. Missing process prefixes/suffixes, silent validation failures, logger outages and heartbeat absence cannot be disproved; legacy records have no deduplication identity." } };
}

function spansOf(rows: readonly Row[], runs: readonly TelemetryRunCoverage[]): TelemetrySpan[] {
  const groups = new Map<string, Row[]>(), out: TelemetrySpan[] = [];
  const runMap = new Map(runs.map(r => [r.processRunId, r]));
  const project = (start: Row | undefined, end: Row | undefined, reasons: TelemetrySpan["reasons"]): TelemetrySpan => {
    const r = start ?? end!;
    return { kind: String(r.event).slice(10) as TelemetrySpan["kind"], ...pick(r, ["processRunId", "episode", "step", "attempt", "operation", "submissionId", "chainId", "txHash"]),
      ...(start && { startEventSeq: start.eventSeq, startAtMs: start.observedAtMs }), ...(end && { endEventSeq: end.eventSeq, endAtMs: end.observedAtMs, ...pick(end, ["durationMs", "actualMs", "outcome"]) }), ...pick(r, ["requestedMs"]),
      status: reasons.some(x => x === "overlapping-starts" || x === "correlation-conflict" || x === "missing-correlation") ? "ambiguous" : reasons.length ? "censored" : "complete", reasons } as TelemetrySpan;
  };
  for (const row of rows) {
    if (!["telemetry.attempt", "telemetry.wait", "telemetry.evm_submission"].includes(String(row.event))) continue;
    if (row.event === "telemetry.attempt" && (row.episode === undefined || row.step === undefined || row.attempt === undefined)) { out.push(project(row.phase === "start" ? row : undefined, row.phase === "end" ? row : undefined, ["missing-correlation"])); continue; }
    const key = JSON.stringify(row.event === "telemetry.evm_submission" ? [row.processRunId, row.event, row.submissionId] : [row.processRunId, row.event, row.episode, row.step, row.attempt, row.operation]);
    const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
  }
  for (const group of groups.values()) {
    // Multiple outstanding starts cannot be disambiguated without a producer span id. Never guess FIFO/LIFO.
    let open = false, overlap = false;
    for (const r of group) { if (r.phase === "start") { if (open) overlap = true; open = true; } else open = false; }
    if (overlap) { for (const r of group) out.push(project(r.phase === "start" ? r : undefined, r.phase === "end" ? r : undefined, ["overlapping-starts"])); continue; }
    let start: Row | undefined;
    for (const r of group) {
      if (r.phase === "start") { start = r; continue; }
      if (!start) { out.push(project(undefined, r, ["missing-start"])); continue; }
      const reasons: TelemetrySpan["reasons"] = [];
      if (r.event === "telemetry.evm_submission" && (r.txHash !== start.txHash || r.chainId !== start.chainId || r.episode !== start.episode || r.step !== start.step || r.attempt !== start.attempt) || r.event === "telemetry.wait" && r.requestedMs !== start.requestedMs) reasons.push("correlation-conflict");
      const run = runMap.get(String(r.processRunId));
      if (run?.clockReversals.length) reasons.push("clock-reversal");
      if (intervalHasTelemetryBreak(run && { ...run, clockReversals: [] }, Number(start.eventSeq), Number(r.eventSeq))) reasons.push("sequence-gap");
      out.push(project(start, r, reasons)); start = undefined;
    }
    if (start) out.push(project(start, undefined, ["missing-end"]));
  }
  return out;
}
