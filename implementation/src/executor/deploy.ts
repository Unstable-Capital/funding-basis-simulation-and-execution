/**
 * Deploying the strategy wallet's LeverageExecutor and proving it with a canary (`lfa deploy`, `npm run deploy`), on a
 * Venue: cli/venue.ts rehearseThenExecute deploys it (or reuses and verifies the one recorded in state) on a fork as
 * the real address, then, with --execute, live. On that venue: the executor is verified (owner, Morpho), every
 * aggregator router of the chain is allow-listed (routersFor), Morpho's authorization for it is given, and a canary
 * long of CANARY_NOTIONAL_USD ($20 of collateral, at the target LTV, so about $5 of the wallet's USDC) is opened and
 * closed through a real aggregator route (KyberSwap by default), leaving no position and an empty executor. The
 * canary records nothing in state: a deploy leaves the strategy idle. A canary whose close does not go through leaves
 * an unhedged long: the error says UNHEDGED and how to close it, and a later deploy refuses to run while a position
 * that state does not record is open.
 */
import type { AggregatorName } from "aggregator-service";
import { erc20Abi, formatEther, type Address } from "viem";
import { tokenBalance } from "../capital/deposits.ts";
import { errorLine } from "../chain/rpc.ts";
import { UnconfirmedTransactionError } from "../chain/send.ts";
import type { Context } from "../cli/context.ts";
import type { Venue } from "../cli/venue.ts";
import { pct, usd } from "../format.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { hedgeRatio } from "../strategy/hedge.ts";
import { planClose, planLong } from "../strategy/long.ts";
import { deriveTargets, sizeLegs } from "../strategy/targets.ts";
import { routersFor } from "../swap/aggregator.ts";
import { leverageExecutorAbi } from "./artifact.ts";
import { prepareAuthorization, prepareRouters, verifyExecutor } from "./executor.ts";

/** The canary's size: collateral worth this much at the market price, at the target LTV. */
export const CANARY_NOTIONAL_USD = 20;
/** The aggregator the canary routes through: KyberSwap (keyless, on both chains). */
export const CANARY_AGGREGATORS: AggregatorName[] = ["kyberswap"];

export interface DeployReport {
  executor: Address;
  /** Router allow-listings and the Morpho authorization sent (0 when all were in place). */
  setupTxs: number;
  canary?: {
    equityUsd: number;
    /** USDC the round trip cost (swaps and slippage; gas is paid in ETH). */
    costUsd: number;
    gasEth: number;
    aggregators: string[];
    txs: string[];
  };
  /** Why no canary ran (the position state records is open). */
  skipped?: string;
}

/** How to close a canary long left open. */
const CLOSE_CANARY = "close it with `npm run close -- --execute` (the engine's flat closes a long without its short)";

/** `v.executor` is ready to trade for `v.user`, then a canary round trip through it (see the module comment). */
export async function deployAndCanary(
  ctx: Pick<Context, "config" | "market" | "perp" | "log" | "store">,
  v: Pick<Venue, "live" | "client" | "lending" | "user" | "executor" | "swap" | "send">,
  o: { notionalUsd?: number; aggregators?: AggregatorName[] } = {},
): Promise<DeployReport> {
  const chainId = await v.client.getChainId();
  await verifyExecutor(v.client, v.executor, v.user);
  console.log(`Executor ${v.executor}: owned by ${v.user}, on Morpho Blue ${MORPHO_BLUE}`);
  // Every aggregator router of the chain, and Morpho's authorization for the executor to act on the wallet's position.
  const setup = [...(await prepareRouters(v.client, v.executor)), ...(await prepareAuthorization(v.client, v.user, v.executor))];
  const receipts = await v.send(setup);
  const routers = routersFor(chainId);
  const allowed = await Promise.all(routers.map((r) => v.client.readContract({ address: v.executor, abi: leverageExecutorAbi, functionName: "allowedRouter", args: [r] })));
  const missing = routers.filter((_, i) => !allowed[i]);
  if (missing.length) throw new Error(`executor ${v.executor} does not allow the routers ${missing.join(", ")}`);
  const authorized = await v.client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "isAuthorized", args: [v.user, v.executor] });
  if (!authorized) throw new Error(`Morpho has no authorization from ${v.user} for executor ${v.executor}`);
  console.log(`  ${routers.length} aggregator routers allowed · Morpho authorization given${setup.length ? ` (${setup.length} transactions sent)` : " (already in place)"}`);
  const report: DeployReport = { executor: v.executor, setupTxs: receipts.length };

  const existing = await v.lending.readPosition(v.user);
  if (existing.collateral > 0n || existing.debt > 0n) {
    // A long that state does not record is no strategy position: most likely a canary whose close failed.
    if (!ctx.store.load().long) throw new Error(`UNHEDGED: the wallet has a long on the market that state does not record (a canary left open?); ${CLOSE_CANARY}, then deploy again`);
    report.skipped = "the wallet has a position on the market: no canary (it opens from no position)";
    console.log(`  Canary skipped: ${report.skipped}`);
    return report;
  }
  report.canary = await canary(ctx, v, { notionalUsd: o.notionalUsd ?? CANARY_NOTIONAL_USD, aggregators: o.aggregators ?? CANARY_AGGREGATORS });
  ctx.log.info("deploy", { live: v.live, ...report });
  return report;
}

/** Open a long of `notionalUsd` at the target LTV through `aggregators`, close it, and check nothing is left behind. */
async function canary(
  ctx: Pick<Context, "config" | "market" | "perp">,
  v: Pick<Venue, "live" | "client" | "lending" | "user" | "executor" | "swap" | "send">,
  o: { notionalUsd: number; aggregators: AggregatorName[] },
): Promise<NonNullable<DeployReport["canary"]>> {
  const { config, market } = ctx;
  // A scripted quoter (a fork price kit) has no aggregators to choose from.
  const swap = v.swap.scripted ? v.swap : { ...v.swap, aggregators: o.aggregators };
  const [perpMarket, lending, ratio] = await Promise.all([ctx.perp.readMarket(market.hedge.coin), v.lending.readMarket(), hedgeRatio(v.client, market)]);
  const targets = deriveTargets(config.rebalance, market.lltv, perpMarket.maxLeverage);
  const legs = sizeLegs(targets, o.notionalUsd, { mark: perpMarket.mark, ratio, oracle: lending.collateralPrice });
  const equityUsd = Math.ceil(legs.lendingEquity * 100) / 100;
  const usdcBefore = await tokenBalance(v.client, market.depositAsset, v.user);
  if (usdcBefore < equityUsd) throw new Error(`the canary needs ${usd(equityUsd)} of ${market.depositAsset.symbol} in the strategy wallet, which holds ${usd(usdcBefore)}`);
  const ethBefore = await v.client.getBalance({ address: v.user });

  const plan = await planLong({ ...v, swap, config, market, equityUsd, targets, mark: perpMarket.mark });
  for (const i of plan.issues) console.log(`  Blocked: ${i}`);
  if (plan.issues.length) throw new Error("the canary's open failed its safety checks; nothing sent");
  console.log(`Canary: open ${usd(o.notionalUsd)} of ${market.collateral.symbol} with ${usd(equityUsd)} equity at LTV ${pct(targets.targetLtv)} through ${swap.scripted ? "the scripted router" : o.aggregators.join(", ")}`);
  // From the open's send until the close's receipt the canary long may be open, unhedged: any failure says so (on a
  // rehearsal fork, only there).
  const unhedged = (err: unknown, what: string) =>
    new Error(v.live ? `UNHEDGED: the $${o.notionalUsd} canary long ${what}; ${CLOSE_CANARY}: ${errorLine(err)}` : `the rehearsal's canary long ${what} on the fork (nothing real): ${errorLine(err)}`, { cause: err });
  const opened = await v.send(plan.open.calls).catch((err) => {
    throw err instanceof UnconfirmedTransactionError ? unhedged(err, "may be OPEN (its open was sent but not confirmed and may still land)") : err;
  });
  const pos = await v.lending.readPosition(v.user).catch((err) => {
    throw unhedged(err, "is OPEN");
  });
  if (!(pos.collateral > 0n)) throw new Error("the canary's open left no collateral");
  console.log(`  opened: LTV ${pct(pos.ltv)} · via ${plan.open.quotes.map((q) => `${q.aggregator} (${q.via})`).join(", ")}`);
  let close: Awaited<ReturnType<typeof planClose>>;
  let closed: Awaited<ReturnType<typeof v.send>>;
  try {
    close = await planClose({ ...v, swap, config, market, fraction: 1 });
    closed = await v.send(close.calls);
  } catch (err) {
    throw unhedged(err, err instanceof UnconfirmedTransactionError ? "is OPEN unless its close, sent but not confirmed, still lands" : "is OPEN");
  }
  const after = await v.lending.readPosition(v.user);
  if (after.collateral > 0n || after.debt > 0n) throw new Error(`the canary's close left ${after.collateral} collateral and ${after.debt} debt`);
  // The executor ends every call empty (sweeps): nothing of either token stays behind.
  for (const token of [market.loan.address, market.collateral.address]) {
    const held = await v.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [v.executor] });
    if (held > 0n) throw new Error(`the executor holds ${held} of ${token} after the canary`);
  }
  const costUsd = usdcBefore - (await tokenBalance(v.client, market.depositAsset, v.user));
  const gasEth = Number(formatEther(ethBefore - (await v.client.getBalance({ address: v.user }))));
  console.log(`  closed via ${close.quote.aggregator} (${close.quote.via}): round trip ${usd(costUsd)} (${((costUsd / o.notionalUsd) * 10_000).toFixed(1)} bps of the notional) + ${gasEth.toFixed(8)} ETH of gas; no position, executor empty`);
  return {
    equityUsd,
    costUsd,
    gasEth,
    aggregators: [...plan.open.quotes.map((q) => q.aggregator), close.quote.aggregator],
    txs: [...opened, ...closed].map((r) => r.transactionHash),
  };
}
