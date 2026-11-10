/**
 * Optional finite-run submission barrier. Requests contain PRIVATE signed payloads: never log or serialize them
 * into telemetry. Permission is for the next dispatch only; a denial says nothing about earlier transmissions.
 * The caller must invoke the returned synchronous check immediately before dispatch, with no intervening await.
 */
import { createHash } from "node:crypto";

export type Submission = Readonly<(
  | { venue: "evm"; chainId: number; signedPayload: string }
  | { venue: "hyperliquid"; network: "mainnet" | "testnet"; signedPayload: string }
) & { payloadSha256: string }>;
export interface SubmissionPermit {
  payloadSha256: string;
  /** Both clocks must remain strictly below these deadlines, including after assertCurrent returns. */
  notAfterUtcMs: number;
  notAfterMonotonicMs: number;
  /** Synchronous current ownership, durable intent/permit, budget and purpose check. No async verifier is allowed. */
  assertCurrent(): void;
}
export type SubmissionAdmission = (request: Submission) => Promise<SubmissionPermit>;
export interface AdmissionClock { utc(): number; monotonic(): number }
const CLOCK: AdmissionClock = { utc: Date.now, monotonic: () => performance.now() };
const MAX_PAYLOAD_BYTES = 256 * 1024;

function untilAborted<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(new SubmissionDeniedError("aborted")); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    pending.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export class SubmissionDeniedError extends Error {
  constructor(readonly reason: "invalid-request" | "verification-failed" | "permit-mismatch" | "expired" | "aborted" | "async-current-check") {
    super(`submission denied: ${reason}`); this.name = "SubmissionDeniedError";
  }
}

/** Recover a terminal denial through SDK cause wrappers without rendering their signed request/URL fields. */
export function submissionDenial(error: unknown): SubmissionDeniedError | undefined {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 32 && error !== null && typeof error === "object" && !seen.has(error); depth++) {
    if (error instanceof SubmissionDeniedError) return error;
    seen.add(error);
    try { error = Object.getOwnPropertyDescriptor(error, "cause")?.value; } catch { return; }
  }
}

/** Stop before retry, settlement or recovery classification; prior transmissions remain unresolved. */
export function rethrowSubmissionDenial(error: unknown): void {
  const denied = submissionDenial(error); if (denied) throw denied;
}

export function submissionRequest(input: Omit<Extract<Submission, { venue: "evm" }>, "payloadSha256"> | Omit<Extract<Submission, { venue: "hyperliquid" }>, "payloadSha256">): Submission {
  if (typeof input.signedPayload !== "string" || Buffer.byteLength(input.signedPayload) > MAX_PAYLOAD_BYTES) throw new SubmissionDeniedError("invalid-request");
  if (input.venue === "evm" ? !Number.isSafeInteger(input.chainId) || input.chainId <= 0 || !/^0x(?:[0-9a-fA-F]{2})+$/.test(input.signedPayload)
    : input.venue !== "hyperliquid" || !["mainnet", "testnet"].includes(input.network)) throw new SubmissionDeniedError("invalid-request");
  const identity = input.venue === "evm" ? { venue: input.venue, chainId: input.chainId, signedPayload: input.signedPayload }
    : { venue: input.venue, network: input.network, signedPayload: input.signedPayload };
  const payloadSha256 = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return Object.freeze({ ...identity, payloadSha256 });
}

export async function prepareSubmission(admit: SubmissionAdmission, request: Submission, signal?: AbortSignal, clock: AdmissionClock = CLOCK): Promise<() => void> {
  if (signal?.aborted) throw new SubmissionDeniedError("aborted");
  // Snapshot independently of the caller. A permit for one signed request cannot authorize a concurrent request.
  const frozen = submissionRequest(request);
  let permit: SubmissionPermit;
  try { permit = await untilAborted(admit(frozen), signal); } catch (error) { throw submissionDenial(error) ?? new SubmissionDeniedError("verification-failed"); }
  let utc: number, monotonic: number, check: () => void;
  try {
    if (permit.payloadSha256 !== frozen.payloadSha256) throw new SubmissionDeniedError("permit-mismatch");
    utc = permit.notAfterUtcMs; monotonic = permit.notAfterMonotonicMs; check = permit.assertCurrent.bind(permit);
    if (!Number.isFinite(utc) || !Number.isFinite(monotonic)) throw new SubmissionDeniedError("expired");
  } catch (error) { throw submissionDenial(error) ?? new SubmissionDeniedError("verification-failed"); }
  const current = () => {
    if (signal?.aborted) throw new SubmissionDeniedError("aborted");
    const now = clock.utc(), mono = clock.monotonic();
    if (!Number.isFinite(now) || !Number.isFinite(mono) || now >= utc || mono >= monotonic) throw new SubmissionDeniedError("expired");
  };
  return () => {
    current();
    let returned: unknown;
    try { returned = check(); } catch (error) { throw submissionDenial(error) ?? new SubmissionDeniedError("verification-failed"); }
    if (returned !== undefined) {
      // A misdeclared async callback is never permission, including a rejected Promise.
      if (returned instanceof Promise) void returned.catch(() => {});
      throw new SubmissionDeniedError("async-current-check");
    }
    current();
  };
}
