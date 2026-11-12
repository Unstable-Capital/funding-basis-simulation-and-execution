/** Pure normalized lifecycle commits. Call inside sealed ledger replay; no I/O, ownership or action authority. */
import { boundedCanonicalJson, parseContract } from "./contracts.ts";
import { boundStartupWindow } from "./bound-startup.ts";
import type { LedgerHead, LedgerReplayCursor } from "./ledger-types.ts";
import type { LifecycleEvent, LifecycleState, StateReceipt } from "./lifecycle.ts";
import { canonicalJson, digest, parseUtc } from "./primitives.ts";
import type { RunManifest, WriterState } from "./types.ts";

export const LIFECYCLE_RECORD_MAX_BYTES = 8192;
export type LifecyclePrefixView = ReturnType<LedgerReplayCursor["at"]>;
export interface LifecycleRecordInput { event: LifecycleEvent; control: LifecycleState; ledgerPrefix: LedgerHead }
export interface LifecycleRecord extends LifecycleRecordInput {
  schemaVersion: 1; kind: "soak-lifecycle-record.v1"; projectionVersion: 2; originVersion: 1;
  receipt: StateReceipt; previousStateSha256: string | null; previousCommitSha256: string | null; commitSha256: string;
}
export interface ReconstructedLifecycle { record: LifecycleRecord; state: WriterState }
const CONTROL = ["campaignId", "stageId", "manifestSha256", "phase", "stopReasons", "window", "lastAttemptAt", "lastSuccessfulTickAt", "lastFreshTwoVenueReadAt", "readFailureCount", "writer", "supervisorLease", "updatedAt"] as const;
const EVENT = ["kind", "operation", "campaignId", "stageId", "manifestSha256", "clock", "previousPhase", "phase", "reasons", "evidenceSha256"];
const OPERATIONS = new Set(["initialize", "resume", "lease", "ready", "before-tick", "before-action", "tick-finished", "stop", "cleanup"]);
const ORDINARY = new Set<WriterState["phase"]>(["preflight", "observe"]);
const TERMINAL = new Set<WriterState["phase"]>(["complete", "protected-hold", "blocked"]);
const STARTUP = ["plannedStartAt", "startupStartedAt", "startupDeadlineAt", "startupClockOrigin", "preflightAnchor"] as const;
const READY = ["readyAt", "normalStartAnchor", "normalDeadlineAt", "normalClockOrigin"] as const;
const STOP = ["normalEndAnchor", "cleanupStartedAt", "cleanupDeadlineAt"] as const;
const check = (ok: unknown, code: string): void => { if (!ok) throw new Error(`lifecycle record: ${code}`); };
const copy = <T>(x: T): T => JSON.parse(boundedCanonicalJson(x)) as T;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const keys = (x: object, expected: readonly string[]) => same(Object.keys(x).sort(), [...expected].sort());
const sha = (x: unknown) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const prefixOf = (before: readonly unknown[], after: readonly unknown[]) => before.length <= after.length && before.every((x, i) => same(x, after[i]));
const plus = (at: string, seconds: number) => new Date(parseUtc(at) + seconds * 1000).toISOString();
const controlOf = (state: WriterState): LifecycleState => Object.fromEntries(CONTROL.map(k => [k, state[k]])) as LifecycleState;
function commitDigest(record: LifecycleRecord): string { const { commitSha256: _digest, ...body } = record; return digest(body); }

/** Exact normalized physical line, including newline, bounded independently of the expanded full state. */
export function encodeLifecycleRecord(record: LifecycleRecord): string {
  const line = `${boundedCanonicalJson(record)}\n`;
  check(Buffer.byteLength(line) <= LIFECYCLE_RECORD_MAX_BYTES, "record-size-limit");
  return line;
}

function validateEvent(e: LifecycleEvent, state: WriterState, previous?: WriterState) {
  check(keys(e, EVENT) && e.kind === "soak-lifecycle-control.v1" && OPERATIONS.has(e.operation), "event-shape");
  for (const key of ["campaignId", "stageId", "manifestSha256", "phase"] as const) check(e[key] === state[key], "event-identity-or-phase");
  check(e.previousPhase === (previous?.phase ?? null) && same(e.reasons, state.stopReasons), "event-previous-or-reasons");
  check(e.evidenceSha256 === null || sha(e.evidenceSha256), "event-evidence-hash");
  check(keys(e.clock, ["utc", "monotonicNs", "bootId"]) && e.clock.utc === state.updatedAt && e.clock.utc === state.window.lastObservedUtc &&
    e.clock.monotonicNs === state.window.lastMonotonicNs && e.clock.bootId === state.writer.bootId, "event-clock");
  parseUtc(e.clock.utc);
}

function validateTransition(e: LifecycleEvent, s: WriterState, m: RunManifest, before?: WriterState) {
  const w = s.window;
  if (!before) {
    check(e.operation === "initialize" && (s.phase === "preflight" || s.phase === "stop-normal"), "first-operation");
    check(READY.every(k => w[k] === null) && w.cleanupEndAnchor === null && s.lastAttemptAt === null && s.lastSuccessfulTickAt === null && s.readFailureCount === 0, "initial-control-boundaries");
    return;
  }
  check(e.operation !== "initialize", "duplicate-initialize");
  for (const k of ["campaignId", "stageId", "manifestSha256"] as const) check(s[k] === before[k], "changed-stage-identity");
  check(prefixOf(before.stopReasons, s.stopReasons) && new Set(s.stopReasons).size === s.stopReasons.length, "lost-stop-reason");
  check(prefixOf(before.window.clockDiscontinuities, w.clockDiscontinuities), "lost-clock-evidence");
  if (!same(s.writer, before.writer)) check(e.operation === "resume" && sha(e.evidenceSha256), "writer-without-handoff");
  if (!same(s.supervisorLease, before.supervisorLease)) {
    const next = s.supervisorLease, old = before.supervisorLease;
    check(e.operation === "lease" && next !== null, "lease-outside-observation");
    if (old && next) {
      check(next.generation >= old.generation && next.fenceEventSeq >= old.fenceEventSeq && next.previousLeaseSha256 === digest(old) &&
        parseUtc(next.renewedAt) >= parseUtc(old.renewedAt) && parseUtc(next.expiresAt) >= parseUtc(old.expiresAt), "lease-chain-regression");
      if (next.generation === old.generation) check(next.leaseId === old.leaseId && same(next.supervisor, old.supervisor) && next.issuedAt === old.issuedAt && next.fenceEventSeq === old.fenceEventSeq, "lease-identity-without-fence");
      else check(next.fenceEventSeq > old.fenceEventSeq && sha(e.evidenceSha256), "lease-fence-without-handoff");
    }
  }
  const terminalResume = e.operation === "resume" && (before.phase === "complete" || before.phase === "protected-hold") && s.phase === "fresh-proof";
  const lateProof = e.operation === "cleanup" && (before.phase === "complete" || before.phase === "protected-hold") && s.phase === "blocked";
  if (e.operation === "cleanup") check(!ORDINARY.has(before.phase) && (!TERMINAL.has(before.phase) || lateProof), "cleanup-outside-cleanup-phase");
  if (e.operation === "stop" && ORDINARY.has(before.phase)) check(s.phase === "stop-normal", "stop-without-stop-boundary");
  if (e.operation === "ready" && before.phase === "preflight") check(s.phase === "observe" || s.phase === "stop-normal", "readiness-without-boundary");
  let allowed = s.phase === before.phase;
  if (ORDINARY.has(before.phase)) allowed ||= (e.operation === "ready" && before.phase === "preflight" && s.phase === "observe") || (e.operation !== "cleanup" && s.phase === "stop-normal");
  else if (e.operation === "cleanup" && !TERMINAL.has(before.phase)) {
    const next = { "stop-normal": "settle-keys", "settle-keys": "close-recover", "close-recover": "fresh-proof", "fresh-proof": "complete" } as const;
    allowed ||= s.phase === next[before.phase as keyof typeof next] || s.phase === "blocked" || s.phase === "protected-hold";
  }
  check(allowed || terminalResume || lateProof, "invalid-phase-transition");
  if (terminalResume) check(s.stopReasons.includes("terminal-resume-revalidation-required") && w.cleanupEndAnchor === null, "terminal-resume-boundary");
  if (lateProof) check(["cleanup-evidence-expired-during-persistence", "cleanup-evidence-no-longer-current"].some(reason => s.stopReasons.includes(reason)) && same(w.cleanupEndAnchor, before.window.cleanupEndAnchor), "late-proof-boundary");
  for (const k of STARTUP) check(same(w[k], before.window[k]), "changed-startup-origin");
  if (before.window.readyAt !== null) for (const k of READY) check(same(w[k], before.window[k]), "changed-ready-origin");
  else if (w.readyAt !== null) check(e.operation === "ready" && before.phase === "preflight" && s.phase === "observe" && w.readyAt === e.clock.utc && same(w.normalClockOrigin, e.clock), "unobserved-readiness");
  if (before.window.cleanupStartedAt !== null) for (const k of STOP) check(same(w[k], before.window[k]), "changed-stop-cutoff");
  else if (w.cleanupStartedAt !== null) check(s.phase === "stop-normal" && w.cleanupStartedAt === new Date(Math.max(parseUtc(e.clock.utc), parseUtc(before.window.lastObservedUtc))).toISOString(), "unobserved-stop-cutoff");
  if (before.window.cleanupEndAnchor !== null && !terminalResume) check(same(w.cleanupEndAnchor, before.window.cleanupEndAnchor), "changed-final-anchor");
  else if (before.window.cleanupEndAnchor === null && w.cleanupEndAnchor !== null) check(e.operation === "cleanup" && TERMINAL.has(s.phase), "unobserved-final-anchor");
  if (s.phase !== before.phase && (s.phase === "complete" || s.phase === "protected-hold")) check(sha(e.evidenceSha256), "terminal-without-proof-evidence");
  check(s.readFailureCount >= before.readFailureCount && s.readFailureCount <= before.readFailureCount + 1 && (s.readFailureCount === before.readFailureCount || e.operation === "tick-finished"), "read-failure-counter");
  if (e.operation === "before-tick") check(s.lastAttemptAt === e.clock.utc, "missing-attempt-clock");
  if (e.operation === "tick-finished") check(s.readFailureCount === before.readFailureCount ? s.lastSuccessfulTickAt === e.clock.utc : s.lastSuccessfulTickAt === before.lastSuccessfulTickAt, "tick-outcome-inconsistent");
  for (const [field, operation] of [["lastAttemptAt", "before-tick"], ["lastSuccessfulTickAt", "tick-finished"]] as const)
    if (s[field] !== before[field]) check(e.operation === operation && s[field] === e.clock.utc, "heartbeat-operation");
  if (s.lastFreshTwoVenueReadAt !== before.lastFreshTwoVenueReadAt) check(e.operation === "ready" || e.operation === "tick-finished", "read-clock-operation");
  // Full wire validation handles structural windows; these are the exact manifest-duration bindings.
  check(w.normalDeadlineAt === null || w.normalDeadlineAt === plus(w.readyAt!, m.normalDurationSeconds), "normal-deadline");
}

function ordinaryClock(s: WriterState, m: RunManifest, intentSha256: string, before?: WriterState) {
  if (!ORDINARY.has(s.phase)) return;
  const w = s.window, previous = before?.window ?? { lastMonotonicNs: w.startupClockOrigin.monotonicNs, lastObservedUtc: w.startupClockOrigin.utc };
  check(s.writer.bootId === w.startupClockOrigin.bootId && (!w.normalClockOrigin || w.normalClockOrigin.bootId === s.writer.bootId), "ordinary-boot-changed");
  const mono = BigInt(w.lastMonotonicNs);
  check(mono >= BigInt(previous.lastMonotonicNs), "ordinary-monotonic-regression");
  check(parseUtc(s.updatedAt) >= parseUtc(previous.lastObservedUtc) - m.maxClockRegressionSeconds * 1000 && parseUtc(s.updatedAt) >= parseUtc(w.plannedStartAt), "ordinary-utc-regression");
  let effective = BigInt(parseUtc(s.updatedAt));
  for (const origin of [w.startupClockOrigin, w.normalClockOrigin]) if (origin) {
    check(mono >= BigInt(origin.monotonicNs), "ordinary-origin-clock-regression");
    const projected = BigInt(parseUtc(origin.utc)) + (mono - BigInt(origin.monotonicNs)) / 1000000n;
    if (projected > effective) effective = projected;
  }
  check(effective < BigInt(parseUtc(s.phase === "preflight" ? w.startupDeadlineAt : w.normalDeadlineAt!)), "ordinary-deadline-expired");
  const lease = s.supervisorLease;
  check(lease !== null && parseUtc(lease.issuedAt) <= parseUtc(lease.renewedAt) && BigInt(parseUtc(lease.renewedAt)) <= effective &&
    effective < BigInt(parseUtc(lease.expiresAt)) && lease.manifestIntentSha256 === intentSha256 && lease.supervisor.bootId === s.writer.bootId &&
    parseUtc(lease.expiresAt) - parseUtc(lease.renewedAt) <= m.watchdogPolicy.leaseDurationSeconds * 1000 &&
    lease.renewEverySeconds === m.watchdogPolicy.heartbeatEverySeconds, "ordinary-lease-expired-or-inconsistent");
  if (before?.supervisorLease) check(effective < BigInt(parseUtc(before.supervisorLease.expiresAt)), "ordinary-previous-lease-expired");
  if (s.phase === "observe") {
    // tick-finished cannot erase a stale prior success by assigning a new timestamp in this candidate.
    const heartbeat = before?.phase === "observe" ? before.lastSuccessfulTickAt ?? before.window.readyAt : w.readyAt;
    check(heartbeat !== null && effective >= BigInt(parseUtc(heartbeat)) &&
      effective - BigInt(parseUtc(heartbeat)) <= BigInt(m.maxSuccessfulHeartbeatAgeSeconds) * 1000n, "ordinary-successful-heartbeat-stale");
  }
}

/** Reconstruct from this exact verified prefix. A returned value is data; the replay seal and adapter still govern publication. */
export function createLifecycleRecord(input: LifecycleRecordInput, prefix: LifecyclePrefixView, previous?: ReconstructedLifecycle): ReconstructedLifecycle {
  input = copy(input); prefix = copy(prefix); previous = previous === undefined ? undefined : copy(previous);
  check(keys(input, ["event", "control", "ledgerPrefix"]) && keys(input.control, CONTROL), "input-fields");
  check(same(input.ledgerPrefix, prefix.projectionHead) && input.ledgerPrefix.eventSeq > 0 && sha(input.ledgerPrefix.eventSha256), "ledger-prefix");
  const p = prefix.projection, economic = p.record;
  check(p.projectionVersion === 2 && economic !== undefined, "projection-version-or-record");
  const stage = p.stages.find(x => x.stageId === input.control.stageId);
  check(stage?.origin?.schemaVersion === 1, "stage-origin");
  const origin = stage!.origin, m = parseContract("manifest", origin.manifest);
  boundStartupWindow({ stageId: stage!.stageId, manifest: stage!.manifest, origin }, { ...m, manifestSha256: stage!.manifest.sha256, manifestIntentSha256: origin.manifestIntentSha256 });
  check(input.control.campaignId === economic!.campaignId && input.control.campaignId === m.campaignId && input.control.stageId === m.stageId &&
    input.control.manifestSha256 === stage!.manifest.sha256 && economic!.authorizationId === m.budget.authorizationId && same(economic!.identity, m.identity), "stage-economic-identity");
  check(economic!.snapshot.eventSeq === input.ledgerPrefix.eventSeq && economic!.snapshot.eventChainSha256 === input.ledgerPrefix.eventSha256 && economic!.lastEventSha256 === input.ledgerPrefix.eventSha256, "economic-prefix");
  if (previous) {
    check(previous.record.schemaVersion === 1 && previous.record.kind === "soak-lifecycle-record.v1" && previous.record.projectionVersion === 2 && previous.record.originVersion === 1, "previous-record-version");
    previous.state = parseContract("writer-state", previous.state);
    check(digest(previous.state) === previous.record.receipt.sha256 && previous.state.stateRevision === previous.record.receipt.revision &&
      previous.state.previousStateSha256 === previous.record.previousStateSha256 && same(controlOf(previous.state), previous.record.control) && commitDigest(previous.record) === previous.record.commitSha256, "previous-receipt-or-commit");
    check(input.ledgerPrefix.eventSeq >= previous.record.ledgerPrefix.eventSeq && (input.ledgerPrefix.eventSeq !== previous.record.ledgerPrefix.eventSeq || input.ledgerPrefix.eventSha256 === previous.record.ledgerPrefix.eventSha256), "ledger-prefix-regression");
  }
  const state = parseContract("writer-state", { schemaVersion: 1, kind: "soak-writer-state.v1", ...input.control,
    stateRevision: previous ? previous.state.stateRevision + 1 : 0, previousStateSha256: previous?.record.receipt.sha256 ?? null,
    ledger: economic!.snapshot, groups: economic!.groups, reservations: economic!.reservations, activePermitEventSeqs: p.unresolvedPermitEventSeqs });
  for (const k of STARTUP) check(same(state.window[k], origin.window[k]), "different-first-binding");
  check(state.window.plannedStartAt === m.plannedStartAt && state.window.startupDeadlineAt === plus(m.plannedStartAt, m.startupDeadlineSeconds), "startup-deadline");
  check(state.window.cleanupDeadlineAt === null || state.window.cleanupDeadlineAt === plus(state.window.cleanupStartedAt!, m.cleanupDeadlineSeconds), "cleanup-deadline");
  if (ORDINARY.has(state.phase)) check(!stage!.stopped && !stage!.closed && p.violations.length === 0 && same(state.supervisorLease, stage!.lease), "ordinary-prefix-not-admissible");
  validateEvent(input.event, state, previous?.state);
  validateTransition(input.event, state, m, previous?.state);
  ordinaryClock(state, m, origin.manifestIntentSha256, previous?.state);
  if (!previous) {
    check(!stage!.stopped && !stage!.closed && same(state.window.clockDiscontinuities, origin.window.clockDiscontinuities), "initialize-current-stage-or-clock-evidence");
    check(input.event.evidenceSha256 === origin.eventSha256, "initialize-event-binding");
    if (state.window.cleanupStartedAt !== null) check(state.window.cleanupStartedAt === new Date(Math.max(parseUtc(input.event.clock.utc), parseUtc(origin.window.lastObservedUtc))).toISOString(), "initial-refusal-cutoff");
  }
  const body = { schemaVersion: 1 as const, kind: "soak-lifecycle-record.v1" as const, projectionVersion: 2 as const, originVersion: 1 as const, ...input,
    receipt: { revision: state.stateRevision, sha256: digest(state) }, previousStateSha256: state.previousStateSha256, previousCommitSha256: previous?.record.commitSha256 ?? null };
  const record: LifecycleRecord = { ...body, commitSha256: digest(body) };
  encodeLifecycleRecord(record);
  return copy({ record, state });
}

/** A previously persisted line must reconstruct identically, including its full-state and physical-commit hashes. */
export function verifyLifecycleRecord(raw: unknown, prefix: LifecyclePrefixView, previous?: ReconstructedLifecycle): ReconstructedLifecycle {
  const supplied = copy(raw) as LifecycleRecord;
  encodeLifecycleRecord(supplied);
  const expected = createLifecycleRecord({ event: supplied.event, control: supplied.control, ledgerPrefix: supplied.ledgerPrefix }, prefix, previous);
  check(same(supplied, expected.record), "record-reconstruction-mismatch");
  return expected;
}
