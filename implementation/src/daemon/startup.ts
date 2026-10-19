/**
 * `lfa run`'s start-up (SERVICE-PLAN P7b) and how its failures reach the operator.
 *
 * - **preflight**: before any RPC or Hyperliquid read, everything only the operator can fix is refused with EX_CONFIG
 *   (78: systemd's RestartPreventExitStatus, so the unit shows failed instead of restarting every 30 s): a mode
 *   other than live, the strategy wallet's or Hyperliquid's keys missing, no RPC for the market's chain, the wallet
 *   bound to another data directory, P6's start-up left open in the journal. The journal held by another writer is
 *   EX_TEMPFAIL (75: it clears once that one stops).
 * - **RestartAlerts**: every exit but a clean stop is alerted critical (Telegram when configured): a refusal (75, 78)
 *   or a failure (1) before, during or after the start. systemd restarts the unit every 30 s on 75 and 1, so the alert
 *   is throttled across processes by a file in the data directory's state/ (run-alerts.json): a condition (its key:
 *   a Refusal's, else the exit code and the message without its numbers) is told once per ALERT_REPEAT_MS while it
 *   lasts, and again once something else was told since (the daemon started, another failure) and FLAP_MS passed. The
 *   daemon's "started" alert goes through it too, so a start that keeps failing after it cannot flood Telegram; a
 *   clean stop forgets it, so the start after an operator's restart is told.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { errorLine, redactUrls } from "../chain/rpc.ts";
import { boundElsewhere } from "../config/data-dir.ts";
import { rpcUrls, selectMarket } from "../config/load.ts";
import type { Config, Env } from "../config/schema.ts";
import { ALERT_REPEAT_MS, type Alerter, type Severity } from "../monitor/alerts.ts";
import { countedState, equity, type PolicyState } from "../rebalance/policy.ts";
import { usd } from "../format.ts";
import { STARTUP_KIND } from "../startup/plan.ts";
import { Journal } from "../state/journal.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { refuseWhileHeld } from "./lock.ts";
import { EX_CONFIG, EX_TEMPFAIL, Refusal } from "./refuse.ts";
import { writeAtomic } from "../state/atomic.ts";

/**
 * The variable the acceptance run sets on its watcher (`lfa run --emergency-only`, acceptance/processes.ts), which it
 * starts and stops around every child: that process's own start and stop notices go to its log and stdout only, not
 * to Telegram (dozens a stage). Every other alert of it (an action, a failure, the clock) goes as ever.
 */
export const ACCEPTANCE_WATCHER = "LFA_ACCEPTANCE_WATCHER";

/** Whether this `lfa run` is the acceptance run's watcher (its start and stop notices to the log only). */
export const isAcceptanceWatcher = (env: NodeJS.ProcessEnv) => env[ACCEPTANCE_WATCHER] === "1";

/** Before any network read (see the module comment); returns the strategy wallet and the journal's path. */
export function preflight(o: { dir: string; config: Config; env: Env; processEnv?: NodeJS.ProcessEnv }): { wallet: string; journalPath: string } {
  const { dir, config, env } = o;
  if (config.mode !== "live") throw new Refusal(`lfa run trades live: mode "${config.mode}" in ${dir}/config/local.json (or LFA_CONFIG); on a fork, \`lfa demo\` runs the daemon's loop through a whole scenario`);
  let wallet: ReturnType<typeof loadStrategyWallet>;
  try {
    wallet = loadStrategyWallet(env);
  } catch (err) {
    throw new Refusal(`lfa run: ${errorLine(err)}`);
  }
  if (!wallet?.signer) throw new Refusal(`lfa run needs STRATEGY_PRIVATE_KEY (the data directory's .env, ${dir}/.env)`);
  if (!env.HL_ACCOUNT_ADDRESS || !env.HL_SIGNER_PRIVATE_KEY) throw new Refusal(`lfa run needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY (the data directory's .env, ${dir}/.env)`);
  try {
    rpcUrls(env, selectMarket(config).chain);
  } catch (err) {
    throw new Refusal(`lfa run: ${errorLine(err)}`);
  }
  const bound = boundElsewhere(wallet.address, dir, o.processEnv);
  if (bound) throw new Refusal(`lfa run: strategy wallet ${wallet.address} belongs to the data directory ${bound}: run it there (or move its state/ with its .env here, and bind it with a one-shot --execute --rebind)`);
  const journalPath = resolve(dir, config.paths.journal);
  refuseWhileHeld("run", [], journalPath);
  if (existsSync(journalPath)) {
    const open = new Journal(journalPath, { readOnly: true }).open(STARTUP_KIND);
    if (open.length > 0)
      throw new Refusal(`lfa run: P6's start-up ${open.map((a) => a.id).join(", ")} is still open in the journal, which the engine does not resume: check \`lfa status\`, then \`lfa close --execute\` (or \`lfa flatten --execute\`) ends it once both legs are flat`);
  }
  return { wallet: wallet.address, journalPath };
}

/** The exit code of a failed `lfa run`: a Refusal's own, else 1. */
export const exitCodeOf = (err: unknown): number => (err instanceof Refusal ? err.exitCode : 1);

/** What systemd (lfa.service) does next about an exit code. */
export function restartNote(code: number): string {
  if (code === EX_CONFIG) return "systemd does not restart it: fix it, then `systemctl --user restart lfa`";
  if (code === EX_TEMPFAIL) return "systemd retries every 30 s";
  return "systemd restarts it in 30 s";
}

/**
 * An error's text with its numbers and hex strings as `#`, at most 200 characters: the condition it reports, the same
 * while only a value in it changes (a block number, a balance, a hash). failureKey's, and the daemon's for a failing tick.
 */
export const withoutNumbers = (text: string): string => text.replace(/0x[0-9a-fA-F]+|\d+(\.\d+)?/g, "#").slice(0, 200);

/** The condition a failure is alerted once for: a Refusal's key, else the exit code and the message without its numbers. */
export function failureKey(err: unknown, code = exitCodeOf(err)): string {
  if (err instanceof Refusal && err.key) return err.key;
  const message = err instanceof Error ? err.message : String(err);
  return `exit ${code}: ${withoutNumbers(message)}`;
}

/** A condition told again sooner than ALERT_REPEAT_MS only once something else was told since, and this long after it. */
export const FLAP_MS = 5 * 60_000;

interface Sent {
  /** When each condition was last told (ms). */
  sent: Record<string, number>;
}

/** Alerts throttled across processes by a file (see the module comment). */
export class RestartAlerts {
  private readonly now: () => number;
  constructor(
    readonly file: string,
    private readonly alerter: Alerter,
    private readonly o: { now?: () => number; repeatMs?: number; flapMs?: number } = {},
  ) {
    this.now = o.now ?? Date.now;
  }

  /** Send `text` for condition `key` unless it was told recently (see the module comment); true when sent. */
  async send(severity: Severity, key: string, text: string): Promise<boolean> {
    const now = this.now();
    const state = this.read();
    const at = state.sent[key];
    const since = at !== undefined && Object.entries(state.sent).some(([k, t]) => k !== key && t > at);
    const quiet = at !== undefined && now - at < (this.o.repeatMs ?? ALERT_REPEAT_MS) && !(since && now - at >= (this.o.flapMs ?? FLAP_MS));
    if (quiet) return false;
    // Kept a day: older conditions are told again anyway.
    const sent = Object.fromEntries(Object.entries(state.sent).filter(([, t]) => now - t < 24 * 3_600_000));
    this.write({ sent: { ...sent, [key]: now } });
    await this.alerter.send(severity, redactUrls(text));
    return true;
  }

  /** Forget a condition: the next one is told at once (lfa run forgets "started" on a clean stop, so a restart is told). */
  forget(key: string): void {
    const state = this.read();
    if (!(key in state.sent)) return;
    delete state.sent[key];
    this.write(state);
  }

  private read(): Sent {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Sent>;
      return { sent: typeof raw.sent === "object" && raw.sent ? raw.sent : {} };
    } catch {
      return { sent: {} };
    }
  }

  /** A failed write only loses the throttle: the alert still goes out (better twice than never). */
  private write(s: Sent): void {
    try {
      writeAtomic(this.file, `${JSON.stringify(s)}\n`);
    } catch {
      // see above
    }
  }
}

/** The throttle file of a data directory: next to its state file (default state/). */
export const restartAlertsFile = (dir: string, config?: Pick<Config, "paths">) => resolve(dirname(resolve(dir, config?.paths.state ?? "state/state.json")), "run-alerts.json");

/**
 * How far the equity goal run counts exceeds capital.maxEquityUsd (USD; ≤ 0 within it). The policy holds the Base
 * wallet's USDC beyond the cap idle (countedWallet), but counts Hyperliquid's free perps USDC whole: free USDC there
 * past the cap (a top-up deposited on Hyperliquid, margin left free by a close without --consolidate) is levered by
 * the next re-centre. lfa run alerts on it at start (a cross-phase request asks the policy to cap it too).
 */
export function capExcessUsd(s: PolicyState, maxEquityUsd: number | undefined): number {
  return maxEquityUsd === undefined ? 0 : equity(countedState(s, maxEquityUsd)) - maxEquityUsd;
}

/**
 * The cap alert's text (lfa run at start, capExcessUsd over $1). Its remedy stops the unit first: `lfa bridge
 * --execute` is a writer, refused while `lfa run` holds the journal.
 */
export function capAlertText(maxEquityUsd: number, over: number, freeMarginUsd: number): string {
  return (
    `goal run counts ${usd(maxEquityUsd + over)} of equity, past capital.maxEquityUsd (${usd(maxEquityUsd)}): Hyperliquid's ${usd(freeMarginUsd)} of free perps USDC is counted whole ` +
    "(the cap holds only the Base wallet's idle), so the next re-centre levers it. Stop the daemon (`systemctl --user stop lfa`: `lfa bridge` is refused while it holds the journal), " +
    "move the excess to the Base wallet (`lfa bridge --to base --usd <excess> --execute`), then start it again (`systemctl --user start lfa`); or raise the cap."
  );
}
