/**
 * `lfa run`'s signals (SERVICE-PLAN P7b), installed before anything else runs: Node's default action for SIGHUP ends
 * the process, and systemd counts a death by SIGHUP (like SIGTERM, SIGINT, SIGPIPE) as a clean exit, so a `systemctl
 * --user reload lfa` during the start-up (openContext, the signer's Hyperliquid read, claimLive, the journal, the
 * executor's check: seconds, more when Hyperliquid is slow) would otherwise stop the daemon for good.
 *
 * - SIGHUP: a reload request; one that arrives before the Daemon exists is handed to it once it does (attach).
 * - SIGTERM, SIGINT: before the Daemon exists nothing has been sent (the start-up only reads): exit 0 at once. Once it
 *   runs: stop after the tick under way; a second one exits at once (128 + the signal; the journal holds what was
 *   under way, and the next start resumes it by its keys).
 */
import type { Daemon, DaemonVenue } from "./daemon.ts";

type Target = Pick<Daemon<DaemonVenue>, "requestReload" | "stop" | "stopped">;

export interface SignalRouter {
  /** The Daemon now exists: a reload requested meanwhile is passed on. */
  attach(daemon: Target): void;
  /** A reload was requested and not yet passed on (start-up). */
  readonly reloadPending: boolean;
}

const CODES = { SIGTERM: 15, SIGINT: 2 } as const;

export function routeSignals(proc: Pick<NodeJS.Process, "on">, o: { exit: (code: number) => void; say?: (line: string) => void }): SignalRouter {
  const say = o.say ?? ((line: string) => console.log(line));
  let daemon: Target | undefined;
  let pending = false;
  proc.on("SIGHUP", () => {
    if (!daemon) {
      pending = true;
      return say("SIGHUP during the start-up: the config is reloaded at the first tick with no episode open");
    }
    say("SIGHUP: the config is reloaded at the next tick with no episode open");
    daemon.requestReload();
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    proc.on(signal, () => {
      if (!daemon) {
        say(`${signal} during the start-up: exiting (nothing was sent)`);
        return o.exit(0);
      }
      if (daemon.stopped) return o.exit(128 + CODES[signal]);
      say(`${signal}: stopping after the tick under way (again to exit at once: the journal keeps what is under way)`);
      daemon.stop(signal);
    });
  }
  return {
    attach(d) {
      daemon = d;
      if (pending) d.requestReload();
      pending = false;
    },
    get reloadPending() {
      return pending;
    },
  };
}
