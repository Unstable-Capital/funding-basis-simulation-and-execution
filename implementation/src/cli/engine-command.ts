/**
 * The one-shot engine commands' shared flow (start, open, close, flatten, rehearse; P8a1's children): engineCommand is
 * the whole sequence (the signer, claimLive, the live journal, the rehearsal, then with --execute the live run), the
 * engine wired on each venue (engine-venue.ts), its progress printed (engine-report.ts), the goal driven to its end,
 * and the outcome turned into the command's result or an error naming what to do next. A rehearsal runs on its own
 * throwaway journal; the live run on the data directory's (engineJournal), whose episodes the engine resumes.
 */
import { freePerpUsdc } from "../capital/deposits.ts";
import { equityForPerp, requiredDeposits } from "../capital/plan.ts";
import { errorLine } from "../chain/rpc.ts";
import type { Config } from "../config/schema.ts";
import { withFundedLogging } from "../log/logger.ts";
import { usd } from "../format.ts";
import { NO_TRANSFER_USD, planStartup, STARTUP_KIND, type StartPlan } from "../startup/plan.ts";
import { printStartPlan } from "../startup/print.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { resolveCommands } from "../engine/recover.ts";
import { startRebalances } from "../engine/safe.ts";
import { NO_FAULTS, type Engine, type Goal } from "../engine/types.ts";
import { longResizer } from "../executor/executor.ts";
import type { LendingMarket } from "../markets/index.ts";
import { Journal } from "../state/journal.ts";
import { hedgeExposure, hedgeRatio } from "../strategy/hedge.ts";
import { checkHedgeAccount, checkShortAccount } from "../strategy/short.ts";
import { notionalForLendingEquity, shortMargin, type Prices, type Targets } from "../strategy/targets.ts";
import type { Context } from "./context.ts";
import { commandAlerter, journalReporter, reportingResizer } from "./engine-report.ts";
import { driveDefaults, driveGoal, engineVenue, realSleep, rehearsalJournal, type DriveOptions, type DriveResult, type EngineVenue, type EngineVenueOptions } from "./engine-venue.ts";
import { claimLive, liveTrader, rehearseThenExecute, type Venue } from "./venue.ts";

type Reporter = ReturnType<typeof journalReporter>;
/** How a command drives its goal: the poll, the timeout, and (tests) the clock. */
export type CommandOptions = Pick<DriveOptions, "pollMs" | "timeoutMs" | "now" | "sleep">;

/**
 * The data directory's journal for an engine command run for real, opened as its one writer (refused while another
 * process, `lfa run` say, holds it). Refused too while P6's own start-up executor left one open, but for a flat
 * (`flat`: close, flatten): nothing resumes that kind any more, and a flat plans from the venues alone, then ends it.
 */
export function engineJournal(ctx: Pick<Context, "path" | "config">, o: { flat?: boolean } = {}): Journal {
  const journal = new Journal(ctx.path(ctx.config.paths.journal));
  const old = journal.open(STARTUP_KIND);
  if (old.length > 0 && !o.flat) {
    journal.close();
    throw new Error(
      `start-up ${old.map((a) => a.id).join(", ")} (P6's executor, from before P6b) is still open in the journal, which the engine does not resume: check \`npm run status\`, then \`npm run close -- --execute\` (or \`npm run flatten -- --execute\`): it closes whatever that start-up opened and, once both legs are flat, ends it`,
    );
  }
  return journal;
}

/** End P6's start-ups left open (the journal's STARTUP_KIND): called once a flat is reached, nothing of them is open. */
function endOldStartups(journal: Journal, by: string): void {
  for (const a of journal.open(STARTUP_KIND)) {
    journal.end(a.id, STARTUP_KIND, "closed", { note: `ended by ${by}: both legs are flat (P6's start-up, from before P6b, stopped at "${a.step}")` });
    console.log(`P6's start-up ${a.id} (stopped at "${a.step}") is ended: both legs are flat.`);
  }
}

export interface EngineCommandOptions {
  execute: boolean;
  rebind?: boolean;
  /** A rehearsal's funding (--fund, --fund-hyperliquid). */
  fundUsd?: number;
  fundPerpUsd?: number;
  /**
   * The command reaches flat (close, flatten): it runs beside a P6 start-up left open (engineJournal), and ends it; its
   * rehearsal forks the first healthy RPC when none serves archive state (rehearsalForkUrl's `archiveRequired: false`).
   */
  flat?: boolean;
  /** With --execute, once the live journal is open and before the rehearsal (start: follow a transfer left in flight). */
  prepare?: (live: Journal) => Promise<void>;
  /** The effective config on each venue (open: the cap of its equity); default ctx.config. */
  config?: (v: Venue) => Promise<Config | undefined>;
}

/**
 * The sequence every one-shot engine command runs, in this order (P7b's daemon and P8a1's children build on the same
 * parts): with --execute, the signer checked (a read), then claimLive (this must be the strategy wallet's data
 * directory) before the live journal is opened for writing (engineJournal), then `prepare`; the rehearsal on its own
 * throwaway journal and, with --execute, the live run on the data directory's (rehearseThenExecute with `lock: false`:
 * this command holds the journal itself). A drill (LFA_FAULTS with --drill) is armed for the run it targets: the live
 * one with --execute (the rehearsal then runs with none: a drill there would stop the live run from ever starting, and
 * a kill would leave the rehearsal's journal behind), else the rehearsal.
 */
export async function engineCommand(ctx: Context, o: EngineCommandOptions, run: (ev: EngineVenue, report: Reporter) => Promise<unknown>): Promise<void> {
  let live: Journal | undefined;
  if (o.execute) {
    // A read: nothing is sent for an account the signer cannot act for (a close's buy-back must be possible before
    // the long is touched).
    await liveTrader(ctx).checkSigner();
    await claimLive(ctx, { rebind: o.rebind ?? false });
    live = engineJournal(ctx, { flat: o.flat ?? false });
  }
  try {
    const fundedJournal = live;
    if (fundedJournal && o.prepare) await withFundedLogging(true, () => o.prepare!(fundedJournal));
    // A flat reduces exposure: its rehearsal may fork a pruned endpoint when no archive answers (rehearsalForkUrl).
    await rehearseThenExecute(ctx, { execute: o.execute, rebind: o.rebind ?? false, fundUsd: o.fundUsd, fundPerpUsd: o.fundPerpUsd, lock: false, archiveRequired: !o.flat }, async (v) => {
      await withEngine(ctx, v, v.live ? live : undefined, run, runOptions(o.execute, v, await o.config?.(v)));
    });
  } finally {
    live?.close();
  }
}

/**
 * What engineCommand builds the engine on `v` with: the effective config, and with --execute no faults on the
 * rehearsal (a drill targets the live run; engineVenue loads them there, loadFaults).
 */
export function runOptions(execute: boolean, v: Pick<Venue, "live">, config?: Config): Omit<EngineVenueOptions, "journal"> {
  return { ...(config && { config }), ...(execute && !v.live && { faults: NO_FAULTS }) };
}

/**
 * Run `f` with the engine on `v`: on the live venue over `live` (the data directory's journal, kept open by the
 * caller), on a rehearsal over its own throwaway journal, removed afterwards.
 */
export async function withEngine<T>(
  ctx: Context,
  v: Venue,
  live: Journal | undefined,
  f: (ev: EngineVenue, report: Reporter) => Promise<T>,
  o: Omit<EngineVenueOptions, "journal"> = {},
): Promise<T> {
  if (v.live && !live) throw new Error("a live engine run needs the data directory's journal");
  const rehearsal = v.live ? undefined : rehearsalJournal();
  try {
    return await withFundedLogging(v.live, async () => {
      const ev = await engineVenue(ctx, v, { journal: live ?? rehearsal!.journal, resizer: reportingResizer(longResizer, ctx), alerter: commandAlerter(ctx.log), ...o });
      return f(ev, journalReporter(ctx, ev));
    });
  } finally {
    rehearsal?.dispose();
  }
}

/** What an engine goal left, read fresh (the raw reading: no fee quote, no credit wait): the legs, for the command's summary and the state file. */
export async function readLegs(ctx: Pick<Context, "market">, ev: Pick<EngineVenue, "readRaw"> & { venue: CommandVenue["venue"] }) {
  const s = await ev.readRaw({ staged: NO_STAGED });
  const pos = await ev.venue.lending.readPosition(ev.venue.user);
  return { snap: s, pos, exposure: await hedgeExposure(ev.venue.client, ctx.market, pos.collateral), short: Math.max(0, s.policy.short) };
}

/** Why a goal did not get there, as an error naming what to do next (L5's `lfa resolve` commands included). */
function stopped(ev: Pick<EngineVenue, "journal">, goal: Goal, r: DriveResult): Error {
  const log = new EpisodeLog(ev.journal);
  const open = log.openIds().flatMap((id) => log.load(id).open);
  const resolve = open.length > 0 ? `; the open keys settle on the next run, or by hand: ${resolveCommands(open).join(" | ")}` : "";
  switch (r.outcome) {
    case "halted":
      return new Error(`${goal.kind} halted (L5): ${r.last.reason}${resolve}`);
    case "timeout":
      return new Error(`${goal.kind} still waiting (${r.last.reason}); the journal keeps it: run the command again to resume${resolve}`);
    default:
      return new Error(`${goal.kind} ended ${r.last.end ?? r.outcome}: ${r.last.reason}`);
  }
}

/** What runStart and runFlat use of the engine's wiring (engineVenue's; a test composes sim-world's the same way). */
export type CommandVenue = Pick<EngineVenue, "engine" | "bridge" | "journal" | "readRaw" | "hooks" | "hl" | "targets" | "config" | "market" | "mode"> & {
  venue: Pick<Venue, "live" | "user" | "client"> & { lending: Pick<LendingMarket, "readPosition"> };
};

/**
 * Goal start (decision 4 on the engine): planStartup's split, the transfer grossed up for its fee and waited for, then
 * both legs opened (the long from the wallet's USDC, the short at collateral × ratio, its margin to m_t). Each distinct
 * plan is printed before the tick that acts on it (`capBy` names what caps the start, `open --equity`'s). P6's
 * short-account check comes first: from nothing (no episode open, no long) the Hyperliquid account must hold no
 * position in the coin, nor use portfolio margin. A start whose short fails after L0 goes flat (L4): the error then
 * says the position was unwound. Resolves once both legs are open; throws when the start cannot run.
 */
export async function runStart(ctx: Pick<Context, "market" | "key" | "log" | "store">, ev: CommandVenue, report: Pick<Reporter, "afterTick">, o: CommandOptions & { capBy?: string } = {}) {
  const goal: Goal = { kind: "start" };
  const coin = ctx.market.hedge.coin;
  const log = new EpisodeLog(ev.journal);
  // P6's check, before anything is sent (the rehearsal's paper account copies balances, not positions: the live run
  // checks the real one). A position in the coin would read as the strategy's own short, unhedged, and the engine's
  // hedge restore would buy it back before the start opened anything.
  if (log.openIds().length === 0 && (await ev.venue.lending.readPosition(ev.venue.user)).collateral === 0n) {
    try {
      checkHedgeAccount(await ev.hl.readAccount(ev.hl.account), coin);
    } catch (err) {
      throw new Error(`cannot start: ${errorLine(err)} (if it is the strategy's own, left by an earlier run, \`npm run close -- --execute\` closes it; otherwise use an account without one); nothing was sent`);
    }
  }
  let printed: string | undefined;
  let lastReason: string | undefined;
  let lastPlan: StartPlan | undefined;
  // The plan the engine makes from each reading it takes with no position open, printed once per distinct plan: the
  // split and the transfer before it goes, the open (from the balances as they are) once it arrived.
  const prev = ev.hooks.onFlatReading;
  ev.hooks.onFlatReading = (snap) => {
    if (snap.inFlight.length > 0 || log.openIds().length > 0) return;
    const p = snap.policy;
    const rebalance = startRebalances(log.newestFirst());
    const plan = (lastPlan = planStartup(ev.config, ev.targets, snap.balances, coin, { mark: p.mark, ratio: p.ratio, oracle: p.oracle }, rebalance, o.capBy ? { capBy: o.capBy } : {}));
    const key = JSON.stringify([plan.transfer, plan.check.plan, plan.check.issues]);
    if (key === printed) return;
    printed = key;
    printStartPlan(ev, ev.targets, snap.balances, plan, ev.hl.account, rebalance);
  };
  const drive = () =>
    driveGoal(ev, goal, {
      ...o,
      onTick: async (t) => {
        lastReason = t.reason;
        await report.afterTick(t);
      },
    });
  let r: DriveResult;
  try {
    r = await drive();
    // P6's spot → perps moves, kept: a withdrawal leaves from perps, and the short margins from perps, so a standard
    // account's spot USDC that either needs is moved there first (the engine plans no such step: it stops, naming the
    // amount). The move is between the account's own balances; the next plan reads them again, so a lost reply is
    // never moved twice. At most one before the withdrawal and one before the open.
    for (let moves = 0; r.outcome === "idle" && moves < 2; moves++) {
      // A start refused (gas, size, signer…) moves nothing: it checks before it sends anything.
      if (!lastPlan?.check.ready) break;
      const withdrawal = lastPlan?.transfer?.direction === "fromHyperCore";
      const move = !lastPlan ? 0 : withdrawal ? lastPlan.transfer!.spotToPerps : lastPlan.transfer ? 0 : lastPlan.perpsFromSpot;
      if (!(move > 0)) break;
      console.log(`Moving ${usd(move)} on Hyperliquid from spot to perps, where ${withdrawal ? "withdrawals leave from" : "the short is margined from"}.`);
      await ev.hl.transferToPerp(move);
      r = await drive();
    }
  } finally {
    ev.hooks.onFlatReading = prev;
  }
  if (r.outcome === "aborted") {
    const ep = log.load(r.last.episode!);
    const l4 = ep.recoveries.find((x) => x.level === "L4");
    if (l4) {
      // The failure that took L4: the short step's last attempt (not a later one of the flat's own, retried at L0).
      const short = ep.steps.find((s) => s.index === l4.step)?.failed.filter((f) => f.class !== "partial").at(-1);
      throw new Error(`short failed, position unwound: ${short?.error ?? l4.reason}`);
    }
  }
  if (r.outcome !== "idle") throw stopped(ev, goal, r);
  const legs = await readLegs(ctx, ev);
  if (!(legs.pos.collateral > 0n && legs.short > 0)) throw new Error(`cannot start: ${lastReason ?? r.last.reason}`);
  if (ev.venue.live) {
    const c = legs.snap.policy;
    ctx.store.save({
      ...ctx.store.load(),
      market: ctx.key,
      stage: "hedged",
      long: { openedAt: new Date().toISOString(), collateral: String(legs.pos.collateral), debt: String(legs.pos.debt), txHash: "engine" },
      short: { openedAt: new Date().toISOString(), coin, size: legs.short, avgPrice: c.entryPrice ?? c.mark },
    });
    console.log('State is now "hedged".');
  }
  ctx.log.info("start", { live: ev.venue.live, mode: ev.mode, exposure: legs.exposure, short: legs.short, episodes: r.results.map((x) => x.episode).filter(Boolean) });
  return legs;
}

/**
 * Goal flat (close, flatten): the Base close confirmed, then the reduce-only buy-back; `consolidate` then bridges
 * Hyperliquid's free USDC to the chain (journaled as the flat's bridge step) and waits for it. `flatten`: an episode of
 * another goal still open is ended first (once its keys are settled), handing over to flat, so flat is reached from any
 * state; `close` lets the engine finish it first. A flat is never stopped by the breakers (it only reduces exposure).
 * Once flat, live, P6's start-up left open (from before P6b) is ended too.
 */
export async function runFlat(
  ctx: Pick<Context, "market" | "log" | "store" | "env" | "perp">,
  ev: CommandVenue,
  report: Pick<Reporter, "afterTick" | "ran">,
  o: CommandOptions & { consolidate?: boolean; flatten?: boolean } = {},
) {
  const goal: Goal = { kind: "flat", ...(o.consolidate && { consolidate: true }) };
  if (o.flatten) await abandonOpen(ev, report, o);
  const r = await driveGoal(ev, goal, { ...o, onTick: (t) => report.afterTick(t) });
  if (r.outcome !== "idle") throw stopped(ev, goal, r);
  const legs = await readLegs(ctx, ev);
  const coin = ctx.market.hedge.coin;
  if (!report.ran.long) console.log(legs.pos.collateral > 0n ? "The long is still open." : "No long position.");
  if (!report.ran.short) console.log(legs.short > 0 ? `The ${coin} short is still open on ${ev.hl.network}.` : `No ${coin} short on ${ev.hl.network}.`);
  // A paper venue does not hold the real account's short: say what a live close would buy back.
  if (ev.hl.network === "paper" && ctx.env.HL_ACCOUNT_ADDRESS) {
    const real = (await ctx.perp.readAccount(ctx.env.HL_ACCOUNT_ADDRESS)).positions.find((p) => p.coin === coin && p.size < 0);
    if (real) console.log(`  (live, the real account's ${-real.size} ${coin} short on Hyperliquid ${ctx.perp.network} is bought back)`);
  }
  if (legs.pos.collateral > 0n || legs.pos.debt > 0n || legs.short > 0) throw new Error(`flat not reached: ${r.last.reason}`);
  if (ev.venue.live) {
    endOldStartups(ev.journal, o.flatten ? "flatten" : "close");
    ctx.store.save({ ...ctx.store.load(), stage: "idle", long: undefined, short: undefined, capital: undefined });
    console.log('State is now "idle".');
  }
  ctx.log.info(o.flatten ? "flatten" : "close", { live: ev.venue.live, mode: ev.mode, consolidate: o.consolidate ?? false, wallet: legs.snap.balances.walletUsdc, hlFree: legs.snap.policy.freeMargin });
  return legs;
}

/**
 * flatten's first part: the open episode of another goal (not an emergency, a hedge restore or a flat, which run on)
 * is ended `aborted` by the operator (`by: operator`: the breakers do not count it), handing over to flat, once none
 * of its keys is open. While one is, a tick of goal flat settles it (the engine resumes before anything else; an
 * emergency still acts, and the episode may finish its group); a key whose outcome stays unknown (L5) stops the
 * flatten with its `lfa resolve` commands.
 */
export async function abandonOpen(ev: { engine: Engine; journal: Journal; venue: Pick<Venue, "live"> }, report: Pick<Reporter, "afterTick">, o: CommandOptions = {}): Promise<void> {
  const log = new EpisodeLog(ev.journal);
  const defaults = driveDefaults(ev.venue.live);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const deadline = now() + (o.timeoutMs ?? defaults.timeoutMs);
  for (;;) {
    const id = log.openIds().at(-1);
    if (!id) return;
    const ep = log.load(id);
    if (ep.plan.kind === "emergency" || ep.plan.kind === "hedge" || ep.goal.kind === "flat") return;
    if (ep.open.length === 0) {
      log.end(id, "aborted", { reason: `operator flatten: ${ep.goal.kind} (${ep.plan.kind}) abandoned`, costUsd: ep.costUsd, next: { kind: "flat" }, by: "operator" });
      console.log(`Episode ${id} (${ep.goal.kind}: ${ep.plan.kind}) ended by the flatten; flat takes over.`);
      continue;
    }
    const r = await ev.engine.tick({ kind: "flat" });
    await report.afterTick(r);
    const after = log.load(id);
    if (after.end || after.open.length === 0) continue;
    // Halted only because the venues cannot be read (nothing journaled): read again, as for a key still settling.
    if (r.status === "halted" && !r.unread) throw new Error(`flatten: episode ${id} is halted with keys whose outcome is not known (${r.reason}); settle them first: ${resolveCommands(after.open).join(" | ")}`);
    if (now() >= deadline) throw new Error(`flatten: episode ${id} still has ${after.open.length} key(s) settling; run flatten again, or settle them: ${resolveCommands(after.open).join(" | ")}`);
    await sleep(o.pollMs ?? defaults.pollMs);
  }
}

/**
 * `open` (and the lifecycle rehearsal) on the engine: goal start for `equityUsd` of lending equity from the balances
 * as they are, no transfer. The effective config caps the start at the total that puts `equityUsd` on the chain
 * (capital.maxEquityUsd; runStart's `capBy` names it `open --equity` in the plan's note) and plans no transfer
 * (bridge.minTransferUsd NO_TRANSFER_USD): the side short of its share sets the size, as P6's hedged open did. Its
 * episodes journal this config (their configHash differs from the daemon's).
 */
export function openConfig(config: Config, t: Targets, equityUsd: number): Config {
  const per = requiredDeposits(1, t);
  const deploy = (equityUsd * (per.lendingUsdc + per.perpUsdc)) / per.lendingUsdc;
  return { ...config, capital: { ...config.capital, maxEquityUsd: Math.ceil(deploy * 100) / 100 }, bridge: { ...config.bridge, minTransferUsd: NO_TRANSFER_USD } };
}
/** How runStart names openConfig's cap in the plan's note. */
export const openCap = (equityUsd: number) => `open --equity ${equityUsd.toFixed(2)}`;

/**
 * P6's checks before an open, kept: the lending equity Hyperliquid's free USDC can margin the short of at these prices
 * (equityForPerp cuts it when the oracle and the mark differ), and the short account checked before the long opens (the
 * signer trades it, no position in the coin, the USDC to margin the short), so that nothing is sent when the short
 * could not follow. Returns the equity to open with.
 */
export async function openPreflight(ctx: Context, v: Venue, t: Targets, requestedUsd: number): Promise<number> {
  const { market } = ctx;
  const coin = market.hedge.coin;
  const perp = await v.perp();
  const [perpMarket, lending, ratio, account] = await Promise.all([ctx.perp.readMarket(coin), v.lending.readMarket(), hedgeRatio(v.client, market), perp.readAccount(perp.account)]);
  const prices: Prices = { mark: perpMarket.mark, ratio, oracle: lending.collateralPrice };
  for (const w of t.warnings) console.log(`Note: ${w}`);
  const free = freePerpUsdc(account);
  const equityUsd = equityForPerp(t, requestedUsd, free, prices);
  if (equityUsd < requestedUsd) console.log(`Note: Hyperliquid's ${usd(free)} free margins the short of ${usd(equityUsd)} of lending equity at these prices: opening with that, not ${usd(requestedUsd)}`);
  await checkShortAccount(perp, { coin, marginUsd: shortMargin(notionalForLendingEquity(t, equityUsd, prices), t.perpMarginRatio, t.perpLeverage) });
  return equityUsd;
}
