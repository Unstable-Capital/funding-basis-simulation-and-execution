/** Shared ownership of an existing finite stage. This grants storage authority, never trading authority. */
import { constants as C, closeSync, fstatSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Journal } from "../state/journal.ts";
import { BudgetLedger, type LedgerReplayOptions } from "./ledger.ts";
import { FileLifecycleStore, type StoreBinding, type LifecycleWitness } from "./file-lifecycle-store.ts";
import { KernelWriterFence, type WriterFenceWitness } from "./writer-fence.ts";
import type { ProcessIdentity } from "./types.ts";
import type { HandoffEvidence } from "./lifecycle.ts";
import type { LedgerHead } from "./ledger-types.ts";
import { byteHash, canonicalDirectory, checkedFile, directoryFd, equal, fileFloor, finiteCheck as check, finiteError, jsonLine, lastRecord, makePrivateDirectory, physical, publishJson, readExactFile, readExactFileWithIdentity, writeComplete, type FileFloor } from "./finite-storage-io.ts";

type Resource = "journal" | "ledger" | "lifecycle";
export interface FiniteStoragePaths { journal: string; ledger: string; lifecycle: string }
export interface FiniteAccountBinding { registryPath: string; registrySha256: string; dataDir: string; evmAccount: string }
export interface FiniteStorageOptions {
  paths: FiniteStoragePaths; binding: StoreBinding; account: FiniteAccountBinding;
  adapters: LedgerReplayOptions & { verifyJournalAnchor: NonNullable<LedgerReplayOptions["verifyJournalAnchor"]> };
}
interface Histories {
  journal: { floor: FileFloor; seq: number };
  ledger: { floor: FileFloor; head: LedgerHead };
  lifecycle: { floor: FileFloor; witness: LifecycleWitness | null; writer: ProcessIdentity | null };
}
interface Enrollment {
  schemaVersion: 1; kind: "finite-storage-enrollment.v1"; paths: FiniteStoragePaths; binding: StoreBinding;
  account: FiniteAccountBinding; fence: WriterFenceWitness; baseline: Histories;
  locations: { directories: { path: string; dev: string; ino: string }[]; files: { path: string; dev: string; ino: string; sha256: string }[] };
}
interface Acquisition {
  schemaVersion: 1; kind: "finite-storage-acquisition.v1"; seq: number; previousSha256: string | null;
  enrollmentSha256: string; writer: ProcessIdentity; histories: Histories; sha256: string;
}
export interface FiniteStorageWitness {
  schemaVersion: 1; kind: "finite-storage-witness.v1"; fence: WriterFenceWitness; enrollmentSha256: string;
  minimumAcquisition: { seq: number; sha256: string }; histories: Histories;
  enrollmentFile: { dev: string; ino: string }; acquisitionFile: { dev: string; ino: string };
}
type Pin = { path: string; bytes: Buffer; dev: string; ino: string; privateMode: boolean };
const KEY = Symbol("finite-storage-construction"), branded = new WeakSet<object>();
const HISTORY_BYTES = 64 << 20, STORE_BYTES = 2 * 1024 ** 3, CHAIN_BYTES = 8 << 20, MAX_EPOCHS = 2048;
const copy = <T>(x: T): T => JSON.parse(jsonLine(x).toString("utf8")) as T;
const hash = (x: unknown) => byteHash(jsonLine(x));
const sha = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const canonical = (path: string) => check(typeof path === "string" && isAbsolute(path) && resolve(path) === path && path !== sep, "canonical-path-required");
function parse<T>(bytes: Buffer): T {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
  check(bytes.equals(jsonLine(value)), "noncanonical-metadata"); return value;
}
function privateDirectory(path: string) {
  canonicalDirectory(path); const s = lstatSync(path, { bigint: true });
  check(s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o700n, "private-directory-required"); return physical(s);
}
function validWriter(p: ProcessIdentity) {
  check(p && Number.isSafeInteger(p.pid) && p.pid > 0 && /^(0|[1-9][0-9]*)$/.test(p.startIdentity) &&
    /^[a-f0-9-]{36}$/.test(p.bootId) && /^[a-f0-9-]{36}$/.test(p.processRunId), "invalid-writer");
}
export function assertFiniteSession(value: unknown): asserts value is FiniteStorageSession {
  check(typeof value === "object" && value !== null && branded.has(value), "invalid-session-capability");
}

export class FiniteStorageSession {
  #options: Omit<FiniteStorageOptions, "adapters">;
  #phase: "opening" | "promoting" | "active" | "closing" | "closed" = "opening";
  #poisoned = false;
  #fence!: KernelWriterFence;
  #writer!: ProcessIdentity;
  #resources = new Map<Resource, { value: { close(): void }; path: string }>();
  #files = new Map<Resource, FileFloor>();
  #dirs = new Map<string, { dev: string; ino: string }>();
  #pins: Pin[] = [];
  #enrollment!: Enrollment;
  #enrollmentHash!: string;
  #enrollmentFile!: { dev: string; ino: string };
  #epochs: Acquisition[] = [];
  #chainPin?: Pin;
  #journalHead?: { seq: number; bytes: number; sha256: string };
  #journalHeadPin?: Pin;
  #journal!: Journal;
  #ledger!: BudgetLedger;
  #store!: FileLifecycleStore;

  static enroll(options: FiniteStorageOptions): FiniteStorageSession { try { return new FiniteStorageSession(KEY, options); } catch (e) { throw finiteError(e); } }
  static reopen(options: FiniteStorageOptions & { witness: FiniteStorageWitness }): FiniteStorageSession {
    try {
      check(options.witness !== undefined && options.witness !== null, "reopen-witness-required");
      return new FiniteStorageSession(KEY, options, copy(options.witness));
    } catch (e) { throw finiteError(e); }
  }
  private constructor(key: symbol, options: FiniteStorageOptions, retained?: FiniteStorageWitness) {
    check(key === KEY, "private-constructor");
    this.#options = copy({ paths: options.paths, binding: options.binding, account: options.account });
    const { paths: p, account: a, binding: b } = this.#options;
    for (const path of [p.journal, p.ledger, p.lifecycle, a.registryPath, a.dataDir]) canonical(path);
    check(sha(a.registrySha256) && /^0x[a-fA-F0-9]{40}$/.test(a.evmAccount) && sha(b.manifestSha256) &&
      [b.authorizationId, b.campaignId, b.stageId].every(x => typeof x === "string" && x.length > 0 && x.length <= 256) &&
      typeof options.adapters.verifyJournalAnchor === "function", "invalid-binding");
    check(Object.values(p).every(path => path.startsWith(a.dataDir + sep)) &&
      new Set([p.journal, p.ledger, p.lifecycle]).size === 3 && ![p.journal, p.ledger].some(path => path.startsWith(p.lifecycle + sep)), "overlapping-or-outside-paths");
    check(basename(a.registryPath).toLowerCase() === a.evmAccount.toLowerCase() + ".json", "registry-wallet-mismatch");
    canonicalDirectory(a.dataDir); this.#dirs.set(a.dataDir, physical(lstatSync(a.dataDir, { bigint: true })));
    const registry = this.#pin(a.registryPath, 16 << 10, false);
    check(byteHash(registry.bytes) === a.registrySha256, "registry-digest-mismatch");
    const metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(registry.bytes));
    check(metadata.dataDir === a.dataDir && Number.isFinite(Date.parse(metadata.boundAt)), "registry-data-directory-mismatch");
    this.#pins.push(registry);
    branded.add(this);
    try {
      const fenceBinding = { journalPathSha256: byteHash(p.journal), ledgerPathSha256: byteHash(p.ledger), accountBindingSha256: a.registrySha256 };
      this.#fence = retained ? KernelWriterFence.reopen({ directory: p.journal + ".lock", binding: fenceBinding, witness: retained.fence }) : KernelWriterFence.create({ directory: p.journal + ".lock", binding: fenceBinding });
      this.#writer = this.#fence.writer();
      this.#dirs.set(p.lifecycle, privateDirectory(p.lifecycle));
      for (const path of [dirname(p.journal), dirname(p.ledger), dirname(p.lifecycle), dirname(a.registryPath)]) {
        canonicalDirectory(path); this.#dirs.set(path, physical(lstatSync(path, { bigint: true })));
      }
      for (const [kind, path, limit] of this.#historyPaths()) this.#files.set(kind, fileFloor(path, limit));
      check(new Set([...this.#files.values()].map(x => `${x.dev}:${x.ino}`)).size === 3, "aliased-histories");
      // Require existing private head files, even if their complete suffixes will be recovered later.
      for (const path of [p.ledger + ".head", join(p.lifecycle, "head.json")]) readExactFile(path, 4096);
      const marker = { schemaVersion: 1, kind: "finite-storage-barrier.v1", fence: this.#fence.witness(), binding: b, paths: p, accountSha256: a.registrySha256 };
      for (const path of [p.ledger + ".lock", join(p.lifecycle, "owner.json")]) {
        const identity = retained ? privateDirectory(path) : makePrivateDirectory(path, () => this.#baseAssert());
        this.#dirs.set(path, identity);
        if (!retained) publishJson(path, "barrier.json", marker, true, () => this.#baseAssert());
        const pin = this.#pin(join(path, "barrier.json"), 16 << 10);
        check(equal(parse(pin.bytes), marker), "barrier-mismatch"); this.#pins.push(pin);
        this.#syncDirectory(dirname(path));
      }
      if (retained) {
        check(retained.schemaVersion === 1 && retained.kind === "finite-storage-witness.v1" && sha(retained.enrollmentSha256), "invalid-retained-witness");
        const pin = this.#pin(this.#name("enrollment.json"), 32 << 10);
        check(byteHash(pin.bytes) === retained.enrollmentSha256, "enrollment-witness-mismatch");
        this.#enrollmentFile = { dev: pin.dev, ino: pin.ino };
        check(equal(this.#enrollmentFile, retained.enrollmentFile), "enrollment-file-replaced");
        this.#enrollment = parse<Enrollment>(pin.bytes); this.#enrollmentHash = byteHash(pin.bytes);
        check(this.#enrollment.schemaVersion === 1 && this.#enrollment.kind === "finite-storage-enrollment.v1" &&
          equal(this.#enrollment.paths, p) && equal(this.#enrollment.account, a) && equal(this.#enrollment.binding, b) && equal(this.#enrollment.fence, retained.fence), "enrollment-binding-mismatch");
        check(equal(this.#locations(), this.#enrollment.locations), "enrolled-locations-replaced"); this.#pins.push(pin);
        this.#readChain(retained);
        this.#verifyFloors(this.#enrollment.baseline); this.#verifyFloors(this.#epochs.at(-1)!.histories); this.#verifyFloors(retained.histories);
      }
      this.#journal = Journal.openFinite(this);
      const adapters: LedgerReplayOptions = {};
      for (const name of ["readArtifact", "verifyProof", "verifyCost", "verifyJournalIntent", "verifyJournalAnchor"] as const) {
        const fn = options.adapters[name];
        if (fn) Object.assign(adapters, { [name]: (...args: unknown[]) => {
          this.#baseAssert(); const before = this.#journal.finiteSnapshot(this);
          try { const result = Reflect.apply(fn, undefined, args); this.#baseAssert(); check(equal(before, this.#journal.finiteSnapshot(this)), "journal-changed-during-callback"); return result; }
          catch (error) { this.#poisoned = true; throw finiteError(error); }
        } });
      }
      this.#ledger = BudgetLedger.openFinite(this, this.#journal, adapters);
      this.#store = FileLifecycleStore.openFinite(this, this.#ledger);
      const histories = this.#snapshot();
      check(histories.lifecycle.witness !== null && histories.lifecycle.writer !== null, "prepared-lifecycle-required");
      if (retained) this.#verifySemanticFloor(histories, retained.histories);
      else {
        this.#enrollment = { schemaVersion: 1, kind: "finite-storage-enrollment.v1", paths: p, binding: b, account: a, fence: this.#fence.witness(), baseline: histories, locations: this.#locations() };
        this.#enrollmentHash = hash(this.#enrollment);
      }
      // All callbacks and all three histories have sealed. No writable repair happened before this boundary.
      this.#verifyExact(histories); this.#baseAssert();
      for (const [, path, limit] of this.#historyPaths()) {
        const { fd } = checkedFile(path, limit); try { this.#baseAssert(); fsyncSync(fd); this.#baseAssert(); } finally { closeSync(fd); }
      }
      if (!retained) {
        publishJson(p.journal + ".lock", "enrollment.json", this.#enrollment, true, () => this.#baseAssert());
        const pin = this.#pin(this.#name("enrollment.json"), 32 << 10);
        this.#enrollmentFile = { dev: pin.dev, ino: pin.ino }; this.#pins.push(pin);
      }
      this.#appendAcquisition(histories, !retained);
      this.#phase = "promoting";
      this.publishJournalHead(this.#journal, { seq: histories.journal.seq, bytes: histories.journal.floor.bytes, sha256: histories.journal.floor.sha256 });
      this.#ledger.finitePromote(this); this.#store.finitePromote(this);
      this.#verifyExact(histories); check(equal(this.#snapshot(), histories), "history-changed-during-promotion"); this.#baseAssert(); this.#phase = "active";
    } catch (error) { this.#poisoned = true; try { this.close(); } catch { /* Preserve refusal and uncertain files. */ } throw error; }
  }

  #name(name: string) { return join(this.#options.paths.journal + ".lock", name); }
  #locations(): Enrollment["locations"] {
    return { directories: [...this.#dirs].map(([path, id]) => ({ path, ...id })).sort((a, b) => a.path.localeCompare(b.path)),
      files: this.#pins.map(pin => ({ path: pin.path, dev: pin.dev, ino: pin.ino, sha256: byteHash(pin.bytes) })).sort((a, b) => a.path.localeCompare(b.path)) };
  }
  #historyPaths(): [Resource, string, number][] {
    const p = this.#options.paths; return [["journal", p.journal, HISTORY_BYTES], ["ledger", p.ledger, HISTORY_BYTES], ["lifecycle", join(p.lifecycle, "events.ndjson"), STORE_BYTES]];
  }
  #pin(path: string, maximum: number, privateMode = true): Pin {
    const { bytes, identity } = readExactFileWithIdentity(path, maximum, privateMode);
    const named = lstatSync(path, { bigint: true });
    check(String(named.dev) === identity.dev && String(named.ino) === identity.ino, "metadata-replaced");
    return { path, bytes, ...identity, privateMode };
  }
  #verifyPin(pin: Pin) {
    const actual = this.#pin(pin.path, pin.bytes.length, pin.privateMode);
    check(actual.dev === pin.dev && actual.ino === pin.ino && actual.bytes.equals(pin.bytes), "retained-metadata-changed");
  }
  #baseAssert() {
    try {
      check(!this.#poisoned && this.#phase !== "closing" && this.#phase !== "closed", "closed-or-poisoned-session");
      this.#fence.assertCurrent();
      for (const [path, id] of this.#dirs) {
        canonicalDirectory(path); const s = lstatSync(path, { bigint: true });
        check(String(s.dev) === id.dev && String(s.ino) === id.ino, "directory-replaced");
        if ([this.#options.paths.lifecycle, this.#options.paths.ledger + ".lock", join(this.#options.paths.lifecycle, "owner.json")].includes(path)) check(s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o700n, "directory-mode-changed");
      }
      for (const pin of this.#pins) this.#verifyPin(pin);
      if (this.#chainPin) this.#verifyPin(this.#chainPin);
      if (this.#journalHeadPin) this.#verifyPin(this.#journalHeadPin);
      for (const [kind, path, limit] of this.#historyPaths()) {
        const expected = this.#files.get(kind); if (!expected) continue;
        const { fd, stat } = checkedFile(path, limit); closeSync(fd);
        check(String(stat.dev) === expected.dev && String(stat.ino) === expected.ino, "history-replaced");
      }
    } catch (e) { this.#poisoned = true; throw finiteError(e); }
  }
  #syncDirectory(path: string) {
    this.#baseAssert(); const fd = openSync(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); } this.#baseAssert();
  }
  #verifyFloors(histories: Histories) {
    for (const [kind, path, limit] of this.#historyPaths()) fileFloor(path, limit, histories[kind].floor);
    this.#verifyAssociations(histories);
  }
  #verifyAssociations(h: Histories) {
    const p = this.#options.paths;
    const j = lastRecord(p.journal, h.journal.floor.bytes, 1 << 20), l = lastRecord(p.ledger, h.ledger.floor.bytes, 1 << 20), s = lastRecord(join(p.lifecycle, "events.ndjson"), h.lifecycle.floor.bytes, 8192);
    check((j?.seq ?? 0) === h.journal.seq && equal(h.ledger.head, { eventSeq: l?.eventSeq ?? 0, eventSha256: l?.eventSha256 ?? null }) &&
      equal(h.lifecycle.witness, s ? { receipt: s.receipt, commitSha256: s.commitSha256 } : null) && equal(h.lifecycle.writer, s?.control?.writer ?? null), "witness-record-association-mismatch");
  }
  #verifyExact(histories: Histories) {
    for (const [kind, path, limit] of this.#historyPaths()) check(equal(fileFloor(path, limit), histories[kind].floor), "history-changed-after-replay");
  }
  #verifySemanticFloor(current: Histories, floor: Histories) {
    check(current.journal.seq >= floor.journal.seq && current.ledger.head.eventSeq >= floor.ledger.head.eventSeq &&
      (current.lifecycle.witness?.receipt.revision ?? -1) >= (floor.lifecycle.witness?.receipt.revision ?? -1), "history-below-retained-floor");
  }
  #snapshot(): Histories {
    this.#baseAssert();
    const journal = this.#journal.finiteSnapshot(this), ledger = this.#ledger.finiteSnapshot(this), lifecycle = this.#store.finiteSnapshot(this);
    check(ledger.identity?.evmAccount.toLowerCase() === this.#options.account.evmAccount.toLowerCase(), "ledger-wallet-mismatch");
    const histories = { journal, ledger: { floor: ledger.floor, head: ledger.head }, lifecycle };
    // A later verifier cannot invalidate an earlier result unnoticed.
    this.#verifyExact(histories); this.#baseAssert(); return copy(histories);
  }
  #readChain(retained: FiniteStorageWitness) {
    const pin = this.#pin(this.#name("acquisitions.ndjson"), CHAIN_BYTES), raw = pin.bytes;
    check(equal({ dev: pin.dev, ino: pin.ino }, retained.acquisitionFile), "acquisition-file-replaced");
    check(raw.length > 0 && raw.at(-1) === 10, "torn-acquisition-chain");
    for (const line of new TextDecoder("utf-8", { fatal: true }).decode(raw).slice(0, -1).split("\n")) {
      check(this.#epochs.length < MAX_EPOCHS && Buffer.byteLength(line) <= 16 << 10, "acquisition-chain-capacity");
      const record = parse<Acquisition>(Buffer.from(line + "\n")), { sha256, ...body } = record;
      check(record.schemaVersion === 1 && record.kind === "finite-storage-acquisition.v1" && record.seq === this.#epochs.length + 1 &&
        record.previousSha256 === (this.#epochs.at(-1)?.sha256 ?? null) && record.enrollmentSha256 === this.#enrollmentHash && hash(body) === sha256, "invalid-acquisition-chain");
      validWriter(record.writer); this.#verifyAssociations(record.histories); this.#verifySemanticFloor(record.histories, this.#epochs.at(-1)?.histories ?? this.#enrollment.baseline);
      this.#epochs.push(record);
    }
    const min = retained.minimumAcquisition;
    check(min && Number.isSafeInteger(min.seq) && min.seq > 0 && this.#epochs[min.seq - 1]?.sha256 === min.sha256, "missing-acquisition-witness");
    this.#chainPin = pin;
  }
  #appendAcquisition(histories: Histories, initial: boolean) {
    check(this.#epochs.length < MAX_EPOCHS, "acquisition-chain-capacity"); this.#baseAssert();
    const body = { schemaVersion: 1 as const, kind: "finite-storage-acquisition.v1" as const, seq: this.#epochs.length + 1,
      previousSha256: this.#epochs.at(-1)?.sha256 ?? null, enrollmentSha256: this.#enrollmentHash, writer: this.writer(), histories };
    const record = { ...body, sha256: hash(body) }, bytes = jsonLine(record);
    const previous = this.#chainPin;
    check((previous?.bytes.length ?? 0) + bytes.length <= CHAIN_BYTES, "acquisition-chain-capacity");
    const dir = directoryFd(this.#options.paths.journal + ".lock"); let fd = -1;
    try {
      this.#baseAssert(); check(equal(physical(fstatSync(dir, { bigint: true })), this.#fence.witness().directory), "acquisition-directory-changed");
      fd = openSync(`/proc/self/fd/${dir}/acquisitions.ndjson`, C.O_WRONLY | C.O_APPEND | C.O_NOFOLLOW | (initial ? C.O_CREAT | C.O_EXCL : 0), 0o600);
      if (previous) check(equal(physical(fstatSync(fd, { bigint: true })), { dev: previous.dev, ino: previous.ino }), "acquisition-file-replaced");
      // No callbacks are possible here. The old exact pin is intentionally suspended for this one append.
      this.#chainPin = undefined;
      writeComplete(fd, bytes, () => this.#baseAssert());
      const pin = this.#pin(this.#name("acquisitions.ndjson"), CHAIN_BYTES);
      check(pin.bytes.equals(Buffer.concat([previous?.bytes ?? Buffer.alloc(0), bytes])) && equal(physical(fstatSync(fd, { bigint: true })), { dev: pin.dev, ino: pin.ino }), "acquisition-write-changed");
      this.#chainPin = pin; this.#epochs.push(record); this.#syncDirectory(this.#options.paths.journal + ".lock");
    } finally { try { if (fd >= 0) closeSync(fd); } finally { closeSync(dir); } }
  }

  paths(): FiniteStoragePaths { return copy(this.#options.paths); }
  binding(): StoreBinding { return copy(this.#options.binding); }
  writer(): ProcessIdentity { this.#baseAssert(); return copy(this.#writer); }
  isOpening(): boolean { return this.#phase === "opening"; }
  poison(): void { this.#poisoned = true; }
  register(kind: Resource, value: { close(): void }, path: string): void {
    this.#baseAssert(); check(this.#phase === "opening" && !this.#resources.has(kind) && path === this.#options.paths[kind], "duplicate-or-mismatched-resource");
    this.#resources.set(kind, { value, path });
  }
  assertResource(kind: Resource, value: object, write: boolean): void {
    this.#baseAssert();
    try { check(this.#resources.get(kind)?.value === value && (!write || this.#phase === "active"), "resource-authority-unavailable"); }
    catch (e) { this.#poisoned = true; throw e; }
  }
  assertResourceFd(kind: Resource, value: object, fd: number): void {
    this.assertResource(kind, value, true); const expected = this.#files.get(kind)!;
    try { check(equal(physical(fstatSync(fd, { bigint: true })), { dev: expected.dev, ino: expected.ino }), "resource-descriptor-replaced"); }
    catch (e) { this.#poisoned = true; throw e; }
  }
  assertHeadWrite(kind: Resource, value: object): void {
    this.assertResource(kind, value, false); check(this.#phase === "active" || this.#phase === "promoting", "head-publication-before-seal");
  }
  assertPromotion(kind: Resource, value: object): void { this.assertResource(kind, value, false); check(this.#phase === "promoting", "invalid-promotion-phase"); }
  childClosed(kind: Resource, value: object): void { if (this.#resources.get(kind)?.value === value) this.#poisoned = true; }
  validateJournalHead(value: object, raw: Buffer, seq: number): void {
    this.assertResource("journal", value, false);
    if (!this.#enrollment) return; // First enrollment creates a head only after the complete cross-file seal.
    const pin = this.#pin(this.#name("journal-head.json"), 4096), head = parse<{ seq: number; bytes: number; sha256: string }>(pin.bytes);
    check(Number.isSafeInteger(head.bytes) && head.bytes >= 0 && head.bytes <= raw.length && Number.isSafeInteger(head.seq) && head.seq >= 0 && head.seq <= seq &&
      (head.bytes === 0 || raw[head.bytes - 1] === 10) && byteHash(raw.subarray(0, head.bytes)) === head.sha256 &&
      raw.subarray(0, head.bytes).reduce((n, x) => n + (x === 10 ? 1 : 0), 0) === head.seq, "journal-head-prefix-mismatch");
    this.#journalHead = head; this.#journalHeadPin = pin;
  }
  publishJournalHead(value: object, head: { seq: number; bytes: number; sha256: string }): void {
    this.assertHeadWrite("journal", value);
    try {
      this.#journalHeadPin = undefined; // No external callback occurs between this guarded publication and its new pin.
      publishJson(this.#options.paths.journal + ".lock", "journal-head.json", head, this.#journalHead === undefined, () => this.assertHeadWrite("journal", value));
      this.#journalHead = copy(head); this.#journalHeadPin = this.#pin(this.#name("journal-head.json"), 4096);
    } catch (e) { this.#poisoned = true; throw e; }
  }
  verifyRecordedHandoff(evidenceSha256: string | null, previous: ProcessIdentity, next: ProcessIdentity, revision: number): void {
    this.#baseAssert();
    if (!this.#enrollment || revision <= (this.#enrollment.baseline.lifecycle.witness?.receipt.revision ?? -1)) return;
    const e = this.#epochs.find(x => x.sha256 === evidenceSha256);
    check(e && equal(e.writer, next) && equal(e.histories.lifecycle.writer, previous) &&
      revision === (e.histories.lifecycle.witness?.receipt.revision ?? -1) + 1, "unauthenticated-recorded-handoff");
  }
  get journal(): Journal { this.assertOwnership(); return this.#journal; }
  get ledger(): BudgetLedger { this.assertOwnership(); return this.#ledger; }
  get store(): FileLifecycleStore { this.assertOwnership(); return this.#store; }
  assertOwnership = (): void => { this.#baseAssert(); check(this.#phase === "active", "session-not-active"); };
  witness(): FiniteStorageWitness {
    this.assertOwnership(); const last = this.#epochs.at(-1)!;
    return copy({ schemaVersion: 1, kind: "finite-storage-witness.v1", fence: this.#fence.witness(), enrollmentSha256: this.#enrollmentHash,
      minimumAcquisition: { seq: last.seq, sha256: last.sha256 }, histories: this.#snapshot(), enrollmentFile: this.#enrollmentFile, acquisitionFile: { dev: this.#chainPin!.dev, ino: this.#chainPin!.ino } });
  }
  handoff(): HandoffEvidence {
    this.assertOwnership(); const e = this.#epochs.at(-1)!; check(e.histories.lifecycle.writer, "missing-prior-lifecycle-writer");
    return copy({ sha256: e.sha256, previousWriter: e.histories.lifecycle.writer!, nextWriter: this.#writer, fenceEventSeq: e.seq });
  }
  verifyHandoff = async (evidence: HandoffEvidence): Promise<void> => {
    this.assertOwnership(); check(equal(evidence, this.handoff()), "handoff-evidence-mismatch");
    const current = this.#store.finiteSnapshot(this), retained = this.#epochs.at(-1)!.histories.lifecycle;
    check(equal(current, retained), "lifecycle-changed-since-acquisition"); this.assertOwnership();
  };
  close(): void {
    if (this.#phase === "closed" || this.#phase === "closing") return;
    this.#phase = "closing"; this.#poisoned = true; let failure: unknown;
    for (const kind of ["lifecycle", "ledger", "journal"] as const) {
      try { this.#resources.get(kind)?.value.close(); } catch (e) { failure ??= e; }
    }
    try { this.#fence?.close(); } catch (e) { failure ??= e; }
    this.#phase = "closed"; if (failure) throw failure;
  }
}
