/** Deterministic cost arithmetic. The caller must authenticate owned source evidence before ledger use. */
import { configHash } from "../engine/types.ts";
import type { BaseReceiptCostObservation } from "./base-receipt-costs.ts";
import { decimal, exact, positiveDecimal } from "./hl-account-decode.ts";
import type { HlOrderObservation } from "./hl-order-source.ts";
import type { VerifiedCost } from "./ledger-types.ts";
import type { ActionKey } from "./types.ts";
import { byteHash } from "./finite-storage-io.ts";
import { usd, usdString } from "./primitives.ts";

/** These are calculated facts, not authenticated ledger authority or a reservation-release proof. */
export interface ExecutionCostCalculation {
  components: VerifiedCost[];
  coverage: "complete" | "partial";
  gaps: string[];
}
const check = (ok: unknown): void => { if (!ok) throw Error("execution-costs:invalid-evidence"); };
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
const units = (v: string): bigint => { check(/^(0|[1-9][0-9]{0,95})$/.test(v)); return BigInt(v); };
const uint = (v: number): boolean => Number.isSafeInteger(v) && v >= 0;
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
const finish = (components: VerifiedCost[], gaps: string[]): ExecutionCostCalculation => ({ components,
  coverage: gaps.length ? "partial" : "complete", gaps: [...new Set(gaps)].sort() });

/** Native costs only. Reverted transactions still pay gas. Swap economics are a separate, unresolved component. */
export function baseReceiptCosts(key: ActionKey, o: BaseReceiptCostObservation, minimumConfirmations: number): ExecutionCostCalculation {
  const { sha256, ...body } = o;
  check(sha256 === configHash(body) && o.schemaVersion === 1 && o.kind === "base-receipt-cost.v1" &&
    key.kind === "evm" && key.chainId === 8453 && o.chainId === 8453 && key.account.toLowerCase() === o.account.toLowerCase() &&
    key.transactionHash.toLowerCase() === o.transactionHash.toLowerCase() && uint(minimumConfirmations) && minimumConfirmations >= 1 && minimumConfirmations <= 100);
  if (key.kind !== "evm") throw Error("execution-costs:invalid-evidence");
  if (!["verified", "incomplete"].includes(o.status) || !o.block || !o.receipt) return finish([], ["receipt-unavailable"]);
  const r = o.receipt, b = o.block;
  check(uint(b.confirmations) && uint(b.transactionIndex) && units(b.number) >= 0n && units(b.timestampSeconds) >= 0n && /^0x[0-9a-fA-F]{64}$/.test(b.hash));
  if (b.confirmations < minimumConfirmations) return finish([], ["receipt-confirmations-incomplete"]);
  const execution = units(r.executionWei);
  check(units(r.gasUsed) > 0n && units(r.effectiveGasPriceWei) > 0n && execution === units(r.gasUsed) * units(r.effectiveGasPriceWei));
  if (r.fxCeilingUsdPerEth === null) return finish([], ["historical-fx-unavailable"]);
  const fx = usd(r.fxCeilingUsdPerEth); check(fx > 0n && o.source !== null);
  const components: VerifiedCost[] = [], gaps: string[] = [...o.reasonCodes];
  for (const [component, amount, name] of [
    ["execution-gas", r.executionWei, "execution"], ["l1-data-gas", r.l1DataWei, "l1-data"], ["other-reviewed", r.operatorWei, "operator"],
  ] as const) {
    if (amount === null) { gaps.push(`${name}-fee-unavailable`); continue; }
    const n = units(amount); if (n === 0n) continue;
    components.push({ signedKey: structuredClone(key), component, nativeAsset: "ETH", chainId: 8453, decimals: 18,
      amountUnits: String(n), chargedUsd: usdString(ceil(n * fx, 10n ** 18n)), pricingStatus: "conservative-bounded",
      externalCostId: `base:8453:${key.transactionHash.toLowerCase()}:${name}` });
  }
  if (r.totalWei === null) gaps.push("native-total-incomplete");
  else {
    check(r.l1DataWei !== null && r.operatorWei !== null && units(r.totalWei) === execution + units(r.l1DataWei!) + units(r.operatorWei!));
    check(r.totalUsd === usdString(ceil(units(r.totalWei) * fx, 10n ** 18n)) && r.usdPricingStatus === "conservative-bounded");
  }
  if (o.status !== "verified") gaps.push("native-source-incomplete");
  return finish(components, gaps);
}

/**
 * Gross positive USDC fill fees and adverse execution versus the ORIGINAL prepared reference.
 * A fee already includes builderFee. Rebates, favorable fills and closedPnl never offset costs.
 * Exact fee units use 30 decimal accounting precision, not an assertion about token transfer precision.
 * An incomplete quantity observation may yield individual fee components, but no aggregate slippage component:
 * the ledger's singular per-order component cannot be upgraded later under another local ID.
 */
export function hlOrderCosts(key: ActionKey, o: HlOrderObservation, originalReferencePrice: string): ExecutionCostCalculation {
  const { sha256, ...body } = o, k = o.key;
  check(sha256 === configHash(body) && o.schemaVersion === 1 && o.kind === "hl-order-observation.v1" &&
    key.kind === "hl-order" && key.network === o.network && key.account.toLowerCase() === o.account.toLowerCase() &&
    key.cloid.toLowerCase() === k.cloid.toLowerCase() && key.nonce === String(k.signed?.nonce) && key.expiresAt === new Date(k.expiresAfter).toISOString() &&
    o.keyJsonSha256 === byteHash(o.keyJson) && same(JSON.parse(o.keyJson), k) && o.keySha256 === configHash(k) && o.terminalCoverage === "verified");
  if (key.kind !== "hl-order") throw Error("execution-costs:invalid-evidence");
  const reference = exact(positiveDecimal.parse(originalReferencePrice)), t = o.terminal.order, components: VerifiedCost[] = [], gaps: string[] = [];
  check(uint(t.oid) && t.cloid.toLowerCase() === k.cloid.toLowerCase() && t.coin === o.coin && t.side === (k.side === "sell" ? "A" : "B"));
  const seen = new Set<number>(); let quantity = 0n, adverse = 0n, fees = 0n, net = 0n, rebates = 0n;
  for (const f of o.fills) {
    check(uint(f.tid) && !seen.has(f.tid) && f.oid === t.oid && f.coin === o.coin && f.side === t.side &&
      (f.cloid === undefined || f.cloid.toLowerCase() === k.cloid.toLowerCase())); seen.add(f.tid);
    const size = exact(positiveDecimal.parse(f.sz)), price = exact(positiveDecimal.parse(f.px)); quantity += size;
    const diff = k.side === "buy" ? price - reference : reference - price; if (diff > 0n) adverse += diff * size;
    if (f.feeToken !== "USDC" || f.fee === undefined || (f.feeTrialEscrow !== undefined && exact(f.feeTrialEscrow) !== 0n)) { gaps.push("fill-fees-incomplete"); continue; }
    const fee = exact(decimal.parse(f.fee)); net += fee;
    if (fee <= 0n) { rebates -= fee; continue; }
    fees += fee;
    components.push({ signedKey: structuredClone(key), component: "hl-fill-fee", nativeAsset: "USDC", chainId: null, decimals: 30,
      amountUnits: String(fee), chargedUsd: usdString(ceil(fee, 10n ** 12n)), pricingStatus: "measured",
      externalCostId: `hl:${o.network}:${o.account.toLowerCase()}:${t.oid}:${f.tid}` });
  }
  check(quantity === exact(o.matchedSize) && quantity <= exact(o.terminalFilledSize));
  if (o.quantityCoverage === "verified") {
    check(quantity === exact(o.terminalFilledSize) && quantity === exact(t.origSz) - exact(t.sz));
    const charged = ceil(adverse, 10n ** 42n);
    if (charged > 0n) components.push({ signedKey: structuredClone(key), component: "swap-loss-bound", nativeAsset: "USD", chainId: null, decimals: 18,
      amountUnits: String(charged), chargedUsd: usdString(charged), pricingStatus: "conservative-bounded",
      externalCostId: `hl:${o.network}:${o.account.toLowerCase()}:${t.oid}:adverse-execution` });
  } else gaps.push("fill-quantities-incomplete");
  if (o.feeCoverage === "verified-usdc") {
    check(o.quantityCoverage === "verified" && !gaps.includes("fill-fees-incomplete") && o.feeTotals !== null &&
      exact(o.feeTotals!.grossPositiveUsdc) === fees && exact(o.feeTotals!.netUsdc) === net && exact(o.feeTotals!.rebateUsdc) === rebates);
  } else gaps.push("fill-fees-incomplete");
  return finish(components.sort((a, b) => a.externalCostId.localeCompare(b.externalCostId)), gaps);
}
