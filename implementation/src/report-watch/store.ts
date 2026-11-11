/** Private reporting ownership and durable schedule. Never opens the trading journal for writing. */
import { closeSync, constants as C, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { BundleDirectory, capture, sha256 } from "../report-bundle/files.ts";
import { verifyBundle } from "../report-bundle/verify.ts";
import { KernelWriterFence, type WriterFenceWitness } from "../soak/writer-fence.ts";
import { byteHash, directoryFd, equal, fileFloor, jsonLine, physical, publishJson, readExactFile, writeComplete, type FileFloor } from "../soak/finite-storage-io.ts";
import { check, eventHash, eventSchema, MAX_EVENTS, MAX_EVENT_BYTES, METADATA_RESERVE, observeTime, payloadSchema, replayWatch, requestSchema,
  type AttemptResult, type AttemptStart, type SourceFrame, type WatchClock, type WatchEvent, type WatchOptions, type WatchPayload, type WatchRequest } from "./model.ts";

const clone = <T>(v: T): T => JSON.parse(jsonLine(v).toString()) as T;
function parsed(path: string, max: number): unknown { const bytes = readExactFile(path, max); const v = JSON.parse(bytes.toString()); check(bytes.equals(jsonLine(v))); return v; }
const name = (n: number) => `event-${String(n).padStart(5, "0")}.json`;
export const bundleName = (n: number) => `bundle-${String(n).padStart(5, "0")}`;
function binding(root: string, request: WatchRequest) {
  // Reuse the serialization primitive with reporting paths/identity; these hashes grant no wallet authority.
  return { journalPathSha256: byteHash(request.journal), ledgerPathSha256: byteHash(join(root, "events")), accountBindingSha256: byteHash(jsonLine(request)) };
}
export function readSource(path: string, floor?: SourceFrame): SourceFrame {
  const c = capture(path, 64 << 20);
  if (floor) check(c.source.dev === floor.dev && c.source.ino === floor.ino && c.bytes.length >= floor.bytes && sha256(c.bytes.subarray(0, floor.bytes)) === floor.sha256);
  return { dev: c.source.dev, ino: c.source.ino, bytes: c.bytes.length, sha256: sha256(c.bytes) };
}
function privateRoot(root: string) {
  const fd = directoryFd(root);
  try { const st = fstatSync(fd, { bigint: true }); check(st.uid === BigInt(process.getuid!()) && (st.mode & 0o7777n) === 0o700n); return physical(st); }
  finally { closeSync(fd); }
}
interface Enrollment { schema: "lfa-report-watch-enrollment.v1"; requestSha256: string; fence: WriterFenceWitness }
interface Head { seq: number; sha256: string | null }

export class WatchStore {
  readonly root: string;
  #request!: WatchRequest; #fence!: KernelWriterFence; #pins = new Map<string, FileFloor>(); #events: WatchEvent[] = [];
  #head!: FileFloor; #closed = false; #poisoned = false; #identity!: ReturnType<typeof privateRoot>;
  static create(root: string, options: WatchOptions, clock: WatchClock): WatchStore { return new WatchStore(root, { options, clock }); }
  static reopen(root: string): WatchStore { return new WatchStore(root); }
  private constructor(root: string, create?: { options: WatchOptions; clock: WatchClock }) {
    check(resolve(root) === root); this.root = root;
    let directory: BundleDirectory | undefined;
    try {
      if (create) {
        const request = requestSchema.parse({ ...create.options, account: create.options.account.toLowerCase(), evmAccount: create.options.evmAccount.toLowerCase(),
          schema: "lfa-report-watch-request.v1", watchId: randomUUID(), origin: create.clock, source: readSource(create.options.journal) });
        check(![request.journal, request.logs].some(p => p === root || p.startsWith(root + "/")));
        directory = new BundleDirectory(root); this.#identity = privateRoot(root); this.#request = request;
        directory.write("request.json", jsonLine(request), 64 << 10);
        this.#fence = KernelWriterFence.create({ directory: join(root, "owner"), binding: binding(root, request) });
        const enrollment: Enrollment = { schema: "lfa-report-watch-enrollment.v1", requestSha256: byteHash(jsonLine(request)), fence: this.#fence.witness() };
        directory.write("enrollment.json", jsonLine(enrollment), 64 << 10);
        directory.write("head.json", jsonLine({ seq: 0, sha256: null }), 4096);
      } else {
        this.#identity = privateRoot(root); this.#request = requestSchema.parse(parsed(join(root, "request.json"), 64 << 10));
        const enrollment = parsed(join(root, "enrollment.json"), 64 << 10) as Enrollment;
        check(enrollment.schema === "lfa-report-watch-enrollment.v1" && enrollment.requestSha256 === byteHash(jsonLine(this.#request)));
        this.#fence = KernelWriterFence.reopen({ directory: join(root, "owner"), binding: binding(root, this.#request), witness: enrollment.fence });
      }
      for (const f of ["request.json", "enrollment.json"]) this.#pins.set(f, fileFloor(join(root, f), 64 << 10));
      this.#events = this.readEvents(); const state = replayWatch(this.#request, this.#events);
      if (!create) verifyRetainedResults(root, this.#request, state);
      const head = parsed(join(root, "head.json"), 4096) as Head;
      check(Number.isSafeInteger(head.seq) && head.seq >= 0 && head.seq <= this.#events.length && head.sha256 === (head.seq ? this.#events[head.seq - 1]!.sha256 : null));
      if (head.seq !== this.#events.length) { this.metadataRoom(jsonLine(this.head()).length); publishJson(root, "head.json", this.head(), false, () => this.assert()); }
      this.#head = fileFloor(join(root, "head.json"), 4096); this.assertStable();
    } catch { this.#fence?.close(); throw new Error("report_watch_open_failed"); }
    finally { directory?.close(); }
  }
  request(): WatchRequest { this.assertStable(); return clone(this.#request); }
  events(): WatchEvent[] { this.assertStable(); return this.#events.map(clone); }
  state() { this.assertStable(); return replayWatch(this.#request, this.#events); }
  head(): Head { return { seq: this.#events.length, sha256: this.#events.at(-1)?.sha256 ?? null }; }
  private assert() {
    check(!this.#closed && !this.#poisoned); this.#fence.assertCurrent(); check(equal(privateRoot(this.root), this.#identity));
    for (const [name, pin] of this.#pins) check(equal(fileFloor(join(this.root, name), name.startsWith("event-") ? MAX_EVENT_BYTES : 64 << 10), pin));
  }
  private readEvents(): WatchEvent[] {
    this.assert(); const fd = directoryFd(this.root);
    try {
      const names = readdirSync(`/proc/self/fd/${fd}`); check(names.length <= MAX_EVENTS * 2 + 2100);
      let metadata = 0;
      for (const n of names) {
        if (n === "owner" || /^bundle-\d{5}$/.test(n)) continue;
        check(/^(?:request|enrollment|head|index)\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(n) || /^event-\d{5}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(n) || /^watch-report\.md(?:\.[a-f0-9-]{36}\.tmp)?$/.test(n));
        const st = lstatSync(join(this.root, n)); check(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.uid === process.getuid!() && (st.mode & 0o7777) === 0o600);
        metadata += st.size; check(metadata <= METADATA_RESERVE);
      }
      const files = names.filter(n => /^event-\d{5}\.json$/.test(n)).sort(); check(files.length <= MAX_EVENTS);
      const events = files.map((f, i) => { check(f === name(i + 1)); const event = eventSchema.parse(parsed(join(this.root, f), MAX_EVENT_BYTES));
        this.#pins.set(f, fileFloor(join(this.root, f), MAX_EVENT_BYTES)); return event; });
      this.assert(); return events;
    } finally { closeSync(fd); }
  }
  private assertStable() {
    this.assert(); check(equal(fileFloor(join(this.root, "head.json"), 4096), this.#head));
    const fd = directoryFd(this.root);
    try { check(readdirSync(`/proc/self/fd/${fd}`).filter(n => /^event-\d{5}\.json$/.test(n)).length === this.#events.length); }
    finally { closeSync(fd); }
  }
  private metadataRoom(additionalBytes: number) {
    this.assert(); let total = 0; const names = readdirSync(this.root); check(names.length <= MAX_EVENTS * 2 + 2100);
    for (const name of names) {
      if (/^bundle-\d{5}$/.test(name)) continue;
      if (name === "owner") { total += lstatSync(join(this.root, "owner", "fence")).size; continue; }
      const st = lstatSync(join(this.root, name));
      check(st.isFile() && st.nlink === 1 && st.uid === process.getuid!() && (st.mode & 0o7777) === 0o600);
      total += st.size;
    }
    check(Number.isSafeInteger(additionalBytes) && additionalBytes >= 0 && total + additionalBytes <= METADATA_RESERVE); this.assert();
  }
  append(payload: WatchPayload, clock: WatchClock): WatchEvent {
    this.assertStable(); const state = replayWatch(this.#request, this.#events), time = observeTime(this.#request, state, clock);
    const body = { schema: "lfa-report-watch-event.v1" as const, watchId: this.#request.watchId, seq: this.#events.length + 1,
      previousSha256: this.#events.at(-1)?.sha256 ?? null, clock: clone(clock), effectiveAt: time.at, payload: payloadSchema.parse(payload) };
    const event = eventSchema.parse({ ...body, sha256: eventHash(body) }); check(jsonLine(event).length <= MAX_EVENT_BYTES);
    replayWatch(this.#request, [...this.#events, event]);
    try {
      this.metadataRoom(2 * jsonLine(event).length);
      publishJson(this.root, name(event.seq), event, true, () => this.assert());
      this.#pins.set(name(event.seq), fileFloor(join(this.root, name(event.seq)), MAX_EVENT_BYTES)); this.#events.push(event);
      this.metadataRoom(jsonLine(this.head()).length);
      publishJson(this.root, "head.json", this.head(), false, () => this.assert());
      this.#head = fileFloor(join(this.root, "head.json"), 4096); this.assertStable(); return clone(event);
    } catch { this.#poisoned = true; throw new Error("report_watch_durability_failed"); }
  }
  workerDescriptor(): number { this.assertStable(); return this.#fence.descriptorForChild(); }
  // Index is a derived reporting cache; do not apply the much smaller financial-contract aggregate encoder.
  writeIndex(value: ReturnType<typeof import("./report.ts").watchIndex>) { this.writeCache("index.json", Buffer.from(JSON.stringify(value) + "\n"), 8 << 20); }
  writeMarkdown(markdown: string) { this.writeCache("watch-report.md", Buffer.from(markdown), 4 << 20); }
  private writeCache(name: "index.json" | "watch-report.md", bytes: Buffer, limit: number) {
    this.assertStable(); check(bytes.length <= limit); this.metadataRoom(bytes.length);
    const dir = directoryFd(this.root), temporary = `${name}.${randomUUID()}.tmp`; let fd = -1;
    try {
      this.assert(); fd = openSync(`/proc/self/fd/${dir}/${temporary}`, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600); fchmodSync(fd, 0o600);
      writeComplete(fd, bytes, () => this.assert()); check(readExactFile(join(this.root, temporary), limit).equals(bytes));
      this.assert(); renameSync(`/proc/self/fd/${dir}/${temporary}`, `/proc/self/fd/${dir}/${name}`); fsyncSync(dir); this.assert();
      check(readExactFile(join(this.root, name), limit).equals(bytes));
    } finally { if (fd >= 0) closeSync(fd); closeSync(dir); }
  }
  close() { if (!this.#closed) { this.#closed = true; this.#fence?.close(); } }
}

/** All retained file bytes count, including .pending outputs. No recursion or symlink following. */
export function retainedBundleBytes(path: string, ceiling: number): number {
  let fd: number;
  try { fd = directoryFd(path); } catch (error) { try { lstatSync(path); } catch (e: any) { if (e.code === "ENOENT") return 0; } throw error; }
  try {
    const root = fstatSync(fd); check(root.uid === process.getuid!() && (root.mode & 0o7777) === 0o700);
    const names = readdirSync(`/proc/self/fd/${fd}`); check(names.length <= 128);
    let total = 0;
    for (const n of names) {
      check(/^[a-z0-9][a-z0-9.-]{0,110}$/.test(n));
      const st = lstatSync(`/proc/self/fd/${fd}/${n}`); check(st.isFile() && st.nlink === 1 && st.uid === process.getuid!() && (st.mode & 0o7777) === 0o600);
      total += st.size; check(Number.isSafeInteger(total) && total <= ceiling);
    }
    const named = lstatSync(path); check(named.dev === root.dev && named.ino === root.ino && !named.isSymbolicLink()); return total;
  } finally { closeSync(fd); }
}

/** Verify generation AND its exact expected watch request. This is not an economic/stage success proof. */
export function verifiedAttempt(root: string, r: WatchRequest, a: AttemptStart, currentSource = true): NonNullable<AttemptResult["bundle"]> {
  const path = join(root, bundleName(a.number)), bundle = verifyBundle(path);
  const manifestBytes = readExactFile(join(path, "manifest.json"), 8 << 20);
  check(sha256(manifestBytes) === bundle.manifestSha256);
  const manifest = JSON.parse(manifestBytes.toString());
  check(manifest.account === r.account && manifest.evmAccount === r.evmAccount && manifest.network === r.network &&
    equal(manifest.window, { since: r.since, until: a.cutoff }) && manifest.limits.bundleBytes === r.bundleMaxBytes && manifest.limits.collectorMs === r.collectorMs);
  const file = manifest.files.find((f: any) => f.name === "journal.ndjson");
  if (file) {
    check(file.source?.pathSha256 === sha256(r.journal) && file.source.dev === a.source.dev && file.source.ino === a.source.ino);
    if (currentSource) {
      const actual = capture(r.journal, 64 << 20); readSource(r.journal, a.source);
      check(actual.bytes.length >= file.bytes && sha256(actual.bytes.subarray(0, file.bytes)) === file.sha256);
    }
  }
  check(readExactFile(join(path, "manifest.json"), 8 << 20).equals(manifestBytes));
  return bundle;
}

/** Historical receipts and released quota must still have retained evidence when ownership is resumed. */
export function verifyRetainedResults(root: string, r: WatchRequest, state: ReturnType<typeof replayWatch>) {
  for (const a of state.attempts) if (a.result) {
    if (a.result.bundle) check(equal(a.result.bundle, verifiedAttempt(root, r, a.start, false)));
    if (a.result.retainedBytes < r.bundleMaxBytes) check(retainedBundleBytes(join(root, bundleName(a.start.number)), r.bundleMaxBytes) === a.result.retainedBytes);
  }
}
