/** Owned, read-only legacy bridge observations. This module does not enroll a wallet or authorize a transaction. */
import { lstatSync, readdirSync, type BigIntStats } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { isAddress, type Address } from "viem";
import { boundedCanonicalJson } from "./contracts.ts";
import { inspectFiniteLegacyHistory, type LegacyHistoryInput, type LegacyHistorySnapshot } from "./finite-legacy-history.ts";
import { byteHash, canonicalDirectory, physical, readExactFileWithIdentity } from "./finite-storage-io.ts";
import { LEGACY_ARTIFACT_BYTES, publishRetirementBytes, RetirementReads, type RetirementRead } from "./legacy-retirement-io.ts";
import { collectRetirementRoutes, type RetirementCheckpoint, type RetirementRoute } from "./legacy-retirement-routes.ts";
import type { NativeCostRpc } from "./native-cost-rpc.ts";
import { assertCurrentProcessIdentity, currentProcessIdentity } from "./process-identity.ts";
import type { Artifact, ProcessIdentity } from "./types.ts";

export interface LegacyRetirementContext { authorizationId: string; campaignId: string; stageId: string; configHash: string; marketId: string; executor: Address }
export interface LegacyRetirementOptions {
  history: LegacyHistoryInput; context: LegacyRetirementContext; evidenceDirectory: string;
  base: NativeCostRpc; hyperEvm: NativeCostRpc; irisDispatch?: typeof fetch;
}
export interface LegacyRetirementObservation {
  kind: "finite-legacy-retirement.v1"; authority: false; context: Readonly<LegacyRetirementContext>; contextSha256: string;
  protocolProfile: "base-hypercore-cctp-v2-simple-forward.v1";
  history: { snapshot: LegacyHistorySnapshot; snapshotSha256: string };
  acquisition: { processIdentity: ProcessIdentity; startedAtUtcMs: number; completedAtUtcMs: number; startedAtMonotonicNs: string;
    completedAtMonotonicNs: string; deadlineUtcMs: number; deadlineMonotonicNs: string; requestCount: number; responseBytes: number };
  checkpoints: { base: RetirementCheckpoint; hyperEvm: RetirementCheckpoint }; reads: RetirementRead[]; routes: RetirementRoute[];
  inertBridges: { file: string; id: string; rowRange: number[]; originalRowsSha256: string }[];
  attribution: { historicExecutionCosts: "not-reconstructed"; historicalCreditSuccess: "not-proved";
    pendingCoreProcessing: "requires-fresh-S2b-boundary"; currentReplayFlatnessAndEquity: "not-proved"; importedFloor: "unchanged" };
}
const check = (ok: unknown): void => { if (!ok) throw Error("finite-legacy-retirement: verification-refused"); };
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { for (const x of Object.values(v)) freeze(x); Object.freeze(v); } return v; };
const statToken = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid, s.nlink].join(":");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const owners = new WeakMap<FiniteLegacyRetirementSource, { check(): void; context: string; input: string }>();
function privateDirectory(path: string) {
  check(resolve(path) === path); canonicalDirectory(path); const s = lstatSync(path, { bigint: true });
  check(s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o700n); return { ...physical(s), mode: String(s.mode), uid: String(s.uid) };
}
/** Exact JSON size before allocation, including escaped controls and lone UTF-16 surrogates. */
export function legacyEvidenceJson(value: unknown, limit = LEGACY_ARTIFACT_BYTES): string {
  let bytes = 0, nodes = 0; const active = new Set<object>();
  const add = (n: number) => { bytes += n; check(bytes <= limit); };
  const string = (s: string) => {
    add(2 + Buffer.byteLength(s));
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i);
      if (c === 34 || c === 92 || [8, 9, 10, 12, 13].includes(c)) add(1);
      else if (c < 32) add(5);
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) i++;
      else if (c >= 0xd800 && c <= 0xdfff) add(3); // UTF-8 replacement width3 becomes JSON escape width6.
    }
  };
  const walk = (v: unknown, depth: number): void => {
    check(++nodes <= 2000000 && depth <= 50);
    if (typeof v === "string") { string(v); return; }
    if (v === null) { add(4); return; }
    if (typeof v === "boolean") { add(v ? 4 : 5); return; }
    if (typeof v === "number") { check(Number.isFinite(v)); add(JSON.stringify(v).length); return; }
    check(v && typeof v === "object" && !active.has(v as object)); active.add(v as object);
    if (Array.isArray(v)) { add(2 + Math.max(0, v.length - 1)); for (const child of v) walk(child, depth + 1); }
    else { const entries = Object.entries(v as object); add(2 + Math.max(0, entries.length - 1));
      for (const [key, child] of entries) { string(key); add(1); walk(child, depth + 1); } }
    active.delete(v as object);
  }; walk(value, 0); const result = JSON.stringify(value); check(Buffer.byteLength(result) === bytes); return result;
}

/** Each instance performs one observation attempt and resolves only its exact successful ref in this process. */
export class FiniteLegacyRetirementSource {
  readonly #options: LegacyRetirementOptions; readonly #context: Readonly<LegacyRetirementContext>; readonly #input: LegacyHistoryInput;
  readonly #contextJson: string; readonly #inputJson: string; readonly #directory: string; readonly #directoryIdentity: ReturnType<typeof privateDirectory>;
  readonly #process: ProcessIdentity; readonly #base: NativeCostRpc; readonly #hyper: NativeCostRpc; readonly #iris: typeof fetch;
  readonly #baseDispatch?: typeof fetch; readonly #hyperDispatch?: typeof fetch; readonly #originalIris?: typeof fetch;
  #history?: LegacyHistorySnapshot; #stateDirectoryIdentity?: { dev: string; ino: string; mode: string; uid: string };
  #attempted = false; #ref?: Artifact; #value?: Readonly<LegacyRetirementObservation>; #artifactIdentity?: { dev: string; ino: string }; #artifactBytes = 0; #artifactToken?: string;
  constructor(options: LegacyRetirementOptions) {
    try {
      this.#options = options; this.#contextJson = boundedCanonicalJson(options.context); this.#inputJson = boundedCanonicalJson(options.history);
      this.#context = freeze(JSON.parse(this.#contextJson)); this.#input = freeze(JSON.parse(this.#inputJson));
      const c = this.#context;
      check(Object.keys(c).sort().join(",") === "authorizationId,campaignId,configHash,executor,marketId,stageId" &&
        [c.authorizationId, c.campaignId, c.stageId].every(v => typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v)) &&
        /^[a-f0-9]{64}$/.test(c.configHash) && /^0x[a-f0-9]{64}$/i.test(c.marketId) && isAddress(c.executor));
      this.#directory = options.evidenceDirectory; this.#directoryIdentity = privateDirectory(this.#directory);
      const state = dirname(this.#input.canonicalJournalPath);
      check(this.#directory !== state && !this.#directory.startsWith(state + sep));
      this.#inputBound();
      this.#process = freeze(currentProcessIdentity());
      this.#baseDispatch = options.base.dispatch; this.#hyperDispatch = options.hyperEvm.dispatch; this.#originalIris = options.irisDispatch;
      this.#base = Object.freeze({ url: options.base.url, dispatch: options.base.dispatch ?? fetch });
      this.#hyper = Object.freeze({ url: options.hyperEvm.url, dispatch: options.hyperEvm.dispatch ?? fetch }); this.#iris = options.irisDispatch ?? fetch;
      check(typeof this.#base.dispatch === "function" && typeof this.#hyper.dispatch === "function" && typeof this.#iris === "function");
      Object.freeze(this); owners.set(this, { check: () => this.#owned(), context: this.#contextJson, input: this.#inputJson }); this.#owned();
    } catch { throw Error("finite-legacy-retirement: verification-refused"); }
  }
  #inputBound(): void {
    const state = dirname(this.#input.canonicalJournalPath), paths = [this.#input.canonicalJournalPath, ...this.#input.auxiliaryJournalPaths,
      ...this.#input.importedRuns.map(r => r.sourceArtifact.path), `${state}/state.json`, `${state}/run-alerts.json`];
    check(paths.length <= 20 && new Set(paths).size === paths.length);
    let aggregate = 0n; for (const path of paths) { const s = lstatSync(path, { bigint: true }); check(s.isFile()); aggregate += s.size; }
    check(aggregate <= BigInt(LEGACY_ARTIFACT_BYTES / 2));
  }
  #namedArtifact(): void {
    if (!this.#ref) return;
    const s = lstatSync(this.#ref.path, { bigint: true });
    check(s.isFile() && statToken(s) === this.#artifactToken);
  }
  #owned(): void {
    check(Object.getPrototypeOf(this) === FiniteLegacyRetirementSource.prototype && this.observe === observeMethod && this.resolve === resolveMethod && Object.isFrozen(this));
    assertCurrentProcessIdentity(this.#process);
    check(boundedCanonicalJson(this.#options.context) === this.#contextJson && boundedCanonicalJson(this.#options.history) === this.#inputJson &&
      this.#options.evidenceDirectory === this.#directory && this.#options.base.url === this.#base.url && this.#options.hyperEvm.url === this.#hyper.url &&
      this.#options.base.dispatch === this.#baseDispatch && this.#options.hyperEvm.dispatch === this.#hyperDispatch && this.#options.irisDispatch === this.#originalIris &&
      same(privateDirectory(this.#directory), this.#directoryIdentity));
    if (!this.#history) return;
    const dir = this.#history.stateDirectory; canonicalDirectory(dir.path); const s = lstatSync(dir.path, { bigint: true });
    check(same(physical(s), { dev: dir.dev, ino: dir.ino }) && same({ ...physical(s), mode: String(s.mode), uid: String(s.uid) }, this.#stateDirectoryIdentity) && same(readdirSync(dir.path).sort(), dir.entries));
    for (const f of this.#history.files) {
      const r = readExactFileWithIdentity(f.path, Math.max(1, f.bytes), false), stat = lstatSync(f.path, { bigint: true });
      check(same(r.identity, { dev: f.dev, ino: f.ino }) && r.bytes.length === f.bytes && byteHash(r.bytes) === f.sha256 &&
        same(physical(stat), r.identity) && Number(stat.size) === f.bytes && Number(stat.mode & 0o7777n) === f.mode && Number(stat.uid) === f.uid);
    }
  }
  async observe(input: { signal?: AbortSignal } = {}): Promise<Artifact> {
    check(!this.#attempted); // A rejected repeat cannot revoke an already published historical reference.
    let reads: RetirementReads | undefined;
    try {
      this.#owned(); this.#attempted = true; const signal = input.signal;
      check(!signal || signal instanceof AbortSignal); check(!signal?.aborted);
      this.#inputBound(); const history = await inspectFiniteLegacyHistory(this.#input); this.#owned(); check(!signal?.aborted);
      this.#history = history; const ds = lstatSync(history.stateDirectory.path, { bigint: true });
      check(same(physical(ds), { dev: history.stateDirectory.dev, ino: history.stateDirectory.ino }));
      this.#stateDirectoryIdentity = { ...physical(ds), mode: String(ds.mode), uid: String(ds.uid) }; this.#owned();
      // Historical discovery has its own bounded window, outside future live-supervisor initialization.
      reads = new RetirementReads(this.#base, this.#hyper, this.#iris, () => this.#owned(), signal);
      const routes = await collectRetirementRoutes(reads, history); reads.current(); const acquisition = reads.snapshot();
      const { reads: rawReads, ...timing } = acquisition;
      const historyJson = legacyEvidenceJson(history);
      const value: LegacyRetirementObservation = { kind: "finite-legacy-retirement.v1", authority: false, context: this.#context,
        contextSha256: byteHash(this.#contextJson), protocolProfile: "base-hypercore-cctp-v2-simple-forward.v1", history: { snapshot: history, snapshotSha256: byteHash(historyJson) },
        acquisition: { ...timing, processIdentity: this.#process, completedAtUtcMs: Date.now(), completedAtMonotonicNs: String(process.hrtime.bigint()) },
        ...routes, reads: rawReads, attribution: { historicExecutionCosts: "not-reconstructed", historicalCreditSuccess: "not-proved",
          pendingCoreProcessing: "requires-fresh-S2b-boundary", currentReplayFlatnessAndEquity: "not-proved", importedFloor: "unchanged" } };
      const valueJson = legacyEvidenceJson(value), outer = legacyEvidenceJson({ kind: "finite-legacy-retirement-artifact.v1", valueJson }, LEGACY_ARTIFACT_BYTES - 1);
      reads.current(); const result = publishRetirementBytes(this.#directory, Buffer.from(outer + "\n"), () => reads!.current());
      reads.current(); const before = lstatSync(result.path, { bigint: true }), disk = readExactFileWithIdentity(result.path, LEGACY_ARTIFACT_BYTES);
      const named = lstatSync(result.path, { bigint: true });
      check(byteHash(disk.bytes) === result.sha256 && statToken(before) === statToken(named) && same(physical(named), disk.identity) && same(disk.identity, result.identity) && Number(named.size) === disk.bytes.length); reads.current();
      const ref = Object.freeze({ path: result.path, sha256: result.sha256, kind: "finite-legacy-retirement-artifact.v1" });
      this.#artifactToken = statToken(named); this.#artifactIdentity = disk.identity; this.#artifactBytes = disk.bytes.length; this.#value = freeze(value); this.#ref = ref;
      // No await between the final original-window seal and making the exact ref observable.
      reads.current(); this.#namedArtifact(); return ref;
    } catch { this.#ref = undefined; this.#value = undefined; throw Error("finite-legacy-retirement: verification-refused"); }
    finally { reads?.close(); }
  }
  resolve(ref: Artifact): Readonly<LegacyRetirementObservation> {
    try { this.#owned(); check(ref === this.#ref && this.#value); this.#namedArtifact();
      const disk = readExactFileWithIdentity(ref.path, LEGACY_ARTIFACT_BYTES);
      check(same(disk.identity, this.#artifactIdentity) && disk.bytes.length === this.#artifactBytes && byteHash(disk.bytes) === ref.sha256);
      this.#owned(); this.#namedArtifact(); return this.#value!;
    } catch { throw Error("finite-legacy-retirement: verification-refused"); }
  }
}
const observeMethod = FiniteLegacyRetirementSource.prototype.observe, resolveMethod = FiniteLegacyRetirementSource.prototype.resolve;
export function assertFiniteLegacyRetirementSource(source: FiniteLegacyRetirementSource, context: LegacyRetirementContext, history: LegacyHistoryInput): void {
  try { const record = owners.get(source); check(record && record.context === boundedCanonicalJson(context) && record.input === boundedCanonicalJson(history)); record!.check(); }
  catch { throw Error("finite-legacy-retirement: verification-refused"); }
}
