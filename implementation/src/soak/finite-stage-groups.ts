/** Concrete reservation issuer for the first prefunded, no-bridge stage. No signing or physical submission authority. */
import { encodeExecutionJson, decodeExecutionJson } from "./finite-execution-json.ts";
import { join } from "node:path";
import { existsSync, lstatSync, opendirSync } from "node:fs";
import { z } from "zod";
import { formatUnits, parseTransaction, serializeTransaction } from "viem";
import { parseConfig } from "../config/load.ts";
import { configHash, EPISODE_KIND, episodeEntrySchema } from "../engine/types.ts";
import { fold, type EpisodeState } from "../engine/episode.ts";
import type { GroupAdmission, GroupAdmissionRequest, GroupAdmissionReceipt } from "../engine/group-admission.ts";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { SubmissionDeniedError } from "../exec/admission.ts";
import { BaseNativeCostSource, preparedEvmEncoding, type BaseNativeCostPolicy, type BaseNativeQuote } from "./base-native-costs.ts";
import type { NativeCostRpc } from "./native-cost-rpc.ts";
import { assertFiniteSession, type FiniteStorageSession } from "./finite-storage.ts";
import { LifecycleController, type SafetySample } from "./lifecycle.ts";
import { byteHash, canonicalDirectory, equal, physical, publishJson, jsonLine, readExactFile } from "./finite-storage-io.ts";
import { parseUtc, usd, usdString } from "./primitives.ts";
import type { Anchor, Artifact, BudgetLedgerEvent, ChildAllocation, GroupReservation, RunManifest } from "./types.ts";

const amount = z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/);
const slot = z.strictObject({ maximumRequests: z.number().int().min(1).max(64), economicCeilingUsd: amount });
export const finiteGroupPolicySchema = z.strictObject({
  schemaVersion: z.literal(1), kind: z.literal("finite-no-bridge-envelopes.v1"),
  nativePolicySha256: z.string().regex(/^[a-f0-9]{64}$/),
  maxNotionalUsd: amount,
  evm: z.strictObject({ gas: z.string().regex(/^[1-9][0-9]{0,7}$/), maxFeePerGas: z.string().regex(/^[1-9][0-9]{0,12}$/),
    maxPriorityFeePerGas: z.string().regex(/^(0|[1-9][0-9]{0,12})$/), calldataBytes: z.number().int().min(0).max(65536) }),
  operations: z.strictObject({ resizeLong: slot, borrow: slot, repay: slot, resizeShort: slot, addMargin: slot, removeMargin: slot }),
  cleanup: z.strictObject({ maximumEvmRequests: z.number().int().min(1).max(128), economicCeilingUsd: amount,
    program: z.strictObject({ base: slot, hl: slot }).optional() }),
  preparedEvmPolicyArtifact: z.strictObject({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), kind: z.literal("finite-base-preparation-policy.v1") }).optional(),
  preparedHlPolicyArtifact: z.strictObject({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), kind: z.literal("finite-hl-owner-policy.v1") }).optional(),
  minimumNativeBalanceWei: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
});
export type FiniteGroupPolicy = z.infer<typeof finiteGroupPolicySchema>;
const fail = (): never => { throw new SubmissionDeniedError("verification-failed"); };
const branded = new WeakSet<object>();
/** All facades sharing one genuine live session share irreversible ordinary revocation. */
const ordinaryRevoked = new WeakSet<FiniteStorageSession>();
const check = (ok: unknown): void => { if (!ok) fail(); };
const evmKinds = new Set(["resizeLong", "borrow", "repay"]);
const freeze = <T>(x: T): T => { if (x && typeof x === "object") { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };

export interface ReservedPlan {
  schemaVersion: 1; kind: "finite-reserved-plan.v1"; groupId: string; planFingerprint: string;
  /** Full private engine request is retained as a bounded JSON string; it contains fractional economic values. */
  engineRequestJson: string; policySha256: string; nativeEnvelope: BaseNativeQuote;
  syntheticPricing: { gas: string; maxFeePerGas: string; maxPriorityFeePerGas: string; calldataBytes: number; nonce: number };
}

export interface FiniteCleanupProgram {
  schemaVersion: 1; kind: "finite-cleanup-program.v1"; groupId: string; policySha256: string; manifestSha256: string;
  stop: { eventSeq: number; eventSha256: string }; stopAnchor: Anchor; cleanupStartedAt: string; cleanupDeadlineAt: string;
  originalReserve: Extract<import("./types.ts").BudgetLedgerEvent["payload"], { type: "exit-reserve-updated" }>;
  pricingRequest: PreparedEvmRequest;
  nativeEnvelope: BaseNativeQuote;
}
export interface FiniteCleanupAdmission {
  schemaVersion: 1; kind: "finite-cleanup-admission.v1"; programEvidence: Artifact; allocationId: "base-flat" | "hl-flat";
  engineRequestJson: string;
}
type CleanupOrigin = { episode: string; step: number; attempt: number };

/**
 * Owns the actual group-admission callback and actual ledger append. Operation envelopes are reviewed ceilings,
 * not promises that later calls will fit. A downstream preparer MUST verify actual request economics and native
 * quotes against these allocations. This issuer never binds a signed key, grants a permit or releases liability.
 */
export interface FinitePlanReservationOptions {
  session: FiniteStorageSession; lifecycle: LifecycleController; evidenceDirectory: string;
  rpc: NativeCostRpc; nativePolicy: BaseNativeCostPolicy;
  /** Independently observed supervisor/freshness state; same source must serve the physical admission boundary. */
  sample(): SafetySample;
}

/** Only a constructed issuer using the same captured dependencies can be shared by venue registrars. */
export function assertFinitePlanReservations(value: FinitePlanReservations, input: FinitePlanReservationOptions, captured: FinitePlanReservationOptions = input): void {
  check(branded.has(value) && Object.getPrototypeOf(value) === FinitePlanReservations.prototype);
  value.assertBinding(captured.session, captured.lifecycle, captured.evidenceDirectory, input, captured);
}

/** Identity-only composition for explicitly purpose-checked registrars. Never restores ordinary admission. */
export function assertFinitePlanReservationsOwnership(value: FinitePlanReservations, input: FinitePlanReservationOptions, captured: FinitePlanReservationOptions = input): void {
  check(branded.has(value) && Object.getPrototypeOf(value) === FinitePlanReservations.prototype);
  value.assertOwnershipBinding(captured.session, captured.lifecycle, captured.evidenceDirectory, input, captured);
}

export class FinitePlanReservations {
  readonly groupAdmission!: GroupAdmission;
  readonly policy!: Readonly<FiniteGroupPolicy>;
  readonly #journal!: FiniteStorageSession["journal"];
  readonly #ledger!: FiniteStorageSession["ledger"];
  readonly #storeHandle!: FiniteStorageSession["store"];
  readonly #source!: BaseNativeCostSource;
  readonly #manifest!: RunManifest;
  readonly #policyArtifact!: Artifact;
  readonly #nativePolicyArtifact!: Artifact;
  readonly #directoryIdentity!: { dev: string; ino: string };
  #busy = false;
  #stopping = false;
  #revoked = false;
  #latestAdmission?: GroupAdmissionRequest;
  #latestCleanup?: { request: GroupAdmissionRequest; admissionEvidence: Artifact };
  readonly #input!: FinitePlanReservationOptions;
  readonly #sampleCallable!: FinitePlanReservationOptions["sample"];
  readonly #options!: Readonly<FinitePlanReservationOptions>;
  constructor(input: FinitePlanReservationOptions) {
    try {
      this.#input = input; this.#sampleCallable = input.sample;
      this.#options = Object.freeze({ ...input, sample: this.#sampleCallable.bind(input), rpc: Object.freeze({ url: input.rpc.url, dispatch: input.rpc.dispatch ?? fetch }), nativePolicy: freeze(structuredClone(input.nativePolicy)) });
      const options = this.#options;
      assertFiniteSession(options.session); check(options.lifecycle instanceof LifecycleController);
      this.#journal = options.session.journal; this.#ledger = options.session.ledger; this.#storeHandle = options.session.store;
      const binding = options.session.binding();
      const projection = this.#ledger.verifiedProjection().projection;
      const stage = projection.stages.find(s => s.stageId === binding.stageId);
      check(stage && !stage.closed && stage.manifest.sha256 === binding.manifestSha256);
      this.#manifest = freeze(structuredClone(stage!.origin.manifest));
      check(projection.stages.length === 1 && this.#manifest.stageOrdinal === 0 && this.#manifest.parentStageId === null &&
        this.#manifest.parentRunIds.length === 0 && this.#manifest.previousStageResult === null);
      // This first-stage profile has no migration of a preexisting execution journal. Reject it before any ordinary permission.
      const intents = this.#journal.actions(EPISODE_KIND).flatMap(a => a.steps).filter(e => e.step.endsWith(":intent"));
      check(intents.every(e => e.seq > this.#manifest.preflightAnchor.seq));
      const enrolledGroups = projection.events.some(e => (e.payload.type === "group-reserved" || e.payload.type === "cleanup-reserve-converted") && e.payload.group.stageId === binding.stageId);
      check(enrolledGroups || intents.length === 0);
      check(this.#manifest.normalDurationSeconds === 600 && this.#manifest.identity.chainId === 8453 && ["mainnet", "fork"].includes(this.#manifest.identity.network));
      check(this.#manifest.identity.hlAccount.toLowerCase() === this.#manifest.identity.hlSigner.toLowerCase() &&
        this.#manifest.entryPolicy === "start-from-flat" && this.#manifest.exitPolicy === "flatten-no-consolidation");
      options.lifecycle.assertDispatchBinding(this.#storeHandle, options.session.writer(), this.#manifest,
        binding.manifestSha256, stage!.origin.manifestIntentSha256);
      // A stopped owner may reconstruct the stop record, but never ordinary entitlement.
      this.#revoked = ordinaryRevoked.has(options.session) || stage!.stopped || !["preflight", "observe"].includes(options.lifecycle.snapshot().state.phase);
      if (this.#revoked) ordinaryRevoked.add(options.session);
      this.#policyArtifact = this.#manifest.budget.ordinaryAdmissionPolicyArtifact;
      const raw = readExactFile(this.#policyArtifact.path, 64 << 10);
      check(byteHash(raw) === this.#policyArtifact.sha256);
      this.policy = freeze(finiteGroupPolicySchema.parse(JSON.parse(raw.toString("utf8"))));
      this.#checkOwnedHistory(projection.events);
      check(usd(this.policy.maxNotionalUsd) > 0n && usd(this.policy.maxNotionalUsd) <= usd("1000000") &&
        BigInt(this.policy.evm.maxPriorityFeePerGas) <= BigInt(this.policy.evm.maxFeePerGas));
      for (const x of [...Object.values(this.policy.operations), this.policy.cleanup]) check(usd(x.economicCeilingUsd) <= usd("15"));
      const program = this.policy.cleanup.program;
      if (program) check(program.base.maximumRequests <= this.policy.cleanup.maximumEvmRequests &&
        usd(program.base.economicCeilingUsd) + usd(program.hl.economicCeilingUsd) <= usd(this.policy.cleanup.economicCeilingUsd));
      this.#source = new BaseNativeCostSource(options.rpc, options.nativePolicy, () => this.#now());
      check(this.policy.nativePolicySha256 === configHash(this.#source.policy));
      this.#nativePolicyArtifact = this.#manifest.budget.nativeReservePolicyArtifact;
      const nativeBytes = readExactFile(this.#nativePolicyArtifact.path, 64 << 10);
      check(byteHash(nativeBytes) === this.#nativePolicyArtifact.sha256 && configHash(JSON.parse(nativeBytes.toString("utf8"))) === this.policy.nativePolicySha256);
      check(byteHash(options.evidenceDirectory) === this.#manifest.evidenceDirectory.canonicalPathSha256);
      canonicalDirectory(options.evidenceDirectory);
      const stat = lstatSync(options.evidenceDirectory, { bigint: true });
      check(stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o7777n) === 0o700n);
      this.#directoryIdentity = physical(stat);
      this.#assertOwned();
      this.groupAdmission = Object.freeze({ maxSnapshotAgeMs: this.#manifest.maxAccountingAgeSeconds * 1000,
        admit: (request: GroupAdmissionRequest) => this.#admit(request) });
      branded.add(this); Object.freeze(this);
    } catch { fail(); }
  }

  /** Refuse a resolver composed with another storage owner or lifecycle. No public values can substitute. */
  /** Enrollment/reconstruction refuses legacy keys; exact execution proof remains each venue owner's responsibility. */
  #checkOwnedHistory(events: readonly BudgetLedgerEvent[]): void {
    const episodes = this.#journal.actions(EPISODE_KIND).map(a => a.steps.map(e => episodeEntrySchema.parse(e)));
    const intents = episodes.flat().filter(e => e.phase === "intent"); check(intents.length <= 256);
    if (!intents.length) return;
    const preparations = this.#journal.actions().filter(a => a.kind === "finite-prepared-base" || a.kind === "finite-hl-prepared.v1").map(a => {
      check(a.steps.length === 1); const ref = a.steps[0]!.data.artifact as Artifact, base = a.kind === "finite-prepared-base";
      check(ref && ref.kind === (base ? "finite-prepared-base.v1" : "finite-hl-prepared.v1") &&
        a.id === `${base ? "prepared" : "finite-hl"}-${ref.sha256}` && ref.path === join(this.#options.evidenceDirectory, `${a.id}.json`));
      const bytes = readExactFile(ref.path, 2 << 20); check(byteHash(bytes) === ref.sha256);
      const outer = JSON.parse(bytes.toString("utf8")), value = base ? outer : decodeExecutionJson<any>(outer.valueJson);
      check(equal(value.policy, base ? this.policy.preparedEvmPolicyArtifact : this.policy.preparedHlPolicyArtifact));
      return { value, seq: a.steps[0]!.seq };
    }); check(preparations.length <= 256);
    for (const e of intents) {
      if (e.phase !== "intent") return fail(); const k = e.data.key;
      check(k.kind === "baseTx" || k.kind === "hlOrder" || k.kind === "hlMargin" || k.kind === "hlLeverage");
      const nonce = k.kind === "baseTx" ? k.nonce : "signed" in k ? k.signed?.nonce : undefined;
      const matches = preparations.filter(p => {
        const r = p.value.request;
        if (!(r?.origin.episode === e.id && r.origin.step === e.index && r.origin.attempt === e.data.attempt && r.nonce === nonce && p.seq < e.seq)) return false;
        if (k.kind === "baseTx") {
          const { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = parseTransaction(k.raw);
          return r.kind === "prepared-evm-request.v1" && r.deadline === k.deadline && r.cancelOf === (k.cancelOf ?? null) && serializeTransaction(unsigned) === preparedEvmEncoding(r).unsigned;
        }
        return "signed" in k && k.signed && r.kind === "prepared-hl-request.v1" && r.expiresAfter === k.signed.expiresAfter && JSON.stringify(r.action) === JSON.stringify(k.signed.action);
      }); check(matches.length === 1);
      const v = matches[0]!.value, r = v.request, { requestSha256, ...body } = r; check(requestSha256 === configHash(body));
      const groups = events.filter(x => (x.payload.type === "group-reserved" || x.payload.type === "cleanup-reserve-converted") && x.payload.group.groupId === v.groupId);
      check(groups.length === 1); const gp = groups[0]!.payload;
      check((gp.type === "group-reserved" || gp.type === "cleanup-reserve-converted") && gp.group.stageId === this.#manifest.stageId);
      const ep = fold(episodes.find(rows => rows[0]?.id === e.id)!), step = ep.steps.find(x => x.index === e.index)!;
      const ordinal = step.intents.findIndex(x => configHash(x.key) === configHash(k));
      if (step.settled.some(x => x.intent === ordinal)) {
        const rid = `prepared-${requestSha256}`, bindings = events.filter(x => x.payload.type === "allocation-bound" && x.payload.reservationId === rid);
        const permits = events.filter(x => x.payload.type === "submission-permitted" && x.payload.reservationId === rid);
        check(bindings.length === 1 && permits.length === 1);
        const b = bindings[0]!.payload, permit = permits[0]!.payload;
        check(b.type === "allocation-bound" && permit.type === "submission-permitted" && permit.bindingEventSeq === bindings[0]!.eventSeq &&
          b.groupId === v.groupId && b.allocationId === v.allocationId && equal(b.signedKey, permit.signedKey));
        if (b.type !== "allocation-bound") return fail();
        check(k.kind === "baseTx" ? b.signedKey.kind === "evm" && b.signedKey.transactionHash === k.hash && b.signedKey.nonce === String(k.nonce) :
          b.signedKey.kind !== "evm" && "nonce" in b.signedKey && b.signedKey.nonce === String(nonce) &&
          (k.kind !== "hlOrder" || b.signedKey.kind === "hl-order" && b.signedKey.cloid === k.cloid));
      }
    }
  }
  assertBinding(session: FiniteStorageSession, lifecycle: LifecycleController, directory: string, input?: FinitePlanReservationOptions, captured: FinitePlanReservationOptions | undefined = input): void {
    this.assertOwnershipBinding(session, lifecycle, directory, input, captured); this.#assertOrdinary();
  }
  /** Identity only. This does not restore ordinary authority or grant cleanup execution permission. */
  assertOwnershipBinding(session: FiniteStorageSession, lifecycle: LifecycleController, directory: string, input?: FinitePlanReservationOptions, captured: FinitePlanReservationOptions | undefined = input): void {
    check(session === this.#options.session && lifecycle === this.#options.lifecycle && directory === this.#options.evidenceDirectory);
    if (input) check(input === this.#input && captured?.sample === this.#sampleCallable &&
      captured.rpc.url === this.#options.rpc.url && (captured.rpc.dispatch ?? fetch) === this.#options.rpc.dispatch &&
      equal(captured.nativePolicy, this.#options.nativePolicy));
    this.#assertOwned();
  }
  /** Latest successfully sealed request only. Metadata, not authority: resolve and validate the durable group separately. */
  admittedRequest(episode: string, step: number, attempt: number): GroupAdmissionRequest {
    this.#assertOwned(); this.#assertOrdinary();
    const r = this.#latestAdmission;
    check(r && r.episode.id === episode && r.next.index === step && r.next.attempt === attempt);
    return r!;
  }
  /** Immediate in-memory revocation. The owning runtime must also durably latch the ledger/lifecycle stop. */
  revoke(): void { this.#revoked = true; ordinaryRevoked.add(this.#options.session); }
  #assertOrdinary(): void { check(!this.#revoked && !ordinaryRevoked.has(this.#options.session)); }

  /**
   * Revoke synchronously, then make lifecycle -> ledger stop durable under the same owner.
   * Reopen can complete a missing ledger stop using the original lifecycle window. A ledger-only
   * stop cannot acquire a newer window. The returned evidence grants no cleanup or send authority.
   */
  async stopOrdinary(reason: string) {
    this.revoke();
    if (this.#stopping) return fail(); this.#stopping = true;
    try {
      check(typeof reason === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(reason));
      const { session, lifecycle } = this.#options;
      const before = this.#stopView(), ordinary = ["preflight", "observe"].includes(before.control.state.phase);
      check(!before.stage.stopped || !ordinary);
      if (ordinary) await lifecycle.stop(reason, { seq: before.journal.seq, prefixSha256: before.journal.floor.sha256,
        observedAt: new Date(this.#now()).toISOString() });
      const stopped = this.#stopView(), window = stopped.control.state.window;
      check(!["preflight", "observe"].includes(stopped.control.state.phase) && window.normalEndAnchor && window.cleanupStartedAt && window.cleanupDeadlineAt);
      if (!ordinary) check(equal(window.normalEndAnchor, before.control.state.window.normalEndAnchor) &&
        window.cleanupStartedAt === before.control.state.window.cleanupStartedAt && window.cleanupDeadlineAt === before.control.state.window.cleanupDeadlineAt);
      if (!stopped.stage.stopped) {
        const at = new Date(this.#now()).toISOString(), current = this.#anchor();
        this.#ledger.append({ type: "stop-latched", campaignId: this.#manifest.campaignId, stageId: this.#manifest.stageId,
          phase: "stop-normal", reasonCodes: stopped.control.state.stopReasons, anchor: window.normalEndAnchor! }, at, current);
      }
      const final = this.#stopView(), first = final.ledger.projection.events.find(e => e.payload.type === "stop-latched" &&
        e.payload.stageId === this.#manifest.stageId && e.payload.campaignId === this.#manifest.campaignId);
      check(final.stage.stopped && first?.payload.type === "stop-latched" &&
        first.payload.anchor.seq === window.normalEndAnchor!.seq && first.payload.anchor.prefixSha256 === window.normalEndAnchor!.prefixSha256 &&
        parseUtc(first.at) >= parseUtc(window.cleanupStartedAt!) && equal(final.control, stopped.control));
      return freeze(structuredClone({ lifecycle: final.control, ledgerStop: { eventSeq: first!.eventSeq, eventSha256: first!.eventSha256 },
        stopAnchor: window.normalEndAnchor!, cleanupStartedAt: window.cleanupStartedAt!, cleanupDeadlineAt: window.cleanupDeadlineAt! }));
    } catch { return fail(); }
    finally { this.#stopping = false; }
  }

  #stopView() {
    this.#assertOwned();
    const { session, lifecycle } = this.#options, journal = this.#journal.finiteSnapshot(session), control = lifecycle.snapshot();
    const ledger = this.#ledger.verifiedProjection(), stage = ledger.projection.stages.find(s => s.stageId === this.#manifest.stageId);
    check(stage && !stage.closed && stage.manifest.sha256 === session.binding().manifestSha256 &&
      equal(control, this.#storeHandle.verifiedCurrent(session)));
    lifecycle.assertDispatchBinding(this.#storeHandle, session.writer(), this.#manifest, session.binding().manifestSha256, stage!.origin.manifestIntentSha256);
    check(equal(control, lifecycle.snapshot()));
    this.#storeHandle.assertCurrent(session, control); this.#ledger.assertCurrentHead(session, ledger.head);
    check(equal(journal, this.#journal.finiteSnapshot(session))); this.#assertOwned();
    return { journal, control, ledger, stage: stage! };
  }
  #sample(): SafetySample {
    try {
      const value = this.#options.sample();
      if (value instanceof Promise) { void value.catch(() => {}); return fail(); }
      return structuredClone(value);
    } catch { return fail(); }
  }
  #now(): number { return parseUtc(this.#options.lifecycle.dispatchClock().utc); }
  #assertOwned(): void {
    this.#options.session.assertOwnership();
    canonicalDirectory(this.#options.evidenceDirectory);
    const st = lstatSync(this.#options.evidenceDirectory, { bigint: true });
    check(equal(physical(st), this.#directoryIdentity) && (st.mode & 0o7777n) === 0o700n && st.uid === BigInt(process.getuid!()));
    check(byteHash(readExactFile(this.#policyArtifact.path, 64 << 10)) === this.#policyArtifact.sha256);
    check(byteHash(readExactFile(this.#nativePolicyArtifact.path, 64 << 10)) === this.#nativePolicyArtifact.sha256);
  }
  #anchor(): Anchor {
    const snap = this.#journal.finiteSnapshot(this.#options.session);
    return { seq: snap.seq, prefixSha256: snap.floor.sha256, observedAt: new Date(this.#now()).toISOString() };
  }
  #store(value: ReservedPlan): Artifact {
    const expected = jsonLine(value), name = `plan-${value.groupId}-${byteHash(expected)}.json`, path = join(this.#options.evidenceDirectory, name);
    if (!existsSync(path)) publishJson(this.#options.evidenceDirectory, name, value, true, () => this.#assertOwned());
    const raw = readExactFile(path, 1 << 20); check(raw.equals(expected)); this.#assertOwned();
    check(equal(JSON.parse(raw.toString("utf8")), value));
    return { path, sha256: byteHash(raw), kind: value.kind };
  }
  #identity(r: Pick<GroupAdmissionRequest, "episode">): { id: string; fingerprint: string } {
    // Excludes changing observations/attempts/step progress, while retaining the actual plan revision and all exact sizes.
    const e = r.episode;
    const fingerprint = configHash({ kind: "finite-engine-plan.v1", identity: this.#manifest.identity, stage: this.#manifest.stageId,
      campaign: this.#manifest.campaignId, episode: e.id, plan: e.plan, planBase: e.planBase, planned: e.planned, replans: e.replans,
      goal: e.goal, planGoal: e.planGoal, configSha256: e.configHash });
    return { id: `group-${fingerprint}`, fingerprint };
  }
  #validate(r: GroupAdmissionRequest, cleanup = false, historical = false): void {
    this.#assertOwned(); if (!cleanup) this.#assertOrdinary();
    const { requestSha256, ...body } = r;
    check(r.schemaVersion === 1 && r.kind === "engine-group-admission.v1" && configHash(body) === requestSha256);
    const anchor = this.#anchor(), entries = this.#journal.action(r.episode.id)?.steps;
    check(Number.isSafeInteger(r.journalSequence) && r.journalSequence >= 0 &&
      (historical ? anchor.seq >= r.journalSequence : anchor.seq === r.journalSequence) && entries && entries.every(e => e.kind === EPISODE_KIND));
    const actual = fold(entries!.filter(e => !historical || e.seq <= r.journalSequence).map(e => episodeEntrySchema.parse(e)));
    check(configHash(actual) === configHash(r.episode) && actual.configHash === this.#manifest.build.configSha256 &&
      actual.configHash === configHash(actual.config) && !actual.end && !actual.halted && !actual.unplanned && actual.open.length === 0);
    const rawConfig = structuredClone(actual.config) as Record<string, any>;
    delete rawConfig.rebalance;
    for (const market of Object.values(rawConfig.markets) as any[]) for (const side of ["lending", "perp"]) delete market.rebalance[side].target;
    const cfg = parseConfig(rawConfig), market = cfg.markets[cfg.strategy.market]!;
    check(configHash(cfg) === actual.configHash);
    check(market && market.chain === "base" && market.protocol === "morpho-blue" && cfg.chains[market.chain]!.chainId === 8453 &&
      (cfg.mode === "live" ? "mainnet" : cfg.mode) === this.#manifest.identity.network &&
      market.marketId?.toLowerCase() === this.#manifest.identity.marketId.toLowerCase() && market.hedge.coin === this.#manifest.identity.hedgeCoin);
    // This profile rejects the COMPLETE plan before staging. Filtering out just the bridge step is unsafe.
    check(actual.plan.steps.length > 0 && actual.plan.steps.length <= 16 && actual.plan.steps.every(s => s.kind !== "bridge" &&
      (s.kind !== "resizeLong" || !s.keep)) && actual.staged.chainUsd === 0 && actual.staged.hlUsd === 0);
    if (cleanup) {
      check(this.policy.cleanup.program && actual.goal.kind === "flat" && actual.plan.kind === "flat" &&
        actual.goal.consolidate !== true && actual.planGoal.kind === "flat" && actual.planGoal.consolidate !== true &&
        actual.plan.steps.length <= 2 && actual.plan.steps.every(s => s.kind === "resizeLong" ? s.collateral === 0 && s.keep === undefined : s.kind === "resizeShort" && s.size === 0) &&
        new Set(actual.plan.steps.map(s => s.kind)).size === actual.plan.steps.length);
      const pos = r.snapshot.balances.lendingPosition, p = r.snapshot.policy;
      check(pos && [pos.collateral, pos.debt, pos.borrowShares].every(n => typeof n === "bigint" && n >= 0n) && p.walletCollateral === 0 &&
        Number(formatUnits(pos.collateral, market.collateral.decimals)) === p.collateral && Number(formatUnits(pos.debt, market.loan.decimals)) === p.debt);
      check((pos.collateral === 0n && pos.debt === 0n && pos.borrowShares === 0n) || (pos.collateral > 0n && pos.debt > 0n && pos.borrowShares > 0n));
      if (r.next.step.kind === "resizeShort") check(pos.collateral === 0n && pos.debt === 0n && pos.borrowShares === 0n);
      // All engine episodes must have settled their keys. Venue orders/receipts remain the concrete owners' responsibility.
      if (!historical) for (const action of this.#journal.actions(EPISODE_KIND)) check(fold(action.steps.map(e => episodeEntrySchema.parse(e))).open.length === 0);
      const prior = actual.steps.find(s => s.index === r.next.index);
      check(r.next.attempt === Math.max(-1, ...prior?.intents.map(i => i.attempt) ?? [], ...prior?.failed.map(f => f.attempt) ?? [],
        ...prior?.faults.map(f => f.attempt) ?? []) + 1);
    } else check(["start", "run"].includes(actual.goal.kind) && ["start", "recentre", "hedge", "none"].includes(actual.plan.kind));
    check(!r.snapshot.down.base && !r.snapshot.down.hl && !r.snapshot.policy.cross && r.snapshot.inFlight.length === 0 &&
      !r.snapshot.policy.inFlight && r.snapshot.staged.chainUsd === 0 && r.snapshot.staged.hlUsd === 0);
    const read = r.readWindow, at = this.#now(), times = [read?.startedAtMs, read?.completedAtMs, r.snapshot.prices.ts, r.snapshot.hlAt, r.observedAtMs];
    check(read && times.every(t => Number.isSafeInteger(t) && t! <= at && at - t! < this.groupAdmission.maxSnapshotAgeMs) &&
      read!.startedAtMs <= read!.completedAtMs && read!.completedAtMs <= r.observedAtMs);
    if (cleanup) check(times.every(t => t! >= 0) && read!.startedMonotonicMs >= 0 &&
      Number.isFinite(read!.completedMonotonicMs) && read!.completedMonotonicMs >= read!.startedMonotonicMs &&
      r.snapshot.prices.ts <= read!.completedAtMs && r.snapshot.hlAt! <= read!.completedAtMs &&
      (historical || performance.now() >= read!.completedMonotonicMs));
    // Persisted process-relative performance.now() values are not compared across process restart. Cleanup resolution
    // retains the original UTC source cutoff and also seals the original program deadline against the lifecycle's boot clock.
    check(Number.isFinite(read!.startedMonotonicMs) && (historical || (performance.now() - read!.startedMonotonicMs >= 0 &&
      performance.now() - read!.startedMonotonicMs < this.groupAdmission.maxSnapshotAgeMs)));
    const p = r.snapshot.policy;
    check([p.collateral, p.short, p.debt, p.wallet, p.freeMargin, p.oracle, p.mark, p.ratio].every(n => Number.isFinite(n) && n >= 0) &&
      p.oracle > 0 && p.mark > 0 && p.ratio > 0);
    const max = Number(this.policy.maxNotionalUsd);
    check(Number.isFinite(p.walletCollateral ?? 0) && (p.walletCollateral ?? 0) >= 0 &&
      (p.collateral + (p.walletCollateral ?? 0)) * p.oracle <= max && p.short * p.mark <= max);
    check(actual.plan.steps.every(s => s.kind === "resizeLong" ? s.collateral * p.oracle <= max : s.kind === "resizeShort" ? s.size * p.mark <= max : s.kind === "bridge" || s.usd <= max));
    const remaining = actual.plan.steps.map((step, i) => ({ index: actual.planBase + i, step }))
      .filter(s => !actual.steps.find(t => t.index === s.index)?.done);
    remaining.sort((a, b) => Number(!evmKinds.has(a.step.kind)) - Number(!evmKinds.has(b.step.kind)) || a.index - b.index);
    check(configHash(remaining) === configHash(r.remaining) && r.remaining.length > 0 &&
      r.remaining[0]!.index === r.next.index && configHash(r.remaining[0]!.step) === configHash(r.next.step));
  }

  async #admit(input: GroupAdmissionRequest): Promise<GroupAdmissionReceipt> {
    if (this.#busy) fail(); this.#busy = true;
    try {
      const r = freeze(structuredClone(input));
      if (r.episode.goal.kind === "flat") return await this.#admitCleanup(r);
      this.#validate(r);
      const { session, lifecycle } = this.#options, { id, fingerprint } = this.#identity(r);
      const before = this.#ledger.verifiedProjection(), existing = before.projection.events.find(e =>
        e.payload.type === "group-reserved" && e.payload.group.groupId === id);
      if (existing?.payload.type === "group-reserved") { this.#verifyRetained(r, existing.payload.group); return this.#remember(r, existing.payload.group); }
      check(r.episode.steps.filter(s => s.index >= r.episode.planBase).every(s => !s.done && s.intents.length === 0 && s.failed.length === 0));
      const stage = before.projection.stages.find(s => s.stageId === this.#manifest.stageId)!;
      check(!stage.stopped && !stage.closed);
      const start = this.#now(), requestedUntil = Math.min(parseUtc(stage.lease.expiresAt), start + this.groupAdmission.maxSnapshotAgeMs);
      lifecycle.assertDispatch("ordinary", this.#sample(), new Date(requestedUntil).toISOString());
      const shape = { ...this.policy.evm, nonce: Number.MAX_SAFE_INTEGER };
      const pricing: Omit<PreparedEvmRequest, "requestSha256"> = { schemaVersion: 1, kind: "prepared-evm-request.v1", chainId: 8453,
        account: this.#manifest.identity.evmAccount as `0x${string}`, to: this.#manifest.identity.evmAccount as `0x${string}`,
        data: `0x${"ff".repeat(shape.calldataBytes)}`, value: "0", nonce: shape.nonce, gas: shape.gas, maxFeePerGas: shape.maxFeePerGas,
        maxPriorityFeePerGas: shape.maxPriorityFeePerGas, deadline: requestedUntil, cancelOf: null, builder: null,
        origin: { episode: r.episode.id, step: r.next.index, attempt: r.next.attempt, operation: "settlement", ordinal: null, total: null } };
      check(Number.isSafeInteger(r.snapshot.prices.block) && r.snapshot.prices.block! >= 0);
      const quote = await this.#source.quote({ ...pricing, requestSha256: configHash(pricing) },
        { minimumBlock: BigInt(r.snapshot.prices.block!), notAfterUtcMs: requestedUntil });
      this.#validate(r); this.#ledger.assertCurrentHead(session, before.head);
      const at = new Date(this.#now()).toISOString(), anchor = this.#anchor();
      const expiry = new Date(Math.min(quote.notAfterUtcMs, requestedUntil)).toISOString();
      lifecycle.assertDispatch("ordinary", this.#sample(), expiry);
      const evidence = this.#store({ schemaVersion: 1, kind: "finite-reserved-plan.v1", groupId: id, planFingerprint: fingerprint,
        engineRequestJson: encodeExecutionJson(r), policySha256: this.#policyArtifact.sha256, nativeEnvelope: quote as BaseNativeQuote, syntheticPricing: shape });
      const nativeUsd = (count: number) => usd(quote.allowance.totalUsd) * BigInt(count);
      const cleanup = this.policy.cleanup;
      const requiredExit = usd(cleanup.economicCeilingUsd) + nativeUsd(cleanup.maximumEvmRequests);
      check(requiredExit >= usd(this.#manifest.budget.minimumExitReserveUsd));
      const record = this.#ledger.view().record!;
      // Existing cleanup allocations cannot be erased or reclassified by a fresh observation.
      const allocated = record.snapshot.nativeReserves.find(n => n.chainId === 8453 && n.asset === "ETH")?.allocatedExitUnits ?? "0";
      this.#ledger.append({ type: "exit-reserve-updated", requiredExitReserveUsd: usdString(requiredExit),
        allocatedExitReservationUsd: record.snapshot.allocatedExitReservationUsd, stateAnchor: anchor, policy: this.#policyArtifact,
        nativeReserves: [{ chainId: 8453, network: this.#manifest.identity.network, asset: "ETH", decimals: 18,
          balanceUnits: quote.balanceWei, balanceObservedAt: new Date(quote.startedAtUtcMs).toISOString(), balanceEvidence: evidence,
          requiredExitUnits: String(BigInt(quote.allowance.totalWei) * BigInt(cleanup.maximumEvmRequests)), allocatedExitUnits: allocated,
          minimumBalanceUnits: this.policy.minimumNativeBalanceWei, fxCeilingUsdPerToken: quote.allowance.fxCeilingUsdPerEth,
          valuationObservedAt: new Date(quote.startedAtUtcMs).toISOString(), valuationExpiresAt: expiry, valuationEvidence: evidence }] }, at, anchor);
      const allocations = this.#allocations(r, evidence, quote as BaseNativeQuote, expiry);
      const group: GroupReservation = { groupId: id, campaignId: this.#manifest.campaignId, stageId: this.#manifest.stageId, purpose: "ordinary",
        planFingerprint: fingerprint, configSha256: this.#manifest.build.configSha256, stateAnchor: anchor, reservedAt: at, expiresAt: expiry,
        ceilingUsd: usdString(allocations.reduce((n, a) => n + usd(a.ceilingUsd!), 0n)), allocations,
        requiredExitReserveUsd: usdString(requiredExit), leaseGeneration: stage.lease.generation };
      this.#validate(r); lifecycle.assertDispatch("ordinary", this.#sample(), expiry);
      const head = this.#ledger.verifiedProjection().head;
      this.#ledger.append({ type: "group-reserved", group, priorLedgerDigest: head.eventSha256! }, at, anchor);
      return this.#remember(r, group);
    } catch { return fail(); }
    finally { this.#busy = false; }
  }
  #remember(request: GroupAdmissionRequest, group: GroupReservation): GroupAdmissionReceipt {
    const receipt = this.#receipt(request, group);
    receipt.assertCurrent();
    this.#latestAdmission = request;
    return receipt;
  }

  #cleanupIdentity(): string {
    return `cleanup-${configHash({ campaign: this.#manifest.campaignId, stage: this.#manifest.stageId,
      manifest: this.#options.session.binding().manifestSha256, policy: this.#policyArtifact.sha256 })}`;
  }
  #cleanupView() {
    check(this.policy.cleanup.program);
    const view = this.#stopView(), { projection: p } = view.ledger, window = view.control.state.window;
    check(view.stage.stopped && view.control.state.phase === "close-recover" && window.normalEndAnchor && window.cleanupStartedAt && window.cleanupDeadlineAt);
    const stop = p.events.find(e => e.payload.type === "stop-latched" && e.payload.stageId === this.#manifest.stageId);
    check(stop?.payload.type === "stop-latched" && stop.payload.anchor.seq === window.normalEndAnchor!.seq &&
      stop.payload.anchor.prefixSha256 === window.normalEndAnchor!.prefixSha256 && parseUtc(stop.at) >= parseUtc(window.cleanupStartedAt!));
    const reserve = p.events.slice(0, stop!.eventSeq - 1).reverse().find(e => e.payload.type === "exit-reserve-updated");
    check(reserve?.payload.type === "exit-reserve-updated");
    if (reserve?.payload.type !== "exit-reserve-updated") return fail();
    const original = reserve.payload, current = p.record!.snapshot;
    check(equal(original.policy, this.#policyArtifact) && original.allocatedExitReservationUsd === "0" && original.nativeReserves.length === 1 &&
      original.nativeReserves[0]!.allocatedExitUnits === "0" && original.nativeReserves[0]!.chainId === 8453 &&
      original.nativeReserves[0]!.asset === "ETH" && original.nativeReserves[0]!.network === this.#manifest.identity.network);
    check(current.requiredExitReserveUsd === original.requiredExitReserveUsd && current.nativeReserves.length === 1 &&
      current.nativeReserves[0]!.requiredExitUnits === original.nativeReserves[0]!.requiredExitUnits &&
      current.nativeReserves[0]!.minimumBalanceUnits === original.nativeReserves[0]!.minimumBalanceUnits);
    const conversions = p.events.filter(e => e.payload.type === "cleanup-reserve-converted" && e.payload.group.stageId === this.#manifest.stageId);
    check(conversions.length <= 1 && conversions.every(e => e.payload.type === "cleanup-reserve-converted" && e.payload.group.groupId === this.#cleanupIdentity()));
    check(!p.events.some(e => e.payload.type === "group-closed" && e.payload.groupId === this.#cleanupIdentity()));
    return { ...view, stop: stop!, original, conversion: conversions[0] };
  }
  #cleanupAllocations(program: FiniteCleanupProgram, ref: Artifact, expiry: string): ChildAllocation[] {
    const policy = this.policy.cleanup.program!, q = program.nativeEnvelope;
    return (["base", "hl"] as const).map((role): ChildAllocation => {
      const cap = policy[role], evm = role === "base";
      return { allocationId: evm ? "base-flat" : "hl-flat", role: evm ? "long-resize" : "short-resize", maximumAttempts: cap.maximumRequests,
        dependsOnAllocationIds: evm ? [] : ["base-flat"],
        ceilingUsd: usdString(usd(cap.economicCeilingUsd) + (evm ? usd(q.allowance.totalUsd) * BigInt(cap.maximumRequests) : 0n)),
        nativeLiabilities: evm ? [{ chainId: 8453, network: this.#manifest.identity.network, asset: "ETH", decimals: 18,
          ceilingUnits: String(BigInt(q.allowance.totalWei) * BigInt(cap.maximumRequests)), recognizedUnits: "0", fxCeilingUsdPerToken: q.allowance.fxCeilingUsdPerEth,
          valuationObservedAt: new Date(q.startedAtUtcMs).toISOString(), valuationExpiresAt: expiry, valuationEvidence: ref, status: "bounded" }] : [],
        boundEvidence: [ref, this.#policyArtifact] };
    });
  }
  #retainedCleanup(view: { ledger: ReturnType<FiniteStorageSession["ledger"]["verifiedProjection"]>;
    control: ReturnType<LifecycleController["snapshot"]>; stop: BudgetLedgerEvent; original: FiniteCleanupProgram["originalReserve"]; conversion?: BudgetLedgerEvent }) {
    // The complete history, not compact group inventory, determines whether this stage has already converted its reserve.
    const e = view.conversion; check(e?.payload.type === "cleanup-reserve-converted");
    if (e?.payload.type !== "cleanup-reserve-converted") return fail();
    const group = e.payload.group, ref = group.allocations[0]?.boundEvidence[0];
    check(ref?.kind === "finite-cleanup-program.v1" && ref.path === join(this.#options.evidenceDirectory, `${this.#cleanupIdentity()}.json`));
    const bytes = readExactFile(ref!.path, 1 << 20); check(byteHash(bytes) === ref!.sha256);
    const program = JSON.parse(bytes.toString("utf8")) as FiniteCleanupProgram, q = program.nativeEnvelope, { sha256, ...body } = q;
    const pricing = program.pricingRequest, { requestSha256, ...pricingBody } = pricing, shape = this.policy.evm;
    check(requestSha256 === configHash(pricingBody) && requestSha256 === q.requestSha256 && pricing.schemaVersion === 1 && pricing.kind === "prepared-evm-request.v1" &&
      pricing.chainId === 8453 && pricing.account.toLowerCase() === this.#manifest.identity.evmAccount.toLowerCase() && pricing.to === pricing.account &&
      pricing.data === `0x${"ff".repeat(shape.calldataBytes)}` && pricing.value === "0" && pricing.nonce === Number.MAX_SAFE_INTEGER &&
      pricing.gas === shape.gas && pricing.maxFeePerGas === shape.maxFeePerGas && pricing.maxPriorityFeePerGas === shape.maxPriorityFeePerGas &&
      pricing.builder === null && pricing.cancelOf === null && pricing.origin.operation === "settlement" && q.notAfterUtcMs <= pricing.deadline);
    const encoding = preparedEvmEncoding(pricing);
    check(equal(q.transaction, { unsignedBytes: (encoding.unsigned.length - 2) / 2, worstSignedBytes: (encoding.worstSigned.length - 2) / 2,
      gas: shape.gas, maxFeePerGas: shape.maxFeePerGas }));
    const w = view.control.state.window;
    check(program.schemaVersion === 1 && program.kind === ref!.kind && program.groupId === this.#cleanupIdentity() &&
      program.manifestSha256 === this.#options.session.binding().manifestSha256 && program.policySha256 === this.#policyArtifact.sha256 &&
      equal(program.stop, { eventSeq: view.stop.eventSeq, eventSha256: view.stop.eventSha256 }) && equal(program.stopAnchor, w.normalEndAnchor) &&
      program.cleanupStartedAt === w.cleanupStartedAt && program.cleanupDeadlineAt === w.cleanupDeadlineAt && equal(program.originalReserve, view.original));
    check(e.eventSeq > view.stop.eventSeq && parseUtc(group.reservedAt) >= parseUtc(program.cleanupStartedAt) &&
      group.stateAnchor.seq >= program.stopAnchor.seq && sha256 === configHash(body) && q.policySha256 === this.policy.nativePolicySha256 && q.chainId === 8453 &&
      q.account.toLowerCase() === this.#manifest.identity.evmAccount.toLowerCase() && q.completedAtUtcMs <= parseUtc(group.reservedAt) &&
      parseUtc(group.expiresAt) <= q.notAfterUtcMs && parseUtc(group.expiresAt) <= parseUtc(program.cleanupDeadlineAt) &&
      BigInt(q.allowance.totalWei) === BigInt(q.allowance.executionWei) + BigInt(q.allowance.l1DataWei) + BigInt(q.allowance.operatorWei));
    const allocations = this.#cleanupAllocations(program, ref!, group.expiresAt);
    check(group.purpose === "cleanup" && group.campaignId === this.#manifest.campaignId && group.stageId === this.#manifest.stageId &&
      group.planFingerprint === group.groupId.slice(8) && group.configSha256 === this.#manifest.build.configSha256 &&
      group.requiredExitReserveUsd === view.original.requiredExitReserveUsd && equal(group.allocations, allocations) &&
      group.ceilingUsd === usdString(allocations.reduce((n, a) => n + usd(a.ceilingUsd!), 0n)) &&
      usd(group.ceilingUsd!) <= usd(view.original.requiredExitReserveUsd) &&
      BigInt(allocations[0]!.nativeLiabilities[0]!.ceilingUnits) <= BigInt(view.original.nativeReserves[0]!.requiredExitUnits));
    check(view.ledger.projection.record!.groups.some(g => equal(g, group)) && this.#now() < parseUtc(group.expiresAt));
    const native = view.ledger.projection.record!.snapshot.nativeReserves[0]!;
    check(native.fxCeilingUsdPerToken === q.allowance.fxCeilingUsdPerEth && native.valuationObservedAt === new Date(q.startedAtUtcMs).toISOString() &&
      native.valuationExpiresAt === group.expiresAt && equal(native.valuationEvidence, ref));
    return { group, program, programEvidence: ref! };
  }
  async #admitCleanup(r: GroupAdmissionRequest): Promise<GroupAdmissionReceipt> {
    this.#validate(r, true);
    let view = this.#cleanupView();
    if (!view.conversion) {
      const id = this.#cleanupIdentity(), name = `${id}.json`, path = join(this.#options.evidenceDirectory, name);
      // An interrupted uncommitted quote is retained for inspection; it cannot silently create a new valuation epoch.
      check(!existsSync(path));
      const until = Math.min(parseUtc(view.control.state.window.cleanupDeadlineAt!), this.#now() + this.groupAdmission.maxSnapshotAgeMs);
      this.#options.lifecycle.assertDispatch("cleanup", this.#sample(), new Date(until).toISOString());
      const shape = this.policy.evm;
      const request: Omit<PreparedEvmRequest, "requestSha256"> = { schemaVersion: 1, kind: "prepared-evm-request.v1", chainId: 8453,
        account: this.#manifest.identity.evmAccount as `0x${string}`, to: this.#manifest.identity.evmAccount as `0x${string}`, data: `0x${"ff".repeat(shape.calldataBytes)}`,
        value: "0", nonce: Number.MAX_SAFE_INTEGER, gas: shape.gas, maxFeePerGas: shape.maxFeePerGas, maxPriorityFeePerGas: shape.maxPriorityFeePerGas,
        deadline: until, cancelOf: null, builder: null, origin: { episode: r.episode.id, step: r.next.index, attempt: r.next.attempt, operation: "settlement", ordinal: null, total: null } };
      check(Number.isSafeInteger(r.snapshot.prices.block) && r.snapshot.prices.block! >= 0);
      const pricingRequest = { ...request, requestSha256: configHash(request) };
      const quote = await this.#source.quote(pricingRequest, { minimumBlock: BigInt(r.snapshot.prices.block!), notAfterUtcMs: until });
      this.#validate(r, true); this.#ledger.assertCurrentHead(this.#options.session, view.ledger.head);
      const next = this.#cleanupView(); check(equal(next.control, view.control)); view = next;
      const expiry = new Date(Math.min(until, quote.notAfterUtcMs)).toISOString(), at = new Date(this.#now()).toISOString(), anchor = this.#anchor();
      const program: FiniteCleanupProgram = { schemaVersion: 1, kind: "finite-cleanup-program.v1", groupId: id,
        policySha256: this.#policyArtifact.sha256, manifestSha256: this.#options.session.binding().manifestSha256,
        stop: { eventSeq: view.stop.eventSeq, eventSha256: view.stop.eventSha256 }, stopAnchor: view.control.state.window.normalEndAnchor!,
        cleanupStartedAt: view.control.state.window.cleanupStartedAt!, cleanupDeadlineAt: view.control.state.window.cleanupDeadlineAt!,
        originalReserve: view.original, pricingRequest, nativeEnvelope: quote as BaseNativeQuote };
      const ref: Artifact = { path, sha256: byteHash(jsonLine(program)), kind: program.kind }, allocations = this.#cleanupAllocations(program, ref, expiry);
      const ceiling = usdString(allocations.reduce((n, a) => n + usd(a.ceilingUsd!), 0n));
      check(usd(ceiling) <= usd(view.original.requiredExitReserveUsd) && BigInt(allocations[0]!.nativeLiabilities[0]!.ceilingUnits) <= BigInt(view.original.nativeReserves[0]!.requiredExitUnits));
      const group: GroupReservation = { groupId: id, campaignId: this.#manifest.campaignId, stageId: this.#manifest.stageId, purpose: "cleanup", planFingerprint: id.slice(8),
        configSha256: this.#manifest.build.configSha256, stateAnchor: anchor, reservedAt: at, expiresAt: expiry, ceilingUsd: ceiling, allocations,
        requiredExitReserveUsd: view.original.requiredExitReserveUsd, leaseGeneration: view.stage.lease.generation };
      this.#options.lifecycle.assertDispatch("cleanup", this.#sample(), expiry); this.#validate(r, true);
      publishJson(this.#options.evidenceDirectory, name, program, true, () => this.#assertOwned());
      this.#ledger.assertCurrentHead(this.#options.session, view.ledger.head);
      const originalNative = view.original.nativeReserves[0]!;
      this.#ledger.append({ type: "exit-reserve-updated", requiredExitReserveUsd: view.original.requiredExitReserveUsd,
        allocatedExitReservationUsd: view.ledger.projection.record!.snapshot.allocatedExitReservationUsd, stateAnchor: anchor, policy: this.#policyArtifact,
        nativeReserves: [{ ...originalNative, balanceUnits: quote.balanceWei, balanceObservedAt: new Date(quote.startedAtUtcMs).toISOString(), balanceEvidence: ref,
          fxCeilingUsdPerToken: quote.allowance.fxCeilingUsdPerEth, valuationObservedAt: new Date(quote.startedAtUtcMs).toISOString(), valuationExpiresAt: expiry, valuationEvidence: ref }] }, at, anchor);
      const before = this.#cleanupView(); check(equal(before.control, view.control) && !before.conversion);
      this.#options.lifecycle.assertDispatch("cleanup", this.#sample(), expiry); this.#validate(r, true);
      this.#ledger.assertCurrentHead(this.#options.session, before.ledger.head);
      const exit = before.ledger.projection.record!.snapshot.dynamicExitReserveUsd;
      this.#ledger.append({ type: "cleanup-reserve-converted", group, priorLedgerDigest: before.ledger.head.eventSha256!,
        convertedUsd: ceiling, exitReserveBeforeUsd: exit, unallocatedExitReserveAfterUsd: usdString(usd(exit) - usd(ceiling)), stateAnchor: anchor }, at, anchor);
      view = this.#cleanupView();
    }
    const held = this.#retainedCleanup(view), allocationId = r.next.step.kind === "resizeLong" ? "base-flat" : "hl-flat";
    const value: FiniteCleanupAdmission = { schemaVersion: 1, kind: "finite-cleanup-admission.v1", programEvidence: held.programEvidence,
      allocationId, engineRequestJson: encodeExecutionJson(r) };
    const origin = { episode: r.episode.id, step: r.next.index, attempt: r.next.attempt }, path = this.#cleanupAdmissionPath(origin);
    if (!existsSync(path)) {
      this.#cleanupAdmissionCapacity(value);
      publishJson(this.#options.evidenceDirectory, path.slice(this.#options.evidenceDirectory.length + 1), value, true, () => this.#assertOwned());
    }
    const bytes = readExactFile(path, 3 << 20); check(bytes.equals(jsonLine(value)));
    const ref: Artifact = { path, sha256: byteHash(bytes), kind: value.kind };
    const seal = () => { this.#validate(r, true); this.resolveCleanup(origin, ref); };
    seal(); this.#latestCleanup = freeze({ request: r, admissionEvidence: ref });
    return { requestSha256: r.requestSha256, notAfterUtcMs: this.#cleanupDeadline(r, held.group), assertCurrent: () => { try { seal(); } catch { fail(); } } };
  }
  #cleanupDeadline(request: GroupAdmissionRequest, group: GroupReservation): number {
    return Math.min(parseUtc(group.expiresAt), Math.min(request.readWindow!.startedAtMs, request.snapshot.prices.ts, request.snapshot.hlAt!) + this.groupAdmission.maxSnapshotAgeMs);
  }
  #cleanupAdmissionPath(origin: CleanupOrigin): string {
    check(typeof origin.episode === "string" && Number.isSafeInteger(origin.step) && origin.step >= 0 && Number.isSafeInteger(origin.attempt) && origin.attempt >= 0);
    return join(this.#options.evidenceDirectory, `cleanup-admission-${configHash({ groupId: this.#cleanupIdentity(), ...origin })}.json`);
  }
  #cleanupAdmissionCapacity(value: FiniteCleanupAdmission): void {
    const directory = opendirSync(this.#options.evidenceDirectory); let files = 0, used = 0;
    try {
      for (let entry; (entry = directory.readSync()) !== null;) {
        check(++files <= 4096);
        if (!entry.name.startsWith("cleanup-admission-")) continue;
        check(/^cleanup-admission-[a-f0-9]{64}\.json$/.test(entry.name));
        const path = join(this.#options.evidenceDirectory, entry.name), bytes = readExactFile(path, 3 << 20);
        const prior = JSON.parse(bytes.toString("utf8")) as FiniteCleanupAdmission;
        check(prior.kind === value.kind && prior.schemaVersion === 1 && equal(prior.programEvidence, value.programEvidence));
        const r = decodeExecutionJson<GroupAdmissionRequest>(prior.engineRequestJson);
        check(path === this.#cleanupAdmissionPath({ episode: r.episode.id, step: r.next.index, attempt: r.next.attempt }) &&
          ["base-flat", "hl-flat"].includes(prior.allocationId));
        if (prior.allocationId === value.allocationId) used++;
      }
    } finally { directory.closeSync(); }
    check(used < this.policy.cleanup.program![value.allocationId === "base-flat" ? "base" : "hl"].maximumRequests);
  }
  /** Exact successfully sealed tuple metadata only. Ordinary registrars intentionally cannot use this method implicitly. */
  admittedCleanupRequest(origin: CleanupOrigin) {
    this.#assertOwned(); const latest = this.#latestCleanup;
    check(latest && latest.request.episode.id === origin.episode && latest.request.next.index === origin.step && latest.request.next.attempt === origin.attempt);
    this.resolveCleanup(origin, latest!.admissionEvidence); return latest!;
  }
  /** Explicit stopped-program resolution; supplies no prepared request, signed key, permit or release proof. */
  resolveCleanup(origin: CleanupOrigin, admissionEvidence: Artifact) {
    try {
      origin = structuredClone(origin); admissionEvidence = structuredClone(admissionEvidence);
      this.#assertOwned(); const sample = this.#sample(), view = this.#cleanupView(), held = this.#retainedCleanup(view);
      check(admissionEvidence.kind === "finite-cleanup-admission.v1" && admissionEvidence.path === this.#cleanupAdmissionPath(origin));
      const bytes = readExactFile(admissionEvidence.path, 3 << 20); check(byteHash(bytes) === admissionEvidence.sha256);
      const admission = JSON.parse(bytes.toString("utf8")) as FiniteCleanupAdmission;
      check(admission.schemaVersion === 1 && admission.kind === admissionEvidence.kind && equal(admission.programEvidence, held.programEvidence));
      const request = decodeExecutionJson<GroupAdmissionRequest>(admission.engineRequestJson), { requestSha256, ...body } = request;
      this.#validate(request, true, true);
      check(requestSha256 === configHash(body) && request.episode.id === origin.episode && request.next.index === origin.step && request.next.attempt === origin.attempt &&
        request.episode.goal.kind === "flat" && request.episode.plan.kind === "flat" &&
        admission.allocationId === (request.next.step.kind === "resizeLong" ? "base-flat" : "hl-flat"));
      const rows = this.#journal.action(origin.episode)!.steps.map(e => episodeEntrySchema.parse(e));
      const episode = fold(rows), original = fold(rows.filter(e => e.seq <= request.journalSequence));
      check(configHash(original) === configHash(request.episode) && this.#identity({ episode }).id === this.#identity(request).id &&
        !episode.end && !episode.halted && !episode.unplanned && !episode.steps.find(s => s.index === origin.step)?.done &&
        episode.staged.chainUsd === 0 && episode.staged.hlUsd === 0);
      const allocation = held.group.allocations.find(a => a.allocationId === admission.allocationId)!;
      const notAfterUtcMs = this.#cleanupDeadline(request, held.group);
      this.#options.lifecycle.assertDispatch("cleanup", sample, new Date(notAfterUtcMs).toISOString());
      this.#options.lifecycle.assertDispatchBinding(this.#storeHandle, this.#options.session.writer(), this.#manifest,
        this.#options.session.binding().manifestSha256, view.stage.origin.manifestIntentSha256);
      check(equal(view.control, this.#options.lifecycle.snapshot()));
      this.#storeHandle.assertCurrent(this.#options.session, view.control); this.#ledger.assertCurrentHead(this.#options.session, view.ledger.head);
      check(equal(view.journal, this.#journal.finiteSnapshot(this.#options.session))); this.#assertOwned();
      return freeze(structuredClone({ purpose: "cleanup" as const, ledger: view.ledger, ...held, allocation, episode, admission: request, admissionEvidence, notAfterUtcMs }));
    } catch { return fail(); }
  }
  #verifyRetained(current: Pick<GroupAdmissionRequest, "episode">, group: GroupReservation, retainedEvents?: ReturnType<FiniteStorageSession["ledger"]["verifiedProjection"]>["projection"]["events"]): { saved: ReservedPlan; original: GroupAdmissionRequest; evidence: Artifact } {
    const events = retainedEvents ?? this.#ledger.verifiedProjection().projection.events;
    check(!events.some(e => e.payload.type === "group-closed" && e.payload.groupId === group.groupId));
    const refs = group.allocations.flatMap(a => a.boundEvidence).filter(a => a.kind === "finite-reserved-plan.v1");
    check(refs.length === group.allocations.length && refs.length > 0 && refs.every(r => equal(r, refs[0])));
    const ref = refs[0]!; check(ref.path === join(this.#options.evidenceDirectory, `plan-${group.groupId}-${ref.sha256}.json`));
    const bytes = readExactFile(ref.path, 1 << 20); check(byteHash(bytes) === ref.sha256);
    const saved = JSON.parse(bytes.toString("utf8")) as ReservedPlan;
    check(saved.schemaVersion === 1 && saved.kind === "finite-reserved-plan.v1" && saved.groupId === group.groupId &&
      saved.policySha256 === this.#policyArtifact.sha256 && saved.planFingerprint === group.planFingerprint);
    const original = decodeExecutionJson<GroupAdmissionRequest>(saved.engineRequestJson);
    const { requestSha256, ...body } = original; check(requestSha256 === configHash(body));
    check(this.#identity(original).id === group.groupId && this.#identity(current).id === group.groupId &&
      this.#identity(original).fingerprint === group.planFingerprint && original.journalSequence === group.stateAnchor.seq);
    const { sha256, ...quoteBody } = saved.nativeEnvelope;
    check(sha256 === configHash(quoteBody) && saved.nativeEnvelope.policySha256 === this.policy.nativePolicySha256 &&
      equal(saved.syntheticPricing, { ...this.policy.evm, nonce: Number.MAX_SAFE_INTEGER }));
    const entries = this.#journal.action(original.episode.id)!.steps.filter(e => e.seq <= original.journalSequence).map(e => episodeEntrySchema.parse(e));
    check(configHash(fold(entries)) === configHash(original.episode));
    const q = saved.nativeEnvelope, expiry = group.expiresAt;
    check(q.chainId === 8453 && q.account.toLowerCase() === this.#manifest.identity.evmAccount.toLowerCase() &&
      parseUtc(expiry) <= q.notAfterUtcMs && parseUtc(group.reservedAt) >= q.completedAtUtcMs &&
      BigInt(q.allowance.totalWei) === BigInt(q.allowance.executionWei) + BigInt(q.allowance.l1DataWei) + BigInt(q.allowance.operatorWei));
    const expected = this.#allocations(original, ref, q, expiry);
    check(equal(group.allocations, expected) && group.ceilingUsd === usdString(expected.reduce((n, a) => n + usd(a.ceilingUsd!), 0n)) &&
      group.requiredExitReserveUsd === usdString(usd(this.policy.cleanup.economicCeilingUsd) + usd(q.allowance.totalUsd) * BigInt(this.policy.cleanup.maximumEvmRequests)));
    return { saved, original, evidence: ref };
  }
  /** Resolve the same original plan after journal progress. This supplies no signing or send authority. */
  resolve(episode: string, step: number): { ledger: ReturnType<FiniteStorageSession["ledger"]["verifiedProjection"]>; group: GroupReservation; allocation: ChildAllocation; episode: EpisodeState; saved: ReservedPlan; original: GroupAdmissionRequest; evidence: Artifact } {
    try {
      this.#assertOwned(); this.#assertOrdinary();
      const { session, lifecycle } = this.#options;
      const journal = this.#journal.finiteSnapshot(session), control = lifecycle.snapshot();
      const verified = this.#ledger.verifiedProjection(), p = verified.projection;
      const stage = p.stages.find(s => s.stageId === this.#manifest.stageId);
      check(stage && !stage.stopped && !stage.closed && p.violations.length === 0);
      const rows = this.#journal.action(episode)?.steps;
      check(rows && rows.every(e => e.kind === EPISODE_KIND));
      const ep = fold(rows!.map(e => episodeEntrySchema.parse(e))), identity = this.#identity({ episode: ep });
      const groups = p.record!.groups.filter(g => g.groupId === identity.id);
      check(groups.length === 1); const group = groups[0]!;
      check(group.purpose === "ordinary" && group.stageId === this.#manifest.stageId && group.campaignId === this.#manifest.campaignId &&
        group.configSha256 === this.#manifest.build.configSha256 && this.#now() < parseUtc(group.expiresAt));
      check(!ep.end && !ep.halted && !ep.unplanned && ep.staged.chainUsd === 0 && ep.staged.hlUsd === 0);
      const held = this.#verifyRetained({ episode: ep }, group, p.events), allocation = group.allocations.find(a => a.allocationId === `step-${step}`);
      check(allocation && held.original.remaining.some(s => s.index === step) && !ep.steps.find(s => s.index === step)?.done);
      check(equal(control, this.#storeHandle.verifiedCurrent(session)));
      lifecycle.assertDispatchBinding(this.#storeHandle, session.writer(), this.#manifest, session.binding().manifestSha256, stage!.origin.manifestIntentSha256);
      check(equal(control, lifecycle.snapshot()));
      this.#storeHandle.assertCurrent(session, control); this.#ledger.assertCurrentHead(session, verified.head);
      check(equal(journal, this.#journal.finiteSnapshot(session)));
      this.#assertOwned();
      return freeze(structuredClone({ ledger: verified, group, allocation: allocation!, episode: ep, ...held }));
    } catch { return fail(); }
  }

  #allocations(r: GroupAdmissionRequest, evidence: Artifact, quote: BaseNativeQuote, expiry: string): ChildAllocation[] {
    const roles = { resizeLong: "long-resize", borrow: "borrow", repay: "repay", resizeShort: "short-resize", addMargin: "margin", removeMargin: "margin" } as const;
    return r.remaining.map(({ index, step }, n) => {
      if (step.kind === "bridge") return fail();
      const cap = this.policy.operations[step.kind], evm = evmKinds.has(step.kind);
      return { allocationId: `step-${index}`, role: roles[step.kind], maximumAttempts: cap.maximumRequests,
        dependsOnAllocationIds: n === 0 ? [] : [`step-${r.remaining[n - 1]!.index}`],
        ceilingUsd: usdString(usd(cap.economicCeilingUsd) + (evm ? usd(quote.allowance.totalUsd) * BigInt(cap.maximumRequests) : 0n)),
        nativeLiabilities: evm ? [{ chainId: 8453, network: this.#manifest.identity.network, asset: "ETH", decimals: 18,
          ceilingUnits: String(BigInt(quote.allowance.totalWei) * BigInt(cap.maximumRequests)), recognizedUnits: "0", fxCeilingUsdPerToken: quote.allowance.fxCeilingUsdPerEth,
          valuationObservedAt: new Date(quote.startedAtUtcMs).toISOString(), valuationExpiresAt: expiry, valuationEvidence: evidence, status: "bounded" }] : [],
        boundEvidence: [evidence, this.#policyArtifact] };
    });
  }
  #receipt(request: GroupAdmissionRequest, group: GroupReservation): GroupAdmissionReceipt {
    const seal = () => {
      this.#validate(request);
      const { session, lifecycle } = this.#options;
      const supplied = this.#sample();
      this.#validate(request);
      const sample = structuredClone(supplied), journal = this.#journal.finiteSnapshot(session), control = lifecycle.snapshot();
      const p = this.#ledger.verifiedProjection(), durable = this.#storeHandle.verifiedCurrent(session);
      check(durable && equal(durable, control));
      const stage = p.projection.stages.find(s => s.stageId === this.#manifest.stageId);
      const held = p.projection.record?.groups.find(g => g.groupId === group.groupId);
      check(!p.projection.events.some(e => e.payload.type === "group-closed" && e.payload.groupId === group.groupId));
      check(stage && !stage.stopped && !stage.closed && p.projection.violations.length === 0 && held && equal(held, group));
      check(usd(p.projection.record!.snapshot.availableForOrdinaryUsd) >= 0n);
      lifecycle.assertDispatch("ordinary", sample, group.expiresAt);
      lifecycle.assertDispatchBinding(this.#storeHandle, session.writer(), this.#manifest, session.binding().manifestSha256, stage!.origin.manifestIntentSha256);
      check(equal(lifecycle.snapshot(), control));
      this.#storeHandle.assertCurrent(session, control); this.#ledger.assertCurrentHead(session, p.head);
      check(equal(this.#journal.finiteSnapshot(session), journal));
      this.#assertOwned();
    };
    seal();
    return { requestSha256: request.requestSha256, notAfterUtcMs: parseUtc(group.expiresAt), assertCurrent: () => { try { seal(); } catch { fail(); } } };
  }
}

Object.freeze(FinitePlanReservations.prototype);
