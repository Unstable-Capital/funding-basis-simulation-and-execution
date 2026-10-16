/**
 * `lfa acceptance` (SERVICE-PLAN "P8a1 Acceptance harness"): the live acceptance run's supervisor, stage by stage
 * (src/acceptance/harness.ts), with the stages driven in-process on the engine (P8a2 moves each into a child process).
 * Its config is an acceptance config (LFA_CONFIG=config/acceptance.live.json, the run of record's), with a capital
 * profile's overrides (src/acceptance/profiles.ts: `--capital 200`, the run of record; `--capital 18`, today's ≈ $18;
 * by default the one the balances fit, which --rehearse and --execute refuse to guess when the balances cannot be read).
 *
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --plan                 # read-only: the stages, the plans, the spend
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --rehearse --drill     # every stage on a fork of the live state
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --execute --only L1 --drill
 *
 * - `--plan` (the default): the configs, the balances now, each stage's phases, triggers, drills and expected plans,
 *   the first stage's predicted plan from the balances now, the abort paths and the spend estimate. Sends nothing.
 * - `--rehearse`: the stages on a local fork of the market's chain with a paper Hyperliquid (mirroring the live short,
 *   if any) and the fake bridge, on a throwaway journal; records under logs/acceptance-<ts>-rehearsal.
 * - `--execute`: the one-shot commands' sequence (engineCommand's): the signer checked, claimLive, the data
 *   directory's journal as its one writer (`lfa run` must be stopped), then rehearseThenExecute: the same stages
 *   rehearsed on a fork of the live state first, on the wallet's real ETH (no gas given on the fork), and only if the
 *   rehearsal passes, live, on the executor verified with its routers allowed (as every --execute does); records under
 *   logs/acceptance-<ts>/Lk.json. A run spans invocations: `--only Lk` continues the latest live run not complete, so
 *   the spend cap counts every stage of it; a capped run, or one under another profile, is refused, and `--new-run`
 *   needs `--acknowledge-spend <usd>` of at least what that run spent. A run that leaves a position open is watched
 *   (the engine's invariants under the defaults) until Ctrl-C, with the records readable meanwhile.
 * - `--from Lk` / `--only Lk`: the stages from Lk, or Lk alone (in the profile's order).
 * - `--drill`: arm the drills (L1, L7a and L7b are drills and need it; L3's and L4's run without it, recorded).
 * - `--trigger plan|minimal|price`: how a stage makes the engine act (src/acceptance/stages.ts): the plan's overlays
 *   and images (default; at $18 "minimal"), very small trigger/gap shifts computed from the reading, or (forks only,
 *   mode fork) scripted price moves through the fork price kit.
 */
import { parseArgs } from "node:util";
import { BRIDGE_KIND, transferFromJournal } from "../bridge/types.ts";
import { NO_STAGED } from "../engine/episode.ts";
import type { EngineSnapshot } from "../engine/types.ts";
import { createReadFresh, pinnedBaseReads } from "../exec/snapshot.ts";
import { createPinnedReader, errorLine } from "../chain/rpc.ts";
import { Journal } from "../state/journal.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { hourMove } from "../acceptance/btc.ts";
import { rawConfig, runConfigs } from "../acceptance/config.ts";
import { latestRun, runAcceptance, runRefusal, type RunOptions, type RunResult } from "../acceptance/harness.ts";
import { previewLines } from "../acceptance/preview.ts";
import { chooseProfile } from "../acceptance/profiles.ts";
import { equityOf } from "../acceptance/spend.ts";
import { profileStages, TRIGGER_METHODS, type TriggerMethod } from "../acceptance/stages.ts";
import { INFO_TIMEOUT_MS, mirrorShort, venueHarness } from "../acceptance/wiring.ts";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { openContext, runCli, type Context } from "./context.ts";
import { engineJournal } from "./engine-command.ts";
import { realSleep, rehearsalJournal, startReads } from "./engine-venue.ts";
import { claimLive, liveBridge, liveTrader, rehearseThenExecute, type Venue } from "./venue.ts";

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
  if (values.child || values.stage !== undefined || values.overlay !== undefined) throw new Error("--child, --stage and --overlay are P8a2's child processes; this harness (P8a1) drives each stage in-process");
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
  const snap0 = (await readOnly(opened, viewer)) ?? (await readOnly(opened, viewer));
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
      const snap = snap0 && ((await readOnly(ctx, viewer, targets)) ?? snap0);
      for (const line of previewLines({ configs, profile, method, stages, ...(snap && { snap }), targets, maxLeverage, ...(btc !== undefined && { btcMove1h: btc }), journal: viewer })) console.log(line);
      const refusal = ctx.config.mode === "live" ? runRefusal(latestRun(ctx.path(ctx.config.paths.logs)), options) : undefined;
      if (refusal) console.log(`--execute would be refused now: ${refusal}`);
    } finally {
      viewer.close();
    }
    return;
  }
  viewer.close();

  /** The stages on a fork venue `v` (a throwaway journal, the live short mirrored first). */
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

  // --execute, as engineCommand runs a one-shot command: the run refused before anything if it may not go on; the signer
  // (a read), claimLive, the data directory's journal as its one writer; then the rehearsal on the real ETH balance and,
  // only if it passed, the live run (rehearseThenExecute verifies the executor live and allows any router it lacks).
  const refusal = runRefusal(latestRun(ctx.path(ctx.config.paths.logs)), options);
  if (refusal) throw new Error(`acceptance refused: ${refusal}`);
  await liveTrader(ctx).checkSigner();
  await claimLive(ctx, { rebind: values.rebind });
  if (!ctx.store.load().executor) throw new Error("no executor recorded in this data directory: `npm run deploy -- --execute` first");
  const journal = engineJournal(ctx);
  try {
    await rehearseThenExecute(ctx, { execute: true, rebind: values.rebind, lock: false }, async (v) => {
      if (!v.live) {
        console.log("— The stages rehearsed on a fork of the live state first —");
        const r = await rehearseOn(v);
        if (r.status !== "pass") throw new Error(`the rehearsal did not pass (${r.reason ?? r.status}; records in ${r.dir}): nothing ran live`);
        console.log(`Rehearsal passed (${r.dir}).`);
        return;
      }
      report(await runAcceptance(await venueHarness(ctx, v, { journal, label: "live" }), configs, { ...options, watch: { start: watchUntilSignal } }));
    });
  } finally {
    journal.close();
  }
});

/** The watch's stop: the first Ctrl-C (or SIGTERM) ends it after the tick in progress, a second one quits at once. */
function watchUntilSignal(): AbortSignal {
  const c = new AbortController();
  const stop = () => {
    if (c.signal.aborted) process.exit(130);
    c.abort();
    console.log("\n(stopping the watch after the tick in progress; Ctrl-C again to quit at once)");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return c.signal;
}

function report(r: RunResult): void {
  console.log(`\nAcceptance ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}`);
  for (const x of r.records) console.log(`  ${x.stage.padEnd(4)} ${x.status.padEnd(8)} ${x.reason ?? ""}`);
  console.log(`  spend ${r.spend.usd.toFixed(2)} USD (costed ${r.spend.costedUsd.toFixed(2)}, equity loss ${r.spend.lossUsd.toFixed(2)}) · records in ${r.dir}`);
  if (r.status !== "pass") process.exitCode = 1;
}

/**
 * Both venues read as the engine reads them, sending nothing (live mode with the Hyperliquid key, which only reads
 * here): the transfers in flight as the data directory's journal has them, and, given `targets` and the strategy key,
 * the engine's own start reads around the reading (startReads: the start's transfer fee quoted, as the engine plans
 * it). Undefined where they cannot be read so.
 */
async function readOnly(ctx: Context, journal: Journal, targets?: Targets): Promise<EngineSnapshot | undefined> {
  const wallet = loadStrategyWallet(ctx.env);
  const user = wallet?.address;
  if (ctx.config.mode !== "live" || !user || !ctx.env.HL_ACCOUNT_ADDRESS || !ctx.env.HL_SIGNER_PRIVATE_KEY) return undefined;
  try {
    const reader = createPinnedReader(ctx.chain.healthy.map((e) => e.url), ctx.chainCfg.chainId, { floor: ctx.chain.floor });
    const bridge = { inFlight: () => journal.open(BRIDGE_KIND).map(transferFromJournal) };
    const raw = createReadFresh({ market: ctx.market, base: pinnedBaseReads({ reader, market: ctx.market, user }), hl: liveTrader(ctx), bridge });
    const read = targets && wallet.signer ? startReads(raw, { config: ctx.config, targets, bridge: liveBridge(ctx, journal), journal, now: Date.now, sleep: realSleep, log: ctx.log }) : raw;
    return await read({ staged: NO_STAGED });
  } catch (err) {
    console.log(`(the balances could not be read: ${errorLine(err)})`);
    return undefined;
  }
}
