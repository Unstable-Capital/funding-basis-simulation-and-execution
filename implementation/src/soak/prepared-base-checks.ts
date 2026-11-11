/** Concrete checks used by the finite registrar and its physical gate. No signing or RPC here. */
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Abi, type Hex } from "viem";
import { z } from "zod";
import { validateExecutionTerms } from "../markets/execution-terms.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { toAssetsUp, toSharesDown } from "../markets/morpho/math.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import type { BaseFundingPolicy, BaseFundingState } from "./base-funding-state.ts";
import type { FiniteGroupPolicy } from "./finite-stage-groups.ts";
import { usd, usdString } from "./primitives.ts";
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/), units = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
export const preparedBasePolicySchema = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("finite-base-preparation-policy.v1"),
  funding: z.unknown(), executorCodeHash: z.string().regex(/^0x[0-9a-f]{64}$/), routers: z.array(addr).min(1).max(8), maxLtvWad: units,
  valuationBasis: z.literal("nominal-usdc-funding-oracle.v1") });
export type PreparedBasePolicy = Omit<z.infer<typeof preparedBasePolicySchema>, "funding"> & { funding: BaseFundingPolicy };
const check = (x: unknown): void => { if (!x) throw Error("finite-base:request-refused"); };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const n = BigInt, S = 10n ** 36n, W = 10n ** 18n;
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const positive = (a: bigint) => a > 0n ? a : 0n;
function decoded(abi: Abi, data: Hex): { functionName: string; args: readonly any[] } {
  const d = decodeFunctionData({ abi, data });
  check(encodeFunctionData({ abi, functionName: d.functionName!, args: d.args }).toLowerCase() === data.toLowerCase());
  return { functionName: d.functionName!, args: d.args ?? [] };
}
/** Exact calldata and original sizing relations; the registrar additionally matches sizing to the journaled plan. */
export function checkBaseRequest(r: PreparedEvmRequest, p: PreparedBasePolicy): void {
  check(r.builder && r.builder.sizing && r.cancelOf === null && same(r.account, p.funding.owner)); validateExecutionTerms(r.builder!, r);
  const t = r.builder!.terms, s = r.builder!.sizing!, f = p.funding;
  // Protected cleanup is a separate admission path; new builder facts never expand ordinary authority.
  if (s.kind === "base-flat-sizing.v1" || t.kind === "executor-swap") throw Error("finite-base:cleanup-not-ordinary");
  const long = s.kind === "long-sizing.v1", operation = r.origin.operation;
  check(long ? operation === "resizeLong" : ["borrow", "repay"].includes(operation) && !s.repayAll);
  if (t.kind === "erc20-approval") {
    const d = decoded(erc20Abi, r.data); check(same(r.to, t.token) && d.functionName === "approve" && same(d.args[0], t.spender) && String(d.args[1]) === t.amount);
    const expected = long ? same(t.token, f.collateral.address) && same(t.spender, MORPHO_BLUE) ? s.supply
      : same(t.token, f.loan.address) && same(t.spender, f.executor) ? s.equity : null
      : operation === "repay" && same(t.token, f.loan.address) && same(t.spender, MORPHO_BLUE) ? s.assets : null;
    check(expected !== null && n(expected!) > 0n && (t.amount === "0" || t.amount === expected)); return;
  }
  if (t.kind === "morpho-authorization") {
    const d = decoded(morphoBlueAbi, r.data); check(long && same(r.to, MORPHO_BLUE) && same(t.owner, f.owner) && same(t.executor, f.executor) &&
      d.functionName === "setAuthorization" && same(d.args[0], f.executor) && d.args[1] === true); return;
  }
  const d = decoded(t.kind === "morpho" ? morphoBlueAbi : leverageExecutorAbi, r.data), a = d.args;
  check(same(t.owner, f.owner) && same(r.to, t.kind === "morpho" ? MORPHO_BLUE : f.executor));
  for (const k of ["loanToken", "collateralToken", "oracle", "irm"] as const) check(same(a[0][k], t.market.params[k]));
  check(String(a[0].lltv) === t.market.params.lltv && same(t.market.marketId, f.marketId));
  if (t.kind === "morpho") {
    check(d.functionName === t.method && t.shares === "0" && same(t.owner, f.owner) && same(t.receiver, f.owner) && String(a[1]) === t.assets);
    if (t.method === "supplyCollateral") check(long && t.assets === s.supply && same(a[2], f.owner) && a[3] === "0x");
    else {
      if (s.kind !== "debt-sizing.v1") throw Error("finite-base:request-refused");
      check(t.method === operation && t.assets === s.assets && a[2] === 0n && same(a[3], f.owner));
      check(t.method === "borrow" ? same(a[4], f.owner) && n(s.targetDebt) > n(s.sourceDebt) : t.method === "repay" && a[4] === "0x" && n(s.targetDebt) < n(s.sourceDebt));
    }
    check(n(t.assets) > 0n); return;
  }
  check(long); if (!long) throw Error();
  const swaps = t.kind === "executor-open" ? a[4] : a[5];
  check(swaps.length === t.swaps.length);
  for (let i = 0; i < swaps.length; i++) {
    const actual = swaps[i], term = t.swaps[i]!;
    check(same(actual.router, term.router) && same(actual.tokenIn, term.tokenIn.address) && String(actual.amountIn) === term.amountIn &&
      same(term.router, term.spender) && p.routers.some(x => same(x, term.router)) && !same(term.router, MORPHO_BLUE));
    check(same(term.tokenIn.address, t.kind === "executor-open" ? f.loan.address : f.collateral.address) &&
      same(term.tokenOut.address, t.kind === "executor-open" ? f.collateral.address : f.loan.address));
  }
  if (t.kind === "executor-open") {
    check(d.functionName === "open" && same(a[1], f.loan.address) && same(t.equityToken.address, f.loan.address) &&
      String(a[2]) === t.equity && String(a[3]) === t.debt && String(a[5]) === t.minCollateral &&
      t.equity === s.equity && t.debt === s.debt && n(s.trade) > 0n && n(t.debt) > 0n && n(t.minCollateral) > 0n);
    check(t.swaps.reduce((sum, x) => sum + n(x.amountIn), 0n) === n(t.equity) + n(t.debt));
  } else {
    check(d.functionName === "close" && [t.flash, t.repayAssets, t.repayShares, t.collateral, t.minLoanOut].every((x, i) => x === String(a[[1, 2, 3, 4, 6][i]!]))) ;
    check(n(s.trade) < 0n && n(t.collateral) === -n(s.trade) && t.swaps[0]!.amountIn === t.collateral && n(t.flash) > 0n && n(t.minLoanOut) >= n(t.flash));
    check(n(t.guaranteedKeep) === n(t.minLoanOut) - n(t.flash));
  }
}
/** Funding and fixed-oracle loss envelope. This is not an actual fee or a market-valued P&L observation. */
export function checkBaseFunding(r: PreparedEvmRequest, f: BaseFundingState, policy: PreparedBasePolicy, caps: FiniteGroupPolicy): { economicUsd: string; lossLoanUnits: string } {
  checkBaseRequest(r, policy);
  const t = r.builder!.terms, P = n(f.oraclePrice), decimals = f.tokens.loan.decimals;
  check(same(f.tokens.loan.address, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") && decimals === 6 && f.requestSha256 === r.requestSha256);
  const cap = usd(caps.maxNotionalUsd), valueUsd = (loan: bigint) => ceil(loan * W, 10n ** BigInt(decimals));
  const held = n(f.position.suppliedCollateralUnits), debt = n(f.position.debtAtBlockUnits), maxLtv = n(policy.maxLtvWad);
  check(maxLtv > 0n && maxLtv < n(f.params.lltv));
  // Morpho rounds collateral valuation down and debt up after changing BOTH market totals and owner shares.
  const A = n(f.accruedMarket.totalBorrowAssets), T = n(f.accruedMarket.totalBorrowShares), U = n(f.position.borrowShares);
  const borrowedDebt = (assets: bigint) => {
    const minted = ceil(assets * (T + 1_000_000n), A + 1n);
    return toAssetsUp(U + minted, A + assets, T + minted);
  };
  const repaidDebt = (assets: bigint, shares: bigint) => {
    check(assets <= A && shares <= U && shares <= T);
    return toAssetsUp(U - shares, A - assets, T - shares);
  };
  const risk = (collateral: bigint, resultingDebt: bigint) => check(resultingDebt <= (collateral * P / S) * maxLtv / W);
  const allowance = (amount: bigint, token: string, spender: string) => check(f.allowance && same(f.allowance.token, token) && same(f.allowance.spender, spender) && n(f.allowance.units) >= amount);
  let loss = 0n, financing = 0n;
  if (t.kind === "morpho") {
    const a = n(t.assets); financing = t.method === "supplyCollateral" ? ceil(a * P, S) : a;
    if (t.method === "supplyCollateral") { check(n(f.tokens.collateral.walletUnits) >= a); allowance(a, f.tokens.collateral.address, MORPHO_BLUE); }
    else if (t.method === "repay") {
      check(n(f.tokens.loan.walletUnits) >= a && a <= debt); allowance(a, f.tokens.loan.address, MORPHO_BLUE);
      const shares = toSharesDown(a, n(f.accruedMarket.totalBorrowAssets), n(f.accruedMarket.totalBorrowShares)); check(shares > 0n && shares <= n(f.position.borrowShares));
    } else if (t.method === "borrow") { check(n(f.marketAvailableAssetsUnits) >= a && n(f.tokens.loan.morphoUnits) >= a); risk(held, borrowedDebt(a)); }
    else throw Error("finite-base:unsupported-method");
  } else if (t.kind === "executor-open") {
    const E = n(t.equity), B = n(t.debt), C = n(t.minCollateral); financing = E + B;
    check(f.executorAuthorized && n(f.tokens.loan.walletUnits) >= E && n(f.tokens.loan.morphoUnits) >= B && n(f.marketAvailableAssetsUnits) >= B);
    allowance(E, f.tokens.loan.address, policy.funding.executor); risk(held + C, borrowedDebt(B)); loss = positive(E + B - C * P / S);
  } else if (t.kind === "executor-close") {
    const C = n(t.collateral), flash = n(t.flash), shares = n(t.repayShares), assets = n(t.repayAssets);
    check(f.executorAuthorized && C <= held && n(f.tokens.loan.morphoUnits) >= flash && (shares > 0n ? assets === 0n && shares <= n(f.position.borrowShares) : assets > 0n && assets <= debt));
    const repay = shares > 0n ? toAssetsUp(shares, n(f.accruedMarket.totalBorrowAssets), n(f.accruedMarket.totalBorrowShares)) : assets;
    const burned = shares > 0n ? shares : toSharesDown(assets, A, T);
    check(repay <= flash && burned > 0n); risk(held - C, repaidDebt(repay, burned)); financing = ceil(C * P, S); loss = positive(financing - n(t.minLoanOut));
  }
  if (t.kind === "erc20-approval") financing = same(t.token, policy.funding.collateral.address) ? ceil(n(t.amount) * P, S) : n(t.amount);
  check(valueUsd(financing) <= cap);
  return { economicUsd: usdString(valueUsd(loss)), lossLoanUnits: String(loss) };
}
