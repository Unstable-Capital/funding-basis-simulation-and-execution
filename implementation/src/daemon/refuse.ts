/**
 * What the daemon refuses (SERVICE-PLAN P7b, `lfa run`), each before anything is read or sent:
 * - drills: LFA_FAULTS or --drill. A daemon never injects faults; loadFaults would arm them only with both, and an
 *   acceptance parent strips both before it spawns `lfa run` (P8a, L5), so either one here is a mistake;
 * - overlays: `--overlay` (and LFA_OVERLAY). An overlay is an acceptance child's (P8a): its episodes journal the
 *   overlay's config hash, which the daemon's own config, a different hash, aborts to `local`; a daemon on an overlay
 *   would keep a stage's targets after the stage;
 * - image goals (acceptance only) and any goal other than run or emergency-only;
 * - acceptance's child flags (--child, --stage).
 * LFA_CONFIG (the override file a live run selects its config with, e.g. config/g0.live.json) is not an overlay: it is
 * the daemon's config, journaled as such.
 */
import type { Goal } from "../engine/types.ts";

/** sysexits.h: a refusal that holds until the operator changes something (systemd's RestartPreventExitStatus). */
export const EX_CONFIG = 78;
/** sysexits.h: a refusal that may clear by itself (the journal held by a one-shot command, the clock): systemd restarts later. */
export const EX_TEMPFAIL = 75;

/**
 * A refusal of the daemon (or a writer) to start: the process exits with `exitCode`, nothing sent. `key` names the
 * condition for the alert lfa run sends about it (startup.ts RestartAlerts: once per condition, not per wording).
 */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly exitCode: typeof EX_CONFIG | typeof EX_TEMPFAIL = EX_CONFIG,
    readonly key?: string,
  ) {
    super(message);
    this.name = "Refusal";
  }
}

const REFUSED_FLAGS: Record<string, string> = {
  "--drill": "drills are for one-shot commands and acceptance children (LFA_FAULTS with --drill), never the daemon",
  "--overlay": "overlays exist only in an acceptance child's --overlay; the daemon runs on the data directory's config",
  "--child": "acceptance children are `lfa acceptance --child`, not `lfa run`",
  "--stage": "acceptance stages are `lfa acceptance --only Lk`, not `lfa run`",
  "--goal": "the daemon's goal is run, or emergency-only with --emergency-only",
};

/** Refuse the daemon's start on its environment and arguments (see the module comment). */
export function refuseDaemonInputs(env: NodeJS.ProcessEnv, argv: readonly string[]): void {
  if (env.LFA_FAULTS) throw new Refusal(`lfa run refuses LFA_FAULTS (set to "${env.LFA_FAULTS}"): drills are for one-shot commands and acceptance children, never the daemon; unset it`);
  if (env.LFA_OVERLAY) throw new Refusal(`lfa run refuses LFA_OVERLAY: ${REFUSED_FLAGS["--overlay"]}; unset it`);
  for (const arg of argv.slice(2)) {
    const flag = arg.split("=")[0]!;
    const why = REFUSED_FLAGS[flag];
    if (why) throw new Refusal(`lfa run refuses ${flag}: ${why}`);
  }
}

/** The daemon's goal: run, or emergency-only. Any other (image above all: acceptance only) is refused. */
export function daemonGoal(goal: Goal): Goal {
  if (goal.kind === "run" || goal.kind === "emergency-only") return goal;
  if (goal.kind === "image") throw new Refusal("lfa run refuses an image goal: images are acceptance only (P8a, L5's setup)");
  throw new Refusal(`lfa run refuses goal ${goal.kind}: its goal is run, or emergency-only with --emergency-only (one-shot commands run ${goal.kind})`);
}
