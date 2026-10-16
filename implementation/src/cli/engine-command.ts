/**
 * The one-shot engine commands' shared flow (start, open, close, flatten, rehearse): the engine wired on the venue
 * (engine-venue.ts), its progress printed (engine-report.ts), the goal driven to its end, and the outcome turned into
 * the command's result or an error naming what to do next. A rehearsal runs on its own throwaway journal; the live run
 * on the data directory's (engineJournal), whose episodes the engine resumes.
 */
import { freePerpUsdc } from "../capital/deposits.ts";
import { equityForPerp, requiredDeposits } from "../capital/plan.ts";
import type { Config } from "../config/schema.ts";
import { usd } from "../format.ts";
import { planStartup, STARTUP_KIND, type StartPlan } from "../startup/plan.ts";
import { printStartPlan } from "../startup/print.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { resolveCommands } from "../engine/recover.ts";
import { startRebalances } from "../engine/safe.ts";
import type { Goal } from "../engine/types.ts";
import { longResizer } from "../executor/executor.ts";
import { Journal } from "../state/journal.ts";
import { hedgeExposure, hedgeRatio } from "../strategy/hedge.ts";
import { checkShortAccount } from "../strategy/short.ts";
import { notionalForLendingEquity, shortMargin, type Prices, type Targets } from "../strategy/targets.ts";
import type { Context } from "./context.ts";
import { commandAlerter, journalReporter, reportingResizer } from "./engine-report.ts";
import { driveGoal, engineVenue, rehearsalJournal, type DriveOptions, type DriveResult, type EngineVenue, type EngineVenueOptions } from "./engine-venue.ts";
import type { Venue } from "./venue.ts";

type Reporter = ReturnType<typeof journalReporter>;
/** How a command drives its goal: the poll, the timeout, and (tests) the clock. */
export type CommandOptions = Pick<DriveOptions, "pollMs" | "timeoutMs" | "now" | "sleep">;

/**
 * The data directory's journal for an engine command run for real, opened as its one writer (refused while another
 * process, `lfa run` say, holds it). Refused too while P6's own start-up executor left one open: nothing resumes that
 * kind any more.
 */
export function engineJournal(ctx: Pick<Context, "path" | "config">): Journal {
  const journal = new Journal(ctx.path(ctx.config.paths.journal));
  const old = journal.open(STARTUP_KIND);
  if (old.length > 0) {
    journal.close();
    throw new Error(
      `start-up ${old.map((a) => a.id).join(", ")} (P6's executor) is still open in the journal, which the engine does not resume: check \`npm run status\`, close what it opened with \`npm run close -- --execute\`, then end it by hand`,
    );
  }
  return journal;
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
    const ev = await engineVenue(ctx, v, { journal: live ?? rehearsal!.journal, resizer: reportingResizer(longResizer, ctx), alerter: commandAlerter(ctx.log), ...o });
    return await f(ev, journalReporter(ctx, ev));
  } finally {
    rehearsal?.dispose();
  }
}

/** What an engine goal left, read fresh: the legs, for the command's summary and the state file. */
export async function readLegs(ctx: Pick<Context, "market">, ev: EngineVenue) {
  const s = await ev.readFresh({ staged: NO_STAGED });
  const pos = await ev.venue.lending.readPosition(ev.venue.user);
  return { snap: s, pos, exposure: await hedgeExposure(ev.venue.client, ctx.market, pos.collateral), short: Math.max(0, s.policy.short) };
}

/** Why a goal did not get there, as an error naming what to do next (L5's `lfa resolve` commands included). */
function stopped(ev: EngineVenue, goal: Goal, r: DriveResult): Error {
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

/**
 * Goal start (decision 4 on the engine): planStartup's split, the transfer grossed up for its fee and waited for, then
 * both legs opened (the long from the wallet's USDC, the short at collateral × ratio, its margin to m_t). Each distinct
 * plan is printed before the tick that acts on it. A start whose short fails after L0 goes flat (L4): the error then
 * says the position was unwound. Resolves once both legs are open; throws when the start cannot run.
 */
export async function runStart(ctx: Context, ev: EngineVenue, report: Reporter, o: CommandOptions = {}) {
  const goal: Goal = { kind: "start" };
  const log = new EpisodeLog(ev.journal);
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
    const plan = (lastPlan = planStartup(ev.config, ev.targets, snap.balances, ctx.market.hedge.coin, { mark: p.mark, ratio: p.ratio, oracle: p.oracle }, rebalance));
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
    // P6's spot → perps move, kept: a withdrawal leaves from perps, so a standard account's spot USDC that it needs is
    // moved there first (the engine plans no such step: it stops, naming the amount). The move is between the
    // account's own balances; the next plan reads them again, so a lost reply is never moved twice.
    const move = lastPlan?.transfer?.spotToPerps ?? 0;
    if (r.outcome === "idle" && move > 0 && lastPlan?.transfer?.direction === "fromHyperCore") {
      console.log(`Moving ${usd(move)} on Hyperliquid from spot to perps, where withdrawals leave from.`);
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
      short: { openedAt: new Date().toISOString(), coin: ctx.market.hedge.coin, size: legs.short, avgPrice: c.entryPrice ?? c.mark },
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
 * state; `close` lets the engine finish it first.
 */
export async function runFlat(ctx: Context, ev: EngineVenue, report: Reporter, o: CommandOptions & { consolidate?: boolean; flatten?: boolean } = {}) {
  const goal: Goal = { kind: "flat", ...(o.consolidate && { consolidate: true }) };
  if (o.flatten) await abandonOpen(ev, report, o);
  const r = await driveGoal(ev, goal, { ...o, onTick: (t) => report.afterTick(t) });
  if (r.outcome !== "idle") throw stopped(ev, goal, r);
  const legs = await readLegs(ctx, ev);
  if (!report.ran.long) console.log(legs.pos.collateral > 0n ? "The long is still open." : "No long position.");
  if (!report.ran.short) console.log(legs.short > 0 ? `The ${ctx.market.hedge.coin} short is still open on ${ev.hl.network}.` : `No ${ctx.market.hedge.coin} short on ${ev.hl.network}.`);
  // A paper venue does not hold the real account's short: say what a live close would buy back.
  if (ev.hl.network === "paper" && ctx.env.HL_ACCOUNT_ADDRESS) {
    const real = (await ctx.perp.readAccount(ctx.env.HL_ACCOUNT_ADDRESS)).positions.find((p) => p.coin === ctx.market.hedge.coin && p.size < 0);
    if (real) console.log(`  (live, the real account's ${-real.size} ${ctx.market.hedge.coin} short on Hyperliquid ${ctx.perp.network} is bought back)`);
  }
  if (legs.pos.collateral > 0n || legs.pos.debt > 0n || legs.short > 0) throw new Error(`flat not reached: ${r.last.reason}`);
  if (ev.venue.live) {
    ctx.store.save({ ...ctx.store.load(), stage: "idle", long: undefined, short: undefined, capital: undefined });
    console.log('State is now "idle".');
  }
  ctx.log.info(o.flatten ? "flatten" : "close", { live: ev.venue.live, mode: ev.mode, consolidate: o.consolidate ?? false, wallet: legs.snap.balances.walletUsdc, hlFree: legs.snap.policy.freeMargin });
  return legs;
}

/**
 * flatten's first part: the open episode of another goal (not an emergency, a hedge restore or a flat, which run on)
 * is ended `aborted` by the operator, handing over to flat, once none of its keys is open. While one is, a tick of
 * goal flat settles it (the engine resumes before anything else; an emergency still acts, and the episode may finish
 * its group); a key whose outcome stays unknown (L5) stops the flatten with its `lfa resolve` commands.
 */
export async function abandonOpen(ev: Pick<EngineVenue, "engine" | "journal" | "venue">, report: Pick<Reporter, "afterTick">, o: CommandOptions = {}): Promise<void> {
  const log = new EpisodeLog(ev.journal);
  const now = o.now ?? Date.now;
  const deadline = now() + (o.timeoutMs ?? (ev.venue.live ? 45 : 10) * 60_000);
  for (;;) {
    const id = log.openIds().at(-1);
    if (!id) return;
    const ep = log.load(id);
    if (ep.plan.kind === "emergency" || ep.plan.kind === "hedge" || ep.goal.kind === "flat") return;
    if (ep.open.length === 0) {
      log.end(id, "aborted", { reason: `operator flatten: ${ep.goal.kind} (${ep.plan.kind}) abandoned`, costUsd: ep.costUsd, next: { kind: "flat" } });
      console.log(`Episode ${id} (${ep.goal.kind}: ${ep.plan.kind}) ended by the flatten; flat takes over.`);
      continue;
    }
    const r = await ev.engine.tick({ kind: "flat" });
    await report.afterTick(r);
    const after = log.load(id);
    if (after.end || after.open.length === 0) continue;
    if (r.status === "halted") throw new Error(`flatten: episode ${id} is halted with keys whose outcome is not known (${r.reason}); settle them first: ${resolveCommands(after.open).join(" | ")}`);
    if (now() >= deadline) throw new Error(`flatten: episode ${id} still has ${after.open.length} key(s) settling; run flatten again, or settle them: ${resolveCommands(after.open).join(" | ")}`);
    await (o.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms))))(o.pollMs ?? (ev.venue.live ? 5_000 : 1_000));
  }
}

/**
 * `open` (and the lifecycle rehearsal) on the engine: goal start for `equityUsd` of lending equity from the balances
 * as they are, no transfer. The effective config caps the start at the total that puts `equityUsd` on the chain
 * (capital.maxEquityUsd) and plans no transfer (bridge.minTransferUsd out of reach): the side short of its share sets
 * the size, as P6's hedged open did. Its episodes journal this config (their configHash differs from the daemon's).
 */
export function openConfig(config: Config, t: Targets, equityUsd: number): Config {
  const per = requiredDeposits(1, t);
  const deploy = (equityUsd * (per.lendingUsdc + per.perpUsdc)) / per.lendingUsdc;
  return { ...config, capital: { ...config.capital, maxEquityUsd: Math.ceil(deploy * 100) / 100 }, bridge: { ...config.bridge, minTransferUsd: NO_TRANSFER_USD } };
}
/** A transfer no start-up plans: `open` opens from what each venue holds. */
const NO_TRANSFER_USD = 1e12;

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
