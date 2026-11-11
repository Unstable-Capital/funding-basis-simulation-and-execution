/** Pure SDK identity and nominal cost arithmetic for the finite HL owner. No source or dispatch authority. */
import { OrderRequest, UpdateIsolatedMarginRequest, UpdateLeverageRequest } from "@nktkas/hyperliquid/api/exchange";
import { canonicalize, createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { parse } from "valibot";
import { hashTypedData, zeroAddress } from "viem";
import { z } from "zod";
import { configHash } from "../engine/types.ts";
import { checkHlSizingAction } from "../exec/hl-sizing.ts";
import type { PreparedHlRequest } from "../perp/preparation.ts";
import type { HlAccountObservation } from "./hl-account-source.ts";
import { exact, positiveDecimal, unsigned } from "./hl-account-decode.ts";
import { usd, usdString } from "./primitives.ts";

export const preparedHlPolicySchema = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("finite-hl-preparation-policy.v1"),
  network: z.enum(["mainnet", "testnet"]), account: z.string().regex(/^0x[0-9a-fA-F]{40}$/), coin: z.enum(["BTC", "ETH"]),
  asset: z.number().int().min(0).max(1000), szDecimals: z.number().int().min(0).max(8), engineMaxLeverage: z.number().int().min(1).max(1000),
  accountPolicySha256: z.string().regex(/^[a-f0-9]{64}$/), orderPolicySha256: z.string().regex(/^[a-f0-9]{64}$/),
  maximumFeeRate: unsigned, minimumFeeReserveUsd: unsigned, feeBufferBps: z.number().int().min(0).max(10000),
  feeReservationKind: z.literal("nominal-reference-notional"), overrunStop: z.literal("combined-action-ceiling") });
export type PreparedHlPolicy = z.infer<typeof preparedHlPolicySchema>;
export interface NominalHlCost {
  schemaVersion: 1; kind: "finite-hl-nominal-cost.v1"; requestSha256: string; sourceSha256: string;
  referencePrice: string | null; effectiveFeeRate: string | null; adverseUsd: string; nominalFeeUsd: string; ceilingUsd: string;
  feeBound: "nominal-not-guaranteed" | "not-applicable";
}
const check = (x: unknown): void => { if (!x) throw Error("finite-hl:request-mismatch"); };
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;

/** Require the exact installed SDK action order, hashes, owner identity and calculation witness. */
export function checkPreparedHlRequest(r: PreparedHlRequest, p: PreparedHlPolicy): void {
  const { requestSha256, ...body } = r;
  check(r.schemaVersion === 1 && r.kind === "prepared-hl-request.v1" && requestSha256 === configHash(body) &&
    r.network === p.network && r.account.toLowerCase() === p.account.toLowerCase() && r.signer.toLowerCase() === p.account.toLowerCase() &&
    Number.isSafeInteger(r.nonce) && r.nonce > 0 && Number.isSafeInteger(r.expiresAfter) && r.expiresAfter >= r.nonce && r.expiresAfter - r.nonce <= 60000);
  const schema = r.action.type === "order" ? OrderRequest.entries.action : r.action.type === "updateIsolatedMargin" ? UpdateIsolatedMarginRequest.entries.action :
    r.action.type === "updateLeverage" ? UpdateLeverageRequest.entries.action : undefined;
  check(schema); if (!schema) throw Error("finite-hl:request-mismatch");
  const action = canonicalize(schema, parse(schema, r.action));
  check(JSON.stringify(action) === JSON.stringify(r.action) && r.sizing);
  if (!r.sizing) throw Error("finite-hl:request-mismatch");
  const sizing = checkHlSizingAction(r.sizing, r.action, r.origin);
  check(sizing.decisions.every(d => d.reading.market.asset === p.asset && d.reading.market.coin === p.coin && d.reading.market.szDecimals === p.szDecimals && d.reading.market.maxLeverage === p.engineMaxLeverage));
  const connectionId = createL1ActionHash({ action: r.action, nonce: r.nonce, expiresAfter: r.expiresAfter });
  check(r.actionHash === connectionId && r.typedDataHash === hashTypedData({ domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] }, primaryType: "Agent",
    message: { source: p.network === "mainnet" ? "a" : "b", connectionId } }));
}

/** Caller must obtain o through its actual owned account source before persistence. A self-consistent hash is insufficient. */
export function nominalHlCost(r: PreparedHlRequest, o: HlAccountObservation, p: PreparedHlPolicy, maxNotionalUsd: string): NominalHlCost {
  checkPreparedHlRequest(r, p);
  const { sha256, ...body } = o, reading = { ...o.reading, source: { kind: "hl-account-source.v1", sourceId: o.sourceId, policySha256: o.policySha256, observationSha256: sha256 } };
  check(sha256 === configHash(body) && o.policySha256 === p.accountPolicySha256 && o.network === p.network && o.account.toLowerCase() === p.account.toLowerCase() &&
    o.coin === p.coin && o.asset === p.asset && configHash(reading) === configHash(r.sizing!.decisions.at(-1)!.reading));
  if (r.action.type !== "order") return { schemaVersion: 1, kind: "finite-hl-nominal-cost.v1", requestSha256: r.requestSha256, sourceSha256: sha256,
    referencePrice: null, effectiveFeeRate: null, adverseUsd: "0", nominalFeeUsd: "0", ceilingUsd: "0", feeBound: "not-applicable" };
  const order = (r.action.orders as { s: string; p: string; b: boolean }[])[0]!, size = exact(positiveDecimal.parse(order.s)), limit = exact(positiveDecimal.parse(order.p));
  const price = o.facts.context.midPx ?? o.facts.context.markPx, rate = o.facts.fees.userCrossRate;
  const reference = exact(positiveDecimal.parse(price)), feeRate = exact(unsigned.parse(rate));
  check(feeRate <= exact(p.maximumFeeRate) && size * reference <= usd(maxNotionalUsd) * 10n ** 42n);
  const priceDifference = order.b ? limit - reference : reference - limit;
  const adverse = ceil(size * (priceDifference > 0n ? priceDifference : 0n), 10n ** 42n);
  const fee = ceil(size * (reference > limit ? reference : limit) * feeRate * BigInt(10000 + p.feeBufferBps), 10n ** 76n);
  const minimum = ceil(exact(p.minimumFeeReserveUsd), 10n ** 12n), reservedFee = fee > minimum ? fee : minimum;
  return { schemaVersion: 1, kind: "finite-hl-nominal-cost.v1", requestSha256: r.requestSha256, sourceSha256: sha256, referencePrice: price,
    effectiveFeeRate: rate, adverseUsd: usdString(adverse), nominalFeeUsd: usdString(reservedFee), ceilingUsd: usdString(adverse + reservedFee), feeBound: "nominal-not-guaranteed" };
}
