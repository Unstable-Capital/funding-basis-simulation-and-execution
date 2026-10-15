/**
 * What the swap service reads from the data directory's .env: only its own settings (see aggregator-service's
 * serve()): the optional aggregator keys, the read-only RPCs 0x's Settler lookup uses, quorum and timeout, and the
 * proxy. Never the wallet or Hyperliquid keys, which a quote server has no use for.
 */
export const SWAP_SERVICE_ENV = [
  "ONEINCH_API_KEY",
  "ZERO_X_API_KEY",
  "ETH_RPC_URLS",
  "BASE_RPC_URLS",
  "ETH_RPC_URL",
  "BASE_RPC_URL",
  "QUOTE_QUORUM",
  "QUOTE_TIMEOUT_MS",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

/** The swap service's settings from a parsed .env, for the variables `env` does not set already (the shell wins). */
export function swapServiceEnv(dotenv: Record<string, string | undefined>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SWAP_SERVICE_ENV) {
    const value = dotenv[name];
    if (value !== undefined && env[name] === undefined) out[name] = value;
  }
  return out;
}
