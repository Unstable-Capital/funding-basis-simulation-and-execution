/** Pre-action reservation boundary. Private engine data may contain signed keys; never log this request. */
import type { EpisodeState } from "./episode.ts";
import { configHash, type EngineSnapshot } from "./types.ts";
import type { Step } from "../rebalance/policy.ts";
import { SubmissionDeniedError } from "../exec/admission.ts";

export interface GroupAdmissionRequest {
  schemaVersion: 1;
  kind: "engine-group-admission.v1";
  episode: EpisodeState;
  /** Every unfinished step, including steps waiting for a pending key, in engine execution order. */
  remaining: { index: number; step: Step }[];
  next: { index: number; step: Step; attempt: number };
  snapshot: EngineSnapshot;
  /** Execution acquisition clock, separate from non-gating telemetry. Null when no successful read exists. */
  readWindow: { startedAtMs: number; completedAtMs: number; startedMonotonicMs: number; completedMonotonicMs: number } | null;
  observedAtMs: number;
  journalSequence: number;
  requestSha256: string;
}

export interface GroupAdmissionReceipt {
  requestSha256: string;
  /** Original deadline, never extended while the callback or its final seal is running. */
  notAfterUtcMs: number;
  /** Synchronous durable reservation/ownership check. This is not a physical submission permit. */
  assertCurrent(): void;
}
export interface GroupAdmission {
  /** Explicit execution policy (finite runs use the manifest's maximum accounting age). */
  maxSnapshotAgeMs: number;
  admit(request: GroupAdmissionRequest): Promise<GroupAdmissionReceipt>;
}

function freeze<T>(x: T): T {
  if (x && typeof x === "object") { for (const child of Object.values(x)) freeze(child); Object.freeze(x); }
  return x;
}

export function groupAdmissionRequest(input: Omit<GroupAdmissionRequest, "schemaVersion" | "kind" | "requestSha256">): GroupAdmissionRequest {
  const body = structuredClone({ schemaVersion: 1 as const, kind: "engine-group-admission.v1" as const, ...input });
  return freeze({ ...body, requestSha256: configHash(body) });
}

/** No fallback is allowed if the callback fails. Physical transports still enforce their own admission. */
export async function admitEngineGroup(admit: GroupAdmission, request: GroupAdmissionRequest, now: () => number, unchanged: () => boolean): Promise<void> {
  try {
    const safeTime = (n: number) => Number.isSafeInteger(n) && n >= 0;
    const maxAge = admit.maxSnapshotAgeMs, read = request.readWindow;
    if (!safeTime(request.observedAtMs) || !Number.isSafeInteger(maxAge) || maxAge <= 0 || !read ||
      !safeTime(read.startedAtMs) || !safeTime(read.completedAtMs) || read.startedAtMs > read.completedAtMs ||
      read.completedAtMs > request.observedAtMs || !Number.isFinite(read.startedMonotonicMs) ||
      read.startedMonotonicMs < 0 || !Number.isFinite(read.completedMonotonicMs) || read.completedMonotonicMs < read.startedMonotonicMs) throw new Error();
    const sourceTimes = [read.startedAtMs, request.snapshot.prices.ts];
    if (!request.snapshot.down.hl) sourceTimes.push(request.snapshot.hlAt!);
    if (sourceTimes.some(n => !safeTime(n) || n > read.completedAtMs)) throw new Error();
    const freshUntil = Math.min(...sourceTimes) + maxAge;
    // Cached source age already present when acquisition starts also consumes the monotonic budget.
    const freshUntilMonotonic = read.startedMonotonicMs + maxAge - Math.max(0, read.startedAtMs - Math.min(...sourceTimes));
    const freshMonotonic = () => { const at = performance.now(); return at >= read.completedMonotonicMs && at < freshUntilMonotonic; };
    if (!safeTime(freshUntil) || request.observedAtMs >= freshUntil || !freshMonotonic()) throw new Error();
    const started = performance.now();
    const receipt = await admit.admit(request);
    if (!receipt || receipt.requestSha256 !== request.requestSha256) throw new Error();
    const receiptDeadline = receipt.notAfterUtcMs;
    if (!safeTime(receiptDeadline)) throw new Error();
    const deadline = Math.min(receiptDeadline, freshUntil), seal = receipt.assertCurrent.bind(receipt);
    if (!Number.isSafeInteger(deadline) || deadline <= request.observedAtMs) throw new Error();
    const current = () => {
      if (!unchanged()) throw new Error();
      const at = now(), elapsed = performance.now() - started;
      if (!Number.isSafeInteger(at) || at < request.observedAtMs || at >= deadline ||
        elapsed < 0 || elapsed >= deadline - request.observedAtMs || !freshMonotonic()) throw new Error();
    };
    current();
    const returned: unknown = seal();
    if (returned !== undefined) {
      if (returned instanceof Promise) void returned.catch(() => {});
      throw new Error();
    }
    current();
  } catch { throw new SubmissionDeniedError("verification-failed"); }
}
