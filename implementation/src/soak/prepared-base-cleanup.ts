/** Pure cleanup calldata/funding checks. No lifecycle, reservation, signing or send authority. */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, keccak256, type Abi, type Hex } from "viem";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { validateExecutionTerms } from "../markets/execution-terms.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { MORPHO_BLUE, withInterestBuffer } from "../markets/morpho/adapter.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { toAssetsUp } from "../markets/morpho/math.ts";
import { preparedEvmEncoding } from "./base-native-costs.ts";
import type { BaseFundingState } from "./base-funding-state.ts";
import type { PreparedBasePolicy } from "./prepared-base-checks.ts";
import type { FiniteGroupPolicy } from "./finite-stage-groups.ts";
import { usd, usdString } from "./primitives.ts";

const check = (x: unknown): void => { if (!x) throw Error("finite-base:cleanup-refused"); };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const n = BigInt, S = 10n ** 36n, W = 10n ** 18n;
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
export interface CleanupExecutionLimits { maxOracleDeviationBps: number }
function decoded(abi: Abi, data: Hex) {
  const d = decodeFunctionData({ abi, data });
  check(encodeFunctionData({ abi, functionName: d.functionName!, args: d.args }).toLowerCase() === data.toLowerCase());
  return { functionName: d.functionName!, args: (d.args ?? []) as readonly any[] };
}

/** Cleanup facts cannot be supplied to the ordinary request checker. Exact Engine/stop binding is separate. */
export function checkBaseCleanupRequest(r: PreparedEvmRequest, p: PreparedBasePolicy, limits: CleanupExecutionLimits): void {
  try { const captured = structuredClone({ r, p, limits }); request(captured.r, captured.p, captured.limits); } catch { throw Error("finite-base:cleanup-refused"); }
}
function request(r: PreparedEvmRequest, p: PreparedBasePolicy, limits: CleanupExecutionLimits): void {
  check(Number.isInteger(limits.maxOracleDeviationBps) && limits.maxOracleDeviationBps >= 1 && limits.maxOracleDeviationBps <= 1000);
  preparedEvmEncoding(r);
  check(r.chainId === 8453 && r.value === "0" && r.cancelOf === null && same(r.account, p.funding.owner) && r.origin.operation === "resizeLong" && r.builder);
  validateExecutionTerms(r.builder!, r);
  const t = r.builder!.terms, s = r.builder!.sizing, f = p.funding;
  check(s?.kind === "base-flat-sizing.v1"); if (s?.kind !== "base-flat-sizing.v1") throw Error("finite-base:cleanup-refused");
  const C = n(s.positionCollateral), D = n(s.debt), sale = n(s.walletSale);
  if (t.kind === "erc20-approval") {
    const d = decoded(erc20Abi, r.data);
    check(t.owner !== null && same(t.owner!, f.owner) && same(r.to, t.token) && d.functionName === "approve" && same(d.args[0], t.spender) && String(d.args[1]) === t.amount);
    if (same(t.token, f.collateral.address) && same(t.spender, f.executor)) check(sale > 0n && (t.amount === "0" || n(t.amount) === sale));
    else check(same(t.token, f.loan.address) && same(t.spender, MORPHO_BLUE) && C === 0n && D > 0n && s.fullRepaymentRequired !== null &&
      (t.amount === "0" || n(t.amount) === n(s.fullRepaymentRequired!)));
    return;
  }
  if (t.kind === "morpho-authorization") {
    const d = decoded(morphoBlueAbi, r.data);
    check(C > 0n && D > 0n && same(r.to, MORPHO_BLUE) && same(t.owner, f.owner) && same(t.executor, f.executor) &&
      d.functionName === "setAuthorization" && same(d.args[0], f.executor) && d.args[1] === true); return;
  }
  check(t.kind !== "executor-open" && same(t.owner, f.owner));
  const d = decoded(t.kind === "morpho" ? morphoBlueAbi : leverageExecutorAbi, r.data), a = d.args;
  check(same(r.to, t.kind === "morpho" ? MORPHO_BLUE : f.executor));
  if ("market" in t) {
    const m = t.market, params = m.params;
    check(same(m.marketId, f.marketId) && same(m.loan.address, f.loan.address) && m.loan.decimals === f.loan.decimals &&
      same(m.collateral.address, f.collateral.address) && m.collateral.decimals === f.collateral.decimals &&
      same(params.loanToken, f.loan.address) && same(params.collateralToken, f.collateral.address) && params.lltv === f.lltvWad);
    const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [params.loanToken as Hex, params.collateralToken as Hex, params.oracle as Hex, params.irm as Hex, n(params.lltv)]));
    check(same(id, f.marketId));
    for (const k of ["loanToken", "collateralToken", "oracle", "irm"] as const) check(same(a[0][k], params[k]));
    check(String(a[0].lltv) === params.lltv);
  }
  if (t.kind === "morpho") {
    check(same(t.receiver, f.owner) && d.functionName === t.method && same(a[t.method === "withdrawCollateral" ? 2 : 3], f.owner));
    if (t.method === "withdrawCollateral") check(C > 0n && D === 0n && t.assets === s.positionCollateral && t.shares === "0" &&
      String(a[1]) === t.assets && same(a[3], f.owner) && t.pullAllowance === null);
    else check(t.method === "repay" && C === 0n && D > 0n && t.assets === "0" && t.shares === s.borrowShares &&
      a[1] === 0n && String(a[2]) === s.borrowShares && a[4] === "0x" && s.fullRepaymentRequired !== null &&
      t.pullAllowance === s.fullRepaymentRequired && t.observedDebt !== null && n(t.observedDebt!) >= D && n(t.observedDebt!) <= n(s.fullRepaymentRequired!));
    return;
  }
  check(t.kind === "executor-close" || t.kind === "executor-swap");
  if (t.kind !== "executor-close" && t.kind !== "executor-swap") throw Error("finite-base:cleanup-refused");
  const swaps = t.kind === "executor-close" ? a[5] : a[0];
  check(Array.isArray(swaps) && swaps.length === 1 && t.swaps.length === 1);
  const actual = swaps[0], term = t.swaps[0]!;
  check(same(actual.router, term.router) && same(term.router, term.spender) && p.routers.some(x => same(x, term.router)) &&
    !same(term.router, MORPHO_BLUE) && !same(term.router, f.executor) && same(actual.tokenIn, f.collateral.address) &&
    same(term.tokenIn.address, f.collateral.address) && term.tokenIn.decimals === f.collateral.decimals &&
    same(term.tokenOut.address, f.loan.address) && term.tokenOut.decimals === f.loan.decimals && String(actual.amountIn) === term.amountIn &&
    n(term.amountIn) > 0n && n(term.minAmountOut) > 0n && n(term.quotedAmountOut) >= n(term.minAmountOut));
  if (t.kind === "executor-close") {
    check(C > 0n && D > 0n && d.functionName === "close" && t.collateral === s.positionCollateral && term.amountIn === t.collateral &&
      t.repayAssets === "0" && t.repayShares === s.borrowShares && n(t.flash) === withInterestBuffer(D) && n(t.minLoanOut) >= n(t.flash) &&
      term.minAmountOut === t.minLoanOut && n(t.guaranteedKeep) === n(t.minLoanOut) - n(t.flash));
    check(n(t.minLoanOut) >= ceil((C * n(s.oraclePrice) / S) * BigInt(10000 - limits.maxOracleDeviationBps), 10000n));
    check([t.flash, t.repayAssets, t.repayShares, t.collateral, t.minLoanOut].every((x, i) => x === String(a[[1, 2, 3, 4, 6][i]!]))) ;
  } else {
    const fair = sale * n(s.oraclePrice) / S;
    check(sale > 0n && d.functionName === "swap" && term.amountIn === s.walletSale && same(a[1], f.loan.address) &&
      same(t.tokenOut.address, f.loan.address) && t.tokenOut.decimals === f.loan.decimals && String(a[2]) === t.minAmountOut &&
      t.minAmountOut === term.minAmountOut && t.maxDeviationBps === limits.maxOracleDeviationBps && n(t.fairOut) === fair && fair > 0n && n(t.minAmountOut) >= fair * BigInt(10000 - limits.maxOracleDeviationBps) / 10000n);
  }
}

/** Current funding plus worst permitted execution loss at the pinned oracle; never actual P&L or flatness. */
export function checkBaseCleanupFunding(r: PreparedEvmRequest, f: BaseFundingState, p: PreparedBasePolicy, caps: Pick<FiniteGroupPolicy, "maxNotionalUsd">, limits: CleanupExecutionLimits): { economicUsd: string; lossLoanUnits: string } {
  try { const captured = structuredClone({ r, f, p, caps, limits }); return funding(captured.r, captured.f, captured.p, captured.caps, captured.limits); } catch { throw Error("finite-base:cleanup-refused"); }
}
function funding(r: PreparedEvmRequest, f: BaseFundingState, p: PreparedBasePolicy, caps: Pick<FiniteGroupPolicy, "maxNotionalUsd">, limits: CleanupExecutionLimits): { economicUsd: string; lossLoanUnits: string } {
  request(r, p, limits);
  const t = r.builder!.terms, s = r.builder!.sizing!;
  if (s.kind !== "base-flat-sizing.v1") throw Error("finite-base:cleanup-refused");
  check(f.requestSha256 === r.requestSha256 && f.chainId === 8453 && same(f.account, p.funding.owner) && same(f.executor, p.funding.executor) &&
    same(f.marketId, p.funding.marketId) && n(f.block.number) >= BigInt(s.sourceBlock) &&
    same(f.tokens.loan.address, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") && same(f.tokens.loan.address, p.funding.loan.address) && f.tokens.loan.decimals === 6 &&
    same(f.tokens.collateral.address, p.funding.collateral.address) && f.tokens.collateral.decimals === p.funding.collateral.decimals);
  const P = n(f.oraclePrice), C = n(f.position.suppliedCollateralUnits), U = n(f.position.borrowShares), D = n(f.position.debtAtBlockUnits), wallet = n(f.tokens.collateral.walletUnits);
  check(P > 0n && (U === 0n) === (D === 0n));
  const value = (units: bigint) => ceil(units * W, 1000000n), collateralValue = (units: bigint) => ceil(units * P, S);
  const allow = (token: string, spender: string, amount: bigint, maximum?: bigint) => check(f.allowance && same(f.allowance.owner, p.funding.owner) &&
    same(f.allowance.token, token) && same(f.allowance.spender, spender) && n(f.allowance.units) >= amount && (maximum === undefined || n(f.allowance.units) <= maximum));
  let loss = 0n, financing = 0n;
  if (t.kind === "executor-close") {
    const repay = toAssetsUp(U, n(f.accruedMarket.totalBorrowAssets), n(f.accruedMarket.totalBorrowShares));
    check(C > 0n && C === n(t.collateral) && U > 0n && U === n(t.repayShares) && D === repay && repay <= n(t.flash) &&
      n(f.tokens.loan.morphoUnits) >= n(t.flash) && f.executorAuthorized);
    financing = collateralValue(C); loss = financing > n(t.minLoanOut) ? financing - n(t.minLoanOut) : 0n;
  } else if (t.kind === "executor-swap") {
    check(C === 0n && U === 0n && D === 0n && wallet === n(t.swaps[0]!.amountIn));
    allow(p.funding.collateral.address, p.funding.executor, wallet);
    financing = collateralValue(wallet); loss = financing > n(t.minAmountOut) ? financing - n(t.minAmountOut) : 0n;
  } else if (t.kind === "morpho") {
    if (t.method === "withdrawCollateral") check(C === n(t.assets) && U === 0n && D === 0n);
    else {
      const cap = n(s.fullRepaymentRequired!);
      check(C === 0n && U === n(t.shares) && D > 0n && D === toAssetsUp(U, n(f.accruedMarket.totalBorrowAssets), n(f.accruedMarket.totalBorrowShares)) && D <= cap && n(f.tokens.loan.walletUnits) >= cap);
      allow(p.funding.loan.address, MORPHO_BLUE, D, cap);
    }
    financing = t.method === "withdrawCollateral" ? collateralValue(C) : n(s.fullRepaymentRequired!);
  } else if (t.kind === "erc20-approval") financing = same(t.token, p.funding.collateral.address) ? collateralValue(n(t.amount)) : n(t.amount);
  check(value(financing) <= usd(caps.maxNotionalUsd));
  return { economicUsd: usdString(value(loss)), lossLoanUnits: String(loss) };
}
