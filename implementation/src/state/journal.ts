import { constants, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { toJson } from "../log/logger.ts";
import { assertFiniteSession, type FiniteStorageSession } from "../soak/finite-storage.ts";
import { byteHash, fileFloor, finiteError, readExactFile } from "../soak/finite-storage-io.ts";

const FINITE_ACCESS = Symbol("finite-journal-factory");
export function validateJournalEntry(r: JournalEntry, seq: number): void {
  if (!r || r.seq !== seq || typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at)) || typeof r.id !== "string" || typeof r.kind !== "string" || typeof r.step !== "string" ||
    (r.final !== undefined && r.final !== true) || !r.data || typeof r.data !== "object" || Array.isArray(r.data)) throw new Error("finite journal: invalid entry");
}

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

/** Fold an already validated journal prefix in first-seen action order. */
export function foldJournalActions(entries: readonly JournalEntry[], kind?: string): JournalAction[] {
  const byId = new Map<string, JournalEntry[]>();
  const ofKind = new Set<string>();
  for (const e of entries) {
    const steps = byId.get(e.id);
    if (steps) steps.push(e);
    else byId.set(e.id, [e]);
    if (!kind || e.kind === kind) ofKind.add(e.id);
  }
  return [...ofKind].map((id) => folded(id, byId.get(id)!));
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
  private finite?: FiniteStorageSession;
  private finiteClosed = false;
  private finiteRaw: Buffer = Buffer.alloc(0);
  private finiteBusy = false;

  static openFinite(owner: FiniteStorageSession, now: () => number = Date.now): Journal {
    assertFiniteSession(owner);
    return new Journal(owner.paths().journal, { now }, { key: FINITE_ACCESS, owner });
  }

  constructor(
    readonly path: string,
    { readOnly = false, now = Date.now }: { readOnly?: boolean; now?: () => number } = {},
    access?: { key: typeof FINITE_ACCESS; owner: FiniteStorageSession },
  ) {
    this.readOnly = readOnly;
    this.now = now;
    if (access) {
      if (access.key !== FINITE_ACCESS || readOnly) throw new Error("finite journal: invalid factory");
      assertFiniteSession(access.owner); this.finite = access.owner; this.finite.register("journal", this, path);
    } else if (!readOnly) this.lock = acquireLock(path);
    try {
      this.load();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private load(): void {
    const path = this.path;
    if (this.finite) {
      this.finite.assertResource("journal", this, false);
      const raw = readExactFile(path, 64 << 20);
      if (raw.length && raw.at(-1) !== 10) throw new Error("finite journal: torn history");
      let offset = 0; const actions = new Map<string, { kind: string; done: boolean }>();
      while (offset < raw.length) {
        const end = raw.indexOf(10, offset) + 1;
        if (end - offset > 1 << 20) throw new Error("finite journal: record size limit");
        let r: JournalEntry;
        try { r = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(offset, end - 1))) as JournalEntry; }
        catch { throw new Error("finite journal: invalid encoding"); } offset = end;
        if (this.entries.length >= 500_000) throw new Error("finite journal: history capacity"); validateJournalEntry(r, this.entries.length + 1);
        const prior = actions.get(r.id);
        if (prior?.done || prior && prior.kind !== r.kind) throw new Error("finite journal: conflicting history");
        actions.set(r.id, { kind: r.kind, done: r.final === true });
        this.entries.push(r);
      }
      this.finiteRaw = raw; this.size = raw.length;
      this.finite.validateJournalHead(this, raw, this.entries.length);
      this.finite.assertResource("journal", this, false); return;
    }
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
    if (this.finite) { if (!this.finiteClosed) { this.finiteClosed = true; this.finite.childClosed("journal", this); } return; }
    if (!this.lock) return;
    releaseLock(this.lock);
    this.lock = undefined;
  }

  /** Record a step durably (fsync) and return it. Refuses steps for an action that already ended. */
  append(id: string, kind: string, step: string, data: Record<string, unknown> = {}, final = false): JournalEntry {
    if (!this.finite) return this.appendOwned(id, kind, step, data, final);
    if (this.finiteBusy) { this.finite.poison(); throw new Error("finite journal: reentrant append"); }
    this.finiteBusy = true;
    try { return this.appendOwned(id, kind, step, data, final); }
    catch (e) { this.finite.poison(); throw finiteError(e); }
    finally { this.finiteBusy = false; }
  }
  private appendOwned(id: string, kind: string, step: string, data: Record<string, unknown>, final: boolean): JournalEntry {
    if (this.finite) {
      if (this.finiteClosed) throw new Error("finite journal: closed");
      this.finite.assertResource("journal", this, true);
      if ([id, kind, step].some(x => typeof x !== "string") || typeof final !== "boolean") throw new Error("finite journal: primitive action identity required");
    } else if (!this.lock) throw new Error(`journal ${this.path} is ${this.readOnly ? "open read-only" : "closed"}`);
    const existing = this.action(id);
    if (existing?.done) throw new Error(`journal action ${id} already ended with "${existing.step}"`);
    if (existing && existing.kind !== kind) throw new Error(`journal action ${id} is a "${existing.kind}", not a "${kind}"`);
    const entry: JournalEntry = { seq: this.entries.length + 1, at: new Date(this.now()).toISOString(), id, kind, step, ...(final ? { final: true as const } : {}), data };
    // Round-trip through JSON so the in-memory copy matches what a reload would see (bigints as strings).
    const line = toJson(entry);
    const buf = Buffer.from(`${line}\n`);
    if (this.finite) validateJournalEntry(JSON.parse(line) as JournalEntry, this.entries.length + 1);
    if (this.finite && (this.size + buf.length > 64 << 20 || buf.length > 1 << 20 || this.entries.length >= 500_000)) throw new Error("finite journal: capacity");
    if (this.finite) this.finiteSnapshot(this.finite);
    this.finite?.assertResource("journal", this, true);
    const fd = openSync(this.path, this.finite ? constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW : "a");
    try {
      this.finite?.assertResourceFd("journal", this, fd);
      const size = fstatSync(fd).size;
      if (size !== this.size) throw new Error(`journal ${this.path} is ${size} bytes, expected ${this.size}: written by someone else`);
      try {
        // writeSync may write only part of the buffer (e.g. a full disk) without throwing.
        for (let off = 0; off < buf.length; ) {
          this.finite?.assertResource("journal", this, true);
          const n = writeSync(fd, buf, off, buf.length - off);
          if (n <= 0) throw new Error(`journal ${this.path}: short write`);
          off += n;
        }
        this.finite?.assertResource("journal", this, true); fsyncSync(fd); this.finite?.assertResource("journal", this, true);
        if (this.finite) {
          const raw = Buffer.concat([this.finiteRaw, buf]);
          this.finite.publishJournalHead(this, { seq: entry.seq, bytes: raw.length, sha256: byteHash(raw) }); this.finiteRaw = raw;
        }
      } catch (err) {
        if (this.finite) { this.finite.poison(); throw err; }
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

  /** Exact complete history receipt for shared replay; never a submission permit. */
  finiteSnapshot(owner: FiniteStorageSession) {
    if (owner !== this.finite || this.finiteClosed) throw new Error("finite journal: owner mismatch");
    owner.assertResource("journal", this, false);
    const floor = fileFloor(this.path, 64 << 20);
    if (floor.bytes !== this.size || floor.sha256 !== byteHash(this.finiteRaw)) { owner.poison(); throw new Error("finite journal: history changed"); }
    owner.assertResource("journal", this, false); return { floor, seq: this.entries.length };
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
    return foldJournalActions(this.entries, kind);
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
