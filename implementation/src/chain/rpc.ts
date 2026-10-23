import { setTimeout as sleep } from "node:timers/promises";
import { BaseError, ContractFunctionRevertedError, createPublicClient, ExecutionRevertedError, fallback, http, HttpRequestError, isHex, LimitExceededRpcError, MethodNotFoundRpcError, numberToHex, TimeoutError, type Chain, type PublicClient, type Transport } from "viem";
import { base, mainnet } from "viem/chains";
import { sleep as realSleep } from "../time.ts";
import { profilingEnabled, requestProfiler, type ProfileOptions } from "../log/profile.ts";

export interface EndpointHealth {
  url: string;
  ok: boolean;
  chainId?: number;
  blockNumber?: bigint;
  headAgeSeconds?: number;
  latencyMs?: number;
  error?: string;
}

const CHAINS: Record<number, Chain> = { 1: mainnet, 8453: base };

/** viem's definition of a supported chain. */
export function viemChain(chainId: number): Chain {
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`chain ${chainId} is not supported`);
  return chain;
}

/** Hide credentials and API keys embedded in RPC URLs before logging them. */
export function redactUrl(url: string): string {
  try {
    // Providers put API keys in the path or query, so show only the host.
    const u = new URL(url);
    const hidden = u.pathname !== "/" || u.search ? "/…" : "";
    return `${u.protocol}//${u.host}${hidden}`;
  } catch {
    return "(invalid url)";
  }
}

/** Redact every URL in free text: viem error messages quote the full RPC URL, API key included. */
export const redactUrls = (text: string) => text.replace(/https?:\/\/[^\s"'`]+/g, redactUrl);

/** First line of an error, with URLs redacted (viem quotes RPC URLs, API keys included): for notes and logs. */
export const errorLine = (err: unknown) => redactUrls((err instanceof Error ? err.message : String(err)).split("\n")[0]!);

export async function checkEndpoint(url: string, timeoutMs = 8000, endpoint = 1): Promise<EndpointHealth> {
  const client = createPublicClient({ transport: profileRpcTransport(http(url, { timeout: timeoutMs, retryCount: 0 }), endpoint) });
  const started = Date.now();
  try {
    const [chainId, block] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: "latest" })]);
    return {
      url,
      ok: true,
      chainId,
      blockNumber: block.number,
      headAgeSeconds: Math.max(0, Math.round(Date.now() / 1000 - Number(block.timestamp))),
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return { url, ok: false, error: errorLine(err) };
  }
}

/**
 * Keep endpoints that answered on the expected chain with a fresh head, in configured priority order.
 * A node that is still syncing has an old head and is skipped.
 */
export function selectHealthy(results: EndpointHealth[], chainId: number, maxHeadAgeSeconds: number): EndpointHealth[] {
  return results.filter((r) => r.ok && r.chainId === chainId && (r.headAgeSeconds ?? Infinity) <= maxHeadAgeSeconds);
}

/** Probe all endpoints, then build a client that fails over across the healthy ones in priority order. */
export async function createChainClient(urls: string[], chainId: number, maxHeadAgeSeconds: number) {
  const chain = viemChain(chainId);
  const endpoints = await Promise.all(urls.map((u, i) => checkEndpoint(u, 8000, i + 1)));
  const healthy = selectHealthy(endpoints, chainId, maxHeadAgeSeconds);
  if (healthy.length === 0) {
    const summary = endpoints.map((e) => `${redactUrl(e.url)} — ${e.ok ? `head ${e.headAgeSeconds}s old, chain ${e.chainId}` : e.error}`);
    throw new Error(`no healthy RPC endpoint for chain ${chainId}:\n  ${summary.join("\n  ")}`);
  }
  const floor = newReadFloor();
  const client = createPublicClient({
    chain,
    transport: readYourWrites(fallback(healthy.map((e) => profileRpcTransport(http(e.url, { timeout: 10_000 }), urls.indexOf(e.url) + 1))), floor),
  }) as PublicClient;
  return { client, endpoints, healthy, floor };
}

/** Time each viem request including its existing transport retries; disabled profiling returns the original factory. */
export function profileRpcTransport(inner: Transport, endpoint: number, o: ProfileOptions = {}): Transport {
  if (!profilingEnabled(o)) return inner;
  const profile = requestProfiler("rpc", endpoint, o);
  return (config) => {
    const t = inner(config);
    return { ...t, request: ((args, options) => profile(args.method, () => t.request(args, options))) as typeof t.request };
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Read-your-writes for the CLI's client (decision 5 principle 4)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The newest block one of our transactions landed in (`block`, from its receipt) and when it was seen (`at`). One
 * per chain, shared by the read client and the signing wallet.
 */
export interface ReadFloor {
  block: bigint;
  at: number;
}
export const newReadFloor = (): ReadFloor => ({ block: 0n, at: 0 });

/** How long after a receipt reads stay pinned at or after its block: lagging backends catch up within seconds. */
export const READ_PIN_MS = 120_000;
/** Where the state reads that default to "latest" take their block. */
const BLOCK_PARAM: Record<string, number> = { eth_call: 1, eth_estimateGas: 1, eth_getBalance: 1, eth_getCode: 1, eth_getStorageAt: 2, eth_getTransactionCount: 1 };
/**
 * How nodes answer a read pinned at a block they have not seen yet. Seen on Base (Oct 2026): Alchemy "Unknown block"
 * (code 3; eth_getBalance "Unknown block number", -32602), PublicNode and Base's public RPC "block not found: 0x…"
 * (-32001); geth says "header not found".
 */
const UNSEEN_BLOCK = /header not found|unknown block|block not found|not (yet )?available|missing trie node|greater than (the )?(latest|current|head)|after (the )?(latest|head)/i;

/**
 * A load-balanced RPC can answer from a backend that has not seen the block our last transaction landed in: a read
 * right after a write then shows the state before it (a contract with no code, an authorization not given, a
 * position not opened), and the wallet's next nonce from before it (the transaction signed at it never lands). For
 * READ_PIN_MS after one of our receipts, every state read that would run at "latest" runs at a head no older than
 * that receipt's block (read first, asked again while a backend lags), and so does "the latest block"; a backend that
 * has not seen the block errors (or answers null for the block itself), and the read is retried at the same block
 * instead of answering stale, as is a read at an explicit block number. The "pending" nonce is never below the nonce at
 * that block. Outside that window nothing changes, except that eth_fillTransaction is refused at all times (its nonce
 * comes from whichever backend answers; viem then fills the transaction from the reads above).
 */
export function readYourWrites(inner: Transport, floor: ReadFloor, o: { pinMs?: number; retries?: number; delayMs?: number; now?: () => number } = {}): Transport {
  const pinMs = o.pinMs ?? READ_PIN_MS;
  const retries = o.retries ?? 8;
  const delayMs = o.delayMs ?? 250;
  const now = o.now ?? Date.now;
  return (config) => {
    const t = inner(config);
    type Args = { method: string; params?: unknown };
    const call = (args: Args, options?: unknown) => t.request(args as never, options as never) as Promise<unknown>;
    /** A head no older than the floor: a backend that is behind is asked again. */
    const head = async (options?: unknown): Promise<bigint> => {
      for (let i = 0; ; i++) {
        const n = BigInt((await call({ method: "eth_blockNumber" }, options)) as string);
        if (n >= floor.block || i >= retries) return n > floor.block ? n : floor.block;
        await sleep(delayMs * (i + 1));
      }
    };
    /** `method` with its block parameter (`params[at]`) set to `block`, retried while a backend has not seen it. */
    const callAt = async (method: string, params: unknown[], at: number, block: bigint, options?: unknown): Promise<unknown> => {
      const atBlock = [...params];
      atBlock[at] = numberToHex(block);
      for (let i = 0; ; i++) {
        try {
          return await call({ method, params: atBlock }, options);
        } catch (e) {
          if (i >= retries || !UNSEEN_BLOCK.test(String((e as Error)?.message ?? e))) throw e;
          await sleep(delayMs * (i + 1));
        }
      }
    };
    const request = async (args: Args, options?: unknown): Promise<unknown> => {
      const { method, params } = args;
      if (method === "eth_fillTransaction") throw new MethodNotFoundRpcError(new Error("eth_fillTransaction is not used: its nonce may predate our last receipt"), { method });
      const pinned = floor.block > 0n && now() - floor.at < pinMs;
      const at = BLOCK_PARAM[method];
      if (pinned && method === "eth_blockNumber") return numberToHex(await head(options));
      // "The latest block", which callers then read state at by number (the Morpho adapter does): never one before
      // our receipt. A backend that has not seen the block answers null, so it is asked again.
      if (pinned && method === "eth_getBlockByNumber" && Array.isArray(params) && params[0] === "latest") {
        const atHead = [numberToHex(await head(options)), ...params.slice(1)];
        for (let i = 0; ; i++) {
          const b = await call({ method, params: atHead }, options);
          if (b || i >= retries) return b;
          await sleep(delayMs * (i + 1));
        }
      }
      if (pinned && at !== undefined && Array.isArray(params)) {
        const atHead = async () => callAt(method, params, at, await head(options), options);
        const tag = params[at];
        if (tag === undefined || tag === "latest") return atHead();
        // At a block number (the Morpho adapter reads at the latest block's): a backend that has not seen it is asked again.
        if (typeof tag === "string" && isHex(tag)) return callAt(method, params, at, BigInt(tag), options);
        // A backend behind our receipt (or without our transaction in its pool) counts it as unsent.
        if (tag === "pending" && method === "eth_getTransactionCount") {
          const [sent, mined] = await Promise.all([call(args, options), atHead()]);
          return BigInt(sent as string) >= BigInt(mined as string) ? sent : mined;
        }
      }
      const result = await call(args, options);
      const block = method === "eth_getTransactionReceipt" ? (result as { blockNumber?: string } | null)?.blockNumber : undefined;
      if (block) {
        if (BigInt(block) > floor.block) floor.block = BigInt(block);
        floor.at = now();
      }
      return result;
    };
    return { ...t, request: request as typeof t.request };
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reads pinned at a minimum block (read-after-write, decision 5 principle 4)
// ---------------------------------------------------------------------------------------------------------------

/** No endpoint answered at or after the block a read must see: never plan on a stale read (failure matrix row 4). */
export class StaleReadError extends Error {}

export interface ReadEndpoint {
  /** For messages: a redacted URL or a label, never a URL with its key. */
  name: string;
  client: PublicClient;
}

/** Where one read runs: an endpoint at or past the minimum block, and the block (its head) every call passes. */
export interface Pinned {
  client: PublicClient;
  blockNumber: bigint;
  endpoint: string;
}

export interface PinnedReaderOptions {
  /** How long to wait for an endpoint to reach the minimum block; default 10 s (Base makes a block every 2 s). */
  waitMs?: number;
  /**
   * The chain's read-your-writes floor (see readYourWrites): while it is fresh (READ_PIN_MS), every read's minimum
   * block is at least its block, so a receipt the reader's own caller never saw (the bridge's burn, raised there)
   * still pins the reads after it.
   */
  floor?: ReadFloor;
  /** Pause between passes over the endpoints; default 500 ms. */
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Whether a viem error has a revert in its chain of causes (a transport error that mentions "revert" has none). */
export const isViemRevert = (err: unknown) => err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ExecutionRevertedError) !== null;

/**
 * Base reads at or after a minimum block: our last receipt's, so a read never sees the chain from before our own
 * transaction. Endpoints are tried in priority order; one whose head is behind the minimum, or that fails, gives way to
 * the next, and passes repeat until one answers or `waitMs` runs out (StaleReadError). Each read is pinned at the
 * chosen endpoint's head (`blockNumber`, passed to every call), so a load-balanced node a block behind fails the call
 * instead of answering from the past, and every call of one snapshot sees one block. A revert is an answer, not an
 * endpoint failure: it is thrown as is.
 */
export class PinnedReader {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    readonly endpoints: ReadEndpoint[],
    private readonly o: PinnedReaderOptions = {},
  ) {
    if (endpoints.length === 0) throw new Error("pinned reads need at least one RPC endpoint");
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? realSleep;
  }

  /** Run `read` on the first endpoint at or past `minBlock` (and the floor, while fresh) that answers, pinned at its head. */
  async read<T>(read: (p: Pinned) => Promise<T>, { minBlock = 0n }: { minBlock?: bigint | number } = {}): Promise<{ value: T; blockNumber: bigint; endpoint: string }> {
    const { waitMs = 10_000, pollMs = 500, floor } = this.o;
    const pinned = floor && floor.block > 0n && this.now() - floor.at < READ_PIN_MS ? floor.block : 0n;
    const min = BigInt(minBlock) > pinned ? BigInt(minBlock) : pinned;
    const deadline = this.now() + waitMs;
    for (;;) {
      const why: string[] = [];
      for (const { name, client } of this.endpoints) {
        let head: bigint;
        try {
          head = await client.getBlockNumber({ cacheTime: 0 });
        } catch (err) {
          why.push(`${name}: ${errorLine(err)}`);
          continue;
        }
        if (head < min) {
          why.push(`${name}: head ${head} is behind block ${min}`);
          continue;
        }
        try {
          return { value: await read({ client, blockNumber: head, endpoint: name }), blockNumber: head, endpoint: name };
        } catch (err) {
          if (isViemRevert(err)) throw err;
          why.push(`${name}: ${errorLine(err)}`);
        }
      }
      if (this.now() >= deadline) throw new StaleReadError(`no RPC endpoint answered at or after block ${min} within ${waitMs / 1000} s (${why.join("; ")})`);
      await this.sleep(pollMs);
    }
  }
}

/** A PinnedReader over `urls` in priority order, one client each (no viem fallback: the reader chooses). */
export function createPinnedReader(urls: string[], chainId: number, o?: PinnedReaderOptions): PinnedReader {
  const chain = viemChain(chainId);
  return new PinnedReader(
    urls.map((url, i) => ({ name: redactUrl(url), client: createPublicClient({ chain, transport: profileRpcTransport(http(url, { timeout: 10_000, retryCount: 1 }), i + 1) }) as PublicClient })),
    o,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Which RPC an anvil fork forks from (a rehearsal, the demo, the fork tests)
// ---------------------------------------------------------------------------------------------------------------

/**
 * How far behind the head an archive probe reads state: ~28 h of Base blocks (2 s), ~7 days of Ethereum's (12 s). A
 * fork reads every slot it touches at its fork block, which a run of tens of minutes leaves far behind the head: an
 * endpoint that serves only recent state (publicnode's ~128 blocks) refuses those reads a few minutes in, and anvil
 * then waits on them (the fork's own transactions never mine).
 */
export const ARCHIVE_PROBE_BLOCKS = 50_000n;
/**
 * The pauses before an endpoint's second and third probe when one failed for a passing reason (a timeout, HTTP 429 or
 * 5xx, a node behind our last receipt): a brief overload of the private RPC does not send the fork elsewhere.
 */
export const ARCHIVE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];
const PROBE_TIMEOUT_MS = 10_000;
/** A balance and a storage slot of this address are what the probe reads (WETH on Base, an empty account elsewhere: any state will do). */
const PROBE_ADDRESS = "0x4200000000000000000000000000000000000006" as const;

export interface ArchiveProbeOptions {
  /** Refused: an endpoint whose head is older than this (a node syncing or hours behind): the chain's maxHeadAgeSeconds. */
  maxHeadAgeSeconds?: number;
  /** Asked again: an endpoint whose head is below this block (our last receipt's, the chain's ReadFloor). */
  minBlock?: bigint;
  /** Pauses between an endpoint's tries after a passing failure (default ARCHIVE_RETRY_DELAYS_MS: three tries). */
  retryDelaysMs?: readonly number[];
  /** Per request (default 10 s). */
  timeoutMs?: number;
}

/** Why a probe failed, and whether that may pass (asked again) or is a refusal (the wrong chain, no old state, a stale head). */
export interface ArchiveRefusal {
  why: string;
  transient: boolean;
}

/** A failure that says nothing about the state the endpoint serves: a timeout, a rate limit, a 5xx, no connection. */
function passing(err: unknown): boolean {
  const hit =
    err instanceof BaseError &&
    err.walk((e) => e instanceof TimeoutError || e instanceof LimitExceededRpcError || (e instanceof HttpRequestError && (e.status === undefined || e.status === 429 || e.status >= 500))) !== null;
  return hit || /\b429\b|rate.?limit|too many requests|timed? ?out|took too long/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * Why `url` cannot back a fork of `chainId` now, or undefined when it can: its head (asked again when it fails to
 * answer, or is behind `minBlock`), its chain (refused), its head's age (refused past `maxHeadAgeSeconds`), and a
 * balance and a storage slot ARCHIVE_PROBE_BLOCKS behind its head (refused unless the failure is a passing one).
 */
export async function archiveRefusal(url: string, chainId: number, o: ArchiveProbeOptions = {}, endpoint = 1): Promise<ArchiveRefusal | undefined> {
  const client = createPublicClient({ transport: profileRpcTransport(http(url, { timeout: o.timeoutMs ?? PROBE_TIMEOUT_MS, retryCount: 0 }), endpoint) });
  let id: number;
  let head: { number: bigint | null; timestamp: bigint };
  try {
    [id, head] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: "latest" })]);
  } catch (err) {
    return { why: errorLine(err), transient: true };
  }
  if (id !== chainId) return { why: `chain ${id}, not ${chainId}`, transient: false };
  const number = head.number ?? 0n;
  const age = Math.round(Date.now() / 1000 - Number(head.timestamp));
  if (o.maxHeadAgeSeconds !== undefined && age > o.maxHeadAgeSeconds) return { why: `head ${number} is ${age} s old (over ${o.maxHeadAgeSeconds} s: syncing or behind)`, transient: false };
  if (o.minBlock !== undefined && number < o.minBlock) return { why: `head ${number} is behind block ${o.minBlock}, our last receipt's`, transient: true };
  const blockNumber = number > ARCHIVE_PROBE_BLOCKS ? number - ARCHIVE_PROBE_BLOCKS : 0n;
  try {
    // What anvil asks for every account and slot a fork touches, at the old block.
    await Promise.all([client.getBalance({ address: PROBE_ADDRESS, blockNumber }), client.getStorageAt({ address: PROBE_ADDRESS, slot: "0x0", blockNumber })]);
    return undefined;
  } catch (err) {
    return { why: errorLine(err), transient: passing(err) };
  }
}

/**
 * The RPC an anvil fork forks from: the first of `urls` (in their order: the operator's priority, the archive node
 * first) that serves state ARCHIVE_PROBE_BLOCKS back on `chainId` with a fresh head (archiveRefusal). All are probed
 * side by side; one whose probe fails for a passing reason (a timeout, HTTP 429) is asked again after each of
 * `retryDelaysMs` before the next in order is taken; a refusal (the wrong chain, no old state, a stale head) is final.
 * Never simply the first that answers: a rehearsal forked from one that refuses old state stalls minutes in. Throws
 * naming each refusal (hosts only: the URLs hold keys).
 */
export async function archiveRpc(urls: readonly string[], chainId: number, o: ArchiveProbeOptions = {}): Promise<string> {
  const delays = o.retryDelaysMs ?? ARCHIVE_RETRY_DELAYS_MS;
  const chosen = new AbortController();
  const probe = async (url: string, i: number): Promise<string | undefined> => {
    for (let n = 0; ; n++) {
      const r = await archiveRefusal(url, chainId, o, i + 1);
      if (!r) return undefined;
      if (!r.transient || n >= delays.length || chosen.signal.aborted) return r.why;
      try {
        await sleep(delays[n]!, undefined, { signal: chosen.signal });
      } catch {
        return r.why;
      }
    }
  };
  const probes = urls.map(probe);
  const refused: string[] = [];
  try {
    for (const [i, url] of urls.entries()) {
      const why = await probes[i]!;
      if (why === undefined) return url;
      refused.push(`${redactUrl(url)}: ${why}`);
    }
  } finally {
    // The others stop at their next pause.
    chosen.abort();
  }
  throw new Error(`no configured RPC for chain ${chainId} serves state ${ARCHIVE_PROBE_BLOCKS} blocks back, which a fork needs:\n  ${refused.join("\n  ")}`);
}
