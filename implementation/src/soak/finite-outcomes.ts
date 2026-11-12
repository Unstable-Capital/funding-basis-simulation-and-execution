/** Stage-wide execution evidence, conservative cost booking and closed allocation remainder accounting. No send authority. */
import { decodeExecutionJson } from "./finite-execution-json.ts";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, type TransactionSerialized } from "viem";
import { configHash, episodeEntrySchema, type ActionKey as EngineKey } from "../engine/types.ts";
import type { Config } from "../config/schema.ts";
import type { GroupAdmissionRequest } from "../engine/group-admission.ts";
import { fold } from "../engine/episode.ts";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import type { PreparedHlRequest } from "../perp/preparation.ts";
import { isTerminalHlOrderStatus } from "../exec/hl-keys.ts";
import { submissionRequest } from "../exec/admission.ts";
import type { HlExchangeObservation } from "../perp/hl-exchange-observation.ts";
import { hlSetupEffectMatches } from "./hl-setup-effects.ts";
import { ownerSigned } from "../state/hl-identity.ts";
import type { JournalEntry } from "../state/journal.ts";
import { BaseReceiptCostSource, validateRetainedBaseReceiptCost, type BaseReceiptCostObservation } from "./base-receipt-costs.ts";
import { preparedEvmEncoding, type BaseNativeCostPolicy } from "./base-native-costs.ts";
import { HlOrderSource, type HlOrderObservation, type HlOrderPolicy } from "./hl-order-source.ts";
import { exact } from "./hl-account-decode.ts";
import { baseReceiptCosts, hlOrderCosts, type ExecutionCostCalculation } from "./execution-costs.ts";
import { parseContractBytes } from "./contracts.ts";
import { finiteGroupPolicySchema, FinitePlanReservations } from "./finite-stage-groups.ts";
import { checkPreparedPlan, checkPreparedCleanupPlan } from "./prepared-plan-checks.ts";
import { checkPreparedBaseEnvelope } from "./prepared-base-envelope.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { checkBaseCleanupRequest } from "./prepared-base-cleanup.ts";
import { preparedBasePolicySchema, type PreparedBasePolicy } from "./prepared-base-checks.ts";
import { LifecycleController, type LifecycleDeps, type ProofReceipt } from "./lifecycle.ts";
import { readFinalBaseFlat, type BaseInclusionFloor, type FinalBaseState } from "./final-base-state.ts";
import { checkPreparedHlCleanup, checkPreparedHlPlan } from "./prepared-hl-plan-checks.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { validateRetainedHlAccount, HlAccountSource, type HlAccountObservation } from "./hl-account-source.ts";
import { checkPreparedHlRequest, preparedHlPolicySchema, nominalHlCost } from "./prepared-hl-checks.ts";
import { assertFiniteSession, type FiniteStorageSession } from "./finite-storage.ts";
import { byteHash, canonicalDirectory, equal, fileFloor, jsonLine, physical, publishJson, readExactFile, type FileFloor } from "./finite-storage-io.ts";
import type { NativeCostRpc } from "./native-cost-rpc.ts";
import type { CostVerificationContext, GroupProof, LedgerHead, LedgerPayload, LedgerReplayOptions, OutcomeVerificationContext, ProofRequest, ReservationProof, VerifiedActionOutcome, VerifiedCost } from "./ledger-types.ts";
import type { ActionKey, Anchor, Artifact, BudgetLedgerEvent, CostIdentity, GroupReservation, Reservation, RunManifest, Proof } from "./types.ts";
import { digest, parseUtc, usd, usdString } from "./primitives.ts";

const KIND = "finite-execution-outcome.v1", PREFIX = "finite-outcome-", MAX_HISTORY = 64 << 20, MAX_ARTIFACT = 1 << 20;
const FINAL_KIND = "finite-final-flat-sources.v1", ACCOUNTING_KIND = "finite-final-accounting.v1";
const genuineEvidenceClock = LifecycleController.prototype.evidenceClock;
const collectors = new WeakSet<FiniteStorageSession>();
const check = (ok: unknown): void => { if (!ok) throw Error("finite-outcomes:verification-failed"); };
const fail = (): never => { throw Error("finite-outcomes:verification-failed"); };
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
const frozen = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(frozen); Object.freeze(v); } return v; };
type Binding = BudgetLedgerEvent & { payload: Extract<BudgetLedgerEvent["payload"], { type: "allocation-bound" }> };
interface IndexedHlSource { ref: Artifact; seq: number; value: HlAccountObservation }
interface Prepared {
  value: any; ref: Artifact; seq: number; request: PreparedEvmRequest | PreparedHlRequest; key: EngineKey; intentSeq: number;
  groupId: string; allocationId: string; referencePrice: string | null; notAfterUtcMs: number;
  cleanup?: { programEvidence: Artifact; admissionEvidence: Artifact };
  setup?: { value: any; sources: IndexedHlSource[] };
}
interface SetupObservation {
  schemaVersion: 1; kind: "hl-setup-observation.v1"; keyJson: string; keySha256: string;
  beforeSource: Artifact; reply: Artifact; startedAtUtcMs: number; completedAtUtcMs: number;
  journalSequence: number;
  after: { kind: "indexed-owner-after"; source: Artifact; successorPreparation: Artifact } |
    { kind: "collector-after"; observation: HlAccountObservation };
  sha256: string;
}
interface SetupReply { ref: Artifact; seq: number; certificate: any; observation: HlExchangeObservation }
interface Outcome {
  stageId: string; manifestSha256: string; prepared: Artifact; keyJson: string; bindingEventSeq: number; permitEventSeq: number | null;
  journalBefore: { seq: number; floor: FileFloor };
  observation: BaseReceiptCostObservation | HlOrderObservation | SetupObservation;
}
interface FinalInventory {
  entries: { intentSeq: number; keySha256: string; preparation: Artifact; outcome: Artifact; outcomeEventSeq: number }[];
  baseFloors: BaseInclusionFloor[]; hlNotBeforeUtcMs: number; hlReadNotBeforeUtcMs: number;
}
interface FinalSources {
  schemaVersion: 1; kind: "finite-final-flat-sources.v1"; manifestSha256: string; stageId: string;
  writer: ReturnType<FiniteStorageSession["writer"]>; acquisitionClock: ReturnType<LifecycleController["dispatchClock"]>; notAfterBootMonotonicNs: string; lifecycle: ReturnType<LifecycleController["snapshot"]>;
  journalBefore: { seq: number; floor: FileFloor }; ledgerBefore: { eventSeq: number; eventSha256: string | null };
  inventory: FinalInventory; base: Readonly<FinalBaseState>; hl: Readonly<HlAccountObservation>;
  startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string; notAfterMonotonicNs: string;
}
interface Captured { ref: Artifact; seq: number; value: Outcome; prepared: Prepared; calculation: ExecutionCostCalculation; setup?: { reply: SetupReply; applied: boolean } }
type JournalHead = ReturnType<FiniteStorageSession["journal"]["finiteSnapshot"]>;
type AccountingPayload = Omit<Extract<LedgerPayload, { type: "group-closed" }>, "proof"> | Omit<Extract<LedgerPayload, { type: "reservation-released" }>, "proof">;
interface FinalAccounting {
  schemaVersion: 1; kind: "finite-final-accounting.v1"; manifestSha256: string; stageId: string; source: Artifact;
  journalBefore: JournalHead; ledgerBefore: LedgerHead; payload: AccountingPayload;
  subject: { operation: "group-close"; group: GroupReservation } | { operation: "parent-release"; parent: Reservation };
  capture: { lifecycle: FinalSources["lifecycle"]; notAfterUtcMs: number; notAfterMonotonicNs: string; notAfterBootMonotonicNs: string };
}
interface FinalSourceIndex { ref: Artifact; value: FinalSources; seq: number }
interface LiveFinalSource extends FinalSourceIndex {
  journal: JournalHead; ledger: LedgerHead;
  steps: { journal: JournalHead; ledger: LedgerHead; artifact: Artifact | null; event: BudgetLedgerEvent }[];
}
interface LiveFlatProof {
  source: LiveFinalSource; proof: Proof; receipt: ProofReceipt;
  classification: FiniteFinalAccountingClassification;
  store: ReturnType<FiniteStorageSession["store"]["finiteSnapshot"]>;
}
export interface FiniteFinalAccountingReport {
  schemaVersion: 1; kind: "finite-final-accounting-report.v1"; source: Artifact; journal: JournalHead; ledger: LedgerHead;
  closedGroupIds: string[]; releasedParentIds: string[]; retainedReservations: Reservation[];
}
export interface FiniteFinalAccountingClassification {
  schemaVersion: 1; kind: "finite-final-accounting-classification.v1"; source: Artifact; journal: Anchor; ledger: LedgerHead;
  executionCostsReconciled: boolean; gaps: string[]; knownCostIds: string[]; boundedCostOnlyReservationIds: string[];
  entries: { reservationId: string; gaps: string[]; knownCostIds: string[] }[];
}
export interface FiniteOutcomeOptions {
  journalPath: string; evidenceDirectory: string; manifest: Artifact;
  rpc: NativeCostRpc; nativePolicy: BaseNativeCostPolicy; dispatch?: typeof fetch; now?: () => number;
}
export interface FiniteOutcomeReport {
  schemaVersion: 1; kind: "finite-outcome-report.v1"; stageId: string; throughLedgerSeq: number;
  entries: { reservationId: string; keyKind: ActionKey["kind"]; observation: Artifact | null; newCostIds: string[]; gaps: string[];
    actionOutcome: "applied" | "not-applied" | "unknown"; outcomeProofEventSeq: number | null }[];
  /** Native/fill coverage only. Setup effects, swap economics, liability release and flatness remain separate. */
  coverage: "partial" | "complete";
}

/**
 * load() runs before storage replay and checks signatures while asynchronous verification is possible.
 * Install verifyCost and verifyProof in FiniteStorageOptions.adapters, then bind the genuine session once. Preloaded bytes alone
 * grant no authority: the ledger verifies original histories; this adapter ties each cost to that exact prefix.
 */
export class FiniteOutcomeCollector {
  readonly verifyCost: NonNullable<LedgerReplayOptions["verifyCost"]>;
  readonly verifyFinalProof: LifecycleDeps["verifyProof"];
  readonly assertFinalProofCurrent: LifecycleDeps["assertProofCurrent"];
  readonly verifyProof: NonNullable<LedgerReplayOptions["verifyProof"]>;
  readonly #o: FiniteOutcomeOptions; readonly #manifest: RunManifest; readonly #directory: { dev: string; ino: string };
  readonly #groupPolicy: ReturnType<typeof finiteGroupPolicySchema.parse>; readonly #hlPolicy?: ReturnType<typeof preparedHlPolicySchema.parse>;
  readonly #basePolicy?: PreparedBasePolicy; readonly #hlTimeoutMs?: number;
  readonly #receipts: BaseReceiptCostSource; readonly #orders?: HlOrderSource; readonly #accounts?: HlAccountSource; readonly #now: () => number;
  #rows: JournalEntry[] = []; #raw: Buffer = Buffer.alloc(0); #floor!: FileFloor; #session?: FiniteStorageSession; #busy = false;
  #controls?: { lifecycle: LifecycleController; groups: FinitePlanReservations };
  #work?: () => void;
  #finalLifecycle?: LifecycleController;
  readonly #finalSources = new Map<string, LiveFinalSource>();
  readonly #flatProofs = new Map<string, LiveFlatProof>();
  readonly #sourceHistory = new Map<string, FinalSourceIndex>();
  readonly #accountingHistory = new Map<string, { ref: Artifact; value: FinalAccounting; seq: number }>();
  readonly #pins = new Map<string, Artifact>(); readonly #preparedCache = new Map<string, Prepared>();
  readonly #pinSizes = new Map<string, number>(); #pinnedBytes = 0;
  readonly #captured = new Map<string, Captured>();
  private constructor(input: FiniteOutcomeOptions) {
    const { journalPath, evidenceDirectory, manifest, nativePolicy, rpc, dispatch, now } = input;
    this.#o = Object.freeze({ journalPath, evidenceDirectory, manifest: frozen(structuredClone(manifest)), nativePolicy: frozen(structuredClone(nativePolicy)),
      rpc: Object.freeze({ url: rpc.url, dispatch: rpc.dispatch ?? fetch }), dispatch, now });
    this.#now = now?.bind(input) ?? Date.now;
    this.#manifest = frozen(parseContractBytes("manifest", this.#artifact(this.#o.manifest)));
    const m = this.#manifest;
    check(m.normalDurationSeconds === 600 && m.identity.chainId === 8453 && byteHash(evidenceDirectory) === m.evidenceDirectory.canonicalPathSha256);
    canonicalDirectory(evidenceDirectory); this.#directory = physical(lstatSync(evidenceDirectory, { bigint: true }));
    this.#groupPolicy = frozen(finiteGroupPolicySchema.parse(JSON.parse(this.#artifact(m.budget.ordinaryAdmissionPolicyArtifact).toString("utf8"))));
    check(configHash(JSON.parse(this.#artifact(m.budget.nativeReservePolicyArtifact).toString("utf8"))) === this.#groupPolicy.nativePolicySha256 &&
      configHash(this.#o.nativePolicy) === this.#groupPolicy.nativePolicySha256);
    if (this.#groupPolicy.preparedEvmPolicyArtifact) this.#basePolicy = frozen(preparedBasePolicySchema.parse(JSON.parse(this.#artifact(this.#groupPolicy.preparedEvmPolicyArtifact).toString("utf8"))) as PreparedBasePolicy);
    this.#receipts = new BaseReceiptCostSource(this.#o.rpc, this.#o.nativePolicy, this.#now);
    const ref = this.#groupPolicy.preparedHlPolicyArtifact;
    if (ref) {
      const p = JSON.parse(this.#artifact(ref).toString("utf8"));
      check(Number.isSafeInteger(p.transportTimeoutMs) && p.transportTimeoutMs > 0 && p.transportTimeoutMs <= 60000); this.#hlTimeoutMs = p.transportTimeoutMs;
      this.#hlPolicy = frozen(preparedHlPolicySchema.parse(p.preparation));
      this.#orders = new HlOrderSource(p.order as HlOrderPolicy, { dispatch, now: this.#now });
      this.#accounts = new HlAccountSource(p.account, { dispatch, now: this.#now });
      check(configHash(this.#accounts.policy) === this.#hlPolicy.accountPolicySha256);
      for (const source of [this.#accounts.policy, this.#orders.policy]) check(source.network === this.#hlPolicy.network &&
        source.account.toLowerCase() === this.#hlPolicy.account.toLowerCase() && source.coin === this.#hlPolicy.coin &&
        source.asset === this.#hlPolicy.asset && source.szDecimals === this.#hlPolicy.szDecimals);
      check(p.kind === "finite-hl-owner-policy.v1" && configHash(this.#orders.policy) === this.#hlPolicy.orderPolicySha256 &&
        this.#hlPolicy.network === m.identity.network && this.#hlPolicy.account.toLowerCase() === m.identity.hlAccount.toLowerCase() &&
        m.identity.hlSigner.toLowerCase() === m.identity.hlAccount.toLowerCase() && this.#hlPolicy.coin === m.identity.hedgeCoin &&
        this.#orders.policy.network === this.#hlPolicy.network && this.#orders.policy.account.toLowerCase() === this.#hlPolicy.account.toLowerCase() &&
        this.#orders.policy.coin === this.#hlPolicy.coin && this.#orders.policy.asset === this.#hlPolicy.asset);
    }
    this.verifyCost = (cost, bytes, context) => { try { return this.#verify(cost, bytes, context); } catch { return fail(); } };
    this.verifyFinalProof = async (proof, context) => {
      check(!this.#busy); this.#busy = true;
      try {
        const c = this.#flatProofs.get(digest(proof)); check(c && equal(c.proof, proof) && context.purpose === "flat" &&
          context.manifestSha256 === this.#o.manifest.sha256 && equal(context.minimumAnchor, c.proof.journal) &&
          parseUtc(context.now) >= parseUtc(c.proof.observedAt) && parseUtc(context.now) < parseUtc(c.receipt.validUntil));
        this.#flatProofCurrent(c!); return frozen(structuredClone(c!.receipt));
      } catch { return fail(); } finally { this.#busy = false; this.#work = undefined; }
    };
    this.assertFinalProofCurrent = (proof, receipt) => {
      check(!this.#busy); this.#busy = true;
      try {
        const c = this.#flatProofs.get(digest(proof)); check(c && equal(c.proof, proof) && equal(c.receipt, receipt)); this.#flatProofCurrent(c!);
      } catch { return fail(); } finally { this.#busy = false; this.#work = undefined; }
    };
    this.verifyProof = (request, bytes, context) => { try { return request.kind === "reservation-outcome" ? this.#verifyOutcome(request, bytes, context) : this.#verifyAccounting(request, bytes); } catch { return fail(); } };
    Object.freeze(this);
  }
  static async load(options: FiniteOutcomeOptions): Promise<FiniteOutcomeCollector> {
    try { const until = process.hrtime.bigint() + 30000000000n, v = new FiniteOutcomeCollector(options);
      v.#work = () => check(process.hrtime.bigint() < until); v.#readJournal(); await v.#loadIndices(); v.#stable(); v.#work(); v.#work = undefined; return v; } catch { return fail(); }
  }
  bind(session: FiniteStorageSession, controls?: { lifecycle: LifecycleController; groups: FinitePlanReservations }): void {
    let claimed = false;
    try {
      check(!this.#session); assertFiniteSession(session); check(!collectors.has(session)); collectors.add(session); claimed = true;
      session.assertOwnership(); this.#stable();
      check(session.journal.path === this.#o.journalPath && session.binding().manifestSha256 === this.#o.manifest.sha256 &&
        session.binding().stageId === this.#manifest.stageId);
      const stages = session.ledger.verifiedProjection().projection.stages; check(stages.length === 1);
      const stage = stages.find(s => s.stageId === this.#manifest.stageId);
      check(stage && same(stage.origin.manifest, this.#manifest));
      check(stage!.stopped || controls);
      if (controls) {
        const groups = controls.groups, lifecycle = controls.lifecycle;
        check(Object.getPrototypeOf(groups) === FinitePlanReservations.prototype && Object.getPrototypeOf(lifecycle) === LifecycleController.prototype);
        groups.assertBinding(session, lifecycle, this.#o.evidenceDirectory);
        lifecycle.assertDispatchBinding(session.store, session.writer(), this.#manifest, this.#o.manifest.sha256, stage!.origin.manifestIntentSha256);
        this.#controls = Object.freeze({ groups, lifecycle });
      }
      const current = session.journal.finiteSnapshot(session); check(current.seq >= this.#rows.length);
      this.#session = session;
    } catch { if (claimed) collectors.delete(session); return fail(); }
  }
  /** Identity attachment only, usable after a stopped restart. Grants no dispatch or completion authority. */
  bindFinalLifecycle(lifecycle: LifecycleController): void {
    try {
      this.#owned(); check(!this.#busy && (!this.#finalLifecycle || this.#finalLifecycle === lifecycle) &&
        Object.getPrototypeOf(lifecycle) === LifecycleController.prototype);
      const session = this.#session!, stage = session.ledger.verifiedProjection().projection.stages[0]!;
      check(stage.stopped && !stage.closed && (!this.#controls || this.#controls.lifecycle === lifecycle));
      lifecycle.assertDispatchBinding(session.store, session.writer(), this.#manifest, this.#o.manifest.sha256, stage.origin.manifestIntentSha256);
      session.store.assertCurrent(session, lifecycle.snapshot()); lifecycle.dispatchClock();
      this.#finalLifecycle = lifecycle;
    } catch { return fail(); }
  }
  /** Complete physical inventory, deliberately independent of the ledger's emitted reservation projection. */
  async #finalInventory(current: () => void): Promise<FinalInventory> {
    current(); const events = this.#session!.ledger.verifiedProjection().projection.events;
    const episodes = new Map<string, JournalEntry[]>();
    check(!this.#rows.some(e => ["bridge", "bridge-command", "startup", "open", "close", "start", "rebalance"].includes(e.kind)));
    for (const row of this.#rows.filter(e => e.kind === "episode")) {
      const rows = episodes.get(row.id) ?? []; rows.push(row); episodes.set(row.id, rows);
    }
    const result: FinalInventory = { entries: [], baseFloors: [], hlNotBeforeUtcMs: 0, hlReadNotBeforeUtcMs: parseUtc(this.#manifest.plannedStartAt) };
    const used = new Set<number>();
    for (const rows of episodes.values()) {
      const parsed = rows.map(e => episodeEntrySchema.parse(e)), episode = fold(parsed);
      check(episode.open.length === 0 && episode.staged.chainUsd === 0 && episode.staged.hlUsd === 0);
      for (const row of parsed) {
        if (row.phase === "planned" || row.phase === "replanned") check(!row.data.plan.steps.some(s => s.kind === "bridge") &&
          row.data.staged.chainUsd === 0 && row.data.staged.hlUsd === 0);
        if (row.phase !== "intent") continue;
        const key = row.data.key; check(["baseTx", "hlOrder", "hlMargin", "hlLeverage"].includes(key.kind) &&
          row.data.staged.chainUsd === 0 && row.data.staged.hlUsd === 0 && result.entries.length < 256);
        const step = episode.steps.find(s => s.index === row.index)!;
        const ordinal = step.intents.findIndex(i => same(i.key, key));
        check(ordinal >= 0 && step.intents.filter(i => same(i.key, key)).length === 1);
        const settled = step.settled.find(s => s.intent === ordinal); check(settled);
        // Enumerating proofs cannot hide an unbound, unpermitted or unsettled signed intent.
        const outcomes = events.filter(e => e.payload.type === "reservation-outcome-proved" &&
          this.#captured.get(e.payload.proof.sha256)?.prepared.intentSeq === row.seq);
        check(outcomes.length === 1); const event = outcomes[0]!, payload = event.payload;
        if (payload.type !== "reservation-outcome-proved") return fail();
        const c = this.#captured.get(payload.proof.sha256)!;
        check(equal(c.ref, payload.proof) && same(c.prepared.key, key) && !used.has(c.value.bindingEventSeq));
        const prepared = await this.#prepared(c.prepared.ref); current();
        const binding = events.find(e => e.eventSeq === c.value.bindingEventSeq), permit = events.find(e => e.eventSeq === c.value.permitEventSeq);
        check(binding?.payload.type === "allocation-bound" && permit?.payload.type === "submission-permitted");
        if (binding?.payload.type !== "allocation-bound" || permit?.payload.type !== "submission-permitted") return fail();
        this.#links(c, binding as Binding, permit as NonNullable<CostVerificationContext["permitEvent"]>, event);
        const groups = events.filter(e => (e.payload.type === "group-reserved" || e.payload.type === "cleanup-reserve-converted") && e.payload.group.groupId === prepared.groupId);
        check(groups.length === 1); const group = groups[0]!.payload;
        check((group.type === "group-reserved" || group.type === "cleanup-reserve-converted") && group.group.stageId === this.#manifest.stageId);
        const risk = this.#risk(binding as Binding, c.calculation, c.value.observation, events);
        check(risk !== "execution-terminal-conflict" && risk !== "execution-cost-conflict");
        const terminal = this.#terminal(c); check(terminal && terminal === payload.outcome && terminal === (settled!.status === "applied" ? "applied" : "not-applied"));
        const o = c.value.observation;
        if (o.kind === "base-receipt-cost.v1") {
          check(key.kind === "baseTx" && o.block && o.receipt && result.baseFloors.length < 64);
          const b = o.block!; check(settled!.block === Number(b.number));
          result.baseFloors.push({ number: b.number, hash: b.hash, timestampSeconds: b.timestampSeconds });
        } else if (o.kind === "hl-order-observation.v1") {
          check(key.kind === "hlOrder" && (settled!.status !== "applied" || typeof settled!.filled === "number" && exact(String(settled!.filled)) === exact(o.matchedSize)));
          result.hlNotBeforeUtcMs = Math.max(result.hlNotBeforeUtcMs, o.terminal.statusTimestamp, ...o.fills.map(f => f.time));
          result.hlReadNotBeforeUtcMs = Math.max(result.hlReadNotBeforeUtcMs, o.completedAtUtcMs);
        } else {
          check(c.setup?.applied);
          const { after } = this.#setupAfter(prepared, o);
          result.hlNotBeforeUtcMs = Math.max(result.hlNotBeforeUtcMs, after.facts.initial.time, after.facts.closing.time);
          result.hlReadNotBeforeUtcMs = Math.max(result.hlReadNotBeforeUtcMs, after.completedAtUtcMs);
        }
        used.add(binding.eventSeq); result.entries.push({ intentSeq: row.seq, keySha256: configHash(key), preparation: c.prepared.ref, outcome: c.ref, outcomeEventSeq: event.eventSeq });
      }
    }
    const bindings = events.filter(e => e.payload.type === "allocation-bound");
    check(bindings.length === used.size && bindings.every(e => used.has(e.eventSeq)));
    // Until enrollment has an authenticated original preflight source, a no-receipt run cannot prove its floor.
    check(result.baseFloors.length > 0); current(); return frozen(result);
  }
  /** Fresh source facts only. Does not close groups, release reserves, settle keys or certify accounting/completion. */
  async observeFinalFlat(input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<Artifact> {
    check(!this.#busy); this.#busy = true;
    const external = input.signal, controller = new AbortController(), abort = () => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined, done = false;
    try {
      this.#owned(); check(this.#finalLifecycle && this.#basePolicy && this.#accounts && this.#finalSources.size < 64);
      const session = this.#session!, lifecycle = this.#finalLifecycle!, state = lifecycle.snapshot(), clock = lifecycle.dispatchClock();
      const stage = session.ledger.verifiedProjection().projection.stages[0]!;
      check(stage.stopped && !stage.closed && ["close-recover", "fresh-proof"].includes(state.state.phase) && state.state.window.cleanupDeadlineAt);
      const started = this.#now(), mono = process.hrtime.bigint(), cleanup = parseUtc(state.state.window.cleanupDeadlineAt!);
      check(Number.isSafeInteger(started) && Number.isSafeInteger(input.notAfterUtcMs) && (!external || external instanceof AbortSignal) && !external?.aborted);
      let until = Math.min(input.notAfterUtcMs, cleanup, started + this.#basePolicy!.funding.maxAcquisitionMs, started + this.#accounts!.policy.maxAcquisitionMs);
      let hrUntil = mono + BigInt(until - started) * 1000000n;
      const origins = [state.state.window.startupClockOrigin, state.state.window.normalClockOrigin].filter(o => o && o.bootId === clock.bootId);
      check(origins.length > 0 && clock.bootId === session.writer().bootId);
      const bootEnd = origins.map(o => BigInt(o!.monotonicNs) + BigInt(cleanup - parseUtc(o!.utc)) * 1000000n).reduce((a, b) => a < b ? a : b);
      let utcLast = started;
      const timeCurrent = () => {
        const utc = this.#now(), elapsed = process.hrtime.bigint() - mono, boot = lifecycle.dispatchClock();
        check(!done && !controller.signal.aborted && Number.isSafeInteger(utc) && utc >= utcLast && utc < until &&
          elapsed >= 0n && mono + elapsed < hrUntil && boot.bootId === clock.bootId &&
          BigInt(boot.monotonicNs) >= BigInt(clock.monotonicNs) && BigInt(boot.monotonicNs) < bootEnd &&
          BigInt(boot.monotonicNs) < BigInt(clock.monotonicNs) + (hrUntil - mono) && parseUtc(boot.utc) < until);
        utcLast = utc;
      };
      this.#work = timeCurrent; timeCurrent(); this.#readJournal();
      let journal = session.journal.finiteSnapshot(session); const ledger = session.ledger.verifiedProjection().head;
      const current = () => { timeCurrent(); this.#owned(); timeCurrent();
        // Clock callables run before the last owned head checks. Finish without another injected callback.
        check(equal(state, lifecycle.snapshot()) && equal(ledger, session.ledger.verifiedProjection().head) && equal(journal, session.journal.finiteSnapshot(session)));
        session.store.assertCurrent(session, state); check(process.hrtime.bigint() < hrUntil); };
      const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("finite-outcomes:verification-failed")), { once: true }));
      void aborted.catch(() => {}); external?.addEventListener("abort", abort, { once: true }); if (external?.aborted) abort();
      const arm = () => { current(); if (timer) clearTimeout(timer);
        const acquisitionEnd = BigInt(clock.monotonicNs) + (hrUntil - mono);
        const bootRemaining = Number((bootEnd < acquisitionEnd ? bootEnd : acquisitionEnd) - BigInt(lifecycle.dispatchClock().monotonicNs)) / 1000000;
        timer = setTimeout(abort, Math.max(1, Math.min(until - this.#now(), Number(hrUntil - process.hrtime.bigint()) / 1000000, bootRemaining)));
      };
      const retainWindow = <T extends { notAfterUtcMs: number; notAfterMonotonicNs: string }>(value: T): T => {
        until = Math.min(until, value.notAfterUtcMs);
        for (const bound of [BigInt(value.notAfterMonotonicNs), mono + BigInt(until - started) * 1000000n]) if (bound < hrUntil) hrUntil = bound;
        arm(); return value;
      };
      arm();
      const acquire = async () => {
        await this.#loadIndices(); current(); const inventory = await this.#finalInventory(current); current();
        const [base, hl] = await Promise.all([
          readFinalBaseFlat({ rpc: this.#o.rpc, policy: this.#basePolicy!.funding, receiptFloors: inventory.baseFloors,
            notAfterUtcMs: until, signal: controller.signal, current, now: this.#now }).then(retainWindow),
          this.#accounts!.observe({ notAfterUtcMs: until, signal: controller.signal }).then(retainWindow),
        ]); current(); validateRetainedHlAccount(hl, this.#accounts!.policy);
        check(hl.facts.initial.assetPositions.length === 0 && hl.facts.closing.assetPositions.length === 0 && hl.facts.standingOrders === 0 &&
          hl.facts.initial.time >= inventory.hlNotBeforeUtcMs && hl.facts.closing.time >= inventory.hlNotBeforeUtcMs && hl.startedAtUtcMs >= inventory.hlReadNotBeforeUtcMs);
        until = Math.min(until, base.notAfterUtcMs, hl.notAfterUtcMs); current();
        const value: FinalSources = frozen({ schemaVersion: 1, kind: "finite-final-flat-sources.v1", manifestSha256: this.#o.manifest.sha256, stageId: this.#manifest.stageId,
          writer: session.writer(), acquisitionClock: clock, notAfterBootMonotonicNs: String(bootEnd < BigInt(clock.monotonicNs) + (hrUntil - mono) ? bootEnd : BigInt(clock.monotonicNs) + (hrUntil - mono)),
          lifecycle: state, journalBefore: journal, ledgerBefore: ledger, inventory, base, hl,
          startedAtUtcMs: started, completedAtUtcMs: this.#now(), notAfterUtcMs: until, startedAtMonotonicNs: String(mono),
          completedAtMonotonicNs: String(process.hrtime.bigint()), notAfterMonotonicNs: String(hrUntil) });
        current(); return value;
      };
      const value = await Promise.race([acquire(), aborted]); current();
      const names = readdirSync(this.#o.evidenceDirectory).filter(n => n.startsWith("finite-final-flat-"));
      const outer = { schemaVersion: 1, kind: value.kind, valueJson: JSON.stringify(value) };
      const bytes = jsonLine(outer); this.#room(bytes.length); check(bytes.length <= MAX_ARTIFACT);
      check(names.length < 64 && names.reduce((n, name) => n + Number(lstatSync(join(this.#o.evidenceDirectory, name)).size), 0) + bytes.length <= 16 << 20);
      const sha256 = byteHash(bytes), id = `finite-final-flat-${sha256}`, ref = frozen({ path: join(this.#o.evidenceDirectory, id + ".json"), sha256, kind: value.kind });
      publishJson(this.#o.evidenceDirectory, id + ".json", outer, true, current); check(this.#artifact(ref).equals(bytes)); current();
      const before = journal; session.journal.append(id, value.kind, "indexed", { artifact: ref });
      this.#readJournal(); journal = session.journal.finiteSnapshot(session);
      const last = this.#rows.at(-1)!; check(journal.seq === before.seq + 1 && last.id === id && last.kind === value.kind && last.step === "indexed" && equal(last.data, { artifact: ref }));
      this.#prefix({ seq: before.seq, prefixSha256: before.floor.sha256 }); current();
      this.#loadFinalIndices(); current();
      this.#finalSources.set(sha256, frozen({ ref, value, seq: journal.seq, journal, ledger, steps: [] })); return ref;
    } catch { return fail(); }
    finally { done = true; this.#work = undefined; this.#busy = false; abort(); if (timer) clearTimeout(timer); external?.removeEventListener("abort", abort); }
  }
  /** Close groups without direct allocation release, then release only untouched closed parent residuals.
   * Bound-child costs/liabilities remain. This report is not a final proof or permission to advance. */
  async closeFinalAccounting(source: Artifact, input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<FiniteFinalAccountingReport> {
    check(!this.#busy); this.#busy = true;
    try {
      this.#owned(); const captured = this.#finalSources.get(source.sha256);
      check(captured && equal(captured.ref, source) && this.#finalLifecycle);
      const c = captured!, session = this.#session!, lifecycle = this.#finalLifecycle!, value = c.value;
      const requested = input.notAfterUtcMs, signal = input.signal;
      check(Number.isSafeInteger(requested) && (!signal || signal instanceof AbortSignal));
      let journal = c.journal, ledger = c.ledger, steps = c.steps, latestUtc = Math.max(value.completedAtUtcMs, ...c.steps.map(s => parseUtc(s.event.at)));
      const until = Math.min(requested, value.notAfterUtcMs, value.base.notAfterUtcMs, value.hl.notAfterUtcMs);
      let hrUntil = [value.notAfterMonotonicNs, value.base.notAfterMonotonicNs, value.hl.notAfterMonotonicNs].map(BigInt).reduce((a, b) => a < b ? a : b);
      const timeCurrent = () => {
        const hr = process.hrtime.bigint(), utc = this.#now(), boot = lifecycle.dispatchClock();
        check(!signal?.aborted && Number.isSafeInteger(utc) && utc >= latestUtc && utc < until &&
          hr >= BigInt(value.completedAtMonotonicNs) && hr < hrUntil && boot.bootId === value.acquisitionClock.bootId &&
          BigInt(boot.monotonicNs) >= BigInt(value.acquisitionClock.monotonicNs) && BigInt(boot.monotonicNs) < BigInt(value.notAfterBootMonotonicNs) && parseUtc(boot.utc) < until);
        // Sample before the callback; a slow or mutating clock cannot extend either original bound.
        for (const bound of [hr + BigInt(value.notAfterBootMonotonicNs) - BigInt(boot.monotonicNs), hr + BigInt(until - utc) * 1000000n]) if (bound < hrUntil) hrUntil = bound;
        latestUtc = utc; check(process.hrtime.bigint() < hrUntil);
      };
      this.#work = timeCurrent;
      const current = () => {
        timeCurrent(); this.#owned(); timeCurrent();
        check(equal(value.writer, session.writer()) && equal(value.lifecycle, lifecycle.snapshot()) &&
          equal(ledger, session.ledger.verifiedProjection().head) && equal(journal, session.journal.finiteSnapshot(session)));
        session.store.assertCurrent(session, value.lifecycle); check(process.hrtime.bigint() < hrUntil);
      };
      current(); const initial = session.ledger.verifiedProjection().projection, stage = initial.stages[0]!;
      check(stage.stopped && !stage.closed && ["close-recover", "fresh-proof"].includes(value.lifecycle.state.phase));
      this.#readJournal(); this.#loadFinalIndices(); current();
      const advance = (event: BudgetLedgerEvent, artifact: Artifact | null) => {
        check(event.eventSeq === ledger.eventSeq + 1 && event.previousEventSha256 === ledger.eventSha256 &&
          event.journalAnchor.seq === journal.seq && event.journalAnchor.prefixSha256 === journal.floor.sha256);
        ledger = { eventSeq: event.eventSeq, eventSha256: event.eventSha256 }; current();
        steps = [...steps, frozen({ journal, ledger, artifact, event })]; check(steps.length <= 512);
        this.#finalSources.set(source.sha256, frozen({ ...c, journal, ledger, steps }));
      };
      const append = (payload: AccountingPayload, subject: FinalAccounting["subject"]) => {
        current(); const record: FinalAccounting = frozen({ schemaVersion: 1, kind: ACCOUNTING_KIND, manifestSha256: this.#o.manifest.sha256,
          stageId: this.#manifest.stageId, source: c.ref, journalBefore: journal, ledgerBefore: ledger, payload, subject,
          capture: { lifecycle: value.lifecycle, notAfterUtcMs: value.notAfterUtcMs, notAfterMonotonicNs: value.notAfterMonotonicNs, notAfterBootMonotonicNs: value.notAfterBootMonotonicNs } });
        const outer = { schemaVersion: 1, kind: ACCOUNTING_KIND, valueJson: JSON.stringify(record) }, bytes = jsonLine(outer);
        this.#room(bytes.length); check(bytes.length <= MAX_ARTIFACT && this.#accountingHistory.size < 512);
        const names = readdirSync(this.#o.evidenceDirectory).filter(n => n.startsWith("finite-final-accounting-"));
        check(names.length < 1024 && names.reduce((n, name) => n + Number(lstatSync(join(this.#o.evidenceDirectory, name)).size), 0) + bytes.length <= 16 << 20);
        const sha256 = byteHash(bytes), id = `finite-final-accounting-${sha256}`, ref = frozen({ path: join(this.#o.evidenceDirectory, id + ".json"), sha256, kind: ACCOUNTING_KIND });
        publishJson(this.#o.evidenceDirectory, id + ".json", outer, true, current); check(this.#artifact(ref).equals(bytes)); current();
        const before = journal; session.journal.append(id, ACCOUNTING_KIND, "indexed", { artifact: ref });
        this.#readJournal(); journal = session.journal.finiteSnapshot(session); const row = this.#rows.at(-1)!;
        check(journal.seq === before.seq + 1 && row.id === id && row.kind === ACCOUNTING_KIND && row.step === "indexed" && equal(row.data, { artifact: ref }));
        this.#prefix({ seq: before.seq, prefixSha256: before.floor.sha256 }); this.#loadFinalIndices(); current();
        const at = new Date(this.#now()).toISOString(), anchor = { seq: journal.seq, prefixSha256: journal.floor.sha256, observedAt: at }; current();
        const event = session.ledger.append({ ...payload, proof: ref }, at, anchor); advance(event, ref);
      };
      const ids = [...new Set(initial.events.flatMap(e => (e.payload.type === "group-reserved" || e.payload.type === "cleanup-reserve-converted") &&
        e.payload.group.stageId === this.#manifest.stageId ? [e.payload.group.groupId] : []))]; check(ids.length <= 256);
      for (const groupId of ids) {
        current(); const p = session.ledger.verifiedProjection().projection;
        if (p.events.some(e => e.payload.type === "group-closed" && e.payload.groupId === groupId)) continue;
        const group = p.record!.groups.find(g => g.groupId === groupId); check(group);
        const retained = p.record!.reservations.filter(r => r.groupId === groupId && r.releaseProof === null &&
          (r.outstandingUsd === null || usd(r.outstandingUsd) > 0n || r.actionOutcome === "pending" || r.status === "key-bound")).map(r => r.reservationId).sort();
        append({ type: "group-closed", groupId, releasedUnboundAllocationIds: [], retainedReservationIds: retained }, { operation: "group-close", group: group! });
      }
      for (const groupId of ids) {
        current(); const p = session.ledger.verifiedProjection().projection;
        check(p.events.some(e => e.payload.type === "group-closed" && e.payload.groupId === groupId));
        const parents = p.record!.reservations.filter(r => r.groupId === groupId && r.reservationId === `allocation-${digest([groupId, r.allocationId])}` && r.releaseProof === null);
        for (const parent of parents) {
          current(); this.#parentFacts(parent);
          if (usd(parent.outstandingUsd!) === 0n && parent.nativeLiabilities.every(n => n.ceilingUnits === "0")) continue;
          append({ type: "reservation-released", reservationId: parent.reservationId, signedKey: null, reason: "never-bound-never-submitted",
            retainedCostUsd: "0", releasedUnusedUsd: parent.outstandingUsd!, finalCostIds: [] }, { operation: "parent-release", parent });
        }
      }
      current(); const p = session.ledger.verifiedProjection().projection, last = p.events.at(-1)!;
      if (last.journalAnchor.seq !== journal.seq || last.journalAnchor.prefixSha256 !== journal.floor.sha256) {
        // Metadata only: public phase is the coarse cleanup category, not a lifecycle transition.
        const at = new Date(this.#now()).toISOString(), anchor = { seq: journal.seq, prefixSha256: journal.floor.sha256, observedAt: at }; current();
        advance(session.ledger.append({ type: "stop-latched", campaignId: this.#manifest.campaignId, stageId: this.#manifest.stageId,
          phase: "close-recover", reasonCodes: ["final-proof-boundary"], anchor }, at, anchor), null);
      }
      current(); const final = session.ledger.verifiedProjection().projection;
      const result: FiniteFinalAccountingReport = { schemaVersion: 1, kind: "finite-final-accounting-report.v1", source: c.ref, journal, ledger,
        closedGroupIds: steps.flatMap(s => s.event.payload.type === "group-closed" ? [s.event.payload.groupId] : []),
        releasedParentIds: steps.flatMap(s => s.event.payload.type === "reservation-released" ? [s.event.payload.reservationId] : []),
        retainedReservations: final.record!.reservations.filter(r => r.releaseProof === null) };
      const report = frozen(structuredClone(result)); current(); return report;
    } catch { return fail(); }
    finally { this.#work = undefined; this.#busy = false; }
  }
  /** Read-only accounting diagnosis under the original source window. This report is never completion authority. */
  classifyFinalAccounting(source: Artifact): FiniteFinalAccountingClassification {
    check(!this.#busy); this.#busy = true;
    try {
      this.#owned(); const c = this.#finalSources.get(source.sha256); check(c && equal(c.ref, source));
      const current = this.#classificationCurrent(c!); current();
      const report = frozen(this.#classify(c!, current)); current(); return report;
    } catch { return fail(); }
    finally { this.#work = undefined; this.#busy = false; }
  }
  /** Flat/accounting completion only. The experiment's duration, behavior and PASS gate are separate. */
  finalProof(source: Artifact): Proof {
    check(!this.#busy); this.#busy = true;
    try {
      this.#owned(); const c = this.#finalSources.get(source.sha256); check(c && equal(c.ref, source) && c.value.lifecycle.state.phase === "fresh-proof");
      const current = this.#classificationCurrent(c!); current();
      const classification = frozen(this.#classify(c!, current)); check(classification.executionCostsReconciled); current();
      const v = c!.value, iso = (ms: number) => new Date(ms).toISOString();
      const floors = v.inventory.baseFloors; check(floors.length > 0);
      const floor = floors.reduce((a, b) => BigInt(a.number) > BigInt(b.number) ? a : b);
      const distinct = (refs: Artifact[]) => [...new Map(refs.map(ref => [ref.sha256, ref])).values()];
      const sealedAt = current();
      const proof: Proof = frozen(structuredClone({ status: "flat", observedAt: iso(sealedAt), journal: classification.journal,
        base: { status: "known", observedAt: iso(v.base.completedAtUtcMs), source, reasonCodes: [], state: {
          blockNumber: v.base.block.number, blockHash: v.base.block.hash, suppliedCollateralUnits: v.base.suppliedCollateralUnits,
          walletCollateralUnits: v.base.walletCollateralUnits, collateralDecimals: v.base.collateralDecimals, debtUnits: v.base.debtUnits, debtDecimals: v.base.debtDecimals } },
        hl: { status: "known", observedAt: iso(v.hl.completedAtUtcMs), source, reasonCodes: [], state: {
          sourceObservedAt: iso(v.hl.facts.closing.time), coin: this.#manifest.identity.hedgeCoin, signedPositionCoins: "0", openOrderIds: [],
          positionMarginUsd: "0", freeCashUsd: v.hl.facts.closing.withdrawable } },
        unsettledActionKeys: [], unknownActionKeys: [], openBridgeIds: [], pendingArrivalIds: [], protection: null,
        inclusionFloors: { baseBlockNumber: floor.number, baseBlockHash: floor.hash, hlNotBefore: iso(v.inventory.hlNotBeforeUtcMs),
          lastExecutionEvidence: distinct(v.inventory.entries.map(e => e.outcome)) },
        evidence: distinct([source, ...c!.steps.flatMap(s => s.artifact ? [s.artifact] : [])]) } satisfies Proof));
      const receipt = frozen({ proofSha256: digest(proof), accountingReconciled: true,
        validUntil: iso(Math.min(v.notAfterUtcMs, v.base.notAfterUtcMs, v.hl.notAfterUtcMs, parseUtc(v.lifecycle.state.window.cleanupDeadlineAt!))) });
      const store = this.#session!.store.finiteSnapshot(this.#session!); current();
      const captured = frozen({ source: c!, proof, receipt, classification, store });
      const previous = this.#flatProofs.get(receipt.proofSha256);
      check(!previous || previous.source === c && equal(previous.proof, proof) && equal(previous.receipt, receipt) && equal(previous.classification, classification) && equal(previous.store, store)); check(previous || this.#flatProofs.size < 64);
      if (!previous) this.#flatProofs.set(receipt.proofSha256, captured);
      this.#flatProofCurrent(previous ?? captured); return proof;
    } catch { return fail(); } finally { this.#busy = false; this.#work = undefined; }
  }
  #flatProofCurrent(c: LiveFlatProof): void {
    check(c.classification.executionCostsReconciled && equal(c.proof.journal, c.classification.journal));
    // The original source object/head is immutable; no digest can be rebound after another accounting write.
    check(this.#finalSources.get(c.source.ref.sha256) === c.source);
    this.#classificationCurrent(c.source, c)();
  }
  #proofLifecycle(c: LiveFlatProof): void {
    const session = this.#session!, lifecycle = this.#finalLifecycle!, original = c.source.value.lifecycle;
    const snap = lifecycle.snapshot(); session.store.assertCurrent(session, snap);
    const store = session.store.finiteSnapshot(session);
    if (equal(snap, original)) { check(equal(store, c.store)); return; }
    check(original.state.phase === "fresh-proof" && snap.state.phase === "complete" &&
      snap.receipt.revision === original.receipt.revision + 1 && equal(snap.state.window.cleanupEndAnchor, c.proof.journal));
    const normalized = structuredClone(snap.state), before = original.state;
    normalized.phase = before.phase; normalized.updatedAt = before.updatedAt;
    normalized.window.lastObservedUtc = before.window.lastObservedUtc; normalized.window.lastMonotonicNs = before.window.lastMonotonicNs;
    normalized.window.cleanupEndAnchor = before.window.cleanupEndAnchor; check(equal(normalized, before));
    // Owned replay already checks the full commit chain; this check binds the sole allowed successor to THIS proof.
    const raw = readExactFile(join(session.paths().lifecycle, "events.ndjson"), MAX_HISTORY);
    check(raw.length === store.floor.bytes && byteHash(raw) === store.floor.sha256 &&
      byteHash(raw.subarray(0, c.store.floor.bytes)) === c.store.floor.sha256);
    const suffix = raw.subarray(c.store.floor.bytes).toString("utf8").split("\n"); check(suffix.length === 2 && suffix[1] === "");
    const record = JSON.parse(suffix[0]!); check(equal(record.control, snap.state) && equal(record.receipt, snap.receipt) &&
      record.previousCommitSha256 === c.store.witness!.commitSha256 && record.previousStateSha256 === original.receipt.sha256 &&
      record.commitSha256 === store.witness!.commitSha256 && equal(record.ledgerPrefix, c.source.ledger) &&
      record.event.operation === "cleanup" && record.event.previousPhase === "fresh-proof" && record.event.phase === "complete" &&
      record.event.evidenceSha256 === c.receipt.proofSha256);
  }
  #classificationCurrent(c: LiveFinalSource, proof?: LiveFlatProof): () => number {
    const session = this.#session!, lifecycle = this.#finalLifecycle!, v = c.value;
    check(lifecycle && ["close-recover", "fresh-proof"].includes(v.lifecycle.state.phase));
    const latest = Math.max(v.completedAtUtcMs, ...c.steps.map(s => parseUtc(s.event.at)));
    const until = Math.min(v.notAfterUtcMs, v.base.notAfterUtcMs, v.hl.notAfterUtcMs);
    let hrUntil = [v.notAfterMonotonicNs, v.base.notAfterMonotonicNs, v.hl.notAfterMonotonicNs].map(BigInt).reduce((a, b) => a < b ? a : b), lastUtc = latest;
    this.#work = () => check(process.hrtime.bigint() < hrUntil);
    const timeCurrent = () => {
      const hr = process.hrtime.bigint(), utc = this.#now(), boot = genuineEvidenceClock.call(lifecycle);
      check(Number.isSafeInteger(utc) && utc >= lastUtc && utc < until && hr >= BigInt(v.completedAtMonotonicNs) &&
        boot.bootId === v.acquisitionClock.bootId && BigInt(boot.monotonicNs) >= BigInt(v.acquisitionClock.monotonicNs) &&
        BigInt(boot.monotonicNs) < BigInt(v.notAfterBootMonotonicNs) && parseUtc(boot.utc) >= latest && parseUtc(boot.utc) < until);
      lastUtc = utc;
      for (const bound of [hr + BigInt(v.notAfterBootMonotonicNs) - BigInt(boot.monotonicNs), hr + BigInt(until - utc) * 1000000n]) if (bound < hrUntil) hrUntil = bound;
      check(process.hrtime.bigint() < hrUntil); return utc;
    };
    return () => {
      timeCurrent();
      // Replay may invoke evidence callbacks. Recheck clocks afterward, before the final resource seal.
      check(equal(c.ledger, session.ledger.verifiedProjection().head));
      if (proof) this.#proofLifecycle(proof);
      const snapshot = lifecycle.snapshot(); check(proof || equal(v.lifecycle, snapshot));
      const utc = timeCurrent();
      this.#owned(); check(equal(v.writer, session.writer()));
      session.ledger.assertCurrentHead(session, c.ledger);
      check(equal(c.journal, session.journal.finiteSnapshot(session)) && equal(snapshot, lifecycle.snapshot()));
      session.store.assertCurrent(session, snapshot); check(process.hrtime.bigint() < hrUntil); return utc;
    };
  }
  #classify(c: LiveFinalSource, current: () => void): FiniteFinalAccountingClassification {
    const p = this.#session!.ledger.verifiedProjection().projection, record = p.record!, snapshot = record.snapshot, events = p.events;
    const gaps = new Set<string>(), entries: FiniteFinalAccountingClassification["entries"] = [], known = new Set<string>(), bounded: string[] = [];
    const gap = (reason: string) => gaps.add(reason);
    check(p.stages.length === 1 && p.stages[0]!.stopped && !p.stages[0]!.closed && p.stages[0]!.stageId === this.#manifest.stageId &&
      record.campaignId === this.#manifest.campaignId && equal(record.identity, this.#manifest.identity) &&
      record.totalCapUsd === this.#manifest.budget.totalCapUsd && record.campaignCapUsd === this.#manifest.budget.campaignCapUsd && record.historicalFloorUsd === this.#manifest.budget.historicalFloorUsd);
    if (snapshot.sourceJournal.seq !== c.journal.seq || snapshot.sourceJournal.prefixSha256 !== c.journal.floor.sha256) gap("accounting-boundary-unrecorded");
    if (p.violations.length || usd(snapshot.totalCommittedUsd) > usd(record.totalCapUsd) || usd(snapshot.campaignCommittedUsd) > usd(record.campaignCapUsd)) gap("accounting-budget-violation");
    if (!["complete", "estimated-conservative"].includes(snapshot.accountingStatus) || snapshot.unboundedReservationIds.length) gap("accounting-incomplete");
    // A valid equity loss cross-check needs a separate source owner; unavailable remains honestly conservative.
    if (snapshot.lossCrossCheckStatus !== "unavailable") gap("loss-cross-check-source-unproved");
    const groups = events.flatMap(e => e.payload.type === "group-reserved" || e.payload.type === "cleanup-reserve-converted" ? [e.payload.group] : []);
    for (const group of groups) {
      current(); if (!events.some(e => e.payload.type === "group-closed" && e.payload.groupId === group.groupId)) gap("group-still-open");
    }
    for (const r of record.reservations) {
      current();
      if (r.signedKey === null && r.releaseProof === null) {
        this.#parentFacts(r);
        if (r.outstandingUsd !== "0" || r.nativeLiabilities.some(n => n.ceilingUnits !== "0")) gap("unused-parent-still-reserved");
      } else if (r.signedKey && !["applied", "not-applied"].includes(r.actionOutcome)) gap("child-effect-unresolved");
    }
    const bindings = events.filter((e): e is Binding => e.payload.type === "allocation-bound");
    check(bindings.length === c.value.inventory.entries.length);
    for (const binding of bindings) {
      current(); const b = binding.payload, observations = [...this.#captured.values()].filter(x => x.value.bindingEventSeq === binding.eventSeq);
      const item = c.value.inventory.entries.find(i => observations.some(o => equal(o.ref, i.outcome)));
      check(item); const final = this.#captured.get(item!.outcome.sha256)!;
      check(final && final.prepared.intentSeq === item!.intentSeq && this.#terminal(final));
      const childGaps = new Set<string>(), costs = new Map<string, Omit<VerifiedCost, "externalCostId">>();
      for (const o of observations) {
        this.#work?.(); const risk = this.#risk(binding, o.calculation, o.value.observation, events); if (risk) childGaps.add(risk);
        for (const cost of o.calculation.components) {
          const id = this.#costId(cost), { externalCostId: _external, ...facts } = cost, previous = costs.get(id);
          if (previous && !same(previous, facts)) childGaps.add("execution-cost-conflict"); else costs.set(id, facts);
        }
      }
      const booked = events.flatMap(e => e.payload.type === "cost-recognized" && e.payload.reservationId === b.reservationId ? [e.payload.cost] : []);
      for (const [id, facts] of costs) {
        known.add(id); const matching = booked.filter(x => x.costId === id);
        if (!matching.length) childGaps.add("known-execution-cost-unbooked");
        for (const cost of matching) {
          const { costId: _id, reservationId, groupId, allocationId, evidence: _evidence, ...actual } = cost;
          if (reservationId !== b.reservationId || groupId !== b.groupId || allocationId !== b.allocationId || !same(actual, facts)) childGaps.add("execution-cost-conflict");
        }
      }
      if (booked.some(x => !costs.has(x.costId))) childGaps.add("booked-cost-source-unproved");
      // Older partial observations may be superseded only by a consistent complete actual-cost source.
      const complete = observations.filter(o => o.calculation.coverage === "complete");
      if (!complete.length) childGaps.add(final.value.observation.kind === "hl-setup-observation.v1" ? "setup-cost-coverage-unproved" : "actual-execution-cost-coverage-incomplete");
      const prepared = final.prepared, v = prepared.value, group = groups.find(g => g.groupId === b.groupId), allocation = group?.allocations.find(a => a.allocationId === b.allocationId);
      check(group && allocation && prepared.groupId === b.groupId && prepared.allocationId === b.allocationId && same(this.#budgetKey(prepared), b.signedKey));
      let economic = 0n;
      if (prepared.request.kind === "prepared-evm-request.v1") {
        check(this.#basePolicy && prepared.key.kind === "baseTx");
        const admission = decodeExecutionJson<GroupAdmissionRequest>(v.admissionJson), rows = this.#rows.filter(e => e.id === prepared.request.origin.episode && e.seq <= prepared.intentSeq).map(e => episodeEntrySchema.parse(e));
        check(admission.episode.configHash === this.#manifest.build.configSha256 && admission.episode.configHash === configHash(admission.episode.config));
        if (!prepared.cleanup) checkPreparedPlan(prepared.request, admission, rows, prepared.key as Extract<EngineKey, { kind: "baseTx" }>);
        const cfg = admission.episode.config as Config;
        checkPreparedBaseEnvelope(v, { policy: this.#basePolicy!, nativePolicy: this.#o.nativePolicy, caps: this.#groupPolicy, allocation: allocation!, groupExpiresAt: group!.expiresAt,
          ...(prepared.cleanup && { cleanup: cfg.execution }) });
        check(v.ceilingUsd === b.ceilingUsd && same(v.nativeLiabilities, b.nativeLiabilities) && v.executor.blockHash === v.funding.block.hash &&
          v.executor.codeHash === this.#basePolicy!.executorCodeHash && v.executor.owner.toLowerCase() === this.#basePolicy!.funding.owner.toLowerCase() &&
          v.executor.morpho.toLowerCase() === MORPHO_BLUE.toLowerCase() && same(v.executor.routers, this.#basePolicy!.routers));
        economic = this.#terminal(final) === "not-applied" ? 0n : usd(v.economicUsd);
        let strictComplete = false;
        for (const o of complete) if (o.value.observation.kind === "base-receipt-cost.v1") {
          if (Object.hasOwn(o.value.observation, "verification")) {
            try { validateRetainedBaseReceiptCost(prepared.request, prepared.key as Extract<EngineKey, { kind: "baseTx" }>, o.value.observation, this.#o.nativePolicy, 1); strictComplete = true; }
            catch { childGaps.add("actual-base-receipt-consistency-unproved"); }
          }
          const receipt = o.value.observation.receipt!;
          if (BigInt(receipt.totalWei!) > BigInt(b.nativeLiabilities[0]!.ceilingUnits)) childGaps.add("execution-native-ceiling-overrun");
        }
        if (complete.length && !strictComplete) childGaps.add("actual-base-receipt-verification-unavailable");
      } else {
        this.#hlPreparedSources(v, prepared.seq);
        check(b.nativeLiabilities.length === 0 && b.ceilingUsd === v.cost.ceilingUsd && v.notAfterUtcMs <= prepared.request.expiresAfter);
      }
      const charged = [...costs.values()].reduce((sum, cost) => sum + usd(cost.chargedUsd), 0n);
      if (charged + economic > usd(b.ceilingUsd)) childGaps.add("execution-cost-and-economic-bound-overrun");
      const r = record.reservations.find(r => r.reservationId === b.reservationId);
      if (r && r.releaseProof === null && !childGaps.size) bounded.push(r.reservationId);
      childGaps.forEach(reason => gap(reason)); entries.push({ reservationId: b.reservationId, gaps: [...childGaps].sort(), knownCostIds: [...costs.keys()].sort() });
    }
    if (events.some(e => e.payload.type === "cost-recognized" && !known.has(e.payload.cost.costId))) gap("booked-cost-source-unproved");
    current(); return { schemaVersion: 1, kind: "finite-final-accounting-classification.v1", source: c.ref, journal: snapshot.sourceJournal, ledger: c.ledger,
      executionCostsReconciled: gaps.size === 0, gaps: [...gaps].sort(), knownCostIds: [...known].sort(), boundedCostOnlyReservationIds: bounded.sort(), entries };
  }
  #parentFacts(parent: Reservation): ReservationProof {
    const id = `allocation-${digest([parent.groupId, parent.allocationId])}`;
    check(parent.reservationId === id && parent.economicCostIdentity === id && parent.stageId === this.#manifest.stageId &&
      parent.signedKey === null && parent.bindingEventSeq === null && parent.journalIntentAnchor === null && parent.releaseProof === null &&
      parent.actionOutcome === "never-submitted" && parent.recognizedCostUsd === "0" && parent.ceilingUsd !== null && parent.outstandingUsd !== null &&
      usd(parent.ceilingUsd!) === usd(parent.outstandingUsd!) && parent.nativeLiabilities.every(n => BigInt(n.recognizedUnits) === 0n));
    return { reservationId: id, economicCostIdentity: id, signedKey: null, outcome: "never-submitted", costIds: [], recognizedUsd: "0",
      releasedUnusedUsd: parent.outstandingUsd!, nativeUnused: parent.nativeLiabilities.map(n => ({ chainId: n.chainId, network: n.network, asset: n.asset, decimals: n.decimals, units: n.ceilingUnits })) };
  }
  #artifact(ref: Artifact): Buffer {
    this.#work?.(); const b = readExactFile(ref.path, MAX_ARTIFACT); check(byteHash(b) === ref.sha256);
    const old = this.#pins.get(ref.path); check(!old || equal(old, ref)); check(this.#pins.size < 4096 || old);
    const previousSize = this.#pinSizes.get(ref.path) ?? 0;
    check(this.#pinnedBytes - previousSize + b.length <= 32 << 20);
    this.#pinnedBytes += b.length - previousSize; this.#pinSizes.set(ref.path, b.length);
    this.#pins.set(ref.path, frozen(structuredClone(ref))); return b;
  }
  #stable(checkWork = true) {
    canonicalDirectory(this.#o.evidenceDirectory); const st = lstatSync(this.#o.evidenceDirectory, { bigint: true });
    check(equal(physical(st), this.#directory) && st.uid === BigInt(process.getuid!()) && (st.mode & 0o7777n) === 0o700n);
    let bytes = 0; for (const ref of this.#pins.values()) { if (checkWork) this.#work?.(); const b = readExactFile(ref.path, MAX_ARTIFACT); check(byteHash(b) === ref.sha256); bytes += b.length; check(bytes <= 32 << 20); }
    if (this.#floor) fileFloor(this.#o.journalPath, MAX_HISTORY, this.#floor);
  }
  #owned() { check(this.#session); this.#session!.assertOwnership(); this.#stable(); }
  #readJournal() {
    this.#stable(); const raw = readExactFile(this.#o.journalPath, MAX_HISTORY); check(raw.length === 0 || raw.at(-1) === 10);
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\n").slice(0, -1); check(lines.length < 500000);
    const rows = lines.map((line, i) => { check(Buffer.byteLength(line) <= MAX_ARTIFACT); const r = JSON.parse(line) as JournalEntry;
      check(r.seq === i + 1 && typeof r.id === "string" && typeof r.kind === "string" && typeof r.step === "string" && r.data && Number.isFinite(Date.parse(r.at))); return r; });
    this.#floor = fileFloor(this.#o.journalPath, MAX_HISTORY); check(this.#floor.bytes === raw.length && this.#floor.sha256 === byteHash(raw));
    this.#rows = rows; this.#raw = raw;
  }
  #prefix(anchor: Pick<Anchor, "seq" | "prefixSha256">) {
    check(Number.isSafeInteger(anchor.seq) && anchor.seq >= 0 && anchor.seq <= this.#rows.length);
    let end = 0; for (let n = 0; n < anchor.seq; n++) end = this.#raw.indexOf(10, end) + 1;
    check(byteHash(this.#raw.subarray(0, end)) === anchor.prefixSha256);
  }
  async #prepared(ref: Artifact): Promise<Prepared> {
    this.#work?.(); const cached = this.#preparedCache.get(ref.sha256); if (cached) { check(equal(cached.ref, ref)); return cached; }
    check(this.#preparedCache.size < 256);
    const base = ref.kind === "finite-prepared-base.v1", hl = ref.kind === "finite-hl-prepared.v1"; check(base || hl);
    const id = base ? `prepared-${ref.sha256}` : `finite-hl-${ref.sha256}`;
    const rows = this.#rows.filter(e => e.id === id); check(rows.length === 1);
    const row = rows[0]!; check(row.kind === (base ? "finite-prepared-base" : ref.kind) && row.step === (base ? "prepared" : "indexed") &&
      equal(row.data.artifact, ref) && ref.path === join(this.#o.evidenceDirectory, id + ".json"));
    let v = JSON.parse(this.#artifact(ref).toString("utf8"));
    if (hl) { check(v.schemaVersion === 1 && v.kind === ref.kind && equal(v.policy, this.#groupPolicy.preparedHlPolicyArtifact) && typeof v.valueJson === "string"); v = decodeExecutionJson<any>(v.valueJson); }
    check(equal(v.policy, base ? this.#groupPolicy.preparedEvmPolicyArtifact : this.#groupPolicy.preparedHlPolicyArtifact));
    const r = v.request as PreparedEvmRequest | PreparedHlRequest, { requestSha256, ...body } = r; check(configHash(body) === requestSha256);
    const intents = this.#rows.filter(e => e.id === r.origin.episode).map(e => episodeEntrySchema.parse(e)).filter(e =>
      e.phase === "intent" && e.index === r.origin.step && e.data.attempt === r.origin.attempt &&
      (base ? e.data.key.kind === "baseTx" && e.data.key.nonce === r.nonce : "signed" in e.data.key && e.data.key.signed?.nonce === r.nonce));
    check(intents.length === 1); const intent = intents[0]!; if (intent.phase !== "intent") return fail(); const key = intent.data.key;
    check(row.seq < intent.seq);
    if (r.kind === "prepared-evm-request.v1") {
      check(base && key.kind === "baseTx" && r.chainId === 8453 && r.account.toLowerCase() === this.#manifest.identity.evmAccount.toLowerCase());
      if (key.kind !== "baseTx") return fail(); const tx = parseTransaction(key.raw as TransactionSerialized), { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = tx;
      check(keccak256(key.raw) === key.hash && key.nonce === r.nonce && key.deadline === r.deadline && (key.cancelOf ?? null) === r.cancelOf &&
        serializeTransaction(unsigned) === preparedEvmEncoding(r).unsigned && (await recoverTransactionAddress({ serializedTransaction: key.raw as TransactionSerialized })).toLowerCase() === r.account.toLowerCase());
    } else {
      check(hl && this.#hlPolicy && ["hlOrder", "hlMargin", "hlLeverage"].includes(key.kind) && "signed" in key && key.signed);
      if ((key.kind !== "hlOrder" && key.kind !== "hlMargin" && key.kind !== "hlLeverage") || !key.signed || !this.#hlPolicy) return fail();
      checkPreparedHlRequest(r, this.#hlPolicy); check(JSON.stringify(r.action) === JSON.stringify(key.signed.action) && r.nonce === key.signed.nonce && r.expiresAfter === key.signed.expiresAfter &&
        (key.kind !== "hlOrder" || r.expiresAfter === key.expiresAfter) &&
        await ownerSigned(key, { network: r.network, account: r.account.toLowerCase() as `0x${string}`, signer: r.account.toLowerCase() as `0x${string}` }));
    }
    const cleanup = v.cleanup === undefined ? undefined : this.#cleanupPrepared(v, row.seq, intent.seq, key);
    const setup = key.kind === "hlMargin" || key.kind === "hlLeverage" ? this.#setupPrepared(v, row.seq, intent.seq, key) : undefined;
    check(Number.isSafeInteger(v.notAfterUtcMs) && v.notAfterUtcMs >= 0);
    this.#work?.(); const result = frozen({ value: v, ref: structuredClone(ref), seq: row.seq, request: r, key, intentSeq: intent.seq, groupId: v.groupId, allocationId: v.allocationId,
      referencePrice: base ? null : v.cost.referencePrice, notAfterUtcMs: v.notAfterUtcMs, ...(cleanup && { cleanup }), ...(setup && { setup }) });
    this.#preparedCache.set(ref.sha256, result); return result;
  }
  #cleanupPrepared(v: any, preparationSeq: number, intentSeq: number, key: EngineKey): NonNullable<Prepared["cleanup"]> {
    const meta = v.cleanup; check(meta && typeof meta === "object" && !Array.isArray(meta) && Object.keys(meta).sort().join(",") === "admissionEvidence,programEvidence");
    const programRef = meta.programEvidence as Artifact, admissionRef = meta.admissionEvidence as Artifact;
    for (const ref of [programRef, admissionRef]) check(ref && typeof ref === "object" && Object.keys(ref).sort().join(",") === "kind,path,sha256");
    const r = v.request as PreparedEvmRequest | PreparedHlRequest, base = r.kind === "prepared-evm-request.v1", allocation = base ? "base-flat" : "hl-flat", origin = { episode: r.origin.episode, step: r.origin.step, attempt: r.origin.attempt };
    const groupId = `cleanup-${configHash({ campaign: this.#manifest.campaignId, stage: this.#manifest.stageId,
      manifest: this.#o.manifest.sha256, policy: this.#manifest.budget.ordinaryAdmissionPolicyArtifact.sha256 })}`;
    check(v.groupId === groupId && v.allocationId === allocation && this.#basePolicy &&
      (base ? key.kind === "baseTx" : r.kind === "prepared-hl-request.v1" && key.kind === "hlOrder" && this.#hlPolicy));
    check(programRef.kind === "finite-cleanup-program.v1" && programRef.path === join(this.#o.evidenceDirectory, `${groupId}.json`) && equal(v.planEvidence, programRef));
    check(admissionRef.kind === "finite-cleanup-admission.v1" && admissionRef.path === join(this.#o.evidenceDirectory, `cleanup-admission-${configHash({ groupId, ...origin })}.json`));
    const program = JSON.parse(this.#artifact(programRef).toString("utf8")), saved = JSON.parse(this.#artifact(admissionRef).toString("utf8"));
    check(program.schemaVersion === 1 && program.kind === programRef.kind && program.groupId === groupId && program.manifestSha256 === this.#o.manifest.sha256 &&
      program.policySha256 === this.#manifest.budget.ordinaryAdmissionPolicyArtifact.sha256 && saved.schemaVersion === 1 && saved.kind === admissionRef.kind &&
      saved.allocationId === allocation && equal(saved.programEvidence, programRef) && typeof saved.engineRequestJson === "string" &&
      (base ? saved.engineRequestJson === v.admissionJson : same(decodeExecutionJson(saved.engineRequestJson), v.admission)));
    const a = decodeExecutionJson<GroupAdmissionRequest>(saved.engineRequestJson), { requestSha256, ...body } = a;
    const entries = this.#rows.filter(e => e.id === origin.episode && e.seq <= intentSeq).map(e => episodeEntrySchema.parse(e));
    check(requestSha256 === configHash(body) && a.kind === "engine-group-admission.v1" && a.schemaVersion === 1 &&
      a.journalSequence < preparationSeq && preparationSeq < intentSeq && a.episode.id === origin.episode && a.next.index === origin.step && a.next.attempt === origin.attempt &&
      same(a.episode, fold(entries.filter(e => e.seq <= a.journalSequence))) && a.episode.configHash === this.#manifest.build.configSha256 && a.episode.configHash === configHash(a.episode.config));
    check(a.episode.goal.kind === "flat" && a.episode.planGoal.kind === "flat" && !a.episode.goal.consolidate && !a.episode.planGoal.consolidate &&
      a.episode.plan.kind === "flat" && a.episode.plan.steps.every(s => s.kind === "resizeLong" ? s.collateral === 0 && !s.keep : s.kind === "resizeShort" && s.size === 0) &&
      a.episode.staged.chainUsd === 0 && a.episode.staged.hlUsd === 0 && a.snapshot.staged.chainUsd === 0 && a.snapshot.staged.hlUsd === 0 &&
      a.snapshot.inFlight.length === 0 && !a.snapshot.policy.inFlight && !a.snapshot.policy.cross);
    if (base) {
      check(a.next.step.kind === "resizeLong" && a.next.step.collateral === 0);
      if (key.kind !== "baseTx" || !this.#basePolicy) return fail();
      checkPreparedCleanupPlan(r, a, entries, key); checkBaseCleanupRequest(r, this.#basePolicy, (a.episode.config as Config).execution);
    } else {
      if (key.kind !== "hlOrder" || !this.#hlPolicy) return fail();
      const cfg = a.episode.config as Config, market = cfg.markets[cfg.strategy.market]!;
      checkPreparedHlCleanup(r, a, entries, { engineTargets: deriveTargets(market.rebalance, market.lltv, this.#hlPolicy.engineMaxLeverage),
        engineMaxLeverage: this.#hlPolicy.engineMaxLeverage, groupId, allocationId: allocation, baseAccount: this.#manifest.identity.evmAccount,
        baseExposure: v.base, key });
      const b = v.base;
      check(b && equal(b.policy, this.#groupPolicy.preparedEvmPolicyArtifact) && b.cleanup &&
        Object.keys(b.cleanup).sort().join(",") === "admissionEvidence,debtUnits,programEvidence" && b.cleanup.debtUnits === "0" &&
        equal(b.cleanup.programEvidence, programRef) && equal(b.cleanup.admissionEvidence, admissionRef) &&
        b.journalAnchor.seq >= a.journalSequence && b.journalAnchor.seq < preparationSeq && v.notAfterUtcMs <= b.notAfterUtcMs &&
        [b.startedAtUtcMs, b.completedAtUtcMs, b.notAfterUtcMs].every(n => Number.isSafeInteger(n) && n >= 0) &&
        b.startedAtUtcMs <= b.completedAtUtcMs && b.completedAtUtcMs < b.notAfterUtcMs);
      this.#prefix(b.journalAnchor);
      check(Array.isArray(v.sources) && v.sources.length === 1); this.#hlPreparedSources(v, preparationSeq);

    }
    check(Number.isSafeInteger(v.notAfterUtcMs) && v.notAfterUtcMs <= Math.min(base ? r.deadline : r.expiresAfter, parseUtc(program.cleanupDeadlineAt), program.nativeEnvelope.notAfterUtcMs) &&
      parseUtc(program.cleanupStartedAt) <= v.notAfterUtcMs);
    return frozen({ programEvidence: programRef, admissionEvidence: admissionRef });
  }
  #hlSource(ref: Artifact, beforeSeq: number): IndexedHlSource {
    check(this.#hlPolicy && ref && Object.keys(ref).sort().join(",") === "kind,path,sha256" && ref.kind === "finite-hl-account.v1" &&
      ref.path === join(this.#o.evidenceDirectory, `finite-hl-${ref.sha256}.json`));
    const rows = this.#rows.filter(row => row.id === `finite-hl-${ref.sha256}`);
    check(rows.length === 1 && rows[0]!.kind === ref.kind && rows[0]!.step === "indexed" && rows[0]!.seq < beforeSeq && equal(rows[0]!.data.artifact, ref));
    const outer = JSON.parse(this.#artifact(ref).toString("utf8"));
    check(outer.schemaVersion === 1 && outer.kind === ref.kind && equal(outer.policy, this.#groupPolicy.preparedHlPolicyArtifact) && typeof outer.valueJson === "string");
    const o = decodeExecutionJson<HlAccountObservation>(outer.valueJson), { sha256, ...body } = o, p = this.#hlPolicy!;
    check(sha256 === configHash(body) && o.schemaVersion === 1 && o.kind === "hl-account-observation.v1" &&
      o.policySha256 === p.accountPolicySha256 && o.network === p.network && o.account.toLowerCase() === p.account.toLowerCase() &&
      o.coin === p.coin && o.asset === p.asset && o.dex === "" &&
      [o.startedAtUtcMs, o.completedAtUtcMs, o.notAfterUtcMs].every(n => Number.isSafeInteger(n) && n >= 0) &&
      o.startedAtUtcMs <= o.completedAtUtcMs && o.completedAtUtcMs < o.notAfterUtcMs);
    validateRetainedHlAccount(o, this.#accounts!.policy);
    return { ref, seq: rows[0]!.seq, value: o };
  }
  #hlPreparedSources(v: any, preparationSeq: number): IndexedHlSource[] {
    const r = v.request as PreparedHlRequest; check(this.#hlPolicy && r.sizing && Array.isArray(v.sources) && v.sources.length > 0 &&
      v.sources.length <= 64 && v.sources.length === r.sizing!.decisions.length);
    const sources = (v.sources as Artifact[]).map(ref => this.#hlSource(ref, preparationSeq));
    for (let n = 0; n < sources.length; n++) {
      const { value: o, seq } = sources[n]!, reading = { ...o.reading, source: { kind: "hl-account-source.v1", sourceId: o.sourceId, policySha256: o.policySha256, observationSha256: o.sha256 } };
      check((n === 0 || sources[n - 1]!.seq < seq) && v.notAfterUtcMs <= o.notAfterUtcMs && same(reading, r.sizing!.decisions[n]!.reading) &&
        (n !== 0 || same(reading, r.sizing!.initial)));
    }
    check(same(v.cost, nominalHlCost(r, sources.at(-1)!.value, this.#hlPolicy!, this.#groupPolicy.maxNotionalUsd))); return sources;
  }
  #setupPrepared(v: any, preparationSeq: number, intentSeq: number, key: Extract<EngineKey, { kind: "hlOrder" | "hlMargin" | "hlLeverage" }>): NonNullable<Prepared["setup"]> {
    check(v.cleanup === undefined && this.#hlPolicy);
    const r = v.request as PreparedHlRequest, a = v.admission as GroupAdmissionRequest;
    const entries = this.#rows.filter(e => e.id === r.origin.episode && e.seq <= intentSeq).map(e => episodeEntrySchema.parse(e));
    check(a && a.episode.configHash === this.#manifest.build.configSha256 && a.journalSequence < preparationSeq && preparationSeq < intentSeq);
    const cfg = a.episode.config as Config, market = cfg.markets[cfg.strategy.market]!;
    checkPreparedHlPlan(r, a, entries, { engineTargets: deriveTargets(market.rebalance, market.lltv, this.#hlPolicy!.engineMaxLeverage),
      engineMaxLeverage: this.#hlPolicy!.engineMaxLeverage, groupId: v.groupId, allocationId: v.allocationId,
      baseAccount: this.#manifest.identity.evmAccount, ...(v.base && { baseExposure: v.base }), key });
    check(v.notAfterUtcMs <= r.expiresAfter);
    return { value: v, sources: this.#hlPreparedSources(v, preparationSeq) };
  }
  #enrollment(p: Prepared, reservation: CostVerificationContext["reservation"], permit: CostVerificationContext["permitEvent"]) {
    check(permit && permit.payload.purpose === (p.cleanup ? "cleanup" : "ordinary") && reservation.groupId === p.groupId && reservation.allocationId === p.allocationId);
    if (p.cleanup) check((p.request.kind === "prepared-evm-request.v1" ? p.allocationId === "base-flat" : p.allocationId === "hl-flat" && p.key.kind === "hlOrder") &&
      reservation.evidence.some(ref => equal(ref, p.cleanup!.programEvidence)) &&
      reservation.evidence.some(ref => equal(ref, this.#manifest.budget.ordinaryAdmissionPolicyArtifact)));
  }
  #budgetKey(p: Prepared): ActionKey {
    const r = p.request, k = p.key;
    if (r.kind === "prepared-evm-request.v1" && k.kind === "baseTx") return { kind: "evm", chainId: 8453, account: r.account, nonce: String(k.nonce), transactionHash: k.hash };
    if (r.kind === "prepared-hl-request.v1" && k.kind === "hlOrder") return { kind: "hl-order", network: r.network, account: r.account, nonce: String(r.nonce), cloid: k.cloid, expiresAt: new Date(k.expiresAfter).toISOString() };
    if (r.kind === "prepared-hl-request.v1" && (k.kind === "hlMargin" || k.kind === "hlLeverage")) return { kind: "hl-action", network: r.network,
      account: r.account, nonce: String(r.nonce), actionKind: String(r.action.type), expiresAt: new Date(r.expiresAfter).toISOString() };
    return fail();
  }
  #setupReplies(p: Prepared, through: number): SetupReply[] {
    check(p.setup && this.#hlPolicy && p.request.kind === "prepared-hl-request.v1" && "signed" in p.key && p.key.signed);
    if (p.request.kind !== "prepared-hl-request.v1") return fail();
    const result: SetupReply[] = [], attempts = new Set<string>();
    for (const row of this.#rows.filter(e => e.kind === "finite-hl-reply.v1" && e.seq <= through)) {
      const ref = row.data.artifact as Artifact;
      check(ref && ref.kind === row.kind && row.step === "indexed" && row.id === `finite-hl-${ref.sha256}` &&
        this.#rows.filter(e => e.id === row.id).length === 1 && ref.path === join(this.#o.evidenceDirectory, `${row.id}.json`));
      const outer = JSON.parse(this.#artifact(ref).toString("utf8"));
      check(outer.schemaVersion === 1 && outer.kind === ref.kind && equal(outer.policy, this.#groupPolicy.preparedHlPolicyArtifact));
      const value = decodeExecutionJson<any>(outer.valueJson), c = value.certificate, o = value.observation as HlExchangeObservation;
      check(typeof o.attemptId === "string" && o.attemptId.length > 0 && o.attemptId.length <= 128 && !attempts.has(o.attemptId)); attempts.add(o.attemptId);
      if (!equal(c.prepared, p.ref)) continue;
      const { sha256, ...body } = o, wire = c.request;
      check(c.keyJson === JSON.stringify(p.key) && p.seq < p.intentSeq && p.intentSeq <= c.journal.seq && c.journal.seq < row.seq &&
        o.schemaVersion === 1 && o.kind === "hl-exchange-observation.v1" && sha256 === configHash(body) &&
        same(o.request, wire) && wire.venue === "hyperliquid" && wire.network === this.#hlPolicy!.network &&
        same(wire, submissionRequest({ venue: "hyperliquid", network: wire.network, signedPayload: wire.signedPayload })) &&
        o.wireBodySha256 === byteHash(wire.signedPayload) && o.normalizedReplySha256 === configHash(o.normalizedReply));
      const payload = JSON.parse(wire.signedPayload);
      check(Object.keys(payload).every(k => ["action", "nonce", "expiresAfter", "signature", "vaultAddress"].includes(k)) && payload.vaultAddress == null &&
        "signed" in p.key && p.key.signed && same({ action: payload.action, nonce: payload.nonce, expiresAfter: payload.expiresAfter, signature: payload.signature }, p.key.signed) &&
        JSON.stringify(payload.action) === JSON.stringify(p.request.action));
      this.#prefix({ seq: c.journal.seq, prefixSha256: c.journal.floor.sha256 }); fileFloor(this.#o.journalPath, MAX_HISTORY, c.journal.floor);
      const t = o.timing;
      check([t.attemptStartedAtUtcMs, t.dispatchStartedAtUtcMs, t.replyObservedAtUtcMs, t.transportDeadlineUtcMs, c.notAfterUtcMs].every(n => Number.isSafeInteger(n) && n >= 0) &&
        t.attemptStartedAtUtcMs <= t.dispatchStartedAtUtcMs && t.dispatchStartedAtUtcMs <= t.replyObservedAtUtcMs &&
        t.dispatchStartedAtUtcMs < c.notAfterUtcMs && c.notAfterUtcMs <= p.notAfterUtcMs &&
        c.ledger && Object.keys(c.ledger).sort().join(",") === "eventSeq,eventSha256" && Number.isSafeInteger(c.ledger.eventSeq) && c.ledger.eventSeq > 0 && /^[a-f0-9]{64}$/.test(c.ledger.eventSha256));
      check(typeof t.clockId === "string" && t.clockId.length > 0 && t.clockId.length <= 128 &&
        [t.attemptStartedAtMonotonicNs, t.dispatchStartedAtMonotonicNs, t.replyObservedAtMonotonicNs, t.transportDeadlineMonotonicNs]
          .every(n => typeof n === "string" && /^(0|[1-9][0-9]{0,29})$/.test(n)));
      const started = BigInt(t.attemptStartedAtMonotonicNs), dispatched = BigInt(t.dispatchStartedAtMonotonicNs),
        replied = BigInt(t.replyObservedAtMonotonicNs), deadline = BigInt(t.transportDeadlineMonotonicNs);
      check(started <= dispatched && dispatched <= replied && replied < deadline &&
        t.replyObservedAtUtcMs < t.transportDeadlineUtcMs && t.transportDeadlineUtcMs - t.attemptStartedAtUtcMs === this.#hlTimeoutMs &&
        deadline - started === BigInt(this.#hlTimeoutMs!) * 1000000n);
      if (o.normalizedReply.status === "ok" && o.normalizedReply.response.type === "default") result.push({ ref, seq: row.seq, certificate: c, observation: o });
    }
    return result;
  }
  #setupFrontier(p: Prepared, through: number): boolean {
    check(Number.isSafeInteger(through) && through >= p.intentSeq && through <= this.#rows.length);
    const rows = this.#rows.filter(e => e.seq <= through);
    if (rows.some(e => e.kind === "bridge")) return false;
    const groups = new Map<string, JournalEntry[]>();
    for (const e of rows.filter(e => e.kind === "episode")) { const list = groups.get(e.id) ?? []; list.push(e); groups.set(e.id, list); }
    for (const es of groups.values()) {
      const entries = es.map(e => episodeEntrySchema.parse(e));
      if (entries.some(e => e.phase === "intent" && e.seq > p.intentSeq && !same(e.data.key, p.key))) return false;
      if (fold(entries).open.some(o => !same(o.key, p.key))) return false;
    }
    return true;
  }
  #setupAfter(p: Prepared, o: SetupObservation): { reply: SetupReply; after: HlAccountObservation } {
    check(p.setup && this.#hlPolicy && (p.key.kind === "hlMargin" || p.key.kind === "hlLeverage"));
    const { sha256, ...body } = o; check(o.schemaVersion === 1 && o.kind === "hl-setup-observation.v1" && sha256 === configHash(body) &&
      o.keyJson === JSON.stringify(p.key) && o.keySha256 === configHash(p.key) && equal(o.beforeSource, p.setup!.sources.at(-1)!.ref));
    const matches = this.#setupReplies(p, o.journalSequence).filter(r => equal(r.ref, o.reply)); check(matches.length === 1); const reply = matches[0]!;
    let after: HlAccountObservation;
    if (o.after.kind === "indexed-owner-after") {
      const ref = o.after.successorPreparation, rows = this.#rows.filter(e => e.id === `finite-hl-${ref.sha256}`);
      check(ref.kind === "finite-hl-prepared.v1" && rows.length === 1 && rows[0]!.seq <= o.journalSequence && rows[0]!.step === "indexed" &&
        rows[0]!.kind === ref.kind && equal(rows[0]!.data.artifact, ref) && ref.path === join(this.#o.evidenceDirectory, `finite-hl-${ref.sha256}.json`));
      const outer = JSON.parse(this.#artifact(ref).toString("utf8")); check(outer.schemaVersion === 1 && outer.kind === ref.kind && equal(outer.policy, this.#groupPolicy.preparedHlPolicyArtifact));
      const next = decodeExecutionJson<any>(outer.valueJson), old = p.setup!.value, sources = this.#hlPreparedSources(next, rows[0]!.seq);
      checkPreparedHlRequest(next.request, this.#hlPolicy!);
      const cfg = old.admission.episode.config as Config, market = cfg.markets[cfg.strategy.market]!;
      const entries = this.#rows.filter(e => e.id === next.request.origin.episode && e.seq <= rows[0]!.seq).map(e => episodeEntrySchema.parse(e));
      check(next.groupId === p.groupId && next.allocationId === p.allocationId && equal(next.planEvidence, old.planEvidence) && equal(next.policy, old.policy));
      checkPreparedHlPlan(next.request, next.admission, entries, { engineTargets: deriveTargets(market.rebalance, market.lltv, this.#hlPolicy!.engineMaxLeverage),
        engineMaxLeverage: this.#hlPolicy!.engineMaxLeverage, groupId: p.groupId, allocationId: p.allocationId,
        baseAccount: this.#manifest.identity.evmAccount, ...(next.base && { baseExposure: next.base }) });
      check(next.cleanup === undefined && same(next.admission, old.admission) && sources.length === p.setup!.sources.length + 1 &&
        p.setup!.sources.every((s, n) => equal(s.ref, sources[n]!.ref)) &&
        same(next.request.sizing.decisions.slice(0, -1), old.request.sizing.decisions) && equal(sources.at(-1)!.ref, o.after.source));
      const chosen = sources.at(-1)!; check(reply.seq < chosen.seq && this.#setupFrontier(p, chosen.seq)); after = chosen.value;
      // This indexed witness is the next read of the same source instance in the same sequential preparation prefix.
      check(after.sourceId === p.setup!.sources.at(-1)!.value.sourceId && BigInt(after.startedAtMonotonicNs) >= BigInt(reply.observation.timing.replyObservedAtMonotonicNs));
    } else { check(o.after.kind === "collector-after" && this.#setupFrontier(p, o.journalSequence)); after = o.after.observation; }
    const { sha256: digest, ...afterBody } = after, policy = this.#hlPolicy!, before = p.setup!.sources.at(-1)!.value;
    check(after.schemaVersion === 1 && after.kind === "hl-account-observation.v1" && digest === configHash(afterBody) &&
      after.policySha256 === policy.accountPolicySha256 && after.network === policy.network && after.account.toLowerCase() === policy.account.toLowerCase() &&
      after.coin === policy.coin && after.asset === policy.asset && after.dex === "" &&
      [after.startedAtUtcMs, after.completedAtUtcMs, after.notAfterUtcMs].every(n => Number.isSafeInteger(n) && n >= 0) &&
      after.startedAtUtcMs <= after.completedAtUtcMs && after.completedAtUtcMs < after.notAfterUtcMs &&
      after.startedAtUtcMs >= reply.observation.timing.replyObservedAtUtcMs && after.startedAtUtcMs >= before.completedAtUtcMs &&
      o.startedAtUtcMs === after.startedAtUtcMs && o.completedAtUtcMs === after.completedAtUtcMs);
    validateRetainedHlAccount(before, this.#accounts!.policy); validateRetainedHlAccount(after, this.#accounts!.policy);
    return { reply, after };
  }
  async #collectSetup(p: Prepared, through: number, until: number, signal: AbortSignal): Promise<{ observation?: SetupObservation; gap?: string }> {
    check(p.setup && this.#accounts);
    const replies = this.#setupReplies(p, through);
    if (!replies.length) return { gap: "setup-ack-unavailable" };
    const make = (reply: SetupReply, after: SetupObservation["after"], reading: HlAccountObservation): SetupObservation => {
      const body: Omit<SetupObservation, "sha256"> = { schemaVersion: 1, kind: "hl-setup-observation.v1", keyJson: JSON.stringify(p.key), keySha256: configHash(p.key),
        beforeSource: p.setup!.sources.at(-1)!.ref, reply: reply.ref, after, journalSequence: through,
        startedAtUtcMs: reading.startedAtUtcMs, completedAtUtcMs: reading.completedAtUtcMs };
      const o = { ...body, sha256: configHash(body) }; this.#setupAfter(p, o); return o;
    };
    for (const row of this.#rows.filter(e => e.kind === "finite-hl-prepared.v1" && e.seq > p.seq && e.seq <= through)) {
      const ref = row.data.artifact as Artifact, outer = JSON.parse(this.#artifact(ref).toString("utf8")), next = decodeExecutionJson<any>(outer.valueJson), old = p.setup!.value;
      if (next.cleanup !== undefined || !same(next.admission, old.admission) || !Array.isArray(next.sources) || next.sources.length !== p.setup!.sources.length + 1 ||
        !p.setup!.sources.every((s, n) => equal(s.ref, next.sources[n]))) continue;
      const source = this.#hlSource(next.sources.at(-1), row.seq);
      const reply = replies.find(r => r.seq < source.seq && r.observation.timing.replyObservedAtUtcMs <= source.value.startedAtUtcMs);
      if (reply && this.#setupFrontier(p, source.seq)) return { observation: make(reply, { kind: "indexed-owner-after", source: source.ref, successorPreparation: ref }, source.value) };
    }
    if (!this.#setupFrontier(p, through)) return { gap: "setup-causal-window-missing" };
    const after = await this.#accounts!.observe({ notAfterUtcMs: until, signal });
    return { observation: make(replies[0]!, { kind: "collector-after", observation: after }, after) };
  }
  #setupResult(p: Prepared, o: SetupObservation): NonNullable<Captured["setup"]> {
    const { reply, after } = this.#setupAfter(p, o);
    if (p.key.kind !== "hlMargin" && p.key.kind !== "hlLeverage") return fail();
    return { reply, applied: hlSetupEffectMatches(p.setup!.sources.at(-1)!.value, after, p.key, { requireTransition: true }) };
  }
  #calculate(p: Prepared, observation: Outcome["observation"], setup?: Captured["setup"]) {
    const k = this.#budgetKey(p);
    if (observation.kind === "hl-setup-observation.v1") {
      const { applied } = setup ?? this.#setupResult(p, observation);
      return { components: [], coverage: "partial" as const, gaps: ["setup-cost-coverage-unproved", ...applied ? [] : ["setup-effect-unproved"]] };
    }
    check(observation.kind === "base-receipt-cost.v1" || observation.kind === "hl-order-observation.v1");
    if (observation.kind === "base-receipt-cost.v1") { check(p.request.kind === "prepared-evm-request.v1" && observation.requestSha256 === p.request.requestSha256 && observation.policySha256 === this.#groupPolicy.nativePolicySha256); return baseReceiptCosts(k, observation, 1); }
    check(p.request.kind === "prepared-hl-request.v1" && this.#hlPolicy && observation.policySha256 === this.#hlPolicy!.orderPolicySha256 && same(observation.key, p.key) && p.referencePrice);
    return hlOrderCosts(k, observation, p.referencePrice!);
  }
  async #loadIndices() {
    const indices = this.#rows.filter(e => e.kind === KIND); check(indices.length <= 1024); let total = 0;
    for (const row of indices) {
      this.#work?.();
      check(row.step === "indexed" && this.#rows.filter(e => e.id === row.id).length === 1);
      const ref = row.data.artifact as Artifact; check(ref && ref.kind === KIND && row.id === PREFIX + ref.sha256 && ref.path === join(this.#o.evidenceDirectory, row.id + ".json"));
      const bytes = this.#artifact(ref); total += bytes.length; check(total <= 16 << 20);
      const prior = this.#captured.get(ref.sha256); if (prior) { check(equal(prior.ref, ref) && prior.seq === row.seq); continue; }
      const outer = JSON.parse(bytes.toString("utf8")); check(outer.schemaVersion === 1 && outer.kind === KIND && typeof outer.valueJson === "string");
      const value = JSON.parse(outer.valueJson) as Outcome; check(value.stageId === this.#manifest.stageId && value.manifestSha256 === this.#o.manifest.sha256);
      const prepared = await this.#prepared(value.prepared); check(JSON.stringify(prepared.key) === value.keyJson && value.journalBefore.seq < row.seq && prepared.intentSeq <= value.journalBefore.seq);
      fileFloor(this.#o.journalPath, MAX_HISTORY, value.journalBefore.floor); this.#prefix({ seq: value.journalBefore.seq, prefixSha256: value.journalBefore.floor.sha256 });
      if (value.observation.kind === "hl-setup-observation.v1") check(value.observation.journalSequence === value.journalBefore.seq);
      const setup = value.observation.kind === "hl-setup-observation.v1" ? this.#setupResult(prepared, value.observation) : undefined;
      const captured = frozen({ ref, seq: row.seq, value, prepared, calculation: this.#calculate(prepared, value.observation, setup), ...(setup && { setup }) });
      const old = this.#captured.get(ref.sha256); if (old) check(same(old, captured)); else this.#captured.set(ref.sha256, captured);
    }
    this.#loadFinalIndices();
  }
  #loadFinalIndices() {
    // Historical provenance only. Loading these bytes never populates current-process source eligibility.
    for (const kind of [FINAL_KIND, ACCOUNTING_KIND]) {
      const indices = this.#rows.filter(e => e.kind === kind); check(indices.length <= (kind === FINAL_KIND ? 64 : 512)); let total = 0;
      for (const row of indices) {
        this.#work?.(); const prefix = kind === FINAL_KIND ? "finite-final-flat-" : "finite-final-accounting-", ref = row.data.artifact as Artifact;
        check(row.step === "indexed" && this.#rows.filter(e => e.id === row.id).length === 1 && ref && ref.kind === kind &&
          row.id === prefix + ref.sha256 && ref.path === join(this.#o.evidenceDirectory, row.id + ".json") && equal(row.data, { artifact: ref }));
        const bytes = this.#artifact(ref); total += bytes.length; check(total <= 16 << 20);
        const previous = kind === FINAL_KIND ? this.#sourceHistory.get(ref.sha256) : this.#accountingHistory.get(ref.sha256);
        if (previous) { check(equal(previous.ref, ref) && previous.seq === row.seq); continue; }
        const outer = JSON.parse(bytes.toString("utf8"));
        check(outer.schemaVersion === 1 && outer.kind === kind && typeof outer.valueJson === "string");
        const value = JSON.parse(outer.valueJson) as FinalSources | FinalAccounting;
        check(value.schemaVersion === 1 && value.kind === kind && value.stageId === this.#manifest.stageId && value.manifestSha256 === this.#o.manifest.sha256 &&
          value.journalBefore.seq === row.seq - 1 && Number.isSafeInteger(value.ledgerBefore.eventSeq) && value.ledgerBefore.eventSeq > 0 && /^[a-f0-9]{64}$/.test(value.ledgerBefore.eventSha256!));
        fileFloor(this.#o.journalPath, MAX_HISTORY, value.journalBefore.floor); this.#prefix({ seq: value.journalBefore.seq, prefixSha256: value.journalBefore.floor.sha256 });
        if (value.kind === FINAL_KIND) {
          check(this.#basePolicy && this.#accounts);
          const b = value.base, { sha256, ...body } = b, p = this.#basePolicy!.funding;
          check(b.kind === "final-base-zero.v1" && b.schemaVersion === 1 && configHash(body) === sha256 && b.policySha256 === configHash(p) &&
            b.chainId === 8453 && b.account.toLowerCase() === this.#manifest.identity.evmAccount.toLowerCase() && b.marketId.toLowerCase() === this.#manifest.identity.marketId.toLowerCase() &&
            [b.suppliedCollateralUnits, b.walletCollateralUnits, b.borrowSharesUnits, b.debtUnits].every(n => n === "0"));
          validateRetainedHlAccount(value.hl, this.#accounts!.policy);
          check(value.hl.facts.initial.assetPositions.length === 0 && value.hl.facts.closing.assetPositions.length === 0 && value.hl.facts.standingOrders === 0 &&
            value.inventory.entries.length > 0 && value.inventory.entries.length <= 256 && value.inventory.baseFloors.length > 0 && value.inventory.baseFloors.length <= 64);
          check(value.lifecycle.state.stageId === value.stageId && value.lifecycle.state.manifestSha256 === value.manifestSha256 &&
            ["close-recover", "fresh-proof"].includes(value.lifecycle.state.phase) && equal(value.writer, value.lifecycle.state.writer) &&
            value.acquisitionClock.bootId === value.writer.bootId && Number.isSafeInteger(value.startedAtUtcMs) && Number.isSafeInteger(value.completedAtUtcMs) &&
            Number.isSafeInteger(value.notAfterUtcMs) && value.startedAtUtcMs <= value.completedAtUtcMs && value.completedAtUtcMs < value.notAfterUtcMs &&
            value.notAfterUtcMs <= Math.min(b.notAfterUtcMs, value.hl.notAfterUtcMs) &&
            BigInt(value.startedAtMonotonicNs) <= BigInt(value.completedAtMonotonicNs) && BigInt(value.completedAtMonotonicNs) < BigInt(value.notAfterMonotonicNs) &&
            BigInt(value.notAfterMonotonicNs) <= BigInt(b.notAfterMonotonicNs) && BigInt(value.notAfterMonotonicNs) <= BigInt(value.hl.notAfterMonotonicNs) &&
            BigInt(value.notAfterBootMonotonicNs) > BigInt(value.acquisitionClock.monotonicNs));
          const seen = new Set<number>();
          for (const entry of value.inventory.entries) {
            const c = this.#captured.get(entry.outcome.sha256);
            check(c && equal(c.ref, entry.outcome) && equal(c.prepared.ref, entry.preparation) && c.prepared.intentSeq === entry.intentSeq &&
              configHash(c.prepared.key) === entry.keySha256 && c.seq <= value.journalBefore.seq && !seen.has(entry.intentSeq) &&
              Number.isSafeInteger(entry.outcomeEventSeq) && entry.outcomeEventSeq > c.value.bindingEventSeq && entry.outcomeEventSeq <= value.ledgerBefore.eventSeq);
            seen.add(entry.intentSeq);
          }
          check(value.inventory.baseFloors.every(f => b.inclusionFloors.some(g => same(f, g))) && b.inclusionFloors.every(f => value.inventory.baseFloors.some(g => same(f, g))));
          this.#sourceHistory.set(ref.sha256, frozen({ ref, value, seq: row.seq }));
        } else {
          const s = this.#sourceHistory.get(value.source.sha256); check(s && equal(s.ref, value.source) && s.seq <= value.journalBefore.seq &&
            s.value.ledgerBefore.eventSeq <= value.ledgerBefore.eventSeq && equal(value.capture, { lifecycle: s.value.lifecycle,
              notAfterUtcMs: s.value.notAfterUtcMs, notAfterMonotonicNs: s.value.notAfterMonotonicNs, notAfterBootMonotonicNs: s.value.notAfterBootMonotonicNs }));
          check(value.subject.operation === "group-close" ? value.payload.type === "group-closed" && value.payload.groupId === value.subject.group.groupId &&
            value.subject.group.stageId === this.#manifest.stageId && value.payload.releasedUnboundAllocationIds.length === 0 :
            value.subject.operation === "parent-release" && value.payload.type === "reservation-released" && value.payload.reservationId === value.subject.parent.reservationId);
          if (value.subject.operation === "parent-release") this.#parentFacts(value.subject.parent);
          this.#accountingHistory.set(ref.sha256, frozen({ ref, value, seq: row.seq }));
        }
      }
    }
  }
  #verifyAccounting(request: ProofRequest, bytes: Uint8Array): GroupProof | ReservationProof {
    // No live ledger, freshness callback or RPC here: this runs during historical replay.
    this.#stable(false); check(request.kind === "group-close" || request.kind === "reservation-release");
    const event = request.event, p = event.payload;
    if (p.type !== "group-closed" && p.type !== "reservation-released") return fail();
    const c = this.#accountingHistory.get(p.proof.sha256); check(c && equal(c.ref, p.proof) && byteHash(Buffer.from(bytes)) === c.ref.sha256);
    const v = c!.value, { proof: _proof, ...payload } = p;
    const source = this.#sourceHistory.get(v.source.sha256)!;
    check(equal(event.writer, source.value.writer) && parseUtc(event.at) >= source.value.completedAtUtcMs && parseUtc(event.at) < v.capture.notAfterUtcMs);
    check(equal(payload, v.payload) && event.eventSeq === v.ledgerBefore.eventSeq + 1 && event.previousEventSha256 === v.ledgerBefore.eventSha256 &&
      event.journalAnchor.seq === c!.seq); this.#prefix(event.journalAnchor);
    if (request.kind === "group-close" && p.type === "group-closed" && v.subject.operation === "group-close") {
      check(equal(request.group, v.subject.group) && p.releasedUnboundAllocationIds.length === 0);
      return { groupId: p.groupId, neverBoundAllocationIds: [], retainedReservationIds: [...p.retainedReservationIds] };
    }
    if (request.kind === "reservation-release" && p.type === "reservation-released" && v.subject.operation === "parent-release") {
      check(equal(request.reservation, v.subject.parent) && p.signedKey === null && p.reason === "never-bound-never-submitted" && p.retainedCostUsd === "0" && p.finalCostIds.length === 0);
      const facts = this.#parentFacts(request.reservation); check(p.releasedUnusedUsd === facts.releasedUnusedUsd); return facts;
    }
    return fail();
  }
  #verify(cost: CostIdentity, bytes: readonly Uint8Array[], context: CostVerificationContext): VerifiedCost {
    // Immutable historical truth must not poison storage because a separate collection was cancelled.
    this.#stable(false); check(bytes.length === 1 && cost.evidence.length === 1);
    const c = this.#captured.get(cost.evidence[0]!.sha256); check(c && equal(c.ref, cost.evidence[0]) && byteHash(Buffer.from(bytes[0]!)) === c!.ref.sha256);
    const { event, reservation, bindingEvent, permitEvent } = context, b = bindingEvent.payload;
    check(c!.value.stageId === reservation.stageId && cost.reservationId === b.reservationId && reservation.reservationId === b.reservationId &&
      cost.groupId === b.groupId && cost.allocationId === b.allocationId && same(cost.signedKey, b.signedKey));
    this.#enrollment(c!.prepared, reservation, permitEvent); this.#links(c!, bindingEvent, permitEvent, event);
    const matches = c!.calculation.components.filter(v => this.#costId(v) === cost.costId); check(matches.length === 1); return structuredClone(matches[0]!);
  }
  /** Pure physical classification. Source ownership, signatures and arithmetic were checked during capture/load. */
  #terminal(c: Captured): "applied" | "not-applied" | null {
    if (c.value.observation.kind === "hl-setup-observation.v1") { check(c.setup); return c.setup!.applied ? "applied" : null; }
    const o = c.value.observation;
    if (o.kind === "base-receipt-cost.v1") {
      if (!["verified", "incomplete"].includes(o.status) || !o.block || o.block.confirmations < 1 || !o.receipt) return null;
      check(["success", "reverted"].includes(o.receipt.outcome));
      return o.receipt.outcome === "success" ? "applied" : "not-applied";
    }
    if (o.terminalCoverage !== "verified" || o.quantityCoverage !== "verified") return null;
    check(isTerminalHlOrderStatus(o.terminal.status) && exact(o.matchedSize) === exact(o.terminalFilledSize));
    return exact(o.matchedSize) > 0n ? "applied" : "not-applied";
  }
  #verifyOutcome(request: ProofRequest, bytes: Uint8Array, context?: OutcomeVerificationContext): VerifiedActionOutcome {
    // This callback is historical and prefix-local. Never call the live ledger or revalidate an expired dispatch window.
    this.#stable(false); check(request.kind === "reservation-outcome" && context);
    if (request.kind !== "reservation-outcome" || !context) return fail();
    const event = request.event, payload = event.payload;
    check(payload.type === "reservation-outcome-proved"); if (payload.type !== "reservation-outcome-proved") return fail();
    const captured = this.#captured.get(payload.proof.sha256);
    check(captured && equal(captured.ref, payload.proof) && byteHash(Buffer.from(bytes)) === captured.ref.sha256);
    const { bindingEvent, permitEvent, knownCosts } = context, b = bindingEvent.payload, reservation = request.reservation;
    check(reservation.stageId === this.#manifest.stageId && reservation.reservationId === b.reservationId && payload.reservationId === b.reservationId &&
      reservation.economicCostIdentity === b.economicCostIdentity && same(reservation.signedKey, b.signedKey) && same(payload.signedKey, b.signedKey) &&
      knownCosts.every(c => c.reservationId === b.reservationId && c.groupId === b.groupId && c.allocationId === b.allocationId && same(c.signedKey, b.signedKey)));
    this.#enrollment(captured!.prepared, reservation, permitEvent); this.#links(captured!, bindingEvent, permitEvent, event);
    const outcome = this.#terminal(captured!); check(outcome !== null && outcome === payload.outcome);
    return { kind: "verified-action-outcome.v1", reservationId: b.reservationId, economicCostIdentity: b.economicCostIdentity,
      signedKey: structuredClone(b.signedKey), outcome: outcome! };
  }
  async #prove(captured: Captured, binding: Binding): Promise<Pick<FiniteOutcomeReport["entries"][number], "actionOutcome" | "outcomeProofEventSeq">> {
    const outcome = this.#terminal(captured);
    if (!outcome) return { actionOutcome: "unknown", outcomeProofEventSeq: null };
    this.#owned(); const p = this.#session!.ledger.verifiedProjection(), b = binding.payload;
    const reservation = p.projection.record!.reservations.find(r => r.reservationId === b.reservationId); check(reservation);
    const prior = p.projection.events.find(e => e.payload.type === "reservation-outcome-proved" && e.payload.reservationId === b.reservationId);
    if (prior || ["applied", "not-applied"].includes(reservation!.actionOutcome)) {
      if (reservation!.actionOutcome !== outcome) { await this.#stop("execution-terminal-conflict"); return fail(); }
      return { actionOutcome: outcome, outcomeProofEventSeq: prior?.eventSeq ?? null };
    }
    const event = this.#session!.ledger.append({ type: "reservation-outcome-proved", reservationId: b.reservationId,
      signedKey: b.signedKey, outcome, proof: captured.ref }, new Date(this.#now()).toISOString(), this.#anchor());
    return { actionOutcome: outcome, outcomeProofEventSeq: event.eventSeq };
  }
  #links(c: Captured, bindingEvent: Binding, permitEvent: CostVerificationContext["permitEvent"], boundary: Pick<BudgetLedgerEvent, "eventSeq" | "journalAnchor">) {
    const b = bindingEvent.payload;
    check(c.value.stageId === this.#manifest.stageId && c.value.bindingEventSeq === bindingEvent.eventSeq && c.value.permitEventSeq === (permitEvent?.eventSeq ?? null) &&
      b.reservationId === `prepared-${c.prepared.request.requestSha256}` && b.groupId === c.prepared.groupId && b.allocationId === c.prepared.allocationId &&
      same(b.signedKey, this.#budgetKey(c.prepared)) && bindingEvent.eventSeq < boundary.eventSeq && bindingEvent.journalAnchor.seq >= c.prepared.intentSeq &&
      bindingEvent.journalAnchor.seq <= c.value.journalBefore.seq && c.seq <= boundary.journalAnchor.seq && c.value.observation.startedAtUtcMs >= parseUtc(bindingEvent.at));
    this.#prefix(bindingEvent.journalAnchor); this.#prefix(boundary.journalAnchor);
    check(permitEvent && permitEvent.payload.purpose === (c.prepared.cleanup ? "cleanup" : "ordinary"));
    if (permitEvent) {
      check(permitEvent.payload.notAfter === new Date(c.prepared.notAfterUtcMs).toISOString() && parseUtc(permitEvent.at) < c.prepared.notAfterUtcMs);
      check(permitEvent.payload.bindingEventSeq === bindingEvent.eventSeq && permitEvent.payload.reservationId === b.reservationId && same(permitEvent.payload.signedKey, b.signedKey) &&
        permitEvent.eventSeq < boundary.eventSeq && permitEvent.journalAnchor.seq <= c.value.journalBefore.seq && c.value.observation.startedAtUtcMs >= parseUtc(permitEvent.at) &&
        c.prepared.intentSeq <= permitEvent.payload.journalIntentAnchor.seq && permitEvent.payload.journalIntentAnchor.seq <= c.value.journalBefore.seq);
      this.#prefix(permitEvent.journalAnchor); this.#prefix(permitEvent.payload.journalIntentAnchor);
      if (c.value.observation.kind === "hl-setup-observation.v1") {
        check(c.setup); const { reply } = c.setup!, certificate = reply.certificate;
        check(certificate.reservationId === b.reservationId && certificate.bindingEventSeq === bindingEvent.eventSeq &&
          certificate.permitId === permitEvent.payload.permitId && permitEvent.payload.purpose === "ordinary" &&
          bindingEvent.eventSeq < permitEvent.eventSeq && permitEvent.eventSeq <= certificate.ledger.eventSeq &&
          permitEvent.payload.journalIntentAnchor.seq <= permitEvent.journalAnchor.seq && permitEvent.journalAnchor.seq <= certificate.journal.seq &&
          bindingEvent.journalAnchor.seq <= certificate.journal.seq && reply.seq <= c.value.journalBefore.seq &&
          certificate.notAfterUtcMs <= parseUtc(permitEvent.payload.notAfter) &&
          reply.observation.timing.dispatchStartedAtUtcMs >= parseUtc(bindingEvent.at) &&
          reply.observation.timing.dispatchStartedAtUtcMs >= parseUtc(permitEvent.at));
      }
    }
  }
  #costId(c: VerifiedCost) { return `execution-cost-${digest([c.signedKey, c.component, c.externalCostId])}`; }
  #anchor(): Anchor { this.#owned(); const s = this.#session!.journal.finiteSnapshot(this.#session!); return { seq: s.seq, prefixSha256: s.floor.sha256, observedAt: new Date(this.#now()).toISOString() }; }
  #room(bytes = MAX_ARTIFACT) {
    this.#owned(); const names = readdirSync(this.#o.evidenceDirectory).filter(n => n.startsWith(PREFIX));
    check(names.length < 4096 && names.reduce((n, name) => n + Number(lstatSync(join(this.#o.evidenceDirectory, name)).size), 0) + MAX_ARTIFACT <= MAX_HISTORY);
    // Never append an index that the cold loader cannot reopen. Orphan disk quota is a separate bound.
    const indexedBytes = [...this.#captured.values()].reduce((n, c) => n + (this.#pinSizes.get(c.ref.path) ?? MAX_ARTIFACT), 0);
    check(this.#captured.size < 1024 && indexedBytes + bytes <= 16 << 20 && this.#pinnedBytes + bytes <= 32 << 20 && this.#pins.size < 4096);
    const journal = this.#session!.journal.finiteSnapshot(this.#session!); check(journal.seq < 499999 && journal.floor.bytes + 8192 <= MAX_HISTORY);
  }
  async #capture(value: Outcome): Promise<Captured> {
    const outer = { schemaVersion: 1, kind: KIND, valueJson: JSON.stringify(value) }, bytes = jsonLine(outer); this.#room(bytes.length);
    check(bytes.length <= MAX_ARTIFACT); const sha256 = byteHash(bytes), name = PREFIX + sha256 + ".json", ref = { path: join(this.#o.evidenceDirectory, name), sha256, kind: KIND };
    const old = this.#captured.get(sha256); if (old) { check(same(old.value, value)); return old; }
    // A file without its owned journal index remains an orphan; never adopt it after a crash.
    publishJson(this.#o.evidenceDirectory, name, outer, true, () => this.#owned()); check(this.#artifact(ref).equals(bytes));
    this.#session!.journal.append(PREFIX + sha256, KIND, "indexed", { artifact: ref });
    this.#readJournal(); await this.#loadIndices(); this.#owned(); const captured = this.#captured.get(sha256); check(captured); return captured!;
  }
  async #stop(reason: string) {
    this.#controls?.groups.revoke();
    // A failed evidence write or expired read window must not suppress either stop attempt.
    const work = this.#work; this.#work = undefined;
    try {
      let error: unknown;
      try { if (this.#controls) await this.#controls.lifecycle.stop(reason, this.#anchor()); } catch (e) { error = e; }
      try { this.#owned(); const p = this.#session!.ledger.verifiedProjection().projection, stage = p.stages.find(s => s.stageId === this.#manifest.stageId);
        if (!stage?.stopped) this.#session!.ledger.append({ type: "stop-latched", campaignId: this.#manifest.campaignId, stageId: this.#manifest.stageId,
          phase: "stop-normal", reasonCodes: [reason], anchor: this.#anchor() }, new Date(this.#now()).toISOString(), this.#anchor());
      } catch (e) { error = e; }
      if (error) return fail();
    } finally { this.#work = work; }
  }
  async #book(captured: Captured, binding: Binding): Promise<string[]> {
    const ids: string[] = [], session = this.#session!;
    const prefix = session.ledger.verifiedProjection();
    const permit = prefix.projection.events.find(e => e.payload.type === "submission-permitted" && e.payload.reservationId === binding.payload.reservationId);
    check(!permit || permit.payload.type === "submission-permitted");
    this.#links(captured, binding, (permit ?? null) as CostVerificationContext["permitEvent"], { eventSeq: prefix.head.eventSeq + 1, journalAnchor: this.#anchor() });
    const risk = this.#risk(binding, captured.calculation, captured.value.observation);
    if (risk) { await this.#stop(risk); if (risk === "execution-cost-conflict" || risk === "execution-terminal-conflict") return fail(); }
    const history = session.ledger.verifiedProjection().projection.events;
    if (captured.calculation.coverage === "complete") {
      const calculatedIds = new Set(captured.calculation.components.map(c => this.#costId(c)));
      if (history.some(e => e.payload.type === "cost-recognized" && e.payload.reservationId === binding.payload.reservationId && !calculatedIds.has(e.payload.cost.costId))) {
        await this.#stop("execution-cost-conflict"); return fail();
      }
    }
    for (const component of captured.calculation.components) {
      this.#work?.();
      this.#owned(); const p = session.ledger.verifiedProjection().projection, id = this.#costId(component), b = binding.payload;
      const prior = p.events.filter(e => e.payload.type === "cost-recognized" && e.payload.cost.costId === id);
      if (prior.length) {
        const c = (prior[0]!.payload as Extract<BudgetLedgerEvent["payload"], { type: "cost-recognized" }>).cost;
        const { externalCostId: _external, ...facts } = component;
        if (!same({ signedKey: c.signedKey, component: c.component, nativeAsset: c.nativeAsset, chainId: c.chainId, decimals: c.decimals,
          amountUnits: c.amountUnits, chargedUsd: c.chargedUsd, pricingStatus: c.pricingStatus }, facts) || c.reservationId !== b.reservationId) { await this.#stop("execution-cost-conflict"); return fail(); }
        continue;
      }
      const reservation = p.record!.reservations.find(r => r.reservationId === b.reservationId); check(reservation && !reservation.releaseProof);
      const { externalCostId: _external, ...facts } = component;
      const cost: CostIdentity = { costId: id, reservationId: b.reservationId, groupId: b.groupId, allocationId: b.allocationId, ...facts, evidence: [captured.ref] };
      session.ledger.append({ type: "cost-recognized", cost, reservationId: b.reservationId, priorRecognizedUsd: reservation!.recognizedCostUsd,
        recognizedUsd: usdString(usd(reservation!.recognizedCostUsd) + usd(cost.chargedUsd)), remainingCeilingUsd: reservation!.outstandingUsd, recognizedReflectionProof: null },
      new Date(this.#now()).toISOString(), this.#anchor()); ids.push(id);
      const after = session.ledger.verifiedProjection().projection; if (after.violations.length) await this.#stop("execution-cost-budget-violation");
    }
    return ids;
  }
  /** Union stable components across partial observations BEFORE a write can fail; unknown coverage never erases facts. */
  #risk(binding: Binding, calculation: ExecutionCostCalculation, observation: Outcome["observation"], history?: readonly BudgetLedgerEvent[]): string | undefined {
    type Facts = Omit<VerifiedCost, "externalCostId">;
    const costs = new Map<string, Facts>(); let conflict = false, terminalConflict = false;
    const add = (id: string, facts: Facts) => { const old = costs.get(id); if (old && !same(old, facts)) conflict = true; else costs.set(id, facts); };
    const addDerived = (c: VerifiedCost) => { const { externalCostId: _id, ...facts } = c; add(this.#costId(c), facts); };
    for (const e of history ?? this.#session!.ledger.verifiedProjection().projection.events) if (e.payload.type === "cost-recognized" && e.payload.reservationId === binding.payload.reservationId) {
      const c = e.payload.cost; add(c.costId, { signedKey: c.signedKey, component: c.component, nativeAsset: c.nativeAsset, chainId: c.chainId,
        decimals: c.decimals, amountUnits: c.amountUnits, chargedUsd: c.chargedUsd, pricingStatus: c.pricingStatus });
    }
    const quantities = new Map<string, bigint>();
    const remember = (o: Outcome["observation"]) => { if (o.kind === "hl-order-observation.v1") for (const f of o.fills) quantities.set(`${f.oid}/${f.tid}`, exact(f.sz)); };
    remember(observation);
    for (const old of this.#captured.values()) if (old.value.bindingEventSeq === binding.eventSeq) {
      this.#work?.(); remember(old.value.observation);
      old.calculation.components.forEach(addDerived); const a = old.value.observation, b = observation;
      if (a.kind === "hl-order-observation.v1" && b.kind === a.kind) {
        const terminal = (o: HlOrderObservation) => ({ ...o.terminal, order: { ...o.terminal.order, cloid: o.terminal.order.cloid.toLowerCase(),
          origSz: String(exact(o.terminal.order.origSz)), sz: String(exact(o.terminal.order.sz)), limitPx: String(exact(o.terminal.order.limitPx)), triggerPx: String(exact(o.terminal.order.triggerPx)) },
          filled: String(exact(o.terminalFilledSize)) });
        if (!same(terminal(a), terminal(b))) terminalConflict = true;
        const fill = (f: HlOrderObservation["fills"][number]) => { const { fee: _fee, feeToken: _token, builderFee: _builder, feeTrialEscrow: _escrow, ...facts } = f;
          return { ...facts, sz: String(exact(f.sz)), px: String(exact(f.px)), hash: f.hash.toLowerCase(),
            ...(f.cloid !== undefined && { cloid: f.cloid.toLowerCase() }), ...(f.closedPnl !== undefined && { closedPnl: String(exact(f.closedPnl)) }) }; };
        const subset = (partial: HlOrderObservation, complete: HlOrderObservation) => partial.fills.every(f => complete.fills.some(g => f.oid === g.oid && f.tid === g.tid && same(fill(f), fill(g))));
        if (a.quantityCoverage === "verified" && !subset(b, a) || b.quantityCoverage === "verified" && !subset(a, b)) terminalConflict = true;
        for (const f of a.fills) { const next = b.fills.find(x => x.oid === f.oid && x.tid === f.tid); if (!next) continue;
          if (!same(fill(f), fill(next))) terminalConflict = true;
          if (f.feeToken !== undefined && next.feeToken !== undefined && f.feeToken !== next.feeToken) conflict = true;
          for (const field of ["fee", "builderFee", "feeTrialEscrow"] as const)
            if (f[field] !== undefined && next[field] !== undefined && exact(f[field]!) !== exact(next[field]!)) conflict = true;
        }
      } else if (a.kind === "base-receipt-cost.v1" && b.kind === a.kind && a.receipt && b.receipt) {
        if (!same(a.block && { number: a.block.number, hash: a.block.hash, index: a.block.transactionIndex }, b.block && { number: b.block.number, hash: b.block.hash, index: b.block.transactionIndex }) || a.receipt.outcome !== b.receipt.outcome) terminalConflict = true;
        for (const field of ["executionWei", "l1DataWei", "operatorWei", "totalWei"] as const) if (a.receipt[field] !== null && b.receipt[field] !== null && a.receipt[field] !== b.receipt[field]) conflict = true;
      }
    }
    if (observation.kind === "hl-order-observation.v1" && [...quantities.values()].reduce((n, q) => n + q, 0n) > exact(observation.terminalFilledSize)) terminalConflict = true;
    calculation.components.forEach(addDerived);
    if (calculation.coverage === "complete") { const ids = new Set(calculation.components.map(c => this.#costId(c))); if ([...costs.keys()].some(id => !ids.has(id))) conflict = true; }
    if (terminalConflict) return "execution-terminal-conflict";
    if (conflict) return "execution-cost-conflict";
    if (binding.payload.ceilingUsd !== null && [...costs.values()].reduce((n, c) => n + usd(c.chargedUsd), 0n) > usd(binding.payload.ceilingUsd)) return "execution-cost-overrun";
    return undefined;
  }
  /** Run between Engine ticks, after stop, and before any recovery send on restart. Never extends an action's permit. */
  async reconcileStage(input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<FiniteOutcomeReport> {
    if (this.#busy) return fail(); this.#busy = true;
    const controller = new AbortController(), cancel = () => controller.abort(); let timer: ReturnType<typeof setTimeout> | undefined;
    let signal: AbortSignal | undefined;
    try {
      const requested = input.notAfterUtcMs; signal = input.signal;
      const mono = process.hrtime.bigint(), start = this.#now(), until = Math.min(requested, start + 120000);
      check(Number.isSafeInteger(start) && Number.isSafeInteger(until) && until > start && (!signal || signal instanceof AbortSignal) && !signal?.aborted);
      timer = setTimeout(cancel, until - start); signal?.addEventListener("abort", cancel, { once: true });
      const active = () => !controller.signal.aborted && this.#now() >= start && this.#now() < until && process.hrtime.bigint() - mono < BigInt(until - start) * 1000000n;
      this.#work = () => check(active());
      this.#owned();
      this.#readJournal(); await this.#loadIndices(); const original = this.#session!.ledger.verifiedProjection();
      const groups = new Map(original.projection.events.flatMap(e => (e.payload.type === "group-reserved" || e.payload.type === "cleanup-reserve-converted") && e.payload.group.stageId === this.#manifest.stageId ? [[e.payload.group.groupId, e.payload.group.purpose] as const] : []));
      const seen = new Set<string>(), bindings = original.projection.events.filter((e): e is Binding => {
        if (e.payload.type !== "allocation-bound" || !groups.has(e.payload.groupId) || seen.has(e.payload.reservationId)) return false;
        seen.add(e.payload.reservationId); return true;
      }); check(bindings.length <= 256);
      const report: FiniteOutcomeReport = { schemaVersion: 1, kind: "finite-outcome-report.v1", stageId: this.#manifest.stageId,
        throughLedgerSeq: original.head.eventSeq, entries: [], coverage: "complete" };
      // Validate ALL retained binding histories before the first recovered cost or outcome append.
      // With incomplete early observations, checking only the first one would miss conflicts between later complete sets.
      for (const binding of bindings) for (const c of this.#captured.values()) if (c.value.bindingEventSeq === binding.eventSeq) {
        const risk = this.#risk(binding, c.calculation, c.value.observation, original.projection.events);
        if (risk) { await this.#stop(risk); if (risk === "execution-cost-conflict" || risk === "execution-terminal-conflict") return fail(); }
      }
      for (const binding of bindings) {
        this.#owned(); const b = binding.payload, entry: FiniteOutcomeReport["entries"][number] = { reservationId: b.reservationId, keyKind: b.signedKey.kind, observation: null,
          newCostIds: [], gaps: [], actionOutcome: "unknown", outcomeProofEventSeq: null };
        report.entries.push(entry);
        if (!active()) { entry.gaps.push("collection-deadline-or-abort"); continue; }
        if (groups.get(b.groupId) === "cleanup" && b.signedKey.kind !== "evm" && b.signedKey.kind !== "hl-order") { entry.gaps.push("cleanup-outcome-unsupported"); continue; }
        if (b.signedKey.kind !== "evm" && b.signedKey.kind !== "hl-order" &&
          !(b.signedKey.kind === "hl-action" && ["updateIsolatedMargin", "updateLeverage"].includes(b.signedKey.actionKind))) {
          entry.gaps.push("setup-or-key-outcome-unsupported"); continue;
        }
        const permit = original.projection.events.find(e => e.payload.type === "submission-permitted" && e.payload.reservationId === b.reservationId);
        if (!permit) { entry.gaps.push("submission-permit-missing"); continue; }
        if (permit.payload.type !== "submission-permitted") return fail();
        check(permit.payload.purpose === groups.get(b.groupId));
        // A crash between index and cost append must recover known costs even while both venues are offline.
        const retained = [...this.#captured.values()].filter(c => c.value.bindingEventSeq === binding.eventSeq).sort((a, z) => a.seq - z.seq);
        // #book scans the union of retained terminal facts before its first mutation. Proof verification itself is prefix-local.
        for (const c of retained) { entry.newCostIds.push(...await this.#book(c, binding)); entry.observation = c.ref;
          const result = await this.#prove(c, binding); if (result.actionOutcome !== "unknown") Object.assign(entry, result); }
        if (b.signedKey.kind === "hl-action" && entry.actionOutcome === "applied") {
          entry.gaps.push("setup-cost-coverage-unproved"); continue;
        }
        const ref = this.#rows.flatMap(e => (e.kind === "finite-prepared-base" || e.kind === "finite-hl-prepared.v1") ? [e.data.artifact as Artifact] : [])
          .find(r => { let v = JSON.parse(this.#artifact(r).toString("utf8")); if (typeof v.valueJson === "string") v = decodeExecutionJson<any>(v.valueJson); return `prepared-${v.request?.requestSha256}` === b.reservationId; });
        check(ref); const prepared = await this.#prepared(ref!); check(same(this.#budgetKey(prepared), b.signedKey) && prepared.groupId === b.groupId && prepared.allocationId === b.allocationId &&
          (prepared.cleanup ? "cleanup" : "ordinary") === groups.get(b.groupId));
        this.#owned(); const before = this.#session!.journal.finiteSnapshot(this.#session!), ledgerBefore = this.#session!.ledger.verifiedProjection().head;
        let observation: Outcome["observation"];
        try {
          this.#room();
          if (prepared.setup) {
            const collected = await this.#collectSetup(prepared, before.seq, until, controller.signal);
            if (!collected.observation) { entry.gaps.push(collected.gap!); continue; } observation = collected.observation;
          } else if (prepared.request.kind === "prepared-evm-request.v1" && prepared.key.kind === "baseTx") observation = await this.#receipts.observe(prepared.request, prepared.key, { minimumConfirmations: 1, signal: controller.signal });
          else { check(this.#orders && prepared.key.kind === "hlOrder"); if (prepared.key.kind !== "hlOrder" || !this.#orders) return fail();
            observation = await this.#orders.observe(prepared.key, { notAfterUtcMs: until, signal: controller.signal }); this.#orders.resolve(observation); }
        } catch { entry.gaps.push("source-observation-unavailable"); continue; }
        this.#owned(); check(equal(before, this.#session!.journal.finiteSnapshot(this.#session!)) && equal(ledgerBefore, this.#session!.ledger.verifiedProjection().head));
        if (!active()) { entry.gaps.push("collection-deadline-or-abort"); continue; }
        const risk = this.#risk(binding, this.#calculate(prepared, observation), observation);
        if (risk) this.#controls?.groups.revoke();
        if (risk === "execution-terminal-conflict") { await this.#stop(risk); return fail(); }
        let captured: Captured;
        try { captured = await this.#capture({ stageId: this.#manifest.stageId, manifestSha256: this.#o.manifest.sha256, prepared: ref!, keyJson: JSON.stringify(prepared.key),
          bindingEventSeq: binding.eventSeq, permitEventSeq: permit.eventSeq, journalBefore: { seq: before.seq, floor: before.floor }, observation }); }
        finally { if (risk) await this.#stop(risk); }
        if (risk === "execution-cost-conflict") return fail();
        entry.observation = captured.ref; entry.gaps.push(...captured.calculation.gaps); entry.newCostIds.push(...await this.#book(captured, binding));
        const result = await this.#prove(captured, binding); if (result.actionOutcome !== "unknown") Object.assign(entry, result);
        if (prepared.request.kind === "prepared-evm-request.v1" && ["executor-open", "executor-close"].includes(prepared.request.builder?.terms.kind ?? "")) entry.gaps.push("base-swap-economics-unreconciled");
      }
      report.coverage = report.entries.some(e => e.gaps.length) ? "partial" : "complete";
      if (!active()) { report.coverage = "partial"; for (const e of report.entries) e.gaps.push("collection-deadline-or-abort"); }
      return frozen(report);
    } catch { return fail(); }
    finally { this.#work = undefined; this.#busy = false; cancel(); signal?.removeEventListener("abort", cancel); if (timer) clearTimeout(timer); }
  }
}
Object.freeze(FiniteOutcomeCollector.prototype);
