/**
 * `lfa demo` (SERVICE-PLAN P7b; fork only): the integrated scenario on an anvil fork, through the same engine, wiring
 * and daemon loop as the live run, the price moved by the fork price kit (Morpho's oracle, the swap router and the
 * paper mark together):
 *
 *   1. start: USDC on both sides (the wallet on the fork, the paper Hyperliquid), split and levered per the setup, the
 *      transfer bridged (the fake bridge at the real routes' fees), both legs opened (goal start, cli/engine-command.ts
 *      runStart);
 *   2. BTC −move (5%): the daemon's loop (daemon.ts, goal run) re-centres: the lending leg past its trigger, the excess
 *      on Hyperliquid withdrawn and bridged to the chain, the debt repaid and both legs grown on its arrival;
 *   3. BTC +move from there: the daemon re-centres the perp leg: both legs shrunk, the chain's excess borrowed and
 *      bridged to Hyperliquid as margin;
 *   4. close: goal flat with consolidate (the long closed first, the short bought back, Hyperliquid's USDC bridged
 *      home), then a summary (episodes, transfers, transactions, equity and fees).
 *
 * Without --fork-url it starts its own fork (stopped at the end) and journals in a throwaway journal: one run, start to
 * end. With `--fork-url <anvil>` it is resumable: the fork outlives the process, and everything the demo keeps is in
 * the data directory's state/demo/ (demoPaths): its own journal (journal.ndjson; never the data directory's
 * paths.journal, which a live run of the same directory would resume as its own), the paper venue and the bridge's
 * ledger (paper.json, paper-file.ts) and the scenario's phase (demo.json). A demo killed at any point (SIGKILL included)
 * and run again resumes its phase, the engine its episode by its keys: test/fork/daemon.fork.test.ts kills it at 20
 * random points and checks that every restart converges with no step's transaction mined twice and one transfer per
 * bridge step.
 *
 * Either way it refuses a data directory a live strategy uses (refuseLiveDataDir): one a strategy wallet is bound to,
 * whose state file records an executor, or whose journal holds anything.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createWalletClient, formatUnits, getContractAddress, http, parseEther, parseUnits, type Address } from "viem";
import { BRIDGE_KIND, transferFromJournal } from "../bridge/types.ts";
import { viemChain } from "../chain/rpc.ts";
import type { Context } from "../cli/context.ts";
import { runFlat, runStart } from "../cli/engine-command.ts";
import { journalReporter, reportingResizer } from "../cli/engine-report.ts";
import { engineVenue, rehearsalJournal, type EngineVenue } from "../cli/engine-venue.ts";
import { forkFees } from "../cli/venue.ts";
import type { EvmChain } from "../bridge/addresses.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { EPISODE_KIND, NO_FAULTS, type TickResult } from "../engine/types.ts";
import { deployExecutor, longResizer } from "../executor/executor.ts";
import { installPriceKit } from "../fork/price.ts";
import { pct, usd } from "../format.ts";
import { createAlerter } from "../monitor/alerts.ts";
import { distances } from "../rebalance/policy.ts";
import { Journal } from "../state/journal.ts";
import { Daemon, lastSeq } from "./daemon.ts";
import { attachFork, demoBridge, demoSigner, demoVenue, forkUsdcBalance, ownFork, reconcileBridge, walletBalance, type DemoFork } from "./fork.ts";
import { openPaperFile } from "./paper-file.ts";

export const DEMO_PHASES = ["setup", "start", "drop", "after-drop", "rise", "after-rise", "close", "done"] as const;
export type DemoPhase = (typeof DEMO_PHASES)[number];
const at = (p: DemoPhase) => DEMO_PHASES.indexOf(p);

export interface DemoOptions {
  /** USDC in the wallet on the fork (default 1000). */
  fundUsd?: number;
  /** USDC on the paper Hyperliquid (default 150): the start bridges the difference to the split. */
  fundPerpUsd?: number;
  /** The price move, each way (default 0.05). */
  move?: number;
  /** An existing anvil fork of the market's chain: the demo is resumable on it (see the module comment). */
  forkUrl?: string;
  /** The fake bridge's delivery delay (default 5 s). */
  bridgeDelayMs?: number;
  /** The daemon's interval while it waits (default 2 s; live it is monitor.intervalSeconds). */
  intervalMs?: number;
  /** How long one rebalance phase may take before the demo gives up (default 15 min). */
  phaseTimeoutMs?: number;
}

/** The scenario's progress, kept in state/demo.json when resumable. */
export interface DemoState {
  version: 1;
  forkUrl: string;
  chainId: number;
  user: Address;
  phase: DemoPhase;
  fund: { chainUsd: number; perpUsd: number };
  move: number;
  /** The executor's address, computed before its deployment is sent (a restart finds it by its code). */
  executorPending?: Address;
  executor?: Address;
  kitFunded?: boolean;
  /** The hedge coin's price at the start, after the drop and after the rise. */
  prices?: { start: number; low: number; high: number };
  /** The journal's last entry when each move was made: a rebalance phase waits for an episode after it. */
  marks: { drop?: number; rise?: number };
}

export interface DemoPaths {
  /** state/demo/: everything the resumable demo keeps. */
  dir: string;
  state: string;
  paper: string;
  /** The demo's own journal: never the data directory's paths.journal. */
  journal: string;
}

export const demoPaths = (ctx: Pick<Context, "path" | "config">): DemoPaths => {
  const dir = join(dirname(ctx.path(ctx.config.paths.state)), "demo");
  return { dir, state: join(dir, "demo.json"), paper: join(dir, "paper.json"), journal: join(dir, "journal.ndjson") };
};

/** The strategy wallets bound to `dir` ($XDG_STATE_HOME/lfa/<address>.json, config/data-dir.ts bindWallet). */
export function walletsBoundTo(dir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(homedir(), ".local/state");
  const bindings = join(state, "lfa");
  if (!existsSync(bindings) || !statSync(bindings).isDirectory()) return [];
  const real = realpathSync(dir);
  return readdirSync(bindings)
    .filter((f) => /^0x[0-9a-fA-F]{40}\.json$/.test(f))
    .filter((f) => {
      try {
        return (JSON.parse(readFileSync(join(bindings, f), "utf8")) as { dataDir?: string }).dataDir === real;
      } catch {
        return false;
      }
    })
    .map((f) => f.slice(0, -".json".length));
}

/**
 * The demo never runs in a data directory a live strategy uses (see the module comment): its logs and state/demo/
 * would sit beside the live run's, and an earlier demo journaled in the data directory's own journal.
 */
export function refuseLiveDataDir(ctx: Pick<Context, "dataDir" | "path" | "config" | "store">, env: NodeJS.ProcessEnv = process.env): void {
  const why: string[] = [];
  const bound = walletsBoundTo(ctx.dataDir, env);
  if (bound.length > 0) why.push(`strategy wallet ${bound.join(", ")} is bound to it`);
  const executor = ctx.store.load().executor;
  if (executor) why.push(`its state file records an executor (${executor})`);
  const journal = ctx.path(ctx.config.paths.journal);
  if (existsSync(journal) && readFileSync(journal, "utf8").trim().length > 0) why.push(`its journal ${journal} holds entries`);
  if (why.length > 0) throw new Error(`lfa demo refuses the data directory ${ctx.dataDir}: ${why.join("; ")}. Run the demo in a data directory of its own (--data-dir /tmp/lfa-demo).`);
}

export function readDemoState(path: string): DemoState | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as DemoState) : undefined;
}

function writeDemoState(path: string, s: DemoState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, path);
}

/** The scenario (see the module comment). Resolves once it is done; a phase that cannot finish throws. */
export async function runDemo(ctx: Context, o: DemoOptions = {}): Promise<{ state: DemoState; ev: EngineVenue }> {
  if (ctx.config.mode !== "fork") throw new Error(`lfa demo runs in mode "fork" only (mode "${ctx.config.mode}" in config/local.json or LFA_CONFIG): it moves prices on its own fork`);
  refuseLiveDataDir(ctx);
  const resumable = o.forkUrl !== undefined;
  const signer = demoSigner();
  const user = signer.address;
  const chain = viemChain(ctx.chainCfg.chainId);
  const coin = ctx.market.hedge.coin;
  const usdcToken = ctx.market.depositAsset.address;
  const paths = demoPaths(ctx);
  const move = o.move ?? 0.05;
  if (!(move > 0 && move < 0.5)) throw new Error(`--move must be in (0, 0.5), not ${move}`);

  const existing = resumable ? readDemoState(paths.state) : undefined;
  if (existing && existing.forkUrl !== o.forkUrl) throw new Error(`this data directory's demo runs on the fork at ${existing.forkUrl}: pass that --fork-url, or use a new data directory`);
  const fork: DemoFork = resumable ? await attachFork(o.forkUrl!, user, chain) : await ownFork(ctx, user);
  const stopFork = () => fork.owned && fork.stop();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => (stopFork(), process.exit(128 + (signal === "SIGINT" ? 2 : 15))));
  const rehearsal = resumable ? undefined : rehearsalJournal();
  const journal = rehearsal?.journal ?? new Journal(paths.journal);
  let st: DemoState = existing ?? { version: 1, forkUrl: fork.url, chainId: chain.id, user, phase: "setup", fund: { chainUsd: o.fundUsd ?? 1_000, perpUsd: o.fundPerpUsd ?? 150 }, move, marks: {} };
  const save = (s: DemoState) => {
    st = s;
    if (resumable) writeDemoState(paths.state, s);
  };
  const advance = (phase: DemoPhase, extra: Partial<DemoState> = {}) => save({ ...st, ...extra, phase });

  try {
    if (!existing) {
      save(st);
      console.log(`demo: a fork of ${ctx.market.chain} at ${fork.url}${resumable ? ` (resumable: ${paths.dir})` : ""}; wallet ${user}`);
    } else console.log(`demo: resuming at phase ${st.phase} on the fork at ${fork.url}`);

    // Setup: gas, the wallet's USDC and the executor. Balances are written absolutely: nothing has spent them yet.
    if (st.phase === "setup") {
      await fork.test.setBalance({ address: user, value: parseEther("1") });
      await forkUsdcBalance(fork, usdcToken).write(user, parseUnits(st.fund.chainUsd.toFixed(6), 6));
      if (!st.executor) {
        const pending = st.executorPending;
        if (pending && (await fork.client.getCode({ address: pending }))) save({ ...st, executor: pending });
        else {
          const nonce = await fork.client.getTransactionCount({ address: user, blockTag: "pending" });
          save({ ...st, executorPending: getContractAddress({ from: user, nonce: BigInt(nonce) }) });
          const wallet = createWalletClient({ account: signer, chain, transport: http(fork.url, { timeout: 180_000 }) });
          const executor = await deployExecutor(fork.client, wallet, forkFees(fork.client, ctx.chain.client));
          save({ ...st, executor });
          console.log(`demo: executor ${executor} deployed on the fork`);
        }
      }
    }

    // The paper Hyperliquid (kept with the bridge's ledger when resumable), then the price kit moving its mark.
    const paperPath = resumable ? paths.paper : join(dirname(journal.path), "paper.json");
    const file = await openPaperFile(paperPath, async () => ({ account: user, market: await ctx.perp.readMarket(coin), usdc: st.fund.perpUsd }));
    const price = !st.prices ? undefined : at(st.phase) <= at("drop") ? st.prices.start : at(st.phase) <= at("rise") ? st.prices.low : st.prices.high;
    const kit = await installPriceKit({
      client: fork.client,
      test: fork.test,
      market: ctx.market,
      executor: st.executor!,
      owner: user,
      paper: async () => file.paper,
      ...(price !== undefined && { price }),
      // Funded once (from Morpho Blue's balance on the fork); a resumed demo only re-installs it.
      ...(st.kitFunded && { fundUsd: 0.01 }),
    });
    if (!st.prices) {
      const p = kit.price();
      save({ ...st, kitFunded: true, prices: { start: p, low: p * (1 - move), high: p * (1 - move) * (1 + move) } });
    } else if (!st.kitFunded) save({ ...st, kitFunded: true });
    if (st.phase === "setup") advance("start");

    const balance = walletBalance(fork, usdcToken, user);
    if (file.resumed) for (const line of await reconcileBridge({ journal, file, balance })) console.log(`demo: ${line}`);
    const venue = demoVenue({ ctx, fork, executor: st.executor!, kit, paper: file.paper, bridge: (j) => demoBridge({ journal: j, chain: ctx.market.chain as EvmChain, file, balance, user, delayMs: o.bridgeDelayMs ?? 5_000 }) });
    const alerter = createAlerter(ctx.log);
    const ev = await engineVenue(ctx, venue, { journal, faults: NO_FAULTS, alerter, resizer: reportingResizer(longResizer, ctx) });
    const report = journalReporter(ctx, ev);
    const prices = st.prices!;

    const rebalance = async (mark: number, what: string) => {
      const deadline = Date.now() + (o.phaseTimeoutMs ?? 15 * 60_000);
      const log = new EpisodeLog(journal);
      let idle = 0;
      let late = false;
      const quiet = (r: TickResult) => r.status === "idle" && ev.bridge.inFlight().length === 0 && log.openIds().length === 0;
      const daemon = new Daemon({
        goal: { kind: "run" },
        build: async () => ev,
        config: ev.config,
        alerter,
        log: ctx.log,
        intervalMs: o.intervalMs ?? 2_000,
        busyMs: 250,
        onTick: (r) => report.afterTick(r),
        until: (r) => {
          if (Date.now() > deadline) return (late = true);
          if (!quiet(r)) return false;
          // An episode since the move, all of it done; or a move that reached no trigger (the daemon idles).
          return journal.actions(EPISODE_KIND).some((a) => a.steps[0]!.seq > mark) || ++idle >= 3;
        },
      });
      const r = await daemon.run();
      if (late) throw new Error(`demo: ${what}: the daemon did not settle within ${(o.phaseTimeoutMs ?? 15 * 60_000) / 60_000} min (last: ${r.last?.status}: ${r.last?.reason}); run the demo again to resume`);
      const since = new EpisodeLog(journal).ids().filter((id) => journal.action(id)!.steps[0]!.seq > mark);
      if (since.length === 0) console.log(`  (the move reached no trigger: nothing to rebalance)`);
      return since;
    };

    if (st.phase === "start") {
      console.log(`\n1. Start: ${usd(st.fund.chainUsd)} on ${ctx.market.chain} and ${usd(st.fund.perpUsd)} on the paper Hyperliquid, ${coin} at ${prices.start.toFixed(2)}`);
      await runStart(ctx, ev, report);
      await printPosition(ev);
      advance("drop");
    }
    if (st.phase === "drop") {
      console.log(`\n2. ${coin} −${pct(move)}: ${prices.start.toFixed(2)} → ${prices.low.toFixed(2)} (the Morpho oracle, the swap router and the paper mark together)`);
      await kit.setPrice(prices.low);
      advance("after-drop", { marks: { ...st.marks, drop: lastSeq(journal) } });
    }
    if (st.phase === "after-drop") {
      console.log(`  the daemon's loop (goal run) rebalances`);
      await rebalance(st.marks.drop!, "the drop");
      await printPosition(ev);
      advance("rise");
    }
    if (st.phase === "rise") {
      console.log(`\n3. ${coin} +${pct(move)}: ${prices.low.toFixed(2)} → ${prices.high.toFixed(2)}`);
      await kit.setPrice(prices.high);
      advance("after-rise", { marks: { ...st.marks, rise: lastSeq(journal) } });
    }
    if (st.phase === "after-rise") {
      console.log(`  the daemon's loop (goal run) rebalances`);
      await rebalance(st.marks.rise!, "the rise");
      await printPosition(ev);
      advance("close");
    }
    if (st.phase === "close") {
      console.log(`\n4. Close: goal flat, consolidated (the long first, then the short, then Hyperliquid's USDC home)`);
      await runFlat(ctx, ev, report, { consolidate: true });
      advance("done");
    }
    await summary(ev, st);
    return { state: st, ev };
  } finally {
    rehearsal?.dispose();
    if (!rehearsal) journal.close();
    stopFork();
  }
}

/** Both legs, their distances against the targets, and the equity, read fresh. */
async function printPosition(ev: EngineVenue): Promise<void> {
  const s = await ev.readRaw({ staged: NO_STAGED });
  const p = s.policy;
  const d = distances(p, ev.targets);
  const t = ev.targets;
  console.log(
    `  Position: ${p.collateral} ${ev.market.collateral.symbol} long, ${p.debt.toFixed(2)} USDC debt (d_L ${pct(d.lending)}; trigger ${pct(t.lending.trigger)}, target ${pct(t.lending.target)}) · ` +
      `${p.short} ${ev.market.hedge.coin} short, margin ${p.margin.toFixed(2)} (d_P ${pct(d.perp)}; trigger ${pct(t.perp.trigger)}, target ${pct(t.perp.target)}) · equity ${usd(equityOf(s))}`,
  );
}

/** Equity across the venues: the long at the mark, less the debt, the wallet's USDC, the short's margin and free USDC, and transfers in flight. */
function equityOf(s: Awaited<ReturnType<EngineVenue["readRaw"]>>): number {
  const p = s.policy;
  const inFlight = s.inFlight.reduce((a, t) => a + Number(formatUnits(t.amount - t.fee, 6)), 0);
  return (p.collateral + (p.walletCollateral ?? 0)) * p.mark * p.ratio - p.debt + p.wallet + p.margin + p.freeMargin + inFlight;
}

/** What the demo did, from the journal: episodes, transfers, transactions; and the equity against what it started with. */
async function summary(ev: EngineVenue, st: DemoState): Promise<void> {
  const log = new EpisodeLog(ev.journal);
  const eps = log.ids().map((id) => log.load(id));
  const transfers = ev.journal.actions(BRIDGE_KIND).map(transferFromJournal);
  const txs = eps.flatMap((e) => e.steps.flatMap((s) => s.settled.filter((x) => x.status === "applied").map((x) => s.intents[x.intent]!.key))).filter((k) => k.kind === "baseTx");
  const fees = transfers.filter((t) => t.status === "arrived").reduce((a, t) => a + Number(formatUnits(t.fee, 6)), 0);
  console.log(`\nDemo: ${eps.length} episode(s):`);
  for (const e of eps) console.log(`  ${e.id}: ${e.planGoal.kind} → ${e.planKind}${e.plan.cause ? ` (${e.plan.cause})` : ""}, ${e.steps.length} step(s), ${e.end ?? "open"}, cost ${usd(e.costUsd)}`);
  console.log(`Transfers: ${transfers.map((t) => `${t.direction} ${Number(formatUnits(t.amount, 6)).toFixed(2)} ${t.status}`).join(", ") || "none"} (route fees ${usd(fees)})`);
  const s = await ev.readRaw({ staged: NO_STAGED });
  const start = st.fund.chainUsd + st.fund.perpUsd;
  console.log(`Equity: ${usd(start)} at the start → ${usd(equityOf(s))} now (${ev.market.hedge.coin} ${st.prices!.start.toFixed(2)} → ${st.prices!.high.toFixed(2)})`);
  console.log(`demo: ${st.phase === "done" ? "done" : `at ${st.phase}`} (${eps.length} episodes, ${transfers.length} transfers, ${txs.length} transactions${eps.every((e) => e.end) ? "" : ", an episode open"})`);
}

