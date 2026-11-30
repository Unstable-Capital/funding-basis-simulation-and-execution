/** Versioned, allow-listed diagnostic evidence. Never a source of execution decisions. */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { growthOrderSchema } from "./growth-order.ts";
import { bridgeSuppressionSchema } from "./bridge-suppression.ts";
import type { Logger } from "./logger.ts";
import type { TransactionReceipt } from "viem";
import { isBaseChain, receiptFeeTermsCovered } from "../evidence/receipt-gas.ts";
import { strategyNavSchema } from "./strategy-nav.ts";

const finite = z.number().finite();
const uint = z.string().regex(/^\d+$/);
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const identity = { episode: z.string().regex(/^episode-[A-Za-z0-9-]+$/).optional(), step: z.number().int().nonnegative().optional(), attempt: z.number().int().nonnegative().optional() };
const side = z.object({ trigger: finite, target: finite, emergency: finite }).strict();
const operation = z.enum(["resizeLong", "resizeShort", "borrow", "repay", "addMargin", "removeMargin", "bridge", "quoteBridge"]);
export const swapQuoteSchema = z.object({
  aggregator: z.enum(["kyberswap", "paraswap", "zerox", "oneinch", "scripted"]), via: z.enum(["service", "library", "scripted"]),
  tokenIn: address, tokenOut: address, tokenInDecimals: z.number().int().min(0).max(36), tokenOutDecimals: z.number().int().min(0).max(36),
  amountIn: uint, amountOut: uint, minAmountOut: uint, slippageBps: finite, gasEstimate: uint.optional(),
}).strict();
export type SwapQuoteEvidence = z.infer<typeof swapQuoteSchema>;
export const telemetrySchemas = {
  idle_bridge_omission: z.strictObject({ bridgeSuppression: bridgeSuppressionSchema, configHash: z.string().regex(/^[a-f0-9]{64}$/) }),
  snapshot: z.object({
    status: z.enum(["fresh", "partial", "unavailable"]), context: z.literal("read"), configHash: z.string().regex(/^[a-f0-9]{64}$/),
    down: z.object({ base: z.boolean(), hl: z.boolean() }).strict(), baseBlock: finite.optional(), hlAt: finite.optional(), hlAccountAtMs: finite.optional(),
    policy: z.object({ collateral: finite, debt: finite, short: finite, margin: finite, freeMargin: finite, wallet: finite, oracle: finite, mark: finite, mid: finite.optional(), ratio: finite, lot: finite, walletCollateral: finite.optional(), perpLeverage: finite.optional(), entryPrice: finite.optional(), inFlight: z.boolean(), cross: z.boolean().optional() }).strict().optional(),
    distances: z.object({ lending: finite.nullable(), perp: finite.nullable() }).strict().optional(), equityUsd: finite.optional(), leverage: finite.nullable().optional(), countedCollateral: finite.optional(), countedWalletUsd: finite.optional(),
    targets: z.object({ targetLtv: finite, perpMarginRatio: finite, leverage: finite, lltv: finite, maintenanceMargin: finite, lending: side, perp: side, relever: finite }).strict().optional(),
    maxNetDeltaRatio: finite.optional(), minTransferUsd: finite.optional(), minRebalanceTransferUsd: finite.optional(), staged: z.object({ chainUsd: finite, hlUsd: finite }).strict().optional(),
    rates: z.object({ borrowAprContinuous: finite.optional(), fundingRateHourly: finite.optional() }).strict().optional(),
    strategyNav: strategyNavSchema.optional(),
  }).strict(),
  plan: z.object({ cashSource: z.enum(["counted-wallet", "bridge-arrival"]).optional(), growthOrder: growthOrderSchema.optional(), bridgeSuppression: bridgeSuppressionSchema.optional(), phase: z.enum(["planned", "replanned"]), kind: z.enum(["none", "emergency", "recentre", "arrival", "hedge", "start", "flat", "image"]), cause: z.enum(["lending", "perp", "both", "leverage", "hedge"]).optional(), stepCount: z.number().int().nonnegative(), configHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  attempt: z.object({ phase: z.enum(["start", "end"]), operation, durationMs: finite.nonnegative().optional(), outcome: z.enum(["done", "partial", "stale", "transient", "refused", "reverted", "unknown", "infeasible", "diverged", "error"]).optional() }).strict(),
  wait: z.object({ phase: z.enum(["start", "end"]), operation: z.enum(["read-retry", "step-retry", "bridge-retry"]), requestedMs: finite.nonnegative(), actualMs: finite.nonnegative().optional(), outcome: z.enum(["ok", "error"]).optional() }).strict(),
  swap_quote: z.object({ stage: z.enum(["initial", "signed"]), txHash: hash.optional(), oracle: finite.optional(), quotes: z.array(swapQuoteSchema).max(8) }).strict(),
  hl_order: z.object({ cloid: z.string().regex(/^0x[0-9a-fA-F]{32}$/), side: z.enum(["buy", "sell"]), size: decimal, limitPrice: decimal, refMid: finite, refMark: finite, slippageBps: finite, reduceOnly: z.boolean() }).strict(),
  hl_response: z.object({ cloid: z.string().regex(/^0x[0-9a-fA-F]{32}$/), status: z.enum(["filled", "refused", "reply-lost"]), oid: finite.optional(), filledSize: finite.optional(), avgPrice: finite.optional(), feeBasis: z.literal("estimate-only") }).strict(),
  evm_receipt: z.object({ txHash: hash, chainId: z.number().int().positive(), blockNumber: uint, blockHash: hash, status: z.enum(["success", "reverted"]), gasUsed: uint, effectiveGasPrice: uint, l1FeeWei: uint.optional(), nativeCostWei: uint, nativeCostIsComplete: z.boolean(), nativeSymbol: z.literal("ETH"), source: z.literal("receipt") }).strict(),
  evm_submission: z.object({ txHash: hash, chainId: z.number().int().positive(), submissionId: z.number().int().positive(), phase: z.enum(["start", "end"]), outcome: z.enum(["acknowledged", "error"]).optional(), durationMs: finite.nonnegative().optional() }).strict(),
  gas_valuation: z.object({ chainId: z.number().int().positive().optional(), nativeWei: uint, status: z.enum(["priced", "unavailable"]), usd: finite.optional(), ethUsd: finite.optional(), priceAtMs: finite.optional(), priceSource: z.literal("hyperliquid-ETH-mark").optional() }).strict(),
} as const;
export type TelemetryKind = keyof typeof telemetrySchemas;
export type TelemetryData<K extends TelemetryKind> = z.infer<(typeof telemetrySchemas)[K]>;
export type TelemetryContext = { episode?: string; step?: number; attempt?: number; oracle?: number; evmChainId?: number; log?: Pick<Logger, "info"> };
const contexts = new AsyncLocalStorage<TelemetryContext>();
export const telemetryProcessRunId = randomUUID();
let eventSeq = 0;
const identitySchema = z.object(identity).strip();
export const telemetryContext = () => contexts.getStore();
export const withTelemetry = <T>(context: TelemetryContext, run: () => T): T => contexts.run({ ...contexts.getStore(), ...context }, run);
export const telemetryClock = () => { try { return performance.now(); } catch { return NaN; } };

/** Lazy projection and validation are inside the guard: even a throwing logger/getter cannot affect trading. */
export function telemetry<K extends TelemetryKind>(log: Pick<Logger, "info"> | undefined, kind: K, data: () => TelemetryData<K>, context: TelemetryContext = {}) {
  try {
    const inherited = { ...contexts.getStore(), ...context };
    const sink = log ?? inherited.log;
    if (!sink) return;
    const value = telemetrySchemas[kind].safeParse(kind === "gas_valuation" ? { ...(inherited.evmChainId && { chainId: inherited.evmChainId }), ...data() } : data());
    const ids = identitySchema.safeParse(inherited);
    if (!value.success || !ids.success) return;
    sink.info(`telemetry.${kind}`, { schemaVersion: 1, observedAtMs: Date.now(), processRunId: telemetryProcessRunId, eventSeq: ++eventSeq, ...ids.data, ...value.data });
  } catch { /* Diagnostics never change an economic outcome. Missing evidence is not a zero measurement. */ }
}

/** Quotes stay in memory until linked to the transaction signed after its final refresh. No calldata is retained. */
const quotes = new WeakMap<object, () => SwapQuoteEvidence[]>();
export function attachQuotes(call: object, read: () => SwapQuoteEvidence[]) { quotes.set(call, read); }
export function emitQuotes(log: Pick<Logger, "info"> | undefined, call: object, stage: "initial" | "signed", txHash?: string) {
  const read = quotes.get(call);
  if (read) telemetry(log, "swap_quote", () => ({ stage, ...(txHash && { txHash }), ...(contexts.getStore()?.oracle !== undefined && { oracle: contexts.getStore()!.oracle }), quotes: read() }));
}

/** Existing receipt only. Missing Base L1 fee leaves a labelled subtotal, never a complete zero L1 charge. */
export function receiptTelemetry(log: Pick<Logger, "info"> | undefined, receipt: TransactionReceipt, chainId: number) {
  telemetry(log, "evm_receipt", () => {
    const l1 = (receipt as { l1Fee?: bigint | null }).l1Fee;
    const extra = receipt as unknown as Record<string, unknown>;
    const complete = receiptFeeTermsCovered(chainId, extra) && (isBaseChain(chainId) ? l1 != null : chainId === 1 || chainId === 11155111);
    return { txHash: receipt.transactionHash, chainId, blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash, status: receipt.status,
      gasUsed: String(receipt.gasUsed), effectiveGasPrice: String(receipt.effectiveGasPrice), ...(l1 != null && { l1FeeWei: String(l1) }),
      nativeCostWei: String(receipt.gasUsed * receipt.effectiveGasPrice + (l1 ?? 0n)), nativeCostIsComplete: complete, nativeSymbol: "ETH", source: "receipt" };
  });
}

let submissionId = 0;
/** Measures exactly the existing RPC send; an acknowledgement does not establish inclusion or success. */
export async function submissionTelemetry<T>(log: Pick<Logger, "info"> | undefined, txHash: string, chainId: number, send: () => Promise<T>): Promise<T> {
  const id = ++submissionId;
  const started = telemetryClock();
  telemetry(log, "evm_submission", () => ({ phase: "start", txHash, chainId, submissionId: id }));
  let outcome: "acknowledged" | "error" = "error";
  try { const result = await send(); outcome = "acknowledged"; return result; }
  finally { telemetry(log, "evm_submission", () => ({ phase: "end", txHash, chainId, submissionId: id, durationMs: telemetryClock() - started, outcome })); }
}

/** Profile labels are already sanitized by profile.ts. This optional file sink retains existing stdout fallback. */
export function profileSink(sample: { event: string; [key: string]: unknown }): boolean {
  const context = contexts.getStore();
  if (!context?.log) return false;
  try {
    const { event, ...fields } = sample;
    context.log.info(event, { ...fields, schemaVersion: 1, processRunId: telemetryProcessRunId, eventSeq: ++eventSeq, ...identitySchema.parse(context) });
  } catch { /* Profiling is non-gating. */ }
  return true;
}
