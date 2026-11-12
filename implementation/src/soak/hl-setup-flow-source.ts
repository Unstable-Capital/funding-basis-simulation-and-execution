/** Current empty-flow evidence. Original setup/ACK/frontier ownership is a separate registrar responsibility. */
import { randomUUID } from "node:crypto";
import { actionKeySchema, configHash, type ActionKey } from "../engine/types.ts";
import { decimal, exact } from "./hl-account-decode.ts";
import { validateHlAccountPolicy, validateRetainedHlAccount, type HlAccountObservation, type HlAccountPolicy } from "./hl-account-source.ts";
import { hlSetupFlowInfoReader, type HlInfoReadRecord } from "./hl-info-read.ts";
import { hlSetupEffectMatches } from "./hl-setup-effects.ts";
import { byteHash } from "./finite-storage-io.ts";
import { assertCurrentProcessIdentity, currentProcessIdentity } from "./process-identity.ts";
import type { ProcessIdentity } from "./types.ts";

type SetupKey = Extract<ActionKey, { kind: "hlMargin" | "hlLeverage" }>;
export interface SetupFlowInputs { before: HlAccountObservation; after: HlAccountObservation; key: SetupKey }
type RawRead = HlInfoReadRecord & { requestJson: string; responseText: string };
export interface HlSetupFlowObservation {
  schemaVersion: 1; kind: "hl-setup-empty-flow.v1"; authority: false; sourceId: string; policySha256: string;
  network: "mainnet" | "testnet"; account: string; beforeSha256: string; afterSha256: string; keySha256: string;
  process: ProcessIdentity; since: number; requestedNotAfterUtcMs: number;
  startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string; notAfterMonotonicNs: string;
  reads: RawRead[]; cashDelta30: string; cumulativeFundingDelta30: string; residual30: "0"; sha256: string;
}
const check = (ok: unknown): void => { if (!ok) throw Error("hl-setup-flow: unavailable"); };
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { for (const x of Object.values(v)) freeze(x); Object.freeze(v); } return v; };
const validTime = (n: number) => Number.isSafeInteger(n) && n >= 0;
const ns = (v: string) => { check(typeof v === "string" && /^(0|[1-9][0-9]{0,29})$/.test(v)); return BigInt(v); };
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const minNs = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);
function keyOf(value: SetupKey, policy: Readonly<HlAccountPolicy>): SetupKey {
  const key = actionKeySchema.parse(structuredClone(value)); check(key.kind === "hlMargin" || key.kind === "hlLeverage");
  if (key.kind !== "hlMargin" && key.kind !== "hlLeverage") throw Error("hl-setup-flow: unavailable");
  const s = key.signed, a = s.action; check(s.expiresAfter > s.nonce && a.asset === policy.asset);
  if (key.kind === "hlMargin") {
    check(Object.keys(a).sort().join(",") === "asset,isBuy,ntli,type" && a.type === "updateIsolatedMargin" && a.isBuy === false && Number.isSafeInteger(a.ntli) &&
      decimal.safeParse(String(key.usd)).success && exact(String(key.usd)) === BigInt(a.ntli as number) * 10n ** 24n);
  } else check(Object.keys(a).sort().join(",") === "asset,isCross,leverage,type" && a.type === "updateLeverage" && a.isCross === false && a.leverage === key.leverage);
  return key;
}
/** Exact cash conservation is necessary but not sufficient: original ownership and empty actual flow reads are also required. */
export function setupZeroCashResidual(input: SetupFlowInputs, policy: Readonly<HlAccountPolicy>) {
  const p = validateHlAccountPolicy(policy), b = input.before, a = input.after, key = keyOf(input.key, p);
  validateRetainedHlAccount(b, p); validateRetainedHlAccount(a, p);
  check(b.completedAtUtcMs <= a.startedAtUtcMs && ns(b.completedAtMonotonicNs) <= ns(a.startedAtMonotonicNs) &&
    hlSetupEffectMatches(b, a, key, { requireTransition: true }));
  const counters = ["allTime", "sinceOpen", "sinceChange"] as const;
  for (const o of [b, a]) {
    const initial = o.facts.initial.assetPositions[0]?.position, closing = o.facts.closing.assetPositions[0]?.position;
    check(!!initial === !!closing);
    if (initial && closing) check(counters.every(k => exact(initial.cumFunding[k]) === exact(closing.cumFunding[k])));
  }
  const cash = (o: HlAccountObservation) => { const position = o.facts.initial.assetPositions[0]?.position;
    check(!position || position.leverage.type === "isolated"); return exact(o.facts.initial.crossMarginSummary.totalRawUsd) +
      (position?.leverage.type === "isolated" ? exact(position.leverage.rawUsd) : 0n); };
  const funding = (o: HlAccountObservation) => o.facts.initial.assetPositions[0]?.position.cumFunding.sinceOpen ?? "0";
  const cashDelta = cash(a) - cash(b), fundingDelta = exact(funding(a)) - exact(funding(b)); check(cashDelta + fundingDelta === 0n);
  return { cashDelta30: String(cashDelta), cumulativeFundingDelta30: String(fundingDelta), residual30: "0" as const };
}
export const setupFlowSince = (before: HlAccountObservation, p: Readonly<HlAccountPolicy>) =>
  Math.max(0, Math.min(before.facts.initial.time, before.facts.closing.time, before.startedAtUtcMs) - p.maxServerSkewMs);

/** Pure offline coherence only; indexed artifact/ACK/all-attempt ownership must be established by the consumer. */
export function validateRetainedHlSetupFlow(o: HlSetupFlowObservation, input: SetupFlowInputs, policy: Readonly<HlAccountPolicy>): void {
  const p = validateHlAccountPolicy(policy), { before: b, after: a } = input, key = keyOf(input.key, p), residual = setupZeroCashResidual(input, p);
  const { sha256, ...body } = o;
  check(o.schemaVersion === 1 && o.kind === "hl-setup-empty-flow.v1" && o.authority === false && sha256 === configHash(body) && uuid(o.sourceId) &&
    o.policySha256 === configHash(p) && o.network === p.network && o.account === p.account && o.beforeSha256 === b.sha256 && o.afterSha256 === a.sha256 && o.keySha256 === configHash(key) &&
    o.since === setupFlowSince(b, p) && validTime(o.since) && o.since <= b.startedAtUtcMs && o.since <= b.facts.initial.time && o.since <= b.facts.closing.time &&
    o.cashDelta30 === residual.cashDelta30 && o.cumulativeFundingDelta30 === residual.cumulativeFundingDelta30 && o.residual30 === "0");
  check(Object.keys(o.process).sort().join(",") === "bootId,pid,processRunId,startIdentity" && validTime(o.process.pid) && o.process.pid > 0 && /^(0|[1-9][0-9]*)$/.test(o.process.startIdentity) && uuid(o.process.bootId) && uuid(o.process.processRunId));
  check([o.startedAtUtcMs, o.completedAtUtcMs, o.notAfterUtcMs, o.requestedNotAfterUtcMs].every(validTime) &&
    o.startedAtUtcMs >= a.completedAtUtcMs && o.completedAtUtcMs >= o.startedAtUtcMs && o.completedAtUtcMs < o.notAfterUtcMs &&
    o.notAfterUtcMs === Math.min(o.requestedNotAfterUtcMs, b.notAfterUtcMs, a.notAfterUtcMs, o.startedAtUtcMs + p.maxAcquisitionMs));
  const start = ns(o.startedAtMonotonicNs), end = ns(o.completedAtMonotonicNs), until = ns(o.notAfterMonotonicNs);
  check(start >= ns(a.completedAtMonotonicNs) && end >= start && end < until && until === minNs(ns(b.notAfterMonotonicNs), ns(a.notAfterMonotonicNs), start + BigInt(o.notAfterUtcMs - o.startedAtUtcMs) * 1000000n));
  const requests = [{ type: "userNonFundingLedgerUpdates", user: p.account, startTime: o.since },
    { type: "userFillsByTime", user: p.account, startTime: o.since, aggregateByTime: false }];
  check(Array.isArray(o.reads) && o.reads.length === 2);
  let total = 0;
  for (let i = 0; i < 2; i++) {
    const r = o.reads[i]!, request = requests[i]!;
    check(r.ordinal === i && r.method === request.type && r.requestJson === JSON.stringify(request) && r.requestSha256 === configHash(request) &&
      typeof r.responseText === "string" && Buffer.byteLength(r.responseText) === r.responseBytes && r.responseBytes > 0 && r.responseBytes <= 2 << 20 && byteHash(r.responseText) === r.responseSha256);
    total += r.responseBytes; const rows = JSON.parse(r.responseText); check(Array.isArray(rows) && rows.length === 0);
    check(validTime(r.startedAtUtcMs) && validTime(r.completedAtUtcMs) && r.startedAtUtcMs >= o.startedAtUtcMs && r.completedAtUtcMs >= r.startedAtUtcMs &&
      r.completedAtUtcMs <= o.completedAtUtcMs && r.completedAtUtcMs - r.startedAtUtcMs < p.perReadTimeoutMs &&
      ns(r.startedAtMonotonicNs) >= start && ns(r.completedAtMonotonicNs) >= ns(r.startedAtMonotonicNs) && ns(r.completedAtMonotonicNs) <= end &&
      ns(r.completedAtMonotonicNs) - ns(r.startedAtMonotonicNs) < BigInt(p.perReadTimeoutMs) * 1000000n);
  }
  check(total <= 4 << 20);
}
const branded = new WeakSet<object>();
export function assertHlSetupFlowSource(source: HlSetupFlowSource): void { check(branded.has(source) && Object.getPrototypeOf(source) === HlSetupFlowSource.prototype); }

export class HlSetupFlowSource {
  readonly policy: Readonly<HlAccountPolicy>; readonly #dispatch: typeof fetch; readonly #id = randomUUID();
  readonly #observations = new Map<Readonly<HlSetupFlowObservation>, number>(); #retained = 0; #busy = false;
  constructor(policy: HlAccountPolicy, options: { dispatch?: typeof fetch } = {}) {
    try { this.policy = validateHlAccountPolicy(policy); this.#dispatch = (options.dispatch ?? fetch).bind(undefined); Object.freeze(this); branded.add(this); }
    catch { throw Error("hl-setup-flow: unavailable"); }
  }
  resolve(observation: Readonly<HlSetupFlowObservation>): Readonly<HlSetupFlowObservation> {
    try { check(this.#observations.has(observation)); assertCurrentProcessIdentity(observation.process);
      const utc = Date.now(), hr = process.hrtime.bigint(); check(validTime(utc) && utc >= observation.completedAtUtcMs && utc < observation.notAfterUtcMs &&
        hr >= ns(observation.completedAtMonotonicNs) && hr < ns(observation.notAfterMonotonicNs)); return observation;
    } catch { throw Error("hl-setup-flow: unavailable"); }
  }
  async observe(input: SetupFlowInputs & { notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<HlSetupFlowObservation>> {
    check(!this.#busy); this.#busy = true;
    let timer: ReturnType<typeof setTimeout> | undefined, external: AbortSignal | undefined, abort!: () => void;
    const controller = new AbortController(); let done = false;
    try {
      external = input.signal; const requested = input.notAfterUtcMs, p = this.policy;
      const captured = freeze(structuredClone({ before: input.before, after: input.after, key: input.key })), { before, after } = captured;
      const residual = setupZeroCashResidual(captured, p), processIdentity = freeze(currentProcessIdentity()), since = setupFlowSince(before, p);
      const start = Date.now(), hr = process.hrtime.bigint(), until = Math.min(requested, before.notAfterUtcMs, after.notAfterUtcMs, start + p.maxAcquisitionMs);
      check(validTime(start) && validTime(requested) && validTime(until) && start >= after.completedAtUtcMs && until > start && (!external || external instanceof AbortSignal) && !external?.aborted);
      const hrUntil = minNs(ns(before.notAfterMonotonicNs), ns(after.notAfterMonotonicNs), hr + BigInt(until - start) * 1000000n);
      check(hr >= ns(after.completedAtMonotonicNs) && hrUntil > hr);
      for (const [value, bytes] of this.#observations) if (value.notAfterUtcMs <= start || ns(value.notAfterMonotonicNs) <= hr) { this.#observations.delete(value); this.#retained -= bytes; }
      check(this.#observations.size < p.maxObservations);
      abort = () => controller.abort(); let lastUtc = start, lastHr = hr;
      const current = () => { const time = () => { const utc = Date.now(), h = process.hrtime.bigint();
        check(!done && !controller.signal.aborted && !external?.aborted && validTime(utc) && utc >= lastUtc && utc < until && h >= lastHr && h < hrUntil); lastUtc = utc; lastHr = h; };
        time(); assertCurrentProcessIdentity(processIdentity); time(); };
      current(); const remaining = Math.min(until - Date.now(), Number(hrUntil - process.hrtime.bigint()) / 1000000); check(remaining >= 1);
      timer = setTimeout(abort, Math.floor(remaining)); external?.addEventListener("abort", abort, { once: true }); current();
      const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("hl-setup-flow: unavailable")), { once: true })); void aborted.catch(() => {});
      const read = hlSetupFlowInfoReader({ network: p.network, user: p.account, since, signal: controller.signal, now: Date.now, current, perReadTimeoutMs: p.perReadTimeoutMs, dispatch: this.#dispatch });
      const work = async () => { const values = await read.read(); current(); check(values.every(x => Array.isArray(x) && x.length === 0));
        const body: Omit<HlSetupFlowObservation, "sha256"> = { schemaVersion: 1, kind: "hl-setup-empty-flow.v1", authority: false, sourceId: this.#id, policySha256: configHash(p),
          network: p.network, account: p.account, beforeSha256: before.sha256, afterSha256: after.sha256, keySha256: configHash(keyOf(captured.key, p)),
          process: processIdentity, since, requestedNotAfterUtcMs: requested, startedAtUtcMs: start, completedAtUtcMs: Date.now(), notAfterUtcMs: until,
          startedAtMonotonicNs: String(hr), completedAtMonotonicNs: String(process.hrtime.bigint()), notAfterMonotonicNs: String(hrUntil), reads: read.records.sort((a, b) => a.ordinal - b.ordinal), ...residual };
        const value = freeze({ ...body, sha256: configHash(body) }); validateRetainedHlSetupFlow(value, captured, p); current();
        const bytes = Buffer.byteLength(JSON.stringify(value)); check(this.#retained + bytes <= p.maxRetainedBytes);
        return { value, bytes };
      };
      const result = await Promise.race([work(), aborted]); current(); this.#observations.set(result.value, result.bytes); this.#retained += result.bytes;
      this.resolve(result.value); current(); return result.value;
    } catch { throw Error("hl-setup-flow: unavailable"); }
    finally { done = true; clearTimeout(timer); controller.abort(); if (abort) external?.removeEventListener("abort", abort); this.#busy = false; }
  }
}
Object.freeze(HlSetupFlowSource.prototype);
