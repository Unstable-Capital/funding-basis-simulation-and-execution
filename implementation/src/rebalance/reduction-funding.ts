/** Conservative ordinary-reduction funding at one observed snapshot, not a future-price guarantee. */
import { parseUnits } from "viem";
import { feeCap } from "../bridge/config.ts";
import { limitPriceFor, TAKER_FEE } from "../perp/venue.ts";
import { withInterestBuffer } from "../markets/morpho/adapter.ts";
import type { Policy, PolicyState } from "./policy.ts";

export type ReductionFunding =
  | { status: "funded"; collateral: number; usd: number; keep: boolean }
  | { status: "unsupported" | "blocked"; reason: string };

/** Exact rational for a finite nonnegative JS number, including scientific notation. */
function rational(value: number): [bigint, bigint] {
  const [mantissa, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const shift = Number(exponent) - fraction.length;
  const digits = BigInt(whole! + fraction);
  return shift >= 0 ? [digits * 10n ** BigInt(shift), 1n] : [digits, 10n ** BigInt(-shift)];
}

/**
 * Search descending whole lots: the first feasible pair is largest, without assuming monotonicity across
 * minimum-transfer/top-up boundaries or a caller's fee function. Bound CPU work; unsupported is never success.
 * Call only after the original plan already has an executable reduction and an eligible Base→HL transfer.
 */
export function projectReductionFunding(s: PolicyState, p: Policy, upper: number, o: {
  validPair(q: number): boolean;
  plannedTopUp(q: number): number;
  minRepayUsd: number;
  minMarginUsd: number;
}): ReductionFunding {
  const unsupported = (reason: string): ReductionFunding => ({ status: "unsupported", reason });
  const b = p.reductionBounds;
  if (!b || !(s.mid! > 0 && Number.isFinite(s.mid))) return unsupported("missing sale bounds or HL mid");
  if ((s.walletCollateral ?? 0) !== 0) return unsupported("wallet collateral requires separate staging projection");
  const { collateralDecimals: cd, loanDecimals: ld, maxOracleDeviationBps: deviation } = b;
  if (![cd, ld, deviation].every(Number.isInteger) || cd < 0 || cd > 18 || ld !== 6 || deviation < 1 || deviation >= 10_000)
    return unsupported("unsupported token units or oracle bound");
  if (!(b.bridgeFee.maxFeeUsd >= 0 && b.bridgeFee.maxFeeUsd * 1e6 <= Number.MAX_SAFE_INTEGER && b.bridgeFee.maxFeeBps >= 0 && b.bridgeFee.maxFeeBps <= 1000))
    return unsupported("unsupported bridge fee units");
  const n = Math.round(1 / s.lot!);
  const szDecimals = Math.round(Math.log10(n));
  if (!Number.isSafeInteger(n) || 10 ** szDecimals !== n || !(s.short > 0 && s.debt > 0)) return unsupported("unsupported lot or debt shape");
  const top = Math.floor(upper * s.ratio * n + 1e-9);
  if (!Number.isSafeInteger(top) || top > 20_000) return unsupported("projection search exceeds 20000 lots");
  if (![s.collateral * 10 ** cd, s.debt * 10 ** ld].every(v => Number.isFinite(v) && v <= Number.MAX_SAFE_INTEGER))
    return unsupported("snapshot token units exceed safe numeric precision");
  const held = parseUnits(s.collateral.toFixed(cd), cd);
  // Two loan units cover conversion/read rounding; oracle/ratio values are floating snapshot projections.
  const debt = parseUnits(s.debt.toFixed(ld), ld) + 2n;
  // A better accepted quote can switch keepTerms to full repayment. At that discontinuity closeKeeps
  // retains requestedKeep minus this flash buffer; destination funding must cover even that branch.
  const repaymentBuffer = withInterestBuffer(debt) - debt;
  const scale = 10n ** BigInt(ld);
  const minRepay = parseUnits(o.minRepayUsd.toFixed(ld), ld);
  const [oracleNum, oracleDen] = rational(s.oracle);
  const oracleValue = (units: bigint) => units * oracleNum * scale * 999_999_999_999n /
    (oracleDen * 10n ** BigInt(cd) * 1_000_000_000_000n);
  const originalRemaining = parseUnits(upper.toFixed(cd), cd);
  if (originalRemaining >= held || oracleValue(held - originalRemaining) < scale)
    return unsupported("original long sale does not clear the oracle-valued $1 action minimum");
  const ltv = BigInt(Math.floor(p.targets.targetLtv * 1e9));
  const buy = Number(limitPriceFor(s.mid!, "buy", p.slippageBps, szDecimals));
  const usd = (units: bigint) => Number(units) / Number(scale);
  const floorUsdc = (value: number) => Math.floor(Math.max(0, value) * 1e6) / 1e6;
  let supported = false;
  for (let lots = top; lots > 0; lots--) {
    const size = lots / n;
    const q = Number((size / s.ratio).toFixed(cd));
    // Match the actual long target rounding and the short's nearest-lot rule; never exceed the original target.
    if (!(q > 0 && q <= upper && q < s.collateral && size < s.short) || Math.round(q * s.ratio * n) !== lots || !o.validPair(q)) continue;
    const remaining = parseUnits(q.toFixed(cd), cd);
    if (oracleValue(held - remaining) < scale) continue; // ensureLong's actual $1 minimum uses the oracle.
    const sale = oracleValue(held - remaining) * BigInt(10_000 - deviation) / 10_000n - 2n;
    if (sale <= 0n) continue;
    // Full-debt repayment uses a different interest-buffered flash-loan path. Deeper candidates also repay it.
    if (sale >= debt - 2n) break;
    supported = true;
    const capacity = oracleValue(remaining) * ltv / 1_000_000_000n - (debt - sale);
    if (capacity <= 0n) continue;
    const delta = s.short - size;
    const fee = delta * buy * TAKER_FEE;
    const released = (s.margin - fee) * (1 - size / s.short);
    const baseMargin = s.margin - fee - released;
    const free = s.freeMargin + released - delta * Math.max(0, buy - s.mark);
    if (!(free >= 0 && baseMargin > 0)) continue;
    const topUp = floorUsdc(Math.min(free, o.plannedTopUp(q)));
    const immediate = topUp >= 0.01 ? topUp : 0; // The engine skips margin actions below one cent.
    const keepCapacity = capacity < sale - minRepay ? capacity : sale - minRepay;
    for (const keep of p.keepOnShrink === false ? [false] : [true, false]) {
      const amountUnits = keep ? keepCapacity : capacity;
      if (amountUnits <= 0n) continue;
      const amount = usd(amountUnits);
      // Same integer cap as dispatch; evaluated at the largest possible staged amount (monotone config cap).
      const routeFee = usd(feeCap(b.bridgeFee, amountUnits));
      if (!(amount >= p.minTransferUsd && amount > routeFee)) continue;
      const guaranteedAmount = keep ? amount - usd(repaymentBuffer) : amount;
      // Engine sends only actual staged cash. A branch change must not put that transfer below its minimum.
      if (guaranteedAmount < p.minTransferUsd || guaranteedAmount <= routeFee) continue;
      const afterArrival = floorUsdc(free - immediate + floorUsdc(guaranteedAmount - routeFee));
      const added = afterArrival >= o.minMarginUsd ? afterArrival : 0;
      if (baseMargin + immediate + added >= p.targets.perpMarginRatio * size * s.mark)
        return { status: "funded", collateral: q, usd: amount, keep };
    }
  }
  return supported ? { status: "blocked", reason: "no supported pair funds target margin after sale/IOC/bridge bounds" }
    : unsupported("no positive-debt executable candidate (full repayment is not projected)");
}
