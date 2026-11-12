/** Owned pre-enrollment current-wallet evidence. Never grants a lease, suffix, signer or dispatch authority. */
import { lstatSync, type BigIntStats } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { checkedBaseFundingPolicy, type BaseFundingPolicy } from "./base-funding-state.ts";
import { boundedCanonicalJson } from "./contracts.ts";
import { readFinalBaseFlat, type FinalBaseState } from "./final-base-state.ts";
import type { LegacyHistoryInput } from "./finite-legacy-history.ts";
import { assertFiniteLegacyRetirementSource, FiniteLegacyRetirementSource, legacyEvidenceJson, type LegacyRetirementContext, type LegacyRetirementObservation } from "./finite-legacy-retirement.ts";
import { byteHash, canonicalDirectory, physical, readExactFileWithIdentity } from "./finite-storage-io.ts";
import { exact } from "./hl-account-decode.ts";
import { HlAccountSource, validateHlAccountPolicy, type HlAccountObservation, type HlAccountPolicy } from "./hl-account-source.ts";
import { LegacyBaselineReads, type BaselineWindow, type BaseCashNonceObservation, type CoreFrontierObservation, type HyperFrontierObservation, type BaselineClosingChecks } from "./legacy-baseline-read.ts";
import { LEGACY_ARTIFACT_BYTES, publishRetirementBytes } from "./legacy-retirement-io.ts";
import type { NativeCostRpc } from "./native-cost-rpc.ts";
import { assertCurrentProcessIdentity, currentProcessIdentity } from "./process-identity.ts";
import { digest, usdString } from "./primitives.ts";
import type { Artifact, ProcessIdentity } from "./types.ts";

export interface LegacyBaselineOptions {
  retirement: FiniteLegacyRetirementSource; retirementRef: Artifact; history: LegacyHistoryInput; context: LegacyRetirementContext; evidenceDirectory: string;
  base: NativeCostRpc; hyperEvm: NativeCostRpc; basePolicy: BaseFundingPolicy; hlPolicy: HlAccountPolicy;
  hlDispatch?: typeof fetch; explorerDispatch?: typeof fetch; maxAcquisitionMs: number;
}
interface RetiredActions {
  base: { hash: string; nonce: number; observedNonce: string; reason: "canonical-account-nonce-advanced" }[];
  hyperliquid: { id: string; signedSha256: string; expiresAfter: number; coreBlockTimeMs: number; reason: "original-signed-expiry-passed" }[];
  bridges: { file: string; id: string; direction: "toHyperCore" | "fromHyperCore"; reason: "later-evm-processing-height" | "consumed-and-outside-nonce-window";
    messageNonce: string; originalNonce?: number; originalProcessingHeight?: string }[];
}
export interface LegacyBaselineObservation {
  kind: "finite-starting-equity-baseline.v1"; authority: false; context: Readonly<LegacyRetirementContext>; contextSha256: string;
  basePolicySha256: string; hlPolicySha256: string; retirement: Artifact; historySnapshotSha256: string;
  originalHistory: { canonicalAnchor: LegacyRetirementObservation["history"]["snapshot"]["canonicalAnchor"]; historicalFloorUsd: string; importedTotalUsd: string; filePins: { path: string; sha256: string; dev: string; ino: string; bytes: number; mode: number; uid: number }[] };
  process: ProcessIdentity; window: BaselineWindow; completedAtUtcMs: number; completedAtMonotonicNs: string;
  baseFlat: FinalBaseState; baseCash: BaseCashNonceObservation; hyperEvm: HyperFrontierObservation; hyperCore: CoreFrontierObservation;
  hyperliquid: HlAccountObservation; supplemental: ReturnType<LegacyBaselineReads["snapshot"]>; closingChecks: BaselineClosingChecks;
  retiredActions: RetiredActions;
  equity: { convention: "USDC-notional-USD"; baseWalletUnits: string; baseWallet30: string; hlPerpCash: string; hlSpotUsdc: string;
    total30: string; startingEquityUsd: string; excludedFraction30: string; rounding: "sum-exact30-once-floor18" };
  exclusions: { baseSupplyShares: string; nativeAssets: "not-valued-in-trading-bankroll"; unrelatedSpot: HlAccountObservation["facts"]["spot"]["balances"];
    historicalCostsAndCreditAttribution: "not-reconstructed"; originalHistoricalFloor: "unchanged" };
}
const check = (v: unknown): void => { if (!v) throw Error("finite-legacy-baseline: verification-refused"); };
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const copy = <T>(v: T): T => freeze(structuredClone(v));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const token = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid, s.nlink].join(":");
const time = (v: number) => Number.isSafeInteger(v) && v >= 0;
function privateDirectory(path: string) {
  check(resolve(path) === path); canonicalDirectory(path); const s = lstatSync(path, { bigint: true });
  check(s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o700n); return { ...physical(s), uid: String(s.uid), mode: String(s.mode) };
}
const bindings = (o: LegacyBaselineOptions) => boundedCanonicalJson({ history: o.history, context: o.context, evidenceDirectory: o.evidenceDirectory,
  baseUrl: o.base.url, hyperUrl: o.hyperEvm.url, basePolicy: o.basePolicy, hlPolicy: o.hlPolicy, maxAcquisitionMs: o.maxAcquisitionMs });
const owners = new WeakMap<FiniteLegacyBaselineSource, { current(): void; pins: string; retirement: FiniteLegacyRetirementSource; ref: Artifact }>();

/** Pure version/scope compatibility only. Does not authenticate a source, artifact or current fact. */
export function validateLegacyBaselineRetirementProfile(history: LegacyRetirementObservation, ref: Artifact): void {
  check(ref.kind === "finite-legacy-retirement-artifact.v2" && history.kind === "finite-legacy-retirement.v2" && history.protocolProfile === "base-hypercore-cctp-v2-simple-forward.v2");
  for (const route of history.routes) {
    const n = route.nonceObservation; check(n && n.value === 1 && Number.isSafeInteger(n.readId) && n.readId > 0 && route.historicalStatus === "canonical-message-received-supported-route");
    if (route.direction === "toHyperCore") check(n.kind === "latest-state-cross-check.v1" && n.chainId === 999 && n.requestedBlockTag === "latest" &&
      Object.keys(n).sort().join(",") === "chainId,kind,readId,requestedBlockTag,value");
    else check(route.direction === "fromHyperCore" && n.kind === "canonical-block-state.v1" && n.chainId === 8453 && n.requestedBlockHash === history.checkpoints.base.hash && n.requireCanonical === true &&
      Object.keys(n).sort().join(",") === "chainId,kind,readId,requestedBlockHash,requireCanonical,value");
  }
}

function retire(history: LegacyRetirementObservation, base: BaseCashNonceObservation, hyper: HyperFrontierObservation, core: CoreFrontierObservation): RetiredActions {
  const snapshot = history.history.snapshot, nonce = BigInt(base.nonceUnits), coreTime = core.block.blockTimeMs;
  const baseKeys = snapshot.evmKeys.map(k => { check(nonce > BigInt(k.nonce)); return { hash: k.hash, nonce: k.nonce, observedNonce: base.nonceUnits, reason: "canonical-account-nonce-advanced" as const }; });
  const hlKeys = snapshot.hlKeys.map(k => { check(k.expiresAfter < coreTime); return { id: k.id, signedSha256: k.signedSha256, expiresAfter: k.expiresAfter,
    coreBlockTimeMs: coreTime, reason: "original-signed-expiry-passed" as const }; });
  const actionable = snapshot.bridges.filter(b => b.hasActionableMaterial); check(actionable.length === history.routes.length);
  const bridges = actionable.map(b => {
    const matches = history.routes.filter(r => r.file === b.file && r.id === b.id); check(matches.length === 1); const route = matches[0]!;
    check(route.nonceObservation.value === 1 && route.historicalStatus === "canonical-message-received-supported-route");
    const observed = route.nonceObservation;
    if (route.direction === "toHyperCore") check(observed.kind === "latest-state-cross-check.v1" && observed.chainId === 999 && observed.requestedBlockTag === "latest" &&
      Object.keys(observed).sort().join(",") === "chainId,kind,readId,requestedBlockTag,value");
    else check(observed.kind === "canonical-block-state.v1" && observed.chainId === 8453 && observed.requestedBlockHash === history.checkpoints.base.hash && observed.requireCanonical === true &&
      Object.keys(observed).sort().join(",") === "chainId,kind,readId,requestedBlockHash,requireCanonical,value");
    if (route.direction === "toHyperCore") { check(route.depositAction && BigInt(hyper.currentBlock.number) > BigInt(route.depositAction.processingBlock.number));
      return { file: b.file, id: b.id, direction: route.direction, reason: "later-evm-processing-height" as const,
        messageNonce: route.messageNonce, originalProcessingHeight: route.depositAction!.processingBlock.number };
    }
    const data = Object.assign({}, ...b.rows.map(row => row.data)), originalNonce = data.hlNonce;
    check(route.source.exactSystemCall && Number.isSafeInteger(originalNonce) && originalNonce > 0 && BigInt(coreTime) > BigInt(originalNonce) + 172800000n);
    return { file: b.file, id: b.id, direction: route.direction, reason: "consumed-and-outside-nonce-window" as const, messageNonce: route.messageNonce, originalNonce: originalNonce as number };
  });
  return { base: baseKeys, hyperliquid: hlKeys, bridges };
}
function cash(base: BaseCashNonceObservation, hl: HlAccountObservation): LegacyBaselineObservation["equity"] {
  const facts = hl.facts; check(facts.standingOrders === 0 && facts.role === "user" && ["default", "disabled"].includes(facts.abstraction));
  const initial = exact(facts.initial.crossMarginSummary.totalRawUsd); check(initial >= 0n);
  for (const state of [facts.initial, facts.closing]) {
    check(state.assetPositions.length === 0 && exact(state.crossMaintenanceMarginUsed) === 0n && exact(state.withdrawable) <= initial);
    for (const summary of [state.marginSummary, state.crossMarginSummary]) check(exact(summary.totalNtlPos) === 0n && exact(summary.totalMarginUsed) === 0n &&
      exact(summary.totalRawUsd) === initial && exact(summary.accountValue) === initial);
  }
  const usdc = facts.spot.balances.find(x => x.coin === "USDC"); check(!usdc || usdc.token === 0 && exact(usdc.hold) === 0n);
  const spot = usdc?.total ?? "0", base30 = BigInt(base.loanWalletUnits) * 10n ** 24n, total = base30 + initial + exact(spot); check(total >= 0n);
  return { convention: "USDC-notional-USD", baseWalletUnits: base.loanWalletUnits, baseWallet30: String(base30), hlPerpCash: facts.initial.crossMarginSummary.totalRawUsd,
    hlSpotUsdc: spot, total30: String(total), startingEquityUsd: usdString(total / 10n ** 12n), excludedFraction30: String(total % (10n ** 12n)), rounding: "sum-exact30-once-floor18" };
}

export class FiniteLegacyBaselineSource {
  readonly #o: LegacyBaselineOptions; readonly #pins: string; readonly #context: Readonly<LegacyRetirementContext>; readonly #input: LegacyHistoryInput;
  readonly #retirement: FiniteLegacyRetirementSource; readonly #retirementRef: Artifact; readonly #history: Readonly<LegacyRetirementObservation>;
  readonly #base: NativeCostRpc; readonly #hyper: NativeCostRpc; readonly #bp: Readonly<BaseFundingPolicy>; readonly #hp: Readonly<HlAccountPolicy>;
  readonly #dispatches: readonly (typeof fetch | undefined)[]; readonly #hl: HlAccountSource; readonly #explorer: typeof fetch; readonly #process: ProcessIdentity;
  readonly #directory: string; readonly #directoryIdentity: ReturnType<typeof privateDirectory>; readonly #maxMs: number;
  #attempted = false; #ref?: Artifact; #value?: Readonly<LegacyBaselineObservation>; #artifactToken?: string; #artifactIdentity?: { dev: string; ino: string }; #artifactBytes = 0;
  #window?: BaselineWindow; #lastUtc = 0; #lastHr = 0n; #expired = false; #external?: AbortSignal;
  constructor(o: LegacyBaselineOptions) {
    try {
      this.#o = o; this.#pins = bindings(o); this.#context = copy(o.context); this.#input = copy(o.history);
      this.#retirement = o.retirement; this.#retirementRef = o.retirementRef;
      assertFiniteLegacyRetirementSource(this.#retirement, this.#context, this.#input); this.#history = this.#retirement.resolve(this.#retirementRef);
      validateLegacyBaselineRetirementProfile(this.#history, this.#retirementRef);
      this.#bp = checkedBaseFundingPolicy(o.basePolicy); this.#hp = validateHlAccountPolicy(o.hlPolicy);
      const account = this.#input.identity.evmAccount.toLowerCase();
      check(this.#bp.owner.toLowerCase() === account && this.#hp.account.toLowerCase() === account && this.#hp.network === "mainnet" &&
        this.#bp.marketId.toLowerCase() === this.#context.marketId.toLowerCase() && this.#bp.executor.toLowerCase() === this.#context.executor.toLowerCase() &&
        time(o.maxAcquisitionMs) && o.maxAcquisitionMs > 0 && o.maxAcquisitionMs <= 30000);
      this.#maxMs = o.maxAcquisitionMs; this.#process = copy(currentProcessIdentity());
      this.#directory = o.evidenceDirectory; this.#directoryIdentity = privateDirectory(this.#directory);
      const state = dirname(this.#input.canonicalJournalPath); check(this.#directory !== state && !this.#directory.startsWith(state + sep));
      this.#dispatches = Object.freeze([o.base.dispatch, o.hyperEvm.dispatch, o.hlDispatch, o.explorerDispatch]);
      this.#base = Object.freeze({ url: o.base.url, dispatch: o.base.dispatch ?? fetch }); this.#hyper = Object.freeze({ url: o.hyperEvm.url, dispatch: o.hyperEvm.dispatch ?? fetch });
      this.#explorer = o.explorerDispatch ?? fetch; this.#hl = new HlAccountSource(this.#hp, { dispatch: o.hlDispatch ?? fetch });
      check([this.#base.dispatch, this.#hyper.dispatch, this.#explorer, o.hlDispatch ?? fetch].every(x => typeof x === "function"));
      Object.freeze(this); owners.set(this, { current: () => this.#owned(), pins: this.#pins, retirement: this.#retirement, ref: this.#retirementRef }); this.#owned();
    } catch { throw Error("finite-legacy-baseline: verification-refused"); }
  }
  #owned(): void {
    check(Object.getPrototypeOf(this) === FiniteLegacyBaselineSource.prototype && this.observe === observeMethod && this.resolveHistorical === historicalMethod && this.assertInitialCurrent === currentMethod);
    assertCurrentProcessIdentity(this.#process); check(bindings(this.#o) === this.#pins && this.#o.retirement === this.#retirement && this.#o.retirementRef === this.#retirementRef &&
      [this.#o.base.dispatch, this.#o.hyperEvm.dispatch, this.#o.hlDispatch, this.#o.explorerDispatch].every((x, i) => x === this.#dispatches[i]));
    assertFiniteLegacyRetirementSource(this.#retirement, this.#context, this.#input); check(this.#retirement.resolve(this.#retirementRef) === this.#history);
    check(same(privateDirectory(this.#directory), this.#directoryIdentity));
  }
  #artifact(): void {
    check(this.#ref && this.#value); const before = lstatSync(this.#ref!.path, { bigint: true }); check(token(before) === this.#artifactToken);
    const disk = readExactFileWithIdentity(this.#ref!.path, LEGACY_ARTIFACT_BYTES), after = lstatSync(this.#ref!.path, { bigint: true });
    check(token(after) === this.#artifactToken && same(disk.identity, this.#artifactIdentity) && disk.bytes.length === this.#artifactBytes && byteHash(disk.bytes) === this.#ref!.sha256);
  }
  #namedArtifact(): void { check(this.#ref); const s = lstatSync(this.#ref!.path, { bigint: true }); check(token(s) === this.#artifactToken && same(physical(s), this.#artifactIdentity)); }
  #clock(): void {
    const utc = Date.now(), hr = process.hrtime.bigint(), w = this.#window;
    check(!this.#expired && !this.#external?.aborted && w && time(utc) && utc >= this.#lastUtc && utc < w.notAfterUtcMs && hr >= this.#lastHr && hr < BigInt(w.notAfterMonotonicNs)); this.#lastUtc = utc; this.#lastHr = hr;
  }
  async observe(input: { signal?: AbortSignal } = {}): Promise<Artifact> {
    check(!this.#attempted); this.#attempted = true; let reads: LegacyBaselineReads | undefined;
    try {
      this.#owned(); const external = input.signal; check(!external || external instanceof AbortSignal); check(!external?.aborted); this.#external = external;
      const history = this.#history, cp = history.checkpoints, processing = history.routes.flatMap(r => r.depositAction ? [r.depositAction.processingBlock] : []);
      reads = new LegacyBaselineReads({ base: this.#base, hyperEvm: this.#hyper, explorerDispatch: this.#explorer, basePolicy: this.#bp, hlPolicy: this.#hp,
        maxAcquisitionMs: this.#maxMs, seal: () => this.#owned(), signal: external });
      const source = reads, current = () => source.current();
      const baseTask = (async () => {
        const flat = await readFinalBaseFlat({ rpc: this.#base, policy: this.#bp, receiptFloors: [],
          preflightFloor: { number: cp.base.number, hash: cp.base.hash, timestampSeconds: cp.base.timestampSeconds },
          notAfterUtcMs: source.snapshot().window.notAfterUtcMs, signal: source.signal, now: () => Date.now(), current });
        source.retainSourceWindow(flat); current(); const balance = await source.baseAt(flat.block); current(); return { flat, balance };
      })();
      const tasks = [baseTask, source.hyperCurrent(cp.hyperEvm, processing), source.coreCurrent()] as const;
      // Stop sibling acquisition immediately on the first failure, then drain bounded outward promises.
      const stopped = tasks.map(p => p.catch(error => { source.close(); throw error; })); const settled = await Promise.allSettled(stopped);
      current(); check(settled.every(x => x.status === "fulfilled"));
      const [{ flat, balance }, hyper, core] = await Promise.all(tasks); current();
      const retiredActions = retire(history, balance, hyper, core); current();
      const reading = await this.#hl.read(this.#hp.coin, { notAfterUtcMs: source.snapshot().window.notAfterUtcMs, signal: source.signal });
      const hl = this.#hl.resolve(reading); source.retainSourceWindow(hl); current(); const equity = cash(balance, hl);
      const closingChecks = await source.recheck({ base: balance, hyper, core }); current(); const supplemental = source.snapshot();
      const completedAtUtcMs = supplemental.observedAtUtcMs, completedAtMonotonicNs = supplemental.observedAtMonotonicNs;
      const children = [flat, hl, balance.acquisition, hyper.acquisition, core.acquisition, ...supplemental.reads];
      check(children.every(c => completedAtUtcMs >= c.completedAtUtcMs && BigInt(completedAtMonotonicNs) >= BigInt(c.completedAtMonotonicNs)) &&
        completedAtUtcMs < supplemental.window.notAfterUtcMs && BigInt(completedAtMonotonicNs) < BigInt(supplemental.window.notAfterMonotonicNs));
      const snapshot = history.history.snapshot;
      const value: LegacyBaselineObservation = { kind: "finite-starting-equity-baseline.v1", authority: false, context: this.#context,
        contextSha256: digest(this.#context), basePolicySha256: digest(this.#bp), hlPolicySha256: digest(this.#hp), retirement: copy(this.#retirementRef),
        historySnapshotSha256: history.history.snapshotSha256, originalHistory: { canonicalAnchor: snapshot.canonicalAnchor, historicalFloorUsd: snapshot.historicalFloorUsd,
          importedTotalUsd: snapshot.importedTotalUsd, filePins: snapshot.files.map(({ text: _text, ...p }) => p) },
        process: this.#process, window: supplemental.window, completedAtUtcMs, completedAtMonotonicNs,
        baseFlat: flat, baseCash: balance, hyperEvm: hyper, hyperCore: core, hyperliquid: hl, supplemental, closingChecks, retiredActions, equity,
        exclusions: { baseSupplyShares: flat.supplySharesUnits, nativeAssets: "not-valued-in-trading-bankroll", unrelatedSpot: hl.facts.spot.balances.filter(x => x.coin !== "USDC"),
          historicalCostsAndCreditAttribution: "not-reconstructed", originalHistoricalFloor: "unchanged" } };
      const valueJson = legacyEvidenceJson(value), outer = legacyEvidenceJson({ kind: "finite-starting-equity-baseline.v1", valueJson }, LEGACY_ARTIFACT_BYTES - 1);
      current(); const published = publishRetirementBytes(this.#directory, Buffer.from(outer + "\n"), current); current();
      const before = lstatSync(published.path, { bigint: true }), disk = readExactFileWithIdentity(published.path, LEGACY_ARTIFACT_BYTES), after = lstatSync(published.path, { bigint: true });
      check(token(before) === token(after) && same(physical(after), disk.identity) && same(disk.identity, published.identity) && byteHash(disk.bytes) === published.sha256); current();
      this.#artifactToken = token(after); this.#artifactIdentity = disk.identity; this.#artifactBytes = disk.bytes.length;
      const final = source.snapshot(); this.#value = freeze(value); this.#window = copy(final.window); this.#lastUtc = final.observedAtUtcMs; this.#lastHr = BigInt(final.observedAtMonotonicNs);
      this.#ref = Object.freeze({ path: published.path, sha256: published.sha256, kind: "finite-starting-equity-baseline.v1" }); current(); this.assertInitialCurrent(this.#ref); return this.#ref;
    } catch { this.#ref = undefined; this.#value = undefined; this.#expired = true; throw Error("finite-legacy-baseline: verification-refused"); }
    finally { reads?.close(); }
  }
  resolveHistorical(ref: Artifact): Readonly<LegacyBaselineObservation> {
    try { this.#owned(); check(ref === this.#ref); this.#artifact(); this.#owned(); this.#namedArtifact(); return this.#value!; }
    catch { throw Error("finite-legacy-baseline: verification-refused"); }
  }
  assertInitialCurrent(ref: Artifact): void {
    try { this.#clock(); this.resolveHistorical(ref); this.#clock(); }
    catch { this.#expired = true; throw Error("finite-legacy-baseline: verification-refused"); }
  }
}
const observeMethod = FiniteLegacyBaselineSource.prototype.observe, historicalMethod = FiniteLegacyBaselineSource.prototype.resolveHistorical, currentMethod = FiniteLegacyBaselineSource.prototype.assertInitialCurrent;
Object.freeze(FiniteLegacyBaselineSource.prototype);
export function assertFiniteLegacyBaselineSource(source: FiniteLegacyBaselineSource, options: LegacyBaselineOptions): void {
  try { const r = owners.get(source); check(r && r.pins === bindings(options) && r.retirement === options.retirement && r.ref === options.retirementRef); r!.current(); }
  catch { throw Error("finite-legacy-baseline: verification-refused"); }
}
