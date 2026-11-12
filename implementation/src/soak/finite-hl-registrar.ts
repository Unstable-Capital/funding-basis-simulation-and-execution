import type { LifecycleController } from "./lifecycle.ts";
/** Finite HL owner with separate ordinary and protected-flat authority. Exact preparation, durable permit, physical send and private reply evidence. */
import { encodeExecutionJson, decodeExecutionJson } from "./finite-execution-json.ts";
import { randomUUID } from "node:crypto";
import { currentProcessIdentity, assertCurrentProcessIdentity } from "./process-identity.ts";
import type { ProcessIdentity } from "./types.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { IRequestTransport } from "@nktkas/hyperliquid";
import { z } from "zod";
import { creditInFlight } from "../engine/arrivals.ts";
import { fold } from "../engine/episode.ts";
import { configHash, episodeEntrySchema, signedHlActionSchema, type EpisodeEntry, type SignedHlAction } from "../engine/types.ts";
import type { GroupAdmission, GroupAdmissionRequest } from "../engine/group-admission.ts";
import { SubmissionDeniedError, submissionRequest, type Submission, type SubmissionPermit } from "../exec/admission.ts";
import type { HlReading } from "../exec/snapshot.ts";
import { AdmittedHyperliquidTransport } from "../perp/admitted-transport.ts";
import type { HlExchangeObservation } from "../perp/hl-exchange-observation.ts";
import type { HlPreparation, HlPreparationReceipt, PreparedHlRequest } from "../perp/preparation.ts";
import { isHlJournalKey, ownerSigned, type HlJournalKey } from "../state/hl-identity.ts";
import type { Targets } from "../strategy/targets.ts";
import { assertFiniteEvmRegistrarOwnership, FiniteEvmRegistrar } from "./finite-evm-registrar.ts";
import { FinitePlanReservations, assertFinitePlanReservationsOwnership, type FinitePlanReservationOptions } from "./finite-stage-groups.ts";
import { HlAccountSource, type HlAccountPolicy, type HlAccountObservation } from "./hl-account-source.ts";
import { HlOrderSource, type HlOrderPolicy, type HlOrderObservation } from "./hl-order-source.ts";
import { exact } from "./hl-account-decode.ts";
import { checkPreparedHlRequest, nominalHlCost, preparedHlPolicySchema, type NominalHlCost } from "./prepared-hl-checks.ts";
import { checkPreparedHlPlan, checkPreparedHlCleanup } from "./prepared-hl-plan-checks.ts";
import type { BaseExposureObservation } from "./base-exposure.ts";
import { byteHash, canonicalDirectory, equal, fileFloor, jsonLine, physical, publishJson, readExactFile } from "./finite-storage-io.ts";
import { parseUtc, usd } from "./primitives.ts";
import type { Anchor, Artifact, ActionKey as BudgetKey } from "./types.ts";
import { hlSetupEffectMatches } from "./hl-setup-effects.ts";
import type { LedgerHead } from "./ledger-types.ts";
import { assertFiniteSession, type FiniteStorageSession } from "./finite-storage.ts";

const fail = (): never => { throw new SubmissionDeniedError("verification-failed"); };
const check = (x: unknown): void => { if (!x) fail(); };
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const count = z.number().int().positive();
const ownerPolicySchema = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("finite-hl-owner-policy.v1"),
  preparation: preparedHlPolicySchema, account: z.unknown(), order: z.unknown(), transportTimeoutMs: count.max(60000),
  maxPreparations: count.max(2048), maxReplies: count.max(4096), maxEvidenceBytes: count.max(64 << 20) });
export type FiniteHlOwnerPolicy = z.infer<typeof ownerPolicySchema> & { account: HlAccountPolicy; order: HlOrderPolicy };
type Prepared = {
  request: PreparedHlRequest; admission: GroupAdmissionRequest; groupId: string; allocationId: string; planEvidence: Artifact; policy: Artifact;
  cleanup?: { programEvidence: Artifact; admissionEvidence: Artifact };
  sources: Artifact[]; base: BaseExposureObservation | null; priorOrders: { prepared: Artifact; observation: HlOrderObservation }[];
  notAfterUtcMs: number; bootId: string; untilMonotonicNs: string; cost: NominalHlCost;
};
type Held = Pick<ReturnType<FinitePlanReservations["resolve"]>, "ledger" | "group" | "allocation" | "episode" | "original" | "evidence">;
const originOf = (r: PreparedHlRequest) => ({ episode: r.origin.episode, step: r.origin.step, attempt: r.origin.attempt });
type Indexed<T> = { ref: Artifact; value: T; seq: number };
type Certificate = { prepared: Artifact; request: Extract<Submission, { venue: "hyperliquid" }>; keyJson: string;
  permitId: string; reservationId: string; bindingEventSeq: number; journal: { seq: number; floor: ReturnType<typeof fileFloor> };
  ledger: LedgerHead; writer: unknown; notAfterUtcMs: number; notAfterMonotonicMs: number;
  possibleDispatch?: { artifact: Artifact; completed: MarkerClock; transportClockId?: string } };
type MarkerClock = { utcMs: number; monotonicNs: string; process: ProcessIdentity };
type PossibleDispatch = { schemaVersion: 1; kind: "finite-hl-possible-dispatch.v1"; markerId: string; certificate: Certificate;
  lifecycleBootId: string; untilMonotonicNs: string; created: MarkerClock; binding: ReturnType<FiniteStorageSession["binding"]> };
type Reply = { certificate: Certificate; observation: HlExchangeObservation };
type Frame = { closed: boolean; reserved: boolean; request: Extract<Submission, { venue: "hyperliquid" }>; certificate?: Certificate; recorded: boolean;
  markerReserved: boolean; marker?: { artifact: Artifact; value: PossibleDispatch; completed: MarkerClock } };
const PREP = "finite-hl-prepared.v1", SOURCE = "finite-hl-account.v1", REPLY = "finite-hl-reply.v1";
const POSSIBLE = "finite-hl-possible-dispatch.v1";
const MAX_ARTIFACT = 160 << 10, REPLY_ROOM = 160 << 10;
// Pending HTTP evidence reservations must have one owner across all facades for a live session.
const owners = new WeakSet<FiniteStorageSession>();
const branded = new WeakSet<FiniteHlRegistrar>();
/** Nominal same-owner composition only; this never grants dispatch or renews an action window. */
export function assertFiniteHlRegistrarOwnership(value: FiniteHlRegistrar, session: FiniteStorageSession, lifecycle: LifecycleController,
  groups: FinitePlanReservations, base: FiniteEvmRegistrar, targets?: Targets): void {
  check(branded.has(value) && Object.getPrototypeOf(value) === FiniteHlRegistrar.prototype);
  value.assertOwnershipBinding(session, lifecycle, groups, base, targets);
}

export class FiniteHlRegistrar {
  readonly groupAdmission!: GroupAdmission;
  readonly prepareHl!: HlPreparation;
  readonly readForPreparation!: (coin: string) => Promise<HlReading>;
  readonly transport!: IRequestTransport;
  readonly #o!: FinitePlanReservationOptions; readonly #groups!: FinitePlanReservations; readonly #base!: FiniteEvmRegistrar;
  readonly #policy!: FiniteHlOwnerPolicy; readonly #policyRef!: Artifact; readonly #directory!: { dev: string; ino: string };
  readonly #source!: HlAccountSource; readonly #orders!: HlOrderSource; readonly #targets!: Targets; readonly #baseAccount!: string;
  readonly #frames = new AsyncLocalStorage<Frame>();
  #busy = false; #activeReplies = 0; #activeMarkers = 0;
  constructor(input: FinitePlanReservationOptions, groups: FinitePlanReservations, base: FiniteEvmRegistrar,
    options: { engineTargets: Targets; dispatch?: typeof fetch }) {
    let claimed: FiniteStorageSession | undefined;
    try {
      const session = input.session; assertFiniteSession(session);
      check(!owners.has(session)); owners.add(session); claimed = session;
      const rpc = input.rpc, captured = { session, lifecycle: input.lifecycle, evidenceDirectory: input.evidenceDirectory,
        rpc: Object.freeze({ url: rpc.url, dispatch: rpc.dispatch ?? fetch }), nativePolicy: freeze(structuredClone(input.nativePolicy)), sample: input.sample };
      assertFinitePlanReservationsOwnership(groups, input, captured); assertFiniteEvmRegistrarOwnership(base, captured.session, captured.lifecycle);
      check(base.groupAdmission === groups.groupAdmission);
      this.#o = Object.freeze({ ...captured, sample: captured.sample.bind(input) }); this.#groups = groups; this.#base = base;
      this.#targets = freeze(structuredClone(options.engineTargets));
      const ref = groups.policy.preparedHlPolicyArtifact; check(ref); this.#policyRef = freeze(structuredClone(ref!));
      const bytes = readExactFile(ref!.path, 64 << 10); check(byteHash(bytes) === ref!.sha256);
      const p = ownerPolicySchema.parse(JSON.parse(bytes.toString("utf8"))), dispatch = options.dispatch ?? globalThis.fetch;
      this.#source = new HlAccountSource(p.account as HlAccountPolicy, { dispatch, now: () => this.#now() });
      this.#orders = new HlOrderSource(p.order as HlOrderPolicy, { dispatch, now: () => this.#now() });
      this.#policy = freeze({ ...p, account: this.#source.policy, order: this.#orders.policy });
      check(same(p, this.#policy) && p.preparation.accountPolicySha256 === configHash(this.#source.policy) && p.preparation.orderPolicySha256 === configHash(this.#orders.policy));
      const stage = this.#stage(), identity = stage.origin.manifest.identity, a = this.#policy.preparation; this.#baseAccount = identity.evmAccount;
      check(a.account.toLowerCase() === identity.hlAccount.toLowerCase() && identity.hlAccount.toLowerCase() === identity.hlSigner.toLowerCase() &&
        a.coin === identity.hedgeCoin && identity.network === a.network);
      for (const s of [this.#source.policy, this.#orders.policy]) check(s.network === a.network && s.account.toLowerCase() === a.account.toLowerCase() && s.coin === a.coin && s.asset === a.asset && s.szDecimals === a.szDecimals);
      this.#directory = physical(lstatSync(this.#o.evidenceDirectory, { bigint: true })); this.#owned();
      this.#assertNoRecordedOverrun("historical"); this.#inventory();
      this.groupAdmission = groups.groupAdmission;
      this.prepareHl = r => this.#exclusive(() => this.#prepare(r));
      this.readForPreparation = async coin => { try { this.#owned(); const r = await this.#source.read(coin, { notAfterUtcMs: this.#now() + this.#policy.account.maxAcquisitionMs }); this.#owned(); return r; } catch { return fail(); } };
      const transport = new AdmittedHyperliquidTransport({ network: a.network, dispatch, timeoutMs: p.transportTimeoutMs,
        clock: { utc: () => this.#now(), monotonic: () => Number(BigInt(this.#o.lifecycle.dispatchClock().monotonicNs) / 1000000n) },
        admit: r => this.#admit(r), afterReply: async (e, signal) => this.#recordReply(e, signal) });
      // A private async context is unique even for concurrent identical-body replays. Never expose its observer/gate.
      this.transport = Object.freeze({ isTestnet: transport.isTestnet, apiUrl: transport.apiUrl,
        request: async <T>(endpoint: "info" | "exchange", payload: unknown, signal?: AbortSignal): Promise<T> => {
          if (endpoint === "info") return transport.request<T>(endpoint, payload, signal);
          let r: Submission, setup = false;
          try { this.#owned(); r = submissionRequest({ venue: "hyperliquid", network: a.network, signedPayload: JSON.stringify(payload) });
            check(endpoint === "exchange" && Buffer.byteLength(r.signedPayload) < 48 << 10 && r.venue === "hyperliquid"); setup = JSON.parse(r.signedPayload).action?.type !== "order"; this.#room(REPLY_ROOM * (setup ? 2 : 1), true, setup); }
          catch { return fail(); }
          if (r.venue !== "hyperliquid") return fail();
          const frame: Frame = { request: r, recorded: false, closed: false, reserved: true, markerReserved: setup }; this.#activeReplies++; if (setup) this.#activeMarkers++;
          try { return await this.#frames.run(frame, () => transport.request<T>(endpoint, JSON.parse(r.signedPayload), signal)); }
          finally { frame.closed = true; if (frame.reserved) { frame.reserved = false; this.#activeReplies--; }
            if (frame.markerReserved) { frame.markerReserved = false; this.#activeMarkers--; } }
        } });
      branded.add(this); Object.freeze(this);
    } catch { if (claimed) owners.delete(claimed); return fail(); }
  }
  assertOwnershipBinding(session: FiniteStorageSession, lifecycle: LifecycleController, groups: FinitePlanReservations, base: FiniteEvmRegistrar, targets?: Targets): void {
    check(session === this.#o.session && lifecycle === this.#o.lifecycle && groups === this.#groups && base === this.#base && (!targets || same(targets, this.#targets)));
    this.#owned();
  }
  /** Authenticate an actual reading against this registrar's private original source and expiry. */
  resolveAccountReading(reading: HlReading): Readonly<HlAccountObservation> {
    this.#owned(); const observation = this.#source.resolve(reading); this.#owned(); return observation;
  }
  accountReadPolicy(): Readonly<HlAccountPolicy> { this.#owned(); return this.#source.policy; }
  #now() { return parseUtc(this.#o.lifecycle.dispatchClock().utc); }
  #stage() { const stage = this.#o.session.ledger.verifiedProjection().projection.stages.find(x => x.stageId === this.#o.session.binding().stageId); check(stage); return stage!; }
  #owned() {
    this.#o.session.assertOwnership(); canonicalDirectory(this.#o.evidenceDirectory);
    const st = lstatSync(this.#o.evidenceDirectory, { bigint: true });
    check(equal(physical(st), this.#directory) && st.uid === BigInt(process.getuid!()) && (st.mode & 0o7777n) === 0o700n);
    check(byteHash(readExactFile(this.#policyRef.path, 64 << 10)) === this.#policyRef.sha256);
  }
  #entries(id: string): EpisodeEntry[] { return this.#o.session.journal.action(id)!.steps.map(e => episodeEntrySchema.parse(e)); }
  #anchor(): Anchor { const s = this.#o.session.journal.finiteSnapshot(this.#o.session); return { seq: s.seq, prefixSha256: s.floor.sha256, observedAt: new Date(this.#now()).toISOString() }; }
  async #exclusive<T>(fn: () => Promise<T>): Promise<T> { if (this.#busy) return fail(); this.#busy = true; try { return await fn(); } catch { return fail(); } finally { this.#busy = false; } }
  #room(bytes: number, reply = false, marker = false) {
    this.#owned(); const names = readdirSync(this.#o.evidenceDirectory).filter(n => n.startsWith("finite-hl-"));
    const journal = this.#o.session.journal.finiteSnapshot(this.#o.session);
    check(journal.seq + this.#activeReplies + this.#activeMarkers + (marker ? 2 : 1) < 500000 && journal.floor.bytes + (this.#activeReplies + this.#activeMarkers + (marker ? 2 : 1)) * 8192 < 64 << 20);
    check(names.length < (this.#policy.maxPreparations * 12 + this.#policy.maxReplies * 2) * 2);
    const used = names.reduce((n, name) => n + Number(lstatSync(join(this.#o.evidenceDirectory, name)).size), 0);
    check(used + bytes + (this.#activeReplies + this.#activeMarkers) * REPLY_ROOM <= this.#policy.maxEvidenceBytes);
    if (reply) check(this.#indices<Reply>(REPLY).length + this.#activeReplies < this.#policy.maxReplies);
    if (marker) check(this.#indices<PossibleDispatch>(POSSIBLE).length + this.#activeMarkers < this.#policy.maxReplies);
  }
  #indices<T>(kind: string): Indexed<T>[] {
    this.#owned(); return this.#o.session.journal.actions(kind).map(a => {
      check(a.steps.length === 1 && a.step === "indexed"); const ref = a.steps[0]!.data.artifact as Artifact;
      check(ref && ref.kind === kind && /^[a-f0-9]{64}$/.test(ref.sha256) && a.id === `finite-hl-${ref.sha256}` && ref.path === join(this.#o.evidenceDirectory, `${a.id}.json`));
      const bytes = readExactFile(ref.path, MAX_ARTIFACT); check(byteHash(bytes) === ref.sha256);
      const outer = JSON.parse(bytes.toString("utf8"));
      check(outer.schemaVersion === 1 && outer.kind === kind && equal(outer.policy, this.#policyRef) && typeof outer.valueJson === "string");
      const value = freeze(decodeExecutionJson<T>(outer.valueJson));
      if (kind === PREP) {
        const v = value as Prepared;
        if (v.cleanup) {
          check(Object.keys(v.cleanup).sort().join(",") === "admissionEvidence,programEvidence");
          const ar = v.cleanup.admissionEvidence, pr = v.cleanup.programEvidence, ab = readExactFile(ar.path, 3 << 20), pb = readExactFile(pr.path, 1 << 20);
          const admission = JSON.parse(ab.toString("utf8")), program = JSON.parse(pb.toString("utf8"));
          check(ar.kind === "finite-cleanup-admission.v1" && byteHash(ab) === ar.sha256 && admission.schemaVersion === 1 && admission.kind === ar.kind &&
            admission.allocationId === "hl-flat" && same(decodeExecutionJson(admission.engineRequestJson), v.admission) && equal(admission.programEvidence, pr) &&
            v.allocationId === "hl-flat" && equal(v.planEvidence, pr) && pr.kind === "finite-cleanup-program.v1" && byteHash(pb) === pr.sha256 &&
            program.schemaVersion === 1 && program.kind === pr.kind && program.groupId === v.groupId &&
            pr.path === join(this.#o.evidenceDirectory, `${v.groupId}.json`) &&
            ar.path === join(this.#o.evidenceDirectory, `cleanup-admission-${configHash({ groupId: v.groupId, ...originOf(v.request) })}.json`));
        }
      }
      return { ref, value, seq: a.steps[0]!.seq };
    });
  }
  #publish<T>(kind: string, value: T): Artifact {
    const outer = { schemaVersion: 1, kind, policy: this.#policyRef, valueJson: encodeExecutionJson(value) }, bytes = jsonLine(outer);
    check(bytes.length <= MAX_ARTIFACT); this.#room(bytes.length, kind === REPLY, kind === POSSIBLE);
    const sha256 = byteHash(bytes), id = `finite-hl-${sha256}`, ref = { path: join(this.#o.evidenceDirectory, `${id}.json`), sha256, kind };
    // Never adopt an unindexed orphan, even if its bytes match. Only an existing durable index is reusable.
    const prior = this.#indices<T>(kind).find(i => equal(i.ref, ref)); if (prior) { check(same(prior.value, value)); return ref; }
    publishJson(this.#o.evidenceDirectory, `${id}.json`, outer, true, () => this.#owned());
    check(readExactFile(ref.path, MAX_ARTIFACT).equals(bytes)); this.#o.session.journal.append(id, kind, "indexed", { artifact: ref });
    this.#owned(); return freeze(ref);
  }
  #key(v: Prepared): { key: HlJournalKey; seq: number } | undefined {
    const matches = this.#entries(v.request.origin.episode).flatMap(e => e.phase === "intent" && isHlJournalKey(e.data.key) &&
      e.data.key.signed?.nonce === v.request.nonce ? [{ key: e.data.key, seq: e.seq }] : []);
    check(matches.length <= 1); return matches[0];
  }
  #budgetKey(r: PreparedHlRequest, key: HlJournalKey): BudgetKey {
    const common = { network: r.network, account: r.account, nonce: String(r.nonce), expiresAt: new Date(r.expiresAfter).toISOString() };
    return key.kind === "hlOrder" ? { kind: "hl-order", ...common, cloid: key.cloid } : { kind: "hl-action", ...common, actionKind: String(r.action.type) };
  }
  #sources(v: Prepared): HlAccountObservation[] {
    const indices = this.#indices<HlAccountObservation>(SOURCE);
    return v.sources.map(ref => { const i = indices.find(i => equal(i.ref, ref)); check(i); const o = i!.value, { sha256, ...body } = o;
      check(configHash(body) === sha256 && o.policySha256 === this.#policy.preparation.accountPolicySha256); return o; });
  }
  #setup(before: HlAccountObservation, after: HlAccountObservation, key: HlJournalKey) {
    check(key.kind !== "hlOrder" && after.startedAtUtcMs >= before.completedAtUtcMs &&
      BigInt(after.startedAtMonotonicNs) >= BigInt(before.completedAtMonotonicNs));
    if (key.kind === "hlOrder") return fail();
    check(hlSetupEffectMatches(before, after, key));
  }
  #replies(key: HlJournalKey): Indexed<Reply>[] {
    return this.#inventory().replies.filter(x => same(JSON.parse(x.value.certificate.keyJson), key));
  }
  #inventory() {
    this.#owned();
    const before = this.#o.session.journal.finiteSnapshot(this.#o.session), ledgerBefore = fileFloor(this.#o.session.paths().ledger, 64 << 20), writer = this.#o.session.writer();
    const markers = this.#indices<PossibleDispatch>(POSSIBLE), replies = this.#indices<Reply>(REPLY), prepared = this.#indices<Prepared>(PREP);
    const verified = this.#o.session.ledger.verifiedProjection();
    const ids = new Set<string>(), linked = new Set<string>(), attempts = new Set<string>();
    for (const m of markers) {
      const v = m.value, c = v.certificate;
      check(Object.keys(v).sort().join(",") === "binding,certificate,created,kind,lifecycleBootId,markerId,schemaVersion,untilMonotonicNs" &&
        v.schemaVersion === 1 && v.kind === POSSIBLE && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.markerId) && !ids.has(v.markerId)); ids.add(v.markerId);
      check(!Object.hasOwn(c, "possibleDispatch") && same(v.binding, this.#o.session.binding()));
      this.#markerClock(v.created); check(equal(v.created.process, c.writer) && v.created.utcMs < c.notAfterUtcMs); this.#historical(c, verified);
      const prep = prepared.find(p => equal(p.ref, c.prepared)); check(prep); const k = this.#key(prep!.value); check(k && ["hlMargin", "hlLeverage"].includes(k.key.kind));
      check(prep!.seq < k!.seq && k!.seq <= c.journal.seq && c.journal.seq < m.seq && same(JSON.parse(c.keyJson), k!.key));
      const payload = JSON.parse(c.request.signedPayload);
      check(Object.keys(payload).every(k => ["action", "nonce", "expiresAfter", "signature", "vaultAddress"].includes(k)) && payload.vaultAddress == null);
      check(same(submissionRequest(c.request), c.request) && k!.key.signed && same(signedHlActionSchema.parse({ action: payload.action, nonce: payload.nonce, expiresAfter: payload.expiresAfter, signature: payload.signature }), k!.key.signed));
      check(JSON.stringify(payload.action) === JSON.stringify(prep!.value.request.action) && payload.nonce === prep!.value.request.nonce && payload.expiresAfter === prep!.value.request.expiresAfter);
      check(c.permitId === `permit-${prep!.value.request.requestSha256}` && c.reservationId === `prepared-${prep!.value.request.requestSha256}`);
      check(c.request.network === prep!.value.request.network && v.lifecycleBootId === prep!.value.bootId && v.untilMonotonicNs === prep!.value.untilMonotonicNs &&
        c.notAfterUtcMs <= prep!.value.notAfterUtcMs && Number.isSafeInteger(c.notAfterUtcMs) && c.notAfterUtcMs > 0 && Number.isSafeInteger(c.notAfterMonotonicMs) && c.notAfterMonotonicMs > 0 &&
        c.notAfterMonotonicMs <= Number(BigInt(prep!.value.untilMonotonicNs) / 1000000n));
      const binding = verified.projection.events.find(e => e.eventSeq === c.bindingEventSeq), permit = verified.projection.events.find(e => e.payload.type === "submission-permitted" && e.payload.permitId === c.permitId);
      check(binding && same(binding.payload, this.#binding(prep!.value, k!.key)) && binding.journalAnchor.seq <= c.journal.seq);
      check(permit?.payload.type === "submission-permitted" && permit.payload.reservationId === c.reservationId && permit.payload.bindingEventSeq === c.bindingEventSeq &&
        same(permit.payload.signedKey, this.#budgetKey(prep!.value.request, k!.key)) && permit.payload.purpose === (prep!.value.cleanup ? "cleanup" : "ordinary") && permit.payload.notAfter === new Date(prep!.value.notAfterUtcMs).toISOString() && permit.payload.journalIntentAnchor.seq <= c.journal.seq && permit.journalAnchor.seq <= c.journal.seq);
    }
    check(markers.length <= this.#policy.maxReplies);

    for (const x of replies) { const { observation: e, certificate: c } = x.value, { sha256, ...body } = e;
      check(sha256 === configHash(body) && same(e.request, c.request) && e.wireBodySha256 === byteHash(e.request.signedPayload) && e.normalizedReplySha256 === configHash(e.normalizedReply));
      const prep = prepared.find(i => equal(i.ref, c.prepared)); check(prep && prep.seq < c.journal.seq && c.journal.seq < x.seq);
      this.#historical(c, verified); const key = JSON.parse(c.keyJson) as HlJournalKey; check(this.#key(prep!.value) && same(this.#key(prep!.value)!.key, key));
      check(!attempts.has(e.attemptId)); attempts.add(e.attemptId);
      if (Object.hasOwn(c, "possibleDispatch")) {
        const link = c.possibleDispatch; check(link && Object.keys(link).sort().join(",") === "artifact,completed,transportClockId");
        const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
        check(typeof e.attemptId === "string" && uuid.test(e.attemptId) && typeof link!.transportClockId === "string" && uuid.test(link!.transportClockId));
        const marker = markers.find(m => equal(m.ref, link!.artifact)); check(marker && !linked.has(marker.ref.sha256)); linked.add(marker!.ref.sha256);
        const original = marker!.value.certificate;
        check(marker!.seq <= c.journal.seq && equal(original.prepared, c.prepared) && same(original.request, c.request) && original.keyJson === c.keyJson &&
          original.permitId === c.permitId && original.reservationId === c.reservationId && original.bindingEventSeq === c.bindingEventSeq && equal(original.writer, c.writer) &&
          equal(original.ledger, c.ledger) && original.notAfterUtcMs === c.notAfterUtcMs && original.notAfterMonotonicMs === c.notAfterMonotonicMs);
        this.#markerClock(link!.completed); check(equal(marker!.value.created.process, link!.completed.process) && link!.transportClockId === e.timing.clockId &&
          link!.completed.utcMs >= marker!.value.created.utcMs && BigInt(link!.completed.monotonicNs) >= BigInt(marker!.value.created.monotonicNs) &&
          e.timing.dispatchStartedAtUtcMs >= link!.completed.utcMs && BigInt(e.timing.dispatchStartedAtMonotonicNs) >= BigInt(link!.completed.monotonicNs));
      }
    }
    this.#owned(); check(equal(writer, this.#o.session.writer()) && equal(ledgerBefore, fileFloor(this.#o.session.paths().ledger, 64 << 20)));
    this.#o.session.ledger.assertCurrentHead(this.#o.session, verified.head); check(equal(before, this.#o.session.journal.finiteSnapshot(this.#o.session)));
    return { markers, replies };
  }
  #markerClock(c: MarkerClock) {
    check(c && Object.keys(c).sort().join(",") === "monotonicNs,process,utcMs" && Number.isSafeInteger(c.utcMs) && c.utcMs >= 0 && /^(0|[1-9][0-9]{0,29})$/.test(c.monotonicNs));
    const p = c.process; check(p && Object.keys(p).sort().join(",") === "bootId,pid,processRunId,startIdentity" && Number.isSafeInteger(p.pid) && p.pid > 0 &&
      /^(0|[1-9][0-9]*)$/.test(p.startIdentity) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(p.bootId) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(p.processRunId));
  }
  #clock(): MarkerClock { return freeze({ utcMs: Date.now(), monotonicNs: String(process.hrtime.bigint()), process: currentProcessIdentity() }); }

  #ack(key: HlJournalKey, readback?: HlAccountObservation) {
    const replies = this.#replies(key);
    if (key.kind !== "hlOrder") check(replies.some(x => x.value.observation.normalizedReply.status === "ok" && typeof x.value.observation.normalizedReply.response === "object" && x.value.observation.normalizedReply.response.type === "default" && (!readback || (x.value.observation.timing.replyObservedAtUtcMs <= readback.startedAtUtcMs && BigInt(x.value.observation.timing.replyObservedAtMonotonicNs) <= BigInt(readback.startedAtMonotonicNs)))));
    const ids = replies.flatMap(x => { const r = x.value.observation.normalizedReply;
      if (r.status !== "ok" || r.response.type !== "order") return [];
      return r.response.data.statuses.flatMap(s => typeof s === "object" && "filled" in s ? [s.filled.oid] : typeof s === "object" && "resting" in s ? [s.resting.oid] : []); });
    check(new Set(ids).size <= 1); return ids[0];
  }
  #prefix(v: Prepared, entries: readonly EpisodeEntry[]) {
    const sources = this.#sources(v), decisions = v.request.sizing!.decisions;
    check(sources.length === decisions.length && same(sources[0]!.reading, (() => { const x = structuredClone(v.request.sizing!.initial); delete x.source; return x; })()));
    const proven: HlJournalKey[] = [];
    for (let n = 0; n < sources.length; n++) {
      const o = sources[n]!, reading = { ...o.reading, source: { kind: "hl-account-source.v1", sourceId: o.sourceId, policySha256: o.policySha256, observationSha256: o.sha256 } };
      check(same(reading, decisions[n]!.reading) && v.notAfterUtcMs <= o.notAfterUtcMs);
      if (n === sources.length - 1) break;
      const intent = entries.filter(e => e.seq > v.admission.journalSequence && e.phase === "intent")[n]!;
      check(intent.phase === "intent" && isHlJournalKey(intent.data.key)); if (intent.phase !== "intent" || !isHlJournalKey(intent.data.key)) return fail();
      const k = intent.data.key, previous = this.#indices<Prepared>(PREP).filter(i => this.#key(i.value)?.seq === intent.seq);
      check(previous.length === 1 && previous[0]!.seq < intent.seq && same(previous[0]!.value.admission, v.admission) && previous[0]!.value.sources.length === n + 1 &&
        previous[0]!.value.sources.every((ref, j) => equal(ref, v.sources[j])));
      this.#bound(previous[0]!.value, k); this.#ack(k, sources[n + 1]!); this.#setup(o, sources[n + 1]!, k); proven.push(k);
    }
    check(same(v.cost, nominalHlCost(v.request, sources.at(-1)!, this.#policy.preparation, this.#groups.policy.maxNotionalUsd)));
    return proven;
  }
  #fresh(v: Prepared) {
    const observations = [...this.#sources(v), ...v.priorOrders.map(p => p.observation)];
    const c = this.#o.lifecycle.dispatchClock(), hr = process.hrtime.bigint();
    check(c.bootId === v.bootId && this.#now() < v.notAfterUtcMs && BigInt(c.monotonicNs) < BigInt(v.untilMonotonicNs));
    check(observations.every(o => this.#now() >= o.completedAtUtcMs && hr < BigInt(o.notAfterMonotonicNs)));
    check(observations.length > 0); return observations.reduce((until, o) => BigInt(o.notAfterMonotonicNs) < until ? BigInt(o.notAfterMonotonicNs) : until, BigInt(observations[0]!.notAfterMonotonicNs));
  }
  #knownCost(v: Prepared, o: HlOrderObservation): bigint {
    check(v.cost.referencePrice);
    const price = exact(v.cost.referencePrice!), buy = (v.request.action.orders as { b: boolean }[])[0]!.b;
    const adverse = o.fills.reduce((n, f) => { const diff = buy ? exact(f.px) - price : price - exact(f.px); return n + (diff > 0n ? diff * exact(f.sz) : 0n); }, 0n);
    const fees = o.fills.reduce((n, f) => n + (f.feeToken === "USDC" && f.fee !== undefined && exact(f.fee) > 0n ? exact(f.fee) : 0n), 0n);
    return (adverse + 10n ** 42n - 1n) / 10n ** 42n + (fees + 10n ** 12n - 1n) / 10n ** 12n;
  }
  #assertNoRecordedOverrun(purpose: "ordinary" | "cleanup" | "historical") {
    const prepared = this.#indices<Prepared>(PREP);
    for (const item of this.#indices<{ prepared: Artifact; observation: HlOrderObservation }>("finite-hl-terminal.v1")) {
      const p = prepared.find(x => equal(x.ref, item.value.prepared)); check(p && p.seq < item.seq);
      const o = item.value.observation, { sha256, ...body } = o;
      check(configHash(body) === sha256 && o.policySha256 === this.#policy.preparation.orderPolicySha256 && same(o.key, this.#key(p!.value)?.key));
      if (this.#knownCost(p!.value, o) > usd(p!.value.cost.ceilingUsd)) {
        this.#groups.revoke(); if (purpose === "ordinary" || purpose === "cleanup" && p!.value.cleanup) return fail();
      }
    }
  }
  #compatibleTerminalHistory(prepared: Artifact, observation: HlOrderObservation) {
    const prior = [
      ...this.#indices<{ prepared: Artifact; observation: HlOrderObservation }>("finite-hl-terminal.v1").filter(x => equal(x.value.prepared, prepared)).map(x => x.value.observation),
      ...this.#indices<Prepared>(PREP).flatMap(x => x.value.priorOrders.filter(o => equal(o.prepared, prepared)).map(o => o.observation)),
    ];
    check(prior.length <= this.#policy.maxPreparations * 64 + this.#policy.maxReplies);
    const terminal = (o: HlOrderObservation) => ({ ...o.terminal, order: { ...o.terminal.order, cloid: o.terminal.order.cloid.toLowerCase(),
      origSz: String(exact(o.terminal.order.origSz)), sz: String(exact(o.terminal.order.sz)), limitPx: String(exact(o.terminal.order.limitPx)), triggerPx: String(exact(o.terminal.order.triggerPx)) }, filled: String(exact(o.terminalFilledSize)) });
    const fill = (f: HlOrderObservation["fills"][number]) => { const { fee: _fee, feeToken: _token, builderFee: _builder, feeTrialEscrow: _escrow, ...facts } = f;
      return { ...facts, sz: String(exact(f.sz)), px: String(exact(f.px)), hash: f.hash.toLowerCase(), ...(f.cloid !== undefined && { cloid: f.cloid.toLowerCase() }), ...(f.closedPnl !== undefined && { closedPnl: String(exact(f.closedPnl)) }) }; };
    const quantities = new Map<string, bigint>(), observations = [...prior, observation];
    for (const o of observations) {
      const { sha256, ...body } = o; check(configHash(body) === sha256 && o.policySha256 === this.#policy.preparation.orderPolicySha256 && same(o.key, observation.key));
      check(same(terminal(o), terminal(observation)));
      for (const f of o.fills) quantities.set(`${f.oid}/${f.tid}`, exact(f.sz));
    }
    // One canonical complete set plus the union of immutable fill facts is sufficient; avoid quadratic history work.
    const complete = observations.find(o => o.quantityCoverage === "verified"), completeIds = complete && new Set(complete.fills.map(f => `${f.oid}/${f.tid}`));
    const facts = new Map<string, HlOrderObservation["fills"][number]>();
    for (const o of observations) {
      if (complete && o.quantityCoverage === "verified") check(o.fills.length === complete.fills.length);
      for (const f of o.fills) {
        const id = `${f.oid}/${f.tid}`, g = facts.get(id); check(!completeIds || completeIds.has(id));
        if (g) {
          check(same(fill(f), fill(g)) && (f.feeToken === undefined || g.feeToken === undefined || f.feeToken === g.feeToken));
          for (const field of ["fee", "builderFee", "feeTrialEscrow"] as const) check(f[field] === undefined || g[field] === undefined || exact(f[field]!) === exact(g[field]!));
          facts.set(id, { ...f, ...g, ...Object.fromEntries(Object.entries(f).filter(([, value]) => value !== undefined)) });
        } else facts.set(id, f);
      }
    }
    check([...quantities.values()].reduce((n, q) => n + q, 0n) <= exact(observation.terminalFilledSize));
  }
  #resolve(r: PreparedHlRequest, cleanup?: Prepared["cleanup"]): Held {
    if (!cleanup) return this.#groups.resolve(r.origin.episode, r.origin.step);
    const held = this.#groups.resolveCleanup(originOf(r), cleanup.admissionEvidence);
    check(held.allocation.allocationId === "hl-flat" && equal(held.programEvidence, cleanup.programEvidence));
    return { ...held, original: held.admission, evidence: held.programEvidence };
  }
  #checkPlan(v: Prepared, entries: readonly EpisodeEntry[], key?: HlJournalKey) {
    (v.cleanup ? checkPreparedHlCleanup : checkPreparedHlPlan)(v.request, v.admission, entries, { engineTargets: this.#targets,
      engineMaxLeverage: this.#policy.preparation.engineMaxLeverage, baseAccount: this.#baseAccount,
      groupId: v.groupId, allocationId: v.allocationId, ...(v.base && { baseExposure: v.base }), ...(key && { key }) });
  }
  #cleanupOrderIntents(a: GroupAdmissionRequest) {
    const all = this.#o.session.journal.actions("episode").map(x => this.#entries(x.id));
    const entries = all.flat().filter(e => e.phase === "intent" && e.data.key.kind === "hlOrder" && e.seq <= a.journalSequence).sort((x, y) => x.seq - y.seq);
    check(entries.length <= 64);
    for (const rows of all) check(fold(rows.filter(e => e.seq <= a.journalSequence)).open.length === 0);
    return entries;
  }
  #validateCleanup(v: Prepared, held: Held, sources: HlAccountObservation[]) {
    check(v.cleanup && same(v.admission, held.original) && v.request.action.type === "order" && v.sources.length === 1 && v.base?.cleanup &&
      equal(v.base.cleanup.programEvidence, v.cleanup.programEvidence) && equal(v.base.cleanup.admissionEvidence, v.cleanup.admissionEvidence) && v.base.cleanup.debtUnits === "0" &&
      held.allocation.dependsOnAllocationIds.length === 1 && held.allocation.dependsOnAllocationIds[0] === "base-flat");
    const priors = this.#cleanupOrderIntents(v.admission); check(priors.length === v.priorOrders.length);
    const indices = this.#indices<Prepared>(PREP), events = held.ledger.projection.events;
    let position: bigint | undefined;
    for (let n = 0; n < priors.length; n++) {
      const e = priors[n]!, proof = v.priorOrders[n]!; if (e.phase !== "intent" || e.data.key.kind !== "hlOrder") return fail();
      const i = indices.find(x => equal(x.ref, proof.prepared)); check(i && i.seq < e.seq && this.#key(i.value)?.seq === e.seq);
      const pv = i!.value, ownEntries = this.#entries(e.id), prefix = ownEntries.filter(x => x.seq <= e.seq);
      checkPreparedHlRequest(pv.request, this.#policy.preparation); this.#checkPlan(pv, prefix, e.data.key); this.#prefix(pv, prefix);
      const groupEvents = events.filter(x => (x.payload.type === "group-reserved" || x.payload.type === "cleanup-reserve-converted") && x.payload.group.groupId === pv.groupId);
      check(groupEvents.length === 1); const gp = groupEvents[0]!.payload;
      if (gp.type !== "group-reserved" && gp.type !== "cleanup-reserve-converted") return fail();
      check(gp.group.stageId === this.#o.session.binding().stageId && gp.group.purpose === (pv.cleanup ? "cleanup" : "ordinary") &&
        gp.group.allocations.find(x => x.allocationId === pv.allocationId)?.boundEvidence.some(x => equal(x, pv.planEvidence)));
      if (pv.cleanup) check(pv.groupId === v.groupId && equal(pv.cleanup.programEvidence, v.cleanup!.programEvidence));
      const previous = this.#sources(pv).at(-1)!, beforePosition = exact(previous.facts.initial.assetPositions[0]?.position.szi ?? "0");
      if (position !== undefined) check(position === beforePosition); position = beforePosition;
      this.#bound(pv, e.data.key); const oid = this.#ack(e.data.key), o = proof.observation, { sha256, ...body } = o;
      check(configHash(body) === sha256 && same(o.key, e.data.key) && o.keyJson === JSON.stringify(e.data.key) && o.keyJsonSha256 === byteHash(o.keyJson) &&
        o.policySha256 === this.#policy.preparation.orderPolicySha256 && o.quantityCoverage === "verified" && (oid === undefined || o.terminal.order.oid === oid) &&
        o.feeCoverage === "verified-usdc" && (!pv.cleanup || this.#knownCost(pv, o) <= usd(pv.cost.ceilingUsd)));
      this.#compatibleTerminalHistory(proof.prepared, o);
      position += (e.data.key.side === "buy" ? 1n : -1n) * exact(o.matchedSize);
      check(sources[0]!.facts.initial.time >= o.terminal.statusTimestamp && sources[0]!.startedAtUtcMs >= previous.completedAtUtcMs);
      // Process-local source monotonic stamps are not comparable across cold restart. Current source freshness is separately sealed.
      const replies = this.#replies(e.data.key).filter(x => x.value.observation.normalizedReply.status === "ok");
      if (replies.length) check(replies.some(x => x.value.observation.timing.replyObservedAtUtcMs <= sources[0]!.startedAtUtcMs));
      const step = fold(ownEntries).steps.find(x => x.index === e.index), ordinal = step?.intents.findIndex(x => same(x.key, e.data.key));
      const settlement = step?.settled.find(x => x.intent === ordinal);
      check(settlement && (exact(o.matchedSize) === 0n ? settlement.status === "none" : settlement.status === "applied" && settlement.filled === Number(o.matchedSize)));
    }
    if (position !== undefined) check(position === exact(sources[0]!.facts.initial.assetPositions[0]?.position.szi ?? "0"));
    return held;
  }
  #validate(v: Prepared, key?: HlJournalKey) {
    const r = v.request, held = this.#resolve(r, v.cleanup), entries = this.#entries(r.origin.episode), p = this.#policy.preparation;
    check(v.groupId === held.group.groupId && v.allocationId === held.allocation.allocationId && equal(v.planEvidence, held.evidence) && equal(v.policy, this.#policyRef));
    const credit = creditInFlight(this.#o.session.journal); check(credit.wallet === 0 && credit.freeMargin === 0);
    checkPreparedHlRequest(r, p); this.#checkPlan(v, entries, key);
    const sources = this.#sources(v); this.#prefix(v, entries);
    if (v.base) { const b = v.base; check(v.notAfterUtcMs <= b.notAfterUtcMs && b.freshnessBootId === v.bootId && BigInt(v.untilMonotonicNs) <= BigInt(b.freshnessUntilMonotonicNs)); }
    if (v.cleanup) return this.#validateCleanup(v, held, sources);
    const priors = entries.filter(e => e.phase === "intent" && e.data.key.kind === "hlOrder" && e.seq > held.group.stateAnchor.seq && e.seq <= v.admission.journalSequence);
    check(priors.length === v.priorOrders.length);
    const provenSetup: HlJournalKey[] = []; let position: bigint | undefined;
    for (let n = 0; n < priors.length; n++) {
      const e = priors[n]!, proof = v.priorOrders[n]!; if (e.phase !== "intent" || e.data.key.kind !== "hlOrder") return fail();
      const i = this.#indices<Prepared>(PREP).find(x => equal(x.ref, proof.prepared)); check(i && i.seq < e.seq && this.#key(i.value)?.seq === e.seq);
      const pv = i!.value;
      checkPreparedHlRequest(pv.request, p); checkPreparedHlPlan(pv.request, pv.admission, entries.filter(x => x.seq <= e.seq), { engineTargets: this.#targets, engineMaxLeverage: p.engineMaxLeverage,
        baseAccount: this.#baseAccount, groupId: v.groupId, allocationId: pv.allocationId, ...(pv.base && { baseExposure: pv.base }), key: e.data.key });
      provenSetup.push(...this.#prefix(pv, entries.filter(x => x.seq <= e.seq)));
      const previous = this.#sources(pv).at(-1)!, beforePosition = exact(previous.facts.initial.assetPositions[0]?.position.szi ?? "0");
      if (position !== undefined) check(position === beforePosition); position = beforePosition;
      this.#bound(i!.value, e.data.key); const oid = this.#ack(e.data.key), o = proof.observation, { sha256, ...body } = o;
      check(configHash(body) === sha256 && same(o.key, e.data.key) && o.keyJson === JSON.stringify(e.data.key) && o.keyJsonSha256 === byteHash(o.keyJson) &&
        o.policySha256 === p.orderPolicySha256 && o.quantityCoverage === "verified" && (oid === undefined || o.terminal.order.oid === oid));
      check(o.feeCoverage === "verified-usdc" && this.#knownCost(pv, o) <= usd(pv.cost.ceilingUsd));
      position += (e.data.key.side === "buy" ? 1n : -1n) * exact(o.matchedSize);
      check(sources[0]!.facts.initial.time >= o.terminal.statusTimestamp && sources[0]!.startedAtUtcMs >= previous.completedAtUtcMs &&
        BigInt(sources[0]!.startedAtMonotonicNs) >= BigInt(previous.completedAtMonotonicNs));
      const positiveReplies = this.#replies(e.data.key).filter(x => x.value.observation.normalizedReply.status === "ok");
      if (positiveReplies.length) check(positiveReplies.some(x => x.value.observation.timing.replyObservedAtUtcMs <= sources[0]!.startedAtUtcMs &&
        BigInt(x.value.observation.timing.replyObservedAtMonotonicNs) <= BigInt(sources[0]!.startedAtMonotonicNs)));
      const step = held.episode.steps.find(s => s.index === e.index)!, ordinal = step.intents.findIndex(x => same(x.key, e.data.key)), settlement = step.settled.find(x => x.intent === ordinal);
      check(settlement && (exact(o.matchedSize) === 0n ? settlement.status === "none" : settlement.status === "applied" && settlement.filled === Number(o.matchedSize)));
    }
    if (position !== undefined) check(position === exact(sources[0]!.facts.initial.assetPositions[0]?.position.szi ?? "0"));
    // Dependency steps must really be completed. Base effects are proved by the owned exposure reader;
    // prior order effects above use terminal quantity. Other cross-step setup dependencies are not supported yet.
    for (const id of held.allocation.dependsOnAllocationIds) {
      const step = held.episode.steps.find(s => `step-${s.index}` === id); check(step?.done && step.intents.length > 0);
      check(step!.intents.every(i => (() => { const k = i.key; return k.kind === "baseTx" ? v.base?.predecessors.some(b => b.key.hash === k.hash) : (k.kind === "hlOrder" ? v.priorOrders.some(o => same(o.observation.key, k)) : provenSetup.some(x => same(x, k))); })()));
    }
    return held;
  }
  #seal(v: Prepared, ref?: Artifact) {
    this.#owned(); this.#assertNoRecordedOverrun(v.cleanup ? "cleanup" : "ordinary"); const { session, lifecycle } = this.#o, before = session.journal.finiteSnapshot(session), control = lifecycle.snapshot();
    const supplied = this.#o.sample(); if (supplied instanceof Promise) { void supplied.catch(() => {}); return fail(); } const sample = structuredClone(supplied);
    const key = this.#key(v)?.key, held = this.#validate(v, key), indices = this.#indices<Prepared>(PREP), own = indices.filter(i => i.value.request.requestSha256 === v.request.requestSha256);
    if (v.cleanup) for (const action of session.journal.actions("episode"))
      check(fold(this.#entries(action.id)).open.every(o => key && same(o.key, key)));
    check(ref ? own.length === 1 && equal(own[0]!.ref, ref) && same(own[0]!.value, v) : own.length === 0);
    const values = indices.filter(i => i.value.groupId === v.groupId && i.value.allocationId === v.allocationId).map(i => i.value); if (!ref) values.push(v);
    check(indices.length + (ref ? 0 : 1) <= this.#policy.maxPreparations && values.length <= held.allocation.maximumAttempts &&
      values.reduce((n, x) => n + usd(x.cost.ceilingUsd), 0n) <= usd(held.allocation.ceilingUsd!) && held.allocation.nativeLiabilities.length === 0);
    const bound = held.ledger.projection.events.filter(e => e.payload.type === "allocation-bound" && e.payload.groupId === v.groupId && e.payload.allocationId === v.allocationId);
    check(bound.every(e => { const p = e.payload; return p.type === "allocation-bound" && values.some(x => p.reservationId === `prepared-${x.request.requestSha256}`); }));
    const until = Math.min(v.request.expiresAfter, parseUtc(held.group.expiresAt), v.admission.readWindow!.startedAtMs + this.groupAdmission.maxSnapshotAgeMs,
      v.admission.snapshot.prices.ts + this.groupAdmission.maxSnapshotAgeMs, v.admission.snapshot.hlAt! + this.groupAdmission.maxSnapshotAgeMs);
    check(v.notAfterUtcMs <= until);
    const clock = lifecycle.dispatchClock(); check(clock.bootId === v.bootId && BigInt(clock.monotonicNs) < BigInt(v.untilMonotonicNs) && this.#now() < v.notAfterUtcMs);
    lifecycle.assertDispatch(v.cleanup ? "cleanup" : "ordinary", sample, new Date(v.notAfterUtcMs).toISOString());
    const stage = held.ledger.projection.stages.find(x => x.stageId === session.binding().stageId)!;
    lifecycle.assertDispatchBinding(session.store, session.writer(), stage.origin.manifest, stage.manifest.sha256, stage.origin.manifestIntentSha256);
    check(equal(control, lifecycle.snapshot())); session.store.assertCurrent(session, control); session.ledger.assertCurrentHead(session, held.ledger.head);
    check(equal(before, session.journal.finiteSnapshot(session))); this.#owned();
    const end = lifecycle.dispatchClock(); check(this.#now() < v.notAfterUtcMs && end.bootId === v.bootId && BigInt(end.monotonicNs) < BigInt(v.untilMonotonicNs));
    this.#fresh(v); return held;
  }
  async #prepare(input: PreparedHlRequest): Promise<HlPreparationReceipt> {
    const r = freeze(structuredClone(input)); checkPreparedHlRequest(r, this.#policy.preparation);
    const prior = this.#indices<Prepared>(PREP).filter(i => i.value.request.requestSha256 === r.requestSha256);
    if (prior.length) { check(prior.length === 1); this.#seal(prior[0]!.value, prior[0]!.ref); return this.#receipt(prior[0]!.value, prior[0]!.ref); }
    const meta = r.sizing?.context.slippageFrom === "context" ? this.#groups.admittedCleanupRequest(originOf(r)) : undefined;
    const cleanup = meta && { programEvidence: this.#groups.resolveCleanup(originOf(r), meta.admissionEvidence).programEvidence, admissionEvidence: meta.admissionEvidence };
    const a = meta?.request ?? this.#groups.admittedRequest(r.origin.episode, r.origin.step, r.origin.attempt), held = this.#resolve(r, cleanup);
    check(held.episode.open.length === 0);
    const start = this.#o.lifecycle.dispatchClock(), observations = r.sizing!.decisions.map(d => this.#source.resolve(d.reading)); this.#source.resolve(r.sizing!.initial);
    const originalUntil = Math.min(r.expiresAfter, parseUtc(held.group.expiresAt), a.readWindow!.startedAtMs + this.groupAdmission.maxSnapshotAgeMs,
      a.snapshot.prices.ts + this.groupAdmission.maxSnapshotAgeMs, a.snapshot.hlAt! + this.groupAdmission.maxSnapshotAgeMs, ...observations.map(o => o.notAfterUtcMs));
    const sourceMono = a.readWindow!.startedMonotonicMs + Math.min(a.readWindow!.startedAtMs, a.snapshot.prices.ts, a.snapshot.hlAt!) + this.groupAdmission.maxSnapshotAgeMs - a.readWindow!.startedAtMs;
    const outerStart = performance.now(), hrStart = process.hrtime.bigint(), bootStart = BigInt(start.monotonicNs);
    const supplied = this.#o.sample(); if (supplied instanceof Promise) { void supplied.catch(() => {}); return fail(); }
    const dispatch = this.#o.lifecycle.assertDispatch(cleanup ? "cleanup" : "ordinary", structuredClone(supplied), new Date(originalUntil).toISOString());
    let remainingMs = Math.min(originalUntil - this.#now(), sourceMono - outerStart,
      ...observations.map(o => Number(BigInt(o.notAfterMonotonicNs) - hrStart) / 1e6), dispatch.notAfterMonotonicMs - Number(bootStart / 1000000n));
    check(remainingMs > 0); const controller = new AbortController(); let finished = false;
    let currentUntil = originalUntil;
    const current = () => { const c = this.#o.lifecycle.dispatchClock(), now = this.#now(), ns = BigInt(c.monotonicNs), hr = process.hrtime.bigint();
      check(!finished && !controller.signal.aborted && now >= parseUtc(start.utc) && now < currentUntil && c.bootId === start.bootId && ns >= bootStart &&
        Number(ns - bootStart) / 1e6 < remainingMs && performance.now() - outerStart < remainingMs && hr >= hrStart && Number(hr - hrStart) / 1e6 < remainingMs); };
    current(); let timer = setTimeout(() => controller.abort(), Math.max(1, remainingMs));
    const tighten = (utc: number, bootNs?: bigint, sourceNs?: bigint) => {
      const clock = this.#o.lifecycle.dispatchClock(); currentUntil = Math.min(currentUntil, utc);
      const elapsed = performance.now() - outerStart;
      remainingMs = Math.min(remainingMs, elapsed + currentUntil - this.#now(),
        ...(bootNs === undefined ? [] : [Number(bootNs - bootStart) / 1e6]),
        ...(sourceNs === undefined ? [] : [Number(sourceNs - hrStart) / 1e6]));
      check(clock.bootId === start.bootId); current(); clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), Math.max(1, remainingMs - elapsed));
    };
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new SubmissionDeniedError("verification-failed")), { once: true }));
    void aborted.catch(() => {});
    try { return await Promise.race([(async () => {
    current(); const previous = this.#indices<Prepared>(PREP).filter(i => i.value.admission.requestSha256 === a.requestSha256);
    const needsBase = r.origin.operation === "resizeShort" || this.#entries(r.origin.episode).some(e => e.seq > held.group.stateAnchor.seq && e.phase === "intent" && e.data.key.kind === "baseTx");
    const base = needsBase ? previous.length ? previous[0]!.value.base : cleanup ? await this.#base.observeCleanupBaseFlat(originOf(r), cleanup.admissionEvidence, { signal: controller.signal }) : await this.#base.observeBaseExposure(r.origin, { signal: controller.signal }) : null;
    current(); if (base) tighten(base.notAfterUtcMs, BigInt(base.freshnessUntilMonotonicNs));
    const priorOrders: Prepared["priorOrders"] = [];
    let until = Math.min(r.expiresAfter, parseUtc(held.group.expiresAt), a.readWindow!.startedAtMs + this.groupAdmission.maxSnapshotAgeMs,
      a.snapshot.prices.ts + this.groupAdmission.maxSnapshotAgeMs, a.snapshot.hlAt! + this.groupAdmission.maxSnapshotAgeMs, ...observations.map(o => o.notAfterUtcMs), ...(base ? [base.notAfterUtcMs] : []));
    for (const e of cleanup ? this.#cleanupOrderIntents(a) : this.#entries(r.origin.episode).filter(e => e.seq > held.group.stateAnchor.seq && e.seq <= a.journalSequence && e.phase === "intent" && e.data.key.kind === "hlOrder")) {
      if (e.phase !== "intent" || e.data.key.kind !== "hlOrder") return fail();
      const indices = this.#indices<Prepared>(PREP).filter(i => this.#key(i.value)?.seq === e.seq); check(indices.length === 1);
      const acknowledgedOid = this.#ack(e.data.key); current();
      const observation = await this.#orders.observe(e.data.key, { notAfterUtcMs: until, acknowledgedOid, signal: controller.signal }); current(); tighten(observation.notAfterUtcMs, undefined, BigInt(observation.notAfterMonotonicNs)); this.#orders.resolve(observation);
      this.#compatibleTerminalHistory(indices[0]!.ref, observation); current();
      const overrun = this.#knownCost(indices[0]!.value, observation) > usd(indices[0]!.value.cost.ceilingUsd);
      if (overrun) this.#groups.revoke();
      try { this.#publish("finite-hl-terminal.v1", { prepared: indices[0]!.ref, observation }); }
      catch { if (!overrun || cleanup && !indices[0]!.value.cleanup) return fail(); /* Still attempt both durable stop records after evidence I/O failure. */ }
      if (overrun && (!cleanup || indices[0]!.value.cleanup)) {
        try { await this.#o.lifecycle.stop("hl-actual-cost-overrun", this.#anchor()); }
        finally { const b = this.#o.session.binding();
          this.#o.session.ledger.append({ type: "stop-latched", campaignId: b.campaignId, stageId: b.stageId, reasonCodes: ["hl-actual-cost-overrun"], phase: "stop-normal", anchor: this.#anchor() }, new Date(this.#now()).toISOString(), this.#anchor()); }
        return fail();
      }
      check(observation.quantityCoverage === "verified" && observation.feeCoverage === "verified-usdc");
      priorOrders.push({ prepared: indices[0]!.ref, observation }); until = Math.min(until, observation.notAfterUtcMs);
    }
    current(); const end = this.#o.lifecycle.dispatchClock(), hr = process.hrtime.bigint(); check(end.bootId === start.bootId);
    let remaining = BigInt(Math.floor(Math.min(until - parseUtc(end.utc), sourceMono - performance.now()) * 1e6));
    for (const o of [...observations, ...priorOrders.map(p => p.observation)]) { const left = BigInt(o.notAfterMonotonicNs) - hr; if (left < remaining) remaining = left; }
    let ns = BigInt(end.monotonicNs) + remaining;
    if (base && BigInt(base.freshnessUntilMonotonicNs) < ns) ns = BigInt(base.freshnessUntilMonotonicNs);
    const outerNs = bootStart + BigInt(Math.floor(remainingMs * 1e6)); if (outerNs < ns) ns = outerNs;
    const sources = observations.map(o => { current(); return this.#publish(SOURCE, o); });
    const v: Prepared = freeze({ request: r, admission: a, groupId: held.group.groupId, allocationId: held.allocation.allocationId, planEvidence: held.evidence, policy: this.#policyRef,
      ...(cleanup && { cleanup }), sources, base, priorOrders, notAfterUtcMs: until, bootId: start.bootId, untilMonotonicNs: String(ns), cost: nominalHlCost(r, observations.at(-1)!, this.#policy.preparation, this.#groups.policy.maxNotionalUsd) });
    current(); this.#seal(v); current(); const ref = this.#publish(PREP, v); current(); this.#seal(v, ref); current(); return this.#receipt(v, ref);
    })(), aborted]); } finally { finished = true; clearTimeout(timer); controller.abort(); }
  }
  #receipt(v: Prepared, ref: Artifact): HlPreparationReceipt {
    return { requestSha256: v.request.requestSha256, notAfterUtcMs: v.notAfterUtcMs, assertCurrent: () => { try { this.#seal(v, ref); } catch { fail(); } },
      recorded: signed => this.#exclusive(() => this.#bind(v, ref, signed)) };
  }
  #bound(v: Prepared, key: HlJournalKey) {
    const ledger = this.#o.session.ledger.verifiedProjection(), reservationId = `prepared-${v.request.requestSha256}`, permitId = `permit-${v.request.requestSha256}`;
    const bindings = ledger.projection.events.filter(e => e.payload.type === "allocation-bound" && e.payload.reservationId === reservationId);
    const permits = ledger.projection.events.filter(e => e.payload.type === "submission-permitted" && e.payload.permitId === permitId);
    check(bindings.length === 1 && permits.length === 1); const binding = bindings[0]!, permit = permits[0]!.payload;
    check(same(binding.payload, this.#binding(v, key)) && permit.type === "submission-permitted" && permit.reservationId === reservationId && permit.bindingEventSeq === binding.eventSeq &&
      same(permit.signedKey, this.#budgetKey(v.request, key)) && permit.purpose === (v.cleanup ? "cleanup" : "ordinary") && permit.notAfter === new Date(v.notAfterUtcMs).toISOString() && permit.journalIntentAnchor.seq >= this.#key(v)!.seq);
    return { ledger, binding, permitId, reservationId };
  }
  #binding(v: Prepared, key: HlJournalKey) {
    return { type: "allocation-bound" as const, reservationId: `prepared-${v.request.requestSha256}`, groupId: v.groupId, allocationId: v.allocationId,
      attemptId: `prepared-${v.request.requestSha256}`, economicCostIdentity: `hl-${v.request.typedDataHash.slice(2)}`, signedKey: this.#budgetKey(v.request, key), ceilingUsd: v.cost.ceilingUsd, nativeLiabilities: [] };
  }
  async #bind(v: Prepared, ref: Artifact, signed: SignedHlAction) {
    const key = this.#key(v); check(key?.key.signed && same(key.key.signed, signed) && JSON.stringify(signed.action) === JSON.stringify(v.request.action));
    check(await ownerSigned(key!.key, { network: v.request.network, account: v.request.account.toLowerCase() as `0x${string}`, signer: v.request.account.toLowerCase() as `0x${string}` }));
    const held = this.#seal(v, ref), index = this.#indices<Prepared>(PREP).find(i => equal(i.ref, ref))!;
    check(index.seq < key!.seq && held.episode.open.some(o => same(o.key, key!.key)));
    const bound = this.#binding(v, key!.key), existing = held.ledger.projection.events.filter(e => e.payload.type === "allocation-bound" && e.payload.reservationId === bound.reservationId);
    check(existing.length <= 1); if (existing.length) check(same(existing[0]!.payload, bound));
    const event = existing[0] ?? this.#o.session.ledger.append(bound, new Date(this.#now()).toISOString(), this.#anchor()); this.#seal(v, ref);
    const permitId = `permit-${v.request.requestSha256}`, permits = this.#o.session.ledger.verifiedProjection().projection.events.filter(e => e.payload.type === "submission-permitted" && e.payload.permitId === permitId);
    check(permits.length <= 1);
    if (!permits.length) this.#o.session.ledger.append({ type: "submission-permitted", permitId, reservationId: bound.reservationId, bindingEventSeq: event.eventSeq,
      journalIntentAnchor: this.#anchor(), signedKey: bound.signedKey, purpose: v.cleanup ? "cleanup" : "ordinary", leaseGeneration: held.group.leaseGeneration, notAfter: new Date(v.notAfterUtcMs).toISOString() }, new Date(this.#now()).toISOString(), this.#anchor());
    this.#bound(v, key!.key); this.#seal(v, ref);
  }
  async recoverBindings(): Promise<void> { return this.#exclusive(async () => {
    for (const i of this.#indices<Prepared>(PREP)) { const k = this.#key(i.value)?.key;
      if (k?.signed && fold(this.#entries(i.value.request.origin.episode)).open.some(o => same(o.key, k))) await this.#bind(i.value, i.ref, k.signed); }
  }); }
  async #admit(input: Submission): Promise<SubmissionPermit> {
    try {
      const r = submissionRequest(input), frame = this.#frames.getStore(); check(frame && !frame.closed && !frame.recorded && same(frame.request, r) && r.venue === "hyperliquid");
      const payload = JSON.parse(r.signedPayload); check(Object.keys(payload).every(k => ["action", "nonce", "expiresAfter", "signature", "vaultAddress"].includes(k)) && payload.vaultAddress == null);
      const signed = signedHlActionSchema.parse({ action: payload.action, nonce: payload.nonce, expiresAfter: payload.expiresAfter, signature: payload.signature }), items = this.#indices<Prepared>(PREP).filter(i => this.#key(i.value)?.key.signed && same(this.#key(i.value)!.key.signed, signed));
      check(items.length === 1); const i = items[0]!, v = i.value, k = this.#key(v)!.key;
      check(JSON.stringify(signed.action) === JSON.stringify(v.request.action) && await ownerSigned(k, { network: v.request.network, account: v.request.account.toLowerCase() as `0x${string}`, signer: v.request.account.toLowerCase() as `0x${string}` }));
      const current = (mark = false, expected?: { journal: ReturnType<FiniteStorageSession["journal"]["finiteSnapshot"]>; ledger: LedgerHead; control: ReturnType<LifecycleController["snapshot"]>; writer: unknown }): ReturnType<LifecycleController["assertDispatch"]> => {
        const held = this.#seal(v, i.ref); check(held.episode.open.some(o => same(o.key, k)));
        const bound = this.#bound(v, k), before = this.#o.session.journal.finiteSnapshot(this.#o.session), control = this.#o.lifecycle.snapshot(), supplied = this.#o.sample();
        if (supplied instanceof Promise) { void supplied.catch(() => {}); return fail(); }
        const sample = structuredClone(supplied);
        let window = this.#o.lifecycle.assertDispatch(v.cleanup ? "cleanup" : "ordinary", structuredClone(sample), new Date(v.notAfterUtcMs).toISOString());
        this.#o.session.ledger.assertSubmissionPermit(bound.permitId, window.effectiveAt, this.#anchor());
        const stage = held.ledger.projection.stages.find(x => x.stageId === this.#o.session.binding().stageId)!;
        this.#o.lifecycle.assertDispatchBinding(this.#o.session.store, this.#o.session.writer(), stage.origin.manifest, stage.manifest.sha256, stage.origin.manifestIntentSha256);
        window = this.#o.lifecycle.assertDispatch(v.cleanup ? "cleanup" : "ordinary", structuredClone(sample), new Date(v.notAfterUtcMs).toISOString());
        check(equal(control, this.#o.lifecycle.snapshot()));
        this.#o.session.store.assertCurrent(this.#o.session, control); this.#o.session.ledger.assertCurrentHead(this.#o.session, bound.ledger.head);
        check(equal(before, this.#o.session.journal.finiteSnapshot(this.#o.session))); this.#owned();
        if (frame!.marker) {
          assertCurrentProcessIdentity(frame!.marker.completed.process);
          const retained = this.#inventory().markers.find(x => equal(x.ref, frame!.marker!.artifact)); check(retained && same(retained.value, frame!.marker.value));
        }
        const writer = this.#o.session.writer(), sourceUntil = this.#fresh(v);
        const final = this.#o.lifecycle.dispatchClock(); check(final.bootId === v.bootId && this.#now() < v.notAfterUtcMs && BigInt(final.monotonicNs) < BigInt(v.untilMonotonicNs));
        if (expected) check(equal(expected.journal, before) && equal(expected.ledger, bound.ledger.head) && equal(expected.control, control) && equal(expected.writer, writer));
        // After every callback-bearing validation, retain the exact originally expected heads.
        check(equal(control, this.#o.lifecycle.snapshot())); this.#o.session.store.assertCurrent(this.#o.session, control);
        this.#o.session.ledger.assertCurrentHead(this.#o.session, bound.ledger.head); check(equal(before, this.#o.session.journal.finiteSnapshot(this.#o.session)));
        check(process.hrtime.bigint() < sourceUntil);
        const notAfterMonotonicMs = Math.min(window.notAfterMonotonicMs, Number(BigInt(v.untilMonotonicNs) / 1000000n));
        frame!.certificate = freeze({ prepared: i.ref, request: r as Certificate["request"], keyJson: JSON.stringify(k), permitId: bound.permitId, reservationId: bound.reservationId,
          bindingEventSeq: bound.binding.eventSeq, journal: { seq: before.seq, floor: before.floor }, ledger: bound.ledger.head, writer, notAfterUtcMs: window.notAfterUtcMs, notAfterMonotonicMs,
          ...(frame!.marker && { possibleDispatch: { artifact: frame!.marker.artifact, completed: frame!.marker.completed } }) });
        if (mark && k.kind !== "hlOrder") {
          if (!frame!.marker) {
            check(frame!.markerReserved); const certificate = frame!.certificate!;
            const value: PossibleDispatch = freeze({ schemaVersion: 1, kind: POSSIBLE, markerId: randomUUID(), certificate,
              lifecycleBootId: v.bootId, untilMonotonicNs: v.untilMonotonicNs, created: this.#clock(), binding: this.#o.session.binding() });
            this.#markerClock(value.created); check(equal(value.created.process, certificate.writer) && value.created.utcMs < certificate.notAfterUtcMs);
            frame!.markerReserved = false; this.#activeMarkers--;
            const artifact = this.#publish(POSSIBLE, value), after = this.#o.session.journal.finiteSnapshot(this.#o.session);
            check(after.seq === before.seq + 1); fileFloor(this.#o.session.paths().journal, 64 << 20, before.floor);
            const index = this.#indices<PossibleDispatch>(POSSIBLE).find(x => equal(x.ref, artifact)); check(index?.seq === after.seq);
            this.#o.session.store.assertCurrent(this.#o.session, control); this.#o.session.ledger.assertCurrentHead(this.#o.session, bound.ledger.head);
            check(equal(control, this.#o.lifecycle.snapshot()) && equal(certificate.writer, this.#o.session.writer()));
            const completed = this.#clock(); check(completed.utcMs >= value.created.utcMs && BigInt(completed.monotonicNs) >= BigInt(value.created.monotonicNs));
            frame!.marker = { artifact, value, completed };
            return current(false, { journal: after, ledger: bound.ledger.head, control, writer: certificate.writer });
          }
        }
        return { ...window, notAfterMonotonicMs };
      };
      const w = current(); return { payloadSha256: r.payloadSha256, notAfterUtcMs: w.notAfterUtcMs, notAfterMonotonicMs: w.notAfterMonotonicMs,
        assertCurrent: () => { try { const later = current(true); check(later.notAfterUtcMs >= w.notAfterUtcMs && later.notAfterMonotonicMs >= w.notAfterMonotonicMs); } catch { fail(); } } };
    } catch { return fail(); }
  }
  #historical(c: Certificate, verified = this.#o.session.ledger.verifiedProjection()) {
    this.#owned(); fileFloor(this.#o.session.paths().journal, 64 << 20, c.journal.floor);
    const head = structuredClone(c.ledger);
    check(head && typeof head === "object" && !Array.isArray(head) && Object.keys(head).sort().join(",") === "eventSeq,eventSha256" &&
      Number.isSafeInteger(head.eventSeq) && head.eventSeq >= 0 &&
      (head.eventSeq === 0 ? head.eventSha256 === null : typeof head.eventSha256 === "string" && /^[a-f0-9]{64}$/.test(head.eventSha256)));
    const events = verified.projection.events;
    // This predicate needs historical event membership, not an historical financial projection.
    // Full current replay still authenticates every suffix event/artifact; authenticate the exact
    // certificate prefix and constrain BOTH memberships to it instead of replaying that prefix again.
    check(head.eventSeq <= events.length);
    check(head.eventSha256 === (head.eventSeq === 0 ? null : events[head.eventSeq - 1]!.eventSha256));
    check(events.some(e => e.eventSeq <= head.eventSeq && e.eventSeq === c.bindingEventSeq && e.payload.type === "allocation-bound" && e.payload.reservationId === c.reservationId) &&
      events.some(e => e.eventSeq <= head.eventSeq && e.payload.type === "submission-permitted" && e.payload.permitId === c.permitId && e.payload.reservationId === c.reservationId));
  }
  async #recordReply(e: Readonly<HlExchangeObservation>, signal: AbortSignal) {
    const frame = this.#frames.getStore(), c = frame?.certificate; check(frame && c && frame.reserved && !frame.closed && !frame.recorded && !signal.aborted);
    check(same(e.request, c!.request) && same(e.request, frame!.request) && e.wireBodySha256 === byteHash(c!.request.signedPayload));
    check(!this.#indices<Reply>(REPLY).some(x => x.value.observation.attemptId === e.attemptId));
    // Historical fact remains valuable after stop or expiry. No ordinary seal runs after dispatch.
    this.#historical(c!); check(equal(c!.writer, this.#o.session.writer()));
    // Its reserved slot is consumed by the synchronous publication; no await/callback can race this transition.
    frame!.reserved = false; this.#activeReplies--;
    let certificate = c!;
    if (JSON.parse(c!.keyJson).kind !== "hlOrder") {
      check(frame!.marker && c!.possibleDispatch && equal(c!.possibleDispatch.artifact, frame!.marker.artifact));
      assertCurrentProcessIdentity(frame!.marker!.completed.process);
      check(e.timing.dispatchStartedAtUtcMs >= frame!.marker!.completed.utcMs && BigInt(e.timing.dispatchStartedAtMonotonicNs) >= BigInt(frame!.marker!.completed.monotonicNs));
      certificate = freeze({ ...c!, possibleDispatch: { ...c!.possibleDispatch!, transportClockId: e.timing.clockId } });
    }
    this.#publish(REPLY, { certificate, observation: e }); frame!.recorded = true;
  }
  /** Private possible-send inventory. An absent linked reply is unknown, never proof of dispatch or zero cost. */
  possibleDispatches(): readonly { artifact: Artifact; observation: PossibleDispatch; reply: Artifact | null }[] {
    try { const inventory = this.#inventory(); return freeze(inventory.markers.map(m => ({ artifact: m.ref, observation: m.value,
      reply: inventory.replies.find(r => r.value.certificate.possibleDispatch && equal(r.value.certificate.possibleDispatch.artifact, m.ref))?.ref ?? null }))); } catch { return fail(); }
  }
  /** Read-only private evidence, including refusals and distinct same-key physical replays. */
  replies(): readonly { artifact: Artifact; observation: HlExchangeObservation }[] {
    try { return freeze(this.#inventory().replies.map(x => ({ artifact: x.ref, observation: x.value.observation }))); } catch { return fail(); }
  }
}
Object.freeze(FiniteHlRegistrar.prototype);
