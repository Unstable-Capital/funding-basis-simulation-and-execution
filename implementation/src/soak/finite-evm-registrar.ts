/** Owned finite Base preparation -> durable engine intent -> allocation binding -> physical permit. */
import { encodeExecutionJson, decodeExecutionJson } from "./finite-execution-json.ts";
import type { Config } from "../config/schema.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, parseUnits, erc20Abi, zeroAddress, type Hex, type TransactionSerialized } from "viem";
import { fold } from "../engine/episode.ts";
import { configHash, episodeEntrySchema, type EpisodeEntry } from "../engine/types.ts";
import type { GroupAdmission, GroupAdmissionRequest } from "../engine/group-admission.ts";
import type { BaseTxKey } from "../chain/txlane.ts";
import type { EvmPreparation, EvmPreparationReceipt, PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { SubmissionDeniedError } from "../exec/admission.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { morphoBlueAbi, oracleAbi, irmAbi } from "../markets/morpho/abi.ts";
import { accrue, toAssetsUp } from "../markets/morpho/math.ts";
import { MORPHO_BLUE, withInterestBuffer } from "../markets/morpho/adapter.ts";
import { FinitePlanReservations, assertFinitePlanReservationsOwnership } from "./finite-stage-groups.ts";
import { BaseNativeCostSource, preparedEvmEncoding, type BaseNativeQuote } from "./base-native-costs.ts";
import { BaseFundingStateSource, type BaseFundingPolicy, type BaseFundingState } from "./base-funding-state.ts";
import { BaseReceiptCostSource, type BaseReceiptCostObservation } from "./base-receipt-costs.ts";
import { readPinnedBaseExposure, type BaseExposureObservation } from "./base-exposure.ts";
import { nativeCostClient } from "./native-cost-rpc.ts";
import { byteHash, equal, jsonLine, publishJson, readExactFile } from "./finite-storage-io.ts";
import { checkBaseFunding, checkBaseRequest, preparedBasePolicySchema, type PreparedBasePolicy } from "./prepared-base-checks.ts";
import { checkPreparedPlan, checkPreparedCleanupPlan } from "./prepared-plan-checks.ts";
import { checkBaseCleanupRequest, checkBaseCleanupFunding } from "./prepared-base-cleanup.ts";
import { parseUtc, usd, usdString } from "./primitives.ts";
import type { Anchor, Artifact, ChildAllocation, GroupReservation, NativeLiability } from "./types.ts";
import type { FiniteStorageSession } from "./finite-storage.ts";
import type { LifecycleController } from "./lifecycle.ts";

type Options = ConstructorParameters<typeof FinitePlanReservations>[0];
interface Preparation {
  schemaVersion: 1; kind: "finite-prepared-base.v1"; groupId: string; allocationId: string;
  request: PreparedEvmRequest; admissionJson: string; planEvidence: Artifact; policy: Artifact;
  /** Absent only for legacy ordinary preparations. Both immutable cleanup references are required together. */
  cleanup?: { programEvidence: Artifact; admissionEvidence: Artifact };
  native: BaseNativeQuote; funding: BaseFundingState;
  originalSizing: null | { block: { number: string; hash: Hex; timestampSeconds: string }; positionCollateral: string; walletCollateral: string; oraclePrice: string;
    borrowShares?: string; debt?: string; walletLoan?: string };
  executor: { blockHash: Hex; codeHash: Hex; owner: string; morpho: string; routers: string[] };
  predecessors: { prepared: Artifact; key: BaseTxKey; receipt: BaseReceiptCostObservation }[];
  notAfterUtcMs: number; freshnessBootId: string; freshnessUntilMonotonicNs: string; economicUsd: string; ceilingUsd: string; nativeLiabilities: NativeLiability[];
}
type Indexed = { ref: Artifact; value: Preparation; seq: number };
type Held = Pick<ReturnType<FinitePlanReservations["resolve"]>, "ledger" | "group" | "allocation" | "episode" | "original" | "evidence"> &
  { purpose: "ordinary" | "cleanup"; saved: { nativeEnvelope: BaseNativeQuote } };
const KIND = "finite-prepared-base", branded = new WeakSet<object>();
const fail = (): never => { throw new SubmissionDeniedError("verification-failed"); };
const check = (x: unknown): void => { if (!x) fail(); };
const freeze = <T>(x: T): T => { if (x && typeof x === "object") { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const freshness = (a: GroupAdmissionRequest, maxAge: number) => {
  check(a.readWindow && a.snapshot.hlAt !== undefined);
  return Math.min(a.readWindow!.startedAtMs, a.snapshot.prices.ts, a.snapshot.hlAt!) + maxAge;
};
const attempt = (r: PreparedEvmRequest) => `${r.origin.episode}/${r.origin.step}/${r.origin.attempt}`;
const cleanupOrigin = (r: PreparedEvmRequest) => ({ episode: r.origin.episode, step: r.origin.step, attempt: r.origin.attempt });
const signedKey = (r: PreparedEvmRequest, k: BaseTxKey) => ({ kind: "evm" as const, chainId: r.chainId, account: r.account, nonce: String(k.nonce), transactionHash: k.hash });

/** Gate integration accepts only a constructed, same-owner registrar; callers cannot supply a verification flag. */
export function assertFiniteEvmRegistrar(value: FiniteEvmRegistrar, session: FiniteStorageSession, lifecycle: LifecycleController): void {
  check(branded.has(value) && Object.getPrototypeOf(value) === FiniteEvmRegistrar.prototype); value.assertBinding(session, lifecycle);
}
/** Identity-only gate composition. Every physical request still resolves its original purpose and permit. */
export function assertFiniteEvmRegistrarOwnership(value: FiniteEvmRegistrar, session: FiniteStorageSession, lifecycle: LifecycleController): void {
  check(branded.has(value) && Object.getPrototypeOf(value) === FiniteEvmRegistrar.prototype); value.assertOwnershipBinding(session, lifecycle);
}
export class FiniteEvmRegistrar {
  readonly groupAdmission!: GroupAdmission;
  readonly prepareEvm!: EvmPreparation;
  readonly #groups!: FinitePlanReservations;
  readonly #native!: BaseNativeCostSource;
  readonly #funding!: BaseFundingStateSource;
  readonly #receipts!: BaseReceiptCostSource;
  readonly #policy!: PreparedBasePolicy;
  readonly #policyRef!: Artifact;
  readonly #o!: Options;
  readonly #journal!: FiniteStorageSession["journal"];
  readonly #ledger!: FiniteStorageSession["ledger"];
  readonly #store!: FiniteStorageSession["store"];
  #busy = false;
  constructor(input: Options, reservations?: FinitePlanReservations) {
    try {
    const rpc = input.rpc, captured = Object.freeze({ session: input.session, lifecycle: input.lifecycle,
      evidenceDirectory: input.evidenceDirectory, sample: input.sample,
      rpc: Object.freeze({ url: rpc.url, dispatch: rpc.dispatch ?? fetch }), nativePolicy: freeze(structuredClone(input.nativePolicy)) });
    this.#groups = reservations ?? new FinitePlanReservations(input);
    assertFinitePlanReservationsOwnership(this.#groups, input, captured);
    this.#o = Object.freeze({ ...captured, sample: captured.sample.bind(input) });
    this.#journal = this.#o.session.journal; this.#ledger = this.#o.session.ledger; this.#store = this.#o.session.store;
    const ref = this.#groups.policy.preparedEvmPolicyArtifact; check(ref); this.#policyRef = freeze(structuredClone(ref!));
    const raw = readExactFile(ref!.path, 64 << 10); check(byteHash(raw) === ref!.sha256);
    const parsed = preparedBasePolicySchema.parse(JSON.parse(raw.toString("utf8")));
    this.#funding = new BaseFundingStateSource(this.#o.rpc, parsed.funding as BaseFundingPolicy, () => this.#now());
    this.#policy = freeze({ ...parsed, funding: this.#funding.policy });
    check(equal(parsed.funding, this.#funding.policy) && this.#funding.policy.nativePolicySha256 === this.#groups.policy.nativePolicySha256);
    const stage = this.#ledger.verifiedProjection().projection.stages.find(s => s.stageId === this.#o.session.binding().stageId)!;
    check(sameAddress(this.#policy.funding.owner, stage.origin.manifest.identity.evmAccount) && sameAddress(this.#policy.funding.marketId, stage.origin.manifest.identity.marketId));
    this.#native = new BaseNativeCostSource(this.#o.rpc, this.#o.nativePolicy, () => this.#now());
    this.#receipts = new BaseReceiptCostSource(this.#o.rpc, this.#o.nativePolicy, () => this.#now());
    this.groupAdmission = this.#groups.groupAdmission;
    this.prepareEvm = async r => { if (this.#busy) fail(); this.#busy = true; try { return await this.#prepare(r); } catch { return fail(); } finally { this.#busy = false; } };
    branded.add(this); Object.freeze(this);
    } catch { return fail(); }
  }
  assertBinding(session: FiniteStorageSession, lifecycle: LifecycleController): void {
    try { check(session === this.#o.session && lifecycle === this.#o.lifecycle); this.#groups.assertBinding(session, lifecycle, this.#o.evidenceDirectory);
    check(byteHash(readExactFile(this.#policyRef.path, 64 << 10)) === this.#policyRef.sha256); } catch { fail(); }
  }
  assertOwnershipBinding(session: FiniteStorageSession, lifecycle: LifecycleController): void {
    try { check(session === this.#o.session && lifecycle === this.#o.lifecycle); this.#groups.assertOwnershipBinding(session, lifecycle, this.#o.evidenceDirectory);
      check(byteHash(readExactFile(this.#policyRef.path, 64 << 10)) === this.#policyRef.sha256); } catch { fail(); }
  }
  #assertPurpose(cleanup: boolean): void {
    if (cleanup) this.assertOwnershipBinding(this.#o.session, this.#o.lifecycle);
    else this.assertBinding(this.#o.session, this.#o.lifecycle);
  }
  #resolve(r: PreparedEvmRequest, cleanup?: Preparation["cleanup"]): Held {
    if (cleanup) {
      const held = this.#groups.resolveCleanup(cleanupOrigin(r), cleanup.admissionEvidence);
      check(held.allocation.allocationId === "base-flat" && equal(cleanup.programEvidence, held.programEvidence));
      return { ...held, original: held.admission, evidence: held.programEvidence, saved: { nativeEnvelope: held.program.nativeEnvelope } };
    }
    return { ...this.#groups.resolve(r.origin.episode, r.origin.step), purpose: "ordinary" as const };
  }
  #checkPlan(r: PreparedEvmRequest, admission: GroupAdmissionRequest, entries: readonly EpisodeEntry[], cleanup: boolean, key?: BaseTxKey): void {
    (cleanup ? checkPreparedCleanupPlan : checkPreparedPlan)(r, admission, entries, key);
    if (cleanup) checkBaseCleanupRequest(r, this.#policy, (admission.episode.config as Config).execution);
    else checkBaseRequest(r, this.#policy);
  }
  #economics(r: PreparedEvmRequest, funding: BaseFundingState, a: GroupAdmissionRequest, cleanup: boolean) {
    return cleanup ? checkBaseCleanupFunding(r, funding, this.#policy, this.#groups.policy, (a.episode.config as Config).execution)
      : checkBaseFunding(r, funding, this.#policy, this.#groups.policy);
  }
  #prior(group: GroupReservation, episode: string) {
    const entries = group.purpose === "cleanup" ? this.#journal.actions("episode").flatMap(a => a.steps.map(e => episodeEntrySchema.parse(e))) : this.#entries(episode);
    return entries.filter(e => e.phase === "intent" && e.seq > group.stateAnchor.seq).sort((a, b) => a.seq - b.seq);
  }
  revoke(): void { this.#groups.revoke(); }
  #now(): number { return parseUtc(this.#o.lifecycle.dispatchClock().utc); }
  #anchor(): Anchor { const s = this.#journal.finiteSnapshot(this.#o.session); return { seq: s.seq, prefixSha256: s.floor.sha256, observedAt: new Date(this.#now()).toISOString() }; }
  #entries(id: string): EpisodeEntry[] { return this.#journal.action(id)!.steps.map(e => episodeEntrySchema.parse(e)); }
  #indices(): { ref: Artifact; value: Preparation; seq: number }[] {
    return this.#journal.actions(KIND).map(a => {
      check(a.steps.length === 1 && a.step === "prepared"); const e = a.steps[0]!, ref = e.data.artifact as Artifact;
      check(ref && Object.keys(ref).sort().join(",") === "kind,path,sha256" && typeof ref.path === "string" && /^[a-f0-9]{64}$/.test(ref.sha256) && ref.kind === "finite-prepared-base.v1" && a.id === `prepared-${ref.sha256}` && ref.path === join(this.#o.evidenceDirectory, `${a.id}.json`));
      const bytes = readExactFile(ref.path, 2 << 20); check(byteHash(bytes) === ref.sha256);
      const value = JSON.parse(bytes.toString("utf8")) as Preparation;
      check(value.schemaVersion === 1 && value.kind === ref.kind && equal(value.policy, this.#policyRef));
      if (value.cleanup) {
        const admission = value.cleanup.admissionEvidence, raw = readExactFile(admission.path, 3 << 20), saved = JSON.parse(raw.toString("utf8"));
        check(admission.kind === "finite-cleanup-admission.v1" && byteHash(raw) === admission.sha256 && saved.schemaVersion === 1 && saved.kind === admission.kind &&
          saved.allocationId === "base-flat" && saved.engineRequestJson === value.admissionJson && equal(saved.programEvidence, value.cleanup.programEvidence) &&
          equal(value.planEvidence, value.cleanup.programEvidence) && value.allocationId === "base-flat");
      }
      return { ref, value: freeze(value), seq: e.seq };
    });
  }
  #publish(value: Preparation): Artifact {
    const bytes = jsonLine(value), sha256 = byteHash(bytes), name = `prepared-${sha256}.json`, path = join(this.#o.evidenceDirectory, name);
    if (!existsSync(path)) publishJson(this.#o.evidenceDirectory, name, value, true, () => this.#assertPurpose(!!value.cleanup));
    check(readExactFile(path, 2 << 20).equals(bytes)); return { path, sha256, kind: value.kind };
  }
  /** All indexed preparations consume slots and economic/native envelopes, even if signing never happened. */
  #capacity(group: GroupReservation, allocation: ChildAllocation, values: readonly Preparation[], events: ReturnType<FiniteStorageSession["ledger"]["verifiedProjection"]>["projection"]["events"]): void {
    check(values.length <= allocation.maximumAttempts);
    check(values.reduce((n, v) => n + usd(v.ceilingUsd), 0n) <= usd(allocation.ceilingUsd!));
    const op = values[0]?.request.origin.operation; check(op && op !== "settlement"); if (!op || op === "settlement") throw new Error();
    const cap = group.purpose === "cleanup" ? this.#groups.policy.cleanup.program?.base : this.#groups.policy.operations[op];
    check(cap && (group.purpose !== "cleanup" || allocation.allocationId === "base-flat" && values.every(v => v.cleanup && v.request.origin.operation === "resizeLong")));
    check(values.reduce((n, v) => n + usd(v.economicUsd), 0n) <= usd(cap!.economicCeilingUsd));
    // Do not consume the last slot on authorization when the known close would then have no slot.
    if (group.purpose === "cleanup") for (const v of values) {
      const remaining = v.request.origin.total! - v.request.origin.ordinal! - 1;
      const later = values.filter(x => attempt(x.request) === attempt(v.request) && x.request.origin.ordinal! > v.request.origin.ordinal!).length;
      check(values.length + Math.max(0, remaining - later) <= allocation.maximumAttempts);
    }
    check(values.reduce((n, v) => n + BigInt(v.nativeLiabilities[0]!.ceilingUnits), 0n) <= BigInt(allocation.nativeLiabilities[0]!.ceilingUnits));
    const indexed = new Set(values.map(v => v.request.requestSha256));
    const bound = events.filter(e => e.payload.type === "allocation-bound" && e.payload.groupId === group.groupId && e.payload.allocationId === allocation.allocationId);
    check(bound.every(e => e.payload.type === "allocation-bound" && e.payload.attemptId.startsWith("prepared-") && indexed.has(e.payload.attemptId.slice(9))));
  }
  #seal(value: Preparation, ref?: Artifact): Held {
    this.#assertPurpose(!!value.cleanup);
    const { session, lifecycle } = this.#o, before = this.#journal.finiteSnapshot(session), control = lifecycle.snapshot();
    const supplied = this.#o.sample(); if (supplied instanceof Promise) { void supplied.catch(() => {}); return fail(); }
    const sample = structuredClone(supplied);
    const held = this.#resolve(value.request, value.cleanup), p = held.ledger;
    check(value.groupId === held.group.groupId && value.allocationId === held.allocation.allocationId && equal(value.planEvidence, held.evidence));
    const clock = lifecycle.dispatchClock();
    check(clock.bootId === value.freshnessBootId && BigInt(clock.monotonicNs) < BigInt(value.freshnessUntilMonotonicNs));
    check(value.notAfterUtcMs <= parseUtc(held.group.expiresAt) && this.#now() < value.notAfterUtcMs);
    const indices = this.#indices(), own = indices.filter(i => i.value.request.requestSha256 === value.request.requestSha256);
    if (ref) check(own.length === 1 && equal(own[0]!.ref, ref) && equal(own[0]!.value, value)); else check(own.length === 0);
    const values = indices.filter(i => i.value.groupId === value.groupId && i.value.allocationId === value.allocationId).map(i => i.value);
    this.#capacity(held.group, held.allocation, ref ? values : [...values, value], p.projection.events);
    const identity = p.projection.record!.identity;
    const matching = (n: { chainId: number; network: string; asset: string; decimals: number }) => n.chainId === 8453 && n.network === identity.network && n.asset === "ETH" && n.decimals === 18;
    const reserves = p.projection.record!.snapshot.nativeReserves.filter(matching); check(reserves.length === 1); const nativeReserve = reserves[0]!;
    const heldWei = p.projection.record!.reservations.filter(r => r.releaseProof === null).reduce((n, r) => n + r.nativeLiabilities.filter(matching).reduce((a, x) => a + BigInt(x.ceilingUnits), 0n), 0n);
    const exitDifference = BigInt(nativeReserve.requiredExitUnits) - BigInt(nativeReserve.allocatedExitUnits);
    check(BigInt(value.native.balanceWei) >= heldWei + (exitDifference > 0n ? exitDifference : 0n) + BigInt(nativeReserve.minimumBalanceUnits));
    this.#validate(value, held, indices);
    // resolve just verified the durable lifecycle. No callback ran during the pure semantic checks above.
    check(equal(control, lifecycle.snapshot()));
    lifecycle.assertDispatch(held.purpose, structuredClone(sample), new Date(value.notAfterUtcMs).toISOString());
    const stage = p.projection.stages.find(s => s.stageId === session.binding().stageId)!;
    lifecycle.assertDispatchBinding(this.#store, session.writer(), stage.origin.manifest, stage.manifest.sha256, stage.origin.manifestIntentSha256);
    check(equal(lifecycle.snapshot(), control)); this.#store.assertCurrent(session, control); this.#ledger.assertCurrentHead(session, p.head);
    check(equal(before, this.#journal.finiteSnapshot(session))); this.#assertPurpose(!!value.cleanup);
    const endClock = lifecycle.dispatchClock();
    check(this.#now() < value.notAfterUtcMs && endClock.bootId === value.freshnessBootId && BigInt(endClock.monotonicNs) < BigInt(value.freshnessUntilMonotonicNs));
    return held;
  }
  #validate(v: Preparation, held: Held, indices: Indexed[]): void {
    const { group, allocation, episode } = held;
    const r = v.request, a = decodeExecutionJson<GroupAdmissionRequest>(v.admissionJson) as GroupAdmissionRequest, entries = this.#entries(r.origin.episode);
    const cfg = a.episode.config as Config, market = cfg.markets[cfg.strategy.market]!, policy = this.#policy.funding;
    check(sameAddress(market.loan.address, policy.loan.address) && market.loan.decimals === policy.loan.decimals &&
      sameAddress(market.collateral.address, policy.collateral.address) && market.collateral.decimals === policy.collateral.decimals &&
      policy.lltvWad === String(parseUnits(String(market.lltv), 18)) && BigInt(this.#policy.maxLtvWad) <= parseUnits((market.lltv * (1 - market.rebalance.lending.emergency)).toFixed(18), 18));
    check(held.purpose === (v.cleanup ? "cleanup" : "ordinary") && (!v.cleanup || configHash(a) === configHash(held.original)));
    preparedEvmEncoding(r); this.#checkPlan(r, a, entries, !!v.cleanup);
    const { sha256: qh, ...qb } = v.native, { sha256: fh, ...fb } = v.funding;
    check(configHash(qb) === qh && configHash(fb) === fh && v.native.requestSha256 === r.requestSha256 && v.native.policySha256 === this.#groups.policy.nativePolicySha256 &&
      v.funding.requestSha256 === r.requestSha256 && v.funding.nativeQuoteSha256 === qh && v.funding.policySha256 === configHash(this.#funding.policy) && equal(v.native.block, v.funding.block));
    check(v.notAfterUtcMs <= Math.min(r.deadline, v.native.notAfterUtcMs, v.funding.notAfterUtcMs, parseUtc(group.expiresAt), freshness(a, this.#groups.groupAdmission.maxSnapshotAgeMs)));
    const calculated = this.#economics(r, v.funding, a, !!v.cleanup);
    check(calculated.economicUsd === v.economicUsd && v.nativeLiabilities.length === 1);
    const n = v.nativeLiabilities[0]!, parent = allocation.nativeLiabilities[0]!;
    check(equal({ ...n, ceilingUnits: parent.ceilingUnits }, parent) && n.ceilingUnits === v.native.allowance.totalWei &&
      usd(v.native.allowance.fxCeilingUsdPerEth) <= usd(parent.fxCeilingUsdPerToken!) &&
      usd(v.ceilingUsd) === usd(v.economicUsd) + (BigInt(n.ceilingUnits) * usd(parent.fxCeilingUsdPerToken!) + 10n ** 18n - 1n) / 10n ** 18n);
    const cap = this.#groups.policy.evm;
    check(BigInt(r.gas) <= BigInt(cap.gas) && BigInt(r.maxFeePerGas) <= BigInt(cap.maxFeePerGas) && BigInt(r.maxPriorityFeePerGas) <= BigInt(cap.maxPriorityFeePerGas) && (r.data.length - 2) / 2 <= cap.calldataBytes);
    check(v.executor.blockHash === v.funding.block.hash && v.executor.codeHash === this.#policy.executorCodeHash && sameAddress(v.executor.owner, this.#policy.funding.owner) &&
      sameAddress(v.executor.morpho, MORPHO_BLUE) && equal(v.executor.routers, this.#policy.routers));
    const prior = this.#prior(group, r.origin.episode).filter(e => e.phase === "intent" && (e.data.key.kind !== "baseTx" || e.data.key.hash !== this.#keyFor(v)?.hash));
    check(prior.length === v.predecessors.length);
    for (let i = 0; i < prior.length; i++) {
      const e = prior[i]!, proof = v.predecessors[i]!, receipt = proof.receipt, { sha256, ...body } = receipt;
      check(e.phase === "intent" && e.data.key.kind === "baseTx" && equal(e.data.key, proof.key) && receipt.transactionHash === proof.key.hash &&
        configHash(body) === sha256 && ["verified", "incomplete"].includes(receipt.status) && receipt.block && receipt.block.confirmations >= 1 && receipt.receipt &&
        BigInt(v.funding.block.number) >= BigInt(receipt.block!.number) && (v.funding.block.number !== receipt.block!.number || v.funding.block.hash === receipt.block!.hash));
      if (e.phase !== "intent") throw new Error();
      const step = fold(this.#entries(e.id)).steps.find(s => s.index === e.index)!;
      const ordinal = step.intents.findIndex(x => x.key.kind === "baseTx" && x.key.hash === proof.key.hash), settled = step.settled.find(x => x.intent === ordinal);
      check(settled && (settled.status === "applied" ? receipt.receipt!.outcome === "success" : receipt.receipt!.outcome === "reverted"));
      const indexed = indices.find(x => equal(x.ref, proof.prepared)); check(indexed && indexed.value.request.requestSha256 === receipt.requestSha256 && indexed.value.groupId === group.groupId);
      this.#checkPlan(indexed!.value.request, decodeExecutionJson<GroupAdmissionRequest>(indexed!.value.admissionJson), this.#entries(e.id), !!indexed!.value.cleanup, proof.key);
      if (v.cleanup) {
        const previous = indexed!.value, rid = `prepared-${previous.request.requestSha256}`, events = held.ledger.projection.events;
        const bindings = events.filter(x => x.payload.type === "allocation-bound" && x.payload.reservationId === rid);
        const permits = events.filter(x => x.payload.type === "submission-permitted" && x.payload.reservationId === rid);
        check(previous.cleanup && equal(previous.cleanup.programEvidence, v.cleanup.programEvidence) && bindings.length === 1 && permits.length === 1);
        const b = bindings[0]!, p = permits[0]!;
        check(b.payload.type === "allocation-bound" && p.payload.type === "submission-permitted" && p.payload.purpose === "cleanup" &&
          b.payload.groupId === group.groupId && b.payload.allocationId === "base-flat" && p.payload.bindingEventSeq === b.eventSeq &&
          equal(b.payload.signedKey, signedKey(previous.request, proof.key)) && equal(p.payload.signedKey, b.payload.signedKey) &&
          p.payload.journalIntentAnchor.seq >= e.seq && p.payload.notAfter === new Date(previous.notAfterUtcMs).toISOString());
      }
    }
    const sizing = r.builder!.sizing!;
    if (sizing.kind === "long-sizing.v1") {
      const original = v.originalSizing;
      check(original && original.block.number === String(sizing.sourceBlock) && BigInt(original.block.number) <= BigInt(v.funding.block.number) &&
        (original.block.number !== v.funding.block.number || original.block.hash === v.funding.block.hash) && original.positionCollateral === sizing.positionCollateral && original.walletCollateral === sizing.walletCollateral && original.oraclePrice === sizing.oraclePrice);
      const supplied = v.predecessors.reduce((n, proof) => {
        const source = indices.find(i => equal(i.ref, proof.prepared))!.value.request;
        const t = source.builder!.terms;
        return n + (attempt(source) === attempt(r) && proof.receipt.receipt?.outcome === "success" && t.kind === "morpho" && t.method === "supplyCollateral" ? BigInt(t.assets) : 0n);
      }, 0n);
      check(BigInt(sizing.positionCollateral) + supplied === BigInt(v.funding.position.suppliedCollateralUnits) &&
        BigInt(sizing.walletCollateral) - supplied === BigInt(v.funding.tokens.collateral.walletUnits));
      check(BigInt(sizing.targetCollateral) * BigInt(v.funding.oraclePrice) / 10n ** 36n <= usd(this.#groups.policy.maxNotionalUsd) / 10n ** 12n);
    }
    if (v.cleanup) {
      check(sizing.kind === "base-flat-sizing.v1"); if (sizing.kind !== "base-flat-sizing.v1") return fail();
      const original = v.originalSizing;
      check(original && original.block.number === String(sizing.sourceBlock) && BigInt(original.block.number) <= BigInt(v.funding.block.number) &&
        (original.block.number !== v.funding.block.number || original.block.hash === v.funding.block.hash) &&
        original.positionCollateral === sizing.positionCollateral && original.walletCollateral === "0" && original.walletLoan === sizing.walletLoan &&
        original.oraclePrice === sizing.oraclePrice && original.borrowShares === sizing.borrowShares && original.debt === sizing.debt &&
        v.funding.position.suppliedCollateralUnits === sizing.positionCollateral && v.funding.position.borrowShares === sizing.borrowShares &&
        v.funding.tokens.collateral.walletUnits === "0" && BigInt(v.funding.position.debtAtBlockUnits) > 0n &&
        BigInt(v.funding.position.debtAtBlockUnits) <= withInterestBuffer(BigInt(sizing.debt)));
      if (r.builder!.terms.kind === "morpho-authorization") check(!v.funding.executorAuthorized);
      const own = this.#keyFor(v);
      check(this.#journal.actions("episode").every(ep => fold(ep.steps.map(e => episodeEntrySchema.parse(e))).open.every(o => own && o.key.kind === "baseTx" && o.key.hash === own.hash)));
    } else if (sizing.kind !== "long-sizing.v1") check(v.originalSizing === null);
    const sameAttempt = v.predecessors.map(p => indices.find(i => equal(i.ref, p.prepared))!).filter(i => attempt(i.value.request) === attempt(r));
    check(sameAttempt.length === r.origin.ordinal && sameAttempt.every((x, i) => x.value.request.origin.ordinal === i && x.value.request.origin.total === r.origin.total &&
      equal(x.value.request.builder?.sizing, r.builder?.sizing) && (v.originalSizing === null || BigInt(v.originalSizing.block.number) < BigInt(v.predecessors.find(p => equal(p.prepared, x.ref))!.receipt.block!.number)) && x.value.admissionJson === v.admissionJson && v.predecessors.find(p => equal(p.prepared, x.ref))!.receipt.receipt?.outcome === "success"));
    if (v.cleanup) check(sameAttempt.every(x => x.value.request.builder!.terms.kind === "morpho-authorization"));
    for (const id of allocation.dependsOnAllocationIds) {
      const index = Number(id.slice(5)), record = episode.steps.find(s => s.index === index);
      check(id === `step-${index}` && record?.done && record.intents.length > 0 && record.intents.every(i => { const k = i.key; return k.kind === "baseTx" && v.predecessors.some(p => p.key.hash === k.hash && p.receipt.receipt !== null); }));
    }
  }
  #keyFor(v: Preparation): BaseTxKey | undefined {
    const r = v.request, unsignedExpected = preparedEvmEncoding(r).unsigned;
    const matches = this.#entries(r.origin.episode).flatMap(e => {
      if (e.phase !== "intent" || e.index !== r.origin.step || e.data.attempt !== r.origin.attempt || e.data.key.kind !== "baseTx") return [];
      const k = e.data.key, tx = parseTransaction(k.raw), { r: _r, s: _s, v: _v, yParity: _p, ...unsigned } = tx;
      return k.deadline === r.deadline && (k.cancelOf ?? null) === r.cancelOf && serializeTransaction(unsigned) === unsignedExpected ? [k] : [];
    });
    check(matches.length <= 1); return matches[0];
  }
  async #executorAt(f: BaseFundingState, until: number, parent: AbortSignal): Promise<Preparation["executor"]> {
    const controller = new AbortController(), started = this.#now(), mono = performance.now(), end = Math.min(until, started + this.#policy.funding.maxAcquisitionMs);
    const cancel = () => controller.abort(); parent.addEventListener("abort", cancel, { once: true }); if (parent.aborted) cancel();
    const current = () => check(!controller.signal.aborted && this.#now() >= started && this.#now() < end && performance.now() - mono < end - started);
    const timer = setTimeout(() => controller.abort(), Math.max(1, end - started)), client = nativeCostClient(this.#o.rpc, controller.signal), address = this.#policy.funding.executor as Hex;
    try {
      current();
      const abort = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("finite-base:identity-timeout")), { once: true }));
      return await Promise.race([(async () => {
        const pin = { blockHash: f.block.hash, requireCanonical: true } as const;
        const [code, owner, morpho, allowed] = await Promise.all([
          client.request({ method: "eth_getCode", params: [address, pin] } as never) as Promise<Hex>,
          client.readContract({ address, abi: leverageExecutorAbi, functionName: "owner", ...pin }),
          client.readContract({ address, abi: leverageExecutorAbi, functionName: "morpho", ...pin }),
          Promise.all(this.#policy.routers.map(router => client.readContract({ address, abi: leverageExecutorAbi, functionName: "allowedRouter", args: [router as Hex], ...pin }))),
        ]); current();
        const block = await client.getBlock({ blockNumber: BigInt(f.block.number) }); current();
        check(await client.getChainId() === 8453); current();
        check(block.hash === f.block.hash && code !== "0x" && keccak256(code) === this.#policy.executorCodeHash && sameAddress(owner, this.#policy.funding.owner) && sameAddress(morpho, MORPHO_BLUE) && allowed.every(Boolean));
        return { blockHash: f.block.hash, codeHash: keccak256(code), owner, morpho, routers: [...this.#policy.routers] };
      })(), abort]);
    } finally { parent.removeEventListener("abort", cancel); clearTimeout(timer); controller.abort(); }
  }
  async #sizingAt(r: PreparedEvmRequest, funding: BaseFundingState, until: number, parent: AbortSignal): Promise<Preparation["originalSizing"]> {
    const sizing = r.builder!.sizing!; if (sizing.kind !== "long-sizing.v1" && sizing.kind !== "base-flat-sizing.v1") return null;
    const controller = new AbortController(), started = this.#now(), mono = performance.now(), end = Math.min(until, started + this.#policy.funding.maxAcquisitionMs);
    const cancel = () => controller.abort(); parent.addEventListener("abort", cancel, { once: true }); if (parent.aborted) cancel();
    const current = () => check(!controller.signal.aborted && this.#now() >= started && this.#now() < end && performance.now() - mono < end - started);
    const timer = setTimeout(cancel, Math.max(1, end - started)), client = nativeCostClient(this.#o.rpc, controller.signal), p = this.#policy.funding;
    try {
      current(); const abort = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("finite-base:sizing-timeout")), { once: true }));
      return await Promise.race([(async () => {
        const block = await client.getBlock({ blockNumber: BigInt(sizing.sourceBlock) }); current();
        check(block.number === BigInt(sizing.sourceBlock) && block.number <= BigInt(funding.block.number) && block.hash && block.timestamp > 0n &&
          Number(block.timestamp * 1000n) <= this.#now() && this.#now() - Number(block.timestamp * 1000n) < this.#policy.funding.maxBlockAgeMs);
        const pin = { blockHash: block.hash!, requireCanonical: true } as const;
        const [position, wallet, price, loan, raw] = await Promise.all([
          client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [p.marketId as Hex, p.owner as Hex], ...pin }),
          client.readContract({ address: p.collateral.address as Hex, abi: erc20Abi, functionName: "balanceOf", args: [p.owner as Hex], ...pin }),
          client.readContract({ address: funding.params.oracle as Hex, abi: oracleAbi, functionName: "price", ...pin }),
          sizing.kind === "base-flat-sizing.v1" ? client.readContract({ address: p.loan.address as Hex, abi: erc20Abi, functionName: "balanceOf", args: [p.owner as Hex], ...pin }) : Promise.resolve(null),
          sizing.kind === "base-flat-sizing.v1" ? client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "market", args: [p.marketId as Hex], ...pin }) : Promise.resolve(null),
        ]); current();
        let cleanup: { borrowShares: string; debt: string; walletLoan: string } | undefined;
        if (sizing.kind === "base-flat-sizing.v1") {
          check(raw && loan !== null); if (!raw || loan === null) return fail();
          const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] = raw;
          check([...raw, ...position, loan, price, wallet].every(x => x >= 0n && x < 2n ** 256n) && lastUpdate > 0n && lastUpdate <= block.timestamp &&
            totalBorrowAssets <= totalSupplyAssets && position[1] <= totalBorrowShares && fee <= 10n ** 18n);
          const market = { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee }, params = funding.params;
          const rate = sameAddress(params.irm, zeroAddress) ? 0n : await client.readContract({ address: params.irm as Hex, abi: irmAbi, functionName: "borrowRateView",
            args: [{ loanToken: params.loanToken as Hex, collateralToken: params.collateralToken as Hex, oracle: params.oracle as Hex, irm: params.irm as Hex, lltv: BigInt(params.lltv) }, market], ...pin }); current();
          check(rate >= 0n && rate < 2n ** 256n);
          const accrued = accrue(market, rate, block.timestamp), debt = toAssetsUp(position[1], accrued.totalBorrowAssets, accrued.totalBorrowShares);
          check(String(position[1]) === sizing.borrowShares && String(debt) === sizing.debt && String(loan) === sizing.walletLoan);
          cleanup = { borrowShares: String(position[1]), debt: String(debt), walletLoan: String(loan) };
        }
        const [named, chain] = await Promise.all([client.getBlock({ blockNumber: block.number! }), client.getChainId()]); current();
        check(chain === 8453 && named.hash === block.hash && named.number === block.number && named.timestamp === block.timestamp &&
          String(position[2]) === sizing.positionCollateral && String(wallet) === sizing.walletCollateral && String(price) === sizing.oraclePrice);
        return { block: { number: String(block.number), hash: block.hash!, timestampSeconds: String(block.timestamp) }, positionCollateral: String(position[2]), walletCollateral: String(wallet), oraclePrice: String(price), ...cleanup };
      })(), abort]);
    } finally { parent.removeEventListener("abort", cancel); clearTimeout(timer); controller.abort(); }
  }
  async #prepare(input: PreparedEvmRequest): Promise<EvmPreparationReceipt> {
    const r = freeze(structuredClone(input)), prior = this.#indices().filter(i => i.value.request.requestSha256 === r.requestSha256);
    if (prior.length) { check(prior.length === 1); this.#seal(prior[0]!.value, prior[0]!.ref); return this.#receipt(prior[0]!.value, prior[0]!.ref); }
    const meta = r.builder?.sizing?.kind === "base-flat-sizing.v1" ? this.#groups.admittedCleanupRequest(cleanupOrigin(r)) : undefined;
    const cleanup = meta && { programEvidence: this.#groups.resolveCleanup(cleanupOrigin(r), meta.admissionEvidence).programEvidence, admissionEvidence: meta.admissionEvidence };
    const a = meta?.request ?? this.#groups.admittedRequest(r.origin.episode, r.origin.step, r.origin.attempt);
    const held = this.#resolve(r, cleanup), entries = this.#entries(r.origin.episode);
    this.#checkPlan(r, a, entries, !!cleanup); check(held.episode.open.length === 0);
    const initial = this.#journal.finiteSnapshot(this.#o.session), ledger = held.ledger.head;
    const until = Math.min(r.deadline, parseUtc(held.group.expiresAt), freshness(a!, this.#groups.groupAdmission.maxSnapshotAgeMs));
    const boot = this.#o.lifecycle.dispatchClock(), sourceUntil = freshness(a!, this.#groups.groupAdmission.maxSnapshotAgeMs);
    const sourceMonoUntil = a!.readWindow!.startedMonotonicMs + sourceUntil - a!.readWindow!.startedAtMs;
    const freshnessUntilMonotonicNs = String(BigInt(boot.monotonicNs) + BigInt(Math.floor(Math.min(until - this.#now(), sourceMonoUntil - performance.now()) * 1e6)));
    const started = this.#now(), mono = performance.now(), controller = new AbortController();
    const current = () => { check(!controller.signal.aborted && this.#now() >= started && this.#now() < until && performance.now() < sourceMonoUntil && performance.now() - mono < until - started); this.#assertPurpose(!!cleanup); };
    current(); const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(until - started, sourceMonoUntil - performance.now())));
    try {
    const predecessors: Preparation["predecessors"] = [];
    let floor = BigInt(Math.max(r.builder!.sizing!.sourceBlock, a!.snapshot.prices.block!));
    for (const e of this.#prior(held.group, r.origin.episode)) {
      if (e.phase !== "intent" || e.data.key.kind !== "baseTx") throw new Error(); const key = e.data.key;
      const indexed = this.#indices().filter(i => this.#keyFor(i.value)?.hash === key.hash); check(indexed.length === 1);
      const item = indexed[0]!, receipt = await this.#receipts.observe(item.value.request, key, { minimumConfirmations: 1, signal: controller.signal }); current();
      check(receipt.block && receipt.receipt && ["verified", "incomplete"].includes(receipt.status));
      floor = floor > BigInt(receipt.block!.number) ? floor : BigInt(receipt.block!.number);
      predecessors.push({ prepared: item.ref, key, receipt });
    }
    current(); const native = await this.#native.quote(r, { minimumBlock: floor, notAfterUtcMs: until, signal: controller.signal }); current();
    const funding = await (cleanup ? this.#funding.observeCleanup(r, { nativeQuote: native, notAfterUtcMs: until, signal: controller.signal }) :
      this.#funding.observe(r, { nativeQuote: native, notAfterUtcMs: until, signal: controller.signal })); current();
    const [executor, originalSizing] = await Promise.all([this.#executorAt(funding, until, controller.signal), this.#sizingAt(r, funding, until, controller.signal)]); current();
    const economic = this.#economics(r, funding, a, !!cleanup);
    check(BigInt(native.allowance.totalWei) <= BigInt(held.saved.nativeEnvelope.allowance.totalWei));
    const nativeLiabilities = [{ ...held.allocation.nativeLiabilities[0]!, ceilingUnits: native.allowance.totalWei }];
    const nativeUsd = (BigInt(native.allowance.totalWei) * usd(nativeLiabilities[0]!.fxCeilingUsdPerToken!) + 10n ** 18n - 1n) / 10n ** 18n;
    const notAfterUtcMs = Math.min(until, native.notAfterUtcMs, funding.notAfterUtcMs);
    const tightenedMono = BigInt(boot.monotonicNs) + BigInt(notAfterUtcMs - parseUtc(boot.utc)) * 1_000_000n;
    const finalMono = tightenedMono < BigInt(freshnessUntilMonotonicNs) ? tightenedMono : BigInt(freshnessUntilMonotonicNs);
    const value: Preparation = freeze({ schemaVersion: 1, kind: "finite-prepared-base.v1", groupId: held.group.groupId, allocationId: held.allocation.allocationId,
      request: r, admissionJson: encodeExecutionJson(a), planEvidence: held.evidence, ...(cleanup && { cleanup }), policy: this.#policyRef, native, funding, originalSizing, executor, predecessors,
      notAfterUtcMs, freshnessBootId: boot.bootId, freshnessUntilMonotonicNs: String(finalMono), economicUsd: economic.economicUsd, ceilingUsd: usdString(nativeUsd + usd(economic.economicUsd)), nativeLiabilities });
    check(equal(initial, this.#journal.finiteSnapshot(this.#o.session))); this.#ledger.assertCurrentHead(this.#o.session, ledger);
    this.#seal(value); const ref = this.#publish(value); this.#seal(value);
    this.#journal.append(`prepared-${ref.sha256}`, KIND, "prepared", { artifact: ref });
    this.#seal(value, ref); return this.#receipt(value, ref);
    } finally { clearTimeout(timer); controller.abort(); }
  }
  #receipt(v: Preparation, ref: Artifact): EvmPreparationReceipt {
    return { requestSha256: v.request.requestSha256, notAfterUtcMs: v.notAfterUtcMs, assertCurrent: () => { this.#seal(v, ref); }, recorded: async key => { await this.#bind(v, ref, freeze(structuredClone(key))); } };
  }
  async #bind(v: Preparation, ref: Artifact, key: BaseTxKey): Promise<void> {
    const r = v.request, tx = parseTransaction(key.raw), encoding = preparedEvmEncoding(r), { r: _r, s: _s, v: _v, yParity: _p, ...unsigned } = tx;
    check(key.kind === "baseTx" && key.hash === keccak256(key.raw) && key.nonce === r.nonce && key.deadline === r.deadline && !key.cancelOf &&
      serializeTransaction(unsigned) === encoding.unsigned && sameAddress(await recoverTransactionAddress({ serializedTransaction: key.raw as TransactionSerialized }), r.account));
    const held = this.#seal(v, ref); check(this.#keyFor(v) && equal(this.#keyFor(v), key));
    this.#checkPlan(r, decodeExecutionJson<GroupAdmissionRequest>(v.admissionJson), this.#entries(r.origin.episode), !!v.cleanup, key);
    const index = this.#indices().find(i => equal(i.ref, ref))!;
    const intent = this.#entries(r.origin.episode).find(e => e.phase === "intent" && e.data.key.kind === "baseTx" && e.data.key.hash === key.hash)!;
    check(index.seq < intent.seq && held.episode.open.some(o => o.key.kind === "baseTx" && o.key.hash === key.hash));
    const reservationId = `prepared-${r.requestSha256}`, permitId = `permit-${r.requestSha256}`, k = signedKey(r, key);
    const bound = { type: "allocation-bound" as const, reservationId, groupId: v.groupId, allocationId: v.allocationId,
      attemptId: reservationId, economicCostIdentity: `evm-${key.hash}`, signedKey: k, ceilingUsd: v.ceilingUsd, nativeLiabilities: v.nativeLiabilities };
    const events = held.ledger.projection.events, existing = events.filter(e => e.payload.type === "allocation-bound" && e.payload.reservationId === reservationId);
    check(existing.length <= 1); if (existing.length) check(equal(existing[0]!.payload, bound));
    const b = existing[0] ?? this.#ledger.append(bound, new Date(this.#now()).toISOString(), this.#anchor());
    const afterBinding = this.#seal(v, ref), group = afterBinding.group;
    const permits = afterBinding.ledger.projection.events.filter(e => e.payload.type === "submission-permitted" && e.payload.permitId === permitId);
    check(permits.length <= 1);
    if (permits.length) { const p = permits[0]!.payload; check(p.type === "submission-permitted" && p.reservationId === reservationId && p.bindingEventSeq === b.eventSeq && equal(p.signedKey, k) && p.purpose === group.purpose && p.notAfter === new Date(v.notAfterUtcMs).toISOString()); }
    else { this.#ledger.append({ type: "submission-permitted", permitId, reservationId, bindingEventSeq: b.eventSeq,
      journalIntentAnchor: this.#anchor(), signedKey: k, purpose: group.purpose, leaseGeneration: group.leaseGeneration, notAfter: new Date(v.notAfterUtcMs).toISOString() }, new Date(this.#now()).toISOString(), this.#anchor()); }
    this.#seal(v, ref);
  }
  /** Crash after key fsync: reuse only the indexed preparation and original signed key/deadline. Never sign here. */
  async recoverBindings(): Promise<void> {
    if (this.#busy) fail(); this.#busy = true;
    try { for (const i of this.#indices()) { const key = this.#keyFor(i.value); if (key && fold(this.#entries(i.value.request.origin.episode)).open.some(o => o.key.kind === "baseTx" && o.key.hash === key.hash)) await this.#bind(i.value, i.ref, key); } }
    catch { fail(); } finally { this.#busy = false; }
  }
  /** Authenticate the exposure the current HL attempt actually used, after every completed Base prerequisite.
   * Read-only evidence for later HL preparation. Completed Base keys do not regain signing/send authority.
   */
  async observeBaseExposure(origin: { episode: string; step: number; attempt: number }, options: { signal?: AbortSignal } = {}): Promise<Readonly<BaseExposureObservation>> {
    return this.#observeExposure(origin, options);
  }
  /** Canonical zero Base inventory after every actual stage receipt. No send or ordinary permission. */
  async observeCleanupBaseFlat(origin: { episode: string; step: number; attempt: number }, admissionEvidence: Artifact,
    options: { signal?: AbortSignal } = {}): Promise<Readonly<BaseExposureObservation>> {
    return this.#observeExposure(origin, options, freeze(structuredClone(admissionEvidence)));
  }
  async #observeExposure(origin: { episode: string; step: number; attempt: number }, options: { signal?: AbortSignal }, cleanupAdmission?: Artifact): Promise<Readonly<BaseExposureObservation>> {
    if (this.#busy) fail(); this.#busy = true;
    const controller = new AbortController(), cancel = () => controller.abort();
    let signal: AbortSignal | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, finished = false;
    try {
      const suppliedSignal = options.signal; check(suppliedSignal === undefined || suppliedSignal instanceof AbortSignal);
      signal = suppliedSignal; origin = freeze(structuredClone(origin)); signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const cleanup = cleanupAdmission ? this.#groups.resolveCleanup(origin, cleanupAdmission) : undefined;
      const a = cleanup?.admission ?? this.#groups.admittedRequest(origin.episode, origin.step, origin.attempt);
      const held = cleanup ? { ...cleanup, original: a, evidence: cleanup.programEvidence } : this.#groups.resolve(origin.episode, origin.step);
      const purpose = cleanup ? "cleanup" : "ordinary";
      if (cleanup) check(cleanup.allocation.allocationId === "hl-flat" && a.next.step.kind === "resizeShort" && a.next.step.size === 0 &&
        a.snapshot.balances.lendingPosition?.collateral === 0n && a.snapshot.balances.lendingPosition.debt === 0n && a.snapshot.balances.lendingPosition.borrowShares === 0n);
      check(["resizeShort", "addMargin", "removeMargin"].includes(a.next.step.kind) && !held.episode.open.length && configHash(a.episode) === configHash(fold(this.#entries(origin.episode).filter(e => e.seq <= a.journalSequence))));
      const before = this.#journal.finiteSnapshot(this.#o.session), control = this.#o.lifecycle.snapshot(), ledger = held.ledger.head;
      const boot = this.#o.lifecycle.dispatchClock(), start = parseUtc(boot.utc), mono = performance.now();
      let until = Math.min(parseUtc(held.group.expiresAt), freshness(a, this.#groups.groupAdmission.maxSnapshotAgeMs), start + this.#policy.funding.maxAcquisitionMs);
      const sourceMonoUntil = a.readWindow!.startedMonotonicMs + freshness(a, this.#groups.groupAdmission.maxSnapshotAgeMs) - a.readWindow!.startedAtMs;
      let lifecycleUntil: bigint | undefined;
      const bootUntil = () => { const source = BigInt(boot.monotonicNs) + BigInt(Math.floor(Math.min(until - start, sourceMonoUntil - mono) * 1e6));
        return lifecycleUntil !== undefined && lifecycleUntil < source ? lifecycleUntil : source; };
      const dispatchWindow = () => {
        const sample = this.#o.sample(); if (sample instanceof Promise) { void sample.catch(() => {}); fail(); }
        const window = this.#o.lifecycle.assertDispatch(purpose, structuredClone(sample), new Date(until).toISOString());
        until = Math.min(until, window.notAfterUtcMs);
        const ns = BigInt(window.notAfterMonotonicMs) * 1_000_000n;
        lifecycleUntil = lifecycleUntil === undefined || ns < lifecycleUntil ? ns : lifecycleUntil;
      };
      let latest = start, latestBootNs = BigInt(boot.monotonicNs);
      const current = () => { const c = this.#o.lifecycle.dispatchClock(), utc = parseUtc(c.utc), at = performance.now(), ns = BigInt(c.monotonicNs);
        check(!finished && !controller.signal.aborted && utc >= latest && utc < until && at >= mono && at < sourceMonoUntil && at - mono < until - start &&
          c.bootId === boot.bootId && ns >= latestBootNs && ns < bootUntil()); latest = utc; latestBootNs = ns; return utc; };
      dispatchWindow(); current();
      timer = setTimeout(cancel, Math.max(1, Math.min(until - start, sourceMonoUntil - mono, Number(bootUntil() - latestBootNs) / 1e6)));
      const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("finite-base:exposure-timeout")), { once: true }));
      void aborted.catch(() => {});
      return await Promise.race([(async () => {
        const entries = this.#entries(origin.episode), indices = this.#indices(), predecessors: BaseExposureObservation["predecessors"] = [];
        if (cleanup) predecessors.push(...await this.#cleanupExposurePredecessors(cleanup, controller.signal, current));
        const prior = cleanup ? [] : entries.filter(e => e.phase === "intent" && e.seq > held.group.stateAnchor.seq && e.data.key.kind === "baseTx");
        check(prior.length <= 64 && prior.every(e => e.seq <= a.journalSequence));
        for (const e of prior) {
          if (e.phase !== "intent" || e.data.key.kind !== "baseTx") throw Error();
          const key = e.data.key, indexed = indices.filter(i => this.#keyFor(i.value)?.hash === key.hash); check(indexed.length === 1);
          const i = indexed[0]!, v = i.value, r = v.request, reservationId = `prepared-${r.requestSha256}`, permitId = `permit-${r.requestSha256}`;
          check(i.seq < e.seq && v.groupId === held.group.groupId && equal(v.planEvidence, held.evidence) && v.allocationId === `step-${e.index}` && r.origin.episode === origin.episode);
          const { requestSha256, ...body } = r; check(configHash(body) === requestSha256);
          checkBaseRequest(r, this.#policy); checkPreparedPlan(r, decodeExecutionJson<GroupAdmissionRequest>(v.admissionJson), entries, key);
          const bound = held.ledger.projection.events.filter(x => x.payload.type === "allocation-bound" && x.payload.reservationId === reservationId);
          const permits = held.ledger.projection.events.filter(x => x.payload.type === "submission-permitted" && x.payload.permitId === permitId);
          check(bound.length === 1 && permits.length === 1);
          const b = bound[0]!, permit = permits[0]!.payload;
          check(b.payload.type === "allocation-bound" && equal(b.payload, { type: "allocation-bound", reservationId, groupId: v.groupId, allocationId: v.allocationId,
            attemptId: reservationId, economicCostIdentity: `evm-${key.hash}`, signedKey: signedKey(r, key), ceilingUsd: v.ceilingUsd, nativeLiabilities: v.nativeLiabilities }));
          check(permit.type === "submission-permitted" && permit.reservationId === reservationId && permit.bindingEventSeq === b.eventSeq &&
            equal(permit.signedKey, signedKey(r, key)) && permit.notAfter === new Date(v.notAfterUtcMs).toISOString() && permit.journalIntentAnchor.seq >= e.seq && permit.journalIntentAnchor.seq <= a.journalSequence);
          const record = held.episode.steps.find(s => s.index === e.index), ordinal = record?.intents.findIndex(x => x.key.kind === "baseTx" && x.key.hash === key.hash);
          const settled = record?.settled.find(s => s.intent === ordinal); check(settled);
          current(); const receipt = await this.#receipts.observe(r, key, { minimumConfirmations: 1, signal: controller.signal }); current();
          check(["verified", "incomplete"].includes(receipt.status) && receipt.block && receipt.block.confirmations >= 1 && receipt.receipt &&
            BigInt(receipt.block.number) > BigInt(v.funding.block.number) && BigInt(receipt.block.timestampSeconds) >= BigInt(v.funding.block.timestampSeconds) &&
            (settled!.status === "applied" ? receipt.receipt.outcome === "success" : settled!.status === "none" && receipt.receipt.outcome === "reverted"));
          predecessors.push({ prepared: i.ref, key, receipt, bindingEventSeq: b.eventSeq, permitId });
        }
        const currentIndex = held.original.remaining.findIndex(x => x.index === origin.step); check(currentIndex >= 0);
        for (const s of (cleanup ? [] : held.original.remaining.slice(0, currentIndex)).filter(s => ["resizeLong", "borrow", "repay"].includes(s.step.kind))) {
          const record = held.episode.steps.find(x => x.index === s.index); check(record?.done && record.intents.length > 0);
          check(record!.intents.every(x => { const key = x.key; return key.kind === "baseTx" && predecessors.some(p => p.key.hash === key.hash); }));
          const economic = predecessors.filter(p => {
            const r = indices.find(i => equal(i.ref, p.prepared))!.value.request, terms = r.builder!.terms, sizing = r.builder!.sizing;
            return r.origin.step === s.index && p.receipt.receipt?.outcome === "success" &&
              r.origin.ordinal === r.origin.total! - 1 &&
              (s.step.kind === "resizeLong" ? sizing?.kind === "long-sizing.v1" && (BigInt(sizing.trade) > 0n ? terms.kind === "executor-open" && BigInt(terms.minCollateral) > 0n :
                BigInt(sizing.trade) < 0n ? terms.kind === "executor-close" && BigInt(terms.collateral) > 0n :
                terms.kind === "morpho" && ["supplyCollateral", "withdrawCollateral"].includes(terms.method) && BigInt(terms.assets) > 0n)
                : terms.kind === "morpho" && terms.method === s.step.kind && (BigInt(terms.assets) > 0n || BigInt(terms.shares) > 0n));
          }); check(economic.length > 0);
        }
        const facts = await readPinnedBaseExposure({ rpc: this.#o.rpc, policy: this.#policy.funding, admission: a,
          receipts: predecessors.map(p => p.receipt), signal: controller.signal, current, now: () => this.#now() }); current();
        if (cleanup) check(facts.positionCollateralUnits === "0" && facts.walletCollateralUnits === "0" && facts.borrowSharesUnits === "0");
        until = Math.min(until, facts.notAfterUtcMs); current();
        dispatchWindow();
        this.#assertPurpose(!!cleanup);
        const retained = cleanup ? this.#groups.resolveCleanup(origin, cleanupAdmission!) : this.#groups.resolve(origin.episode, origin.step);
        check(equal(retained.group, held.group) && equal(control, this.#o.lifecycle.snapshot()));
        this.#store.assertCurrent(this.#o.session, control); this.#ledger.assertCurrentHead(this.#o.session, ledger);
        check(equal(before, this.#journal.finiteSnapshot(this.#o.session))); current();
        const body: Omit<BaseExposureObservation, "sha256"> = { schemaVersion: 1, kind: "finite-base-exposure.v1", groupId: held.group.groupId, allocationId: held.allocation.allocationId,
          admissionRequestSha256: a.requestSha256, policy: this.#policyRef, journalAnchor: { seq: before.seq, prefixSha256: before.floor.sha256, observedAt: new Date(start).toISOString() },
          chainId: 8453, account: this.#policy.funding.owner, marketId: this.#policy.funding.marketId, ...facts,
          ...(cleanup && { cleanup: { programEvidence: cleanup.programEvidence, admissionEvidence: cleanupAdmission!, debtUnits: "0" as const } }),
          predecessors, startedAtUtcMs: start, completedAtUtcMs: current(), notAfterUtcMs: until, freshnessBootId: boot.bootId,
          freshnessUntilMonotonicNs: String(bootUntil()) };
        const result = freeze({ ...body, sha256: configHash(body) }); current(); return result;
      })(), aborted]);
    } catch { return fail(); } finally { finished = true; if (timer) clearTimeout(timer); cancel(); signal?.removeEventListener("abort", cancel); this.#busy = false; }
  }
  async #cleanupExposurePredecessors(held: ReturnType<FinitePlanReservations["resolveCleanup"]>, signal: AbortSignal, current: () => number): Promise<BaseExposureObservation["predecessors"]> {
    const a = held.admission, all = this.#journal.actions("episode").map(x => this.#entries(x.id));
    check(all.every(entries => fold(entries).open.length === 0));
    const intents = all.flat().filter(e => e.phase === "intent" && e.data.key.kind === "baseTx").sort((x, y) => x.seq - y.seq);
    check(intents.length <= 64 && intents.every(e => e.seq <= a.journalSequence));
    const indices = this.#indices(), events = held.ledger.projection.events, result: BaseExposureObservation["predecessors"] = [], hashes = new Set<string>();
    for (const e of intents) {
      current(); if (e.phase !== "intent" || e.data.key.kind !== "baseTx") return fail();
      const key = e.data.key, matches = indices.filter(i => this.#keyFor(i.value)?.hash === key.hash); check(matches.length === 1 && !hashes.has(key.hash)); hashes.add(key.hash);
      const i = matches[0]!, v = i.value, r = v.request, entries = this.#entries(e.id), admission = decodeExecutionJson<GroupAdmissionRequest>(v.admissionJson);
      const { requestSha256, ...body } = r; check(configHash(body) === requestSha256 && i.seq < e.seq && r.origin.episode === e.id);
      const tx = parseTransaction(key.raw), { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = tx;
      check(key.hash === keccak256(key.raw) && key.nonce === r.nonce && key.deadline === r.deadline && !key.cancelOf && r.cancelOf === null &&
        serializeTransaction(unsigned) === preparedEvmEncoding(r).unsigned && sameAddress(await recoverTransactionAddress({ serializedTransaction: key.raw as TransactionSerialized }), r.account)); current();
      this.#checkPlan(r, admission, entries, !!v.cleanup, key);
      if (!v.cleanup) checkBaseRequest(r, this.#policy);
      const groupEvents = events.filter(x => (x.payload.type === "group-reserved" || x.payload.type === "cleanup-reserve-converted") && x.payload.group.groupId === v.groupId);
      check(groupEvents.length === 1); const gp = groupEvents[0]!.payload;
      if (gp.type !== "group-reserved" && gp.type !== "cleanup-reserve-converted") return fail();
      const group = gp.group, allocation = group.allocations.find(x => x.allocationId === v.allocationId);
      check(group.stageId === this.#o.session.binding().stageId && group.purpose === (v.cleanup ? "cleanup" : "ordinary") &&
        allocation?.boundEvidence.some(x => equal(x, v.planEvidence)));
      if (v.cleanup) check(group.groupId === held.group.groupId && v.allocationId === "base-flat" && equal(v.cleanup.programEvidence, held.programEvidence));
      const reservationId = `prepared-${r.requestSha256}`, permitId = `permit-${r.requestSha256}`;
      const bindings = events.filter(x => x.payload.type === "allocation-bound" && x.payload.reservationId === reservationId);
      const permits = events.filter(x => x.payload.type === "submission-permitted" && x.payload.reservationId === reservationId); check(bindings.length === 1 && permits.length === 1);
      const b = bindings[0]!, p = permits[0]!.payload;
      check(equal(b.payload, { type: "allocation-bound", reservationId, groupId: v.groupId, allocationId: v.allocationId, attemptId: reservationId,
        economicCostIdentity: `evm-${key.hash}`, signedKey: signedKey(r, key), ceilingUsd: v.ceilingUsd, nativeLiabilities: v.nativeLiabilities }));
      check(p.type === "submission-permitted" && p.permitId === permitId && p.purpose === group.purpose && p.bindingEventSeq === b.eventSeq &&
        equal(p.signedKey, signedKey(r, key)) && p.notAfter === new Date(v.notAfterUtcMs).toISOString() && p.journalIntentAnchor.seq >= e.seq && p.journalIntentAnchor.seq <= a.journalSequence);
      const step = fold(entries).steps.find(x => x.index === e.index), ordinal = step?.intents.findIndex(x => x.key.kind === "baseTx" && x.key.hash === key.hash);
      const settled = step?.settled.find(x => x.intent === ordinal); check(settled);
      const receipt = await this.#receipts.observe(r, key, { minimumConfirmations: 1, signal }); current();
      check(["verified", "incomplete"].includes(receipt.status) && receipt.block && receipt.block.confirmations >= 1 && receipt.receipt &&
        BigInt(receipt.block.number) > BigInt(v.funding.block.number) && BigInt(receipt.block.timestampSeconds) >= BigInt(v.funding.block.timestampSeconds) &&
        (settled!.status === "applied" ? receipt.receipt.outcome === "success" : settled!.status === "none" && receipt.receipt.outcome === "reverted"));
      result.push({ prepared: i.ref, key, receipt, bindingEventSeq: b.eventSeq, permitId });
    }
    return result;
  }
  /** Called by the existing physical gate after it verifies actual permit, signed bytes and durable intent. */
  verifyPhysical(raw: Hex, group: GroupReservation, allocation: ChildAllocation): { validUntilMs: number; validUntilMonotonicMs: number } {
    try {
      const items = this.#indices().filter(i => this.#keyFor(i.value)?.raw === raw); check(items.length === 1); const i = items[0]!, v = i.value;
      check(v.groupId === group.groupId && v.allocationId === allocation.allocationId); const held = this.#seal(v, i.ref);
      const key = this.#keyFor(v)!; this.#checkPlan(v.request, decodeExecutionJson<GroupAdmissionRequest>(v.admissionJson), this.#entries(v.request.origin.episode), !!v.cleanup, key);
      const event = held.ledger.projection.events.find(e => e.payload.type === "allocation-bound" && e.payload.reservationId === `prepared-${v.request.requestSha256}`);
      check(event?.payload.type === "allocation-bound"); if (event?.payload.type !== "allocation-bound") throw new Error();
      check(equal(event.payload.signedKey, signedKey(v.request, key)) && event.payload.ceilingUsd === v.ceilingUsd && equal(event.payload.nativeLiabilities, v.nativeLiabilities));
      return { validUntilMs: v.notAfterUtcMs, validUntilMonotonicMs: Number(BigInt(v.freshnessUntilMonotonicNs) / 1_000_000n) };
    } catch { return fail(); }
  }
}

Object.freeze(FiniteEvmRegistrar.prototype);
