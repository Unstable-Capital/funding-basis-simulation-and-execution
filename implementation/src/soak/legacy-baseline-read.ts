/** Private fresh bootstrap reads. Facts only; no enrollment, lease, signing or submission authority. */
import { encodeFunctionData, erc20Abi, toHex, type Hex } from "viem";
import { bridgeAddresses } from "../bridge/addresses.ts";
import { checkedBaseFundingPolicy, type BaseFundingPolicy } from "./base-funding-state.ts";
import type { BaseInclusionFloor } from "./final-base-state.ts";
import { byteHash } from "./finite-storage-io.ts";
import { validateHlAccountPolicy, type HlAccountPolicy } from "./hl-account-source.ts";
import type { RetirementBlock, RetirementCheckpoint } from "./legacy-retirement-routes.ts";
import type { NativeCostRpc } from "./native-cost-rpc.ts";
import { assertCurrentProcessIdentity, currentProcessIdentity } from "./process-identity.ts";
import { digest } from "./primitives.ts";

const error = () => Error("legacy-baseline: source-unavailable");
const check = (v: unknown): void => { if (!v) throw error(); };
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const copy = <T>(v: T): T => freeze(structuredClone(v));
const time = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const decimal = (n: unknown): bigint => { check(typeof n === "string" && /^(0|[1-9][0-9]{0,77})$/.test(n)); const x = BigInt(n as string); check(x < 2n ** 256n); return x; };
const quantity = (n: unknown): bigint => { check(typeof n === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(n)); return BigInt(n as string); };
const hash = (v: unknown): Hex => { check(typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v)); return (v as string).toLowerCase() as Hex; };
const object = (v: unknown): Record<string, any> => { check(v && typeof v === "object" && !Array.isArray(v)); return v as Record<string, any>; };
const word = (v: unknown): bigint => { check(typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v)); return BigInt(v as string); };
function block(v: BaseInclusionFloor): BaseInclusionFloor {
  const x = object(v); const number = decimal(x.number), timestamp = decimal(x.timestampSeconds);
  check(timestamp > 0n && time(Number(timestamp * 1000n)));
  return copy({ number: String(number), hash: hash(x.hash), timestampSeconds: String(timestamp) });
}
const sameBlock = (a: BaseInclusionFloor, b: BaseInclusionFloor) => a.number === b.number && a.hash === b.hash && a.timestampSeconds === b.timestampSeconds;
export interface BaselineWindow { startedAtUtcMs: number; startedAtMonotonicNs: string; notAfterUtcMs: number; notAfterMonotonicNs: string }
export interface LegacyBaselineRead {
  id: number; source: "base" | "hyperEvm" | "hyperCore"; methodOrPath: string; requestJson: string;
  responseText: string; responseSha256: string; responseBytes: number;
  startedAtUtcMs: number; completedAtUtcMs: number; startedAtMonotonicNs: string; completedAtMonotonicNs: string;
}
interface Acquisition { startedAtUtcMs: number; completedAtUtcMs: number; startedAtMonotonicNs: string; completedAtMonotonicNs: string; window: BaselineWindow }
export interface BaseCashNonceObservation {
  kind: "legacy-baseline-base-cash-nonce.v1"; authority: false; chainId: 8453; account: string; loanToken: string; loanDecimals: 6;
  policySha256: string; block: BaseInclusionFloor; nonceUnits: string; loanWalletUnits: string; readIds: number[]; acquisition: Acquisition;
}
export interface HyperFrontierObservation {
  kind: "legacy-baseline-hyper-frontier.v1"; authority: false; chainId: 999; checkpoint: RetirementCheckpoint;
  currentBlock: RetirementBlock; processingBlocks: readonly RetirementBlock[]; readIds: number[]; acquisition: Acquisition;
}
export interface CoreFrontierObservation {
  kind: "legacy-baseline-core-frontier.v1"; authority: false;
  locator: { requestBlockTag: "latest"; height: number; readId: number; semantics: "live-locator-only" };
  block: { height: number; hash: Hex; blockTimeMs: number }; readIds: number[]; acquisition: Acquisition;
}
export interface BaselineClosingChecks { kind: "legacy-baseline-closing-checks.v1"; authority: false; checks: { source: LegacyBaselineRead["source"]; originalReadIds: number[]; closingReadId: number }[]; window: BaselineWindow }
interface Options {
  base: NativeCostRpc; hyperEvm: NativeCostRpc; explorerDispatch?: typeof fetch; basePolicy: BaseFundingPolicy; hlPolicy: HlAccountPolicy;
  maxAcquisitionMs: number; seal(): void; signal?: AbortSignal;
}

export class LegacyBaselineReads {
  readonly #base: Required<NativeCostRpc>; readonly #hyper: Required<NativeCostRpc>; readonly #explorer: typeof fetch;
  readonly #basePolicy: Readonly<BaseFundingPolicy>; readonly #hlPolicy: Readonly<HlAccountPolicy>; readonly #seal: () => void;
  readonly #identity = freeze(currentProcessIdentity()); readonly #controller = new AbortController(); readonly #external?: AbortSignal;
  readonly #start = Date.now(); readonly #hr = process.hrtime.bigint(); #lastUtc = this.#start; #lastHr = this.#hr;
  #until: number; #untilHr: bigint; #timer?: ReturnType<typeof setTimeout>; #failed = false; #closed = false;
  #requests = 0; #bytes = 0; #active = 0; readonly #waiters: (() => void)[] = []; readonly #records: LegacyBaselineRead[] = [];
  readonly #abort = () => this.#fail();
  constructor(options: Options) {
    const capture = (rpc: NativeCostRpc): Required<NativeCostRpc> => { const url = new URL(rpc.url); check(["http:", "https:"].includes(url.protocol) && !url.hash);
      const dispatch = rpc.dispatch ?? fetch; check(typeof dispatch === "function"); return Object.freeze({ url: url.href, dispatch: dispatch.bind(undefined) }); };
    this.#base = capture(options.base); this.#hyper = capture(options.hyperEvm);
    this.#basePolicy = checkedBaseFundingPolicy(options.basePolicy); this.#hlPolicy = validateHlAccountPolicy(options.hlPolicy);
    check(this.#hlPolicy.network === "mainnet" && this.#basePolicy.owner.toLowerCase() === this.#hlPolicy.account.toLowerCase() &&
      this.#basePolicy.loan.decimals === 6 && this.#basePolicy.loan.address.toLowerCase() === bridgeAddresses("mainnet", "base").evm.usdc.toLowerCase());
    check(time(options.maxAcquisitionMs) && options.maxAcquisitionMs > 0 && options.maxAcquisitionMs <= 30000 && typeof options.seal === "function");
    const duration = Math.min(options.maxAcquisitionMs, this.#basePolicy.maxAcquisitionMs, this.#hlPolicy.maxAcquisitionMs);
    this.#until = this.#start + duration; this.#untilHr = this.#hr + BigInt(duration) * 1000000n;
    this.#seal = options.seal.bind(options); const explorer = options.explorerDispatch ?? fetch; check(typeof explorer === "function"); this.#explorer = explorer.bind(undefined);
    check(!options.signal || options.signal instanceof AbortSignal); this.#external = options.signal;
    this.#external?.addEventListener("abort", this.#abort, { once: true });
    try { this.current(); this.#arm(); Object.freeze(this); } catch { this.close(); throw error(); }
  }
  get signal(): AbortSignal { return this.#controller.signal; }
  #fail(): void { if (this.#failed) return; this.#failed = true; if (this.#timer) clearTimeout(this.#timer); this.#controller.abort(); for (const wake of this.#waiters.splice(0)) wake(); }
  current(): void {
    try {
      const clock = () => { check(!this.#closed && !this.#failed && !this.#external?.aborted && !this.signal.aborted);
        const now = Date.now(), hr = process.hrtime.bigint(); check(time(now) && now >= this.#lastUtc && now < this.#until && hr >= this.#lastHr && hr < this.#untilHr);
        this.#lastUtc = now; this.#lastHr = hr; assertCurrentProcessIdentity(this.#identity); };
      clock(); const result: unknown = this.#seal(); if (result !== undefined) { if (result instanceof Promise) void result.catch(() => {}); throw error(); } clock();
    } catch { this.#fail(); throw error(); }
  }
  #arm(): void { this.current(); const remaining = Math.min(this.#until - Date.now(), Number(this.#untilHr - process.hrtime.bigint()) / 1000000);
    check(remaining > 0); if (this.#timer) clearTimeout(this.#timer); this.#timer = setTimeout(this.#abort, Math.max(1, Math.floor(remaining))); }
  retainSourceWindow(input: Pick<BaselineWindow, "notAfterUtcMs" | "notAfterMonotonicNs">): void {
    try { const value = copy(input); this.current(); check(time(value.notAfterUtcMs) && typeof value.notAfterMonotonicNs === "string" && /^(0|[1-9][0-9]{0,29})$/.test(value.notAfterMonotonicNs));
      this.#until = Math.min(this.#until, value.notAfterUtcMs); const hr = BigInt(value.notAfterMonotonicNs); if (hr < this.#untilHr) this.#untilHr = hr;
      this.current(); this.#arm();
    } catch { this.#fail(); throw error(); }
  }
  #window(): BaselineWindow { return { startedAtUtcMs: this.#start, startedAtMonotonicNs: String(this.#hr), notAfterUtcMs: this.#until, notAfterMonotonicNs: String(this.#untilHr) }; }
  snapshot() { this.current(); return copy({ window: this.#window(), observedAtUtcMs: this.#lastUtc, observedAtMonotonicNs: String(this.#lastHr),
    reads: this.#records, requestCount: this.#requests, responseBytes: this.#bytes }); }
  #started() { this.current(); return { utc: Date.now(), hr: process.hrtime.bigint() }; }
  #acquisition(start: { utc: number; hr: bigint }): Acquisition { this.current(); return { startedAtUtcMs: start.utc, startedAtMonotonicNs: String(start.hr),
    completedAtUtcMs: Date.now(), completedAtMonotonicNs: String(process.hrtime.bigint()), window: this.#window() }; }
  #retain(start: { utc: number; hr: bigint }, cutoff: number) {
    check(time(cutoff)); this.retainSourceWindow({ notAfterUtcMs: cutoff, notAfterMonotonicNs: String(start.hr + BigInt(cutoff - start.utc) * 1000000n) });
  }
  async #slot(): Promise<void> {
    this.current(); if (this.#active < 4) { this.#active++; return; }
    await new Promise<void>(resolve => this.#waiters.push(resolve)); this.current(); // A successful release reserves the slot for this waiter.
  }
  #release(): void { const next = this.#waiters.shift(); if (next && !this.#failed) next(); else this.#active--; }
  async #request<T>(source: LegacyBaselineRead["source"], method: string, params: unknown[], decode: (value: any, id: number) => T): Promise<{ value: T; readId: number }> {
    let acquired = false;
    try {
      const captured = copy(params); await this.#slot(); acquired = true; this.current(); check(++this.#requests <= 64);
      const id = this.#requests, start = this.#started(), core = source === "hyperCore";
      const rpc = source === "base" ? this.#base : this.#hyper;
      const requestJson = JSON.stringify(core ? { type: "blockDetails", height: captured[0] } : { jsonrpc: "2.0", id, method, params: captured });
      const dispatch = core ? this.#explorer : rpc.dispatch, url = core ? "https://rpc.hyperliquid.xyz/explorer" : rpc.url;
      const remaining = Math.min(10000, this.#until - start.utc, Number(this.#untilHr - start.hr) / 1000000); check(remaining > 0);
      const controller = new AbortController(), abort = () => controller.abort(); this.signal.addEventListener("abort", abort, { once: true });
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const timer = setTimeout(() => this.#fail(), Math.max(1, Math.floor(remaining)));
      const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => {
        if (reader) void reader.cancel().catch(() => {}); reject(error());
      }, { once: true })); void aborted.catch(() => {});
      const active = () => { this.current(); check(!controller.signal.aborted && Date.now() >= start.utc && Date.now() - start.utc < remaining &&
        process.hrtime.bigint() >= start.hr && process.hrtime.bigint() - start.hr < BigInt(Math.floor(remaining * 1000000))); };
      const task = (async () => {
        const response = await dispatch(url, { method: "POST", headers: { "content-type": "application/json" }, body: requestJson, signal: controller.signal, redirect: "error" });
        const body = response.body;
        try { active(); check(response.ok && body); reader = body!.getReader(); const parts: Uint8Array[] = []; let bytes = 0;
          for (;;) { const chunk = await reader.read(); active(); if (chunk.done) break;
            bytes += chunk.value.byteLength; this.#bytes += chunk.value.byteLength; check(bytes <= (2 << 20) && this.#bytes <= (16 << 20)); parts.push(chunk.value); }
          const responseText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts)), value = object(JSON.parse(responseText));
          if (!core) check(value.jsonrpc === "2.0" && value.id === id && !Object.hasOwn(value, "error") && Object.hasOwn(value, "result"));
          // Semantic identity and newly discovered deadlines are checked while this physical slot is held.
          active(); const decoded = decode(core ? value : value.result, id); active();
          this.#records.push({ id, source, methodOrPath: core ? "blockDetails" : method, requestJson, responseText, responseSha256: byteHash(responseText), responseBytes: bytes,
            startedAtUtcMs: start.utc, startedAtMonotonicNs: String(start.hr), completedAtUtcMs: Date.now(), completedAtMonotonicNs: String(process.hrtime.bigint()) });
          active(); return { value: decoded, readId: id };
        } catch { this.#fail(); throw error(); }
        finally { if (reader) void reader.cancel().catch(() => {}); else if (body) void body.cancel().catch(() => {}); }
      })(); void task.catch(() => {});
      try { const result = await Promise.race([task, aborted]); active(); return result; }
      catch { this.#fail(); throw error(); }
      finally { clearTimeout(timer); controller.abort(); this.signal.removeEventListener("abort", abort);
        if (reader) { void reader.cancel().catch(() => {}); try { reader.releaseLock(); } catch {} } }
    } catch { this.#fail(); throw error(); }
    finally { if (acquired) this.#release(); }
  }
  async #chain(chain: 8453 | 999): Promise<number> { const r = await this.#request(chain === 8453 ? "base" : "hyperEvm", "eth_chainId", [], v => { check(quantity(v) === BigInt(chain)); }); return r.readId; }
  async #header(chain: 8453 | 999, selector: string, validate: (b: RetirementBlock) => void = () => {}): Promise<RetirementBlock> {
    let heightReadId: number | undefined;
    if (chain === 999 && selector === "latest") {
      const height = await this.#request("hyperEvm", "eth_blockNumber", [], v => toHex(quantity(v)));
      selector = height.value; heightReadId = height.readId;
    }
    const r = await this.#request(chain === 8453 ? "base" : "hyperEvm", "eth_getBlockByNumber", [selector, false], (value, readId) => {
      const h = object(value), number = quantity(h.number), timestamp = quantity(h.timestamp); check(selector === "latest" || number === quantity(selector));
      const b = { ...block({ number: String(number), timestampSeconds: String(timestamp), hash: hash(h.hash) }), chainId: chain, readId, ...(heightReadId !== undefined && { heightReadId }) }; validate(b); return b;
    }); return r.value;
  }
  async #canonical(chain: 8453 | 999, selected: BaseInclusionFloor): Promise<number> {
    const found = await this.#header(chain, toHex(BigInt(selected.number)), b => check(sameBlock(b, selected))); return found.readId;
  }
  async #core(height: number, validate: (b: CoreFrontierObservation["block"]) => void): Promise<{ block: CoreFrontierObservation["block"]; readId: number }> {
    const r = await this.#request("hyperCore", "blockDetails", [height], value => {
      const x = object(value), b = object(x.blockDetails);
      check(x.type === "blockDetails" && Number.isSafeInteger(b.height) && b.height === height && time(b.blockTime) && b.blockTime > 0);
      const result = { height, hash: hash(b.hash), blockTimeMs: b.blockTime as number }; validate(result); return result;
    }); return { block: r.value, readId: r.readId };
  }
  async baseAt(input: BaseInclusionFloor): Promise<Readonly<BaseCashNonceObservation>> {
    try {
      const selected = block(copy(input)), start = this.#started(), p = this.#basePolicy, at = Number(BigInt(selected.timestampSeconds) * 1000n);
      check(at <= Date.now() && Date.now() - at < p.maxBlockAgeMs); this.#retain(start, Math.min(start.utc + p.maxAcquisitionMs, at + p.maxBlockAgeMs));
      const readIds = [await this.#chain(8453), await this.#canonical(8453, selected)], pin = { blockHash: selected.hash, requireCanonical: true };
      const [nonce, cash] = await Promise.all([this.#request("base", "eth_getTransactionCount", [p.owner, pin], v => String(quantity(v))),
        this.#request("base", "eth_call", [{ to: p.loan.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [p.owner as Hex] }) }, pin], v => String(word(v)))]);
      const nonceUnits = nonce.value, loanWalletUnits = cash.value; readIds.push(nonce.readId, cash.readId, await this.#canonical(8453, selected), await this.#chain(8453));
      const result: BaseCashNonceObservation = { kind: "legacy-baseline-base-cash-nonce.v1", authority: false, chainId: 8453, account: p.owner, loanToken: p.loan.address,
        loanDecimals: 6, policySha256: digest(p), block: selected, nonceUnits, loanWalletUnits, readIds, acquisition: this.#acquisition(start) };
      this.current(); return copy(result);
    } catch { this.#fail(); throw error(); }
  }
  async hyperCurrent(input: RetirementCheckpoint, blocks: readonly RetirementBlock[]): Promise<Readonly<HyperFrontierObservation>> {
    try {
      const checkpoint = copy(input), processing = copy(blocks); check(checkpoint.chainId === 999 && time(checkpoint.readId) && time(checkpoint.closingReadId)); block(checkpoint);
      check(Array.isArray(processing) && processing.length <= 64); for (const b of processing) { check(b.chainId === 999 && time(b.readId)); block(b); }
      const start = this.#started(), readIds = [await this.#chain(999), await this.#canonical(999, checkpoint)], current = await this.#header(999, "latest", b => {
        const at = Number(BigInt(b.timestampSeconds) * 1000n);
        check(BigInt(b.number) >= BigInt(checkpoint.number) && BigInt(b.timestampSeconds) >= BigInt(checkpoint.timestampSeconds) &&
          processing.every(d => BigInt(b.number) > BigInt(d.number) && BigInt(b.timestampSeconds) >= BigInt(d.timestampSeconds)) && at <= Date.now() && Date.now() - at < this.#basePolicy.maxBlockAgeMs);
        this.#retain(start, Math.min(start.utc + this.#basePolicy.maxAcquisitionMs, at + this.#basePolicy.maxBlockAgeMs));
      });
      if (current.heightReadId !== undefined) readIds.push(current.heightReadId);
      readIds.push(current.readId, await this.#canonical(999, current), await this.#canonical(999, checkpoint), await this.#chain(999));
      const result: HyperFrontierObservation = { kind: "legacy-baseline-hyper-frontier.v1", authority: false, chainId: 999, checkpoint,
        currentBlock: current, processingBlocks: processing, readIds, acquisition: this.#acquisition(start) }; this.current(); return copy(result);
    } catch { this.#fail(); throw error(); }
  }
  async coreCurrent(): Promise<Readonly<CoreFrontierObservation>> {
    try {
      const start = this.#started(), readIds = [await this.#chain(999)];
      const locator = await this.#request("hyperEvm", "eth_call", [{ to: "0x0000000000000000000000000000000000000809", data: "0x" }, "latest"], v => {
        const n = word(v), height = Number(n); check(n > 0n && n < 2n ** 64n && Number.isSafeInteger(height)); return height;
      }), height = locator.value, p = this.#hlPolicy;
      const first = await this.#core(height, b => { check(b.blockTimeMs <= Date.now() + p.maxServerSkewMs);
        this.#retain(start, Math.min(start.utc + p.maxAcquisitionMs, b.blockTimeMs + p.maxObservationAgeMs - p.maxServerSkewMs)); });
      const last = await this.#core(height, b => check(JSON.stringify(b) === JSON.stringify(first.block))); readIds.push(locator.readId, first.readId, last.readId, await this.#chain(999));
      const result: CoreFrontierObservation = { kind: "legacy-baseline-core-frontier.v1", authority: false,
        locator: { requestBlockTag: "latest", height, readId: locator.readId, semantics: "live-locator-only" }, block: first.block, readIds, acquisition: this.#acquisition(start) };
      this.current(); return copy(result);
    } catch { this.#fail(); throw error(); }
  }
  async recheck(input: { base: BaseCashNonceObservation; hyper: HyperFrontierObservation; core: CoreFrontierObservation }): Promise<Readonly<BaselineClosingChecks>> {
    try {
      const x = copy(input); check(x.base.kind === "legacy-baseline-base-cash-nonce.v1" && x.hyper.kind === "legacy-baseline-hyper-frontier.v1" && x.core.kind === "legacy-baseline-core-frontier.v1");
      const b = block(x.base.block), h = block(x.hyper.currentBlock), old = block(x.hyper.checkpoint), core = x.core.block;
      check(Number.isSafeInteger(core.height) && core.height > 0 && time(core.blockTimeMs) && core.blockTimeMs > 0); hash(core.hash);
      for (const ids of [x.base.readIds, x.hyper.readIds, x.core.readIds]) check(Array.isArray(ids) && ids.length <= 64 && ids.every(i => Number.isSafeInteger(i) && i > 0 && i <= this.#requests));
      const checks: BaselineClosingChecks["checks"] = [
        { source: "base", originalReadIds: x.base.readIds, closingReadId: await this.#canonical(8453, b) },
        { source: "hyperEvm", originalReadIds: x.hyper.readIds, closingReadId: await this.#canonical(999, h) },
        { source: "hyperEvm", originalReadIds: [x.hyper.checkpoint.readId], closingReadId: await this.#canonical(999, old) },
      ];
      const last = await this.#core(core.height, b => check(JSON.stringify(b) === JSON.stringify(core))); checks.push({ source: "hyperCore", originalReadIds: x.core.readIds, closingReadId: last.readId });
      await this.#chain(8453); await this.#chain(999); this.current(); return copy({ kind: "legacy-baseline-closing-checks.v1", authority: false, checks, window: this.#window() });
    } catch { this.#fail(); throw error(); }
  }
  close(): void { if (this.#closed) return; this.#closed = true; this.#fail(); this.#external?.removeEventListener("abort", this.#abort); }
}
Object.freeze(LegacyBaselineReads.prototype);
