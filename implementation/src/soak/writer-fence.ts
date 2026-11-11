/**
 * Linux serialization primitive used by keyless report-watch and the future finite trading writer.
 * Its reporting use does not activate finite trading authorization.
 * A fence is not a submission permit, authenticated handoff, or exclusion of legacy journal writers.
 * The inode is permanent; only the kernel releases the lock when its last open description closes.
 */
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeSync, type BigIntStats } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { boundedCanonicalJson } from "./contracts.ts";
import { fileDigest } from "./primitives.ts";
import { assertCurrentProcessIdentity, currentProcessIdentity } from "./process-identity.ts";
import type { ProcessIdentity } from "./types.ts";

export interface WriterFenceBinding {
  journalPathSha256: string; ledgerPathSha256: string; accountBindingSha256: string;
}
interface PhysicalIdentity { dev: string; ino: string }
export interface WriterFenceWitness {
  schemaVersion: 1; kind: "soak-writer-fence-witness.v1";
  directoryPathSha256: string; parent: PhysicalIdentity; directory: PhysicalIdentity; file: PhysicalIdentity;
  fenceId: string; fenceSha256: string; bindingSha256: string;
}
interface FenceRecord { schemaVersion: 1; kind: "soak-writer-fence.v1"; fenceId: string; binding: WriterFenceBinding }
interface OpenOptions { directory: string; binding: WriterFenceBinding }
const MAX_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const failures = new WeakSet<object>();
class FenceError extends Error { constructor(code: string) { super(`writer fence: ${code}`); failures.add(this); } }
const fail = (code: string): never => { throw new FenceError(code); };
const check: (ok: unknown, code: string) => asserts ok = (ok, code) => { if (!ok) fail(code); };
const normalized = (e: unknown) => e !== null && typeof e === "object" && failures.has(e) ? e : new FenceError("verification-or-storage-failed");
const clone = <T>(v: T): T => JSON.parse(boundedCanonicalJson(v)) as T;
const equal = (a: unknown, b: unknown) => boundedCanonicalJson(a) === boundedCanonicalJson(b);
const keys = (v: object, names: readonly string[]) => equal(Object.keys(v).sort(), [...names].sort());
const physical = (s: BigIntStats): PhysicalIdentity => ({ dev: String(s.dev), ino: String(s.ino) });
const token = (s: BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(":");

/** Refuse symlinks in every component. Only the final directory must be private. */
function directoryFd(path: string): number {
  let fd = openSync(sep, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of path.split(sep).filter(Boolean)) {
      const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd); fd = next;
    }
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
function boundedRead(fd: number, maximum = MAX_BYTES): Buffer {
  const out = Buffer.alloc(maximum + 1); let offset = 0;
  while (offset < out.length) {
    const count = readSync(fd, out, offset, out.length - offset, offset);
    if (!count) break;
    offset += count;
  }
  check(offset > 0 && offset <= maximum, "invalid-bounded-file"); return out.subarray(0, offset);
}
function writeComplete(fd: number, bytes: Buffer) {
  let offset = 0;
  while (offset < bytes.length) { const n = writeSync(fd, bytes, offset, bytes.length - offset); check(n > 0, "short-write"); offset += n; }
}

export class KernelWriterFence {
  #fd = -1;
  #dir = -1;
  #path: string;
  #owner: ProcessIdentity;
  #witness!: WriterFenceWitness;
  #bytes!: Buffer;
  #fileToken!: string;
  #closed = false;
  #poisoned = false;

  static create(options: OpenOptions): KernelWriterFence {
    try { return new KernelWriterFence(options); } catch (e) { throw normalized(e); }
  }
  static reopen(options: OpenOptions & { witness: WriterFenceWitness }): KernelWriterFence {
    try {
      // An omitted/null witness must never fall through into exclusive creation.
      check(options.witness !== undefined && options.witness !== null, "reopen-witness-required");
      return new KernelWriterFence(options, clone(options.witness));
    } catch (e) { throw normalized(e); }
  }

  private constructor(options: OpenOptions, expected?: WriterFenceWitness) {
    const o = clone(options), binding = o.binding;
    check(process.platform === "linux" && isAbsolute(o.directory) && resolve(o.directory) === o.directory && o.directory !== sep, "absolute-canonical-linux-path-required");
    check(binding && keys(binding, ["journalPathSha256", "ledgerPathSha256", "accountBindingSha256"]) && Object.values(binding).every(x => typeof x === "string" && HASH.test(x)), "invalid-binding");
    if (expected) {
      check(keys(expected, ["schemaVersion", "kind", "directoryPathSha256", "parent", "directory", "file", "fenceId", "fenceSha256", "bindingSha256"]) &&
        expected.schemaVersion === 1 && expected.kind === "soak-writer-fence-witness.v1" && UUID.test(expected.fenceId) &&
        [expected.directoryPathSha256, expected.fenceSha256, expected.bindingSha256].every(x => typeof x === "string" && HASH.test(x)) &&
        [expected.parent, expected.directory, expected.file].every(x => x && keys(x, ["dev", "ino"]) && Object.values(x).every(v => typeof v === "string" && /^(0|[1-9][0-9]{0,19})$/.test(v))), "invalid-witness");
    }
    this.#path = o.directory; this.#owner = currentProcessIdentity();
    let parent = -1;
    try {
      parent = directoryFd(dirname(this.#path));
      const parentIdentity = physical(fstatSync(parent, { bigint: true }));
      const child = `/proc/self/fd/${parent}/${this.#path.split(sep).at(-1)!}`;
      if (!expected) mkdirSync(child, { mode: 0o700 });
      this.#dir = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const d = fstatSync(this.#dir, { bigint: true });
      check(d.isDirectory() && d.uid === BigInt(process.getuid!()) && (d.mode & 0o7777n) === 0o700n, "private-directory-required");
      const namedParent = directoryFd(dirname(this.#path));
      try { check(equal(physical(fstatSync(namedParent, { bigint: true })), parentIdentity), "parent-replaced-during-acquire"); }
      finally { closeSync(namedParent); }
      this.#fd = openSync(this.#name(), constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (expected ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
      const initial = this.#fileIdentity();
      // flock(2) attaches to the inherited open file description, retained by this process after helper exit.
      // No shell, inherited environment, unlock operation, --fcntl domain or long-lived helper.
      try { execFileSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", this.#fd], env: { LANG: "C", PATH: "/usr/bin:/bin" }, timeout: 5000, killSignal: "SIGKILL" }); }
      catch { fail("kernel-lock-busy-or-unavailable"); }
      check(equal(physical(this.#fileIdentity()), physical(initial)), "file-replaced-during-acquire");
      let record: FenceRecord;
      if (expected) {
        this.#bytes = boundedRead(this.#fd);
        record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(this.#bytes)) as FenceRecord;
        check(record && keys(record, ["schemaVersion", "kind", "fenceId", "binding"]) && record.schemaVersion === 1 && record.kind === "soak-writer-fence.v1" && UUID.test(record.fenceId) && equal(record.binding, binding), "fence-binding-or-encoding");
        check(this.#bytes.equals(Buffer.from(`${boundedCanonicalJson(record)}\n`)), "fence-binding-or-encoding");
      } else {
        record = { schemaVersion: 1, kind: "soak-writer-fence.v1", fenceId: randomUUID(), binding };
        this.#bytes = Buffer.from(`${boundedCanonicalJson(record)}\n`); writeComplete(this.#fd, this.#bytes);
      }
      this.#fileToken = token(this.#fileIdentity());
      this.#witness = { schemaVersion: 1, kind: "soak-writer-fence-witness.v1", directoryPathSha256: fileDigest(this.#path), parent: parentIdentity, directory: physical(d), file: physical(this.#fileIdentity()),
        fenceId: record.fenceId, fenceSha256: fileDigest(this.#bytes), bindingSha256: fileDigest(boundedCanonicalJson(binding)) };
      if (expected) check(equal(expected, this.#witness), "physical-or-content-witness-mismatch");
      fsyncSync(this.#fd); fsyncSync(this.#dir); fsyncSync(parent);
      this.assertCurrent();
    } catch (e) { this.close(); throw e; }
    finally { if (parent >= 0) closeSync(parent); }
  }

  #name(): string { return `/proc/self/fd/${this.#dir}/fence`; }
  #fileIdentity(): BigIntStats {
    const held = fstatSync(this.#fd, { bigint: true }), named = lstatSync(this.#name(), { bigint: true });
    check(held.isFile() && named.isFile() && equal(physical(held), physical(named)) && held.uid === BigInt(process.getuid!()) && held.nlink === 1n && (held.mode & 0o7777n) === 0o600n, "private-file-identity");
    return held;
  }
  witness(): WriterFenceWitness { this.assertCurrent(); return clone(this.#witness); }
  writer(): ProcessIdentity { this.assertCurrent(); return { ...this.#owner }; }
  assertCurrent(): void {
    try {
      check(!this.#closed && !this.#poisoned, "closed-or-poisoned");
      assertCurrentProcessIdentity(this.#owner);
      const parent = directoryFd(dirname(this.#path));
      try { check(equal(physical(fstatSync(parent, { bigint: true })), this.#witness.parent), "parent-replaced"); }
      finally { closeSync(parent); }
      const dir = directoryFd(this.#path);
      try {
        const held = fstatSync(this.#dir, { bigint: true }), named = fstatSync(dir, { bigint: true });
        check(equal(physical(named), this.#witness.directory) && equal(physical(held), this.#witness.directory) && held.uid === BigInt(process.getuid!()) && (held.mode & 0o7777n) === 0o700n, "directory-replaced-or-not-private");
      } finally { closeSync(dir); }
      check(token(this.#fileIdentity()) === this.#fileToken && boundedRead(this.#fd).equals(this.#bytes) && token(this.#fileIdentity()) === this.#fileToken, "fence-changed");
      const info = openSync(`/proc/self/fdinfo/${this.#fd}`, constants.O_RDONLY | constants.O_NOFOLLOW);
      let text: string; try { text = boundedRead(info).toString("utf8"); } finally { closeSync(info); }
      const flags = /^flags:\s+([0-7]+)$/m.exec(text);
      check(flags && (BigInt(`0o${flags[1]}`) & 0o2000000n) !== 0n, "descriptor-must-be-close-on-exec");
      check(/^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:\d+\s+0\s+EOF$/m.test(text), "kernel-lock-not-held");
      check(token(this.#fileIdentity()) === this.#fileToken, "fence-changed");
      assertCurrentProcessIdentity(this.#owner);
    } catch (e) { this.#poisoned = true; throw normalized(e); }
  }
  /**
   * Explicit child inheritance only: pass this descriptor in spawn's stdio array without changing CLOEXEC here.
   * The child's copy extends the kernel lock's lifetime until child exit; it does not make that child an owner.
   */
  descriptorForChild(): number { this.assertCurrent(); return this.#fd; }
  /** No pathname deletion, repair, metadata replacement or explicit unlock. Safe even after identity failure. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { if (this.#fd >= 0) closeSync(this.#fd); }
    finally { this.#fd = -1; if (this.#dir >= 0) closeSync(this.#dir); this.#dir = -1; }
  }
}
