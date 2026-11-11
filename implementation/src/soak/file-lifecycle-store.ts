/** Private durable lifecycle data. Existing owner locks ALWAYS refuse; stale-owner recovery is not implemented. */
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { basename, dirname, join as joinPath, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { boundedCanonicalJson } from "./contracts.ts";
import type { BudgetLedger } from "./ledger.ts";
import type { LedgerHead } from "./ledger-types.ts";
import type { LifecycleEvent, LifecycleSnapshot, LifecycleState, LifecycleStore, StateReceipt } from "./lifecycle.ts";
import { createLifecycleRecord, encodeLifecycleRecord, LIFECYCLE_RECORD_MAX_BYTES, verifyLifecycleRecord, type LifecyclePrefixView, type LifecycleRecord, type ReconstructedLifecycle } from "./lifecycle-record.ts";
import { assertCurrentProcessIdentity, currentProcessIdentity } from "./process-identity.ts";
import type { ProcessIdentity } from "./types.ts";
import { assertFiniteSession, type FiniteStorageSession } from "./finite-storage.ts";
import { fileFloor } from "./finite-storage-io.ts";
const FINITE_ACCESS = Symbol("finite-lifecycle-factory");

export interface StoreBinding { authorizationId: string; campaignId: string; stageId: string; manifestSha256: string }
export interface LifecycleWitness { receipt: StateReceipt; commitSha256: string }
export interface StoreLimits { ordinaryRecords: number; totalRecords: number; totalBytes: number; cleanupBytes: number }
export interface FileLifecycleStoreOptions {
  directory: string;
  binding: StoreBinding;
  ledger: BudgetLedger;
  minimumWitness?: LifecycleWitness;
  limits?: StoreLimits;
}
interface Head { schemaVersion: 1; kind: "soak-lifecycle-head.v1"; binding: StoreBinding; witness: LifecycleWitness | null }
interface Token { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint; uid: bigint; nlink: bigint }
const DEFAULT_LIMITS: StoreLimits = { ordinaryRecords: 250_000, totalRecords: 262_143, totalBytes: 2 * 1024 ** 3, cleanupBytes: 16 * 1024 ** 2 };
const ZERO: LedgerHead = { eventSeq: 0, eventSha256: null };
const errorCodes = new WeakMap<object, string>();
class StoreError extends Error { constructor(code: string) { super(`lifecycle store: ${code}`); errorCodes.set(this, code); } }
const fail = (code: string): never => { throw new StoreError(code); };
function safeError(error: unknown): StoreError {
  // No instanceof/prototype access or arbitrary property getter: verifier failures are untrusted values.
  try {
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      const known = errorCodes.get(error); if (known) return new StoreError(known);
      const d = Object.getOwnPropertyDescriptor(error, "code"), code = d && "value" in d ? d.value : undefined;
      if (typeof code === "string" && ["EEXIST", "ENOENT", "EIO", "ENOSPC", "EACCES", "EPERM", "ELOOP", "ENOTDIR"].includes(code)) return new StoreError(`storage-${code}`);
    }
  } catch { /* An arbitrary verifier may throw a proxy with throwing inspection traps. */ }
  return new StoreError("verification-or-storage-failed");
}
function parseBytes(bytes: Buffer): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return fail("invalid-json-or-utf8"); }
}
const check: (condition: unknown, code: string) => asserts condition = (v, code) => { if (!v) fail(code); };
const copy = <T>(x: T): T => JSON.parse(boundedCanonicalJson(x)) as T;
const same = (a: unknown, b: unknown): boolean => boundedCanonicalJson(a) === boundedCanonicalJson(b);
const sha = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const keys = (x: object, k: string[]) => same(Object.keys(x).sort(), k.sort());
const inode = (a: Token, b: Token) => a.dev === b.dev && a.ino === b.ino;
const token = (s: BigIntStats): Token => ({ dev: s.dev, ino: s.ino, size: s.size, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, mode: s.mode, uid: s.uid, nlink: s.nlink });
const equalToken = (a: Token, b: Token) => (Object.keys(a) as (keyof Token)[]).every(k => a[k] === b[k]);
const line = (x: unknown) => Buffer.from(`${boundedCanonicalJson(x)}\n`);
const witness = (x?: ReconstructedLifecycle): LifecycleWitness | null => x ? { receipt: x.record.receipt, commitSha256: x.record.commitSha256 } : null;
function validateWitness(x: LifecycleWitness) {
  check(x && keys(x, ["receipt", "commitSha256"]) && x.receipt && keys(x.receipt, ["revision", "sha256"]) &&
    Number.isSafeInteger(x.receipt.revision) && x.receipt.revision >= 0 && sha(x.receipt.sha256) && sha(x.commitSha256), "invalid-witness");
}
function validateBinding(x: StoreBinding) {
  check(x && keys(x, ["authorizationId", "campaignId", "stageId", "manifestSha256"]) && sha(x.manifestSha256) &&
    [x.authorizationId, x.campaignId, x.stageId].every(s => typeof s === "string" && s.length > 0 && s.length <= 256), "invalid-binding");
}
/** Walk every directory component with O_NOFOLLOW. Ancestors need not be private; the store itself must be. */
function directoryFd(path: string): number {
  let fd = openSync(sep, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of resolve(path).split(sep).filter(Boolean)) {
      const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd); fd = next;
    }
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function privateFile(fd: number, path: string): Token {
  const held = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
  check(held.isFile() && named.isFile() && held.dev === named.dev && held.ino === named.ino && held.nlink === 1n &&
    held.uid === BigInt(process.getuid!()) && (held.mode & 0o7777n) === 0o600n, "private-file-identity");
  return token(held);
}
function readExact(fd: number, size: number, position = 0): Buffer {
  const bytes = Buffer.alloc(size); let offset = 0;
  while (offset < size) { const n = readSync(fd, bytes, offset, size - offset, position + offset); check(n > 0, "short-read"); offset += n; }
  return bytes;
}
function writeComplete(fd: number, bytes: Buffer, owned?: () => void) {
  let offset = 0;
  while (offset < bytes.length) { owned?.(); const n = writeSync(fd, bytes, offset, bytes.length - offset); check(n > 0 && n <= bytes.length - offset, "short-write"); offset += n; }
}

export class FileLifecycleStore implements LifecycleStore {
  private readonly path: string;
  private readonly binding: StoreBinding;
  private readonly owner: ProcessIdentity;
  private readonly limits: StoreLimits;
  private readonly minimum?: LifecycleWitness;
  private readonly ledger: BudgetLedger;
  private parent = -1;
  private dir = -1;
  private log = -1;
  private lock = -1;
  private parentIdentity!: Token;
  private directoryIdentity!: Token;
  private logToken!: Token;
  private lockToken!: Token;
  private headToken!: Token;
  private lockBytes!: Buffer;
  private headBytes!: Buffer;
  private current?: ReconstructedLifecycle;
  private count = 0;
  private bytes = 0;
  private busy = false;
  private poisoned = false;
  private closed = false;
  private finite?: FiniteStorageSession;

  static create(options: FileLifecycleStoreOptions): FileLifecycleStore { try { return new FileLifecycleStore(options, true); } catch (error) { throw safeError(error); } }
  static reopen(options: FileLifecycleStoreOptions): FileLifecycleStore { try { return new FileLifecycleStore(options, false); } catch (error) { throw safeError(error); } }
  static openFinite(owner: FiniteStorageSession, ledger: BudgetLedger): FileLifecycleStore {
    assertFiniteSession(owner);
    try { return new FileLifecycleStore({ directory: owner.paths().lifecycle, binding: owner.binding(), ledger }, false, { key: FINITE_ACCESS, owner }); }
    catch (error) { owner.poison(); throw safeError(error); }
  }

  private constructor(o: FileLifecycleStoreOptions, create: boolean, access?: { key: typeof FINITE_ACCESS; owner: FiniteStorageSession }) {
    this.path = resolve(o.directory); this.binding = copy(o.binding); validateBinding(this.binding);
    this.owner = currentProcessIdentity(); this.ledger = o.ledger;
    if (access) { check(access.key === FINITE_ACCESS && !create, "invalid-finite-factory"); this.finite = access.owner; this.finite.register("lifecycle", this, this.path); this.finite.assertResource("ledger", this.ledger, false); }
    this.minimum = o.minimumWitness === undefined ? undefined : copy(o.minimumWitness); if (this.minimum) validateWitness(this.minimum);
    check(!create || !this.minimum, "new-store-cannot-satisfy-witness");
    this.limits = copy(o.limits ?? DEFAULT_LIMITS);
    const l = this.limits;
    check(keys(l, ["ordinaryRecords", "totalRecords", "totalBytes", "cleanupBytes"]) && Object.values(l).every(n => Number.isSafeInteger(n) && n > 0) &&
      l.ordinaryRecords < l.totalRecords && l.totalRecords <= DEFAULT_LIMITS.totalRecords && l.totalBytes <= DEFAULT_LIMITS.totalBytes && l.cleanupBytes < l.totalBytes, "invalid-limits");
    try {
      this.parent = directoryFd(dirname(this.path)); this.parentIdentity = token(fstatSync(this.parent, { bigint: true }));
      const child = `/proc/self/fd/${this.parent}/${basename(this.path)}`;
      if (create) mkdirSync(child, { mode: 0o700 });
      this.dir = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      this.directoryIdentity = token(fstatSync(this.dir, { bigint: true })); this.assertDirectory();
      // Opening never repairs missing history. Existing locks, including dead owners, always refuse in this slice.
      this.log = openSync(this.name("events.ndjson"), constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
      this.logToken = privateFile(this.log, this.name("events.ndjson"));
      check(this.logToken.size <= BigInt(l.totalBytes), "history-byte-limit");
      if (!create) this.readHead();
      if (!this.finite) {
        this.lock = openSync(this.name("owner.json"), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        this.lockBytes = line({ schemaVersion: 1, kind: "soak-lifecycle-owner.v1", writer: this.owner });
        writeComplete(this.lock, this.lockBytes); fsyncSync(this.lock); this.lockToken = privateFile(this.lock, this.name("owner.json"));
      }
      if (create) {
        this.sealedCurrent(); this.assertOwned(); this.assertLog(); fsyncSync(this.log);
        this.publishHead(undefined, true);
      } else {
        const next = this.replay(true);
        this.assertStable(); if (!this.finite) { fsyncSync(this.log); fsyncSync(this.lock); this.publishHead(next.current); }
        this.current = next.current; this.count = next.count; this.bytes = next.bytes;
      }
      if (!this.finite) { fsyncSync(this.dir); fsyncSync(this.parent); } this.assertStable();
    } catch (error) {
      // A failed initialization is never a reset. Release only our complete, still-matching lock, if known.
      try { this.close(); } catch { /* Preserve the original refusal; uncertain artifacts remain for inspection. */ }
      throw error;
    }
  }

  private name(name: string): string { return `/proc/self/fd/${this.dir}/${name}`; }
  private assertDirectory() {
    assertCurrentProcessIdentity(this.owner);
    const p = directoryFd(dirname(this.path)); let d = -1;
    try {
      check(inode(token(fstatSync(p, { bigint: true })), this.parentIdentity), "parent-replaced");
      d = openSync(`/proc/self/fd/${p}/${basename(this.path)}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const named = fstatSync(d, { bigint: true }), held = fstatSync(this.dir, { bigint: true });
      check(inode(token(named), this.directoryIdentity) && inode(token(held), this.directoryIdentity) && held.isDirectory() &&
        held.uid === BigInt(process.getuid!()) && (held.mode & 0o7777n) === 0o700n, "private-directory-identity");
    } finally { if (d >= 0) closeSync(d); closeSync(p); }
  }
  private assertOwned() {
    this.assertDirectory();
    if (this.finite) { this.finite.assertResource("lifecycle", this, false); this.finite.assertResource("ledger", this.ledger, false); return; }
    check(equalToken(privateFile(this.lock, this.name("owner.json")), this.lockToken) &&
      readExact(this.lock, Number(this.lockToken.size)).equals(this.lockBytes) &&
      equalToken(privateFile(this.lock, this.name("owner.json")), this.lockToken), "owner-lock-changed");
  }
  private assertLog() { check(equalToken(privateFile(this.log, this.name("events.ndjson")), this.logToken), "history-changed"); }
  private readHead(): Head {
    const fd = openSync(this.name("head.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const t = privateFile(fd, this.name("head.json")); check(t.size > 0n && t.size <= 4096n, "head-size-limit");
      const bytes = readExact(fd, Number(t.size));
      check(equalToken(privateFile(fd, this.name("head.json")), t), "head-changed-during-read");
      const h = parseBytes(bytes) as Head;
      check(h && keys(h, ["schemaVersion", "kind", "binding", "witness"]) && h.schemaVersion === 1 && h.kind === "soak-lifecycle-head.v1" &&
        same(h.binding, this.binding) && bytes.equals(line(h)), "head-binding-or-encoding");
      if (h.witness !== null) validateWitness(h.witness);
      if (this.headToken) check(equalToken(t, this.headToken) && bytes.equals(this.headBytes), "head-changed");
      else { this.headToken = t; this.headBytes = bytes; }
      return h;
    } finally { closeSync(fd); }
  }
  private assertStable() { this.assertOwned(); this.assertLog(); this.readHead(); }
  private bound(p: LifecyclePrefixView) {
    check(same(p.writer, this.owner), "ledger-owner-mismatch");
    const economic = p.projection.record, stage = p.projection.stages.find(s => s.stageId === this.binding.stageId);
    check(economic && economic.authorizationId === this.binding.authorizationId && economic.campaignId === this.binding.campaignId &&
      stage && stage.manifest.sha256 === this.binding.manifestSha256 && stage.origin.manifest.campaignId === this.binding.campaignId &&
      stage.origin.manifest.stageId === this.binding.stageId && stage.origin.manifest.budget.authorizationId === this.binding.authorizationId, "ledger-binding-mismatch");
  }
  private sealedCurrent(): LifecyclePrefixView {
    return this.ledger.withVerifiedReplay(c => { const first = c.at(ZERO); const p = c.at(first.head); this.bound(p); return p; });
  }
  private replay(recover: boolean): { current?: ReconstructedLifecycle; count: number; bytes: number } {
    this.assertStable(); const head = this.readHead();
    const size = Number(this.logToken.size); check(size <= this.limits.totalBytes, "history-byte-limit");
    return this.ledger.withVerifiedReplay(cursor => {
      let current: ReconstructedLifecycle | undefined, count = 0, offset = 0, pending = Buffer.alloc(0);
      let captured: LedgerHead | undefined, lastPrefix: LedgerHead | undefined;
      let headSeen = head.witness === null, minimumSeen = this.minimum === undefined;
      while (offset < size) {
        const chunk = readExact(this.log, Math.min(64 * 1024, size - offset), offset); offset += chunk.length;
        pending = Buffer.concat([pending, chunk]);
        for (;;) {
          const end = pending.indexOf(10); if (end < 0) break;
          check(end + 1 <= LIFECYCLE_RECORD_MAX_BYTES && ++count <= this.limits.totalRecords, "history-record-limit");
          const raw = pending.subarray(0, end + 1); pending = pending.subarray(end + 1);
          const r = parseBytes(raw) as LifecycleRecord, p = cursor.at(r.ledgerPrefix);
          captured ??= p.head; lastPrefix = p.projectionHead; this.bound(p);
          const before = current; current = verifyLifecycleRecord(r, p, current);
          if (before && !same(before.state.writer, current.state.writer)) this.finite?.verifyRecordedHandoff(current.record.event.evidenceSha256, before.state.writer, current.state.writer, current.record.receipt.revision);
          check(raw.equals(Buffer.from(encodeLifecycleRecord(current.record))), "noncanonical-record-bytes");
          if (head.witness && current.record.receipt.revision === head.witness.receipt.revision) { check(same(witness(current), head.witness), "head-history-conflict"); headSeen = true; }
          if (this.minimum && current.record.receipt.revision === this.minimum.receipt.revision) { check(same(witness(current), this.minimum), "minimum-witness-conflict"); minimumSeen = true; }
        }
        check(pending.length < LIFECYCLE_RECORD_MAX_BYTES, "history-line-limit");
      }
      check(pending.length === 0, "torn-history-tail");
      if (!captured) captured = cursor.at(ZERO).head;
      if (!lastPrefix || !same(lastPrefix, captured)) this.bound(cursor.at(captured));
      check(headSeen && minimumSeen, "missing-head-or-minimum-witness");
      check(recover || same(witness(current), head.witness), "unpublished-history-suffix");
      // Return plain JSON, never publish a provisional replay value or retain cursor references.
      return { ...(current ? { current } : {}), count, bytes: size };
    });
  }
  private publishHead(next?: ReconstructedLifecycle, initial = false) {
    this.finite?.assertHeadWrite("lifecycle", this);
    const bytes = line({ schemaVersion: 1, kind: "soak-lifecycle-head.v1", binding: this.binding, witness: witness(next) } satisfies Head);
    const temporary = this.name(`head.${randomUUID()}.tmp`);
    const fd = openSync(temporary, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let renamed = false;
    try {
      writeComplete(fd, bytes, () => this.finite?.assertHeadWrite("lifecycle", this)); this.finite?.assertHeadWrite("lifecycle", this); fsyncSync(fd); const expected = privateFile(fd, temporary);
      this.assertOwned(); if (!initial) this.readHead();
      if (initial) {
        // Directory was created exclusively. Refuse unexpected head creation before rename.
        try { lstatSync(this.name("head.json")); fail("unexpected-initial-head"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      this.finite?.assertHeadWrite("lifecycle", this); renameSync(temporary, this.name("head.json")); renamed = true; this.finite?.assertHeadWrite("lifecycle", this); fsyncSync(this.dir);
      const actual = privateFile(fd, this.name("head.json"));
      check(inode(actual, expected) && actual.size === BigInt(bytes.length) && readExact(fd, bytes.length).equals(bytes), "published-head-changed");
      this.assertOwned(); this.headToken = actual; this.headBytes = bytes;
    } finally {
      closeSync(fd);
      // Never erase an uncertain/replaced temporary pathname after failure. Explicit inspection is required.
      if (!renamed) this.poisoned = true;
    }
  }
  private enter() { check(!this.closed && !this.poisoned && !this.busy, "closed-poisoned-or-reentrant"); this.busy = true; }
  private verifiedRead(): LifecycleSnapshot | null {
    this.enter();
    try {
      const result = this.replay(false); this.assertStable();
      this.current = result.current; this.count = result.count; this.bytes = result.bytes;
      return result.current ? copy({ receipt: result.current.record.receipt, state: result.current.record.control }) : null;
    } catch (error) { this.poisoned = true; this.finite?.poison(); throw safeError(error); }
    finally { this.busy = false; }
  }
  async load(): Promise<LifecycleSnapshot | null> { return this.verifiedRead(); }
  /** Exact synchronous replay for finite dispatch. No relaxed/cached load path. */
  verifiedCurrent(owner: FiniteStorageSession): LifecycleSnapshot | null {
    check(owner === this.finite, "finite-owner-mismatch"); owner.assertResource("lifecycle", this, false);
    return this.verifiedRead();
  }
  /** Callback-free seal AFTER all evidence adapters have returned. Compare full control and its full-state receipt. */
  assertCurrent(owner: FiniteStorageSession, expected: LifecycleSnapshot): void {
    check(owner === this.finite, "finite-owner-mismatch"); owner.assertResource("lifecycle", this, false); this.enter();
    try {
      this.assertStable();
      check(this.current && same(expected, { receipt: this.current.record.receipt, state: this.current.record.control }), "dispatch-state-changed");
    } finally { this.busy = false; }
  }
  async append(expected: StateReceipt | null, event: LifecycleEvent, next: LifecycleState): Promise<StateReceipt> {
    this.finite?.assertResource("lifecycle", this, true);
    this.enter(); let mutating = false;
    try {
      const input = copy({ expected, event, next });
      try { this.assertStable(); } catch (error) { this.poisoned = true; throw safeError(error); }
      check(same(input.expected, this.current?.record.receipt ?? null), "full-receipt-cas");
      const sealed = this.ledger.withVerifiedReplay(cursor => {
        const first = cursor.at(ZERO), p = cursor.at(first.head); this.bound(p);
        check(same(input.next.writer, this.owner), "append-writer-mismatch");
        const record = createLifecycleRecord({ event: input.event, control: input.next, ledgerPrefix: p.projectionHead }, p, this.current);
        if (this.current && !same(this.current.state.writer, record.state.writer)) this.finite?.verifyRecordedHandoff(record.record.event.evidenceSha256, this.current.state.writer, record.state.writer, record.record.receipt.revision);
        return record;
      });
      const bytes = Buffer.from(encodeLifecycleRecord(sealed.record)), ordinary = ["preflight", "observe"].includes(sealed.state.phase);
      const l = this.limits;
      check(this.count + 1 <= (ordinary ? l.ordinaryRecords : l.totalRecords) && this.bytes + bytes.length <= l.totalBytes - (ordinary ? l.cleanupBytes : 0), "capacity-exhausted");
      // Replay's seal has returned. There are no awaits or user callbacks through publication.
      try { this.assertStable(); } catch (error) { this.poisoned = true; throw safeError(error); }
      mutating = true; writeComplete(this.log, bytes, () => this.finite?.assertResource("lifecycle", this, true)); this.finite?.assertResource("lifecycle", this, true); fsyncSync(this.log);
      const after = privateFile(this.log, this.name("events.ndjson"));
      check(inode(after, this.logToken) && after.size === BigInt(this.bytes + bytes.length) && readExact(this.log, bytes.length, this.bytes).equals(bytes), "appended-history-changed");
      this.publishHead(sealed); this.assertOwned();
      check(equalToken(privateFile(this.log, this.name("events.ndjson")), after), "history-changed-during-publication"); this.readHead();
      this.logToken = after; this.current = sealed; this.count++; this.bytes += bytes.length;
      return copy(sealed.record.receipt);
    } catch (error) { if (mutating || this.poisoned) { this.poisoned = true; this.finite?.poison(); } throw safeError(error); }
    finally { this.busy = false; }
  }
  capacity(): { records: number; bytes: number; ordinaryRecordsRemaining: number; ordinaryBytesRemaining: number; limits: StoreLimits } {
    this.enter();
    try { this.assertStable(); return { records: this.count, bytes: this.bytes, ordinaryRecordsRemaining: Math.max(0, this.limits.ordinaryRecords - this.count), ordinaryBytesRemaining: Math.max(0, this.limits.totalBytes - this.limits.cleanupBytes - this.bytes), limits: copy(this.limits) }; }
    catch (error) { this.poisoned = true; this.finite?.poison(); throw safeError(error); }
    finally { this.busy = false; }
  }
  close(): void {
    if (this.closed) return;
    this.finite?.childClosed("lifecycle", this); check(this.finite || !this.busy, "reentrant-close"); this.closed = true;
    let error: unknown;
    try { if (!this.finite && this.lock >= 0 && this.lockToken) { this.assertOwned(); unlinkSync(this.name("owner.json")); fsyncSync(this.dir); } }
    catch (e) { error = e; }
    for (const fd of [this.lock, this.log, this.dir, this.parent]) if (fd >= 0) { try { closeSync(fd); } catch (e) { error ??= e; } }
    this.finite?.childClosed("lifecycle", this);
    if (error) throw safeError(error);
  }
  finiteSnapshot(owner: FiniteStorageSession) {
    check(owner === this.finite && !this.closed && !this.poisoned, "finite-owner-mismatch"); owner.assertResource("lifecycle", this, false);
    const next = this.replay(owner.isOpening()), floor = fileFloor(joinPath(this.path, "events.ndjson"), this.limits.totalBytes);
    check(floor.bytes === next.bytes, "history-changed-after-replay"); owner.assertResource("lifecycle", this, false);
    return { floor, witness: witness(next.current), writer: next.current?.state.writer ?? null };
  }
  finitePromote(owner: FiniteStorageSession): void {
    check(owner === this.finite, "finite-owner-mismatch"); owner.assertPromotion("lifecycle", this); this.publishHead(this.current);
  }
}
