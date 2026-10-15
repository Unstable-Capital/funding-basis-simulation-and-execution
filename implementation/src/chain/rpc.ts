import { createPublicClient, fallback, http, type Chain, type PublicClient } from "viem";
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
    return { url, ok: false, error: err instanceof Error ? err.message.split("\n")[0] : String(err) };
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
