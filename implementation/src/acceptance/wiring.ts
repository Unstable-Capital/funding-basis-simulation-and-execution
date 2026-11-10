/**
 * The harness on a real Venue (cli/venue.ts): the live one (liveVenue) or a fork rehearsal of it
 * (rehearseThenExecute), or the scripted fork twin's (fork.ts). Each engine is P6b's engineVenue on that venue under the
 * stage's config and faults, on the one journal of the run; its resizes are recorded for A6 through recordingResizer
 * around the commands' printing resizer. In-process a drilled kill is a SimulatedKill the harness restarts from; in a
 * child process (P8a2, `child`) it is the SIGKILL engineVenue gives it. The operator's transfer is bridge/command.ts
 * runTransfer on the engine's bridge (one nonce allocator). A rehearsal of a hedged live state mirrors the live short
 * onto its paper Hyperliquid first (rehearsalPerp copies balances only). The harness's own Hyperliquid info reads
 * (BTC's hour, the ledger) wait up to INFO_TIMEOUT_MS: this server sometimes waits over 10 s for an answer.
 */
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { formatUnits, type Address } from "viem";
import { bridgeAddresses, CCTP_CHAINS, type EvmChain } from "../bridge/addresses.ts";
import { runTransfer, venueTransferSteps } from "../bridge/command.ts";
import { createIris } from "../bridge/cctp.ts";
import { BRIDGE_KIND, errorLine, transferFromJournal, type Bridge } from "../bridge/types.ts";
import { createPinnedReader } from "../chain/rpc.ts";
import { tokenBalance } from "../capital/deposits.ts";
import type { TransferCheck } from "../check/position.ts";
import { readCheckInput, readExecutor } from "../check/read.ts";
import type { Context } from "../cli/context.ts";
import { commandAlerter, journalReporter, reportingResizer } from "../cli/engine-report.ts";
import { driveDefaults, engineVenue, realSleep, startReads } from "../cli/engine-venue.ts";
import type { Config } from "../config/schema.ts";
import type { ReadFresh } from "../engine/types.ts";
import { createReadFresh, pinnedBaseReads } from "../exec/snapshot.ts";
import { collectExecutionGaps } from "../execution-gaps/collect.ts";
import { publicReadSources, writeGapReport } from "../execution-gaps/io.ts";
import { candidates, journalSnapshot } from "../execution-gaps/model.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import { liveBridge, liveTrader, type Venue, type VenueChain } from "../cli/venue.ts";
import type { KeyedHyperliquid } from "../perp/keyed.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import type { FaultPoint } from "../engine/types.ts";
import { SimulatedKill } from "../exec/drill.ts";
import { longResizer, prepareAuthorization, prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { MOCK_ROUTER } from "../fork/price.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import { retryHlInfo } from "../perp/hyperliquid.ts";
import type { Journal } from "../state/journal.ts";
import { routersFor } from "../swap/aggregator.ts";
import { result, type AssertionResult, type TimingMode } from "./assertions.ts";
import { hourMove } from "./btc.ts";
import { retrying } from "./child.ts";
import { recordingResizer, transfersSince } from "./evidence.ts";
import type { AcceptanceVenue, StageEngine, Supervisor } from "./harness.ts";

/** The harness's own Hyperliquid info reads: up to 30 s (the client's default is 10 s, which this server sometimes exceeds). */
export const INFO_TIMEOUT_MS = 30_000;

/**
 * L0's swap-service probe: its /health must answer OK. SERVICE-PLAN P8c's L0 lists it as a pass condition, so one that
 * does not answer (or answers an error) fails L0: start the swap-service binary first. (A resize would still quote
 * through the in-process library, which A6 accepts and records, but the run of record proves the service.)
 */
export async function swapServiceProbe(url: string, timeoutMs = 5_000): Promise<AssertionResult> {
  const health = new URL("/health", url);
  try {
    const res = await fetch(health, { signal: AbortSignal.timeout(timeoutMs) });
    return result("L0.swapService", res.ok, `swap-service ${health.origin}/health: HTTP ${res.status}${res.ok ? "" : ": start the swap-service binary (P8c's L0 needs it)"}`);
  } catch (err) {
    return result("L0.swapService", false, `swap-service ${health.origin}/health: ${errorLine(err)}: start the swap-service binary (P8c's L0 needs it)`);
  }
}

/**
 * L0's executor probe: `missing` verifies the executor is the strategy wallet's and returns what a resize still needs of
 * it (a router quotes may name not allowed, Morpho's authorization): any, or a failure to verify, fails L0.
 */
export async function executorProbe(executor: string, chainId: number, missing: () => Promise<string[]>): Promise<AssertionResult> {
  try {
    const m = await missing();
    return result("L0.executor", m.length === 0, m.length ? `the executor ${executor} is the strategy wallet's, but needs: ${m.join("; ")}` : `the executor ${executor} is the strategy wallet's, allows every router of routersFor(${chainId}), and Morpho authorizes it`);
  } catch (err) {
    return result("L0.executor", false, `the executor ${executor}: ${errorLine(err)}`);
  }
}

/** L0's Iris probe: Circle's attestation service answers a fee query (`fees`), else L0 fails. */
export async function irisProbe(iris: string, fees: () => Promise<unknown>): Promise<AssertionResult> {
  try {
    await fees();
    return result("L0.iris", true, `Circle's Iris answers (${iris})`);
  } catch (err) {
    return result("L0.iris", false, `Circle's Iris: ${errorLine(err)}`);
  }
}

/** How many times the live extras ask the executor's balances before saying they could not be read. */
const HOLDINGS_TRIES = 3;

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

/**
 * The AcceptanceVenue on `v`, journaling in `journal`: in-process, the data directory's (live) or a rehearsal's own
 * throwaway one, this process its writer; supervised (P8a2: `supervisor` given), a read-only view of the data
 * directory's (journal-view.ts), the children its writers. `child`: this process is one of those children, so a
 * drilled kill is a SIGKILL of it (engineVenue's default) rather than a SimulatedKill the harness rebuilds from. `timing`:
 * the time bounds its stages are judged by (default: the label's; K9).
 */
export async function venueHarness(ctx: Context, v: Venue, o: { journal: Journal; label: "live" | "rehearsal"; timing?: TimingMode; supervisor?: Supervisor; child?: boolean; print?: (line: string) => void; clock?: { now(): number; sleep(ms: number): Promise<void> } }): Promise<AcceptanceVenue> {
  const { journal } = o;
  const coin = ctx.market.hedge.coin;
  // Its start-up reads retried (ENGINE_TRIES, backing off): a child process builds this first, and Hyperliquid's info
  // API sometimes takes over 10 s here.
  const clock = o.clock ?? { now: Date.now, sleep: realSleep };
  const tried = { ...(o.print && { print: o.print }) };
  const chainId = await retrying(clock, "the chain's id", () => v.client.getChainId(), tried);
  const info = new InfoClient({ transport: new HttpTransport({ timeout: INFO_TIMEOUT_MS }) });
  const scripted = v.prices !== undefined;
  const maxLeverage = (await retrying(clock, `Hyperliquid's ${coin} market`, async () => (await v.perp()).readMarket(coin), tried)).maxLeverage;
  // In-process, a drilled kill ends the child, which the harness rebuilds with the same overlay; a child process dies.
  const kill = (point: FaultPoint): never => {
    throw new SimulatedKill(point);
  };
  return {
    label: o.label,
    live: v.live,
    ...(o.timing && { timing: o.timing }),
    journal,
    ...(v.live && !o.child && {
      async executionGaps(record, recordDir, range) {
        const account = ctx.env.HL_ACCOUNT_ADDRESS;
        if (!account) throw new Error("execution evidence needs the public Hyperliquid account");
        const snapshot = journalSnapshot(journal.path, { range });
        const selected = await candidates(snapshot, { account, evmAccount: v.user, network: "mainnet" });
        const rpcs = new Map(Object.values(ctx.config.chains).map(c => [c.chainId, ctx.env[c.rpcEnv] ?? []] as const));
        const report = await collectExecutionGaps(snapshot, selected, publicReadSources(rpcs, "mainnet"), { account, evmAccount: v.user, network: "mainnet", totalMs: 30_000 });
        const saved = writeGapReport(join(recordDir, `execution-gaps-${record.stage}-${randomBytes(6).toString("hex")}`), report);
        return `${saved.json} (${report.summary.verifiedActions} verified, ${report.summary.unresolvedActions} unresolved)`;
      },
    } satisfies Partial<AcceptanceVenue>),
    command: ctx,
    maxLeverage,
    ...(o.supervisor && { supervisor: o.supervisor }),
    async engine(config, faults, x): Promise<StageEngine> {
      const ev = await engineVenue(ctx, v, {
        journal,
        config,
        faults,
        ...(!o.child && { kill }),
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
      const chain = ctx.market.chain as EvmChain;
      const a = bridgeAddresses("mainnet", chain);
      return [
        await executorProbe(v.executor, chainId, async () => {
          await verifyExecutor(v.client, v.executor, v.user);
          // What a resize needs of it beyond its owner and Morpho: every router quotes may name allowed, Morpho's authorization.
          const [routers, authorization] = await Promise.all([prepareRouters(v.client, v.executor), prepareAuthorization(v.client, v.user, v.executor)]);
          return [...routers, ...authorization].map((c) => c.description);
        }),
        await swapServiceProbe(ctx.config.execution.swapServiceUrl),
        await irisProbe(a.iris, () => createIris(a.iris).fees(CCTP_CHAINS.mainnet[chain].domain, a.hyperEvm.domain, { forward: true, hyperCoreDeposit: true })),
      ];
    },
    async extras(_se, since) {
      const executor = v.executor as Address;
      // The executor's balances (A8, L8's "executor empty"), asked HOLDINGS_TRIES times: live, one that cannot be read
      // is said (R.extras), never passed as "executor not read".
      let holdings: { executorUsdc: number; executorCollateral: number } | undefined;
      for (let i = 0; i < HOLDINGS_TRIES && !holdings; i++) {
        if (i > 0) await clock.sleep(2_000 * i);
        holdings = await Promise.all([tokenBalance(v.client, ctx.market.depositAsset, executor), tokenBalance(v.client, ctx.market.collateral, executor)])
          .then(([executorUsdc, executorCollateral]) => ({ executorUsdc, executorCollateral }))
          .catch(() => undefined);
      }
      const unheld = v.live && !holdings ? `the executor's balances (${HOLDINGS_TRIES} tries)` : undefined;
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
          return { transferChecks: input.transfers, ...(input.executor && { executor: input.executor }), ...(holdings && { holdings }), ...(unheld && { unread: unheld }) };
        } catch (err) {
          // The transfers then as journaled, the executor's history read on its own: the stage says what was not verified.
          const h = await history();
          return { transferChecks: journaledChecks(journal, since.at, false), ...(h && { executor: h }), ...(holdings && { holdings }), unread: `the transfers on their destinations and Hyperliquid's ledger${h ? "" : ", and the executor's history"}${unheld ? `, and ${unheld}` : ""}: ${errorLine(err)}` };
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

/** What venueReadings reads through: a Venue's reader, user, keyed Hyperliquid and bridge, or readVenue's (nothing that signs). */
export interface ReadingVenue {
  chain: Pick<VenueChain, "reader">;
  user: Address;
  perp(): Promise<KeyedHyperliquid>;
  bridge(journal: Journal): Promise<Pick<Bridge, "inFlight" | "quote">>;
}

/**
 * The engine's two readings on venue `v`, with nothing built that acts: engineVenue's `readRaw` (createReadFresh over
 * pinnedBaseReads on the venue's own reader, its keyed Hyperliquid and its bridge) and `readFresh` (startReads around
 * it: the start's fee quote and credit wait), under `config` (default ctx.config), with the targets engineVenue derives.
 * `lfa acceptance --plan` and the capital profile's choice read the live balances through it (readVenue). It composes
 * the pieces engineVenue composes, in the same order; cross-phase request (cli/engine-venue.ts): export this
 * composition from the wiring module, engineVenue built on it, and this becomes an import of it.
 */
export async function venueReadings(ctx: Pick<Context, "config" | "log">, v: ReadingVenue, o: { journal: Journal; config?: Config; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<{ readRaw: ReadFresh; readFresh: ReadFresh; targets: Targets }> {
  const config = o.config ?? ctx.config;
  const market = config.markets[config.strategy.market]!;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const hl = await v.perp();
  const bridge = await v.bridge(o.journal);
  const targets = deriveTargets(market.rebalance, market.lltv, (await hl.readMarket(market.hedge.coin)).maxLeverage);
  const readRaw = createReadFresh({ market, base: pinnedBaseReads({ reader: v.chain.reader, market, user: v.user }), hl, bridge, now, sleep });
  const readFresh = startReads(readRaw, { config, targets, bridge, journal: o.journal, now, sleep, log: ctx.log });
  return { readRaw, readFresh, targets };
}

/**
 * The live venue's reads with nothing that signs on the chain (`lfa acceptance --plan`, the capital profile's choice):
 * the chain's pinned reader over its healthy RPCs, the strategy wallet's address (STRATEGY_ADDRESS, or the key's), the
 * keyed Hyperliquid trader (its signer checked: HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY; it only reads here), and
 * the journal's transfers in flight; the bridge's fee quote (a start's reading) only with the strategy key (liveBridge),
 * else refused, and the start's reading then falls back to the raw one. Undefined without the address or the Hyperliquid
 * variables (`missing` says which).
 */
export function readVenue(ctx: Context): { venue: ReadingVenue; quotes: boolean } | { missing: string } {
  const wallet = loadStrategyWallet(ctx.env);
  const missing = [...(!wallet ? ["STRATEGY_ADDRESS (or STRATEGY_PRIVATE_KEY)"] : []), ...(!ctx.env.HL_ACCOUNT_ADDRESS ? ["HL_ACCOUNT_ADDRESS"] : []), ...(!ctx.env.HL_SIGNER_PRIVATE_KEY ? ["HL_SIGNER_PRIVATE_KEY"] : [])];
  if (!wallet || missing.length > 0) return { missing: missing.join(", ") };
  const reader = createPinnedReader(
    ctx.chain.healthy.map((e) => e.url),
    ctx.chainCfg.chainId,
    { floor: ctx.chain.floor },
  );
  let trader: KeyedHyperliquid | undefined;
  return {
    quotes: wallet.signer !== undefined,
    venue: {
      chain: { reader },
      user: wallet.address,
      perp: async () => (trader ??= liveTrader(ctx)),
      bridge: async (journal) =>
        wallet.signer
          ? liveBridge(ctx, journal)
          : { inFlight: () => journal.open(BRIDGE_KIND).map(transferFromJournal), quote: () => Promise.reject(new Error("the bridge's fee is quoted with STRATEGY_PRIVATE_KEY only")) },
    },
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
  // The live account's read, retried on a timeout (retryHlInfo): an --execute's rehearsal does not refuse on one.
  const live = (await retryHlInfo("account read", () => ctx.perp.readAccount(account))).positions.find((p) => p.coin === coin && p.size < 0);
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
