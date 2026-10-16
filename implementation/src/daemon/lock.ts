/**
 * The journal's writer lock as the `lfa` dispatcher sees it (SERVICE-PLAN P7b, LFA_COMMANDS' `lock` kinds). One
 * process writes the data directory's journal at a time: opening it for writing takes `<journal>.lock` (state/
 * journal.ts), held by `lfa run` for as long as it runs and by a one-shot command's live run. The Journal refuses a
 * second writer itself; the dispatcher refuses earlier, before a command rehearses on a fork for minutes only to be
 * refused at the lock, and names the holder.
 *
 * Which invocations write the live journal (`writesJournal`): `run`; a one-shot writer with --execute (start, open,
 * rebalance, close, flatten, bridge, deploy); `resolve --applied|--none`. Without them a writer only rehearses, on its
 * own throwaway journal, and `resolve` only lists: both run beside `lfa run`. `none` commands only read the data
 * directory's journal, or never open it: `demo` journals in its own (state/demo/, or a throwaway one), never the data
 * directory's, so it is `none` here although LFA_COMMANDS still says writer (a cross-phase request asks engine/types.ts
 * to say none). `acceptance` is a supervisor, exempt (its children are writers and take the lock themselves).
 */
import { existsSync, readFileSync } from "node:fs";
import { LFA_COMMANDS, type LfaCommandSpec } from "../engine/types.ts";
import { EX_TEMPFAIL, Refusal } from "./refuse.ts";

/** The lock kind of every command the dispatcher runs: LFA_COMMANDS', and the commands outside it. */
export const LOCK_KINDS: Record<string, LfaCommandSpec["lock"]> = {
  ...Object.fromEntries(Object.entries(LFA_COMMANDS).map(([name, c]) => [name, c.lock])),
  // demo journals in its own journal (daemon/demo.ts), never the data directory's (see the module comment).
  demo: "none",
  // Outside LFA_COMMANDS: open writes like start; deposits and monitor read; rehearse runs on a fork with its own journal.
  open: "writer",
  deposits: "none",
  monitor: "none",
  rehearse: "none",
};

/** The pid holding `<journalPath>.lock`, when a live process other than this one holds it. */
export function journalHolder(journalPath: string): number | undefined {
  const lock = `${journalPath}.lock`;
  if (!existsSync(lock)) return undefined;
  let pid: number;
  try {
    pid = Number(readFileSync(lock, "utf8"));
  } catch {
    return undefined; // removed meanwhile
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    // EPERM: alive, another user's; ESRCH: a lock a dead process left, which the next writer takes over.
    return (err as NodeJS.ErrnoException).code === "EPERM" ? pid : undefined;
  }
}

/** Whether this invocation of `command` (its arguments after the command name) writes the data directory's journal. */
export function writesJournal(command: string, args: readonly string[]): boolean {
  if (LOCK_KINDS[command] !== "writer") return false;
  const has = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));
  switch (command) {
    case "run":
      return true;
    case "resolve":
      return has("--applied") || has("--none");
    default:
      return has("--execute");
  }
}

/**
 * Refuse a writer while another process holds the journal (see the module comment): a Refusal naming the holder,
 * EX_TEMPFAIL (it clears once the holder stops).
 */
export function refuseWhileHeld(command: string, args: readonly string[], journalPath: string): void {
  if (!writesJournal(command, args)) return;
  const pid = journalHolder(journalPath);
  if (pid === undefined) return;
  throw new Refusal(
    `lfa ${command}: the journal ${journalPath} is held by process ${pid} (lfa run, or another writer): writers run one at a time. ` +
      `Stop it first (the daemon: \`systemctl --user stop lfa\`), or run this without --execute to rehearse; \`lfa resolve\` and \`lfa status\` run beside it.`,
    EX_TEMPFAIL,
  );
}
