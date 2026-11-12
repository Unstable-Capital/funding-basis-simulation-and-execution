/** Fixed read-only historical transport and private artifact publication. No live freshness or execution authority. */
import { constants as C, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { bridgeAddresses } from "../bridge/addresses.ts";
import { LIMITS } from "../run-evidence/model.ts";
import type { NativeCostRpc } from "./native-cost-rpc.ts";
import { byteHash, directoryFd, physical, readExactFileWithIdentity, writeComplete } from "./finite-storage-io.ts";

export const LEGACY_ARTIFACT_BYTES = 128 << 20;
const check = (ok: unknown): void => { if (!ok) throw Error("finite-legacy-retirement: source-unavailable"); };
const methods = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getTransactionReceipt", "eth_getSystemTxsByBlockHash", "eth_call"]);
export interface RetirementRead {
  id: number; source: "base" | "hyperEvm" | "iris"; methodOrPath: string; requestJson: string;
  responseText: string; responseSha256: string; responseBytes: number;
  startedAtUtcMs: number; completedAtUtcMs: number; startedAtMonotonicNs: string; completedAtMonotonicNs: string;
}
export class RetirementReads {
  readonly #base: NativeCostRpc; readonly #hyper: NativeCostRpc; readonly #iris: typeof fetch; readonly #seal: () => void;
  readonly #controller = new AbortController(); readonly #abort: () => void; readonly #signal?: AbortSignal;
  readonly #start = Date.now(); readonly #hr = process.hrtime.bigint(); #lastUtc = this.#start; #lastHr = this.#hr;
  readonly #timer: ReturnType<typeof setTimeout>; #closed = false; #failed = false; #requests = 0; #bytes = 0;
  readonly #records: RetirementRead[] = [];
  constructor(base: NativeCostRpc, hyper: NativeCostRpc, iris: typeof fetch, seal: () => void, signal?: AbortSignal) {
    const capture = (rpc: NativeCostRpc) => { const u = new URL(rpc.url); check(["http:", "https:"].includes(u.protocol) && !u.hash);
      return Object.freeze({ url: u.href, dispatch: (rpc.dispatch ?? fetch).bind(undefined) }); };
    this.#base = capture(base); this.#hyper = capture(hyper); this.#iris = iris.bind(undefined); this.#seal = seal;
    check(!signal || signal instanceof AbortSignal); this.#signal = signal;
    this.#abort = () => this.fail(); signal?.addEventListener("abort", this.#abort, { once: true });
    this.#timer = setTimeout(this.#abort, LIMITS.totalMs);
    try { this.current(); } catch (error) { this.close(); throw error; }
  }
  current(): void {
    try {
    const time = () => { check(!this.#closed && !this.#failed && !this.#signal?.aborted && !this.#controller.signal.aborted);
      const now = Date.now(), hr = process.hrtime.bigint();
      check(Number.isSafeInteger(now) && now >= this.#lastUtc && now < this.#start + LIMITS.totalMs && hr >= this.#lastHr && hr - this.#hr < BigInt(LIMITS.totalMs) * 1000000n);
      this.#lastUtc = now; this.#lastHr = hr; };
    time(); this.#seal(); time();
    } catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
  }
  /** Internal permanent failure latch; never permits retry or historical adoption. */
  fail(): void { if (this.#failed) return; this.#failed = true; this.#controller.abort(); }
  snapshot() { this.current(); return { startedAtUtcMs: this.#start, startedAtMonotonicNs: String(this.#hr),
    deadlineUtcMs: this.#start + LIMITS.totalMs, deadlineMonotonicNs: String(this.#hr + BigInt(LIMITS.totalMs) * 1000000n),
    requestCount: this.#requests, responseBytes: this.#bytes, reads: structuredClone(this.#records) }; }
  async rpc(chainId: 8453 | 999, method: string, params: unknown[]): Promise<{ value: any; readId: number }> {
    try {
    check(methods.has(method) && (chainId === 8453 || chainId === 999) && (!["eth_getSystemTxsByBlockHash", "eth_blockNumber"].includes(method) || chainId === 999));
    const rpc = chainId === 8453 ? this.#base : this.#hyper;
    return await this.#request(chainId === 8453 ? "base" : "hyperEvm", rpc.url, method, rpc.dispatch!, id => ({ method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }));
    } catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
  }
  async iris(domain: 6 | 19, hash: string): Promise<{ value: any; readId: number }> {
    try {
    check((domain === 6 || domain === 19) && /^0x[a-f0-9]{64}$/.test(hash));
    const path = `/v2/messages/${domain}?transactionHash=${hash}`;
    return await this.#request("iris", bridgeAddresses("mainnet", "base").iris + path, path, this.#iris, () => ({ method: "GET" }));
    } catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
  }
  async #request(source: RetirementRead["source"], url: string, methodOrPath: string, dispatch: typeof fetch,
    request: (id: number) => RequestInit): Promise<{ value: any; readId: number }> {
    try {
    this.current(); check(++this.#requests <= LIMITS.requests);
    const id = this.#requests, start = Date.now(), hr = process.hrtime.bigint(), init = request(id);
    const remaining = Math.min(LIMITS.requestMs, this.#start + LIMITS.totalMs - start,
      LIMITS.totalMs - Number(hr - this.#hr) / 1000000); check(remaining >= 1);
    const controller = new AbortController(); const cancel = () => controller.abort();
    this.#controller.signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => this.fail(), Math.floor(remaining)); let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => {
      if (reader) void reader.cancel().catch(() => {}); reject(Error("finite-legacy-retirement: source-unavailable"));
    }, { once: true })); void aborted.catch(() => {});
    const active = () => { this.current(); check(!controller.signal.aborted && Date.now() >= start && Date.now() - start < remaining &&
      process.hrtime.bigint() >= hr && process.hrtime.bigint() - hr < BigInt(Math.floor(remaining * 1000000))); };
    const task = (async () => {
      try {
      const response = await dispatch(url, { ...init, signal: controller.signal, redirect: "error" });
      const responseBody = response.body;
      try { active();
      check(response.ok && response.body); reader = response.body!.getReader();
      const parts: Uint8Array[] = []; let bytes = 0;
      for (;;) { const chunk = await reader.read(); active(); if (chunk.done) break;
        bytes += chunk.value.byteLength; this.#bytes += chunk.value.byteLength;
        check(bytes <= LIMITS.responseBytes && this.#bytes <= LIMITS.responseBudgetBytes); parts.push(chunk.value); }
      const responseText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts)), body = JSON.parse(responseText);
      check(body && typeof body === "object" && !Array.isArray(body));
      if (source !== "iris") check(body.jsonrpc === "2.0" && body.id === id && !Object.hasOwn(body, "error") && Object.hasOwn(body, "result"));
      active(); const record: RetirementRead = { id, source, methodOrPath, requestJson: typeof init.body === "string" ? init.body : JSON.stringify({ method: "GET", path: methodOrPath }),
        responseText, responseSha256: byteHash(responseText), responseBytes: bytes, startedAtUtcMs: start, completedAtUtcMs: Date.now(),
        startedAtMonotonicNs: String(hr), completedAtMonotonicNs: String(process.hrtime.bigint()) };
      active(); this.#records.push(record); return { value: source === "iris" ? body : body.result, readId: id };
      } catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
      finally { if (reader) void reader.cancel().catch(() => {}); else if (responseBody) void responseBody.cancel().catch(() => {}); }
      } catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
    })(); void task.catch(() => {});
    try { const result = await Promise.race([task, aborted]); active(); return result; }
    catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
    finally { clearTimeout(timer); controller.abort(); this.#controller.signal.removeEventListener("abort", cancel);
      if (reader) { void reader.cancel().catch(() => {}); try { reader.releaseLock(); } catch {} } }
    } catch { this.fail(); throw Error("finite-legacy-retirement: source-unavailable"); }
  }
  close(): void { if (this.#closed) return; this.#closed = true; clearTimeout(this.#timer); this.#controller.abort(); this.#signal?.removeEventListener("abort", this.#abort); }
}

/** A larger private envelope, separate from fixed one-MiB public wire contracts. Never adopts an existing path. */
export function publishRetirementBytes(directory: string, bytes: Buffer, seal: () => void): { path: string; sha256: string; identity: Readonly<{ dev: string; ino: string }> } {
  check(bytes.length > 0 && bytes.length <= LEGACY_ARTIFACT_BYTES); const sha256 = byteHash(bytes), name = `finite-legacy-retirement-${sha256}.json`;
  const dir = directoryFd(directory), expected = physical(fstatSync(dir, { bigint: true })); let fd = -1;
  const guard = () => { seal(); const st = fstatSync(dir, { bigint: true }), named = lstatSync(directory, { bigint: true });
    check(st.uid === BigInt(process.getuid!()) && (st.mode & 0o7777n) === 0o700n && JSON.stringify(physical(st)) === JSON.stringify(expected) && JSON.stringify(physical(named)) === JSON.stringify(expected)); };
  const temporary = `/proc/self/fd/${dir}/.${randomUUID()}.tmp`, target = `/proc/self/fd/${dir}/${name}`, path = join(directory, name);
  try {
    guard(); fd = openSync(temporary, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600); fchmodSync(fd, 0o600);
    writeComplete(fd, bytes, guard); fsyncSync(fd); guard(); const held = physical(fstatSync(fd, { bigint: true }));
    check(JSON.stringify(physical(lstatSync(temporary, { bigint: true }))) === JSON.stringify(held));
    linkSync(temporary, target); guard(); check(JSON.stringify(physical(lstatSync(target, { bigint: true }))) === JSON.stringify(held));
    check(JSON.stringify(physical(lstatSync(temporary, { bigint: true }))) === JSON.stringify(held));
    unlinkSync(temporary); fsyncSync(dir); guard();
    const actual = readExactFileWithIdentity(path, LEGACY_ARTIFACT_BYTES); check(actual.bytes.equals(bytes) && JSON.stringify(actual.identity) === JSON.stringify(held));
    guard(); check(JSON.stringify(physical(lstatSync(target, { bigint: true }))) === JSON.stringify(held));
    return { path, sha256, identity: Object.freeze(held) };
  } finally { if (fd >= 0) closeSync(fd); closeSync(dir); }
}
