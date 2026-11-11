/** Owned terminal IOC and fill observations. Read-only, private evidence; never settle or release a budget here. */
import { createHash, randomUUID } from "node:crypto";
import { formatUnits } from "viem";
import { z } from "zod";
import { actionKeySchema, configHash } from "../engine/types.ts";
import { isTerminalHlOrderStatus, type HlOrderKey } from "../exec/hl-keys.ts";
import { ownerSigned } from "../state/hl-identity.ts";
import { decimal, exact, positiveDecimal, unsigned } from "./hl-account-decode.ts";
import { hlOrderInfoReader, type HlInfoReadRecord } from "./hl-info-read.ts";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const policySchema = z.strictObject({ schemaVersion: z.literal(1), network: z.enum(["mainnet", "testnet"]),
  account: z.string().regex(/^0x[0-9a-fA-F]{40}$/), coin: z.enum(["BTC", "ETH"]), asset: count.max(1000), szDecimals: count.max(8),
  maxAcquisitionMs: count.min(1).max(30000), perReadTimeoutMs: count.min(1).max(30000), maxObservationAgeMs: count.min(1).max(60000),
  maxClockSkewMs: count.max(5000), maxPages: count.min(1).max(8), maxFills: count.min(1).max(10000),
  maxObservations: count.min(1).max(4096), maxRetainedBytes: count.min(1).max(32 * 1024 * 1024) });
export type HlOrderPolicy = z.infer<typeof policySchema>;
const orderSchema = z.object({ status: z.literal("order"), order: z.object({ status: z.string(), statusTimestamp: count,
  order: z.object({ coin: z.string(), cloid: z.string(), oid: count, side: z.enum(["A", "B"]), origSz: positiveDecimal, sz: unsigned,
    limitPx: positiveDecimal, timestamp: count, reduceOnly: z.boolean(), tif: z.literal("Ioc"), orderType: z.literal("Limit"),
    isTrigger: z.literal(false), triggerPx: unsigned, isPositionTpsl: z.literal(false), children: z.array(z.unknown()).max(0) }) }) });
const fillSchema = z.object({ coin: z.string(), oid: count, tid: count, cloid: z.string().optional(), side: z.enum(["A", "B"]),
  sz: positiveDecimal, px: positiveDecimal, time: count, hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), crossed: z.boolean(),
  fee: decimal.optional(), feeToken: z.string().max(32).optional(), builderFee: decimal.optional(), closedPnl: decimal.optional(),
  feeTrialEscrow: unsigned.optional(), twapId: count.nullable().optional(), liquidation: z.unknown().optional() });
type Terminal = z.infer<typeof orderSchema>["order"];
type Fill = z.infer<typeof fillSchema>;
export interface HlOrderObservation {
  schemaVersion: 1; kind: "hl-order-observation.v1"; sourceId: string; policySha256: string;
  network: "mainnet" | "testnet"; account: string; coin: string; key: HlOrderKey; keySha256: string;
  /** Exact private JSON preserves opaque signed action order across canonical artifact serialization. */
  keyJson: string; keyJsonSha256: string;
  /** Configured association tolerance, not a measured venue clock or an on-chain block timestamp. */
  window: { startTime: number; endTime: number; maxClockSkewMs: number };
  terminal: Terminal; terminalCoverage: "verified";
  quantityCoverage: "verified" | "incomplete"; feeCoverage: "verified-usdc" | "incomplete";
  terminalFilledSize: string; matchedSize: string; fills: Fill[];
  /** Fee includes builderFee already. Rebates/PnL never reduce gross positive cost. */
  feeTotals: null | { netUsdc: string; grossPositiveUsdc: string; rebateUsdc: string };
  vwap: string | null; reads: HlInfoReadRecord[];
  startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string; notAfterMonotonicNs: string; sha256: string;
}
const check = (x: unknown): void => { if (!x) throw Error("hl-order-source:unavailable"); };
const freeze = <T>(x: T): T => { if (x && typeof x === "object") { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
const validTime = (t: number) => Number.isSafeInteger(t) && t >= 0;
const dec = (n: bigint) => formatUnits(n, 30);
const branded = new WeakSet<object>();
export function assertHlOrderSource(value: HlOrderSource): void { check(branded.has(value) && Object.getPrototypeOf(value) === HlOrderSource.prototype); }

export class HlOrderSource {
  readonly policy: Readonly<HlOrderPolicy>;
  readonly #id = randomUUID(); readonly #dispatch: typeof fetch; readonly #now: () => number;
  readonly #observations = new Map<string, { observation: Readonly<HlOrderObservation>; bytes: number }>();
  #bytes = 0; #busy = false;
  constructor(policy: HlOrderPolicy, options: { dispatch?: typeof fetch; now?: () => number } = {}) {
    try { this.policy = freeze(policySchema.parse(structuredClone(policy))); check(this.policy.perReadTimeoutMs <= this.policy.maxAcquisitionMs);
      this.#dispatch = (options.dispatch ?? fetch).bind(undefined); this.#now = options.now?.bind(options) ?? Date.now;
      branded.add(this); Object.freeze(this);
    } catch { throw Error("hl-order-source:invalid-policy"); }
  }
  async observe(key: HlOrderKey, input: { notAfterUtcMs: number; signal?: AbortSignal; acknowledgedOid?: number }): Promise<Readonly<HlOrderObservation>> {
    if (this.#busy) throw Error("hl-order-source:unavailable"); this.#busy = true;
    try { return await this.#acquire(key, input); } catch { throw Error("hl-order-source:unavailable"); } finally { this.#busy = false; }
  }
  /** Identity and full content must come from this live instance, still within its original acquisition deadline. */
  resolve(value: HlOrderObservation): Readonly<HlOrderObservation> {
    try { const o = this.#observations.get(value.sha256)?.observation;
      check(o && o.sourceId === this.#id && configHash(o) === configHash(value)); this.#current(o!); return o!;
    } catch { throw Error("hl-order-source:reference-unavailable"); }
  }
  #current(o: Readonly<HlOrderObservation>): void {
    const now = this.#now(), mono = process.hrtime.bigint();
    check(validTime(now) && now >= o.completedAtUtcMs && now < o.notAfterUtcMs && mono >= BigInt(o.completedAtMonotonicNs) && mono < BigInt(o.notAfterMonotonicNs));
  }
  async #acquire(inputKey: HlOrderKey, input: { notAfterUtcMs: number; signal?: AbortSignal; acknowledgedOid?: number }): Promise<Readonly<HlOrderObservation>> {
    const p = this.policy, key = freeze(actionKeySchema.parse(structuredClone(inputKey))), expiry = input.notAfterUtcMs, signal = input.signal, acknowledgedOid = input.acknowledgedOid;
    const start = this.#now(), mono = process.hrtime.bigint();
    check(key.kind === "hlOrder" && key.signed && validTime(start) && validTime(expiry) && expiry > start &&
      (!signal || signal instanceof AbortSignal) && !signal?.aborted && (acknowledgedOid === undefined || validTime(acknowledgedOid)));
    if (key.kind !== "hlOrder" || !key.signed) throw Error();
    for (const [h, x] of this.#observations) if (start >= x.observation.notAfterUtcMs || mono >= BigInt(x.observation.notAfterMonotonicNs)) { this.#observations.delete(h); this.#bytes -= x.bytes; }
    check(this.#observations.size < p.maxObservations);
    const until = Math.min(expiry, start + p.maxAcquisitionMs, start + p.maxObservationAgeMs), controller = new AbortController();
    let done = false, latest = start; const abort = () => controller.abort();
    const current = () => { const at = this.#now(), elapsed = process.hrtime.bigint() - mono;
      check(!done && !controller.signal.aborted && validTime(at) && at >= latest && at < until && elapsed >= 0n && elapsed < BigInt(until - start) * 1000000n); latest = at; };
    const timer = setTimeout(abort, until - start), aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("hl-order-source:unavailable")), { once: true }));
    void aborted.catch(() => {}); signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) abort(); current();
      return await Promise.race([(async () => {
        check(await ownerSigned(key, { network: p.network, account: p.account.toLowerCase() as `0x${string}`, signer: p.account.toLowerCase() as `0x${string}` })); current();
        const signed = key.signed!, action = (signed.action.orders as { a: number; p: string }[])[0]!;
        check(action.a === p.asset && signed.nonce > 0 && signed.nonce <= key.expiresAfter && key.expiresAfter - signed.nonce <= 60000 &&
          signed.nonce <= start + p.maxClockSkewMs && exact(positiveDecimal.parse(key.size)) % 10n ** BigInt(30 - p.szDecimals) === 0n);
        const limit = exact(positiveDecimal.parse(action.p)), from = Math.max(0, signed.nonce - p.maxClockSkewMs), to = Math.min(key.expiresAfter + p.maxClockSkewMs, start + p.maxClockSkewMs);
        check(validTime(to) && to >= from);
        const source = hlOrderInfoReader({ network: p.network, user: p.account, cloid: key.cloid, maxPages: p.maxPages,
          signal: controller.signal, now: this.#now, current, perReadTimeoutMs: p.perReadTimeoutMs, dispatch: this.#dispatch });
        const terminal = (raw: unknown): Terminal => {
          const t = orderSchema.parse(raw).order, o = t.order;
          check(isTerminalHlOrderStatus(t.status) && o.coin === p.coin && o.cloid.toLowerCase() === key.cloid.toLowerCase() &&
            o.side === (key.side === "sell" ? "A" : "B") && o.reduceOnly === key.reduceOnly && exact(o.origSz) === exact(key.size) && exact(o.sz) <= exact(o.origSz) &&
            exact(o.sz) % 10n ** BigInt(30 - p.szDecimals) === 0n && exact(o.limitPx) === limit && exact(o.triggerPx) === 0n &&
            o.timestamp >= from && o.timestamp <= to && t.statusTimestamp >= o.timestamp && t.statusTimestamp <= to &&
            (acknowledgedOid === undefined || acknowledgedOid === o.oid));
          return t;
        };
        const first = terminal(await source.status()); current();
        const expected = exact(first.order.origSz) - exact(first.order.sz), fills = new Map<string, Fill>();
        let cursor = from, total = 0n, rows = 0;
        for (let page = 0; page < p.maxPages; page++) {
          const batch = await source.fills(cursor, to); current(); check(Array.isArray(batch) && batch.length <= 2000); if (!Array.isArray(batch)) throw Error();
          let last = cursor; const before = fills.size;
          for (const raw of batch) {
            check(raw && typeof raw === "object" && !Array.isArray(raw) && validTime(raw.time) && raw.time >= cursor && raw.time <= to && validTime(raw.oid));
            last = Math.max(last, raw.time); check(++rows <= p.maxFills);
            if (raw.oid !== first.order.oid) continue;
            const f = fillSchema.parse(raw);
            check(f.coin === p.coin && f.side === first.order.side && (f.cloid === undefined || f.cloid.toLowerCase() === key.cloid.toLowerCase()) &&
              f.time >= first.order.timestamp && f.time <= first.statusTimestamp && (f.twapId === undefined || f.twapId === null) && f.liquidation === undefined &&
              (f.feeTrialEscrow === undefined || exact(f.feeTrialEscrow) === 0n) && exact(f.sz) % 10n ** BigInt(30 - p.szDecimals) === 0n &&
              (key.side === "sell" ? exact(f.px) >= limit : exact(f.px) <= limit));
            const id = `${f.oid}:${f.tid}`, old = fills.get(id); if (old) { check(configHash(old) === configHash(f)); continue; }
            fills.set(id, f); total += exact(f.sz); check(total <= expected);
          }
          // Equality is order-specific coverage, not proof that the API exposes the account's full history.
          if (total === expected || batch.length === 0 || last <= cursor && fills.size === before) break;
          cursor = last; // Inclusive: never skip unseen fills at a boundary millisecond.
        }
        const last = terminal(await source.status()); current(); check(configHash(first) === configHash(last));
        const matched = [...fills.values()].sort((a, b) => a.time - b.time || a.tid - b.tid), complete = total === expected;
        const fees = complete && matched.every(f => f.fee !== undefined && f.feeToken === "USDC");
        const net = matched.reduce((n, f) => n + (f.fee === undefined ? 0n : exact(f.fee)), 0n);
        const positive = matched.reduce((n, f) => n + (f.fee !== undefined && exact(f.fee) > 0n ? exact(f.fee) : 0n), 0n);
        const keyJson = JSON.stringify(key);
        const body: Omit<HlOrderObservation, "sha256"> = { schemaVersion: 1, kind: "hl-order-observation.v1", sourceId: this.#id, policySha256: configHash(p),
          network: p.network, account: p.account, coin: p.coin, key, keySha256: configHash(key), keyJson, keyJsonSha256: createHash("sha256").update(keyJson).digest("hex"),
          window: { startTime: from, endTime: to, maxClockSkewMs: p.maxClockSkewMs },
          terminal: first, terminalCoverage: "verified", quantityCoverage: complete ? "verified" : "incomplete", feeCoverage: fees ? "verified-usdc" : "incomplete",
          terminalFilledSize: dec(expected), matchedSize: dec(total), fills: matched,
          feeTotals: fees ? { netUsdc: dec(net), grossPositiveUsdc: dec(positive), rebateUsdc: dec(positive - net) } : null,
          vwap: complete && total > 0n ? dec(matched.reduce((n, f) => n + exact(f.px) * exact(f.sz), 0n) / total) : null,
          reads: source.records, startedAtUtcMs: start, completedAtUtcMs: this.#now(), notAfterUtcMs: until,
          startedAtMonotonicNs: String(mono), completedAtMonotonicNs: String(process.hrtime.bigint()), notAfterMonotonicNs: String(mono + BigInt(until - start) * 1000000n) };
        const observation = freeze({ ...body, sha256: configHash(body) }), bytes = Buffer.byteLength(JSON.stringify(observation)); current(); this.#current(observation);
        check(this.#bytes + bytes <= p.maxRetainedBytes); this.#observations.set(observation.sha256, { observation, bytes }); this.#bytes += bytes; return observation;
      })(), aborted]);
    } finally { done = true; clearTimeout(timer); abort(); signal?.removeEventListener("abort", abort); }
  }
}
Object.freeze(HlOrderSource.prototype);
