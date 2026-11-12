/** Bounded IPC wire data only. Parsing a frame grants no supervisor or financial authority. */
import { boundedCanonicalJson } from "./contracts.ts";
import { digest, parseUtc } from "./primitives.ts";
import type { Lease, ProcessIdentity } from "./types.ts";

export const HANDSHAKE_MS = 10_000, MAX_FRAME_BYTES = 16_384;
export const checkSupervisor = (ok: unknown): void => { if (!ok) throw Error("finite-supervisor: invalid-or-lost-channel"); };
export const detach = <T>(x: T): T => JSON.parse(boundedCanonicalJson(x)) as T;
export const same = (a: unknown, b: unknown): boolean => boundedCanonicalJson(a) === boundedCanonicalJson(b);
export const exact = (value: unknown, keys: string[]): boolean => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join("|") === keys.sort().join("|");
export const integer = (x: unknown, min = 0): x is number => Number.isSafeInteger(x) && (x as number) >= min && !Object.is(x, -0);
export const sha = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
export const uuid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
export function identity(x: ProcessIdentity): void {
  checkSupervisor(exact(x, ["pid", "startIdentity", "bootId", "processRunId"]) && integer(x.pid, 1) &&
    typeof x.startIdentity === "string" && /^(0|[1-9][0-9]*)$/.test(x.startIdentity) && uuid(x.bootId) && uuid(x.processRunId));
}
export type SupervisorBinding = {
  stageId: string; manifestIntentSha256: string; leaseId: string; generation: number; fenceEventSeq: number;
  heartbeatEverySeconds: number; silenceAlarmSeconds: number; leaseDurationSeconds: number; maxProgressAgeSeconds: number;
};
export function binding(x: SupervisorBinding): void {
  checkSupervisor(exact(x, ["stageId", "manifestIntentSha256", "leaseId", "generation", "fenceEventSeq", "heartbeatEverySeconds", "silenceAlarmSeconds", "leaseDurationSeconds", "maxProgressAgeSeconds"]) &&
    typeof x.stageId === "string" && x.stageId.length > 0 && x.stageId.length <= 256 && sha(x.manifestIntentSha256) && uuid(x.leaseId) && integer(x.generation, 1) && integer(x.fenceEventSeq));
  for (const n of [x.heartbeatEverySeconds, x.silenceAlarmSeconds, x.leaseDurationSeconds, x.maxProgressAgeSeconds]) checkSupervisor(integer(n, 1) && n <= 86400);
  checkSupervisor(x.heartbeatEverySeconds < x.leaseDurationSeconds && x.leaseDurationSeconds <= x.silenceAlarmSeconds);
}
export type Frame = { version: 1; nonce: string; seq: number; type: string; from: ProcessIdentity; utc: string; monotonicNs: string; data: unknown };
export type Received = { frame: Frame; receivedAt: string; receivedMonotonicNs: string };
export function encodeFrame(frame: Frame): string {
  const value = boundedCanonicalJson(frame); checkSupervisor(Buffer.byteLength(value) <= MAX_FRAME_BYTES); return value;
}
export function decodeFrame(raw: unknown): Frame {
  checkSupervisor(typeof raw === "string" && Buffer.byteLength(raw) <= MAX_FRAME_BYTES);
  const f = JSON.parse(raw as string) as Frame;
  checkSupervisor(exact(f, ["version", "nonce", "seq", "type", "from", "utc", "monotonicNs", "data"]) && f.version === 1 && uuid(f.nonce) && integer(f.seq, 1) &&
    typeof f.type === "string" && f.type.length <= 32 && typeof f.monotonicNs === "string" && /^(0|[1-9][0-9]*)$/.test(f.monotonicNs) && f.monotonicNs.length <= 24);
  identity(f.from); parseUtc(f.utc); checkSupervisor(encodeFrame(f) === raw); return f;
}
export function fresh(received: Received, maxAgeMs: number, nowUtc = Date.now(), nowNs = process.hrtime.bigint()): void {
  const f = received.frame, source = BigInt(f.monotonicNs), receipt = BigInt(received.receivedMonotonicNs);
  checkSupervisor(nowUtc >= parseUtc(received.receivedAt) && nowUtc >= parseUtc(f.utc) && nowUtc - parseUtc(f.utc) < maxAgeMs &&
    nowNs >= receipt && receipt >= source && nowNs - source < BigInt(maxAgeMs) * 1_000_000n);
}
export function makeLease(b: SupervisorBinding, supervisor: ProcessIdentity, at: string, previous: Lease | null): Lease {
  const ms = parseUtc(at);
  if (previous) checkSupervisor(ms >= parseUtc(previous.renewedAt) && ms < parseUtc(previous.expiresAt));
  return { leaseId: b.leaseId, generation: b.generation, supervisor: detach(supervisor), manifestIntentSha256: b.manifestIntentSha256,
    issuedAt: previous?.issuedAt ?? at, renewedAt: at, expiresAt: new Date(ms + b.leaseDurationSeconds * 1000).toISOString(),
    renewEverySeconds: b.heartbeatEverySeconds, fenceEventSeq: b.fenceEventSeq, previousLeaseSha256: previous ? digest(previous) : null };
}
