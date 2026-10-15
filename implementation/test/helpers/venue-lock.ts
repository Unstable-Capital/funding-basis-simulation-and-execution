/**
 * One exclusive lock on the shared venues: every worktree's testnet and mainnet suites trade the same Hyperliquid
 * testnet account and the same live wallet, so two suites at once would trade each other's positions and race for
 * each other's nonces. A suite takes it in before() and releases it in after(); a second suite waits for it.
 *
 * Node has no flock, so this is an exclusive lockfile (~/.lfa/venue.lock). The holder's pid, its start time (from
 * /proc: a reused pid does not keep a dead holder's lock) and a random token are written aside and hard-linked into
 * place, so the lock never exists without its content. A lock whose holder is gone (SIGKILL, a timed-out run) is
 * taken over: it is renamed aside and checked to be the very lock judged stale, so two waiters cannot both take it
 * (a fresh lock moved aside by mistake is linked back). The one residual race needs three processes contending one
 * stale lock within microseconds.
 */
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VENUE_LOCK_PATH = join(homedir(), ".lfa", "venue.lock");

export interface VenueLock {
  readonly path: string;
  /** Remove the lock if it is still this holder's (never someone else's); also done when the process exits. */
  release(): void;
}

interface Holder {
  pid: number;
  /** The process's start time in clock ticks since boot (/proc/<pid>/stat), when readable. */
  start?: string;
  token: string;
  label: string;
  since: string;
}

export interface VenueLockOptions {
  path?: string;
  /** Who holds it, shown to waiters: the test file by default. */
  label?: string;
  /** How long to wait for another holder (default 45 min: a testnet bridge suite runs up to ~30 min). */
  timeoutMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
}

export async function acquireVenueLock({
  path = VENUE_LOCK_PATH,
  label = process.argv[1] ?? "unknown",
  timeoutMs = 45 * 60_000,
  pollMs = 2_000,
  log = (line) => console.log(line),
}: VenueLockOptions = {}): Promise<VenueLock> {
  mkdirSync(dirname(path), { recursive: true });
  const me: Holder = { pid: process.pid, start: startTime(process.pid), token: randomBytes(8).toString("hex"), label, since: new Date().toISOString() };
  const content = JSON.stringify(me);
  const deadline = Date.now() + timeoutMs;
  let told = false;
  for (;;) {
    if (link(path, content)) return held(path, me.token);
    const raw = read(path);
    if (raw === undefined) continue; // released in between: try again at once
    const holder = parse(raw);
    if (!holder || !alive(holder)) {
      takeOver(path, raw);
      continue;
    }
    const who = `pid ${holder.pid} (${holder.label}) since ${holder.since}`;
    if (Date.now() >= deadline) throw new Error(`venue lock ${path} is held by ${who}; gave up after ${Math.round(timeoutMs / 1000)} s`);
    if (!told) log(`  waiting for the venue lock ${path}, held by ${who}`);
    told = true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Create the lock with `content` unless it exists. */
function link(path: string, content: string): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content);
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  } finally {
    unlinkSync(tmp);
  }
}

/** Remove the stale lock whose content is `stale`, and nothing else. */
function takeOver(path: string, stale: string): void {
  const aside = `${path}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // another waiter removed it first
    throw err;
  }
  try {
    // Another waiter took the stale lock over and created its own in between: put that one back.
    if (read(aside) !== stale) linkSync(aside, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    unlinkSync(aside);
  }
}

const exiting = new Set<VenueLock>();
let exitHook = false;

function held(path: string, token: string): VenueLock {
  const lock: VenueLock = {
    path,
    release() {
      exiting.delete(lock);
      const raw = read(path);
      if (raw !== undefined && parse(raw)?.token === token) unlinkSync(path);
    },
  };
  exiting.add(lock);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => exiting.forEach((l) => l.release()));
  }
  return lock;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function parse(raw: string): Holder | undefined {
  try {
    const h = JSON.parse(raw) as Holder;
    return Number.isInteger(h.pid) && h.pid > 0 && typeof h.token === "string" ? h : undefined;
  } catch {
    return undefined;
  }
}

function alive(h: Holder): boolean {
  try {
    process.kill(h.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const start = startTime(h.pid);
  return !(h.start && start && start !== h.start);
}

/** Field 22 of /proc/<pid>/stat (after the parenthesised command name, which may hold spaces). */
function startTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}
