/**
 * `lfa run`: the daemon (SERVICE-PLAN P7b). The data directory's journal is held for as long as it runs (its single
 * writer: every other writer, `lfa start --execute` say, is refused meanwhile), and the engine is ticked with goal
 * `run` (planRebalance / planArrival: re-centres, relevers, arrivals, emergencies, the hedge) every
 * monitor.intervalSeconds, or with `--emergency-only` goal `emergency-only` (invariants only: emergencies and the hedge
 * restore, never a re-centre or relever; any action alerted critical). The loop is src/daemon/daemon.ts.
 *
 * Before anything is read it refuses LFA_FAULTS, --drill, --overlay (and LFA_OVERLAY) and acceptance's child flags
 * (daemon/refuse.ts), and any mode but "live" (on a fork, `lfa demo` runs the same loop). Then, before the first tick:
 * the Hyperliquid signer acts for HL_ACCOUNT_ADDRESS (a read); this is the strategy wallet's data directory
 * (claimLive: a daemon on another one is refused; `--rebind` belongs to a one-shot --execute); the journal's lock;
 * the recorded executor verified; the clock within bounds against Hyperliquid's (daemon/clock.ts). It is wired as the
 * one-shot commands are: engineVenue(ctx, liveVenue(ctx, signer, { executor }), { journal }) (cli/engine-venue.ts),
 * with no faults, its alerts deduplicated (monitor/alerts.ts: Telegram when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
 * are set, else the log and stdout).
 *
 * Signals: SIGHUP reloads the config (config/local.json and LFA_CONFIG) between episodes only; SIGTERM or SIGINT stop it
 * once the tick under way is done (a second one exits at once: the journal holds what was under way, and the next start
 * resumes it by its keys). Exit codes: 0 stopped, 78 refused until the operator changes something (systemd's
 * RestartPreventExitStatus), 75 refused for now (the journal held, the clock), 1 any other failure.
 *
 *   lfa run                  # deploy/systemd/lfa.service runs this
 *   lfa run --emergency-only # watch the position: act only on emergencies and the hedge
 */
import { parseArgs } from "node:util";
import { zeroAddress, type Address } from "viem";
import { redactUrls } from "../chain/rpc.ts";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { loadConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { Daemon } from "../daemon/daemon.ts";
import { EX_TEMPFAIL, Refusal, refuseDaemonInputs } from "../daemon/refuse.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { NO_FAULTS, type Goal, type TickResult } from "../engine/types.ts";
import { verifyExecutor } from "../executor/executor.ts";
import { createAlerter, dedupeAlerts, telegramFromEnv } from "../monitor/alerts.ts";
import type { Journal } from "../state/journal.ts";
import { openContext } from "./context.ts";
import { engineJournal } from "./engine-command.ts";
import { journalReporter } from "./engine-report.ts";
import { engineVenue, type EngineVenue } from "./engine-venue.ts";
import { claimLive, liveTrader, liveVenue } from "./venue.ts";

async function main(): Promise<void> {
  refuseDaemonInputs(process.env, process.argv);
  const { values } = parseArgs({ options: { "emergency-only": { type: "boolean", default: false } }, strict: true, allowPositionals: false });
  const goal: Goal = values["emergency-only"] ? { kind: "emergency-only" } : { kind: "run" };
  // The mode first, from the files alone (no RPC, no Hyperliquid read).
  const dir = existingDataDir(dataDir());
  const mode = loadConfig(dir).config.mode;
  // Again with the data directory's .env loaded (loadConfig): LFA_FAULTS or LFA_OVERLAY set there is refused too.
  refuseDaemonInputs(process.env, process.argv);
  if (mode !== "live") throw new Refusal(`lfa run trades live: mode "${mode}" in ${dir}/config/local.json (or LFA_CONFIG); on a fork, \`lfa demo\` runs the daemon's loop through a whole scenario`);

  const ctx = await openContext();
  await liveTrader(ctx).checkSigner();
  const { signer } = await claimLive(ctx);
  let journal: Journal;
  try {
    journal = engineJournal(ctx);
  } catch (err) {
    // Another writer holds it (a one-shot command's live run, another daemon): it clears once that one stops.
    const message = err instanceof Error ? err.message : String(err);
    throw /in use by process/.test(message) ? new Refusal(`lfa run: ${message}`, EX_TEMPFAIL) : err;
  }
  try {
    const state = ctx.store.load();
    const executor = state.executor as Address | undefined;
    if (executor) await verifyExecutor(ctx.chain.client, executor, signer.address);
    else console.log("No executor is recorded in this data directory: there is no position to rebalance (`lfa deploy --execute` records one, `lfa start --execute` opens the position).");
    const telegram = telegramFromEnv(ctx.env);
    const alerter = dedupeAlerts(createAlerter(ctx.log, telegram), { log: ctx.log });
    const build = async (config: Config): Promise<EngineVenue> => {
      const c = { ...ctx, config, market: config.markets[config.strategy.market]! };
      const v = liveVenue(c, signer, { executor: executor ?? zeroAddress, ...(state.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) });
      return engineVenue(c, v, { journal, config, faults: NO_FAULTS, alerter });
    };

    // Progress from the journal (the lines the one-shot commands print), and each change of the tick's outcome.
    let reporter: { ev: EngineVenue; r: ReturnType<typeof journalReporter> } | undefined;
    let said: string | undefined;
    const onTick = async (r: TickResult, ev: EngineVenue) => {
      if (reporter?.ev !== ev) reporter = { ev, r: journalReporter({ ...ctx, config: ev.config }, ev) };
      await reporter.r.afterTick(r);
      const line = `${r.status}${r.episode ? ` (${r.episode})` : ""}: ${r.reason}${r.safe.safe ? "" : ` [unsafe: ${r.safe.reasons.join("; ")}]`}`;
      if (line !== said) console.log(`${new Date().toISOString()} ${line}`);
      said = line;
    };

    const open = new EpisodeLog(journal).openIds();
    const onStart = (ev: EngineVenue) =>
      alerter.send(
        "info",
        `lfa run started (pid ${process.pid}): goal ${goal.kind}, wallet ${signer.address}, config ${ev.configHash.slice(0, 12)}, data directory ${ctx.dataDir}, alerts ${telegram ? "to Telegram" : "to the log and stdout only"}` +
          (open.length > 0 ? `; resuming episode ${open.join(", ")}` : ""),
      );
    const daemon = new Daemon({ goal, build, config: ctx.config, reload: () => loadConfig(ctx.dataDir).config, alerter, log: ctx.log, onTick, onStart });
    process.on("SIGHUP", () => {
      console.log("SIGHUP: the config is reloaded at the next tick with no episode open");
      daemon.requestReload();
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.on(signal, () => {
        if (daemon.stopped) process.exit(128 + (signal === "SIGTERM" ? 15 : 2));
        console.log(`${signal}: stopping after the tick under way (again to exit at once: the journal keeps what is under way)`);
        daemon.stop(signal);
      });
    }

    const r = await daemon.run();
    await alerter.send("info", `lfa run stopped (${daemon.stopped ?? r.stopped}) after ${r.ticks} tick(s)${r.reloads > 0 ? `, ${r.reloads} config reload(s)` : ""}`);
  } finally {
    journal.close();
  }
}

// Not runCli: a refusal exits with its own code (systemd tells a refusal to restart from a failure to retry).
const start = async () => {
  takeDataDirFlag();
  await main();
};
start().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(err instanceof Refusal ? err.exitCode : 1);
  },
);
