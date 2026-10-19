/**
 * The reads behind the position checks (check/position.ts), read-only: both legs (monitor/snapshot.ts readSnapshot,
 * with the hedge coin's lot), the bridge journal's transfers and what the venues show of each (a withdrawal's
 * Hyperliquid ledger entry, the USDC its mint delivered, a deposit's Hyperliquid credit), and the executor's history:
 * its RouterSet events since its deployment (its allow list), and over a window of blocks its Approval events and the
 * calls behind them, decoded.
 */
import type { InfoClient } from "@nktkas/hyperliquid";
import { decodeFunctionData, erc20Abi, formatUnits, isAddressEqual, parseAbiItem, parseEventLogs, type Address, type Hex, type PublicClient } from "viem";
import { BRIDGE_KIND, bridgeRouteFor, isStandIn, transferFromJournal, transferOf, type Transfer } from "../bridge/types.ts";
import { errorLine } from "../chain/rpc.ts";
import type { Config, MarketConfig } from "../config/schema.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import type { LendingMarket } from "../markets/types.ts";
import { oracleAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { ORACLE_PRICE_SCALE } from "../markets/morpho/math.ts";
import { readSnapshot } from "../monitor/snapshot.ts";
import type { PerpVenue } from "../perp/venue.ts";
import type { Journal } from "../state/journal.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { routersFor } from "../swap/aggregator.ts";
import type { CheckInput, ExecutorCall, ExecutorCheck, TransferCheck } from "./position.ts";

/** About a day of Base blocks (2 s): the default window of the executor's history A6 reads. */
export const DEFAULT_CHECK_BLOCKS = 43_200n;
/** getLogs ranges: this many blocks per call at first, doubled after each answer up to MAX_LOG_CHUNK, halved on a refusal down to MIN_LOG_CHUNK. */
const LOG_CHUNK = 5_000n;
const MAX_LOG_CHUNK = 500_000n;
const MIN_LOG_CHUNK = 250n;

export interface CheckReads {
  config: Config;
  market: MarketConfig;
  client: PublicClient;
  lending: LendingMarket;
  perp: PerpVenue;
  user: Address;
  hlAccount: Address;
  /** The executor recorded in state, if any. */
  executor?: Address;
  /** A block at or before its deployment (state's executorBlock); absent: found by bisecting getCode. */
  executorBlock?: bigint;
  /** The process's journal (read-only is enough): the bridge's transfers. */
  journal: Journal;
  /** Only transfers started at or after this time. */
  since?: Date;
  /** The executor's calls from this block (default: the last DEFAULT_CHECK_BLOCKS); its allow list is read from its deployment. */
  fromBlock?: bigint;
  /** Hyperliquid's info API on the bridge's network (live: mainnet), for ledger reads; absent: not read. */
  hlInfo?: InfoClient;
  /** Routers a fork allows besides the aggregators' (its MockRouter). */
  extraRouters?: Address[];
}

export async function readCheckInput(r: CheckReads): Promise<CheckInput> {
  const { config, market } = r;
  const [snap, perpMarket] = await Promise.all([
    readSnapshot({ config, market, lending: r.lending, client: r.client, perp: r.perp, user: r.user, hlAccount: r.hlAccount, stakingApy: async () => 0 }),
    r.perp.readMarket(market.hedge.coin),
  ]);
  const targets = deriveTargets(config.rebalance, market.lltv, perpMarket.maxLeverage);
  const transfers = await readTransfers(r);
  return {
    legs: snap.legs,
    targets,
    maxNetDeltaRatio: config.monitor.maxNetDeltaRatio,
    maxOracleDeviationBps: config.execution.maxOracleDeviationBps,
    ...(config.capital.maxEquityUsd !== undefined && { maxEquityUsd: config.capital.maxEquityUsd }),
    transfers,
    ...(r.executor && { executor: await readExecutor(r, r.executor) }),
  };
}

/**
 * The mode's transfers in the journal (since `r.since`), each with what its destination and Hyperliquid's ledger show.
 * A read that fails (the ledger, a mint's receipt) throws: what was not read is never taken for what was (the
 * acceptance extras then record it unread, R.extras); a fact the venues do not show (no credit, a mint to someone else)
 * is left out, which check A5 reports and acceptance's A5 fails.
 */
export async function readTransfers(r: Pick<CheckReads, "config" | "market" | "client" | "hlAccount" | "journal" | "since" | "hlInfo">): Promise<TransferCheck[]> {
  const network = bridgeRouteFor(r.config.mode);
  const transfers = r.journal
    .actions(BRIDGE_KIND)
    .filter((a) => transferOf(a, r.market.chain, network) && (!r.since || new Date(a.startedAt) >= r.since))
    .map(transferFromJournal);
  if (transfers.length === 0) return [];
  const real = !isStandIn(network);
  const start = Math.min(...transfers.map((t) => Date.parse(t.startedAt))) - 60_000;
  const ledger = real && r.hlInfo ? await r.hlInfo.userNonFundingLedgerUpdates({ user: r.hlAccount, startTime: start }) : undefined;
  const out: TransferCheck[] = [];
  for (const t of transfers) {
    const c: TransferCheck = { transfer: t };
    if (real && t.status === "arrived") {
      const received = t.direction === "fromHyperCore" ? await mintedTo(r, t) : creditOf(ledger, t);
      if (received !== undefined) c.receivedUsd = received;
    } else if (real && t.direction === "toHyperCore" && t.status !== "failed") {
      // A deposit Hyperliquid credited before the bridge journaled its arrival (Iris reports a forward ≈ 10 s after the
      // credit): its ledger already shows it. checkTransfers still calls the transfer in flight; acceptance's A5 and its
      // equity count it once, credited (evidence.ts creditedInFlight).
      const received = creditOf(ledger, t);
      if (received !== undefined) c.receivedUsd = received;
    }
    if (real && t.direction === "fromHyperCore" && t.hlNonce !== undefined && ledger) {
      const entry = ledger.find((u) => "nonce" in u.delta && u.delta.nonce === t.hlNonce && u.delta.type === "send");
      if (entry && entry.delta.type === "send") c.hlDebit = { amountUsd: Number(entry.delta.amount), feeUsd: Number(entry.delta.fee) };
    }
    out.push(c);
  }
  return out;
}

/** The USDC a withdrawal's mint transaction delivered to the wallet (none: no Transfer of it to the recipient); its receipt read or the error thrown. */
async function mintedTo(r: Pick<CheckReads, "client" | "market">, t: Transfer): Promise<number | undefined> {
  if (!t.destinationTx) return undefined;
  const receipt = await r.client.getTransactionReceipt({ hash: t.destinationTx });
  const logs = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs }).filter(
    (l) => isAddressEqual(l.address, r.market.depositAsset.address) && isAddressEqual(l.args.to, t.recipient),
  );
  return logs.length ? Number(formatUnits(logs.reduce((s, l) => s + l.args.value, 0n), r.market.depositAsset.decimals)) : undefined;
}

/**
 * A deposit's credit on Hyperliquid: the first ledger entry after it started moving USDC into perps (a "send" to
 * destinationDex "" from Circle's forwarder, as CCTP fast landed on mainnet; or a "deposit") of between half the
 * amount and the amount: checkTransfers judges its fee against the quote (a credit short by more than the quoted fee is
 * found, and fails there, rather than skipped as unread).
 */
export function creditOf(ledger: Awaited<ReturnType<InfoClient["userNonFundingLedgerUpdates"]>> | undefined, t: Transfer): number | undefined {
  if (!ledger) return undefined;
  const least = Number(t.amount) / 2e6;
  const most = Number(t.amount) / 1e6 + 1e-6;
  for (const u of ledger) {
    if (u.time < Date.parse(t.startedAt)) continue;
    const d = u.delta;
    const usdc = d.type === "deposit" ? Number(d.usdc) : d.type === "send" && d.destinationDex === "" && d.token === "USDC" ? Number(d.amount) : undefined;
    if (usdc !== undefined && usdc >= least && usdc <= most) return usdc;
  }
  return undefined;
}

const routerSet = parseAbiItem("event RouterSet(address indexed router, bool allowed)");
const approval = parseAbiItem("event Approval(address indexed owner, address indexed spender, uint256 value)");

/**
 * The executor's routers since its deployment (a router allowed at deployment or long ago still counts), and its
 * approvals and calls over the block window (see the module comment).
 */
export async function readExecutor(r: Pick<CheckReads, "client" | "market" | "executorBlock" | "fromBlock" | "extraRouters">, executor: Address): Promise<ExecutorCheck> {
  const { client, market } = r;
  const toBlock = await client.getBlockNumber();
  const fromBlock = r.fromBlock ?? (toBlock > DEFAULT_CHECK_BLOCKS ? toBlock - DEFAULT_CHECK_BLOCKS : 0n);
  const since = r.executorBlock ?? (await deploymentBlock(client, executor, toBlock));
  const allowList = [...routersFor(await client.getChainId()), ...(r.extraRouters ?? [])];
  const sets = await logsIn(since, toBlock, (from, to) => client.getLogs({ address: executor, event: routerSet, fromBlock: from, toBlock: to }));
  const allowed = new Map<string, boolean>();
  for (const l of sets) allowed.set(l.args.router!.toLowerCase(), l.args.allowed!);
  const tokens = [...new Set([market.loan.address, market.collateral.address, market.depositAsset.address].map((a) => a.toLowerCase() as Address))];
  const approvals = await logsIn(fromBlock, toBlock, (from, to) => client.getLogs({ address: tokens, event: approval, args: { owner: executor }, fromBlock: from, toBlock: to }));
  const given = approvals.filter((l) => (l.args.value ?? 0n) > 0n);
  const hashes = [...new Set(given.map((l) => l.transactionHash))];
  const calls: ExecutorCall[] = [];
  for (const hash of hashes) {
    const call = await decodeCall(r, executor, hash);
    if (call) calls.push(call);
  }
  return {
    executor,
    allowList,
    allowed: [...allowed].filter(([, on]) => on).map(([router]) => router),
    // Morpho is approved to pull back its flash loans; every other spender must be an allowed router.
    approved: [...new Set(given.map((l) => l.args.spender!.toLowerCase() as Address))].filter((s) => !isAddressEqual(s, MORPHO_BLUE)),
    calls,
    since,
    fromBlock,
    toBlock,
  };
}

/**
 * The block `executor` was deployed in (its code first there), by bisecting getCode up to `head`. Needs an RPC that
 * serves historical state; a deploy records the block in state (executorBlock) so that `check` need not.
 */
async function deploymentBlock(client: PublicClient, executor: Address, head: bigint): Promise<bigint> {
  let [lo, hi] = [0n, head];
  try {
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if (await client.getCode({ address: executor, blockNumber: mid })) hi = mid;
      else lo = mid + 1n;
    }
  } catch (err) {
    throw new Error(`cannot find executor ${executor}'s deployment block (state has no executorBlock, and the RPC serves no state at block ${(lo + hi) / 2n}): ${errorLine(err)}`, { cause: err });
  }
  return lo;
}

/** One executor transaction decoded for A6: its routers, its minimum out and its input's oracle value. */
async function decodeCall(r: Pick<CheckReads, "client" | "market">, executor: Address, hash: Hex): Promise<ExecutorCall | undefined> {
  const tx = await r.client.getTransaction({ hash });
  if (!tx.to || !isAddressEqual(tx.to, executor)) return undefined;
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: leverageExecutorAbi, data: tx.input });
  } catch {
    return undefined;
  }
  const at = tx.blockNumber! - 1n;
  const loan = r.market.loan.decimals;
  const units = (x: bigint, decimals: number) => Number(formatUnits(x, decimals));
  const oracleValue = async (oracle: Address, collateral: bigint) => {
    const price = await r.client.readContract({ address: oracle, abi: oracleAbi, functionName: "price", blockNumber: at }).catch(() => undefined);
    return price === undefined ? undefined : units((collateral * price) / ORACLE_PRICE_SCALE, loan);
  };
  if (decoded.functionName === "open") {
    const [params, , equity, debt, swaps, minCollateral] = decoded.args;
    const value = await oracleValue(params.oracle, minCollateral);
    return { tx: hash, fn: "open", routers: swaps.map((s) => s.router), minOut: value ?? 0, inputValue: units(debt + equity, loan), ...(value === undefined && { unpriced: true }) };
  }
  if (decoded.functionName === "close") {
    const [params, , , , collateral, swaps, minLoanOut] = decoded.args;
    const value = await oracleValue(params.oracle, collateral);
    return { tx: hash, fn: "close", routers: swaps.map((s) => s.router), minOut: units(minLoanOut, loan), inputValue: value ?? 0, ...(value === undefined && { unpriced: true }) };
  }
  if (decoded.functionName === "swap") {
    // Stablecoin swaps (USDT ↔ USDC): the input at 1:1.
    const [swaps, tokenOut, minOut] = decoded.args;
    const decimals = (token: Address) => r.client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
    const inputs = await Promise.all(swaps.map(async (s) => units(s.amountIn, await decimals(s.tokenIn))));
    return { tx: hash, fn: "swap", routers: swaps.map((s) => s.router), minOut: units(minOut, await decimals(tokenOut)), inputValue: inputs.reduce((a, b) => a + b, 0) };
  }
  return undefined;
}

/** `get` over [from, to] in chunks: doubled after each answer (up to MAX_LOG_CHUNK), halved while the RPC refuses a range (down to MIN_LOG_CHUNK). */
async function logsIn<T>(from: bigint, to: bigint, get: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  let chunk = LOG_CHUNK;
  for (let start = from; start <= to; ) {
    const end = start + chunk - 1n < to ? start + chunk - 1n : to;
    try {
      out.push(...(await get(start, end)));
      start = end + 1n;
      if (chunk < MAX_LOG_CHUNK) chunk *= 2n;
    } catch (err) {
      if (chunk <= MIN_LOG_CHUNK) throw err;
      chunk /= 2n;
    }
  }
  return out;
}
