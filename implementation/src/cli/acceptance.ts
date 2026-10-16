/**
 * `lfa acceptance` (SERVICE-PLAN "P8a1 Acceptance harness"): the live acceptance run's supervisor, stage by stage
 * (src/acceptance/harness.ts), with the stages driven in-process on the engine (P8a2 moves each into a child process).
 * Its config is an acceptance config (LFA_CONFIG=config/acceptance.live.json, the run of record's), with a capital
 * profile's overrides (src/acceptance/profiles.ts: `--capital 200`, the run of record; `--capital 18`, today's ≈ $18;
 * by default the one the balances fit).
 *
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --plan                 # read-only: the stages, the plans, the spend
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --rehearse --drill     # every stage on a fork of the live state
 *   LFA_CONFIG=config/acceptance.live.json npx tsx src/cli/acceptance.ts --execute --only L1 --drill
 *
 * - `--plan` (the default): the configs, the balances now, each stage's phases, triggers, drills and expected plans,
 *   the first stage's predicted plan from the balances now, the abort paths and the spend estimate. Sends nothing.
 * - `--rehearse`: the stages on a local fork of the market's chain with a paper Hyperliquid (mirroring the live short,
 *   if any) and the fake bridge, on a throwaway journal; records under logs/acceptance-<ts>-rehearsal.
 * - `--execute`: the stages live, on the data directory's journal (its writer lock: `lfa run` must be stopped), after
 *   a rehearsal of the same stages from the live state passes (`--no-rehearsal` skips it); records under
 *   logs/acceptance-<ts>/Lk.json. A run spans invocations: `--only Lk` continues the latest unfinished run, so the
 *   spend cap counts every stage of it (`--new-run` starts another).
 * - `--from Lk` / `--only Lk`: the stages from Lk, or Lk alone (in the profile's order).
 * - `--drill`: arm the drills (L1, L7a and L7b are drills and need it; L3's and L4's run without it, recorded).
 * - `--trigger plan|minimal|price`: how a stage makes the engine act (src/acceptance/stages.ts): the plan's overlays
 *   and images (default; at $18 "minimal"), very small trigger/gap shifts computed from the reading, or (forks only,
 *   mode fork) scripted price moves through the fork price kit.
 */
import { parseArgs } from "node:util";
import { NO_STAGED } from "../engine/episode.ts";
import { createReadFresh, pinnedBaseReads } from "../exec/snapshot.ts";
import { createPinnedReader } from "../chain/rpc.ts";
import { Journal } from "../state/journal.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { hourMove } from "../acceptance/btc.ts";
import { rawConfig, runConfigs } from "../acceptance/config.ts";
import { runAcceptance, type RunResult } from "../acceptance/harness.ts";
import { previewLines } from "../acceptance/preview.ts";
import { chooseProfile } from "../acceptance/profiles.ts";
import { selectStages, TRIGGER_METHODS, type TriggerMethod } from "../acceptance/stages.ts";
import { mirrorShort, venueHarness } from "../acceptance/wiring.ts";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { contextTargets, openContext, runCli, type Context } from "./context.ts";
import { engineJournal } from "./engine-command.ts";
import { rehearsalJournal } from "./engine-venue.ts";
import { claimLive, liveTrader, liveVenue, rehearseThenExecute } from "./venue.ts";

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
      "no-rehearsal": { type: "boolean", default: false },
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

  const opened = await openContext();
  const snap0 = await readOnly(opened);
  const profile = chooseProfile(values.capital, snap0 ? equityTotal(snap0) : undefined);
  const configs = runConfigs(rawConfig(opened.dataDir, profile.config));
  const ctx: Context = { ...opened, config: configs.base };
  const method = (values.trigger as TriggerMethod | undefined) ?? profile.method ?? "plan";
  const stages = selectStages({ ...(values.from !== undefined && { from: values.from }), ...(values.only !== undefined && { only: values.only }) }, profile.order);
  const options = { stages, drill: values.drill, method, profile, env: process.env, newRun: values["new-run"] };

  if (!values.rehearse && !values.execute) {
    const journal = new Journal(ctx.path(ctx.config.paths.journal), { readOnly: true });
    const btc = ctx.config.mode === "live" ? await hourMove(new InfoClient({ transport: new HttpTransport() }), ctx.market.hedge.coin) : undefined;
    const snap = snap0;
    for (const line of previewLines({ configs, profile, method, stages, ...(snap && { snap }), targets: await contextTargets(ctx), ...(btc !== undefined && { btcMove1h: btc }), journal })) console.log(line);
    return;
  }

  const rehearse = async (): Promise<RunResult> => {
    let out: RunResult | undefined;
    await rehearseThenExecute(ctx, { execute: false, scripted: method === "price" }, async (v) => {
      const r = rehearsalJournal();
      try {
        const mirrored = await mirrorShort(ctx, v);
        if (mirrored) console.log(`(${mirrored})`);
        out = await runAcceptance(await venueHarness(ctx, v, { journal: r.journal, label: "rehearsal" }), configs, { ...options, newRun: true });
      } finally {
        r.dispose();
      }
    });
    return out!;
  };

  if (values.rehearse) return report(await rehearse());

  // --execute: the signer (a read), claimLive, the data directory's journal as its one writer, then the rehearsal.
  await liveTrader(ctx).checkSigner();
  const { signer } = await claimLive(ctx, { rebind: values.rebind });
  const state = ctx.store.load();
  if (!state.executor) throw new Error("no executor recorded in this data directory: `npm run deploy -- --execute` first");
  const journal = engineJournal(ctx);
  try {
    if (!values["no-rehearsal"]) {
      console.log("— The stages rehearsed on a fork of the live state first —");
      const r = await rehearse();
      if (r.status !== "pass") throw new Error(`the rehearsal did not pass (${r.reason ?? r.status}; records in ${r.dir}): nothing ran live`);
      console.log(`Rehearsal passed (${r.dir}).\n\n— Live —`);
    }
    const v = liveVenue(ctx, signer, { executor: state.executor as `0x${string}`, ...(state.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) });
    report(await runAcceptance(await venueHarness(ctx, v, { journal, label: "live" }), configs, options));
  } finally {
    journal.close();
  }
});

function report(r: RunResult): void {
  console.log(`\nAcceptance ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}`);
  for (const x of r.records) console.log(`  ${x.stage.padEnd(4)} ${x.status.padEnd(8)} ${x.reason ?? ""}`);
  console.log(`  spend ${r.spend.usd.toFixed(2)} USD (costed ${r.spend.costedUsd.toFixed(2)}, equity loss ${r.spend.lossUsd.toFixed(2)}) · records in ${r.dir}`);
  if (r.status !== "pass") process.exitCode = 1;
}

/** Total USDC and equity a reading shows, for the profile's default. */
function equityTotal(s: NonNullable<Awaited<ReturnType<typeof readOnly>>>): number {
  const p = s.policy;
  const hl = s.balances.hyperliquid;
  return s.balances.walletUsdc + hl.withdrawable + hl.spotUsdc + (p.collateral * p.mark * p.ratio - p.debt) + (p.short > 0 ? p.margin : 0);
}

/**
 * Both venues read as the engine reads them, sending nothing (live mode with the Hyperliquid key, which only reads
 * here; the strategy key is not needed); undefined where they cannot be read so.
 */
async function readOnly(ctx: Context) {
  const user = loadStrategyWallet(ctx.env)?.address;
  if (ctx.config.mode !== "live" || !user || !ctx.env.HL_ACCOUNT_ADDRESS || !ctx.env.HL_SIGNER_PRIVATE_KEY) return undefined;
  try {
    const reader = createPinnedReader(ctx.chain.healthy.map((e) => e.url), ctx.chainCfg.chainId, { floor: ctx.chain.floor });
    const read = createReadFresh({ market: ctx.market, base: pinnedBaseReads({ reader, market: ctx.market, user }), hl: liveTrader(ctx), bridge: { inFlight: () => [] } });
    return await read({ staged: NO_STAGED });
  } catch (err) {
    console.log(`(the balances could not be read: ${(err as Error).message})`);
    return undefined;
  }
}
