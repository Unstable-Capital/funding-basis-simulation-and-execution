import { BaseError, ContractFunctionRevertedError, createPublicClient, ExecutionRevertedError, fallback, http, type Chain, type PublicClient } from "viem";
import { base, mainnet } from "viem/chains";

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

export async function checkEndpoint(url: string, timeoutMs = 8000): Promise<EndpointHealth> {
  const client = createPublicClient({ transport: http(url, { timeout: timeoutMs, retryCount: 0 }) });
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
  const endpoints = await Promise.all(urls.map((u) => checkEndpoint(u)));
  const healthy = selectHealthy(endpoints, chainId, maxHeadAgeSeconds);
  if (healthy.length === 0) {
    const summary = endpoints.map((e) => `${redactUrl(e.url)} — ${e.ok ? `head ${e.headAgeSeconds}s old, chain ${e.chainId}` : e.error}`);
    throw new Error(`no healthy RPC endpoint for chain ${chainId}:\n  ${summary.join("\n  ")}`);
  }
  const client = createPublicClient({
    chain,
    transport: fallback(healthy.map((e) => http(e.url, { timeout: 10_000 }))),
  }) as PublicClient;
  return { client, endpoints, healthy };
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
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Run `read` on the first endpoint at or past `minBlock` that answers, pinned at its head. */
  async read<T>(read: (p: Pinned) => Promise<T>, { minBlock = 0n }: { minBlock?: bigint | number } = {}): Promise<{ value: T; blockNumber: bigint; endpoint: string }> {
    const { waitMs = 10_000, pollMs = 500 } = this.o;
    const min = BigInt(minBlock);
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
    urls.map((url) => ({ name: redactUrl(url), client: createPublicClient({ chain, transport: http(url, { timeout: 10_000, retryCount: 1 }) }) as PublicClient })),
    o,
  );
}
