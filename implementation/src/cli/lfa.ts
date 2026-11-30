/**
 * The `lfa` binary: one entry point over the commands, which also run from source (`npm run status`, ...). Each
 * command takes its usual options, and every one takes `--data-dir` (or LFA_DATA_DIR): see dataDir in
 * config/data-dir.ts. start, open, rebalance, close, flatten and rehearse run the engine (cli/engine-venue.ts); `run`
 * is the daemon (cli/run.ts); `demo` the whole scenario on a fork (cli/demo.ts); resolve settles open keys.
 *
 * Each command has a lock kind (LFA_COMMANDS in engine/types.ts; daemon/lock.ts LOCK_KINDS): a writer takes the data
 * directory's journal when it acts for real (`run`, a one-shot --execute, `resolve --applied|--none`), and is refused
 * here, before it rehearses, while another process holds it (`lfa run`); its one-shot --execute rehearses on a fork
 * first. `none` commands only read (or, `demo`, journal in their own) and run beside the daemon; `acceptance` is a
 * supervisor (it never takes the lock: its children do).
 *
 *   lfa status
 *   lfa start --fund 1000 --data-dir /tmp/lfa-trial
 *   npx tsx src/cli/lfa.ts status    # the same from source
 */
import { resolve } from "node:path";
import { redactUrls } from "../chain/rpc.ts";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { loadConfig } from "../config/load.ts";
import { LOCK_KINDS, refuseWhileHeld, writesJournal } from "../daemon/lock.ts";
import { Refusal } from "../daemon/refuse.ts";
import pkg from "../../package.json" with { type: "json" };

/** Replaced with the git commit by scripts/build.mjs; absent from source. */
declare const LFA_BUILD: string | undefined;
const build = typeof LFA_BUILD === "string" ? LFA_BUILD : "source";

const COMMANDS: Record<string, { about: string; load: () => Promise<unknown> }> = {
  status: { about: "read-only status: config, RPC endpoints, both legs, state", load: () => import("./status.ts") },
  deposits: { about: "check the USDC on both sides and plan the position (state idle ↔ funded)", load: () => import("./deposits.ts") },
  start: { about: "the engine's start: bridge to the split (grossed up for its fee), open both legs (rehearses; --execute)", load: () => import("./start.ts") },
  open: { about: "the engine's start from the balances as they are, no transfer (--equity; rehearses; --execute)", load: () => import("./open.ts") },
  run: { about: "the daemon: goal run every monitor interval (--emergency-only: invariants only); --thresholds FILE [--threshold-after SECONDS], --check-thresholds; --threshold-sequence FILE [--stop-after-sequence], --check-sequence; SIGHUP reloads", load: () => import("./run.ts") },
  rebalance: { about: "the engine's goal run until quiescent, or --once for one tick (rehearses; --execute)", load: () => import("./rebalance.ts") },
  close: { about: "the engine's flat: the long closed first, then the short (--consolidate; rehearses; --execute)", load: () => import("./close.ts") },
  flatten: { about: "flat from any state: an open episode abandoned once its keys settle (rehearses; --execute)", load: () => import("./flatten.ts") },
  resolve: { about: "list open action keys; --applied|--none <episode>:<step>:<intent> --note <why> settles one", load: () => import("./resolve.ts") },
  failures: { about: "inspect deterministic holds; --ack <token> --note <what was fixed> permits one scoped retry", load: () => import("./failures.ts") },
  "nav-credit-history": { about: "keyless historical bridge credit evidence for NAV: --journal FILE --account ADDRESS --output NEW_FILE", load: () => import("./nav-credit-history.ts") },
  "execution-gaps": { about: "keyless block-timestamp evidence: --account ADDRESS --network mainnet|testnet --output NEW_ABSOLUTE_DIR [--episode ID]", load: () => import("./execution-gaps.ts") },
  "health-report": { about: "offline JSON/Markdown health report: --journal FILE --logs-dir DIR --since UTC --until UTC --output NEW_ABSOLUTE_DIR", load: () => import("./health-report.ts") },
  "report-bundle": { about: "keyless frozen-input collection and health report; --journal FILE --logs-dir DIR --account ADDRESS --evm-account ADDRESS --network mainnet|testnet --since UTC --until UTC --output NEW_ABSOLUTE_DIR", load: () => import("./report-bundle.ts") },
  "report-watch": { about: "keyless periodic reports with fixed --since/--until, --every-seconds and private --output DIR; resume only with --resume DIR", load: () => import("./report-watch.ts") },
  "run-evidence": { about: "keyless receipt/fill/funding evidence: --journal FILE --account ADDRESS --evm-account ADDRESS --network mainnet|testnet --output NEW_ABSOLUTE_DIR", load: () => import("./run-evidence.ts") },
  bridge: { about: "move USDC: --to base|hl --usd N|--all (rehearses; --execute)", load: () => import("./bridge.ts") },
  deploy: { about: "deploy the executor, allow the routers, authorize it, run a $20 canary (rehearses; --execute)", load: () => import("./deploy.ts") },
  check: { about: "read-only checks A1–A6: targets, hedge, split, transfers, swaps (exit 1 on a failure)", load: () => import("./check.ts") },
  monitor: { about: "watch both legs and alert (read-only; --once)", load: () => import("./monitor.ts") },
  rehearse: { about: "the whole lifecycle on the engine on a local fork, nothing sent (--equity)", load: () => import("./rehearse.ts") },
  demo: { about: "fork only: start → −5% → +5% → close on the fork price kit, rebalanced by the daemon's loop (--fork-url resumes)", load: () => import("./demo.ts") },
  acceptance: {
    about: "the live acceptance stages L0–L8 (supervisor): --plan (read-only, default), --rehearse, --execute; --from|--only Lk, --drill, --capital 18|200, --trigger plan|minimal|price, --new-run --acknowledge-spend <usd>",
    load: () => import("./acceptance.ts"),
  },
};

const usage = () =>
  [
    `lfa ${pkg.version} (${build}, Node ${process.version})`,
    "",
    "Usage: lfa <command> [options] [--data-dir <dir>]",
    "",
    "Commands (lock: writer takes the journal when it acts for real, none only reads, supervisor spawns writers):",
    ...Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(11)} ${(LOCK_KINDS[name] ?? "none").padEnd(10)} ${c.about}`),
    "",
    `Data directory: ${dataDir()}`,
    "  config/local.json, .env, state/ and logs/. Set with --data-dir or LFA_DATA_DIR (absolute); the default is",
    "  $XDG_DATA_HOME/lfa (~/.local/share/lfa) for the binary, the implementation directory from source.",
    "  A strategy wallet has one: its first --execute binds it there (~/.local/state/lfa/<address>.json), and",
    "  --execute from another is refused; after moving state/ with .env, --rebind moves the binding.",
  ].join("\n");

/** The writer's refusal while another process holds the journal (daemon/lock.ts); a config that does not load is left to the command. */
function refuseHeldJournal(command: string, args: readonly string[]): void {
  // `lfa run` refuses a held journal itself, after it has set up its alerts: refused here it would exit silently, and
  // systemd would retry every 30 s with nobody told (a lock left by an unclean shutdown, its pid reused).
  // failures is keyless/config-only and has no rehearsal: its Journal enforces the writer lock without loading .env.
  if (command === "run" || command === "failures" || !writesJournal(command, args)) return;
  let path: string;
  try {
    const dir = existingDataDir(dataDir());
    path = resolve(dir, loadConfig(dir).config.paths.journal);
  } catch {
    return;
  }
  refuseWhileHeld(command, args, path);
}

function main() {
  if (process.argv[2] === "_finite-supervisor-worker") {
    void import("./finite-supervisor-worker.ts").catch(() => { process.exitCode = 2; });
    return;
  }
  takeDataDirFlag();
  const command = process.argv[2];
  if (command === undefined || command === "help" || command === "--help" || command === "-h") return void console.log(usage());
  if (command === "version" || command === "--version") return void console.log(`lfa ${pkg.version} (${build}, Node ${process.version})`);
  const c = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!c) {
    console.error(`lfa: unknown command "${command}"\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  refuseHeldJournal(command, process.argv.slice(3));
  // The command parses the rest of the arguments itself, as when run on its own.
  process.argv.splice(2, 1);
  // Importing the command runs it (runCli prints its errors); this catches only a failure to load it.
  c.load().catch((err: unknown) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}

try {
  main();
} catch (err) {
  const message = redactUrls(err instanceof Error ? err.message : String(err));
  console.error(err instanceof Refusal ? message : `lfa: ${message}`);
  process.exit(err instanceof Refusal ? err.exitCode : 2);
}
