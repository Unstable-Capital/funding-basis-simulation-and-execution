/**
 * The harness on a real Venue (cli/venue.ts): the live one (liveVenue) or a fork rehearsal of it
 * (rehearseThenExecute). Each "child" is P6b's engineVenue on that venue under the stage's config and faults, on the
 * one journal of the run, its kill a SimulatedKill the harness restarts from (P8a2 makes it a child process and a
 * SIGKILL); its resizes are recorded for A6 through recordingResizer around the commands' printing resizer. The
 * operator's transfer is bridge/command.ts runTransfer on the engine's bridge (one nonce allocator). A rehearsal of a
 * hedged live state mirrors the live short onto its paper Hyperliquid first (rehearsalPerp copies balances only).
 * The harness's own Hyperliquid info reads (BTC's hour, the ledger) wait up to INFO_TIMEOUT_MS: this server sometimes
 * waits over 10 s for an answer.
 */
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { formatUnits, type Address } from "viem";
import { bridgeAddresses, CCTP_CHAINS, type EvmChain } from "../bridge/addresses.ts";
import { runTransfer, venueTransferSteps } from "../bridge/command.ts";
import { createIris } from "../bridge/cctp.ts";
import { errorLine } from "../bridge/types.ts";
import { tokenBalance } from "../capital/deposits.ts";
import type { TransferCheck } from "../check/position.ts";
import { readCheckInput, readExecutor } from "../check/read.ts";
import type { Context } from "../cli/context.ts";
import { commandAlerter, journalReporter, reportingResizer } from "../cli/engine-report.ts";
import { driveDefaults, engineVenue, realSleep } from "../cli/engine-venue.ts";
import type { Venue } from "../cli/venue.ts";
import type { FaultPoint } from "../engine/types.ts";
import { SimulatedKill } from "../exec/drill.ts";
import { longResizer, prepareAuthorization, prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { MOCK_ROUTER } from "../fork/price.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import type { Journal } from "../state/journal.ts";
import { routersFor } from "../swap/aggregator.ts";
import { na, result, type AssertionResult } from "./assertions.ts";
import { hourMove } from "./btc.ts";
import { recordingResizer, transfersSince } from "./evidence.ts";
import type { AcceptanceVenue, StageEngine } from "./harness.ts";

/** The harness's own Hyperliquid info reads: up to 30 s (the client's default is 10 s, which this server sometimes exceeds). */
export const INFO_TIMEOUT_MS = 30_000;

/** The stage's transfers as the journal has them (a rehearsal's fake bridge credits exactly the amount less its fee, and debits Hyperliquid's fee on top). */
function journaledChecks(journal: Journal, since: number, credited: boolean): TransferCheck[] {
  return transfersSince(journal, 0)
    .filter((t) => t.startedAt >= since)
    .map((t) => ({
      transfer: t.transfer,
      ...(credited && t.transfer.status === "arrived" && { receivedUsd: Number(formatUnits(t.transfer.amount - t.transfer.fee, 6)) }),
      ...(credited && t.transfer.direction === "fromHyperCore" && { hlDebit: { amountUsd: Number(formatUnits(t.transfer.amount, 6)), feeUsd: t.sourceDebitUsd } }),
    }));
}

/** The AcceptanceVenue on `v`, journaling in `journal` (live: the data directory's; a rehearsal: its own throwaway one). */
export async function venueHarness(ctx: Context, v: Venue, o: { journal: Journal; label: "live" | "rehearsal" }): Promise<AcceptanceVenue> {
  const { journal } = o;
  const coin = ctx.market.hedge.coin;
  const chainId = await v.client.getChainId();
  const info = new InfoClient({ transport: new HttpTransport({ timeout: INFO_TIMEOUT_MS }) });
  const scripted = v.prices !== undefined;
  const maxLeverage = (await (await v.perp()).readMarket(coin)).maxLeverage;
  // In-process, a drilled kill ends the child, which the harness rebuilds with the same overlay (P8a2: SIGKILL).
  const kill = (point: FaultPoint): never => {
    throw new SimulatedKill(point);
  };
  return {
    label: o.label,
    live: v.live,
    journal,
    command: ctx,
    maxLeverage,
    async engine(config, faults, x): Promise<StageEngine> {
      const ev = await engineVenue(ctx, v, {
        journal,
        config,
        faults,
        kill,
        resizer: recordingResizer(reportingResizer(longResizer, ctx), x.swaps),
        alerter: commandAlerter(ctx.log),
      });
      return { ev, readFresh: ev.readFresh, report: journalReporter(ctx, ev) };
    },
    async transfer(se, request) {
      const r = await runTransfer(venueTransferSteps(ctx, v, { journal, bridge: se.ev.bridge }), request);
      return { id: r.id, ...(r.transfer && { transfer: r.transfer }) };
    },
    ...(v.prices && { movePrice: (f: number) => v.prices!.move(f) }),
    // A rehearsal's paper mark and its fork's oracle stand still but for the harness's own moves: nothing moved them.
    btcMove1h: async () => (v.live ? hourMove(info, coin) : 0),
    async probes() {
      const out: AssertionResult[] = [];
      try {
        await verifyExecutor(v.client, v.executor, v.user);
        // What a resize needs of it beyond its owner and Morpho: every router quotes may name allowed, Morpho's authorization.
        const [routers, authorization] = await Promise.all([prepareRouters(v.client, v.executor), prepareAuthorization(v.client, v.user, v.executor)]);
        const missing = [...routers, ...authorization].map((c) => c.description);
        out.push(result("L0.executor", missing.length === 0, missing.length ? `the executor ${v.executor} is the strategy wallet's, but needs: ${missing.join("; ")}` : `the executor ${v.executor} is the strategy wallet's, allows every router of routersFor(${chainId}), and Morpho authorizes it`));
      } catch (err) {
        out.push(result("L0.executor", false, `the executor ${v.executor}: ${errorLine(err)}`));
      }
      try {
        const res = await fetch(new URL("/health", ctx.config.execution.swapServiceUrl), { signal: AbortSignal.timeout(5_000) });
        out.push(res.ok ? result("L0.swapService", true, `swap-service /health: HTTP ${res.status}`) : na("L0.swapService", `swap-service /health: HTTP ${res.status}: the in-process library quotes instead (A6 accepts and records it)`));
      } catch (err) {
        out.push(na("L0.swapService", `swap-service /health: ${errorLine(err)}: the in-process library quotes instead (A6 accepts and records it)`));
      }
      try {
        const chain = ctx.market.chain as EvmChain;
        const a = bridgeAddresses("mainnet", chain);
        await createIris(a.iris).fees(CCTP_CHAINS.mainnet[chain].domain, a.hyperEvm.domain, { forward: true, hyperCoreDeposit: true });
        out.push(result("L0.iris", true, `Circle's Iris answers (${a.iris})`));
      } catch (err) {
        out.push(result("L0.iris", false, `Circle's Iris: ${errorLine(err)}`));
      }
      return out;
    },
    async extras(_se, since) {
      const executor = v.executor as Address;
      const holdings = await Promise.all([tokenBalance(v.client, ctx.market.depositAsset, executor), tokenBalance(v.client, ctx.market.collateral, executor)])
        .then(([executorUsdc, executorCollateral]) => ({ executorUsdc, executorCollateral }))
        .catch(() => undefined);
      // The executor's history from the stage's first block (on a fork, its routers since its deployment need the
      // upstream's archive, which a public RPC can refuse: then A6 judges the synthetic quotes alone).
      // Live, its routers from its deployment (state's executorBlock, else found by bisecting getCode).
      const from = v.live ? (v.executorBlock !== undefined ? { executorBlock: v.executorBlock } : {}) : { executorBlock: BigInt(since.block) };
      const history = () => readExecutor({ client: v.client, market: ctx.market, ...from, fromBlock: BigInt(since.block), extraRouters: scripted ? [MOCK_ROUTER] : [] }, executor).catch(() => undefined);
      if (v.live) {
        const hlAccount = ctx.env.HL_ACCOUNT_ADDRESS;
        if (!hlAccount) throw new Error("set HL_ACCOUNT_ADDRESS: the assertions read the Hyperliquid account");
        try {
          const input = await readCheckInput({
            config: ctx.config, market: ctx.market, client: v.client, lending: v.lending, perp: ctx.perp, user: v.user, hlAccount, journal,
            executor, ...(v.executorBlock !== undefined && { executorBlock: v.executorBlock }), since: new Date(since.at), fromBlock: BigInt(since.block), hlInfo: info,
          });
          return { transferChecks: input.transfers, ...(input.executor && { executor: input.executor }), ...(holdings && { holdings }) };
        } catch (err) {
          // The transfers then as journaled, the executor's history read on its own: the stage says what was not verified.
          const h = await history();
          return { transferChecks: journaledChecks(journal, since.at, false), ...(h && { executor: h }), ...(holdings && { holdings }), unread: `the transfers on their destinations and Hyperliquid's ledger${h ? "" : ", and the executor's history"}: ${errorLine(err)}` };
        }
      }
      const h = await history();
      return { transferChecks: journaledChecks(journal, since.at, true), ...(h && { executor: h }), ...(holdings && { holdings }) };
    },
    async arrivalBlock(t) {
      if (!v.live || !t.destinationTx) return undefined;
      return Number((await v.client.getTransactionReceipt({ hash: t.destinationTx })).blockNumber);
    },
    swapRoutes: { allowList: [...routersFor(chainId), ...(scripted ? [MOCK_ROUTER] : [])], via: scripted ? ["scripted"] : ["service", "library"], recorded: true },
    now: Date.now,
    sleep: realSleep,
    pollMs: driveDefaults(v.live).pollMs,
    logsDir: ctx.path(ctx.config.paths.logs),
  };
}

/**
 * A rehearsal of a hedged live state (`--rehearse --from L3`): rehearsalPerp's paper Hyperliquid holds the live
 * account's free USDC but not its short, which the rehearsal's engine would read as unhedged. The same short is opened
 * on the paper venue at its mark (the leverage setting, then the margin topped up to the live position's), funding
 * exactly what it takes, so its free USDC stays the live account's.
 */
export async function mirrorShort(ctx: Pick<Context, "env" | "perp" | "market">, v: Pick<Venue, "perp">): Promise<string | undefined> {
  const paper = await v.perp();
  const account = ctx.env.HL_ACCOUNT_ADDRESS;
  if (!(paper instanceof PaperHyperliquid) || !account) return undefined;
  const coin = ctx.market.hedge.coin;
  const live = (await ctx.perp.readAccount(account)).positions.find((p) => p.coin === coin && p.size < 0);
  if (!live || (await paper.readAccount(paper.account)).positions.some((p) => p.coin === coin && p.size !== 0)) return undefined;
  const m = await paper.readMarket(coin);
  const size = -live.size;
  await paper.updateLeverage(m.asset, live.leverage.value);
  paper.credit((size * m.mark) / live.leverage.value);
  await paper.order({ ...m, side: "sell", size: size.toFixed(m.szDecimals), limitPrice: String(Math.floor(m.mid * 0.99)), notionalUsd: size * m.mid });
  const opened = (await paper.readAccount(paper.account)).positions.find((p) => p.coin === coin)?.marginUsed ?? 0;
  const add = Math.round((live.marginUsed - opened) * 1e6) / 1e6;
  if (add > 0) {
    paper.credit(add);
    await paper.updateIsolatedMargin(m.asset, add);
  }
  return `the live ${size} ${coin} short mirrored on the paper Hyperliquid (${live.leverage.value}x, margin ${live.marginUsed.toFixed(2)})`;
}
