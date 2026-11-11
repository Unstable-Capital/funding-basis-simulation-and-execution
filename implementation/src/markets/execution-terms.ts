/** Private builder facts used for preparation/cost checks. These are not telemetry or independent authorization. */
import { keccak256, type Address, type Hex } from "viem";
import { z } from "zod";
import { baseSizingSchema, validateBaseSizing, type BaseSizing } from "../exec/base-sizing.ts";
import type { MarketConfig } from "../config/schema.ts";
import type { MarketParams } from "./morpho/adapter.ts";
import type { Call } from "./types.ts";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const units = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const token = z.strictObject({ address, decimals: z.number().int().min(0).max(36) });
const market = z.strictObject({ marketId: z.string().regex(/^0x[0-9a-fA-F]{64}$/), loan: token, collateral: token,
  params: z.strictObject({ loanToken: address, collateralToken: address, oracle: address, irm: address, lltv: units }) });
const swap = z.strictObject({ router: address, spender: address, tokenIn: token, tokenOut: token, amountIn: units, quotedAmountOut: units, minAmountOut: units });
export const executionTermsSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("executor-swap"), owner: address, tokenOut: token, minAmountOut: units, fairOut: units,
    maxDeviationBps: z.number().int().min(0).max(9999), swaps: z.array(swap).length(1) }),
  z.strictObject({ kind: z.literal("erc20-approval"), token: address, owner: address.nullable(), spender: address, amount: units }),
  z.strictObject({ kind: z.literal("morpho-authorization"), owner: address, executor: address, authorized: z.literal(true) }),
  z.strictObject({ kind: z.literal("morpho"), method: z.enum(["supplyCollateral", "withdrawCollateral", "borrow", "repay"]), market, owner: address,
    receiver: address, assets: units, shares: units, pullAllowance: units.nullable(), observedDebt: units.nullable() }),
  z.strictObject({ kind: z.literal("executor-open"), market, owner: address, equityToken: token, equity: units, debt: units,
    minCollateral: units, swaps: z.array(swap).min(1).max(2) }),
  z.strictObject({ kind: z.literal("executor-close"), market, owner: address, collateral: units, flash: units, repayAssets: units, repayShares: units,
    minLoanOut: units, guaranteedKeep: units, swaps: z.array(swap).length(1) }),
]);
export type ExecutionTerms = z.infer<typeof executionTermsSchema>;
export interface BuilderExecutionTerms {
  schemaVersion: 1;
  kind: "builder-execution-terms.v1";
  to: Address;
  calldataHash: Hex;
  terms: ExecutionTerms;
  /** Original resolved action sizing; optional for non-engine/legacy builders, required by finite registration. */
  sizing?: BaseSizing;
}
const bindingSchema = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("builder-execution-terms.v1"),
  to: address, calldataHash: z.string().regex(/^0x[0-9a-f]{64}$/), terms: executionTermsSchema, sizing: baseSizingSchema.optional() });
export function validateExecutionTerms(value: BuilderExecutionTerms, final: Pick<Call, "to" | "data">): void {
  bindingSchema.parse(value);
  if (value.sizing) validateBaseSizing(value.sizing);
  if (value.to.toLowerCase() !== final.to.toLowerCase() || value.calldataHash !== keccak256(final.data)) throw new Error("builder_execution_terms_mismatch");
}
const built = new WeakMap<Call, BuilderExecutionTerms>();
function freeze<T>(x: T): T { if (x && typeof x === "object") { for (const v of Object.values(x)) freeze(v); Object.freeze(x); } return x; }
export function marketExecutionTerms(config: MarketConfig, params: MarketParams): z.infer<typeof market> {
  if (params.loanToken.toLowerCase() !== config.loan.address.toLowerCase() || params.collateralToken.toLowerCase() !== config.collateral.address.toLowerCase())
    throw new Error("builder_market_token_mismatch");
  return { marketId: config.marketId, loan: { address: config.loan.address, decimals: config.loan.decimals },
    collateral: { address: config.collateral.address, decimals: config.collateral.decimals },
    params: { loanToken: params.loanToken, collateralToken: params.collateralToken, oracle: params.oracle, irm: params.irm, lltv: String(params.lltv) } };
}
/** Publish from the same local builder result that encoded data. A refresh may replace only this call's binding. */
export function setExecutionTerms(call: Call, to: Address, data: Hex, terms: ExecutionTerms): void {
  const detached = executionTermsSchema.parse(structuredClone(terms));
  if (Buffer.byteLength(JSON.stringify(detached)) > 16_384) throw new Error("builder_execution_terms_too_large");
  const sizing = built.get(call)?.sizing;
  built.set(call, freeze({ ...(sizing && { sizing }), schemaVersion: 1, kind: "builder-execution-terms.v1", to: address.parse(to) as Address, calldataHash: keccak256(data), terms: detached }));
}
export function withExecutionTerms(call: Call, terms: ExecutionTerms): Call { setExecutionTerms(call, call.to, call.data, terms); return call; }
/** Null explicitly means unsupported/missing. A mismatched existing descriptor is never silently ignored. */
export function executionTermsFor(call: Call, final: Pick<Call, "to" | "data">): BuilderExecutionTerms | null {
  const value = built.get(call);
  if (!value) return null;
  validateExecutionTerms(value, final);
  return value;
}

/** Attach the same detached sizing to all real builder calls in an action; unsupported builders stay unsupported. */
export function bindExecutionSizing(calls: readonly Call[], input: BaseSizing): void {
  const sizing = freeze(baseSizingSchema.parse(structuredClone(input))); validateBaseSizing(sizing);
  for (const call of calls) {
    const previous = built.get(call);
    if (previous) { validateExecutionTerms(previous, call); built.set(call, freeze({ ...previous, sizing })); }
  }
}
