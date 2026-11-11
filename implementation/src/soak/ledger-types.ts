import type { ActionKey, Artifact, BudgetLedgerEvent, BudgetLedgerRecord, CostIdentity, GroupReservation, Lease, ProcessIdentity, Reservation, RunManifest, Window } from "./types.ts";

export type LedgerPayload = BudgetLedgerEvent["payload"];
export type NativeUnused = { chainId: number; network: "mainnet" | "testnet" | "fork"; asset: "ETH" | "HYPE"; decimals: number; units: string };

/** Facts established by the execution adapter from receipts/fills/journal evidence, never a file's `verified` flag. */
export interface ReservationProof {
  reservationId: string;
  economicCostIdentity: string;
  signedKey: ActionKey | null;
  outcome: "applied" | "not-applied" | "never-submitted" | "pending" | "unknown";
  costIds: string[];
  recognizedUsd: string;
  releasedUnusedUsd: string;
  nativeUnused: NativeUnused[];
}
export interface GroupProof {
  groupId: string;
  neverBoundAllocationIds: string[];
  retainedReservationIds: string[];
}
export type ProofRequest =
  | { kind: "cost-reflection" | "reservation-release"; event: BudgetLedgerEvent; reservation: Reservation }
  | { kind: "reservation-outcome"; event: BudgetLedgerEvent; reservation: Reservation }
  | { kind: "group-close"; event: BudgetLedgerEvent; group: GroupReservation };
/** Terminal physical effect only. These facts cannot satisfy reflection, release or group-close requests. */
export interface VerifiedActionOutcome {
  kind: "verified-action-outcome.v1";
  reservationId: string;
  economicCostIdentity: string;
  signedKey: ActionKey;
  outcome: "applied" | "not-applied";
}
/** Supplied by replay at the original prefix; adapters must not recursively query the live ledger for these facts. */
export interface OutcomeVerificationContext {
  bindingEvent: BudgetLedgerEvent & { payload: Extract<LedgerPayload, { type: "allocation-bound" }> };
  permitEvent: BudgetLedgerEvent & { payload: Extract<LedgerPayload, { type: "submission-permitted" }> };
  knownCosts: CostIdentity[];
}
/** External receipt/fill identity is independent of the local cost ID and evidence-file encoding. */
export type VerifiedCost = Pick<CostIdentity, "signedKey" | "component" | "nativeAsset" | "chainId" | "decimals" | "amountUnits" | "chargedUsd" | "pricingStatus"> & { externalCostId: string };
/** Detached historical context from the validated prefix; no current admission or freshness authority. */
export interface CostVerificationContext {
  event: BudgetLedgerEvent;
  reservation: Reservation;
  bindingEvent: BudgetLedgerEvent & { payload: Extract<LedgerPayload, { type: "allocation-bound" }> };
  /** An observed cost without a permit is still a cost, and also latches a ledger violation. */
  permitEvent: (BudgetLedgerEvent & { payload: Extract<LedgerPayload, { type: "submission-permitted" }> }) | null;
}
export interface LedgerReplayOptions {
  /** Exact bytes; SHA-256 is independently checked. Default: read the referenced local file. */
  readArtifact?: (artifact: Artifact) => Uint8Array;
  /** Required when an event claims settlement, reflection or unused liability. No permissive default. */
  verifyProof?: (request: ProofRequest, bytes: Uint8Array, context?: OutcomeVerificationContext) => ReservationProof | GroupProof | VerifiedActionOutcome;
  verifyCost?: (cost: CostIdentity, evidence: readonly Uint8Array[], context: CostVerificationContext) => VerifiedCost;
  /** Synchronous verifiers only: unresolved asynchronous verification never grants ledger authority. */
  verifyJournalAnchor?: (anchor: BudgetLedgerEvent["journalAnchor"]) => void;
  verifyJournalIntent?: (anchor: BudgetLedgerEvent["journalAnchor"], key: ActionKey, bindingEventSeq: number) => void;
}
export interface LedgerStage {
  stageId: string;
  manifest: Artifact;
  /** Immutable first binding, verified at this exact prefix; not fresh observations or admission authority. */
  origin: {
    schemaVersion: 1;
    eventSeq: number;
    eventSha256: string;
    window: Window;
    /** Parsed from the exact bytes named by the outer manifest artifact when the stage was first bound. */
    manifest: RunManifest;
    manifestIntentSha256: string;
  };
  lease: Lease;
  stopped: boolean;
  closed: boolean;
  reasonCodes: string[];
}
export interface LedgerProjection {
  /** v2 omits only fully discharged closed groups from emitted inventory; event history is complete. */
  projectionVersion: 2;
  /** Absent until both authorization and campaign have been recorded. */
  record?: BudgetLedgerRecord;
  stages: LedgerStage[];
  events: BudgetLedgerEvent[];
  /** Ordinary admission is blocked by accounting overruns even before the writer latches its stop. */
  violations: string[];
  /** Recorded permits without a verified final release; expiry/stop never removes an unresolved obligation. */
  unresolvedPermitEventSeqs: number[];
}

export interface LedgerHead { eventSeq: number; eventSha256: string | null }
/** Verified disk/lock consistency only; neither fresh market evidence nor permission to submit. */
export interface VerifiedLedgerProjection {
  writer: ProcessIdentity;
  head: LedgerHead;
  projectionHead: LedgerHead;
  projection: LedgerProjection;
}

/** A scoped historical reader, not permission to submit or a reusable verified cache. */
export interface LedgerReplayCursor {
  /** Exact nondecreasing prefixes only. Values are detached; full event history is intentionally omitted. */
  at(prefix: LedgerHead): Omit<VerifiedLedgerProjection, "projection"> & { projection: Omit<LedgerProjection, "events"> };
}
