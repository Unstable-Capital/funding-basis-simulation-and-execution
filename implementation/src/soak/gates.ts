/**
 * Finite-stage evidence gate, with no scheduling, signing or execution capability.
 * The mandatory evidence adapter derives facts from verified journal/metrics/venue bytes; a report's PASS label
 * is never evidence. This module checks bindings, numbers and stage requirements independently of that label.
 */
import { boundedCanonicalJson, CONTRACT_LIMITS, parseContract, parseContractBytes } from "./contracts.ts";
import { types as nodeTypes } from "node:util";
import { digest, fileDigest, parseUtc, usd } from "./primitives.ts";
import type { Anchor, Artifact, BudgetLedgerEvent, BudgetLedgerRecord, Build, Identity, NumericalBound, Proof, RunManifest, StageResult } from "./types.ts";

type Status = StageResult["status"];
export interface VerifiedOccurrence {
  occurrenceId: string;
  stageId: string;
  manifestSha256: string;
  gitRevision: string;
  binarySha256: string;
  configSha256: string;
  phase: "normal" | "startup" | "setup" | "cleanup";
  startSeq: number;
  endSeq: number;
  coverage: "complete" | "unknown";
  kind: "paired-resize" | "bridge-arrival";
  /** Exact reconciled quantities; signed perpetual position is negative for a short. */
  longBeforeCoins: string | null;
  longAfterCoins: string | null;
  perpBeforeCoins: string | null;
  perpAfterCoins: string | null;
  /** Derived from the exact reviewed effective configuration, including lot/minimum hedge tolerance. */
  hedgeRatio: string | null;
  maximumUnhedgedCoins: string | null;
  /** Adapter must verify configured post-state liquidation distances and hedge bounds, not step completion. */
  postStateRiskWithinDeclaredBounds: boolean | null;
  bridge: null | {
    transferId: string;
    direction: "toHyperCore" | "fromHyperCore";
    sourceMovementUnits: string;
    creditedUnits: string;
    arrivalSeq: number;
    dependentActionSeq: number;
    dependentActionKind: "margin" | "repay";
  };
}
export interface VerifiedMeasurement {
  boundId: string;
  /** Independently computed worst value for this bound's comparator, never copied from reported observedValue. */
  value: string | null;
  expectedSamples: number;
  observedSamples: number;
  unknownSamples: number;
  coveredSeconds: string;
  unknownSeconds: string;
  windowStart: string;
  windowEnd: string;
  maximumSampleGapSeconds: string;
  maximumSourceAgeSeconds: string;
}
export interface VerifiedStageEvidence {
  manifestSha256: string;
  resultSha256: string;
  build: Build;
  identity: Identity;
  /** Replayed from verified durable events through the declared pre-closure boundary. */
  ledger: BudgetLedgerRecord;
  /** Verifier must prove every prefix from original journal bytes, including ancestry and stage boundaries. */
  journalPrefixesVerified: boolean;
  normalElapsedSeconds: string;
  normalCoverage: "complete" | "incomplete";
  maximumSuccessfulHeartbeatGapSeconds: string;
  maximumTwoVenueReadGapSeconds: string;
  unexplainedFailureCount: number;
  actionIdentityCoverage: "complete" | "incomplete";
  fillHistoryCoverage: "complete" | "incomplete";
  finalProof: Proof;
  occurrences: VerifiedOccurrence[];
  measurements: VerifiedMeasurement[];
  /** Raw authenticated receipts, including authorship. A reviewer must differ from the artifact's author. */
  approvedReviews: Array<{ receiptSha256: string; reviewerId: string; authorId: string; reviewedArtifactSha256: string }>;
  /** Derived from the current build/config/predicate provenance, never copied from the report's requested reviews. */
  requiredReviewTargets: Array<{ role: "build" | "config" | "predicates"; sha256: string; authorId: string }>;
  /** Exact prior closure from the replayed CURRENT ledger, plus original-journal ancestry verification. */
  predecessorClosure: null | { event: BudgetLedgerEvent; ledgerMembershipVerified: boolean; journalAncestryVerified: boolean };
  /** Only these proven-final, finitely reserved unknown costs may remain; no pending outcome is allowed. */
  boundedCostOnlyReservationIds: string[];
}
export interface GateInput {
  manifestBytes: string | Uint8Array;
  resultBytes: string | Uint8Array;
  /** Explicit prior stage pairs; each is fully rechecked, in ordinal order. */
  predecessors?: Array<{ manifestBytes: string | Uint8Array; resultBytes: string | Uint8Array }>;
}
export interface GateDeps {
  /** Must allowlist evidence roots and bound filesystem reads before allocation. Never loads an environment file. */
  readArtifact(ref: Artifact): Promise<Uint8Array>;
  /** Mandatory raw-evidence adapter, independently reviewed before any live integration. */
  verifyEvidence(context: {
    manifest: RunManifest; result: StageResult; manifestSha256: string; resultSha256: string;
    readVerifiedArtifact(ref: Artifact): Promise<Uint8Array>;
  }): Promise<VerifiedStageEvidence>;
}
export interface GateVerdict {
  status: Status;
  advancementEligible: boolean;
  reasons: string[];
  manifestSha256: string;
  resultSha256: string;
  behaviorCounts: Record<string, { passed: number; failed: number; unknown: number }>;
  proofValidUntil: string | null;
}

const same = (a: unknown, b: unknown) => boundedCanonicalJson(a) === boundedCanonicalJson(b);
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;
const zero = (x: string) => /^-?0(?:\.0+)?$/.test(x);
const exactDecimal = (s: string): { n: bigint; scale: bigint } => {
  if (typeof s !== "string" || s.length > 96 || !/^-?(0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s) || /\s/.test(s)) throw new Error("invalid-gate-decimal");
  const [whole, fraction = ""] = s.replace(/^-/, "").split(".");
  return { n: BigInt(`${whole}${fraction}`) * (s[0] === "-" ? -1n : 1n), scale: 10n ** BigInt(fraction.length) };
};
/** Unlike rounded USD admission arithmetic, threshold comparisons preserve every supplied decimal place. */
export function compareGateDecimal(a: string, b: string): -1 | 0 | 1 {
  const x = exactDecimal(a), y = exactDecimal(b), difference = x.n * y.scale - y.n * x.scale;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}
function meets(value: string, bound: NumericalBound): boolean {
  const c = compareGateDecimal(value, bound.limit);
  return bound.comparison === "lte" ? c <= 0 : bound.comparison === "gte" ? c >= 0 : c === 0;
}
function safeCount(n: number): boolean { return Number.isSafeInteger(n) && n >= 0; }
const MECHANISMS = ["full-window-monitoring", "ordinary-paired-resize", "paired-growth", "paired-reduction", "rebalance-bridge-arrival", "rebalance-bridge-to-hypercore", "rebalance-bridge-from-hypercore"] as const;
type Mechanism = typeof MECHANISMS[number];

/** Local proof checks after a mandatory raw-source verifier has matched this exact proof. */
export function checkFlatProof(proof: Proof, result: StageResult, maximumAgeSeconds: number): { reasons: string[]; issues: Array<{ code: string; status: "FAIL" | "UNKNOWN" }>; validUntil: string | null } {
  const reasons: string[] = [];
  const issues: Array<{ code: string; status: "FAIL" | "UNKNOWN" }> = [];
  const fail = (condition: unknown, code: string, status: "FAIL" | "UNKNOWN" = "FAIL") => { if (!condition) { reasons.push(code); issues.push({ code, status }); } };
  const finalAt = parseUtc(result.createdAt), cleanupEnd = result.window.cleanupEndAnchor;
  fail(proof.status === "flat" && proof.base.status === "known" && proof.hl.status === "known", "flat-proof-unknown", "UNKNOWN");
  fail(proof.base.source !== null && proof.hl.source !== null, "flat-proof-source-missing", "UNKNOWN");
  const b = proof.base.state, h = proof.hl.state;
  fail(b !== null && h !== null, "flat-proof-state-missing", "UNKNOWN");
  if (h && proof.hl.status === "known") {
    fail(h.coin === result.identity.hedgeCoin, "proof-coin-mismatch");
    fail(zero(h.signedPositionCoins) && h.openOrderIds.length === 0, "perp-not-flat");
  }
  if (b && proof.base.status === "known") fail(b.suppliedCollateralUnits === "0" && b.walletCollateralUnits === "0" && b.debtUnits === "0", "base-not-flat");
  for (const xs of [proof.unsettledActionKeys, proof.unknownActionKeys, proof.openBridgeIds, proof.pendingArrivalIds]) fail(xs !== null && xs.length === 0, "unsettled-outcome", xs === null ? "UNKNOWN" : "FAIL");
  fail(cleanupEnd !== null, "cleanup-proof-boundary-missing", "UNKNOWN");
  if (cleanupEnd) fail(proof.journal.seq >= cleanupEnd.seq && (proof.journal.seq !== cleanupEnd.seq || proof.journal.prefixSha256 === cleanupEnd.prefixSha256), "proof-before-cleanup");
  fail(proof.journal.seq <= result.ledger.sourceJournal.seq, "proof-beyond-ledger-boundary");
  const floors = proof.inclusionFloors;
  fail(floors.baseBlockNumber !== null && floors.baseBlockHash !== null && floors.hlNotBefore !== null && floors.lastExecutionEvidence.length > 0, "inclusion-floor-missing", "UNKNOWN");
  if (b && floors.baseBlockNumber !== null) {
    fail(BigInt(b.blockNumber) >= BigInt(floors.baseBlockNumber), "base-before-inclusion-floor", "UNKNOWN");
    if (b.blockNumber === floors.baseBlockNumber && floors.baseBlockHash !== null) fail(b.blockHash === floors.baseBlockHash, "base-inclusion-hash-mismatch");
  }
  if (h && floors.hlNotBefore !== null) fail(parseUtc(h.sourceObservedAt) >= parseUtc(floors.hlNotBefore), "hl-before-inclusion-floor", "UNKNOWN");
  const times = [proof.observedAt, proof.base.observedAt, proof.hl.observedAt, h?.sourceObservedAt ?? null];
  if (cleanupEnd) fail(parseUtc(proof.observedAt) >= parseUtc(cleanupEnd.observedAt), "proof-observed-before-cleanup");
  if (result.window.cleanupStartedAt) for (const time of [proof.base.observedAt, proof.hl.observedAt]) {
    fail(time !== null && parseUtc(time) >= parseUtc(result.window.cleanupStartedAt), "venue-proof-before-cleanup", "UNKNOWN");
  }
  let validUntil = Number.POSITIVE_INFINITY;
  for (const time of times) {
    if (time === null) { fail(false, "proof-time-missing", "UNKNOWN"); continue; }
    const ms = parseUtc(time);
    fail(ms <= finalAt, "proof-future");
    fail(finalAt - ms <= maximumAgeSeconds * 1000, "proof-stale", "UNKNOWN");
    validUntil = Math.min(validUntil, ms + maximumAgeSeconds * 1000);
  }
  return { reasons, issues, validUntil: Number.isFinite(validUntil) ? new Date(validUntil).toISOString() : null };
}

function classification(o: VerifiedOccurrence): { mechanisms: Mechanism[]; outcome: "passed" | "failed" | "unknown" } {
  const mechanisms: Mechanism[] = o.kind === "paired-resize" ? ["ordinary-paired-resize"] : ["rebalance-bridge-arrival"];
  if (o.coverage !== "complete" || o.postStateRiskWithinDeclaredBounds === null) return { mechanisms, outcome: "unknown" };
  let ok = o.postStateRiskWithinDeclaredBounds;
  if (o.kind === "paired-resize") {
    if ([o.longBeforeCoins, o.longAfterCoins, o.perpBeforeCoins, o.perpAfterCoins, o.hedgeRatio, o.maximumUnhedgedCoins].some(x => x === null)) return { mechanisms, outcome: "unknown" };
    const longMove = compareGateDecimal(o.longAfterCoins!, o.longBeforeCoins!);
    const perpMove = compareGateDecimal(o.perpAfterCoins!, o.perpBeforeCoins!);
    ok &&= compareGateDecimal(o.longBeforeCoins!, "0") >= 0 && compareGateDecimal(o.longAfterCoins!, "0") >= 0 && compareGateDecimal(o.perpBeforeCoins!, "0") <= 0 && compareGateDecimal(o.perpAfterCoins!, "0") <= 0 && longMove !== 0 && perpMove === -longMove;
    const long = exactDecimal(o.longAfterCoins!), ratio = exactDecimal(o.hedgeRatio!), perp = exactDecimal(o.perpAfterCoins!), tolerance = exactDecimal(o.maximumUnhedgedCoins!);
    const residual = long.n * ratio.n * perp.scale + perp.n * long.scale * ratio.scale;
    ok &&= ratio.n > 0n && tolerance.n >= 0n && (residual < 0n ? -residual : residual) * tolerance.scale <= tolerance.n * long.scale * ratio.scale * perp.scale;
    if (longMove > 0) mechanisms.push("paired-growth");
    if (longMove < 0) mechanisms.push("paired-reduction");
  } else {
    if (!o.bridge) return { mechanisms, outcome: "unknown" };
    const b = o.bridge;
    mechanisms.push(b.direction === "toHyperCore" ? "rebalance-bridge-to-hypercore" : "rebalance-bridge-from-hypercore");
    ok &&= /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(b.transferId) && compareGateDecimal(b.sourceMovementUnits, "0") > 0 && compareGateDecimal(b.creditedUnits, "0") > 0 && compareGateDecimal(b.creditedUnits, b.sourceMovementUnits) <= 0 && safeCount(b.arrivalSeq) && safeCount(b.dependentActionSeq) && b.arrivalSeq >= o.startSeq && b.dependentActionSeq > b.arrivalSeq && b.dependentActionSeq <= o.endSeq && b.dependentActionKind === (b.direction === "toHyperCore" ? "margin" : "repay");
  }
  return { mechanisms, outcome: ok ? "passed" : "failed" };
}

/** The file hash is checked here, before the mandatory semantic adapter sees any source bytes. */
export async function evaluateStageGate(input: GateInput, deps: GateDeps): Promise<GateVerdict> {
  let artifactBytes = 0, artifactCount = 0;
  const cache = new Map<string, Uint8Array>();
  const readVerifiedArtifact = async (ref: Artifact): Promise<Uint8Array> => {
    const id = boundedCanonicalJson(ref);
    const cached = cache.get(id); if (cached) return cached.slice();
    if (++artifactCount > 128) throw new Error("gate-artifact-count-limit");
    const bytes = await deps.readArtifact(structuredClone(ref));
    if (!nodeTypes.isUint8Array(bytes)) throw new Error("gate-artifact-not-bytes");
    const length = Reflect.apply(byteLengthOf, bytes, []) as number;
    if (length > 128 * 1024 * 1024 || (artifactBytes += length) > 512 * 1024 * 1024) throw new Error("gate-artifact-size-limit");
    // Text/raw bytes stay private; failures contain fixed codes only.
    const copy = new Uint8Array(length); Uint8Array.prototype.set.call(copy, bytes);
    if (fileDigest(copy) !== ref.sha256) throw new Error("gate-artifact-hash-mismatch");
    cache.set(id, copy); return copy.slice();
  };
  const snapshot = (bytes: string | Uint8Array): string | Uint8Array => {
    if (typeof bytes === "string") return bytes;
    if (!nodeTypes.isUint8Array(bytes)) throw new Error("gate-input-not-bytes");
    const length = Reflect.apply(byteLengthOf, bytes, []) as number;
    if (length > CONTRACT_LIMITS.bytes) throw new Error("gate-input-size-limit");
    const copy = new Uint8Array(length); Uint8Array.prototype.set.call(copy, bytes); return copy;
  };
  const refs = (x: unknown): Artifact[] => {
    if (x === null || typeof x !== "object") return [];
    if (Array.isArray(x)) return x.flatMap(refs);
    const record = x as Record<string, unknown>;
    if (typeof record.path === "string" && typeof record.sha256 === "string" && typeof record.kind === "string") return [record as unknown as Artifact];
    return Object.values(record).flatMap(refs);
  };
  const history = input.predecessors ?? [];
  if (history.length > 3) throw new Error("gate-too-many-predecessors");
  const stages: Array<{ m: RunManifest; r: StageResult; f: VerifiedStageEvidence; mh: string; rh: string }> = [];
  const reasons: string[] = [], statuses: Status[] = [];
  const counts: GateVerdict["behaviorCounts"] = {};
  let proofValidUntil: string | null = null;
  for (const pair of [...history, input]) {
    const manifestBytes = snapshot(pair.manifestBytes), resultBytes = snapshot(pair.resultBytes);
    const m = parseContractBytes("manifest", manifestBytes), r = parseContractBytes("stage-result", resultBytes);
    const mh = fileDigest(manifestBytes), rh = fileDigest(resultBytes);
    for (const ref of [...refs(m), ...refs(r)]) await readVerifiedArtifact(ref);
    const f = await deps.verifyEvidence({ manifest: structuredClone(m), result: structuredClone(r), manifestSha256: mh, resultSha256: rh, readVerifiedArtifact });
    // Bound adapter output too. It is trusted semantic code, not a way to bypass safe JSON processing.
    boundedCanonicalJson(f);
    stages.push({ m, r, f, mh, rh });
    const prefix = `${m.stageId}:`;
    const need = (condition: unknown, code: string, status: Status = "FAIL") => { if (!condition) { reasons.push(prefix + code); statuses.push(status); } };
    need(mh === r.manifest.sha256 && mh === f.manifestSha256 && rh === f.resultSha256, "artifact-binding");
    need(m.campaignId === r.campaignId && m.stageId === r.stageId && m.parentStageId === r.parentStageId && same(m.parentRunIds, r.parentRunIds) && same(m.previousStageResult, r.previousStageResult), "stage-binding");
    need(same(m.build, r.build) && same(m.build, f.build) && same(m.identity, r.identity) && same(m.identity, f.identity), "build-config-identity-binding");
    need(m.build.configArtifact.sha256 === m.build.configSha256, "config-artifact-binding");
    need(f.journalPrefixesVerified, "journal-prefix-unverified", "UNKNOWN");
    need(same(m.preflightAnchor, r.window.preflightAnchor) && m.plannedStartAt === r.window.plannedStartAt, "startup-boundary");
    need(parseUtc(r.window.startupDeadlineAt) === parseUtc(m.plannedStartAt) + m.startupDeadlineSeconds * 1000, "startup-deadline-changed");
    const ready = r.window.readyAt, end = r.window.normalEndAnchor;
    need(ready !== null && end !== null && r.window.normalDeadlineAt !== null, "normal-window-missing", "UNKNOWN");
    if (ready && end && r.window.normalDeadlineAt) {
      need(parseUtc(r.window.normalDeadlineAt) === parseUtc(ready) + m.normalDurationSeconds * 1000, "normal-deadline-changed");
      need(compareGateDecimal(f.normalElapsedSeconds, String(m.normalDurationSeconds)) >= 0 && compareGateDecimal(f.normalElapsedSeconds, r.normalElapsedSeconds) === 0 && parseUtc(end.observedAt) >= parseUtc(r.window.normalDeadlineAt), "duration-not-observed");
      need(compareGateDecimal(r.normalElapsedSeconds, String((parseUtc(end.observedAt) - parseUtc(ready)) / 1000)) === 0, "normal-elapsed-window-mismatch");
    }
    need(f.normalCoverage === "complete", "normal-coverage-missing", "UNKNOWN");
    need(compareGateDecimal(f.maximumSuccessfulHeartbeatGapSeconds, "0") >= 0 && compareGateDecimal(f.maximumSuccessfulHeartbeatGapSeconds, String(m.maxSuccessfulHeartbeatAgeSeconds)) <= 0, "heartbeat-gap");
    need(compareGateDecimal(f.maximumTwoVenueReadGapSeconds, "0") >= 0 && compareGateDecimal(f.maximumTwoVenueReadGapSeconds, String(m.maxAccountingAgeSeconds)) <= 0, "venue-read-gap");
    need(f.unexplainedFailureCount === 0, "unexplained-failures");
    need(f.actionIdentityCoverage === "complete" && f.fillHistoryCoverage === "complete", "action-or-fill-coverage", "UNKNOWN");
    need(r.evidenceCoverage.metrics === "complete" && r.evidenceCoverage.publicEvidence !== "missing" && r.evidenceCoverage.publicEvidence !== "unsupported" && r.evidenceCoverage.accounting === r.ledger.accountingStatus, "reported-evidence-coverage", "UNKNOWN");
    need(r.evidenceCoverage.publicEvidence !== "partial" || r.unresolvedReservations.length > 0, "unexplained-public-evidence-gap", "UNKNOWN");
    need(r.terminalPhase === "complete", "lifecycle-incomplete", r.terminalPhase === "protected-hold" ? "UNKNOWN" : "FAIL");
    if (r.status !== "PASS") need(false, "reported-stage-not-pass", r.status);
    else need(r.advancementEligible && r.blockers.length === 0, "reported-stage-not-pass");
    need(r.stopReasons.length > 0 && r.stopReasons.every(x => x === "normal-deadline" || x === "duration-reached"), "abnormal-stop");
    need(same(r.finalProof, f.finalProof), "proof-binding");
    const proof = checkFlatProof(f.finalProof, r, m.maxAccountingAgeSeconds);
    for (const issue of proof.issues) need(false, issue.code, issue.status);
    proofValidUntil = proof.validUntil;
    if (r.window.cleanupStartedAt && r.window.cleanupDeadlineAt && r.window.cleanupEndAnchor) {
      const start = parseUtc(r.window.cleanupStartedAt), finish = parseUtc(r.window.cleanupEndAnchor.observedAt);
      need(parseUtc(r.window.cleanupDeadlineAt) === start + m.cleanupDeadlineSeconds * 1000 && finish >= start && finish <= parseUtc(r.window.cleanupDeadlineAt) && finish <= parseUtc(r.createdAt) && compareGateDecimal(r.cleanupElapsedSeconds, String((finish - start) / 1000)) === 0, "cleanup-window-invalid");
      need(end !== null && start >= parseUtc(end.observedAt), "cleanup-before-normal-end");
    } else need(false, "cleanup-window-missing", "UNKNOWN");
    const anchors: Array<Anchor | null> = [m.preflightAnchor, r.window.normalStartAnchor, end, r.window.cleanupEndAnchor, r.finalProof.journal, r.ledger.sourceJournal];
    for (let i = 1; i < anchors.length; i++) {
      const before = anchors[i - 1], after = anchors[i];
      need(before && after && after.seq >= before.seq && parseUtc(after.observedAt) >= parseUtc(before.observedAt) && (after.seq !== before.seq || after.prefixSha256 === before.prefixSha256), "stage-anchor-order");
    }
    need(parseUtc(m.preflightAnchor.observedAt) <= parseUtc(m.createdAt) && parseUtc(m.createdAt) <= parseUtc(m.plannedStartAt), "manifest-time-order");
    const ledger = parseContract("budget-ledger", f.ledger);
    need(same(ledger.snapshot, r.ledger) && ledger.lastEventSha256 === r.ledgerBoundary.eventSha256 && ledger.snapshot.eventSeq === r.ledgerBoundary.eventSeq, "preclosure-ledger-binding");
    need(ledger.authorizationId === m.budget.authorizationId && ledger.campaignId === m.campaignId && same(ledger.identity, m.identity) && ledger.totalCapUsd === m.budget.totalCapUsd && ledger.campaignCapUsd === m.budget.campaignCapUsd && ledger.historicalFloorUsd === m.budget.historicalFloorUsd && same(ledger.importedRuns, m.budget.importedRuns), "budget-authorization-binding");
    need(usd(r.ledger.totalCommittedUsd) <= usd(m.budget.totalCapUsd) && usd(r.ledger.campaignCommittedUsd) <= usd(m.budget.campaignCapUsd), "budget-exceeded");
    need(["complete", "estimated-conservative"].includes(r.ledger.accountingStatus) && r.ledger.unboundedReservationIds.length === 0, "accounting-unbounded", "UNKNOWN");
    need(same(ledger.reservations.filter(x => x.outstandingUsd === null || usd(x.outstandingUsd) > 0n), r.unresolvedReservations), "liability-projection-binding");
    for (const reservation of r.unresolvedReservations) need(f.boundedCostOnlyReservationIds.includes(reservation.reservationId) && ["applied", "not-applied"].includes(reservation.actionOutcome) && reservation.ceilingUsd !== null && reservation.outstandingUsd !== null, "pending-or-unbounded-cost", "UNKNOWN");
    const declaredReviews = [...m.requiredReviews, ...r.reviewReceipts];
    const verifiedReview = (review: typeof declaredReviews[number]) => review.verdict === "approved" && f.approvedReviews.some(fact =>
      fact.receiptSha256 === review.receipt.sha256 && fact.reviewerId === review.reviewerId && fact.reviewedArtifactSha256 === review.reviewedArtifactSha256 && fact.authorId.length > 0 && fact.authorId !== fact.reviewerId &&
      f.requiredReviewTargets.some(target => target.sha256 === fact.reviewedArtifactSha256 && target.authorId === fact.authorId));
    for (const review of declaredReviews) need(verifiedReview(review), "independent-review-unverified", "UNKNOWN");
    for (const role of ["build", "config", "predicates"] as const) need(f.requiredReviewTargets.some(x => x.role === role), `review-${role}-target-missing`, "UNKNOWN");
    for (const target of f.requiredReviewTargets) {
      need(target.role !== "build" || target.sha256 === m.build.binarySha256, "review-build-target-mismatch");
      need(target.role !== "config" || target.sha256 === m.build.configSha256, "review-config-target-mismatch");
      need(declaredReviews.some(review => review.reviewedArtifactSha256 === target.sha256 && verifiedReview(review)), "required-review-target-unverified", "UNKNOWN");
    }
    // Verify exact numeric requirements and the measured worst value, including sub-18-place differences.
    need(same(m.numericalBounds, r.numericalBoundResults.map(x => x.bound)), "numeric-requirements-changed");
    for (const bound of m.numericalBounds.filter(x => x.required)) {
      const matches = f.measurements.filter(x => x.boundId === bound.boundId), reported = r.numericalBoundResults.find(x => x.bound.boundId === bound.boundId);
      if (matches.length !== 1 || matches[0]!.value === null) { need(false, `bound-${bound.boundId}-unknown`, "UNKNOWN"); continue; }
      const v = matches[0]!;
      need(safeCount(v.expectedSamples) && v.expectedSamples > 0 && v.observedSamples === v.expectedSamples && v.unknownSamples === 0, `bound-${bound.boundId}-coverage`, "UNKNOWN");
      need(compareGateDecimal(v.coveredSeconds, f.normalElapsedSeconds) === 0 && compareGateDecimal(v.unknownSeconds, "0") === 0, `bound-${bound.boundId}-time-coverage`, "UNKNOWN");
      need(v.windowStart === ready && end !== null && v.windowEnd === end.observedAt, `bound-${bound.boundId}-window`);
      need(compareGateDecimal(v.maximumSourceAgeSeconds, "0") >= 0 && compareGateDecimal(v.maximumSampleGapSeconds, "0") >= 0 && compareGateDecimal(v.maximumSourceAgeSeconds, String(bound.maximumEvidenceAgeSeconds)) <= 0 && (bound.maximumSampleGapSeconds === null || compareGateDecimal(v.maximumSampleGapSeconds, String(bound.maximumSampleGapSeconds)) <= 0), `bound-${bound.boundId}-stale`);
      need(meets(v.value!, bound), `bound-${bound.boundId}-violated`);
      need(reported?.observedValue !== null && reported?.observedValue !== undefined && compareGateDecimal(reported.observedValue, v.value!) === 0, `bound-${bound.boundId}-reported-value`);
      need(reported && reported.coverage.expected === v.expectedSamples && reported.coverage.observed === v.observedSamples && reported.coverage.unknown === v.unknownSamples &&
        compareGateDecimal(reported.coverage.coveredSeconds, v.coveredSeconds) === 0 && compareGateDecimal(reported.coverage.unknownSeconds, v.unknownSeconds) === 0 &&
        reported.windowStart === v.windowStart && reported.windowEnd === v.windowEnd, `bound-${bound.boundId}-reported-coverage`);
    }
    need(same(m.requiredBehaviors, r.behaviorResults.map(x => x.requirement)), "behavior-requirements-changed");
    if (m.stageOrdinal !== stages.length - 1) need(false, "missing-ordered-predecessor");
    const previous = stages.at(-2);
    if (previous) {
      need(m.parentStageId === previous.m.stageId && m.previousStageResult?.sha256 === previous.rh && m.campaignId === previous.m.campaignId && same(m.identity, previous.m.identity), "predecessor-binding");
      need(m.build.binarySha256 === previous.m.build.binarySha256 && m.build.gitRevision === previous.m.build.gitRevision, "predecessor-build-changed");
      need(same(m.budget, previous.m.budget), "campaign-budget-changed");
      for (const key of ["importedPriorUsd", "newSpendHighWaterUsd", "recognizedActionCostUsd", "finalizedActionCostUsd", "commitmentPeakUsd"] as const) {
        need(compareGateDecimal(r.ledger[key], previous.r.ledger[key]) >= 0, `cumulative-${key}-regressed`);
      }
      need(r.ledger.eventSeq > previous.r.ledger.eventSeq + 1, "ledger-did-not-advance");
      const closure = f.predecessorClosure;
      need(closure?.ledgerMembershipVerified === true && closure.journalAncestryVerified === true, "predecessor-ancestry-unverified", "UNKNOWN");
      if (closure) {
        const event = parseContract("budget-event", closure.event), { eventSha256, ...eventBody } = event, p = event.payload;
        need(digest(eventBody) === eventSha256 && event.eventSeq === previous.r.ledgerBoundary.eventSeq + 1 && event.previousEventSha256 === previous.r.ledgerBoundary.eventSha256 && event.authorizationId === m.budget.authorizationId &&
          p.type === "stage-closed" && p.campaignId === m.campaignId && p.stageId === previous.m.stageId && p.result.sha256 === previous.rh && p.preClosureLedgerEventSeq === previous.r.ledgerBoundary.eventSeq && p.preClosureLedgerDigest === previous.r.ledgerBoundary.eventSha256, "predecessor-closure-binding");
        need(parseUtc(event.at) >= parseUtc(previous.r.createdAt) && parseUtc(m.preflightAnchor.observedAt) >= parseUtc(event.at) && parseUtc(m.createdAt) >= parseUtc(event.at), "predecessor-time-overlap");
        need(event.journalAnchor.seq >= previous.r.ledger.sourceJournal.seq && m.preflightAnchor.seq >= event.journalAnchor.seq &&
          (event.journalAnchor.seq !== previous.r.ledger.sourceJournal.seq || event.journalAnchor.prefixSha256 === previous.r.ledger.sourceJournal.prefixSha256) &&
          (m.preflightAnchor.seq !== event.journalAnchor.seq || m.preflightAnchor.prefixSha256 === event.journalAnchor.prefixSha256), "predecessor-journal-order");
      }
    } else need(f.predecessorClosure === null, "unexpected-predecessor-closure");
    const tallies = new Map<string, { passed: number; failed: number; unknown: number }>();
    const monitored = f.normalCoverage === "complete" && compareGateDecimal(f.normalElapsedSeconds, String(m.normalDurationSeconds)) >= 0 && compareGateDecimal(f.maximumSuccessfulHeartbeatGapSeconds, String(m.maxSuccessfulHeartbeatAgeSeconds)) <= 0 && compareGateDecimal(f.maximumTwoVenueReadGapSeconds, String(m.maxAccountingAgeSeconds)) <= 0;
    tallies.set("stage:full-window-monitoring", { passed: monitored ? 1 : 0, failed: 0, unknown: monitored ? 0 : 1 });
    const seen = new Set<string>();
    const bridgeIds = new Set<string>();
    for (const source of stages) for (const o of source.f.occurrences) {
      const key = o.occurrenceId;
      if (seen.has(key)) { need(false, "duplicate-occurrence"); continue; } seen.add(key);
      if (o.phase !== "normal") continue; // Startup/setup/recovery/cleanup never satisfies a positive ordinary behavior.
      if (o.bridge) { need(!bridgeIds.has(o.bridge.transferId), "reused-bridge-identity"); bridgeIds.add(o.bridge.transferId); }
      const start = source.r.window.normalStartAnchor, finish = source.r.window.normalEndAnchor;
      const bound = o.stageId === source.m.stageId && o.manifestSha256 === source.mh && o.gitRevision === m.build.gitRevision && o.binarySha256 === m.build.binarySha256 && o.configSha256 === source.m.build.configSha256 && start && finish && safeCount(o.startSeq) && safeCount(o.endSeq) && o.startSeq > start.seq && o.endSeq >= o.startSeq && o.endSeq <= finish.seq;
      if (!bound) { need(false, "occurrence-binding"); continue; }
      const classified = classification(o);
      for (const mechanism of classified.mechanisms) for (const scope of ["campaign", ...(source.m.stageId === m.stageId ? ["stage"] : [])]) {
        const id = `${scope}:${mechanism}`; const tally = tallies.get(id) ?? { passed: 0, failed: 0, unknown: 0 };
        tally[classified.outcome]++; tallies.set(id, tally);
      }
    }
    for (const requirement of m.requiredBehaviors.filter(x => x.required)) {
      const id = `${requirement.scope === "current-stage" ? "stage" : "campaign"}:${requirement.behaviorId}`;
      const tally = tallies.get(id) ?? { passed: 0, failed: 0, unknown: 0 }; counts[`${m.stageId}:${requirement.behaviorId}`] = tally;
      need(requirement.predicateVersion === 1 && (MECHANISMS as readonly string[]).includes(requirement.behaviorId), "unsupported-behavior-predicate", "UNKNOWN");
      need(requirement.evidenceKind === (m.identity.network === "fork" ? "fork" : "live"), "behavior-evidence-kind");
      need(tally.failed === 0 && tally.unknown === 0 && tally.passed >= requirement.minimumOccurrences, `behavior-${requirement.behaviorId}`, tally.failed ? "FAIL" : tally.unknown ? "UNKNOWN" : "NOT_EXERCISED");
      const reported = r.behaviorResults.find(x => x.requirement.behaviorId === requirement.behaviorId);
      need(reported && reported.counts.passed === tally.passed && reported.counts.failed === tally.failed && reported.counts.unknown === tally.unknown, "reported-behavior-count-mismatch");
    }
    const requireMechanism = (id: string) => {
      const tally = tallies.get(id);
      need(tally && tally.passed > 0 && tally.failed === 0 && tally.unknown === 0, `ladder-${id}`, tally?.failed ? "FAIL" : tally?.unknown ? "UNKNOWN" : "NOT_EXERCISED");
    };
    if (m.stageOrdinal < 3) requireMechanism("stage:ordinary-paired-resize");
    if (m.stageOrdinal >= 1) requireMechanism("campaign:rebalance-bridge-arrival");
    if (m.stageOrdinal >= 2) for (const mechanism of ["paired-growth", "paired-reduction", "rebalance-bridge-to-hypercore", "rebalance-bridge-from-hypercore"]) requireMechanism(`campaign:${mechanism}`);
  }
  const current = stages.at(-1)!;
  const status: Status = statuses.includes("FAIL") ? "FAIL" : statuses.includes("UNKNOWN") ? "UNKNOWN" : statuses.includes("NOT_EXERCISED") ? "NOT_EXERCISED" : "PASS";
  return { status, advancementEligible: status === "PASS", reasons: [...new Set(reasons)], manifestSha256: current.mh, resultSha256: current.rh, behaviorCounts: counts, proofValidUntil };
}
