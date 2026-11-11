/** Versioned reporting schedule and deterministic replay. This state never authorizes trading. */
import { z } from "zod";
import { isAbsolute, resolve } from "node:path";
import { byteHash, jsonLine } from "../soak/finite-storage-io.ts";

const integer = z.number().int().safe().nonnegative(), hash = z.string().regex(/^[a-f0-9]{64}$/);
const path = z.string().min(1).max(4096).refine(p => isAbsolute(p) && resolve(p) === p);
const address = z.string().regex(/^0x[a-f0-9]{40}$/);
export const clockSchema = z.strictObject({ utcMs: integer, monotonicNs: z.string().regex(/^(0|[1-9][0-9]{0,29})$/), bootId: z.string().uuid() });
export type WatchClock = z.infer<typeof clockSchema>;
export const sourceSchema = z.strictObject({ dev: integer, ino: integer, bytes: integer, sha256: hash });
export type SourceFrame = z.infer<typeof sourceSchema>;
export const METADATA_RESERVE = 128 * 1024 ** 2, MAX_EVENTS = 8192, MAX_EVENT_BYTES = 8192;
export const requestSchema = z.strictObject({
  schema: z.literal("lfa-report-watch-request.v1"), watchId: z.string().uuid(),
  journal: path, logs: path, account: address, evmAccount: address, network: z.enum(["mainnet", "testnet"]),
  since: integer, until: integer, origin: clockSchema, everyMs: integer.min(1000).max(3600_000),
  collectorMs: integer.min(1).max(120_000), workerMs: integer.min(1).max(300_000), finalGraceMs: integer.min(1).max(300_000),
  maxAttempts: integer.min(2).max(2000), bundleMaxBytes: integer.min(16 << 20).max(1024 ** 3),
  maxRetainedBytes: integer.max(64 * 1024 ** 3), source: sourceSchema,
}).refine(r => r.since <= r.origin.utcMs && r.until >= r.since && r.until - r.since <= 7 * 86400_000 &&
  r.until - r.origin.utcMs <= 86400_000 && Math.ceil(Math.max(0, r.until - r.origin.utcMs) / r.everyMs) <= 5000 &&
  r.maxRetainedBytes >= METADATA_RESERVE + 2 * r.bundleMaxBytes);
export type WatchRequest = z.infer<typeof requestSchema>;
export type WatchOptions = Omit<WatchRequest, "schema" | "watchId" | "origin" | "source">;
const bundleSchema = z.strictObject({ bundleId: z.string().uuid(), manifestSha256: hash, outcome: z.enum(["complete", "attention", "error"]) });
export const payloadSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("missed"), firstSlot: integer, lastSlot: integer }),
  z.strictObject({ type: z.literal("attempt-start"), number: integer.min(1), slot: integer.nullable(), cutoff: integer, deadline: integer, source: sourceSchema }),
  z.strictObject({ type: z.literal("attempt-result"), number: integer.min(1), status: z.enum(["exited", "timeout", "interrupted", "spawn-error", "invalid-bundle", "source-changed", "recovered"]),
    exitCode: z.number().int().min(0).max(255).nullable(), bundle: bundleSchema.nullable(), retainedBytes: integer, recovered: z.boolean() }),
  z.strictObject({ type: z.literal("stopping"), reason: z.enum(["expiry", "signal", "capacity", "clock", "source"]), cutoff: integer, deadline: integer }),
  z.strictObject({ type: z.literal("closed") }),
]);
export type WatchPayload = z.infer<typeof payloadSchema>;
export const eventSchema = z.strictObject({
  schema: z.literal("lfa-report-watch-event.v1"), watchId: z.string().uuid(), seq: integer.min(1), previousSha256: hash.nullable(),
  clock: clockSchema, effectiveAt: integer, payload: payloadSchema, sha256: hash,
});
export type WatchEvent = z.infer<typeof eventSchema>;
export type AttemptStart = Extract<WatchPayload, { type: "attempt-start" }>;
export type AttemptResult = Extract<WatchPayload, { type: "attempt-result" }>;
export interface WatchState {
  nextSlot: number; missed: number; attempts: { start: AttemptStart; result?: AttemptResult }[];
  stopping?: Extract<WatchPayload, { type: "stopping" }>; closed: boolean;
  lastClock: WatchClock; effectiveAt: number; source: SourceFrame;
}
export function check(ok: unknown): asserts ok { if (!ok) throw new Error("report_watch_evidence_invalid"); }
export function eventHash(e: Omit<WatchEvent, "sha256">): string { return byteHash(jsonLine(e)); }
export function retained(r: WatchRequest, s: WatchState): number {
  return METADATA_RESERVE + s.attempts.reduce((n, a) => n + (a.result?.retainedBytes ?? r.bundleMaxBytes), 0);
}
export function active(s: WatchState) { return s.attempts.find(a => !a.result); }
export function scheduledSlots(r: WatchRequest, cutoff = r.until): number { return Math.max(0, Math.ceil((cutoff - r.origin.utcMs) / r.everyMs)); }
export function effective(r: WatchRequest, c: WatchClock): number {
  clockSchema.parse(c);
  check(c.bootId === r.origin.bootId && BigInt(c.monotonicNs) >= BigInt(r.origin.monotonicNs));
  const ms = Number(BigInt(r.origin.utcMs) + (BigInt(c.monotonicNs) - BigInt(r.origin.monotonicNs)) / 1_000_000n);
  check(Number.isSafeInteger(ms)); return Math.max(c.utcMs, ms);
}
export function observeTime(r: WatchRequest, s: Pick<WatchState, "lastClock" | "effectiveAt">, c: WatchClock) {
  clockSchema.parse(c);
  const broken = c.bootId !== r.origin.bootId || c.bootId !== s.lastClock.bootId ||
    BigInt(c.monotonicNs) < BigInt(s.lastClock.monotonicNs) || c.utcMs + 1000 < s.lastClock.utcMs;
  let at = Math.max(s.effectiveAt, c.utcMs);
  if (c.bootId === r.origin.bootId && BigInt(c.monotonicNs) >= BigInt(r.origin.monotonicNs)) at = Math.max(at, effective(r, c));
  return { at, broken };
}
export function replayWatch(request: unknown, input: readonly unknown[]): WatchState {
  const r = requestSchema.parse(request); check(input.length <= MAX_EVENTS);
  const s: WatchState = { nextSlot: 0, missed: 0, attempts: [], closed: false, lastClock: r.origin, effectiveAt: r.origin.utcMs, source: r.source };
  let previous: string | null = null;
  for (const [i, raw] of input.entries()) {
    const e = eventSchema.parse(raw), { sha256, ...body } = e;
    const time = observeTime(r, s, e.clock);
    check(e.seq === i + 1 && e.watchId === r.watchId && e.previousSha256 === previous && eventHash(body) === sha256 && !s.closed && e.effectiveAt === time.at);
    const p = e.payload;
    if (p.type === "missed") {
      check(!time.broken && !s.stopping && !active(s) && p.firstSlot === s.nextSlot && p.lastSlot >= p.firstSlot &&
        r.origin.utcMs + p.lastSlot * r.everyMs < r.until && r.origin.utcMs + p.lastSlot * r.everyMs <= e.effectiveAt);
      s.missed += p.lastSlot - p.firstSlot + 1; s.nextSlot = p.lastSlot + 1;
    } else if (p.type === "attempt-start") {
      check(!time.broken && !active(s) && p.number === s.attempts.length + 1 && p.number <= r.maxAttempts && p.cutoff >= r.since && p.cutoff <= r.until && p.cutoff <= e.clock.utcMs &&
        p.deadline > e.effectiveAt && p.deadline <= e.effectiveAt + r.workerMs && p.source.bytes >= s.source.bytes && p.source.dev === s.source.dev && p.source.ino === s.source.ino);
      if (p.slot === null) {
        check(s.stopping && p.cutoff === s.stopping.cutoff && p.deadline <= s.stopping.deadline && !s.attempts.some(a => a.start.slot === null));
      } else {
        check(!s.stopping && p.slot === s.nextSlot && p.cutoff === r.origin.utcMs + p.slot * r.everyMs && p.cutoff < r.until && p.deadline <= r.until &&
          p.number < r.maxAttempts && retained(r, s) + 2 * r.bundleMaxBytes <= r.maxRetainedBytes);
        s.nextSlot++;
      }
      check(retained(r, s) + r.bundleMaxBytes <= r.maxRetainedBytes);
      s.attempts.push({ start: p }); s.source = p.source;
    } else if (p.type === "attempt-result") {
      const a = active(s); check(a && a.start.number === p.number && p.retainedBytes <= r.bundleMaxBytes &&
        (p.recovered ? p.status === "recovered" || p.status === "interrupted" || p.status === "source-changed" || p.status === "invalid-bundle" : p.status !== "recovered") &&
        (p.bundle === null || ["exited", "recovered", "timeout", "interrupted"].includes(p.status)));
      a.result = p;
    } else if (p.type === "stopping") {
      check(!s.stopping && p.cutoff >= r.since && p.cutoff <= r.until && p.deadline >= p.cutoff &&
        p.deadline === (p.reason === "expiry" ? r.until : e.effectiveAt) + r.finalGraceMs &&
        (p.reason !== "expiry" || p.cutoff === r.until && e.effectiveAt >= r.until && s.nextSlot === scheduledSlots(r)) && (["expiry", "clock"].includes(p.reason) || p.cutoff <= e.clock.utcMs));
      s.stopping = p;
    } else {
      check(s.stopping && !active(s)); s.closed = true;
    }
    s.lastClock = e.clock; s.effectiveAt = e.effectiveAt; previous = sha256;
  }
  return s;
}
