/**
 * `lfa acceptance` (SERVICE-PLAN "P8a1 Acceptance harness" and P8a2): the live acceptance run's supervisor, stage by
 * stage (src/acceptance/harness.ts). Its config is an acceptance config (LFA_CONFIG=config/acceptance.live.json, the
 * run of record's), with a capital profile's overrides (src/acceptance/profiles.ts: `--capital 200`, the run of record;
 * `--capital 18`, today's ≈ $18; by default the one the balances fit, which --rehearse and --execute refuse to guess
 * when the balances cannot be read).
 *
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --plan                 # read-only: the stages, the plans, the spend
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --rehearse --drill     # every stage on a fork of the live state
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --execute --only L1 --drill
 *
 * - `--plan` (the default): the configs, the balances now (read as the engine reads them, through the wiring's read path
 *   on a venue that signs nothing on the chain: STRATEGY_ADDRESS or the key's address, HL_ACCOUNT_ADDRESS and
 *   HL_SIGNER_PRIVATE_KEY, the start's fee quoted only with STRATEGY_PRIVATE_KEY), each stage's phases, triggers,
 *   drills and expected plans, the first stage's predicted plan from the balances now, the abort paths and the spend
 *   estimate. Sends nothing. When the balances cannot be read, --capital 18|200 must say which profile to plan.
 * - `--rehearse`: the stages on a local fork of the market's chain with a paper Hyperliquid (mirroring the live short,
 *   if any) and the fake bridge, on a throwaway journal, in this process, under the rehearsal's configs (config.ts
 *   rehearsalConfigs: engine.maxUnhedgedSeconds 300, a cold fork's real-route swaps taking a minute or two); records
 *   under logs/acceptance-<ts>-rehearsal.
 * - `--execute`: refused up front while a process other than this run's between-stage watcher holds the journal
 *   (lfa.service, another writer), and while the executor lacks a router (`lfa deploy --execute` allows it: this
 *   process never signs); then the signer checked and claimLive, then rehearseThenExecute: the same stages rehearsed on
 *   a fork of the live state first, in this process, on the wallet's real ETH (no gas given on the fork), the watcher
 *   still watching the live position meanwhile, and only if the rehearsal passes, live and supervised (P8a2): this
 *   process never takes the journal's writer lock nor acts; each phase's child is `lfa acceptance --child …` (below),
 *   L5's re-centre the unmodified `lfa run`, and `lfa run --emergency-only` watches the position whenever no child
 *   runs: between stages, outliving this invocation, and through this process's own reads within a stage (stopped
 *   just before each child, started again just after it; W). Ctrl-C, SIGTERM or a terminal's hangup stop the process
 *   in progress after its tick and start the watcher before this one exits (a second one exits at once). Run it under
 *   tmux or screen all the same. Records under logs/acceptance-<ts>/Lk.json. A run spans invocations: `--only Lk`
 *   continues the latest live run not complete, so the spend cap counts every stage of it; a capped run, or one under
 *   another profile, is refused, and `--new-run` needs `--acknowledge-spend <usd>` of at least what that run spent.
 *   Every live run's spend counts against acceptance.maxTotalSpendUsd (the authorisation across runs, default $30):
 *   a run stops where it leaves less than the run's own cap, and none starts once nothing is left (both refused
 *   before the rehearsal).
 * - `--from Lk` / `--only Lk`: the stages from Lk, or Lk alone (in the profile's order).
 * - `--drill`: arm the drills (L1, L7a and L7b are drills and need it; L3's and L4's run without it, recorded).
 * - `--trigger plan|minimal|price`: how a stage makes the engine act (src/acceptance/stages.ts): the plan's overlays
 *   and images (default; at $18 "minimal"), very small trigger/gap shifts computed from the reading, or (forks only,
 *   mode fork) scripted price moves through the fork price kit.
 *
 * `--child` (the supervisor starts it; never by hand): one child (src/acceptance/child-process.ts) holding the data
 * directory's journal: `--stage <label> [--overlay <file>] --capital <n> [--drill]`, what to run in the spec file
 * LFA_ACCEPTANCE_CHILD names, LFA_FAULTS and LFA_FAULTS_SINCE in its environment for a drilled phase; live on the
 * strategy wallet's venue, or (the spec's `fork`, mode fork) on the scripted fork twin's (src/acceptance/fork.ts), where
 * the spec's `daemon` (run, emergency-only) stands in for `lfa run`, which refuses mode fork. Its start-up reads (the
 * Hyperliquid signer, the executor, the venue's market) are retried. SIGTERM stops it after its tick; SIGHUP is
 * ignored; a supervisor that dies stops it likewise, and once it has released the journal it starts the between-stage
 * watcher (`lfa run --emergency-only`), unless one recorded is running.
 */
import { parseArgs } from "node:util";
import type { Address } from "viem";
import { NO_STAGED } from "../engine/episode.ts";
import { NO_FAULTS, type EngineSnapshot } from "../engine/types.ts";
import { errorLine } from "../chain/rpc.ts";
import { Journal } from "../state/journal.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { createAlerter } from "../monitor/alerts.ts";
import { HyperliquidTrader, retryHlInfo } from "../perp/hyperliquid.ts";
import { hourMove } from "../acceptance/btc.ts";
import { retrying } from "../acceptance/child.ts";
import { childArgs, childProcess, stopWiring } from "../acceptance/child-process.ts";
import { rawConfig, rehearsalConfigs, runConfigs } from "../acceptance/config.ts";
import { forkVenue, readForkVenueFile } from "../acceptance/fork.ts";
import { latestRun, runAcceptance, runRefusal, runsUsd, totalRefusal, type RunOptions, type RunResult } from "../acceptance/harness.ts";
import { JournalView } from "../acceptance/journal-view.ts";
import { previewLines } from "../acceptance/preview.ts";
import { executeRefusal, nodeSpawner, processSupervisor, watchIfOrphaned, watcherFileOf } from "../acceptance/processes.ts";
import { chooseProfile, PROFILES } from "../acceptance/profiles.ts";
import { equityOf, flattenReserve } from "../acceptance/spend.ts";
import { profileStages, TRIGGER_METHODS, type TriggerMethod } from "../acceptance/stages.ts";
import { INFO_TIMEOUT_MS, mirrorShort, readVenue, venueHarness, venueReadings } from "../acceptance/wiring.ts";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { openContext, runCli, type Context } from "./context.ts";
import { engineJournal } from "./engine-command.ts";
import { driveDefaults, engineVenue, realSleep, rehearsalJournal } from "./engine-venue.ts";
import { claimLive, liveTrader, liveVenue, rehearseThenExecute, type Venue } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: {
      plan: { type: "boolean", default: false },
      rehearse: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
      from: { type: "string" },
      only: { type: "string" },
      drill: { type: "boolean", default: false },
      capital: { type: "string" },
      trigger: { type: "string" },
      "new-run": { type: "boolean", default: false },
      "acknowledge-spend": { type: "string" },
      rebind: { type: "boolean", default: false },
      child: { type: "boolean", default: false },
      stage: { type: "string" },
      overlay: { type: "string" },
    },
  });
  if (values.child) return child(values);
  const childOnly = (["stage", "overlay"] as const).filter((k) => values[k] !== undefined);
  if (childOnly.length > 0) throw new Error(`${childOnly.map((k) => `--${k}`).join(", ")} ${childOnly.length === 1 ? "is" : "are"} a child's (--child), which the supervisor starts itself`);
  const modes = [values.plan, values.rehearse, values.execute].filter(Boolean).length;
  if (modes > 1) throw new Error("give one of --plan, --rehearse and --execute");
  if (values.trigger !== undefined && !(TRIGGER_METHODS as readonly string[]).includes(values.trigger)) throw new Error(`--trigger takes ${TRIGGER_METHODS.join(", ")}, not ${values.trigger}`);
  const acknowledged = values["acknowledge-spend"] === undefined ? undefined : Number(values["acknowledge-spend"]);
  if (acknowledged !== undefined && !(acknowledged >= 0)) throw new Error(`--acknowledge-spend takes the USD the previous run spent, not ${values["acknowledge-spend"]}`);
  if (acknowledged !== undefined && !values["new-run"]) throw new Error("--acknowledge-spend goes with --new-run");
  const acts = values.rehearse || values.execute;

  const opened = await openContext();
  const coin = opened.market.hedge.coin;
  const maxLeverage = (await retryHlInfo("market read", () => opened.perp.readMarket(coin))).maxLeverage;
  // The balances, read as the engine reads them (retried once): the capital profile is chosen from them.
  const viewer = new Journal(opened.path(opened.config.paths.journal), { readOnly: true });
  const snap0 = (await readOnly(opened, viewer, false)) ?? (await readOnly(opened, viewer, false));
  if (values.capital === undefined && !snap0) {
    viewer.close();
    throw new Error("the balances could not be read, and the capital profile (its stages, triggers and spend cap) is not guessed: pass --capital 18|200, or retry");
  }
  const profile = chooseProfile(values.capital, snap0 ? equityOf(snap0) : undefined);
  const configs = runConfigs(rawConfig(opened.dataDir, profile.config));
  const ctx: Context = { ...opened, config: configs.base };
  const targets = deriveTargets(ctx.config.rebalance, ctx.market.lltv, maxLeverage);
  const method = (values.trigger as TriggerMethod | undefined) ?? profile.method ?? "plan";
  const stages = profileStages(profile, { ...(values.from !== undefined && { from: values.from }), ...(values.only !== undefined && { only: values.only }) });
  const options: RunOptions = { stages, drill: values.drill, method, profile, env: process.env, newRun: values["new-run"], ...(acknowledged !== undefined && { acknowledgeSpendUsd: acknowledged }) };
  // The flatten reserve a run here keeps (N5): on the position now, or on the run's full one (its equity at the defaults'
  // leverage) when more; the authorisation across runs (N4) is checked with it before anything, the rehearsal included.
  const reserveUsd = flattenReserve(configs.acceptance, snap0, configs.base.execution.slippageBps, { fullLegUsd: (snap0 ? equityOf(snap0) : profile.equityUsd) * targets.leverage });

  if (!acts) {
    try {
      const btc = ctx.config.mode === "live" ? await hourMove(new InfoClient({ transport: new HttpTransport({ timeout: INFO_TIMEOUT_MS }) }), coin) : undefined;
      // The first stage's plan from the engine's own reading under the run's config (the start's fee quoted).
      const snap = snap0 && ((await readOnly(ctx, viewer, true)) ?? snap0);
      const logs = ctx.path(ctx.config.paths.logs);
      const priorUsd = ctx.config.mode === "live" ? runsUsd(logs) : undefined;
      for (const line of previewLines({ configs, profile, method, stages, ...(snap && { snap }), targets, maxLeverage, ...(btc !== undefined && { btcMove1h: btc }), journal: viewer, ...(priorUsd !== undefined && { priorUsd }) })) console.log(line);
      const refusal = ctx.config.mode === "live" ? (runRefusal(latestRun(logs), options) ?? totalRefusal(configs.acceptance, priorUsd!, reserveUsd)) : undefined;
      if (refusal) console.log(`--execute would be refused now: ${refusal}`);
    } finally {
      viewer.close();
    }
    return;
  }
  viewer.close();

  /**
   * The stages on a fork venue `v`, in this process (a throwaway journal, the live short mirrored first), under the
   * rehearsal's configs (config.ts rehearsalConfigs: engine.maxUnhedgedSeconds 300); the windows it measured printed.
   */
  const rehearseOn = async (v: Venue): Promise<RunResult> => {
    const r = rehearsalJournal();
    try {
      const mirrored = await mirrorShort(ctx, v);
      if (mirrored) console.log(`(${mirrored})`);
      const rehearsal = rehearsalConfigs(configs);
      console.log(`(the rehearsal runs under engine.maxUnhedgedSeconds ${rehearsal.base.engine.maxUnhedgedSeconds}, not ${configs.base.engine.maxUnhedgedSeconds}: on a fresh fork each real route's swap fetches its pools from the archive RPC, a minute or two each; it judges unhedged windows, and escalates L2 to L5, at ${rehearsal.base.engine.maxUnhedgedSeconds} s. The live stages keep ${configs.base.engine.maxUnhedgedSeconds} s.)`);
      const out = await runAcceptance(await venueHarness(ctx, v, { journal: r.journal, label: "rehearsal" }), rehearsal, { ...options, newRun: true });
      for (const line of windowLines(out, configs.base.engine.maxUnhedgedSeconds)) console.log(line);
      return out;
    } finally {
      r.dispose();
    }
  };

  if (values.rehearse) {
    let out: RunResult | undefined;
    await rehearseThenExecute(ctx, { execute: false, scripted: method === "price" }, async (v) => {
      out = await rehearseOn(v);
    });
    return report(out!);
  }

  // --execute: the run refused before anything if it may not go on; the signer (a read) and claimLive; then the
  // rehearsal on the real ETH balance and, only if it passed, the live run, supervised (this process never holds the
  // journal: its children and `lfa run` do).
  const refusal = runRefusal(latestRun(ctx.path(ctx.config.paths.logs)), options) ?? totalRefusal(configs.acceptance, runsUsd(ctx.path(ctx.config.paths.logs)), reserveUsd);
  if (refusal) throw new Error(`acceptance refused: ${refusal}`);
  const clock = { now: Date.now, sleep: realSleep };
  await retrying(clock, "the Hyperliquid signer", () => signerCheck(ctx), { print: (line) => console.log(line) });
  await claimLive(ctx, { rebind: values.rebind });
  const executor = ctx.store.load().executor as Address | undefined;
  if (!executor) throw new Error("no executor recorded in this data directory: `npm run deploy -- --execute` first");
  const view = new JournalView(ctx.path(ctx.config.paths.journal));
  const logsDir = ctx.path(ctx.config.paths.logs);
  const supervisor = processSupervisor({
    spawner: nodeSpawner,
    journal: view,
    dataDir: ctx.dataDir,
    logsDir,
    capital: profile.name,
    env: process.env,
    daemon: "lfa-run",
    intervalMs: configs.base.monitor.intervalSeconds * 1000,
    pollMs: driveDefaults(true).pollMs,
    now: Date.now,
    sleep: realSleep,
    print: (line) => console.log(line),
  });
  // Up front, before the rehearsal (the watcher keeps watching the live position meanwhile): no writer but this run's
  // watcher, and nothing for rehearseThenExecute to send live (it allows a missing router from the wallet: this
  // process never signs, and nothing here holds the journal that would keep another writer's nonces apart).
  const missing = (await retrying(clock, "the executor's routers", () => prepareRouters(ctx.chain.client, executor))).map((c) => c.description);
  const foreign = supervisor.foreignWriter();
  const refused = executeRefusal({ ...(foreign !== undefined && { foreignWriter: foreign }), missing, executor, watcherFile: watcherFileOf(logsDir) });
  if (refused) throw new Error(`acceptance refused: ${refused}`);
  // An interrupt (Ctrl-C, SIGTERM, a terminal's hangup: the children are in sessions of their own, so it reaches this
  // process only): the process in progress stops after its tick, then the watcher is started; a second one exits at once.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {}); // a hung-up terminal
  let interrupted = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      console.log(`\nINTERRUPTED (${signal}): the process in progress stops after its tick, then the watcher starts (again to exit at once).`);
      void supervisor.interrupt().then(
        (note) => {
          console.log(`${note}. Read the records in ${logsDir}.`);
          process.exit(130);
        },
        (err: unknown) => {
          console.log(`the interrupt failed (${errorLine(err)}): THE POSITION MAY BE OPEN AND NOT WATCHED: start \`lfa run --emergency-only\` (or lfa.service)`);
          process.exit(130);
        },
      );
    });
  await rehearseThenExecute(ctx, { execute: true, rebind: values.rebind, lock: false }, async (v) => {
    if (!v.live) {
      console.log("— The stages rehearsed on a fork of the live state first —");
      const r = await rehearseOn(v);
      if (r.status !== "pass") throw new Error(`the rehearsal did not pass (${r.reason ?? r.status}; records in ${r.dir}): nothing ran live`);
      console.log(`Rehearsal passed (${r.dir}).`);
      return;
    }
    report(await runAcceptance(await venueHarness(ctx, v, { journal: view, label: "live", supervisor }), configs, options));
  });
});

/** `lfa acceptance --child` (see the module comment): one child on the live venue, or the fork twin's. */
async function child(values: { stage?: string; overlay?: string; drill?: boolean; capital?: string }): Promise<void> {
  const a = childArgs(values, process.env);
  if (values.capital === undefined || !Object.hasOwn(PROFILES, values.capital)) throw new Error(`--child needs the run's --capital (${Object.keys(PROFILES).join(" or ")}): its configs are the supervisor's`);
  // SIGTERM (its supervisor's) or SIGINT: the tick in progress finishes, then the child writes its result (a second one
  // quits at once); SIGHUP ignored. A supervisor that dies (the child re-parented) stops it likewise, and once it has
  // released the journal it starts the watcher (the daemon's stand-in, a watcher meant to outlive its supervisor, goes on).
  const wiring = stopWiring({ events: process, ppid: () => process.ppid, exit: (code) => process.exit(code), print: (line) => console.log(line), watchParent: !a.daemon });
  const opened = await openContext();
  const configs = runConfigs(rawConfig(opened.dataDir, chooseProfile(values.capital).config));
  const ctx: Context = { ...opened, config: configs.base };
  try {
    await childOn(ctx, a, configs, wiring.signal);
  } finally {
    // The journal released (childOn closes it): a supervisor that died leaves the position to the watcher.
    if (wiring.orphaned()) {
      const note = watchIfOrphaned(true, { spawner: nodeSpawner, logsDir: ctx.path(ctx.config.paths.logs), dataDir: ctx.dataDir, env: process.env, daemon: a.fork ? "stand-in" : "lfa-run", ...(a.fork && { fork: a.fork }), capital: values.capital, now: Date.now }, `the child "${a.stage}", its supervisor dead`);
      if (note) console.log(note);
    }
    wiring.dispose();
  }
}

/** The child's call (or the fork's daemon stand-in) on its venue, holding the data directory's journal until it returns. */
async function childOn(ctx: Context, a: ReturnType<typeof childArgs>, configs: ReturnType<typeof runConfigs>, stop: AbortSignal): Promise<void> {
  const clock = { now: Date.now, sleep: realSleep };
  const print = (line: string) => console.log(line);
  const run = a.call?.run;
  const flat = run !== undefined && "goal" in run && run.goal.kind === "flat";
  const alerter = createAlerter(ctx.log);
  if (a.fork) {
    // The scripted fork twin: its venue rebuilt from the descriptor, the data directory's journal held.
    const d = readForkVenueFile(a.fork);
    const journal = engineJournal(ctx, { flat });
    try {
      const v = await forkVenue(ctx, d, { supervisor: false, journal, print });
      const host = await venueHarness(ctx, v, { journal, label: "rehearsal", child: true, print });
      await childProcess(a, { host, configs, journal, log: ctx.log, alerter, daemon: () => engineVenue(ctx, v, { journal, faults: NO_FAULTS, alerter }) }, { env: process.env, argv: process.argv, stop, print });
    } finally {
      journal.close();
    }
    return;
  }
  if (ctx.config.mode !== "live") throw new Error(`a child acts live (mode "live"), or on the scripted fork twin's venue (its spec's fork, mode "fork"), not in mode "${ctx.config.mode}"`);
  if (a.daemon) throw new Error("live, the daemon is `lfa run` itself (the supervisor starts it): a child stands in for it on a fork only");
  // Its start-up reads retried (Hyperliquid's info calls sometimes take over 10 s here), before it takes the journal.
  await retrying(clock, "the Hyperliquid signer", () => signerCheck(ctx), { print });
  const { signer } = await retrying(clock, "the strategy wallet's claim", () => claimLive(ctx), { print });
  const state = ctx.store.load();
  const executor = state.executor as Address | undefined;
  if (!executor) throw new Error("no executor recorded in this data directory");
  await retrying(clock, "the executor's verification", () => verifyExecutor(ctx.chain.client, executor, signer.address), { print });
  const journal = engineJournal(ctx, { flat });
  try {
    const v = liveVenue(ctx, signer, { executor, ...(state.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) });
    const host = await venueHarness(ctx, v, { journal, label: "live", child: true, print });
    await childProcess(a, { host, configs, journal, log: ctx.log, alerter }, { env: process.env, argv: process.argv, stop, print });
  } finally {
    journal.close();
  }
}

/** The Hyperliquid signer acts for HL_ACCOUNT_ADDRESS (an info call, `userRole`), waiting up to INFO_TIMEOUT_MS for the answer. */
function signerCheck(ctx: Context): Promise<{ apiWallet: boolean }> {
  liveTrader(ctx); // mode live and both variables, or its error
  return HyperliquidTrader.fromKey("mainnet", ctx.env.HL_ACCOUNT_ADDRESS as Address, ctx.env.HL_SIGNER_PRIVATE_KEY as `0x${string}`, { transport: new HttpTransport({ timeout: INFO_TIMEOUT_MS }) }).checkSigner();
}

/** The longest unhedged window of each stage a rehearsal ran, against the live limit (`liveSeconds`). */
function windowLines(r: RunResult, liveSeconds: number): string[] {
  const rows = r.records.filter((x) => x.unhedged.length > 0).map((x) => {
    const longest = Math.max(...x.unhedged.map((w) => w.seconds));
    return `  ${x.stage.padEnd(4)} ${longest.toFixed(0)} s${longest > liveSeconds ? ` (over the live ${liveSeconds} s: a cold fork's swap; live it takes seconds)` : ""}`;
  });
  return rows.length ? ["The rehearsal's longest unhedged windows:", ...rows] : [];
}

function report(r: RunResult): void {
  console.log(`\nAcceptance ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}`);
  for (const x of r.records) console.log(`  ${x.stage.padEnd(4)} ${x.status.padEnd(8)} ${x.reason ?? ""}`);
  console.log(`  spend ${r.spend.usd.toFixed(2)} USD (costed ${r.spend.costedUsd.toFixed(2)}, equity loss ${r.spend.lossUsd.toFixed(2)}) · records in ${r.dir}`);
  if (r.status !== "pass") process.exitCode = 1;
}

/**
 * Both venues read as the engine reads them, sending nothing: the wiring's readings (wiring.ts venueReadings, the
 * pieces engineVenue composes) on a venue that signs nothing on the chain (wiring.ts readVenue: the strategy wallet's
 * address, the Hyperliquid account and its signer, the data directory's journal read-only for the transfers in
 * flight). `start`: the engine's own reading for a start (the start's fee quoted), with STRATEGY_PRIVATE_KEY only (else
 * the raw reading). Undefined where they cannot be read so (not live, a variable missing, a venue down).
 */
async function readOnly(ctx: Context, journal: Journal, start: boolean): Promise<EngineSnapshot | undefined> {
  if (ctx.config.mode !== "live") return undefined;
  const rv = readVenue(ctx);
  if ("missing" in rv) {
    console.log(`(the balances are read through the strategy wallet's address and the Hyperliquid account: set ${rv.missing}; nothing is signed on the chain)`);
    return undefined;
  }
  try {
    const r = await venueReadings(ctx, rv.venue, { journal });
    return await (start && rv.quotes ? r.readFresh : r.readRaw)({ staged: NO_STAGED });
  } catch (err) {
    console.log(`(the balances could not be read: ${errorLine(err)})`);
    return undefined;
  }
}
