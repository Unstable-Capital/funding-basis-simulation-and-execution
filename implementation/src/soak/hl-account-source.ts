/** Owned original/readback account facts. Does not sign, submit, settle a key, reserve funds or issue permits. */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { configHash } from "../engine/types.ts";
import type { HlReading } from "../exec/snapshot.ts";
import { decodeHlFacts, exact, validateHlFacts, type HlAccountFacts } from "./hl-account-decode.ts";
import { hlInfoReader, type HlInfoMethod, type HlInfoReadRecord } from "./hl-info-read.ts";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const schema = z.strictObject({ schemaVersion: z.literal(1), network: z.enum(["mainnet", "testnet"]),
  account: z.string().regex(/^0x[0-9a-fA-F]{40}$/), coin: z.enum(["BTC", "ETH"]), asset: count.max(1000), szDecimals: count.max(8),
  maxAcquisitionMs: count.min(1).max(30000), perReadTimeoutMs: count.min(1).max(30000), maxObservationAgeMs: count.min(1).max(60000),
  maxServerSkewMs: count.max(5000), maxObservations: count.min(1).max(4096), maxRetainedBytes: count.min(1).max(32 * 1024 * 1024) });
export type HlAccountPolicy = z.infer<typeof schema>;
/** Shared validation for sources using this exact supported account profile. */
export function validateHlAccountPolicy(value: unknown): Readonly<HlAccountPolicy> {
  const policy = freeze(schema.parse(structuredClone(value)));
  check(policy.perReadTimeoutMs <= policy.maxAcquisitionMs); return policy;
}
export interface HlAccountObservation {
  schemaVersion: 1; kind: "hl-account-observation.v1"; sourceId: string; policySha256: string;
  network: "mainnet" | "testnet"; account: string; coin: string; asset: number; dex: "";
  requestedNotAfterUtcMs: number; startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string; notAfterMonotonicNs: string;
  reads: HlInfoReadRecord[]; facts: HlAccountFacts;
  /** Original normalized reading, not a splice with the closing structural check; source ref is added after hashing. */
  reading: HlReading;
  sha256: string;
}

/** The same deterministic normalization is used for live reads and retained evidence. */
function accountReading(facts: HlAccountFacts, p: { coin: string; asset: number; szDecimals: number }, started: number,
  acquisition: NonNullable<HlReading["acquisition"]>): HlReading {
  const x = facts.initial.assetPositions[0]?.position, setting = x?.leverage ?? facts.active.leverage;
  const usdc = facts.spot.balances.find(b => b.coin === "USDC");
  const freeSpot = usdc ? Number(exact(usdc.total) - exact(usdc.hold)) / 1e30 : 0;
  return { at: started, acquisition,
    market: { coin: p.coin, asset: p.asset, szDecimals: p.szDecimals, maxLeverage: facts.asset.maxLeverage,
      mid: Number(facts.context.midPx ?? facts.context.markPx), mark: Number(facts.context.markPx), fundingRateHourly: Number(facts.context.funding) },
    state: { clearinghouseUtcMs: facts.initial.time, leverage: { type: setting.type, value: setting.value }, position: x ? { size: Number(x.szi), entryPrice: Number(x.entryPx),
      rawMargin: x.leverage.type === "isolated" ? Number(x.leverage.rawUsd) : Number(x.marginUsed), margin: Number(x.marginUsed), liquidationPrice: x.liquidationPx === null ? null : Number(x.liquidationPx) } : null,
      account: { abstraction: facts.abstraction, perpEquity: Number(facts.initial.marginSummary.accountValue), withdrawable: Number(facts.initial.withdrawable), spotUsdc: freeSpot,
        positions: x ? [{ coin: x.coin, size: Number(x.szi), entryPrice: Number(x.entryPx), liquidationPrice: x.liquidationPx === null ? null : Number(x.liquidationPx),
    marginUsed: Number(x.marginUsed), fundingSinceOpen: Number(x.cumFunding.sinceOpen), leverage: { type: x.leverage.type, value: x.leverage.value } }] : [] } } };
}

/** Historical validation checks internal coherence without applying a new live deadline. */
export function validateRetainedHlAccount(o: HlAccountObservation, p: Readonly<HlAccountPolicy>): void {
  const { sha256, ...body } = o;
  check(o.schemaVersion === 1 && o.kind === "hl-account-observation.v1" && sha256 === configHash(body) &&
    o.policySha256 === configHash(p) && o.network === p.network && o.account.toLowerCase() === p.account.toLowerCase() &&
    o.coin === p.coin && o.asset === p.asset && o.dex === "" && typeof o.sourceId === "string" && o.sourceId.length > 0);
  const facts = validateHlFacts(o.facts, p);
  check(configHash(facts) === configHash(o.facts));
  check([o.requestedNotAfterUtcMs, o.startedAtUtcMs, o.completedAtUtcMs, o.notAfterUtcMs].every(validTime) &&
    o.startedAtUtcMs <= o.completedAtUtcMs && o.completedAtUtcMs < o.notAfterUtcMs && o.notAfterUtcMs <= o.requestedNotAfterUtcMs &&
    o.notAfterUtcMs - o.startedAtUtcMs <= Math.min(p.maxAcquisitionMs, p.maxObservationAgeMs));
  check([o.startedAtMonotonicNs, o.completedAtMonotonicNs, o.notAfterMonotonicNs].every(n => typeof n === "string" && /^(0|[1-9][0-9]{0,29})$/.test(n)));
  for (const state of [facts.initial, facts.closing]) check(state.time <= o.completedAtUtcMs + p.maxServerSkewMs &&
    o.notAfterUtcMs <= state.time + p.maxObservationAgeMs - p.maxServerSkewMs);
  const start = BigInt(o.startedAtMonotonicNs), end = BigInt(o.completedAtMonotonicNs), until = BigInt(o.notAfterMonotonicNs);
  check(start <= end && end < until && until === start + BigInt(o.notAfterUtcMs - o.startedAtUtcMs) * 1000000n);
  const acquisition = { clockId: o.sourceId, startedAtUtcMs: o.startedAtUtcMs, completedAtUtcMs: o.completedAtUtcMs,
    startedAtMonotonicNs: o.startedAtMonotonicNs, completedAtMonotonicNs: o.completedAtMonotonicNs };
  const expected = accountReading(facts, p, o.startedAtUtcMs, acquisition);
  // Earlier v1 observations hashed the original account projection without its venue timestamp.
  // Validate their exact original representation. Never add a timestamp to legacy evidence.
  if (!Object.hasOwn(o.reading.state, "clearinghouseUtcMs")) delete expected.state.clearinghouseUtcMs;
  check(configHash(o.reading) === configHash(expected));
}
const check = (x: unknown): void => { if (!x) throw Error("hl-source:observation-unavailable"); };
const freeze = <T>(x: T): T => { if (x && typeof x === "object") { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
const validTime = (t: number) => Number.isSafeInteger(t) && t >= 0;
const branded = new WeakSet<object>();
export function assertHlAccountSource(value: HlAccountSource): void { check(branded.has(value) && Object.getPrototypeOf(value) === HlAccountSource.prototype); }

export class HlAccountSource {
  readonly policy: Readonly<HlAccountPolicy>;
  readonly #dispatch: typeof fetch;
  readonly #now: () => number;
  readonly #id = randomUUID();
  readonly #observations = new Map<string, { observation: Readonly<HlAccountObservation>; bytes: number }>();
  #retainedBytes = 0;
  #busy = false;
  constructor(policy: HlAccountPolicy, options: { dispatch?: typeof fetch; now?: () => number } = {}) {
    try { this.policy = validateHlAccountPolicy(policy);
      this.#dispatch = (options.dispatch ?? globalThis.fetch).bind(undefined); this.#now = options.now?.bind(options) ?? Date.now;
      branded.add(this); Object.freeze(this);
    } catch { throw Error("hl-source:invalid-policy"); }
  }
  async observe(input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<HlAccountObservation>> {
    if (this.#busy) throw Error("hl-source:observation-unavailable"); this.#busy = true;
    try { return await this.#acquire(input); } catch { throw Error("hl-source:observation-unavailable"); } finally { this.#busy = false; }
  }
  async read(coin: string, input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<HlReading> {
    check(coin === this.policy.coin);
    const observation = await this.observe(input);
    const reading = freeze({ ...structuredClone(observation.reading), source: { kind: "hl-account-source.v1" as const,
      sourceId: this.#id, policySha256: observation.policySha256, observationSha256: observation.sha256 } });
    this.#current(observation); return reading;
  }
  /** An arbitrary matching digest is insufficient: the exact reading must have been produced by this instance. */
  resolve(reading: HlReading): Readonly<HlAccountObservation> {
    try {
      const r = structuredClone(reading), ref = r.source; check(ref && ref.kind === "hl-account-source.v1" && ref.sourceId === this.#id && ref.policySha256 === configHash(this.policy));
      const observation = this.#observations.get(ref!.observationSha256)?.observation; check(observation); this.#current(observation!);
      delete r.source; check(configHash(r) === configHash(observation!.reading));
      this.#current(observation!);
      return observation!;
    } catch { throw Error("hl-source:reference-unavailable"); }
  }
  #current(o: Readonly<HlAccountObservation>): void {
    const utc = this.#now(), mono = process.hrtime.bigint();
    check(validTime(utc) && utc >= o.completedAtUtcMs && utc < o.notAfterUtcMs && mono >= BigInt(o.completedAtMonotonicNs) && mono < BigInt(o.notAfterMonotonicNs));
  }
  async #acquire(input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<HlAccountObservation>> {
    const expiry = input.notAfterUtcMs, external = input.signal, p = this.policy;
    const started = this.#now(), mono = process.hrtime.bigint();
    check(validTime(started) && validTime(expiry) && expiry > started && (!external || external instanceof AbortSignal) && !external?.aborted);
    for (const [key, item] of this.#observations) if (started >= item.observation.notAfterUtcMs || mono >= BigInt(item.observation.notAfterMonotonicNs)) {
      this.#observations.delete(key); this.#retainedBytes -= item.bytes;
    }
    check(this.#observations.size < p.maxObservations);
    let until = Math.min(expiry, started + p.maxAcquisitionMs, started + p.maxObservationAgeMs), done = false, latestUtc = started;
    const controller = new AbortController(), abort = () => controller.abort();
    const current = () => { const utc = this.#now(), elapsed = process.hrtime.bigint() - mono;
      check(!done && !controller.signal.aborted && validTime(utc) && utc >= latestUtc && utc < until && elapsed >= 0n && elapsed < BigInt(until - started) * 1000000n); latestUtc = utc; };
    const timer = setTimeout(abort, until - started);
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("hl-source:observation-unavailable")), { once: true }));
    void aborted.catch(() => {}); external?.addEventListener("abort", abort, { once: true });
    try {
      if (external?.aborted) abort(); current();
      const source = hlInfoReader({ network: p.network, user: p.account, coin: p.coin, signal: controller.signal,
        now: this.#now, current, perReadTimeoutMs: p.perReadTimeoutMs, dispatch: this.#dispatch });
      const acquire = async () => {
        const methods: HlInfoMethod[] = ["userRole", "userAbstraction", "clearinghouseState", "spotClearinghouseState", "activeAssetData", "metaAndAssetCtxs", "userFees", "frontendOpenOrders"];
        const values = await Promise.all(methods.map(method => source.read(method))); current();
        const raw = Object.fromEntries(methods.map((method, i) => [method, values[i]]));
        raw.closingClearinghouseState = await source.read("clearinghouseState"); current();
        const facts = decodeHlFacts(raw, p); current();
        for (const state of [facts.initial, facts.closing]) {
          // Only CH responses carry this timestamp. It does not date fees, spot state or the market contexts.
          check(state.time <= this.#now() + p.maxServerSkewMs);
          until = Math.min(until, state.time + p.maxObservationAgeMs - p.maxServerSkewMs); current();
        }
        const completed = this.#now(), end = process.hrtime.bigint(), acquisition = { clockId: this.#id, startedAtUtcMs: started, completedAtUtcMs: completed,
          startedAtMonotonicNs: String(mono), completedAtMonotonicNs: String(end) };
        const reading = accountReading(facts, p, started, acquisition);
        const body: Omit<HlAccountObservation, "sha256"> = { schemaVersion: 1, kind: "hl-account-observation.v1", sourceId: this.#id, policySha256: configHash(p), network: p.network,
          account: p.account, coin: p.coin, asset: p.asset, dex: "", requestedNotAfterUtcMs: expiry, startedAtUtcMs: started, completedAtUtcMs: completed,
          startedAtMonotonicNs: String(mono), completedAtMonotonicNs: String(end), notAfterUtcMs: until, notAfterMonotonicNs: String(mono + BigInt(until - started) * 1000000n),
          reads: source.records.sort((a, b) => a.ordinal - b.ordinal), facts, reading };
        const observation = freeze({ ...body, sha256: configHash(body) }), bytes = Buffer.byteLength(JSON.stringify(observation)); current(); this.#current(observation);
        check(source.records.length === 9 && this.#retainedBytes + bytes <= p.maxRetainedBytes);
        this.#observations.set(observation.sha256, { observation, bytes }); this.#retainedBytes += bytes; return observation;
      };
      return await Promise.race([acquire(), aborted]);
    } finally { done = true; clearTimeout(timer); abort(); external?.removeEventListener("abort", abort); }
  }
}
Object.freeze(HlAccountSource.prototype);
