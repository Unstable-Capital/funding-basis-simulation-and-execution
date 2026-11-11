/** Finite read-only RPC transport. One quote owns its controller; no retries, fallbacks or provider errors escape. */
import { createPublicClient, custom, type PublicClient } from "viem";
import { base } from "viem/chains";

export interface NativeCostRpc { url: string; dispatch?: typeof fetch }
export function nativeCostClient(rpc: NativeCostRpc, signal: AbortSignal): PublicClient {
  const url = new URL(rpc.url), dispatch = (rpc.dispatch ?? fetch).bind(undefined);
  if (!["http:", "https:"].includes(url.protocol) || url.hash) throw new Error("native-cost:rpc-configuration");
  let requests = 0, bytes = 0;
  const transport = custom({ request: async ({ method, params }) => {
    if (signal.aborted || !["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getTransactionReceipt", "eth_getBalance", "eth_getCode", "eth_call"].includes(method) || ++requests > 16) throw new Error("native-cost:rpc-limit");
    const id = requests;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const abort = () => { if (reader) void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const response = await dispatch(url.href, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? [] }), signal, redirect: "error" });
      if (signal.aborted || !response.ok || !response.body) throw Error();
      reader = response.body.getReader();
      const parts: Uint8Array[] = []; let size = 0;
      while (true) {
        const chunk = await reader.read(); if (signal.aborted) throw Error(); if (chunk.done) break;
        size += chunk.value.byteLength; bytes += chunk.value.byteLength;
        if (size > 2 * 1024 * 1024 || bytes > 4 * 1024 * 1024) throw Error(); parts.push(chunk.value);
      }
      const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
      if (!body || Array.isArray(body) || body.jsonrpc !== "2.0" || body.id !== id || "error" in body || !("result" in body)) throw Error();
      return body.result;
    } catch { throw new Error("native-cost:rpc-read-failed"); }
    finally { signal.removeEventListener("abort", abort); if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); } }
  } }, { retryCount: 0 });
  return createPublicClient({ chain: base, transport, batch: { multicall: false } }) as PublicClient;
}
