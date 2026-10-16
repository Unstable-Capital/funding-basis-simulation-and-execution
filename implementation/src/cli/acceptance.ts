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
 * - `--plan` (the default): the configs, the balances now (read through the strategy key's venue, as the engine reads
 *   them; nothing signed), each stage's phases, triggers, drills and expected plans, the first stage's predicted plan
 *   from the balances now, the abort paths and the spend estimate. Sends nothing.
 * - `--rehearse`: the stages on a local fork of the market's chain with a paper Hyperliquid (mirroring the live short,
 *   if any) and the fake bridge, on a throwaway journal, in this process; records under logs/acceptance-<ts>-rehearsal.
 * - `--execute`: the signer checked and claimLive, then rehearseThenExecute: the same stages rehearsed on a fork of the
 *   live state first, in this process, on the wallet's real ETH (no gas given on the fork), and only if the rehearsal
 *   passes, live and supervised (P8a2): this process never takes the journal's writer lock nor acts; each phase's child
 *   is `lfa acceptance --child …` (below), L5's re-centre the unmodified `lfa run`, and between stages `lfa run
 *   --emergency-only` watches the position, outliving this invocation (the next stage stops it first). Records under
 *   logs/acceptance-<ts>/Lk.json. A run spans invocations: `--only Lk` continues the latest live run not complete, so the
 *   spend cap counts every stage of it; a capped run, or one under another profile, is refused, and `--new-run` needs
 *   `--acknowledge-spend <usd>` of at least what that run spent. `lfa run` (lfa.service) must be stopped first.
 * - `--from Lk` / `--only Lk`: the stages from Lk, or Lk alone (in the profile's order).
 * - `--drill`: arm the drills (L1, L7a and L7b are drills and need it; L3's and L4's run without it, recorded).
 * - `--trigger plan|minimal|price`: how a stage makes the engine act (src/acceptance/stages.ts): the plan's overlays
 *   and images (default; at $18 "minimal"), very small trigger/gap shifts computed from the reading, or (forks only,
 *   mode fork) scripted price moves through the fork price kit.
 *
 * `--child` (the supervisor starts it; never by hand): one child (src/acceptance/child-process.ts) holding the data
 * directory's journal: `--stage <label> [--overlay <file>] --call <file> --result <file> --capital <n> [--drill]`, with
 * LFA_FAULTS and LFA_FAULTS_SINCE in its environment for a drilled phase; live on the strategy wallet's venue, or with
 * `--fork <file>` (mode fork) on the scripted fork twin's (src/acceptance/fork.ts), where `--daemon run|emergency-only`
 * stands in for `lfa run`, which refuses mode fork.
 */
import { parseArgs } from "node:util";
import { zeroAddress, type Address } from "viem";
import { NO_STAGED } from "../engine/episode.ts";
import { NO_FAULTS, type EngineSnapshot } from "../engine/types.ts";
import { errorLine } from "../chain/rpc.ts";
import { Journal } from "../state/journal.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { createAlerter } from "../monitor/alerts.ts";
import { hourMove } from "../acceptance/btc.ts";
import { childArgs, childProcess } from "../acceptance/child-process.ts";
import { decodeJson, type ChildCall } from "../acceptance/child.ts";
import { rawConfig, runConfigs } from "../acceptance/config.ts";
import { forkVenue, readForkVenueFile } from "../acceptance/fork.ts";
import { latestRun, runAcceptance, runRefusal, type RunOptions, type RunResult } from "../acceptance/harness.ts";
import { JournalView } from "../acceptance/journal-view.ts";
import { previewLines } from "../acceptance/preview.ts";
import { nodeSpawner, processSupervisor } from "../acceptance/processes.ts";
import { chooseProfile, PROFILES } from "../acceptance/profiles.ts";
import { equityOf } from "../acceptance/spend.ts";
import { profileStages, TRIGGER_METHODS, type TriggerMethod } from "../acceptance/stages.ts";
import { INFO_TIMEOUT_MS, mirrorShort, venueHarness, venueReadings } from "../acceptance/wiring.ts";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { readFileSync } from "node:fs";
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
      call: { type: "string" },
      result: { type: "string" },
      daemon: { type: "string" },
      fork: { type: "string" },
    },
  });
  if (values.child) return child(values);
  const childOnly = (["stage", "overlay", "call", "result", "daemon", "fork"] as const).filter((k) => values[k] !== undefined);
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
  const maxLeverage = (await opened.perp.readMarket(coin).catch(() => opened.perp.readMarket(coin))).maxLeverage;
  // The balances, read as the engine reads them (retried once): the capital profile is chosen from them.
  const viewer = new Journal(opened.path(opened.config.paths.journal), { readOnly: true });
  const snap0 = (await readOnly(opened, viewer, false)) ?? (await readOnly(opened, viewer, false));
  if (acts && values.capital === undefined && !snap0) throw new Error("the balances could not be read, and the capital profile (its spend cap among them) is not guessed: pass --capital 18|200, or retry");
  const profile = chooseProfile(values.capital, snap0 ? equityOf(snap0) : undefined);
  if (!snap0 && values.capital === undefined) console.log(`(the balances were not read: the $${profile.name} profile by default; --capital 18|200 picks one)`);
  const configs = runConfigs(rawConfig(opened.dataDir, profile.config));
  const ctx: Context = { ...opened, config: configs.base };
  const targets = deriveTargets(ctx.config.rebalance, ctx.market.lltv, maxLeverage);
  const method = (values.trigger as TriggerMethod | undefined) ?? profile.method ?? "plan";
  const stages = profileStages(profile, { ...(values.from !== undefined && { from: values.from }), ...(values.only !== undefined && { only: values.only }) });
  const options: RunOptions = { stages, drill: values.drill, method, profile, env: process.env, newRun: values["new-run"], ...(acknowledged !== undefined && { acknowledgeSpendUsd: acknowledged }) };

  if (!acts) {
    try {
      const btc = ctx.config.mode === "live" ? await hourMove(new InfoClient({ transport: new HttpTransport({ timeout: INFO_TIMEOUT_MS }) }), coin) : undefined;
      // The first stage's plan from the engine's own reading under the run's config (the start's fee quoted).
      const snap = snap0 && ((await readOnly(ctx, viewer, true)) ?? snap0);
      for (const line of previewLines({ configs, profile, method, stages, ...(snap && { snap }), targets, maxLeverage, ...(btc !== undefined && { btcMove1h: btc }), journal: viewer })) console.log(line);
      const refusal = ctx.config.mode === "live" ? runRefusal(latestRun(ctx.path(ctx.config.paths.logs)), options) : undefined;
      if (refusal) console.log(`--execute would be refused now: ${refusal}`);
    } finally {
      viewer.close();
    }
    return;
  }
  viewer.close();

  /** The stages on a fork venue `v`, in this process (a throwaway journal, the live short mirrored first). */
  const rehearseOn = async (v: Venue): Promise<RunResult> => {
    const r = rehearsalJournal();
    try {
      const mirrored = await mirrorShort(ctx, v);
      if (mirrored) console.log(`(${mirrored})`);
      return await runAcceptance(await venueHarness(ctx, v, { journal: r.journal, label: "rehearsal" }), configs, { ...options, newRun: true });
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
  const refusal = runRefusal(latestRun(ctx.path(ctx.config.paths.logs)), options);
  if (refusal) throw new Error(`acceptance refused: ${refusal}`);
  await liveTrader(ctx).checkSigner();
  await claimLive(ctx, { rebind: values.rebind });
  const executor = ctx.store.load().executor as Address | undefined;
  if (!executor) throw new Error("no executor recorded in this data directory: `npm run deploy -- --execute` first");
  const view = new JournalView(ctx.path(ctx.config.paths.journal));
  const supervisor = processSupervisor({
    spawner: nodeSpawner,
    journal: view,
    dataDir: ctx.dataDir,
    logsDir: ctx.path(ctx.config.paths.logs),
    capital: profile.name,
    env: process.env,
    daemon: "lfa-run",
    intervalMs: configs.base.monitor.intervalSeconds * 1000,
    pollMs: driveDefaults(true).pollMs,
    now: Date.now,
    sleep: realSleep,
    print: (line) => console.log(line),
  });
  // rehearseThenExecute allows the executor's missing routers live (a transaction of the wallet's): never beside the
  // between-stage watcher, which may send on the same nonces.
  if ((await prepareRouters(ctx.chain.client, executor)).length > 0) console.log(`(the executor lacks a router, which the live run allows first: ${await supervisor.unwatch()})`);
  // Ctrl-C stops the child after its tick in progress (it gets the signal too); this process then says what is left.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      console.log(`\nINTERRUPTED (${signal}): a child in progress stops after its tick. The position may be open and NOT WATCHED: start \`lfa run --emergency-only\` (or lfa.service), then read the records in ${ctx.path(ctx.config.paths.logs)}.`);
      process.exit(130);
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
async function child(values: { stage?: string; overlay?: string; call?: string; result?: string; drill?: boolean; daemon?: string; fork?: string; capital?: string }): Promise<void> {
  const a = childArgs(values);
  if (values.capital === undefined || !Object.hasOwn(PROFILES, values.capital)) throw new Error(`--child needs the run's --capital (${Object.keys(PROFILES).join(" or ")}): its configs are the supervisor's`);
  const opened = await openContext();
  const configs = runConfigs(rawConfig(opened.dataDir, chooseProfile(values.capital).config));
  const ctx: Context = { ...opened, config: configs.base };
  // SIGTERM or Ctrl-C: the tick in progress finishes, then the child writes its result (a second one quits at once).
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      if (stop.signal.aborted) process.exit(130);
      stop.abort();
    });
  // A supervisor that dies (its child re-parented): the call stops after its tick, and an episode it leaves open under
  // the stage's overlay is the next `lfa run`'s, which aborts it to local (the daemon's stand-in, a watcher meant to
  // outlive its supervisor, goes on).
  if (!a.daemon) {
    const ppid = process.ppid;
    setInterval(() => {
      if (process.ppid === ppid || stop.signal.aborted) return;
      console.log("the supervisor died: stopping after the tick in progress (an episode left open is the next `lfa run`'s, which aborts it to local)");
      stop.abort();
    }, 1_000).unref();
  }
  const goal = a.call ? decodeJson<ChildCall>(readFileSync(a.call, "utf8")).run : undefined;
  const flat = goal !== undefined && "goal" in goal && goal.goal.kind === "flat";
  const alerter = createAlerter(ctx.log);
  if (values.fork) {
    // The scripted fork twin: its venue rebuilt from the descriptor, the data directory's journal held.
    const d = readForkVenueFile(values.fork);
    const journal = engineJournal(ctx, { flat });
    try {
      const v = await forkVenue(ctx, d, { supervisor: false, journal, print: (line) => console.log(line) });
      const host = await venueHarness(ctx, v, { journal, label: "rehearsal", child: true });
      await childProcess(a, { host, configs, journal, log: ctx.log, alerter, daemon: () => engineVenue(ctx, v, { journal, faults: NO_FAULTS, alerter }) }, { env: process.env, argv: process.argv, stop: stop.signal, print: (line) => console.log(line) });
    } finally {
      journal.close();
    }
    return;
  }
  if (ctx.config.mode !== "live") throw new Error(`a child acts live (mode "live"), or on the scripted fork twin's venue (--fork <file>, mode "fork"), not in mode "${ctx.config.mode}"`);
  if (a.daemon) throw new Error("live, the daemon is `lfa run` itself (the supervisor starts it): --daemon stands in for it on a fork only");
  await liveTrader(ctx).checkSigner();
  const { signer } = await claimLive(ctx);
  const state = ctx.store.load();
  const executor = state.executor as Address | undefined;
  if (!executor) throw new Error("no executor recorded in this data directory");
  const journal = engineJournal(ctx, { flat });
  try {
    await verifyExecutor(ctx.chain.client, executor, signer.address);
    const v = liveVenue(ctx, signer, { executor, ...(state.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) });
    const host = await venueHarness(ctx, v, { journal, label: "live", child: true });
    await childProcess(a, { host, configs, journal, log: ctx.log, alerter }, { env: process.env, argv: process.argv, stop: stop.signal, print: (line) => console.log(line) });
  } finally {
    journal.close();
  }
}

function report(r: RunResult): void {
  console.log(`\nAcceptance ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}`);
  for (const x of r.records) console.log(`  ${x.stage.padEnd(4)} ${x.status.padEnd(8)} ${x.reason ?? ""}`);
  console.log(`  spend ${r.spend.usd.toFixed(2)} USD (costed ${r.spend.costedUsd.toFixed(2)}, equity loss ${r.spend.lossUsd.toFixed(2)}) · records in ${r.dir}`);
  if (r.status !== "pass") process.exitCode = 1;
}

/**
 * Both venues read as the engine reads them, sending nothing: the wiring's readings (wiring.ts venueReadings, the
 * pieces engineVenue composes) on the strategy wallet's live venue, the data directory's journal read-only (the
 * transfers in flight). `start`: the engine's own reading for a start (the start's fee quoted). Undefined where they
 * cannot be read so (not live, no strategy key or Hyperliquid key, a venue down).
 */
async function readOnly(ctx: Context, journal: Journal, start: boolean): Promise<EngineSnapshot | undefined> {
  const wallet = loadStrategyWallet(ctx.env);
  if (ctx.config.mode !== "live") return undefined;
  if (!wallet?.signer || !ctx.env.HL_ACCOUNT_ADDRESS || !ctx.env.HL_SIGNER_PRIVATE_KEY) {
    console.log("(the balances are read through the strategy wallet's venue: set STRATEGY_PRIVATE_KEY, HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY; nothing is signed)");
    return undefined;
  }
  try {
    const v = liveVenue(ctx, wallet.signer, { executor: (ctx.store.load().executor as Address | undefined) ?? zeroAddress });
    const r = await venueReadings(ctx, v, { journal });
    return await (start ? r.readFresh : r.readRaw)({ staged: NO_STAGED });
  } catch (err) {
    console.log(`(the balances could not be read: ${errorLine(err)})`);
    return undefined;
  }
}
