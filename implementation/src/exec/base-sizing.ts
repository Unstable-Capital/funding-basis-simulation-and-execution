/** Original integer sizing inputs/outputs. Private execution evidence, never fresh funding or a permit. */
import { parseUnits } from "viem";
import { z } from "zod";
import { ORACLE_PRICE_SCALE } from "../markets/morpho/math.ts";
const units = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const signedUnits = z.string().regex(/^(0|-?[1-9][0-9]{0,77})$/);
export const baseSizingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("base-flat-sizing.v1"), sourceBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    positionCollateral: units, walletCollateral: units, debt: units, borrowShares: units, walletLoan: units, oraclePrice: units,
    walletSale: units, fullRepaymentRequired: units.nullable() }),
  z.strictObject({ kind: z.literal("long-sizing.v1"), sourceBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    targetCollateral: units, targetEquity: units, positionCollateral: units, walletCollateral: units, oraclePrice: units,
    supply: units, trade: signedUnits, equity: units, debt: units }),
  z.strictObject({ kind: z.literal("debt-sizing.v1"), sourceBlock: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    targetDebt: units, sourceDebt: units, sourceDebtFrom: z.enum(["context", "action"]), observedDebt: units, walletLoan: units,
    loanDecimals: z.number().int().min(0).max(36), fullRepaymentRequired: units.nullable(), assets: units, repayAll: z.boolean() }),
]);
export type BaseSizing = z.infer<typeof baseSizingSchema>;
export type LongSizingInput = { targetCollateral: bigint; targetEquity: bigint; positionCollateral: bigint; walletCollateral: bigint; oraclePrice: bigint };
/** Same integer rounding and wallet-collateral handling used by Actions.ensureLong. Minimum trade checks stay there. */
export function sizeLong(p: LongSizingInput): { supply: bigint; trade: bigint; equity: bigint; debt: bigint } {
  const delta = p.targetCollateral - p.positionCollateral;
  const supply = delta > 0n ? (p.walletCollateral < delta ? p.walletCollateral : delta) : 0n;
  const sell = delta - supply - (delta > 0n ? 0n : p.walletCollateral);
  const trade = sell < -p.positionCollateral ? -p.positionCollateral : sell;
  const value = trade > 0n ? (trade * p.oraclePrice) / ORACLE_PRICE_SCALE : 0n;
  const equity = p.targetEquity < value ? p.targetEquity : value;
  return { supply, trade, equity, debt: value - equity };
}
export type DebtSizingInput = { targetDebt: bigint; sourceDebt: bigint; walletLoan: bigint; loanDecimals: number; fullRepaymentRequired: bigint | null };
/** Preserve the actual assets/all selection, including the one-cent residual when a full repayment is unaffordable. */
export function sizeDebt(p: DebtSizingInput): { assets: bigint; repayAll: boolean } {
  const delta = p.targetDebt - p.sourceDebt;
  if (delta > 0n) return { assets: delta, repayAll: false };
  if (p.fullRepaymentRequired === null) throw new Error("base-sizing:missing-full-repayment-bound");
  const repayAll = p.targetDebt === 0n && p.walletLoan >= p.fullRepaymentRequired;
  return { assets: repayAll ? 0n : p.targetDebt === 0n ? p.sourceDebt - parseUnits("0.01", p.loanDecimals) : -delta, repayAll };
}
/** Validate stored arithmetic without replacing its original observations with later ones. */
export function validateBaseSizing(input: BaseSizing): void {
  const value = baseSizingSchema.parse(input);
  if (value.kind === "long-sizing.v1") {
    const expected = sizeLong({ targetCollateral: BigInt(value.targetCollateral), targetEquity: BigInt(value.targetEquity),
      positionCollateral: BigInt(value.positionCollateral), walletCollateral: BigInt(value.walletCollateral), oraclePrice: BigInt(value.oraclePrice) });
    if (Object.entries(expected).some(([key, n]) => String(n) !== value[key as keyof typeof expected])) throw new Error("base-sizing:arithmetic-mismatch");
  } else if (value.kind === "base-flat-sizing.v1") {
    const c = BigInt(value.positionCollateral), d = BigInt(value.debt), shares = BigInt(value.borrowShares);
    const sale = BigInt(value.walletCollateral) + (d === 0n ? c : 0n);
    if ((d === 0n) !== (shares === 0n) || BigInt(value.walletSale) !== sale || BigInt(value.oraclePrice) <= 0n ||
      (c === 0n && d > 0n ? value.fullRepaymentRequired === null || BigInt(value.fullRepaymentRequired) <= d || BigInt(value.walletLoan) < BigInt(value.fullRepaymentRequired) : value.fullRepaymentRequired !== null))
      throw new Error("base-sizing:flat-arithmetic-mismatch");
  } else {
    const expected = sizeDebt({ targetDebt: BigInt(value.targetDebt), sourceDebt: BigInt(value.sourceDebt), walletLoan: BigInt(value.walletLoan),
      loanDecimals: value.loanDecimals, fullRepaymentRequired: value.fullRepaymentRequired === null ? null : BigInt(value.fullRepaymentRequired) });
    if (String(expected.assets) !== value.assets || expected.repayAll !== value.repayAll ||
      value.sourceDebtFrom === "action" && value.sourceDebt !== value.observedDebt ||
      value.fullRepaymentRequired !== null && BigInt(value.fullRepaymentRequired) < BigInt(value.observedDebt))
      throw new Error("base-sizing:arithmetic-mismatch");
  }
}
