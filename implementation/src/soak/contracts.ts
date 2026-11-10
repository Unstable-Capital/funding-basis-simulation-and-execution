/** Reviewed wire contracts. Parsing is necessary, but never itself authorization to act or advance a stage. */
import { z } from "zod";
import { types as nodeTypes } from "node:util";
import manifest from "./schemas/run-manifest.schema.json" with { type: "json" };
import writerState from "./schemas/writer-state.schema.json" with { type: "json" };
import stageResult from "./schemas/stage-result.schema.json" with { type: "json" };
import budgetLedger from "./schemas/budget-ledger.schema.json" with { type: "json" };
import budgetEvent from "./schemas/budget-ledger-event.schema.json" with { type: "json" };
import { canonicalJson, parseUtc, signedUsd, usd } from "./primitives.ts";
import type { Anchor, BudgetLedgerEvent, BudgetLedgerRecord, Ledger, RunManifest, StageResult, Window, WriterState } from "./types.ts";

export type ContractMap = {
  manifest: RunManifest;
  "writer-state": WriterState;
  "stage-result": StageResult;
  "budget-ledger": BudgetLedgerRecord;
  "budget-event": BudgetLedgerEvent;
};
export type ContractName = keyof ContractMap;
const schemas = { manifest, "writer-state": writerState, "stage-result": stageResult, "budget-ledger": budgetLedger, "budget-event": budgetEvent };
type Schema = { [key: string]: unknown };

/** Fixed codes avoid printing raw artifacts, credentials accidentally supplied in fields, or remote error text. */
export class ContractError extends Error {
  constructor(readonly code: string) { super(`soak contract: ${code}`); }
}
function requireThat(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ContractError(code);
}
const eq = (a: string, b: string) => usd(a) === usd(b);
const max = (a: bigint, b: bigint) => a > b ? a : b;
const unique = (items: readonly string[], code: string) => requireThat(new Set(items).size === items.length, code);

/** Fixed local ingress limits, independent of caller data; bound expanded shared references as well as depth. */
export const CONTRACT_LIMITS = Object.freeze({ bytes: 1_048_576, nodes: 20_000, depth: 48 });
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;
export function boundedCanonicalJson(value: unknown): string {
  let nodes = 0;
  let upperBytes = 0;
  const addBytes = (n: number) => {
    upperBytes += n;
    requireThat(upperBytes <= CONTRACT_LIMITS.bytes, "json-size-limit");
  };
  const stringBytes = (s: string) => {
    requireThat(s.length <= CONTRACT_LIMITS.bytes, "json-string-limit");
    // Six UTF-8 bytes per UTF-16 unit covers escapes, ASCII and multibyte characters.
    addBytes(2 + s.length * 6);
  };
  const walk = (v: unknown, depth: number): void => {
    requireThat(++nodes <= CONTRACT_LIMITS.nodes && depth <= CONTRACT_LIMITS.depth, "json-work-limit");
    if (typeof v === "string") { stringBytes(v); return; }
    if (v === null || typeof v === "number" || typeof v === "boolean") { addBytes(24); return; }
    requireThat(typeof v === "object" && !nodeTypes.isProxy(v), "json-unsafe-object");
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    requireThat(array ? proto === Array.prototype : proto === Object.prototype || proto === null, "json-exotic-object");
    if (array) requireThat(v.length <= CONTRACT_LIMITS.nodes, "json-array-limit");
    const keys = Reflect.ownKeys(v);
    requireThat(keys.length <= CONTRACT_LIMITS.nodes, "json-key-limit");
    addBytes(2 + keys.length * 2);
    for (const key of keys) {
      requireThat(typeof key === "string", "json-symbol-key");
      if (array && key === "length") continue;
      stringBytes(key);
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      requireThat(descriptor?.enumerable && "value" in descriptor, "json-unsafe-property");
      walk(descriptor.value, depth + 1);
    }
  };
  walk(value, 0);
  const encoded = canonicalJson(value);
  requireThat(Buffer.byteLength(encoded, "utf8") <= CONTRACT_LIMITS.bytes, "json-size-limit");
  return encoded;
}

/** File readers must bound their read before allocating it; this also bounds decoding/parsing work. */
export function parseContractBytes<N extends ContractName>(name: N, bytes: string | Uint8Array): ContractMap[N] {
  try {
    requireThat(typeof bytes === "string" || nodeTypes.isUint8Array(bytes), "json-invalid-bytes");
    // Access the typed-array internal slot, never an attacker-defined .byteLength getter.
    const length = typeof bytes === "string" ? Buffer.byteLength(bytes, "utf8") : Reflect.apply(byteLengthOf, bytes, []) as number;
    requireThat(length <= CONTRACT_LIMITS.bytes, "json-size-limit");
    const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return parseContract(name, JSON.parse(text) as unknown);
  } catch (err) {
    if (err instanceof ContractError) throw err;
    throw new ContractError(`${name}-invalid-json-bytes`);
  }
}

/**
 * Zod's pinned JSON-schema importer supports all used structural keywords except if/then. Only the reviewed
 * stage-result root conditional is removed here; its complete restriction is enforced in checkStageResult below.
 * Unknown conditionals anywhere else fail conversion. No generic unsupported-keyword stripping is permitted.
 */
const validators = Object.fromEntries(Object.entries(schemas).map(([name, original]) => {
  const schema = structuredClone(original) as Schema;
  if (name === "stage-result") {
    requireThat(Array.isArray(schema.allOf) && schema.allOf.length === 1, "unexpected-result-conditional");
    delete schema.allOf;
  }
  return [name, z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0])];
})) as Record<ContractName, z.ZodType>;

/** Enforce full pattern consumption (JS '$' also matches before a final newline) and exact UTC calendars. */
function checkDates(schema: Schema, value: unknown, defs: Record<string, Schema>): void {
  if (typeof schema.$ref === "string") return checkDates(defs[schema.$ref.slice("#/$defs/".length)]!, value, defs);
  if (typeof schema.pattern === "string" && typeof value === "string") {
    requireThat(new RegExp(schema.pattern).exec(value)?.[0] === value, "pattern-not-fully-matched");
  }
  if (schema.format === "date-time" && typeof value === "string") parseUtc(value);
  for (const branch of (schema.anyOf ?? schema.oneOf ?? []) as Schema[]) checkDates(branch, value, defs);
  if (schema.type === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(schema.properties as Record<string, Schema>)) {
      checkDates(child, (value as Record<string, unknown>)[key], defs);
    }
  }
  if (schema.type === "array" && Array.isArray(value)) for (const item of value) checkDates(schema.items as Schema, item, defs);
}

export function parseContract<N extends ContractName>(name: N, value: unknown): ContractMap[N] {
  let parsed: unknown;
  try {
    // Reject unsafe objects/getters/proxies before validation; operate on a JSON-only detached copy.
    const input = JSON.parse(boundedCanonicalJson(value)) as unknown;
    const result = validators[name].safeParse(input);
    requireThat(result.success, `${name}-schema-invalid`);
    parsed = result.data;
    const schema = schemas[name] as Schema;
    checkDates(schema, parsed, schema.$defs as Record<string, Schema>);
  } catch (err) {
    if (err instanceof ContractError) throw err;
    throw new ContractError(`${name}-unsafe-json-or-time`);
  }
  switch (name) {
    case "manifest": checkManifest(parsed as RunManifest); break;
    case "writer-state": checkWriterState(parsed as WriterState); break;
    case "stage-result": checkStageResult(parsed as StageResult); break;
    case "budget-ledger": {
      const x = parsed as BudgetLedgerRecord;
      checkLedger(x.snapshot);
      requireThat(eq(x.historicalFloorUsd, x.snapshot.importedPriorUsd) || usd(x.snapshot.importedPriorUsd) > usd(x.historicalFloorUsd), "import-floor-reduced");
      requireThat(x.lastEventSha256 === x.snapshot.eventChainSha256, "ledger-head-mismatch");
      unique(x.importedRuns.map(r => r.sourceRunId), "duplicate-import");
      requireThat(usd(x.snapshot.importedPriorUsd) >= x.importedRuns.reduce((n, r) => n + usd(r.spentUsd), 0n), "import-sum-undercharged");
      break;
    }
    // Event hash, transition, authority and identity conservation are the durable ledger's responsibility.
    case "budget-event": break;
  }
  return parsed as ContractMap[N];
}

function checkManifest(m: RunManifest): void {
  const durations = [600, 1800, 3600, 86400];
  requireThat(m.stageOrdinal < durations.length && durations[m.stageOrdinal] === m.normalDurationSeconds, "stage-duration-mismatch");
  requireThat((m.parentStageId === null) === (m.previousStageResult === null), "parent-result-mismatch");
  requireThat(m.stageOrdinal === 0 || m.previousStageResult !== null, "missing-predecessor");
  requireThat(m.parentStageId !== m.stageId, "self-parent-stage");
  requireThat(parseUtc(m.plannedStartAt) >= parseUtc(m.createdAt), "planned-start-before-creation");
  requireThat(m.requiredReviews.every(r => r.verdict === "approved"), "review-not-approved");
  unique(m.requiredReviews.map(r => r.reviewerId), "duplicate-reviewer");
  requireThat(m.requiredBehaviors.some(r => r.required), "no-required-behavior");
  requireThat(m.numericalBounds.some(r => r.required), "no-required-bound");
  unique(m.requiredBehaviors.map(r => r.behaviorId), "duplicate-behavior");
  unique(m.numericalBounds.map(r => r.boundId), "duplicate-bound");
  unique(m.parentRunIds, "duplicate-parent-run");
  unique(m.budget.importedRuns.map(r => r.sourceRunId), "duplicate-import");
  requireThat(usd(m.budget.totalCapUsd) > 0n && usd(m.budget.campaignCapUsd) > 0n, "nonpositive-budget");
  requireThat(usd(m.budget.campaignCapUsd) <= usd(m.budget.totalCapUsd), "campaign-exceeds-authorization");
  requireThat(usd(m.budget.minimumExitReserveUsd) < usd(m.budget.campaignCapUsd), "reserve-consumes-campaign");
  requireThat(m.watchdogPolicy.leaseDurationSeconds <= m.watchdogPolicy.silenceAlarmSeconds, "lease-outlives-silence-bound");
  requireThat(m.watchdogPolicy.heartbeatEverySeconds < m.watchdogPolicy.silenceAlarmSeconds, "heartbeat-interval-invalid");
  requireThat((m.setupManifest === null) === (m.setupEndAnchor === null), "setup-boundary-missing");
  requireThat(m.triggerSource !== "acceptance-image" || m.setupManifest !== null, "image-setup-missing");
}

export function checkLedger(l: Ledger): void {
  const H = usd(l.newSpendHighWaterUsd);
  const R = usd(l.outstandingReservationUsd);
  requireThat(H >= usd(l.recognizedActionCostUsd), "realized-charge-below-known-cost");
  requireThat(usd(l.finalizedActionCostUsd) <= usd(l.recognizedActionCostUsd), "finalized-exceeds-recognized");
  if (l.lossCrossCheckStatus === "valid") {
    requireThat(l.lossCrossCheckUsd !== null, "valid-loss-missing");
    requireThat(H >= max(0n, signedUsd(l.lossCrossCheckUsd)), "loss-highwater-undercharged");
  }
  requireThat(usd(l.campaignCommittedUsd) === H + R, "campaign-commitment-mismatch");
  requireThat(usd(l.totalCommittedUsd) === usd(l.importedPriorUsd) + H + R, "total-commitment-mismatch");
  requireThat(usd(l.commitmentPeakUsd) >= H + R, "audit-peak-below-current");
  requireThat(usd(l.allocatedExitReservationUsd) <= usd(l.requiredExitReserveUsd), "exit-overallocated");
  requireThat(usd(l.dynamicExitReserveUsd) === usd(l.requiredExitReserveUsd) - usd(l.allocatedExitReservationUsd), "exit-reserve-double-count");
  unique(l.unpricedReservationIds, "duplicate-unpriced-reservation");
  unique(l.unboundedReservationIds, "duplicate-unbounded-reservation");
  if (l.unboundedReservationIds.length > 0) requireThat(l.accountingStatus === "incomplete" || l.accountingStatus === "stale", "unbounded-accounting-claimed-complete");
}

const atOrAfterAnchor = (at: Anchor, floor: Anchor) => at.seq > floor.seq || (at.seq === floor.seq && at.prefixSha256 === floor.prefixSha256);
const lateStartup = (w: Window) => parseUtc(w.startupStartedAt) >= parseUtc(w.startupDeadlineAt);

export function checkWindow(w: Window): void {
  requireThat(parseUtc(w.startupStartedAt) >= parseUtc(w.plannedStartAt), "startup-before-plan");
  requireThat(parseUtc(w.startupDeadlineAt) >= parseUtc(w.plannedStartAt), "startup-deadline-before-plan");
  const normal = [w.readyAt, w.normalStartAnchor, w.normalDeadlineAt, w.normalClockOrigin];
  requireThat(normal.every(x => x === null) || normal.every(x => x !== null), "partial-ready-window");
  // A late process may durably record refusal. It must never fabricate readiness or extend the deadline.
  requireThat(!lateStartup(w) || (w.readyAt === null && w.normalEndAnchor !== null && w.cleanupStartedAt !== null && w.cleanupDeadlineAt !== null), "startup-deadline-before-start");
  if (w.readyAt !== null && w.normalDeadlineAt !== null) {
    requireThat(parseUtc(w.readyAt) >= parseUtc(w.startupStartedAt), "ready-before-startup");
    requireThat(parseUtc(w.readyAt) < parseUtc(w.startupDeadlineAt), "ready-after-startup-expiry");
    requireThat(parseUtc(w.normalDeadlineAt) > parseUtc(w.readyAt), "normal-deadline-invalid");
    requireThat(atOrAfterAnchor(w.normalStartAnchor!, w.preflightAnchor), "normal-anchor-before-preflight");
  }
  requireThat((w.cleanupStartedAt === null) === (w.cleanupDeadlineAt === null), "partial-cleanup-window");
  if (w.cleanupStartedAt !== null) requireThat(parseUtc(w.cleanupDeadlineAt!) > parseUtc(w.cleanupStartedAt), "cleanup-deadline-invalid");
  if (w.normalEndAnchor) {
    // Despite its historical name, this is the admission cutoff, including a never-ready preflight stop.
    requireThat(w.cleanupStartedAt !== null && atOrAfterAnchor(w.normalEndAnchor, w.normalStartAnchor ?? w.preflightAnchor), "normal-end-before-start");
  }
  if (w.cleanupEndAnchor) requireThat(w.normalEndAnchor !== null && atOrAfterAnchor(w.cleanupEndAnchor, w.normalEndAnchor), "cleanup-end-before-normal");
}

function checkStopBoundary(w: Window, phase: WriterState["phase"], reasons: string[]): void {
  const ordinary = phase === "preflight" || phase === "observe";
  const boundaries = [w.normalEndAnchor, w.cleanupStartedAt, w.cleanupDeadlineAt, w.cleanupEndAnchor];
  if (ordinary) requireThat(reasons.length === 0 && boundaries.every(x => x === null), "ordinary-with-stop-boundary");
  else requireThat(reasons.length > 0 && w.normalEndAnchor !== null && w.cleanupStartedAt !== null && w.cleanupDeadlineAt !== null, "incomplete-stop-boundary");
  if (lateStartup(w)) requireThat(!ordinary && w.readyAt === null && reasons.includes("startup-deadline"), "late-start-without-deadline-stop");
  if (phase === "complete") requireThat(w.cleanupEndAnchor !== null, "complete-without-cleanup-boundary");
}

function checkWriterState(s: WriterState): void {
  checkWindow(s.window);
  checkLedger(s.ledger);
  checkStopBoundary(s.window, s.phase, s.stopReasons);
  if (s.phase === "preflight") requireThat(s.window.readyAt === null, "preflight-after-ready");
  if (s.phase === "observe") requireThat(s.window.readyAt !== null && s.supervisorLease !== null && s.stopReasons.length === 0, "observing-without-ready-lease");
  unique(s.groups.map(x => x.groupId), "duplicate-group");
  unique(s.reservations.map(x => x.reservationId), "duplicate-reservation");
  unique(s.activePermitEventSeqs.map(String), "duplicate-permit");
}

function checkStageResult(r: StageResult): void {
  checkWindow(r.window);
  checkLedger(r.ledger);
  checkStopBoundary(r.window, r.terminalPhase, r.stopReasons);
  if (r.window.readyAt === null) requireThat(/^0(?:\.0+)?$/.test(r.normalElapsedSeconds), "unready-with-normal-duration");
  requireThat(r.ledgerBoundary.eventSeq === r.ledger.eventSeq && r.ledgerBoundary.eventSha256 === r.ledger.eventChainSha256, "result-preclosure-boundary-mismatch");
  unique(r.behaviorResults.map(b => b.requirement.behaviorId), "duplicate-behavior-result");
  unique(r.numericalBoundResults.map(b => b.bound.boundId), "duplicate-bound-result");
  unique(r.reviewReceipts.map(x => x.reviewerId), "duplicate-reviewer");
  for (const b of r.behaviorResults) {
    requireThat(b.counts.exercised === b.counts.passed + b.counts.failed + b.counts.unknown, "behavior-count-mismatch");
    requireThat(b.exercised === (b.counts.exercised > 0), "behavior-exercised-mismatch");
    requireThat(b.status !== "PASS" || (b.counts.failed === 0 && b.counts.unknown === 0 && b.counts.passed >= b.requirement.minimumOccurrences), "behavior-false-pass");
    requireThat(b.status !== "NOT_EXERCISED" || b.counts.exercised === 0, "behavior-false-absence");
  }
  if (r.advancementEligible || r.status === "PASS") {
    requireThat(r.status === "PASS" && r.terminalPhase === "complete" && r.blockers.length === 0, "pass-with-blockers");
    requireThat(r.finalProof.status === "flat" && r.finalProof.base.status === "known" && r.finalProof.base.state !== null && r.finalProof.hl.status === "known" && r.finalProof.hl.state !== null, "pass-without-known-flat-proof");
    for (const keys of [r.finalProof.unsettledActionKeys, r.finalProof.unknownActionKeys, r.finalProof.openBridgeIds, r.finalProof.pendingArrivalIds]) requireThat(keys !== null && keys.length === 0, "pass-with-unsettled-identities");
    // Coins are not dollars: no rounding may turn a tiny negative position into apparent flatness.
    requireThat(r.finalProof.hl.state.openOrderIds.length === 0 && /^-?0(?:\.0+)?$/.test(r.finalProof.hl.state.signedPositionCoins), "pass-with-open-perp-or-orders");
    // v1 has no quantity-specific approved dust allowance in Proof: do not infer one from a 'flat' label.
    const base = r.finalProof.base.state;
    requireThat(base.suppliedCollateralUnits === "0" && base.walletCollateralUnits === "0" && base.debtUnits === "0", "pass-with-open-base-position");
    requireThat(r.unresolvedReservations.every(x => (x.actionOutcome === "applied" || x.actionOutcome === "not-applied") && x.ceilingUsd !== null && x.outstandingUsd !== null), "pass-with-unbounded-or-pending-liability");
    requireThat(r.behaviorResults.some(x => x.requirement.required) && r.behaviorResults.every(x => !x.requirement.required || x.status === "PASS"), "pass-with-missing-behavior");
    requireThat(r.numericalBoundResults.some(x => x.bound.required) && r.numericalBoundResults.every(x => !x.bound.required || x.status === "PASS"), "pass-with-missing-bound");
    requireThat(r.reviewReceipts.every(x => x.verdict === "approved"), "pass-without-review");
    requireThat(r.window.cleanupEndAnchor !== null && r.window.readyAt !== null && r.window.normalEndAnchor !== null, "pass-with-incomplete-window");
    requireThat(r.finalProof.base.source !== null && r.finalProof.base.observedAt !== null && r.finalProof.hl.source !== null && r.finalProof.hl.observedAt !== null, "pass-without-proof-sources");
    requireThat(r.ledger.unboundedReservationIds.length === 0, "pass-with-unbounded-accounting");
  }
}
