/**
 * Finite-stage control only. This module never sends an economic action or validates a budget/result.
 * The adapter holds the existing exclusive journal/authorization locks, validates wire artifacts, and commits
 * these control events plus the lifecycle slice into its full fsynced writer-state projection atomically.
 * A positive decision is an additional lifecycle gate, NOT an engine submission/budget permit.
 */
import { canonicalJson, digest, parseUtc } from "./primitives.ts";
import { boundedCanonicalJson } from "./contracts.ts";
import { boundStartupWindow, type BoundStartup } from "./bound-startup.ts";
import type { Anchor, ClockOrigin, GroupReservation, Lease, ProcessIdentity, Proof, RunManifest, WriterState } from "./types.ts";

export type LifecyclePhase = WriterState["phase"];
export type LifecycleState = Pick<WriterState, "campaignId" | "stageId" | "manifestSha256" | "phase" | "stopReasons" | "window" | "lastAttemptAt" | "lastSuccessfulTickAt" | "lastFreshTwoVenueReadAt" | "readFailureCount" | "writer" | "supervisorLease" | "updatedAt">;
export interface StateReceipt { revision: number; sha256: string }
export interface LifecycleSnapshot { receipt: StateReceipt; state: LifecycleState }
export interface LifecycleEvent {
  kind: "soak-lifecycle-control.v1";
  operation: "initialize" | "resume" | "lease" | "ready" | "before-tick" | "before-action" | "tick-finished" | "stop" | "cleanup";
  campaignId: string;
  stageId: string;
  manifestSha256: string;
  clock: ClockOrigin;
  previousPhase: LifecyclePhase | null;
  phase: LifecyclePhase;
  reasons: string[];
  evidenceSha256: string | null;
}

export interface LifecycleStore {
  /** Validate full wire state/hash/event history before returning a lifecycle view. Missing/truncated state is fatal. */
  load(): Promise<LifecycleSnapshot | null>;
  /**
   * CAS against the FULL writer-state receipt, under the exclusive writer lock. Resolve only after the control
   * event and resulting projection are durable, including directory fsync where needed. Never hash this slice as
   * though it were the full wire writer-state. A failed/uncertain commit must reject; the controller becomes poisoned.
   */
  append(expected: StateReceipt | null, event: LifecycleEvent, next: LifecycleState): Promise<StateReceipt>;
}

export type LifecyclePolicy = Pick<RunManifest, "campaignId" | "stageId" | "plannedStartAt" | "normalDurationSeconds" | "startupDeadlineSeconds" | "cleanupDeadlineSeconds" | "maxSuccessfulHeartbeatAgeSeconds" | "maxAccountingAgeSeconds" | "maxClockRegressionSeconds" | "preflightAnchor" | "watchdogPolicy"> & {
  manifestSha256: string;
  manifestIntentSha256: string;
  proofMaxAgeSeconds: number;
};
export interface SafetySample {
  anchor: Anchor;
  accountingObservedAt: string | null;
  /** Independently observed full process identity, never a PID-only liveness check. */
  supervisor: ProcessIdentity | null;
  supervisorHeartbeatAt: string | null;
  freshTwoVenueReadAt: string | null;
  /** Budget, binding, price/native reserve and other independently checked admission failures. */
  blockingReasons: string[];
}
export interface HandoffEvidence { sha256: string; previousWriter: ProcessIdentity; nextWriter: ProcessIdentity; fenceEventSeq: number }
export interface CleanupFacts {
  anchor: Anchor;
  unsettledActionKeys: string[] | null;
  unknownActionKeys: string[] | null;
  openOrderIds: string[] | null;
  openBridgeIds: string[] | null;
  pendingArrivalIds: string[] | null;
  close: "not-started" | "running" | "finished" | "failed";
  proof: Proof | null;
}
export interface ProofReceipt {
  proofSha256: string;
  accountingReconciled: boolean;
  /** Earliest expiry of ALL evidence checked by the adapter, including accounting, price/native and protection. */
  validUntil: string;
}
export interface LifecycleDeps {
  policy: LifecyclePolicy;
  writer: ProcessIdentity;
  store: LifecycleStore;
  /** Boot-wide monotonic counter, comparable across writer processes on the same boot. */
  clock(): ClockOrigin;
  /** Must verify actual exclusive journal/authorization lock ownership and full process identity on every call. */
  assertOwnership(writer: ProcessIdentity): Promise<void>;
  /** Must prove the old writer stopped or was fenced and the new writer owns the exclusive locks. */
  verifyHandoff?(evidence: HandoffEvidence): Promise<void>;
  /** Full flat/protection, identity, inclusion-floor and accounting gate belongs to the root adapter. */
  verifyProof(proof: Proof, context: { purpose: "flat" | "protected-hold"; manifestSha256: string; now: string; minimumAnchor: Anchor }): Promise<ProofReceipt>;
  /** Mandatory synchronous owned seal: exact captured journal/ledger heads, immutable receipt, source and
   * boot/monotonic validity including original flat-cleanup cutoff or protected-hold lease, and receipt expiry. No reads from a venue, writes or awaits.
   * Called after verification/ownership await and after expected lifecycle persistence. A proof digest must
   * never be rebound to a different head; a changed head needs new source evidence and a new proof.
   */
  assertProofCurrent(proof: Proof, receipt: ProofReceipt): void;
}
export interface LifecycleDecision {
  allowed: boolean;
  phase: LifecyclePhase;
  reasons: string[];
  /** Lifecycle completion alone does not satisfy experiment predicates or authorize another stage. */
  advancementEligible: false;
}

const TERMINAL = new Set<LifecyclePhase>(["complete", "blocked", "protected-hold"]);
const ORDINARY = new Set<LifecyclePhase>(["preflight", "observe"]);
const SHA = /^[0-9a-f]{64}$/;
const NS_PER_MS = 1_000_000n;
const copy = <T>(x: T): T => JSON.parse(canonicalJson(x)) as T;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const unique = (xs: string[]) => [...new Set(xs)];
const integer = (x: number, name: string, min = 0) => { if (!Number.isSafeInteger(x) || x < min) throw new Error(`invalid ${name}`); };
const hash = (x: string) => { if (!SHA.test(x)) throw new Error("invalid digest"); };
function identity(p: ProcessIdentity) {
  integer(p.pid, "pid", 1);
  for (const x of [p.startIdentity, p.bootId, p.processRunId]) if (typeof x !== "string" || !x.length) throw new Error("incomplete process identity");
}
function clock(c: ClockOrigin): ClockOrigin {
  parseUtc(c.utc);
  if (!c.bootId || !/^(0|[1-9][0-9]*)$/.test(c.monotonicNs)) throw new Error("invalid clock identity/monotonic counter");
  return copy(c);
}
function anchor(a: Anchor) { integer(a.seq, "journal sequence"); hash(a.prefixSha256); parseUtc(a.observedAt); }
function after(a: Anchor, floor: Anchor) {
  anchor(a); anchor(floor);
  return a.seq >= floor.seq && (a.seq !== floor.seq || a.prefixSha256 === floor.prefixSha256);
}
function plus(at: string, seconds: number) {
  const ms = parseUtc(at) + seconds * 1000;
  integer(ms, "deadline");
  const result = new Date(ms).toISOString();
  parseUtc(result);
  return result;
}
function fresh(at: string | null, now: string, seconds: number): boolean {
  if (at === null) return false;
  const age = parseUtc(now) - parseUtc(at);
  return age >= 0 && age <= seconds * 1000;
}
const empty = (xs: string[] | null) => xs !== null && xs.length === 0;

export class LifecycleController {
  private current?: LifecycleSnapshot;
  private poisoned = false;
  private active = false;
  private invalidClock = false;
  private readonly d: LifecycleDeps;

  constructor(deps: LifecycleDeps) {
    if (typeof deps.assertProofCurrent !== "function") throw new Error("owned current proof seal required");
    this.d = { ...deps, assertProofCurrent: deps.assertProofCurrent.bind(deps), policy: copy(deps.policy), writer: copy(deps.writer) };
    const p = this.d.policy;
    identity(this.d.writer); hash(p.manifestSha256); hash(p.manifestIntentSha256); anchor(p.preflightAnchor);
    parseUtc(p.plannedStartAt);
    if (![600, 1800, 3600, 86400].includes(p.normalDurationSeconds)) throw new Error("unsupported normal duration");
    for (const [k, n] of Object.entries({ startup: p.startupDeadlineSeconds, cleanup: p.cleanupDeadlineSeconds, heartbeat: p.maxSuccessfulHeartbeatAgeSeconds, accounting: p.maxAccountingAgeSeconds, proof: p.proofMaxAgeSeconds, lease: p.watchdogPolicy.leaseDurationSeconds, silence: p.watchdogPolicy.silenceAlarmSeconds, renew: p.watchdogPolicy.heartbeatEverySeconds })) integer(n, k, 1);
    integer(p.maxClockRegressionSeconds, "clock regression allowance");
    if (p.watchdogPolicy.leaseDurationSeconds > p.watchdogPolicy.silenceAlarmSeconds || p.watchdogPolicy.heartbeatEverySeconds > p.watchdogPolicy.leaseDurationSeconds) throw new Error("invalid lease/heartbeat bounds");
    plus(p.plannedStartAt, p.startupDeadlineSeconds);
  }

  /** A copy: callers cannot mutate an admitted deadline/lease/state behind the store's back. */
  snapshot(): LifecycleSnapshot { if (!this.current) throw new Error("lifecycle not initialized"); return copy(this.current); }

  /** Bind dispatch checks to the actual store/writer and the ledger's authenticated original manifest policy. */
  assertDispatchBinding(store: LifecycleStore, writer: ProcessIdentity, manifest: RunManifest, manifestSha256: string, manifestIntentSha256: string): void {
    const fields = ["campaignId", "stageId", "plannedStartAt", "normalDurationSeconds", "startupDeadlineSeconds", "cleanupDeadlineSeconds",
      "maxSuccessfulHeartbeatAgeSeconds", "maxAccountingAgeSeconds", "maxClockRegressionSeconds", "preflightAnchor", "watchdogPolicy"] as const;
    if (this.d.store !== store || !same(this.d.writer, writer) || this.d.policy.manifestSha256 !== manifestSha256 ||
        this.d.policy.manifestIntentSha256 !== manifestIntentSha256 || fields.some(k => !same(this.d.policy[k], manifest[k])) ||
        this.d.policy.proofMaxAgeSeconds > manifest.maxAccountingAgeSeconds) throw new Error("dispatch controller binding mismatch");
  }

  /** Fresh clock sample for owned evidence seals, including during lifecycle proof verification/persistence.
   * This returns time only: no dispatch permission, deadline refresh or completion assertion. */
  evidenceClock(): ClockOrigin { return this.#checkedEvidenceClock(); }

  /** Shared boot-wide clock for the finite transport adapter; active operations still refuse dispatch. */
  dispatchClock(): ClockOrigin {
    if (this.active) throw new Error("lifecycle dispatch unavailable");
    return this.#checkedEvidenceClock();
  }
  #checkedEvidenceClock(): ClockOrigin {
    if (this.poisoned) throw new Error("lifecycle dispatch unavailable");
    const state = this.state(), c = this.now();
    if (this.clockReasons(state, c).length) throw new Error("lifecycle dispatch clock invalid");
    return copy(c);
  }

  /**
   * Read-only final gate. Purpose MUST come from a matched durable ledger permit. This grants neither ownership
   * nor budget authority and performs no commit/await. Expiry requires the runner to persist a stop before cleanup;
   * the transport cannot invent a new cleanup window. All returned monotonic values use the boot-wide clock.
   */
  assertDispatch(purpose: GroupReservation["purpose"], sample: SafetySample, notAfter: string): { effectiveAt: string; notAfterUtcMs: number; notAfterMonotonicMs: number } {
    if (this.poisoned || this.active) throw new Error("lifecycle dispatch unavailable");
    if (!["ordinary", "hedge-completion", "emergency", "cleanup"].includes(purpose)) throw new Error("invalid dispatch purpose");
    const state = this.state(), c = this.dispatchClock(), input = copy(sample);
    let deadline: string | null;
    if (ORDINARY.has(state.phase)) {
      if (purpose === "cleanup" || this.ordinaryReasons(state, c, input).length) throw new Error("ordinary lifecycle dispatch denied");
      deadline = state.phase === "preflight" ? state.window.startupDeadlineAt : state.window.normalDeadlineAt;
    } else {
      if (purpose === "ordinary" || TERMINAL.has(state.phase)) throw new Error("terminal or stopped lifecycle dispatch denied");
      deadline = state.window.cleanupDeadlineAt;
      const now = this.effectiveUtc(c, state);
      if (!state.window.normalEndAnchor || !state.window.cleanupStartedAt || !after(input.anchor, state.window.normalEndAnchor) ||
          !fresh(input.accountingObservedAt, now, this.d.policy.maxAccountingAgeSeconds) ||
          !fresh(input.freshTwoVenueReadAt, now, this.d.policy.proofMaxAgeSeconds) || input.blockingReasons.length) throw new Error("cleanup dispatch evidence unavailable");
    }
    if (!deadline) throw new Error("dispatch window missing");
    const expires = (at: string | null, seconds: number) => at === null ? 0 : parseUtc(at) + seconds * 1000;
    const bounds = [parseUtc(deadline), parseUtc(notAfter), expires(input.accountingObservedAt, this.d.policy.maxAccountingAgeSeconds),
      expires(input.freshTwoVenueReadAt ?? (ORDINARY.has(state.phase) ? state.lastFreshTwoVenueReadAt : null), this.d.policy.proofMaxAgeSeconds)];
    if (ORDINARY.has(state.phase)) {
      bounds.push(expires(input.supervisorHeartbeatAt, this.d.policy.watchdogPolicy.silenceAlarmSeconds), parseUtc(state.supervisorLease!.expiresAt));
      if (state.phase === "observe") bounds.push(expires(state.lastSuccessfulTickAt ?? state.window.readyAt, this.d.policy.maxSuccessfulHeartbeatAgeSeconds));
    }
    const end = Math.min(...bounds);
    const effectiveAt = this.effectiveUtc(c, state);
    if (parseUtc(effectiveAt) >= end) throw new Error("dispatch window expired");
    const origins = [state.window.startupClockOrigin, state.window.normalClockOrigin].filter((o): o is ClockOrigin => o !== null && o.bootId === c.bootId);
    if (!origins.length) throw new Error("dispatch clock origin missing");
    // Round toward an earlier millisecond. A reboot or a regression never rebases the original window.
    const mono = origins.map(o => BigInt(o.monotonicNs) / NS_PER_MS + BigInt(end - parseUtc(o.utc))).reduce((a, b) => a < b ? a : b);
    const notAfterMonotonicMs = Number(mono);
    if (!Number.isSafeInteger(notAfterMonotonicMs) || notAfterMonotonicMs <= 0) throw new Error("dispatch monotonic deadline invalid");
    return { effectiveAt, notAfterUtcMs: end, notAfterMonotonicMs };
  }

  /** Persist the fixed startup window before Daemon.onStart or any startup economic action. */
  initialize(lease: Lease, sample: SafetySample): Promise<LifecycleDecision> {
    return this.run(async () => {
      if (this.current || await this.d.store.load()) throw new Error("stage already initialized; resume its durable state");
      const c = this.now();
      if (c.bootId !== this.d.writer.bootId) throw new Error("writer boot mismatch");
      const p = this.d.policy;
      if (parseUtc(c.utc) < parseUtc(p.plannedStartAt)) throw new Error("initialization before planned start refused");
      const state: LifecycleState = {
        campaignId: p.campaignId, stageId: p.stageId, manifestSha256: p.manifestSha256, phase: "preflight", stopReasons: [],
        window: { plannedStartAt: p.plannedStartAt, startupStartedAt: c.utc, startupDeadlineAt: plus(p.plannedStartAt, p.startupDeadlineSeconds), startupClockOrigin: c, preflightAnchor: copy(p.preflightAnchor), readyAt: null, normalStartAnchor: null, normalDeadlineAt: null, normalClockOrigin: null, normalEndAnchor: null, cleanupStartedAt: null, cleanupDeadlineAt: null, cleanupEndAnchor: null, lastObservedUtc: c.utc, lastMonotonicNs: c.monotonicNs, clockDiscontinuities: [] },
        lastAttemptAt: null, lastSuccessfulTickAt: null, lastFreshTwoVenueReadAt: sample.freshTwoVenueReadAt, readFailureCount: 0,
        writer: copy(this.d.writer), supervisorLease: copy(lease), updatedAt: c.utc,
      };
      const reasons = this.leaseReasons(lease, sample.supervisor, c, null);
      reasons.push(...this.ordinaryReasons(state, c, sample));
      this.latch(state, reasons, c, sample.anchor);
      await this.persist("initialize", state, c);
      return this.admitted(state.phase === "preflight", sample);
    });
  }

  /** Adopt the original ledger binding; the store must recheck its CURRENT sealed stage is neither stopped nor closed. */
  async initializeBound(lease: Lease, sample: SafetySample, binding: BoundStartup): Promise<LifecycleDecision> {
    // Detach every caller-owned input before run() reaches its first ownership await.
    const input = JSON.parse(boundedCanonicalJson({ lease, sample, binding })) as { lease: Lease; sample: SafetySample; binding: BoundStartup };
    const window = boundStartupWindow(input.binding, this.d.policy);
    return this.run(async () => {
      if (this.current || await this.d.store.load()) throw new Error("stage already initialized; resume its durable state");
      const c = this.now(), p = this.d.policy;
      if (c.bootId !== this.d.writer.bootId) throw new Error("writer boot mismatch");
      const state: LifecycleState = {
        campaignId: p.campaignId, stageId: p.stageId, manifestSha256: p.manifestSha256, phase: "preflight", stopReasons: [], window,
        lastAttemptAt: null, lastSuccessfulTickAt: null, lastFreshTwoVenueReadAt: input.sample.freshTwoVenueReadAt, readFailureCount: 0,
        writer: copy(this.d.writer), supervisorLease: input.lease, updatedAt: c.utc,
      };
      const reasons = this.leaseReasons(input.lease, input.sample.supervisor, c, null);
      reasons.push(...this.ordinaryReasons(state, c, input.sample, window.startupClockOrigin.bootId));
      this.latch(state, reasons, c, input.sample.anchor);
      await this.persist("initialize", state, c, input.binding.origin.eventSha256);
      return this.admitted(state.phase === "preflight", input.sample);
    });
  }

  /** Reboots never resume observation. New process identities require a verified single-writer handoff. */
  resume(sample: SafetySample, handoff?: HandoffEvidence): Promise<LifecycleDecision> {
    return this.run(async () => {
      if (this.current) throw new Error("controller already loaded");
      const loaded = await this.d.store.load();
      if (!loaded) throw new Error("missing durable startup state");
      this.validateLoaded(loaded);
      this.current = copy(loaded);
      const c = this.now();
      if (c.bootId !== this.d.writer.bootId) throw new Error("writer boot mismatch");
      const state = copy(loaded.state);
      if (!same(state.writer, this.d.writer)) await this.handoff(handoff, state.writer, this.d.writer);
      // A terminal projection may have fsynced just before a crash, before the prior caller's post-write checks.
      // Resume is an active writer operation, not a reader of an immutable historical stage-result artifact.
      // Never republish that old completion/protection as current proof; require a new gate call and original cutoff.
      if (state.phase === "complete" || state.phase === "protected-hold") {
        state.phase = "fresh-proof";
        state.stopReasons = unique([...state.stopReasons, "terminal-resume-revalidation-required"]);
        state.window.cleanupEndAnchor = null;
      }
      const reasons = this.ordinaryReasons(state, c, sample);
      if (state.writer.bootId !== c.bootId) reasons.push("boot-changed");
      this.latch(state, reasons, c, sample.anchor);
      state.writer = copy(this.d.writer);
      await this.persist("resume", state, c, handoff?.sha256);
      return this.admitted(state.phase === "observe", sample);
    });
  }

  /** Call only at the validated Daemon.onStart boundary, after startup completion and executor/build/clock checks. */
  ready(source: "daemon-onStart", sample: SafetySample): Promise<LifecycleDecision> {
    return this.run(async () => {
      if (source !== "daemon-onStart") throw new Error("readiness requires Daemon.onStart");
      const state = this.state(); const c = this.now();
      this.latch(state, this.ordinaryReasons(state, c, sample), c, sample.anchor);
      if (state.phase === "preflight") {
        if (!after(sample.anchor, state.window.preflightAnchor)) throw new Error("readiness precedes preflight anchor");
        state.window.readyAt = c.utc;
        state.window.normalDeadlineAt = plus(c.utc, this.d.policy.normalDurationSeconds);
        state.window.normalClockOrigin = c;
        state.window.normalStartAnchor = copy(sample.anchor);
        state.lastFreshTwoVenueReadAt = sample.freshTwoVenueReadAt;
        state.phase = "observe";
      }
      // An already-ready restart can report readiness again; none of the four original ready fields is rewritten.
      await this.persist("ready", state, c);
      return this.admitted(state.phase === "observe", sample);
    });
  }

  observeLease(lease: Lease, sample: SafetySample, handoff?: HandoffEvidence): Promise<LifecycleDecision> {
    return this.run(async () => {
      const state = this.state(); const c = this.now();
      // An expired old lease has already lost ordinary admission; a late renewal cannot resurrect it.
      const reasons = this.ordinaryReasons({ ...state, supervisorLease: lease }, c, sample);
      if (state.supervisorLease && parseUtc(state.supervisorLease.expiresAt) <= parseUtc(this.effectiveUtc(c, state))) reasons.push("lease-expired-or-invalid");
      reasons.push(...this.leaseReasons(lease, sample.supervisor, c, state.supervisorLease, this.effectiveUtc(c, state)));
      if (state.supervisorLease && lease.generation > state.supervisorLease.generation) {
        await this.handoff(handoff, state.writer, this.d.writer);
        if (!handoff || handoff.fenceEventSeq !== lease.fenceEventSeq) reasons.push("lease-fence-mismatch");
      }
      if (!reasons.length) state.supervisorLease = copy(lease);
      this.latch(state, reasons, c, sample.anchor);
      await this.persist("lease", state, c, handoff?.sha256);
      return this.admitted(ORDINARY.has(state.phase), sample);
    });
  }

  beforeTick(sample: SafetySample): Promise<LifecycleDecision> { return this.check("before-tick", "ordinary", sample); }
  beforeAction(kind: "startup" | "ordinary" | "protective", sample: SafetySample): Promise<LifecycleDecision> { return this.check("before-action", kind, sample); }

  /** Must run after failed reads/throws too; idle or no-action success is still a successful monitored tick. */
  tickFinished(successful: boolean, sample: SafetySample): Promise<LifecycleDecision> {
    return this.run(async () => {
      const state = this.state(); const c = this.now();
      const reasons = this.ordinaryReasons(state, c, sample);
      if (successful) state.lastSuccessfulTickAt = c.utc;
      else { integer(state.readFailureCount + 1, "read failure count"); state.readFailureCount++; }
      if (sample.freshTwoVenueReadAt !== null) state.lastFreshTwoVenueReadAt = sample.freshTwoVenueReadAt;
      this.latch(state, reasons, c, sample.anchor);
      await this.persist("tick-finished", state, c);
      return this.admitted(state.phase === "observe", sample);
    });
  }

  stop(reason: string, at: Anchor): Promise<LifecycleDecision> {
    return this.run(async () => {
      const state = this.state(); const c = this.now();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(reason)) throw new Error("invalid stop reason");
      this.latch(state, [reason], c, at);
      await this.persist("stop", state, c);
      return this.decision(false);
    });
  }

  /** One ordered cleanup phase per call. All execution remains in the existing engine/recovery implementation. */
  advanceCleanup(facts: CleanupFacts): Promise<LifecycleDecision> {
    return this.run(async () => {
      facts = copy(facts);
      const state = this.state(); let c = this.now();
      if (ORDINARY.has(state.phase)) throw new Error("stop must be durable before cleanup");
      if (TERMINAL.has(state.phase)) return this.decision(false);
      if (!after(facts.anchor, state.window.normalEndAnchor ?? state.window.preflightAnchor)) throw new Error("cleanup journal anchor regressed");
      let proofReceipt: ProofReceipt | undefined;
      const pending = !empty(facts.unsettledActionKeys) || !empty(facts.unknownActionKeys);
      const expired = this.elapsed(state.window.cleanupDeadlineAt!, c, state);
      const clockFailures = this.clockReasons(state, c);
      if (expired || facts.close === "failed" || clockFailures.length) {
        proofReceipt = await this.proof(state, c, facts, "protected-hold");
        state.phase = proofReceipt ? "protected-hold" : "blocked";
        state.stopReasons = unique([...state.stopReasons, ...clockFailures, ...(expired ? ["cleanup-deadline"] : facts.close === "failed" ? ["close-failed"] : []), ...(proofReceipt ? [] : ["protection-unproven"])]);
        state.window.cleanupEndAnchor = copy(facts.anchor);
      } else if (state.phase === "stop-normal") state.phase = "settle-keys";
      else if (state.phase === "settle-keys" && !pending) state.phase = "close-recover";
      else if (state.phase === "close-recover" && facts.close === "finished" && !pending) state.phase = "fresh-proof";
      else if (state.phase === "fresh-proof" && facts.close === "finished") {
        proofReceipt = await this.proof(state, c, facts, "flat");
        if (proofReceipt) { state.phase = "complete"; state.window.cleanupEndAnchor = copy(facts.anchor); }
      }
      c = this.now();
      if (state.phase !== "protected-hold" && state.phase !== "blocked" && this.elapsed(state.window.cleanupDeadlineAt!, c, state)) {
        state.phase = "blocked";
        state.stopReasons = unique([...state.stopReasons, "cleanup-deadline", "protection-unproven"]);
        state.window.cleanupEndAnchor = copy(facts.anchor);
      }
      await this.persist("cleanup", state, c, proofReceipt?.proofSha256);
      // Do not return complete/protected when a captured proof expires or its owned heads change during commit. The
      // controller's returned decision, not an intermediate projection, is the adapter's publication boundary.
      if ((state.phase === "complete" || state.phase === "protected-hold") && !this.proofCurrent(state, this.now(), facts.proof!, proofReceipt!, state.phase === "complete" ? "flat" : "protected-hold")) {
        const late = this.now();
        state.phase = "blocked";
        state.stopReasons = unique([...state.stopReasons, "cleanup-evidence-no-longer-current"]);
        await this.persist("cleanup", state, late);
      }
      return this.decision(false);
    });
  }

  private async check(operation: "before-tick" | "before-action", kind: "startup" | "ordinary" | "protective", sample: SafetySample) {
    return this.run(async () => {
      const state = this.state(); const c = this.now();
      this.latch(state, this.ordinaryReasons(state, c, sample), c, sample.anchor);
      if (operation === "before-tick") state.lastAttemptAt = c.utc;
      await this.persist(operation, state, c);
      const allowed = kind === "protective" ? state.phase !== "complete" : kind === "startup" ? state.phase === "preflight" : state.phase === "observe";
      return kind === "protective" ? this.decision(allowed) : this.admitted(allowed, sample);
    });
  }

  private ordinaryReasons(state: LifecycleState, c: ClockOrigin, sample: SafetySample, previousBootId = state.writer.bootId): string[] {
    anchor(sample.anchor);
    const reasons = this.clockReasons(state, c, previousBootId), now = this.effectiveUtc(c, state);
    if (!after(sample.anchor, state.window.normalEndAnchor ?? state.window.normalStartAnchor ?? state.window.preflightAnchor)) reasons.push("journal-anchor-regressed");
    if (!ORDINARY.has(state.phase)) return reasons;
    const deadline = state.phase === "preflight" ? state.window.startupDeadlineAt : state.window.normalDeadlineAt;
    if (deadline === null || this.elapsed(deadline, c, state)) reasons.push(state.phase === "preflight" ? "startup-deadline" : "normal-deadline");
    if (parseUtc(c.utc) < parseUtc(state.window.plannedStartAt)) reasons.push("before-planned-start");
    if (state.supervisorLease === null) reasons.push("lease-missing");
    else reasons.push(...this.leaseReasons(state.supervisorLease, sample.supervisor, c, state.supervisorLease, now));
    if (!fresh(sample.supervisorHeartbeatAt, now, this.d.policy.watchdogPolicy.silenceAlarmSeconds)) reasons.push("supervisor-heartbeat-stale");
    if (!fresh(sample.accountingObservedAt, now, this.d.policy.maxAccountingAgeSeconds)) reasons.push("accounting-stale");
    if (!fresh(sample.freshTwoVenueReadAt ?? state.lastFreshTwoVenueReadAt, now, this.d.policy.proofMaxAgeSeconds)) reasons.push("venue-read-stale");
    if (state.phase === "observe" && !fresh(state.lastSuccessfulTickAt ?? state.window.readyAt, now, this.d.policy.maxSuccessfulHeartbeatAgeSeconds)) reasons.push("successful-heartbeat-stale");
    return unique([...reasons, ...sample.blockingReasons]);
  }

  private clockReasons(state: LifecycleState, c: ClockOrigin, previousBootId = state.writer.bootId): string[] {
    const reasons: string[] = this.invalidClock ? ["clock-invalid"] : [];
    if (previousBootId !== c.bootId) reasons.push("boot-changed");
    else if (BigInt(c.monotonicNs) < BigInt(state.window.lastMonotonicNs)) reasons.push("monotonic-regressed");
    if (parseUtc(c.utc) < parseUtc(state.window.lastObservedUtc) - this.d.policy.maxClockRegressionSeconds * 1000) reasons.push("utc-regressed");
    return reasons;
  }

  private leaseReasons(next: Lease, observed: ProcessIdentity | null, c: ClockOrigin, previous: Lease | null, effectiveNow = c.utc): string[] {
    identity(next.supervisor); integer(next.generation, "lease generation", 1); integer(next.fenceEventSeq, "lease fence sequence");
    integer(next.renewEverySeconds, "lease renewal seconds", 1); hash(next.manifestIntentSha256);
    const issued = parseUtc(next.issuedAt), renewed = parseUtc(next.renewedAt), expires = parseUtc(next.expiresAt), now = parseUtc(effectiveNow);
    const r: string[] = [];
    if (!observed || !same(observed, next.supervisor) || next.supervisor.bootId !== c.bootId) r.push("supervisor-identity-mismatch");
    if (next.manifestIntentSha256 !== this.d.policy.manifestIntentSha256) r.push("lease-manifest-mismatch");
    if (issued > renewed || renewed > now || expires <= now || expires <= renewed) r.push("lease-expired-or-invalid");
    if (expires - renewed > this.d.policy.watchdogPolicy.leaseDurationSeconds * 1000 || next.renewEverySeconds !== this.d.policy.watchdogPolicy.heartbeatEverySeconds) r.push("lease-bound-invalid");
    if (previous && !same(next, previous)) {
      if (next.generation < previous.generation || next.fenceEventSeq < previous.fenceEventSeq) r.push("lease-fence-regressed");
      if (next.previousLeaseSha256 !== digest(previous)) r.push("lease-chain-mismatch");
      if (next.generation === previous.generation && (next.leaseId !== previous.leaseId || !same(next.supervisor, previous.supervisor) || next.issuedAt !== previous.issuedAt || next.fenceEventSeq !== previous.fenceEventSeq)) r.push("lease-identity-changed-without-fence");
      if (next.generation > previous.generation && next.fenceEventSeq <= previous.fenceEventSeq) r.push("lease-fence-not-advanced");
      if (renewed < parseUtc(previous.renewedAt) || expires < parseUtc(previous.expiresAt)) r.push("lease-renewal-regressed");
    }
    return unique(r);
  }

  private elapsed(deadline: string, c: ClockOrigin, state: LifecycleState): boolean {
    return parseUtc(this.effectiveUtc(c, state)) >= parseUtc(deadline);
  }

  private effectiveUtc(c: ClockOrigin, state: LifecycleState): string {
    let at = BigInt(parseUtc(c.utc));
    const origins = [state.window.startupClockOrigin, state.window.normalClockOrigin].filter((o): o is ClockOrigin => o !== null && o.bootId === c.bootId);
    for (const o of origins) if (BigInt(c.monotonicNs) >= BigInt(o.monotonicNs)) {
      const projected = BigInt(parseUtc(o.utc)) + (BigInt(c.monotonicNs) - BigInt(o.monotonicNs)) / NS_PER_MS;
      if (projected > at) at = projected;
    }
    const ms = Number(at); integer(ms, "effective clock");
    const utc = new Date(ms).toISOString(); parseUtc(utc); return utc;
  }

  private latch(state: LifecycleState, reasons: string[], c: ClockOrigin, at: Anchor) {
    if (!reasons.length || TERMINAL.has(state.phase)) return;
    anchor(at);
    state.stopReasons = unique([...state.stopReasons, ...reasons]);
    if (ORDINARY.has(state.phase)) {
      state.phase = "stop-normal";
      const floor = state.window.normalStartAnchor ?? state.window.preflightAnchor;
      state.window.normalEndAnchor = copy(after(at, floor) ? at : floor);
      state.window.cleanupStartedAt = new Date(Math.max(parseUtc(c.utc), parseUtc(state.window.lastObservedUtc))).toISOString();
      state.window.cleanupDeadlineAt = plus(state.window.cleanupStartedAt, this.d.policy.cleanupDeadlineSeconds);
    }
  }

  private async proof(state: LifecycleState, c: ClockOrigin, facts: CleanupFacts, purpose: "flat" | "protected-hold"): Promise<ProofReceipt | undefined> {
    const p = facts.proof && copy(facts.proof);
    if (!p || p.status !== purpose || !fresh(p.observedAt, this.effectiveUtc(c, state), this.d.policy.proofMaxAgeSeconds) || !after(p.journal, facts.anchor)) return undefined;
    if (state.stopReasons.includes("terminal-resume-revalidation-required") && parseUtc(p.observedAt) < parseUtc(state.updatedAt)) return undefined;
    if (purpose === "flat") {
      if (![facts.unsettledActionKeys, facts.unknownActionKeys, facts.openOrderIds, facts.openBridgeIds, facts.pendingArrivalIds, p.unsettledActionKeys, p.unknownActionKeys, p.openBridgeIds, p.pendingArrivalIds].every(empty)) return undefined;
      if (p.base.status !== "known" || p.hl.status !== "known" || !p.base.state || !p.hl.state || p.hl.state.openOrderIds.length) return undefined;
    } else if (!p.protection || !same(p.protection.writer, state.writer) || p.protection.manifestSha256 !== state.manifestSha256) return undefined;
    let receipt: ProofReceipt;
    try { receipt = copy(await this.d.verifyProof(copy(p), { purpose, manifestSha256: state.manifestSha256, now: this.effectiveUtc(c, state), minimumAnchor: copy(facts.anchor) })); }
    catch { return undefined; }
    await this.d.assertOwnership(copy(this.d.writer));
    return this.proofCurrent(state, this.now(), p, receipt, purpose) ? receipt : undefined;
  }

  private proofCurrent(state: LifecycleState, c: ClockOrigin, p: Proof, receipt: ProofReceipt, purpose: "flat" | "protected-hold"): boolean {
    try {
      const now = this.effectiveUtc(c, state);
      if (this.clockReasons(state, c).length || !receipt.accountingReconciled || receipt.proofSha256 !== digest(p) || parseUtc(now) >= parseUtc(receipt.validUntil) || !fresh(p.observedAt, now, this.d.policy.proofMaxAgeSeconds)) return false;
      if (purpose === "flat") {
        if (this.elapsed(state.window.cleanupDeadlineAt!, c, state) || !fresh(p.base.observedAt, now, this.d.policy.proofMaxAgeSeconds) || !fresh(p.hl.observedAt, now, this.d.policy.proofMaxAgeSeconds)) return false;
      } else if (!p.protection || !fresh(p.protection.lastSuccessfulHeartbeatAt, now, this.d.policy.maxSuccessfulHeartbeatAgeSeconds) || parseUtc(p.protection.lease.expiresAt) <= parseUtc(now)) return false;
      // The owned seal is deliberately last. It checks its own live clocks and immutable captured heads;
      // no caller callback or await follows a successful final seal before returning the decision.
      const sealed: unknown = this.d.assertProofCurrent(copy(p), copy(receipt));
      if (sealed !== undefined) { if (sealed instanceof Promise) void sealed.catch(() => {}); return false; }
      return true;
    } catch { return false; }
  }

  private validateLoaded(s: LifecycleSnapshot) {
    integer(s.receipt.revision, "state revision"); hash(s.receipt.sha256);
    const p = this.d.policy, x = s.state, w = x.window;
    if (x.campaignId !== p.campaignId || x.stageId !== p.stageId || x.manifestSha256 !== p.manifestSha256) throw new Error("lifecycle manifest binding mismatch");
    identity(x.writer); clock(w.startupClockOrigin); parseUtc(w.startupStartedAt); parseUtc(w.lastObservedUtc); integer(x.readFailureCount, "read failure count");
    if (!/^(0|[1-9][0-9]*)$/.test(w.lastMonotonicNs)) throw new Error("invalid persisted monotonic counter");
    if (w.startupClockOrigin.utc !== w.startupStartedAt) throw new Error("startup clock origin changed");
    if (w.plannedStartAt !== p.plannedStartAt || w.startupDeadlineAt !== plus(p.plannedStartAt, p.startupDeadlineSeconds) || !same(w.preflightAnchor, p.preflightAnchor)) throw new Error("startup window changed");
    const ready = [w.readyAt, w.normalDeadlineAt, w.normalClockOrigin, w.normalStartAnchor];
    if (ready.some(v => v !== null) && ready.some(v => v === null)) throw new Error("incomplete persisted ready state");
    if (w.readyAt !== null && (w.normalDeadlineAt !== plus(w.readyAt, p.normalDurationSeconds) || w.normalClockOrigin!.utc !== w.readyAt || !after(w.normalStartAnchor!, w.preflightAnchor))) throw new Error("normal window changed");
    if (w.readyAt !== null) {
      clock(w.normalClockOrigin!);
      if (w.normalClockOrigin!.bootId !== w.startupClockOrigin.bootId || parseUtc(w.readyAt) < parseUtc(w.startupStartedAt) || parseUtc(w.readyAt) >= parseUtc(w.startupDeadlineAt)) throw new Error("invalid readiness clock boundary");
    }
    if (ORDINARY.has(x.phase)) for (const origin of [w.startupClockOrigin, w.normalClockOrigin]) if (origin && origin.bootId === x.writer.bootId && BigInt(w.lastMonotonicNs) < BigInt(origin.monotonicNs)) throw new Error("persisted elapsed clock evidence regressed");
    if (x.phase === "observe" && w.readyAt === null) throw new Error("observe without readiness");
    if (x.phase === "preflight" && w.readyAt !== null) throw new Error("preflight after readiness");
    if (ORDINARY.has(x.phase) && (x.stopReasons.length || w.cleanupStartedAt !== null)) throw new Error("stopped stage cannot resume ordinary work");
    if (!ORDINARY.has(x.phase) && (!x.stopReasons.length || w.cleanupStartedAt === null || w.cleanupDeadlineAt !== plus(w.cleanupStartedAt, p.cleanupDeadlineSeconds) || !w.normalEndAnchor)) throw new Error("incomplete persisted stop state");
  }

  private async handoff(e: HandoffEvidence | undefined, previous: ProcessIdentity, next: ProcessIdentity) {
    if (!e || !this.d.verifyHandoff || !same(e.previousWriter, previous) || !same(e.nextWriter, next)) throw new Error("writer change requires verified fenced handoff");
    hash(e.sha256); integer(e.fenceEventSeq, "handoff fence", 1);
    await this.d.verifyHandoff(copy(e));
  }
  private now(): ClockOrigin {
    try { return clock(this.d.clock()); }
    catch (err) {
      this.invalidClock = true;
      if (!this.current) throw err;
      // Record refusal using the last verified clock; malformed wall time cannot create a new deadline.
      const s = this.current.state;
      return { utc: s.window.lastObservedUtc, monotonicNs: s.window.lastMonotonicNs, bootId: s.writer.bootId };
    }
  }
  private state() {
    if (!this.current) throw new Error("lifecycle not initialized");
    if (!same(this.current.state.writer, this.d.writer)) throw new Error("writer identity not handed off");
    return copy(this.current.state);
  }
  private decision(allowed: boolean): LifecycleDecision { const s = this.state(); return { allowed, phase: s.phase, reasons: [...s.stopReasons], advancementEligible: false }; }
  private async admitted(allowed: boolean, sample: SafetySample): Promise<LifecycleDecision> {
    if (!allowed) return this.decision(false);
    // An fsync/IPC stall can consume the window after the pre-write check. Never return a positive ordinary
    // decision based on that old time. The engine must additionally recheck its permit at the actual send boundary.
    await this.d.assertOwnership(copy(this.d.writer));
    const state = this.state(), c = this.now(), reasons = this.ordinaryReasons(state, c, sample);
    if (reasons.length) {
      this.latch(state, reasons, c, sample.anchor);
      await this.persist("before-action", state, c);
      return this.decision(false);
    }
    return this.decision(true);
  }
  private async persist(operation: LifecycleEvent["operation"], state: LifecycleState, c: ClockOrigin, evidenceSha256?: string) {
    state.window.lastObservedUtc = c.utc; state.window.lastMonotonicNs = c.monotonicNs; state.updatedAt = c.utc;
    const event: LifecycleEvent = { kind: "soak-lifecycle-control.v1", operation, campaignId: state.campaignId, stageId: state.stageId, manifestSha256: state.manifestSha256, clock: c, previousPhase: this.current?.state.phase ?? null, phase: state.phase, reasons: [...state.stopReasons], evidenceSha256: evidenceSha256 ?? null };
    try {
      await this.d.assertOwnership(copy(this.d.writer));
      const receipt = await this.d.store.append(this.current?.receipt ?? null, copy(event), copy(state));
      await this.d.assertOwnership(copy(this.d.writer));
      integer(receipt.revision, "committed revision"); hash(receipt.sha256);
      if (receipt.revision !== (this.current ? this.current.receipt.revision + 1 : 0)) throw new Error("invalid durable state receipt");
      this.current = { receipt: copy(receipt), state: copy(state) };
    } catch (err) { this.poisoned = true; throw new Error("lifecycle durability failed; reload verified durable state before any new action", { cause: err }); }
  }
  private async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.poisoned) throw new Error("lifecycle poisoned; no new action admission");
    if (this.active) throw new Error("concurrent lifecycle operation refused");
    this.active = true;
    try { await this.d.assertOwnership(copy(this.d.writer)); return await work(); }
    catch (err) { throw err; }
    finally { this.active = false; }
  }
}
