import { profileSink } from "./telemetry.ts";
/** Opt-in timings. Only fixed labels and endpoint ordinals leave this module, never request data or URLs. */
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

export const profilingEnabled = (o: Pick<ProfileOptions, "enabled"> = {}): boolean => o.enabled ?? process.env.LFA_PROFILE === "1";

/** Construct safe labels once, when a transport is built. RPC endpoint 1 is the first configured URL. */
export function requestProfiler(venue: "rpc" | "hyperliquid", endpoint: number | "mainnet" | "testnet", o: ProfileOptions = {}) {
  const enabled = profilingEnabled(o);
  const label = venue === "rpc" ? `rpc:${typeof endpoint === "number" && Number.isSafeInteger(endpoint) && endpoint > 0 ? endpoint : "unknown"}` : endpoint === "testnet" ? "testnet" : "mainnet";
  const methods = venue === "rpc" ? RPC_METHODS : HL_METHODS;
  const now = o.now ?? (() => performance.now());
  const emit = o.emit ?? ((sample: ProfileSample) => { if (!profileSink({ ...sample })) console.log(JSON.stringify({ ts: new Date().toISOString(), ...sample })); });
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

const ENGINE_OPERATIONS = {
  tick: new Set(["tick"]),
  action: new Set(["resizeLong", "resizeShort", "borrow", "repay", "addMargin", "removeMargin", "bridge", "quoteBridge"]),
  settlement: new Set(["settle-key", "poll-transfer"]),
  read: new Set(["snapshot"]),
  wait: new Set(["read-retry", "step-retry", "bridge-retry"]),
};
export type EngineProfilePhase = keyof typeof ENGINE_OPERATIONS;
export type EngineProfileMode = "execution" | "recovery";
export interface EngineProfileSample {
  event: "profile.engine";
  phase: EngineProfilePhase | "other";
  operation: string;
  mode: EngineProfileMode | "other";
  /** Promise resolution/rejection only: an ok span can return a halted tick or a partial/stale action. */
  outcome: "ok" | "error";
  durationMs: number;
}
export interface EngineProfileOptions extends Omit<ProfileOptions, "emit"> {
  emit?: (sample: EngineProfileSample) => void;
}

/** Inclusive spans: a tick contains reads, attempts and waits; an action includes its venue polling. Do not add them. */
export function engineProfiler(o: EngineProfileOptions = {}) {
  const enabled = profilingEnabled(o);
  const now = o.now ?? (() => performance.now());
  const emit = o.emit ?? ((sample: EngineProfileSample) => { if (!profileSink({ ...sample })) console.log(JSON.stringify({ ts: new Date().toISOString(), ...sample })); });
  const clock = () => { try { return now(); } catch { return NaN; } };
  return <T>(phase: unknown, operation: unknown, mode: unknown, run: () => Promise<T>): Promise<T> => {
    if (!enabled) return run();
    const safePhase = typeof phase === "string" && Object.hasOwn(ENGINE_OPERATIONS, phase) ? phase as EngineProfilePhase : "other";
    const safeOperation = safePhase !== "other" && typeof operation === "string" && ENGINE_OPERATIONS[safePhase].has(operation) ? operation : "other";
    const safeMode = mode === "execution" || mode === "recovery" ? mode : "other";
    const started = clock();
    const record = (outcome: EngineProfileSample["outcome"]) => {
      const durationMs = clock() - started;
      if (!Number.isFinite(durationMs) || durationMs < 0) return;
      try {
        emit({ event: "profile.engine", phase: safePhase, operation: safeOperation, mode: safeMode, outcome, durationMs });
      } catch { /* A failed measurement or sink cannot replace an operation's result or error. */ }
    };
    try {
      return run().then((value) => { record("ok"); return value; }, (err: unknown) => { record("error"); throw err; });
    } catch (err) {
      record("error");
      throw err;
    }
  };
}
