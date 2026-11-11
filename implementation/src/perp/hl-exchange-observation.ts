/** Private physical-attempt evidence. Contains signed bytes; never emit into public telemetry. */
import type { Submission } from "../exec/admission.ts";

export type SafeHlOrderStatus = "waitingForFill" | "waitingForTrigger" |
  { error: string } | { filled: { totalSz: string; avgPx: string; oid: number } } | { resting: { oid: number } };
export type SafeHlReply = { status: "err"; response: string } |
  { status: "ok"; response: { type: "default" } | { type: "order"; data: { statuses: SafeHlOrderStatus[] } } };

export interface HlExchangeObservation {
  schemaVersion: 1;
  kind: "hl-exchange-observation.v1";
  /** Each physical HTTP attempt, including identical-byte replays, has a distinct identifier. */
  attemptId: string;
  request: Extract<Submission, { venue: "hyperliquid" }>;
  /** Hash of exact UTF-8 wire body; request.payloadSha256 separately binds venue/network as well. */
  wireBodySha256: string;
  /** Sanitized, normalized fields consumed by the SDK. This is NOT the raw HTTP response body. */
  normalizedReply: SafeHlReply;
  normalizedReplySha256: string;
  timing: {
    clockId: string;
    attemptStartedAtUtcMs: number; attemptStartedAtMonotonicNs: string;
    dispatchStartedAtUtcMs: number; dispatchStartedAtMonotonicNs: string;
    replyObservedAtUtcMs: number; replyObservedAtMonotonicNs: string;
    transportDeadlineUtcMs: number; transportDeadlineMonotonicNs: string;
  };
  sha256: string;
}

/** Must durably retain evidence before resolving. Failure after dispatch leaves execution unknown.
 * This callback grants no next-action, settlement, fee, inclusion-time or budget-release authority.
 * The signal covers the original attempt deadline; observers must cooperate with cancellation.
 */
export type HlExchangeObserver = (observation: Readonly<HlExchangeObservation>, signal: AbortSignal) => Promise<void>;
