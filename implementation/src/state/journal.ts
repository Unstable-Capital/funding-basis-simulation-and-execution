import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { toJson } from "../log/logger.ts";

/** One recorded step of a multi-step action. `data` is JSON (bigints are written as decimal strings). */
export interface JournalEntry {
  /** Position in the journal, from 1. */
  seq: number;
  at: string;
  /** The action this step belongs to, e.g. one bridge transfer. */
  id: string;
  /** What kind of action, e.g. "bridge"; lets each module find its own. */
  kind: string;
  step: string;
  /** Marks the action's last step: it is finished (arrived, failed, …) and is not resumed. */
  final?: true;
  data: Record<string, unknown>;
}

/** An action folded from its steps: `data` merges every step's data, later steps winning. */
export interface JournalAction {
  id: string;
  kind: string;
  steps: JournalEntry[];
  /** The latest step. */
  step: string;
  data: Record<string, unknown>;
  done: boolean;
  startedAt: string;
  updatedAt: string;
}

/**
 * Append-only step journal (NDJSON) for actions that span several transactions or API calls, such as a bridge
 * transfer (approve → burn → attestation → mint) or a rebalance. Each step is written and fsynced before the
 * caller moves on, so after a crash the journal says how far an action got; the owning module then reconciles
 * the open ones against chain or API state (keys such as the burn tx, the Across deposit id or the Hyperliquid
 * nonce are recorded as step data) instead of repeating what was already sent.
 *
 * One writer at a time: opening for writing takes `<path>.lock` (with the pid; a lock left by a dead process is
 * taken over), so a second process, or a second instance in this one, cannot act on a stale copy. Share one
 * instance per process; status viewers open it `readOnly`.
 *
 * A crash mid-write can leave a torn last line (the step was never recorded): the writer cuts it off on load.
 * Any other unreadable line is an error.
 */
export class Journal {
  private entries: JournalEntry[] = [];
  readonly readOnly: boolean;
  /** The lock file while this instance is the writer. */
  private lock?: string;
  /** File size after this writer's last write: any other size means someone else wrote to it. */
  private size = 0;
  /** The clock entries are stamped with (`at`): the engine's breakers read episode times from it. */
  private readonly now: () => number;

  constructor(
    readonly path: string,
    { readOnly = false, now = Date.now }: { readOnly?: boolean; now?: () => number } = {},
  ) {
    this.readOnly = readOnly;
    this.now = now;
    if (!readOnly) this.lock = acquireLock(path);
    try {
      this.load();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private load(): void {
    const path = this.path;
    if (!existsSync(path)) return;
    const raw = readFileSync(path);
    // A crash mid-append leaves a last line without its newline: cut it off so the next append starts clean.
    const complete = raw.length > 0 && raw[raw.length - 1] !== 0x0a ? raw.lastIndexOf(0x0a) + 1 : raw.length;
    if (complete < raw.length && !this.readOnly) {
      const fd = openSync(path, "r+");
      try {
        ftruncateSync(fd, complete);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    this.size = complete;
    raw
      .subarray(0, complete)
      .toString("utf8")
      .split("\n")
      .forEach((line, i) => {
        if (!line.trim()) return;
        try {
          this.entries.push(JSON.parse(line) as JournalEntry);
        } catch (err) {
          throw new Error(`journal ${path} line ${i + 1} is not valid JSON: ${(err as Error).message}`);
        }
      });
  }

  /** A new action id: kind, UTC time and a random suffix, e.g. "bridge-20261015T083501Z-3f9a1c". */
  static newId(kind: string): string {
    const t = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    return `${kind}-${t}-${randomBytes(3).toString("hex")}`;
  }

  /** Now on the clock entries are stamped with: what a time read from an entry's `at` is compared against. */
  time(): number {
    return this.now();
  }

  /** Release the writer lock (also released when the process exits). */
  close(): void {
    if (!this.lock) return;
    releaseLock(this.lock);
    this.lock = undefined;
  }

  /** Record a step durably (fsync) and return it. Refuses steps for an action that already ended. */
  append(id: string, kind: string, step: string, data: Record<string, unknown> = {}, final = false): JournalEntry {
    if (!this.lock) throw new Error(`journal ${this.path} is ${this.readOnly ? "open read-only" : "closed"}`);
    const existing = this.action(id);
    if (existing?.done) throw new Error(`journal action ${id} already ended with "${existing.step}"`);
    if (existing && existing.kind !== kind) throw new Error(`journal action ${id} is a "${existing.kind}", not a "${kind}"`);
    const entry: JournalEntry = { seq: this.entries.length + 1, at: new Date(this.now()).toISOString(), id, kind, step, ...(final ? { final: true as const } : {}), data };
    // Round-trip through JSON so the in-memory copy matches what a reload would see (bigints as strings).
    const line = toJson(entry);
    const buf = Buffer.from(`${line}\n`);
    const fd = openSync(this.path, "a");
    try {
      const size = fstatSync(fd).size;
      if (size !== this.size) throw new Error(`journal ${this.path} is ${size} bytes, expected ${this.size}: written by someone else`);
      try {
        // writeSync may write only part of the buffer (e.g. a full disk) without throwing.
        for (let off = 0; off < buf.length; ) {
          const n = writeSync(fd, buf, off, buf.length - off);
          if (n <= 0) throw new Error(`journal ${this.path}: short write`);
          off += n;
        }
        fsyncSync(fd);
      } catch (err) {
        // Leave no partial line: the next append would turn it into a corrupt line mid-file. If even this fails,
        // the size check above refuses further appends.
        try {
          ftruncateSync(fd, size);
          fsyncSync(fd);
        } catch {
          // reported by the size check on the next append
        }
        throw err;
      }
      this.size = size + buf.length;
    } finally {
      closeSync(fd);
    }
    const stored = JSON.parse(line) as JournalEntry;
    this.entries.push(stored);
    return stored;
  }

  /** Record an action's final step. */
  end(id: string, kind: string, step: string, data: Record<string, unknown> = {}): JournalEntry {
    return this.append(id, kind, step, data, true);
  }

  action(id: string): JournalAction | undefined {
    const steps = this.entries.filter((e) => e.id === id);
    return steps.length === 0 ? undefined : folded(id, steps);
  }

  /** Every action, oldest first, optionally of one kind: one pass over the journal (an engine tick asks often). */
  actions(kind?: string): JournalAction[] {
    const byId = new Map<string, JournalEntry[]>();
    const ofKind = new Set<string>();
    for (const e of this.entries) {
      const steps = byId.get(e.id);
      if (steps) steps.push(e);
      else byId.set(e.id, [e]);
      if (!kind || e.kind === kind) ofKind.add(e.id);
    }
    return [...ofKind].map((id) => folded(id, byId.get(id)!));
  }

  /** Actions that have not ended: what a restart must reconcile. */
  open(kind?: string): JournalAction[] {
    return this.actions(kind).filter((a) => !a.done);
  }
}

/** An action folded from its steps (journal order). */
function folded(id: string, steps: JournalEntry[]): JournalAction {
  const last = steps.at(-1)!;
  return {
    id,
    kind: steps[0]!.kind,
    steps,
    step: last.step,
    data: Object.assign({}, ...steps.map((s) => s.data)) as Record<string, unknown>,
    done: steps.some((s) => s.final),
    startedAt: steps[0]!.at,
    updatedAt: last.at,
  };
}

/** Lock files this process holds, removed when it exits. */
const held = new Set<string>();
let exitHook = false;

function acquireLock(path: string): string {
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => held.forEach(releaseLock));
  }
  for (let attempt = 0; ; attempt++) {
    // Written aside, then linked into place: the lock never exists without its pid.
    const tmp = `${lock}.${process.pid}`;
    writeFileSync(tmp, String(process.pid));
    try {
      linkSync(tmp, lock);
      held.add(lock);
      return lock;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      unlinkSync(tmp);
    }
    const pid = Number(readFileSync(lock, "utf8"));
    if (attempt > 0 || isAlive(pid)) {
      throw new Error(`journal ${path} is in use by process ${pid}${pid === process.pid ? " (this one: share one Journal per process)" : ""}; if no such process runs, remove ${lock}`);
    }
    unlinkSync(lock); // left by a process that died
  }
}

function releaseLock(lock: string): void {
  held.delete(lock);
  try {
    unlinkSync(lock);
  } catch {
    // already gone
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
