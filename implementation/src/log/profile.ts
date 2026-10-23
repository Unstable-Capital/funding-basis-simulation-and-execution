/** Opt-in request timings. Only fixed labels and endpoint ordinals leave this module, never request data or URLs. */
export interface ProfileOptions {
  enabled?: boolean;
  /** Monotonic clock, independent of the engine's model clock. */
  now?: () => number;
  emit?: (sample: ProfileSample) => void;
}

export interface ProfileSample {
  event: "profile.request";
  venue: "rpc" | "hyperliquid";
  endpoint: string;
  method: string;
  outcome: "ok" | "error";
  durationMs: number;
}

const RPC_METHODS = new Set([
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_call", "eth_estimateGas",
  "eth_getBalance", "eth_getCode", "eth_getStorageAt", "eth_getTransactionCount", "eth_getTransactionByHash",
  "eth_getTransactionReceipt", "eth_getLogs", "eth_sendRawTransaction", "eth_gasPrice", "eth_maxPriorityFeePerGas",
  "eth_feeHistory", "eth_fillTransaction", "net_version", "web3_clientVersion",
]);
const HL_METHODS = new Set([
  "meta", "metaAndAssetCtxs", "allMids", "userAbstraction", "clearinghouseState", "spotClearinghouseState",
  "activeAssetData", "userRole", "userFunding", "orderStatus", "openOrders", "frontendOpenOrders", "userFills",
  "userFillsByTime", "historicalOrders", "userNonFundingLedgerUpdates", "order", "cancel", "cancelByCloid",
  "updateLeverage", "updateIsolatedMargin", "usdClassTransfer", "withdraw3", "clockSkew",
]);

export const profilingEnabled = (o: ProfileOptions = {}): boolean => o.enabled ?? process.env.LFA_PROFILE === "1";

/** Construct safe labels once, when a transport is built. RPC endpoint 1 is the first configured URL. */
export function requestProfiler(venue: "rpc" | "hyperliquid", endpoint: number | "mainnet" | "testnet", o: ProfileOptions = {}) {
  const enabled = profilingEnabled(o);
  const label = venue === "rpc" ? `rpc:${typeof endpoint === "number" && Number.isSafeInteger(endpoint) && endpoint > 0 ? endpoint : "unknown"}` : endpoint === "testnet" ? "testnet" : "mainnet";
  const methods = venue === "rpc" ? RPC_METHODS : HL_METHODS;
  const now = o.now ?? (() => performance.now());
  const emit = o.emit ?? ((sample: ProfileSample) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...sample })));
  const clock = () => { try { return now(); } catch { return NaN; } };
  return <T>(method: unknown, run: () => Promise<T>): Promise<T> => {
    if (!enabled) return run();
    const started = clock();
    const record = (outcome: ProfileSample["outcome"]) => {
      const durationMs = clock() - started;
      if (!Number.isFinite(durationMs) || durationMs < 0) return;
      try {
        emit({ event: "profile.request", venue, endpoint: label, method: typeof method === "string" && methods.has(method) ? method : "other", outcome, durationMs });
      } catch { /* Profiling cannot change the operation's outcome. */ }
    };
    // Observe the existing promise; no timeout, retry, re-ordering or request/response inspection.
    try {
      return run().then((value) => { record("ok"); return value; }, (err: unknown) => { record("error"); throw err; });
    } catch (err) {
      record("error");
      throw err;
    }
  };
}
