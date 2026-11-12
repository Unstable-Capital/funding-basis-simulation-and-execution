/**
 * The authorization ledger is an fsynced event chain, not an editable spending counter.
 * Replay performs every accounting transition; a snapshot never authorizes a send.
 * The execution adapter must verify receipts/fills and durable engine intents. This module
 * verifies their identity, conservation and budget consequences independently of that adapter.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { types as nodeTypes } from "node:util";
import type { Journal } from "../state/journal.ts";
import { boundedCanonicalJson as canonicalJson, CONTRACT_LIMITS, parseContract, parseContractBytes } from "./contracts.ts";
import { parseUtc, signedUsd, usd, usdString } from "./primitives.ts";
import type { ActionKey, Anchor, Artifact, BudgetLedgerEvent, BudgetLedgerRecord, CostIdentity, GroupReservation, ImportedSpend, Ledger, NativeLiability, NativeReserve, ProcessIdentity, Reservation, RunManifest } from "./types.ts";
import type { CostVerificationContext, OutcomeVerificationContext, VerifiedActionOutcome, GroupProof, LedgerHead, LedgerPayload, LedgerProjection, LedgerReplayOptions, LedgerReplayCursor, LedgerStage, ReservationProof, VerifiedCost, VerifiedLedgerProjection } from "./ledger-types.ts";
export type { LedgerPayload, LedgerProjection, LedgerReplayOptions, ReservationProof, GroupProof, VerifiedCost } from "./ledger-types.ts";
import { assertFiniteSession, type FiniteStorageSession } from "./finite-storage.ts";
import { fileFloor, publishJson, type FileFloor } from "./finite-storage-io.ts";
const FINITE_ACCESS = Symbol("finite-ledger-factory");

type Payload<T extends LedgerPayload["type"]> = Extract<LedgerPayload, { type: T }>;
type Bound = { reservation: Reservation; binding?: Payload<"allocation-bound">; permit?: Payload<"submission-permitted">; costs: CostIdentity[]; released: boolean; nativeReflected: Map<string, bigint> };
type Group = { value: GroupReservation; closed: boolean };
type Stage = LedgerStage & { binding: Payload<"stage-bound">; intent: RunManifest };
type State = {
  events: BudgetLedgerEvent[]; auth?: Payload<"authorization-imported">; campaign?: Payload<"campaign-opened">;
  imports: Map<string, ImportedSpend>; groups: Map<string, Group>; reservations: Map<string, Bound>;
  stages: Map<string, Stage>; costs: Map<string, CostIdentity>; costSources: Map<string, string>;
  requests: Map<string, BudgetLedgerEvent>; recognized: bigint; high: bigint; peak: bigint;
  loss: bigint | null; lossStatus: Ledger["lossCrossCheckStatus"]; nativeGas: bigint | null;
  requiredExit: bigint; native: NativeReserve[]; reserveSet: boolean; violations: Set<string>;
};

const fail = (message: string): never => { throw new Error(`soak ledger: ${message}`); };
const check: (condition: unknown, message: string) => asserts condition = (c, m) => { if (!c) fail(m); };
const max = (...v: bigint[]) => v.reduce((a, b) => a > b ? a : b, 0n);
const min = (a: bigint, b: bigint) => a < b ? a : b;
const sum = (v: Iterable<bigint>) => [...v].reduce((a, b) => a + b, 0n);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => sha(Buffer.from(canonicalJson(value)));
const MAX_LEDGER_BYTES = 64 * 1024 * 1024;
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;
function readBounded(path: string, limit: number = CONTRACT_LIMITS.bytes): Buffer {
  const stat = statSync(path); check(stat.isFile() && stat.size <= limit, "file exceeds ledger read bound");
  const bytes = readFileSync(path); check(bytes.length <= limit, "file grew beyond ledger read bound"); return bytes;
}
const clone = <T>(value: T): T => structuredClone(value);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const unique = (v: string[], name: string) => check(new Set(v).size === v.length, `${name} contains duplicates`);
const nativeKey = (n: Pick<NativeLiability, "network" | "chainId" | "asset" | "decimals">) => `${n.network}:${n.chainId}:${n.asset}:${n.decimals}`;
const keyIdentity = (key: ActionKey | null) => canonicalJson(key === null ? null : Object.fromEntries(Object.entries(key).map(([k, v]) => [k, typeof v === "string" && v.startsWith("0x") ? v.toLowerCase() : v])));
const allocationId = (group: string, allocation: string) => `allocation-${digest([group, allocation])}`;
const ordinary = (g: GroupReservation) => g.purpose === "ordinary";
const isArtifact = (v: unknown): v is Artifact => typeof v === "object" && v !== null && "path" in v && "sha256" in v && "kind" in v;

/** Paths are locations, not economic identity. The exact bytes at every supplied location still have to verify. */
function identity(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(identity);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => !(isArtifact(value) && k === "path")).map(([k, v]) => [k, identity(v)]));
  return value;
}
function equivalent(a: unknown, b: unknown): boolean { return same(identity(a), identity(b)); }

export function ledgerEventDigest(event: Omit<BudgetLedgerEvent, "eventSha256"> | BudgetLedgerEvent): string {
  const { eventSha256: _ignored, ...body } = JSON.parse(canonicalJson(event)) as BudgetLedgerEvent;
  return digest(body);
}

function requestKey(p: LedgerPayload): string | undefined {
  switch (p.type) {
    case "authorization-imported": return `authorization:${p.authorizationId}`;
    case "campaign-opened": return `campaign:${p.campaignId}`;
    case "stage-bound": return `stage:${p.stageId}`;
    case "stage-closed": return `closure:${p.stageId}`;
    case "group-reserved": case "cleanup-reserve-converted": return `group:${p.group.groupId}`;
    case "group-closed": return `group-close:${p.groupId}`;
    case "allocation-bound": return `binding:${p.reservationId}`;
    case "submission-permitted": return `permit:${p.permitId}`;
    case "cost-recognized": return `cost:${p.cost.costId}`;
    case "reservation-outcome-proved": return `outcome:${p.reservationId}`;
    case "reservation-released": return `release:${p.reservationId}`;
    default: return undefined;
  }
}

function bytesOf(ref: Artifact, o: LedgerReplayOptions): Uint8Array {
  const bytes = o.readArtifact ? o.readArtifact(clone(ref)) : readBounded(ref.path);
  check(nodeTypes.isUint8Array(bytes), "artifact verifier must return synchronous bytes");
  const size = Reflect.apply(byteLengthOf, bytes, []) as number;
  check(size <= CONTRACT_LIMITS.bytes, "artifact exceeds bounded input size");
  const snapshot = new Uint8Array(size); Uint8Array.prototype.set.call(snapshot, bytes);
  check(sha(snapshot) === ref.sha256, `artifact digest changed: ${ref.kind}`);
  return snapshot;
}
function artifacts(value: unknown, o: LedgerReplayOptions): void {
  if (isArtifact(value)) { bytesOf(value, o); return; }
  if (value && typeof value === "object") for (const v of Object.values(value)) artifacts(v, o);
}
function anchor(a: Anchor, e: BudgetLedgerEvent, o: LedgerReplayOptions): void {
  check(a.seq <= e.journalAnchor.seq, "anchor is beyond event journal prefix");
  if (a.seq === e.journalAnchor.seq) check(a.prefixSha256 === e.journalAnchor.prefixSha256, "conflicting journal prefix");
  check(parseUtc(a.observedAt) <= parseUtc(e.at), "future journal observation");
  if (o.verifyJournalAnchor) check(o.verifyJournalAnchor(clone(a)) === undefined, "journal anchor verifier must complete synchronously");
}
function stageOf(s: State, id: string, campaignId?: string): Stage {
  check(s.campaign && (campaignId === undefined || campaignId === s.campaign.campaignId), "wrong campaign");
  const st = s.stages.get(id); check(st, `unbound stage ${id}`); return st;
}
function reservationOf(s: State, id: string): Bound { const r = s.reservations.get(id); check(r, `unknown reservation ${id}`); return r; }
function groupOf(s: State, id: string): Group { const g = s.groups.get(id); check(g, `unknown group ${id}`); return g; }
function leaseValid(st: Stage, generation: number, at: string, until?: string): void {
  const l = st.lease;
  check(generation === l.generation, "stale lease generation");
  check(parseUtc(l.renewedAt) <= parseUtc(at) && parseUtc(at) < parseUtc(l.expiresAt), "lease expired or not yet issued");
  if (until) check(parseUtc(at) < parseUtc(until) && parseUtc(until) <= parseUtc(l.expiresAt), "permit exceeds lease or is expired");
}
function validateLease(l: Stage["lease"], e: BudgetLedgerEvent): void {
  check(parseUtc(l.issuedAt) <= parseUtc(l.renewedAt) && parseUtc(l.renewedAt) <= parseUtc(e.at) && parseUtc(e.at) < parseUtc(l.expiresAt), "invalid lease times");
  check(l.fenceEventSeq < e.eventSeq, "lease fence is beyond committed ledger");
}
function nativeValid(n: NativeLiability, at: string, fresh: boolean): void {
  check(BigInt(n.recognizedUnits) <= BigInt(n.ceilingUnits), "native recognized units exceed ceiling");
  if (fresh) {
    check(n.status === "bounded" && n.fxCeilingUsdPerToken !== null && n.valuationObservedAt !== null && n.valuationExpiresAt !== null && n.valuationEvidence !== null, "ordinary native liability is unpriced");
    check(parseUtc(n.valuationObservedAt) <= parseUtc(at) && parseUtc(at) < parseUtc(n.valuationExpiresAt), "native valuation expired or future");
  }
}
function nativeValue(n: NativeLiability): bigint {
  if (n.fxCeilingUsdPerToken === null) return 0n;
  const denom = 10n ** BigInt(n.decimals);
  return (BigInt(n.ceilingUnits) * usd(n.fxCeilingUsdPerToken) + denom - 1n) / denom;
}
function nativeOutstanding(r: Bound, key: string): bigint {
  const n = r.reservation.nativeLiabilities.find((x) => nativeKey(x) === key);
  return !n || r.released ? 0n : max(0n, BigInt(n.ceilingUnits) - (r.nativeReflected.get(key) ?? 0n));
}
const outstanding = (s: State) => sum([...s.reservations.values()].map((r) => r.reservation.outstandingUsd === null ? 0n : usd(r.reservation.outstandingUsd)));
const allocatedExit = (s: State) => sum([...s.reservations.values()].filter((r) => groupOf(s, r.reservation.groupId).value.purpose === "cleanup").map((r) => r.reservation.outstandingUsd === null ? 0n : usd(r.reservation.outstandingUsd)));
const imported = (s: State) => max(usd(s.auth!.historicalFloorUsd), sum([...s.imports.values()].map((i) => usd(i.spentUsd))));
const unallocatedExit = (s: State) => max(0n, s.requiredExit - allocatedExit(s));
const available = (s: State) => min(usd(s.campaign!.campaignCapUsd) - s.high - outstanding(s), usd(s.auth!.totalCapUsd) - imported(s) - s.high - outstanding(s)) - unallocatedExit(s);

function freshNativeRoom(s: State, additions: NativeLiability[], at: string, conversion: boolean, maximumAgeSeconds: number): void {
  for (const key of new Set([...additions.map(nativeKey), ...s.native.map(nativeKey), ...[...s.reservations.values()].flatMap((r) => r.reservation.nativeLiabilities.filter((n) => nativeOutstanding(r, nativeKey(n)) > 0n).map(nativeKey))])) {
    const n = s.native.find((x) => nativeKey(x) === key); check(n, `missing native balance/reserve ${key}`);
    check(n.balanceUnits !== null && n.balanceObservedAt !== null && n.balanceEvidence !== null && n.valuationExpiresAt !== null, "unknown native balance");
    check(parseUtc(n.balanceObservedAt) <= parseUtc(at) && parseUtc(n.valuationExpiresAt) > parseUtc(at), "stale native balance valuation");
    check(parseUtc(at) - parseUtc(n.balanceObservedAt) <= maximumAgeSeconds * 1000, "native balance observation too old");
    const add = sum(additions.filter((x) => nativeKey(x) === key).map((x) => BigInt(x.ceilingUnits)));
    if (conversion) check(add <= max(0n, BigInt(n.requiredExitUnits) - BigInt(n.allocatedExitUnits)), "cleanup native conversion exceeds reserved units");
    const reserved = sum([...s.reservations.values()].map((r) => nativeOutstanding(r, key)));
    const seenCosts = new Set<string>();
    const spentSince = sum(s.events.flatMap((e) => {
      if (e.payload.type !== "cost-recognized" || seenCosts.has(e.payload.cost.costId)) return [];
      const c = e.payload.cost; seenCosts.add(c.costId);
      return parseUtc(e.at) >= parseUtc(n.balanceObservedAt!) && c.chainId === n.chainId && c.nativeAsset === n.asset && c.decimals === n.decimals ? [BigInt(c.amountUnits)] : [];
    }));
    const extraExit = max(0n, BigInt(n.requiredExitUnits) - BigInt(n.allocatedExitUnits) - (conversion ? add : 0n));
    check(BigInt(n.balanceUnits) >= reserved + spentSince + add + extraExit + BigInt(n.minimumBalanceUnits), `insufficient native units ${key}`);
  }
}

function validatePermit(s: State, p: Payload<"submission-permitted">, e: BudgetLedgerEvent, o: LedgerReplayOptions): Bound {
  const r = reservationOf(s, p.reservationId), group = groupOf(s, r.reservation.groupId), g = group.value, st = stageOf(s, g.stageId);
  check(!r.released && r.binding && p.bindingEventSeq === r.reservation.bindingEventSeq && keyIdentity(p.signedKey) === keyIdentity(r.reservation.signedKey), "permit does not bind this signed key");
  check(!r.permit || equivalent(r.permit, p), "a signed key cannot acquire a second permit");
  check(p.purpose === g.purpose && !st.closed && !group.closed, "permit purpose/stage/group mismatch");
  if (p.purpose === "ordinary") {
    check(!st.stopped && s.violations.size === 0, "ordinary submission after stop/violation");
    check(s.reserveSet && s.lossStatus !== "stale" && ![...s.reservations.values()].some((r) => r.reservation.outstandingUsd === null), "ordinary submission accounting is stale/unbounded");
    check(parseUtc(e.at) - parseUtc(g.stateAnchor.observedAt) <= st.intent.maxAccountingAgeSeconds * 1000, "ordinary submission state evidence is stale");
    check(available(s) >= 0n, "ordinary submission exceeds current authorization/exit reserve");
    freshNativeRoom(s, [], e.at, false, st.intent.maxAccountingAgeSeconds);
    leaseValid(st, p.leaseGeneration, e.at, p.notAfter);
  } else check(p.leaseGeneration === st.lease.generation && parseUtc(e.at) < parseUtc(p.notAfter), "protective permit identity/expiry mismatch");
  check(parseUtc(p.notAfter) <= parseUtc(g.expiresAt), "permit exceeds group expiry");
  if (p.purpose === "ordinary") for (const n of r.reservation.nativeLiabilities) {
    nativeValid(n, e.at, true); check(parseUtc(p.notAfter) <= parseUtc(n.valuationExpiresAt!), "permit exceeds native valuation expiry");
  }
  if ("expiresAt" in p.signedKey && p.signedKey.expiresAt) check(parseUtc(p.notAfter) <= parseUtc(p.signedKey.expiresAt), "permit exceeds signed request expiry");
  anchor(p.journalIntentAnchor, e, o); check(p.journalIntentAnchor.seq >= g.stateAnchor.seq, "permit intent predates group");
  check(o.verifyJournalAnchor && o.verifyJournalIntent, "submission needs durable engine-intent verifier");
  check(o.verifyJournalIntent(clone(p.journalIntentAnchor), clone(p.signedKey), p.bindingEventSeq) === undefined, "journal intent verifier must complete synchronously");
  return r;
}

function reserveGroup(s: State, g: GroupReservation, e: BudgetLedgerEvent, conversion: boolean): void {
  const st = stageOf(s, g.stageId, g.campaignId);
  check(!s.groups.has(g.groupId), "duplicate group identity");
  check(!st.closed, "group after stage closure");
  check(g.configSha256 === st.intent.build.configSha256, "group config mismatch");
  check(g.reservedAt === e.at && parseUtc(g.expiresAt) > parseUtc(e.at), "invalid reservation window");
  anchor(g.stateAnchor, e, {});
  unique(g.allocations.map((a) => a.allocationId), "group allocations");
  const ids = new Set(g.allocations.map((a) => a.allocationId));
  const visited = new Set<string>(), visiting = new Set<string>();
  const visit = (id: string) => {
    check(!visiting.has(id), "cyclic group dependencies"); if (visited.has(id)) return;
    visiting.add(id);
    const a = g.allocations.find((x) => x.allocationId === id)!;
    unique(a.dependsOnAllocationIds, "allocation dependencies");
    for (const parent of a.dependsOnAllocationIds) { check(ids.has(parent), "dependency outside group"); visit(parent); }
    visiting.delete(id); visited.add(id);
  };
  for (const a of g.allocations) {
    visit(a.allocationId); unique(a.nativeLiabilities.map(nativeKey), "native liabilities");
    for (const n of a.nativeLiabilities) { nativeValid(n, e.at, ordinary(g)); check(n.recognizedUnits === "0", "new allocation already recognizes native cost"); }
    if (a.ceilingUsd !== null) check(usd(a.ceilingUsd) >= sum(a.nativeLiabilities.map(nativeValue)), "USD allowance under native valuation");
  }
  const bounded = g.allocations.every((a) => a.ceilingUsd !== null);
  check(bounded ? g.ceilingUsd !== null && usd(g.ceilingUsd) === sum(g.allocations.map((a) => usd(a.ceilingUsd!))) : g.ceilingUsd === null, "group/child allocation conservation");
  check(usd(g.requiredExitReserveUsd) === s.requiredExit, "group exit reserve differs from current reserve");
  if (ordinary(g)) {
    check(!st.stopped && s.violations.size === 0, "ordinary group after stop or accounting violation");
    check(s.reserveSet && bounded, "ordinary group needs bounded cost and exit reserve");
    check(s.lossStatus !== "stale" && parseUtc(e.at) - parseUtc(g.stateAnchor.observedAt) <= st.intent.maxAccountingAgeSeconds * 1000, "ordinary accounting evidence is stale");
    check(![...s.reservations.values()].some((r) => r.reservation.outstandingUsd === null), "unbounded prior liability");
    leaseValid(st, g.leaseGeneration, e.at, g.expiresAt);
    check(available(s) >= usd(g.ceilingUsd!), "ordinary group exceeds available authorization");
    freshNativeRoom(s, g.allocations.flatMap((a) => a.nativeLiabilities), e.at, false, st.intent.maxAccountingAgeSeconds);
  } else {
    check(g.purpose !== "cleanup" || conversion, "cleanup must convert reserved exit allowance");
    if (conversion) freshNativeRoom(s, g.allocations.flatMap((a) => a.nativeLiabilities), e.at, true, st.intent.maxAccountingAgeSeconds);
  }
  s.groups.set(g.groupId, { value: clone(g), closed: false });
  for (const a of g.allocations) {
    const id = allocationId(g.groupId, a.allocationId);
    s.reservations.set(id, { reservation: {
      reservationId: id, groupId: g.groupId, allocationId: a.allocationId, economicCostIdentity: id, stageId: g.stageId,
      episodeId: null, stepIndex: null, attempt: null, signedKey: null, actionOutcome: "never-submitted", bindingEventSeq: null,
      journalIntentAnchor: null, status: "allocated", ceilingUsd: a.ceilingUsd, recognizedCostUsd: "0", outstandingUsd: a.ceilingUsd,
      nativeLiabilities: clone(a.nativeLiabilities), evidence: clone(a.boundEvidence), releaseProof: null, updatedAt: e.at,
    }, costs: [], released: false, nativeReflected: new Map() });
  }
}

function proofResult(value: unknown): unknown {
  if (nodeTypes.isPromise(value)) { void value.catch(() => {}); return fail("proof verifier must complete synchronously"); }
  return JSON.parse(canonicalJson(value));
}
function facts(s: State, r: Bound, proof: Artifact, kind: "cost-reflection" | "reservation-release", e: BudgetLedgerEvent, o: LedgerReplayOptions): ReservationProof {
  check(o.verifyProof, "settlement needs an execution proof verifier");
  const f = proofResult(o.verifyProof({ kind, event: clone(e), reservation: clone(r.reservation) }, bytesOf(proof, o))) as ReservationProof | GroupProof | VerifiedActionOutcome;
  check(!("kind" in f), "outcome-only facts cannot prove financial release or reflection");
  check("reservationId" in f && f.reservationId === r.reservation.reservationId && f.economicCostIdentity === r.reservation.economicCostIdentity && same(f.signedKey, r.reservation.signedKey), "settlement proof identity mismatch");
  unique(f.costIds, "proof cost IDs"); unique(f.nativeUnused.map(nativeKey), "proof native unused");
  for (const id of f.costIds) check(s.costs.get(id)?.reservationId === f.reservationId, "proof references another/unknown cost");
  check(usd(f.recognizedUsd) === sum(f.costIds.map((id) => usd(s.costs.get(id)!.chargedUsd))), "proof recognized total mismatch");
  if (r.binding) check(f.outcome !== "never-submitted", "bound key cannot use never-submitted proof");
  else check(f.outcome === "never-submitted", "unbound allocation cannot have applied outcome");
  if (r.reservation.actionOutcome === "applied" || r.reservation.actionOutcome === "not-applied") check(r.reservation.actionOutcome === f.outcome, "contradicting final action outcome");
  return f;
}

/** A closed allocation's never-submitted residual is distinct from every child ever bound to it.
 * Conservation is already established by full replay: binding transfers USD/native ceilings from
 * this parent into retained children; repricing adjusts the selected reservation and allocation USD together.
 * Costs, outcomes, releases and emitted-inventory compaction never erase those child ceilings.
 * No external proof callback or compacted projection supplies these historical facts.
 */
function closedParent(s: State, r: Bound, e: BudgetLedgerEvent): void {
  const p = r.reservation, g = groupOf(s, p.groupId), close = s.requests.get(`group-close:${p.groupId}`);
  check(g.closed && close?.payload.type === "group-closed" && close.payload.groupId === p.groupId && close.eventSeq < e.eventSeq,
    "parent remainder requires prior verified group closure");
  const id = allocationId(p.groupId, p.allocationId);
  check(g.value.allocations.some(a => a.allocationId === p.allocationId) && p.reservationId === id && p.economicCostIdentity === id &&
    p.signedKey === null && p.bindingEventSeq === null && p.journalIntentAnchor === null && !r.binding && !r.permit &&
    r.costs.length === 0 && r.nativeReflected.size === 0 && p.actionOutcome === "never-submitted" && p.recognizedCostUsd === "0" &&
    p.ceilingUsd !== null && p.outstandingUsd !== null && usd(p.outstandingUsd) === usd(p.ceilingUsd) && p.nativeLiabilities.every(n => BigInt(n.recognizedUnits) === 0n),
    "parent remainder is not an untouched allocation residual");
}

function recalculate(s: State): void {
  s.high = max(s.high, s.recognized, s.lossStatus === "valid" && s.loss !== null && s.nativeGas !== null ? s.loss + s.nativeGas : 0n);
  s.peak = max(s.peak, s.high + outstanding(s));
  if (s.auth && s.campaign) {
    if (s.high + outstanding(s) > usd(s.campaign.campaignCapUsd)) s.violations.add("campaign-cap-exceeded");
    if (imported(s) + s.high + outstanding(s) > usd(s.auth.totalCapUsd)) s.violations.add("authorization-cap-exceeded");
  }
}

/** Only the emitted inventory is compacted. Replay identities, costs and cumulative accounting retain history. */
function dischargedGroups(s: State, accountingIds: ReadonlySet<string>): Set<string> {
  const byGroup = new Map<string, Bound[]>();
  for (const r of s.reservations.values()) {
    const rows = byGroup.get(r.reservation.groupId) ?? [];
    rows.push(r); byGroup.set(r.reservation.groupId, rows);
  }
  const discharged = new Set<string>();
  for (const [id, g] of s.groups) {
    const rows = byGroup.get(id);
    if (!g.closed || !rows?.length) continue;
    if (rows.every(r => {
      const x = r.reservation;
      if (accountingIds.has(x.reservationId) || x.outstandingUsd === null || usd(x.outstandingUsd) !== 0n || x.nativeLiabilities.some(n => nativeOutstanding(r, nativeKey(n)) > 0n)) return false;
      if (r.released) return x.releaseProof !== null && (r.binding ? x.actionOutcome === "applied" || x.actionOutcome === "not-applied" : x.actionOutcome === "never-submitted");
      // Binding consumes a parent's allowance but does not release the parent. A closed group prevents any
      // future binding; only its completely consumed, never-submitted zero-valued parent may be omitted.
      return !r.binding && !r.permit && x.signedKey === null && x.journalIntentAnchor === null && x.actionOutcome === "never-submitted" && x.ceilingUsd !== null && usd(x.ceilingUsd) === 0n && usd(x.recognizedCostUsd) === 0n && r.costs.length === 0 && x.nativeLiabilities.every(n => n.ceilingUnits === "0" && n.recognizedUnits === "0");
    })) discharged.add(id);
  }
  return discharged;
}

function project(s: State): BudgetLedgerRecord | undefined {
  if (!s.auth || !s.campaign) return undefined;
  const last = s.events.at(-1)!;
  const rs = [...s.reservations.values()].map((r) => clone(r.reservation));
  const unbounded = rs.filter((r) => r.outstandingUsd === null).map((r) => r.reservationId);
  const unpriced = rs.filter((r) => r.status === "unpriced" || r.nativeLiabilities.some((n) => n.status === "unpriced")).map((r) => r.reservationId);
  const estimated = unpriced.length > 0 || s.lossStatus !== "valid";
  const snapshot: Ledger = {
    eventSeq: last.eventSeq, eventChainSha256: last.eventSha256, importedPriorUsd: usdString(imported(s)),
    recognizedActionCostUsd: usdString(s.recognized), finalizedActionCostUsd: usdString(sum([...s.reservations.values()].filter((r) => r.released).flatMap((r) => r.costs.map((c) => usd(c.chargedUsd))))),
    lossCrossCheckUsd: s.loss === null ? null : usdString(s.loss), lossCrossCheckStatus: s.lossStatus, nativeGasUsd: s.nativeGas === null ? null : usdString(s.nativeGas),
    newSpendHighWaterUsd: usdString(s.high), outstandingReservationUsd: usdString(outstanding(s)), unpricedReservationIds: unpriced, unboundedReservationIds: unbounded,
    campaignCommittedUsd: usdString(s.high + outstanding(s)), totalCommittedUsd: usdString(imported(s) + s.high + outstanding(s)), commitmentPeakUsd: usdString(s.peak),
    requiredExitReserveUsd: usdString(s.requiredExit), allocatedExitReservationUsd: usdString(allocatedExit(s)), dynamicExitReserveUsd: usdString(unallocatedExit(s)), nextUnreservedGroupUsd: "0",
    availableForOrdinaryUsd: usdString(available(s)), accountingStatus: unbounded.length || s.violations.size ? "incomplete" : s.lossStatus === "stale" ? "stale" : estimated ? "estimated-conservative" : "complete",
    observedAt: last.at, sourceJournal: clone(last.journalAnchor), nativeReserves: clone(s.native),
  };
  const discharged = dischargedGroups(s, new Set([...unpriced, ...unbounded]));
  return parseContract("budget-ledger", {
    schemaVersion: 1, kind: "soak-budget-ledger.v1", authorizationId: s.auth.authorizationId, identity: clone(s.campaign.identity), totalCapUsd: s.auth.totalCapUsd,
    campaignCapUsd: s.campaign.campaignCapUsd, historicalFloorUsd: s.auth.historicalFloorUsd, importedRuns: [...s.imports.values()].map(clone), campaignId: s.campaign.campaignId,
    snapshot, groups: [...s.groups.values()].filter(g => !discharged.has(g.value.groupId)).map(g => clone(g.value)), reservations: rs.filter(r => !discharged.has(r.groupId)), lastEventSha256: last.eventSha256, updatedAt: last.at,
  });
}

function apply(s: State, e: BudgetLedgerEvent, o: LedgerReplayOptions): void {
  const p = e.payload;
  artifacts(p, o);
  const rk = requestKey(p), old = rk && s.requests.get(rk);
  if (old) { check(equivalent(old.payload, p), `conflicting duplicate ${rk}`); return; }
  if (rk) s.requests.set(rk, e);
  if (p.type !== "authorization-imported") check(s.auth, "authorization must be imported first");
  if (p.type !== "authorization-imported" && p.type !== "campaign-opened") check(s.campaign, "campaign must be opened first");
  switch (p.type) {
    case "authorization-imported": {
      check(!s.auth && p.authorizationId === e.authorizationId, "authorization changed");
      check(usd(p.totalCapUsd) <= usd("30"), "authorization cap exceeds reviewed $30");
      unique(p.imports.map((x) => x.sourceRunId), "historical imports");
      for (const i of p.imports) s.imports.set(i.sourceRunId, clone(i));
      s.auth = clone(p); break;
    }
    case "campaign-opened": {
      check(!s.campaign, "a second campaign cannot reset costs");
      check(usd(p.campaignCapUsd) <= usd("15") && usd(p.campaignCapUsd) <= usd(s.auth!.totalCapUsd), "campaign cap exceeds reviewed allowance");
      anchor(p.anchor, e, o); s.campaign = clone(p); break;
    }
    case "stage-bound": {
      check(p.campaignId === s.campaign!.campaignId, "wrong campaign");
      check(![...s.stages.values()].some((x) => !x.closed), "previous stage is not closed");
      check(![...s.reservations.values()].some((r) => r.reservation.actionOutcome === "pending" || r.reservation.actionOutcome === "unknown" || r.reservation.status === "key-bound"), "previous stage has unsettled keys");
      const m = parseContractBytes("manifest", bytesOf(p.manifest, o));
      check(m.stageId === p.stageId && m.campaignId === p.campaignId && same(m.identity, s.campaign!.identity), "stage manifest identity mismatch");
      check(m.budget.authorizationId === s.auth!.authorizationId && usd(m.budget.totalCapUsd) === usd(s.auth!.totalCapUsd) && usd(m.budget.campaignCapUsd) === usd(s.campaign!.campaignCapUsd) && usd(m.budget.historicalFloorUsd) === usd(s.auth!.historicalFloorUsd), "stage changed authorization floors/caps");
      check(equivalent([...m.budget.importedRuns].sort((a, b) => a.sourceRunId.localeCompare(b.sourceRunId)), [...s.imports.values()].sort((a, b) => a.sourceRunId.localeCompare(b.sourceRunId))), "stage changed historical imports");
      check(p.window.plannedStartAt === m.plannedStartAt && parseUtc(p.window.startupDeadlineAt) === parseUtc(m.plannedStartAt) + m.startupDeadlineSeconds * 1000, "stage reset startup window");
      validateLease(p.supervisorLease, e);
      const { coordinatorLaunchReceipt: _receipt, ...intent } = m;
      const manifestIntentSha256 = digest(intent);
      check(p.supervisorLease.manifestIntentSha256 === manifestIntentSha256, "lease binds another manifest intent");
      s.stages.set(p.stageId, { stageId: p.stageId, manifest: clone(p.manifest),
        origin: { schemaVersion: 1, eventSeq: e.eventSeq, eventSha256: e.eventSha256, window: clone(p.window), manifest: clone(m), manifestIntentSha256 },
        lease: clone(p.supervisorLease), stopped: false, closed: false, reasonCodes: [], binding: clone(p), intent: m }); break;
    }
    case "lease-observed": {
      const st = stageOf(s, p.stageId, p.campaignId); validateLease(p.lease, e);
      check(!st.closed && p.lease.manifestIntentSha256 === st.lease.manifestIntentSha256, "lease for closed/wrong stage");
      check(p.lease.generation >= st.lease.generation && p.lease.previousLeaseSha256 === digest(st.lease), "lease regression or broken lease chain");
      if (p.lease.generation === st.lease.generation) check(same(p.lease.supervisor, st.lease.supervisor) && p.lease.leaseId === st.lease.leaseId && p.lease.issuedAt === st.lease.issuedAt, "lease identity changed without generation fence");
      else check(p.lease.fenceEventSeq >= st.lease.fenceEventSeq, "lease fencing regressed");
      check(parseUtc(p.lease.renewedAt) >= parseUtc(st.lease.renewedAt), "lease renewal regressed"); st.lease = clone(p.lease); break;
    }
    case "exit-reserve-updated": {
      anchor(p.stateAnchor, e, o);
      check(usd(p.allocatedExitReservationUsd) === allocatedExit(s), "exit allocation disagrees with ledger");
      const st = [...s.stages.values()].find((x) => !x.closed);
      check(st && usd(p.requiredExitReserveUsd) >= usd(st.intent.budget.minimumExitReserveUsd), "exit reserve below stage minimum");
      unique(p.nativeReserves.map(nativeKey), "native reserve identities");
      for (const n of p.nativeReserves) {
        const allocated = sum([...s.reservations.values()].filter((r) => groupOf(s, r.reservation.groupId).value.purpose === "cleanup").map((r) => nativeOutstanding(r, nativeKey(n))));
        check(BigInt(n.allocatedExitUnits) === allocated, "native exit allocation mismatch");
      }
      s.requiredExit = usd(p.requiredExitReserveUsd); s.native = clone(p.nativeReserves); s.reserveSet = true; break;
    }
    case "group-reserved": {
      check(p.priorLedgerDigest === e.previousEventSha256, "stale group admission head"); reserveGroup(s, p.group, e, false); break;
    }
    case "cleanup-reserve-converted": {
      check(p.priorLedgerDigest === e.previousEventSha256 && p.group.purpose === "cleanup", "cleanup conversion head/purpose mismatch");
      check(s.reserveSet && p.group.ceilingUsd !== null && usd(p.convertedUsd) === usd(p.group.ceilingUsd), "cleanup conversion amount mismatch");
      const before = unallocatedExit(s), converted = usd(p.convertedUsd);
      check(usd(p.exitReserveBeforeUsd) === before && converted <= before && usd(p.unallocatedExitReserveAfterUsd) === before - converted, "cleanup conversion does not conserve reserve");
      anchor(p.stateAnchor, e, o); reserveGroup(s, p.group, e, true);
      for (const n of s.native) n.allocatedExitUnits = String(BigInt(n.allocatedExitUnits) + sum(p.group.allocations.flatMap((a) => a.nativeLiabilities).filter((v) => nativeKey(v) === nativeKey(n)).map((v) => BigInt(v.ceilingUnits))));
      break;
    }
    case "allocation-bound": {
      const g = groupOf(s, p.groupId); check(!g.closed, "binding a closed group");
      const st = stageOf(s, g.value.stageId); check(!st.closed, "binding after stage closure");
      if (ordinary(g.value)) { check(!st.stopped, "binding ordinary action after stop"); leaseValid(st, g.value.leaseGeneration, e.at); }
      check(parseUtc(e.at) < parseUtc(g.value.expiresAt), "binding expired allowance");
      const parent = reservationOf(s, allocationId(p.groupId, p.allocationId)); check(!parent.released, "binding released allocation");
      const a = g.value.allocations.find((x) => x.allocationId === p.allocationId)!;
      const siblings = [...s.reservations.values()].filter((r) => r.binding && r.reservation.groupId === p.groupId && r.reservation.allocationId === p.allocationId);
      check(siblings.length < a.maximumAttempts && !siblings.some((r) => r.binding!.attemptId === p.attemptId), "attempt count/identity exceeded");
      check(!s.reservations.has(p.reservationId) && ![...s.reservations.values()].some((r) => r.binding?.economicCostIdentity === p.economicCostIdentity), "duplicate reservation/economic identity");
      check(![...s.reservations.values()].some((r) => r.binding && keyIdentity(r.reservation.signedKey) === keyIdentity(p.signedKey)), "same signed key must globally reuse its original reservation");
      if ("network" in p.signedKey) check(p.signedKey.network === s.campaign!.identity.network, "action key network mismatch");
      if (p.signedKey.kind === "evm") check(p.signedKey.chainId === s.campaign!.identity.chainId && p.signedKey.account.toLowerCase() === s.campaign!.identity.evmAccount.toLowerCase(), "EVM action identity mismatch");
      if (p.signedKey.kind === "hl-order" || p.signedKey.kind === "hl-action") check(p.signedKey.account.toLowerCase() === s.campaign!.identity.hlAccount.toLowerCase(), "HL action identity mismatch");
      check(parent.reservation.outstandingUsd !== null && usd(p.ceilingUsd) <= usd(parent.reservation.outstandingUsd), "attempt exceeds remaining child allowance");
      unique(p.nativeLiabilities.map(nativeKey), "bound native liabilities");
      for (const n of p.nativeLiabilities) {
        nativeValid(n, e.at, ordinary(g.value)); check(n.recognizedUnits === "0", "new binding has recognized units");
        const pn = parent.reservation.nativeLiabilities.find((v) => nativeKey(v) === nativeKey(n)); check(pn && BigInt(n.ceilingUnits) <= BigInt(pn.ceilingUnits), "attempt exceeds native allocation");
        check(same({ ...n, ceilingUnits: pn.ceilingUnits }, pn), "binding changed native valuation/identity");
        pn.ceilingUnits = String(BigInt(pn.ceilingUnits) - BigInt(n.ceilingUnits));
      }
      check(usd(p.ceilingUsd) >= sum(p.nativeLiabilities.map(nativeValue)), "binding USD under native liability");
      parent.reservation.outstandingUsd = parent.reservation.ceilingUsd = usdString(usd(parent.reservation.outstandingUsd) - usd(p.ceilingUsd)); parent.reservation.updatedAt = e.at;
      s.reservations.set(p.reservationId, { reservation: { ...clone(parent.reservation), reservationId: p.reservationId, economicCostIdentity: p.economicCostIdentity, signedKey: clone(p.signedKey), bindingEventSeq: e.eventSeq,
        status: "key-bound", ceilingUsd: p.ceilingUsd, outstandingUsd: p.ceilingUsd, nativeLiabilities: clone(p.nativeLiabilities), attempt: siblings.length, updatedAt: e.at }, binding: clone(p), costs: [], released: false, nativeReflected: new Map() }); break;
    }
    case "submission-permitted": {
      const r = validatePermit(s, p, e, o);
      r.permit = clone(p); r.reservation.journalIntentAnchor = clone(p.journalIntentAnchor); r.reservation.actionOutcome = "pending"; r.reservation.status = "permitted"; r.reservation.updatedAt = e.at; break;
    }
    case "cost-recognized": {
      const r = reservationOf(s, p.reservationId), c = p.cost;
      check(!r.released && r.binding && c.reservationId === p.reservationId && c.groupId === r.reservation.groupId && c.allocationId === r.reservation.allocationId && same(c.signedKey, r.reservation.signedKey), "cost identity mismatch");
      if (!r.permit) s.violations.add("cost-without-submission-permit");
      check(o.verifyCost, "cost recognition needs a stable external cost verifier");
      const bindingEvent = s.requests.get(`binding:${r.reservation.reservationId}`), permitEvent = r.permit ? s.requests.get(`permit:${r.permit.permitId}`) : null;
      check(bindingEvent?.payload.type === "allocation-bound" && bindingEvent.eventSeq === r.reservation.bindingEventSeq && bindingEvent.eventSeq < e.eventSeq,
        "missing historical cost binding");
      check(!r.permit || permitEvent?.payload.type === "submission-permitted" && permitEvent.eventSeq < e.eventSeq, "missing historical cost permit");
      const context = clone({ event: e, reservation: r.reservation, bindingEvent, permitEvent }) as CostVerificationContext;
      const verified = JSON.parse(canonicalJson(o.verifyCost(clone(c), c.evidence.map((a) => bytesOf(a, o)), context))) as VerifiedCost;
      check(typeof verified.externalCostId === "string" && verified.externalCostId.length > 0 && verified.externalCostId.length <= 512, "missing stable external cost identity");
      const expected: Omit<VerifiedCost, "externalCostId"> = { signedKey: c.signedKey, component: c.component, nativeAsset: c.nativeAsset, chainId: c.chainId, decimals: c.decimals, amountUnits: c.amountUnits, chargedUsd: c.chargedUsd, pricingStatus: c.pricingStatus };
      const { externalCostId, ...observed } = verified;
      check(same(observed, expected), "verified external cost facts disagree with event");
      if (c.component === "hl-fill-fee") check(c.signedKey.kind === "hl-order", "fill fee must identify its HL order");
      // Receipt components are singular per signed action; distinct HL fills additionally carry their immutable fill ID.
      const source = digest([keyIdentity(c.signedKey), c.component, c.nativeAsset, c.chainId, c.decimals, c.component === "hl-fill-fee" ? externalCostId : null]);
      check(!s.costSources.has(source), "same external cost component recognized under another cost ID");
      check(usd(p.priorRecognizedUsd) === usd(r.reservation.recognizedCostUsd) && usd(p.recognizedUsd) === usd(p.priorRecognizedUsd) + usd(c.chargedUsd), "partial cost totals do not conserve recognized cost");
      s.costs.set(c.costId, clone(c)); s.costSources.set(source, c.costId); r.costs.push(clone(c)); s.recognized += usd(c.chargedUsd);
      const before = r.reservation.outstandingUsd;
      if (p.recognizedReflectionProof) {
        const f = facts(s, r, p.recognizedReflectionProof, "cost-reflection", e, o);
        check(f.costIds.includes(c.costId) && usd(f.recognizedUsd) <= usd(p.recognizedUsd) && usd(f.releasedUnusedUsd) === 0n, "cost reflection proof cannot release unused liability");
        if (before !== null && p.remainingCeilingUsd !== null) check(usd(p.remainingCeilingUsd) >= max(0n, usd(before) - usd(c.chargedUsd)) && usd(p.remainingCeilingUsd) <= usd(before), "cost reflection reduced unrelated allowance");
        if (before === null) check(p.remainingCeilingUsd === null, "a cost observation cannot invent a bound for an unbounded liability");
        r.reservation.actionOutcome = f.outcome;
      } else check(p.remainingCeilingUsd === before, "unknown cost reflection must retain the full outstanding allowance");
      if (c.nativeAsset === "ETH" || c.nativeAsset === "HYPE") {
        const n = r.reservation.nativeLiabilities.find((n) => n.asset === c.nativeAsset && n.chainId === c.chainId && n.decimals === c.decimals);
        check(n, "native cost identity is not in reservation");
        n.recognizedUnits = String(BigInt(n.recognizedUnits) + BigInt(c.amountUnits));
        if (BigInt(n.recognizedUnits) > BigInt(n.ceilingUnits)) s.violations.add("native-cost-overrun");
        if (p.recognizedReflectionProof) r.nativeReflected.set(nativeKey(n), (r.nativeReflected.get(nativeKey(n)) ?? 0n) + BigInt(c.amountUnits));
      }
      r.reservation.recognizedCostUsd = p.recognizedUsd; r.reservation.outstandingUsd = p.remainingCeilingUsd;
      r.reservation.status = c.pricingStatus === "unpriced" ? "unpriced" : r.reservation.status;
      r.reservation.evidence.push(...clone(c.evidence)); r.reservation.updatedAt = e.at;
      if (r.reservation.ceilingUsd !== null && usd(p.recognizedUsd) > usd(r.reservation.ceilingUsd)) s.violations.add("actual-cost-overrun"); break;
    }
    case "reservation-outcome-proved": {
      const r = reservationOf(s, p.reservationId);
      check(r.binding && r.permit && !r.released && same(p.signedKey, r.reservation.signedKey), "outcome needs the original bound permitted key");
      const bindingEvent = s.requests.get(`binding:${p.reservationId}`), permitEvent = s.requests.get(`permit:${r.permit.permitId}`);
      check(bindingEvent?.payload.type === "allocation-bound" && bindingEvent.eventSeq === r.reservation.bindingEventSeq && bindingEvent.eventSeq < e.eventSeq &&
        permitEvent?.payload.type === "submission-permitted" && permitEvent.eventSeq < e.eventSeq, "missing original outcome binding or permit");
      check(o.verifyProof, "outcome needs an execution proof verifier");
      const context = clone({ bindingEvent, permitEvent, knownCosts: r.costs }) as OutcomeVerificationContext;
      const verified = proofResult(o.verifyProof({ kind: "reservation-outcome", event: clone(e), reservation: clone(r.reservation) }, bytesOf(p.proof, o), context)) as VerifiedActionOutcome;
      check(same(verified, { kind: "verified-action-outcome.v1", reservationId: r.reservation.reservationId,
        economicCostIdentity: r.reservation.economicCostIdentity, signedKey: r.reservation.signedKey, outcome: p.outcome }), "terminal outcome proof mismatch");
      check(!["applied", "not-applied"].includes(r.reservation.actionOutcome) || r.reservation.actionOutcome === p.outcome, "contradicting final action outcome");
      // No fee observation, reflection, release, native mutation or new dispatch entitlement.
      r.reservation.actionOutcome = p.outcome; break;
    }
    case "reservation-released": {
      const r = reservationOf(s, p.reservationId); check(!r.released && same(p.signedKey, r.reservation.signedKey), "release identity mismatch");
      if (!r.binding) closedParent(s, r, e);
      const f = facts(s, r, p.proof, "reservation-release", e, o);
      check(same([...f.costIds].sort(), [...p.finalCostIds].sort()) && same([...p.finalCostIds].sort(), r.costs.map((c) => c.costId).sort()), "release must retain all incurred costs");
      check(usd(p.retainedCostUsd) === usd(r.reservation.recognizedCostUsd) && usd(f.recognizedUsd) === usd(p.retainedCostUsd), "release erased retained cost");
      check(r.reservation.outstandingUsd !== null && r.reservation.ceilingUsd !== null && usd(p.releasedUnusedUsd) === max(0n, usd(r.reservation.ceilingUsd) - usd(r.reservation.recognizedCostUsd)) && usd(f.releasedUnusedUsd) === usd(p.releasedUnusedUsd), "release amount not proven unused");
      // The final proof may also resolve a deliberately retained overlap with a previously recognized cost.
      check(usd(p.releasedUnusedUsd) <= usd(r.reservation.outstandingUsd) && usd(p.releasedUnusedUsd) + usd(p.retainedCostUsd) >= usd(r.reservation.outstandingUsd), "release leaves unexplained liability");
      check(p.reason === "never-bound-never-submitted" ? !r.binding && f.outcome === "never-submitted" : p.reason === "proven-not-applied" ? f.outcome === "not-applied" : f.outcome === "applied", "release reason contradicts outcome");
      check(!r.costs.some((c) => c.pricingStatus === "unpriced"), "unpriced cost must retain its bounded liability");
      const unused = r.reservation.nativeLiabilities.map((n) => ({ chainId: n.chainId, network: n.network, asset: n.asset, decimals: n.decimals, units: String(max(0n, BigInt(n.ceilingUnits) - BigInt(n.recognizedUnits))) }));
      check(same([...f.nativeUnused].sort((a,b) => nativeKey(a).localeCompare(nativeKey(b))), unused.sort((a,b) => nativeKey(a).localeCompare(nativeKey(b)))), "native release is not identity/amount matched");
      r.released = true; r.reservation.outstandingUsd = "0"; r.reservation.actionOutcome = f.outcome === "never-submitted" ? "never-submitted" : f.outcome;
      r.reservation.status = f.outcome === "applied" ? "settled" : "released-not-applied"; r.reservation.releaseProof = clone(p.proof); r.reservation.updatedAt = e.at; break;
    }
    case "group-closed": {
      const g = groupOf(s, p.groupId); check(!g.closed && o.verifyProof, "group close needs verified unused-allocation proof");
      const f = proofResult(o.verifyProof({ kind: "group-close", event: clone(e), group: clone(g.value) }, bytesOf(p.proof, o))) as ReservationProof | GroupProof | VerifiedActionOutcome;
      check(!("kind" in f), "outcome-only facts cannot close a group");
      check("groupId" in f && f.groupId === p.groupId && same([...f.neverBoundAllocationIds].sort(), [...p.releasedUnboundAllocationIds].sort()) && same([...f.retainedReservationIds].sort(), [...p.retainedReservationIds].sort()), "group close proof mismatch");
      unique(p.releasedUnboundAllocationIds, "group release IDs"); unique(p.retainedReservationIds, "group retained IDs");
      for (const id of p.releasedUnboundAllocationIds) {
        const r = reservationOf(s, allocationId(p.groupId, id));
        check(![...s.reservations.values()].some((b) => b.binding && b.reservation.groupId === p.groupId && b.reservation.allocationId === id), "group close cannot release a bound child's allowance");
        r.released = true; r.reservation.outstandingUsd = "0"; r.reservation.status = "released-not-applied"; r.reservation.releaseProof = clone(p.proof); r.reservation.updatedAt = e.at;
      }
      const retained = [...s.reservations.values()].filter((r) => r.reservation.groupId === p.groupId && !r.released && (r.reservation.outstandingUsd === null || usd(r.reservation.outstandingUsd) > 0n || r.reservation.actionOutcome === "pending" || r.reservation.status === "key-bound")).map((r) => r.reservation.reservationId).sort();
      check(same(retained, [...p.retainedReservationIds].sort()), "group close omitted live child liability"); g.closed = true; break;
    }
    case "reservation-increased": {
      const r = reservationOf(s, p.reservationId), g = groupOf(s, r.reservation.groupId).value;
      check(!r.released && p.oldCeilingUsd === r.reservation.ceilingUsd, "reservation increase old ceiling mismatch");
      const old = p.oldCeilingUsd === null ? 0n : usd(p.oldCeilingUsd), next = usd(p.newCeilingUsd); check(next > old, "reservation increase must increase");
      if (p.reason !== "actual-overrun" && p.reason !== "recovery") {
        check(!r.permit && !stageOf(s, g.stageId).stopped && available(s) >= next - old, "ordinary reprice not admitted before submission");
      } else s.violations.add(p.reason === "actual-overrun" ? "actual-cost-overrun" : "protective-reservation-increase");
      const child = g.allocations.find((a) => a.allocationId === r.reservation.allocationId)!;
      child.ceilingUsd = child.ceilingUsd === null ? p.newCeilingUsd : usdString(usd(child.ceilingUsd) + next - old);
      g.ceilingUsd = g.allocations.every((a) => a.ceilingUsd !== null) ? usdString(sum(g.allocations.map((a) => usd(a.ceilingUsd!)))) : null;
      r.reservation.ceilingUsd = p.newCeilingUsd; r.reservation.outstandingUsd = usdString((r.reservation.outstandingUsd === null ? 0n : usd(r.reservation.outstandingUsd)) + next - old); r.reservation.updatedAt = e.at; break;
    }
    case "loss-highwater-observed": {
      anchor(p.anchor, e, o); check(p.status !== "valid" || p.nativeGasUsd !== null, "valid loss requires separately accounted native costs");
      s.loss = p.status === "valid" ? signedUsd(p.valueUsd) : null; s.nativeGas = p.nativeGasUsd === null ? null : usd(p.nativeGasUsd); s.lossStatus = p.status; break;
    }
    case "stop-latched": {
      const st = stageOf(s, p.stageId, p.campaignId); anchor(p.anchor, e, o); st.stopped = true; st.reasonCodes = [...new Set([...st.reasonCodes, ...p.reasonCodes])]; break;
    }
    case "stage-closed": {
      const st = stageOf(s, p.stageId, p.campaignId);
      check(st.stopped && p.preClosureLedgerEventSeq === e.eventSeq - 1 && p.preClosureLedgerDigest === e.previousEventSha256, "closure must bind immediate stopped predecessor");
      const result = parseContractBytes("stage-result", bytesOf(p.result, o));
      const prior = project(s)!;
      check(result.stageId === p.stageId && result.campaignId === p.campaignId && equivalent(result.manifest, st.manifest) && same(result.identity, s.campaign!.identity), "closure result identity mismatch");
      check(result.ledgerBoundary.eventSeq === p.preClosureLedgerEventSeq && result.ledgerBoundary.eventSha256 === p.preClosureLedgerDigest && same(result.ledger, prior.snapshot), "closure result does not bind pre-closure settled projection");
      st.closed = true; break;
    }
  }
}

function emptyState(): State {
  return { events: [], imports: new Map(), groups: new Map(), reservations: new Map(), stages: new Map(), costs: new Map(), costSources: new Map(), requests: new Map(), recognized: 0n, high: 0n, peak: 0n, loss: null, lossStatus: "unavailable", nativeGas: null, requiredExit: 0n, native: [], reserveSet: false, violations: new Set() };
}
function replayEvent(s: State, raw: unknown, o: LedgerReplayOptions): void {
  const e = clone(parseContract("budget-event", raw)), previous = s.events.at(-1);
  check(e.eventSeq === s.events.length + 1 && e.previousEventSha256 === (previous?.eventSha256 ?? null), "truncated/reordered event chain");
  check(ledgerEventDigest(e) === e.eventSha256, "event hash mismatch");
  check(!previous || e.authorizationId === previous.authorizationId, "authorization identity changed");
  check(!previous || parseUtc(e.at) >= parseUtc(previous.at), "event clock regressed");
  check(!previous || e.journalAnchor.seq >= previous.journalAnchor.seq, "journal prefix regressed");
  if (previous?.journalAnchor.seq === e.journalAnchor.seq) check(e.journalAnchor.prefixSha256 === previous.journalAnchor.prefixSha256, "same journal sequence changed digest");
  anchor(e.journalAnchor, e, o); apply(s, e, o); s.events.push(e); recalculate(s);
}
/** Pure, fail-closed replay. Partial JSON, broken hashes, conflicting identities and unsafe releases are errors. */
function replayState(events: Iterable<unknown>, o: LedgerReplayOptions): State {
  const s = emptyState();
  for (const raw of events) replayEvent(s, raw, o);
  return s;
}
function inventory(s: State): Omit<LedgerProjection, "events"> {
  const record = project(s);
  const unresolvedPermitEventSeqs = s.events.filter(e => e.payload.type === "submission-permitted" && !s.reservations.get(e.payload.reservationId)!.released).map(e => e.eventSeq);
  return { projectionVersion: 2, ...(record ? { record } : {}), stages: [...s.stages.values()].map(({ binding: _b, intent: _i, ...st }) => clone(st)), violations: [...s.violations], unresolvedPermitEventSeqs };
}
export function replayLedger(events: readonly unknown[], o: LedgerReplayOptions = {}): LedgerProjection {
  const s = replayState(events, o);
  return { ...inventory(s), events: clone(s.events) };
}
function* parseEvents(raw: Buffer): Generator<BudgetLedgerEvent> {
  check(raw.length === 0 || raw.at(-1) === 10, "truncated final ledger record; no automatic truncation permitted");
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    check(i - start <= CONTRACT_LIMITS.bytes, "ledger line exceeds input limit");
    if (raw[i] !== 10) continue;
    check(i > start, "empty ledger record"); yield parseContractBytes("budget-event", raw.subarray(start, i)); start = i + 1;
  }
}
function headSelector(value: unknown): LedgerHead {
  const h = JSON.parse(canonicalJson(value)) as LedgerHead;
  check(h !== null && typeof h === "object" && !Array.isArray(h) && Object.keys(h).length === 2 && Object.keys(h).every(k => k === "eventSeq" || k === "eventSha256"), "invalid ledger head selector");
  check(Number.isSafeInteger(h.eventSeq) && h.eventSeq >= 0 && (h.eventSeq === 0 ? h.eventSha256 === null : typeof h.eventSha256 === "string" && /^[a-f0-9]{64}$/.test(h.eventSha256)), "invalid ledger head selector");
  return h;
}

/** Must be called immediately before first broadcast; an old durable receipt alone is not current permission. */
export function assertSubmissionPermit(events: readonly unknown[], permitId: string, at: string, journalAnchor: Anchor, o: LedgerReplayOptions): BudgetLedgerEvent {
  const s = replayState(events, o), receipt = s.events.find((e) => e.payload.type === "submission-permitted" && e.payload.permitId === permitId);
  check(receipt?.payload.type === "submission-permitted", "unknown submission permit");
  const last = s.events.at(-1)!;
  check(parseUtc(at) >= parseUtc(last.at) && journalAnchor.seq >= last.journalAnchor.seq, "permit recheck clock/journal regressed");
  const observed: BudgetLedgerEvent = { ...receipt, at, journalAnchor, eventSeq: last.eventSeq + 1 };
  anchor(journalAnchor, observed, o); validatePermit(s, receipt.payload, observed, o); return clone(receipt);
}

export interface BudgetLedgerOptions extends LedgerReplayOptions {
  path: string;
  journal: Journal;
  writer: ProcessIdentity;
  authorizationId: string;
  /** Explicit creation only: opening a missing authorization ledger never silently resets it. */
  create?: boolean;
  /** Fault injection at durability boundaries; throwing poisons the handle just like an fs error. */
  durabilityHook?: (point: "before-write" | "after-write" | "after-fsync") => void;
  verifyJournalAnchor: NonNullable<LedgerReplayOptions["verifyJournalAnchor"]>;
}

/** Exclusive writer handle. An uncertain append poisons this handle until a fresh, verified replay. */
export class BudgetLedger {
  private fd: number;
  private lock: string;
  private poisoned = false;
  private closed = false;
  private replayActive = false;
  private raw: Buffer;
  private projection: LedgerProjection;
  private journalLockIdentity?: { dev: number; ino: number };
  private ledgerLockIdentity?: { dev: number; ino: number };
  private finite?: FiniteStorageSession;
  private finiteHead?: FileFloor;
  static openFinite(owner: FiniteStorageSession, journal: Journal, adapters: LedgerReplayOptions): BudgetLedger {
    assertFiniteSession(owner);
    check(typeof adapters.verifyJournalAnchor === "function", "finite ledger requires journal anchor verifier");
    return new BudgetLedger({ path: owner.paths().ledger, journal, writer: owner.writer(), authorizationId: owner.binding().authorizationId,
      readArtifact: adapters.readArtifact, verifyProof: adapters.verifyProof, verifyCost: adapters.verifyCost, verifyJournalIntent: adapters.verifyJournalIntent, verifyJournalAnchor: adapters.verifyJournalAnchor! }, { key: FINITE_ACCESS, owner });
  }
  constructor(private readonly o: BudgetLedgerOptions, access?: { key: typeof FINITE_ACCESS; owner: FiniteStorageSession }) {
    if (access) { check(access.key === FINITE_ACCESS && !o.create, "invalid finite ledger factory"); assertFiniteSession(access.owner); this.finite = access.owner; this.finite.register("ledger", this, o.path); }
    this.assertWriter();
    this.lock = `${resolve(o.path)}.lock`;
    if (!this.finite) this.acquireLock();
    let opened: number | undefined;
    try {
      if (!this.finite) this.syncDirectory();
      const existed = existsSync(o.path);
      check(existed || o.create, "missing authorization ledger");
      this.fd = openSync(o.path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | (o.create ? constants.O_CREAT : 0), 0o600);
      opened = this.fd;
      if (!this.finite) { fsyncSync(this.fd); this.syncDirectory(); }
      this.raw = readBounded(o.path, MAX_LEDGER_BYTES);
      this.projection = this.read(this.raw);
      check(!this.projection.events.length || this.projection.events[0]!.authorizationId === o.authorizationId, "wrong authorization ledger");
      const marker = `${o.path}.head`;
      if (existsSync(marker)) {
        const head: unknown = JSON.parse(readBounded(marker).toString("utf8"));
        check(typeof head === "object" && head !== null && "eventSeq" in head && "eventSha256" in head && Number.isSafeInteger(head.eventSeq), "malformed durable head");
        const n = head.eventSeq as number;
        check(n >= 0 && n <= this.projection.events.length && (n === 0 ? head.eventSha256 === null : this.projection.events[n - 1]!.eventSha256 === head.eventSha256), "ledger was truncated below durable head");
      } else check(!existed || (o.create && this.raw.length === 0), "missing durable ledger head");
      // A crash may leave a complete fsynced event ahead of the marker: replay it, never discard its liability.
      if (this.finite) this.finiteHead = fileFloor(marker, 4096);
      this.assertWriter(); this.assertDataFile(this.raw); if (!this.finite) this.persistHead(this.projection.events.at(-1)); this.assertWriter();
    } catch (err) {
      if (opened !== undefined) closeSync(opened);
      if (this.finite) { this.closed = true; this.finite.poison(); }
      else try { this.assertLedgerLock(); unlinkSync(this.lock); } catch { /* Never remove another or unidentifiable owner. */ }
      throw err;
    }
  }
  private acquireLock(): void {
    // Every create/reclaim path takes this gate. A crash leaving the gate is ambiguous and fails closed.
    const gate = `${this.lock}.claim`;
    try { mkdirSync(gate, { mode: 0o700 }); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") fail("ledger ownership claim is busy or unresolved after a crash"); throw err;
    }
    const temporary = `${gate}/owner`;
    try {
      if (existsSync(this.lock)) {
        const oldInode = lstatSync(this.lock); check(oldInode.isFile(), "ledger lock is not a regular file");
        const prior: unknown = JSON.parse(readBounded(this.lock).toString("utf8"));
        check(typeof prior === "object" && prior !== null && "pid" in prior && Number.isSafeInteger(prior.pid) && (prior.pid as number) > 0, "malformed ledger lock");
        let dead = false;
        try { process.kill(prior.pid as number, 0); } catch (e) { dead = (e as NodeJS.ErrnoException).code === "ESRCH"; }
        check(dead, "authorization ledger already has a live or ambiguous owner");
        check(same(JSON.parse(readBounded(this.lock).toString("utf8")), prior), "ledger lock changed during recovery");
        const current = lstatSync(this.lock); check(current.dev === oldInode.dev && current.ino === oldInode.ino, "ledger lock inode changed during recovery");
        unlinkSync(this.lock);
      }
      const fd = openSync(temporary, "wx", 0o600);
      try { writeSync(fd, `${canonicalJson(this.o.writer)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(temporary, this.lock); const stat = lstatSync(this.lock); this.ledgerLockIdentity = { dev: stat.dev, ino: stat.ino };
    } finally { if (existsSync(temporary)) unlinkSync(temporary); rmdirSync(gate); this.syncDirectory(); }
  }
  private assertWriter(): void {
    if (this.finite) {
      this.finite.assertResource("ledger", this, false); this.finite.assertResource("journal", this.o.journal, false);
      try { if (this.finiteHead) check(same(fileFloor(`${this.o.path}.head`, 4096), this.finiteHead), "finite ledger head changed"); }
      catch (e) { this.finite.poison(); throw e; }
      check(same(this.o.writer, this.finite.writer()), "finite writer identity changed"); return;
    }
    check(!this.o.journal.readOnly, "read-only journal cannot own ledger");
    const stat = lstatSync(`${this.o.journal.path}.lock`);
    check(stat.isFile(), "journal lock is not a regular file");
    if (this.journalLockIdentity) check(stat.dev === this.journalLockIdentity.dev && stat.ino === this.journalLockIdentity.ino, "journal lock inode changed");
    else this.journalLockIdentity = { dev: stat.dev, ino: stat.ino };
    check(readBounded(`${this.o.journal.path}.lock`).toString("utf8").trim() === String(process.pid) && this.o.writer.pid === process.pid, "ledger requires current journal writer lock");
    if (this.ledgerLockIdentity) this.assertLedgerLock();
  }
  private assertLedgerLock(): void {
    const lock = lstatSync(this.lock);
    check(this.ledgerLockIdentity && lock.isFile() && lock.dev === this.ledgerLockIdentity.dev && lock.ino === this.ledgerLockIdentity.ino, "ledger lock inode changed");
    check(same(JSON.parse(readBounded(this.lock).toString("utf8")), this.o.writer), "ledger lock owner identity changed");
  }
  private assertDataFile(expected: Buffer): void {
    const held = fstatSync(this.fd), named = lstatSync(this.o.path);
    check(named.isFile() && held.dev === named.dev && held.ino === named.ino, "ledger file replaced outside its writer");
    check(readBounded(this.o.path, MAX_LEDGER_BYTES).equals(expected), "ledger changed outside its writer");
  }
  /** Verification callbacks may synchronously latch a stop or change a reserve. Never authorize from their old head. */
  private assertStable(expected: Buffer): void {
    check(!this.closed && !this.poisoned, "ledger handle closed or poisoned by an uncertain write");
    this.assertWriter();
    check(this.raw === expected, "ledger head changed during verification; retry against the current state");
    this.assertDataFile(expected);
  }
  private syncDirectory(): void { const fd = openSync(dirname(resolve(this.o.path)), constants.O_RDONLY | constants.O_DIRECTORY); try { fsyncSync(fd); } finally { closeSync(fd); } }
  private persistHead(event?: BudgetLedgerEvent): void {
    if (this.finite) {
      this.assertWriter();
      publishJson(dirname(resolve(this.o.path)), `${basename(this.o.path)}.head`, { eventSeq: event?.eventSeq ?? 0, eventSha256: event?.eventSha256 ?? null }, false,
        () => this.finite!.assertHeadWrite("ledger", this)); this.finiteHead = fileFloor(`${this.o.path}.head`, 4096); return;
    }
    const path = `${this.o.path}.head`, temporary = `${path}.${process.pid}.tmp`;
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, `${canonicalJson({ eventSeq: event?.eventSeq ?? 0, eventSha256: event?.eventSha256 ?? null })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path); this.syncDirectory();
  }
  private read(raw: Buffer): LedgerProjection {
    const s = replayState(parseEvents(raw), this.o);
    return { ...inventory(s), events: clone(s.events) };
  }
  view(): LedgerProjection { this.finite?.assertResource("ledger", this, false); return clone(this.projection); }
  /**
   * Replay a stable exact prefix with all evidence verifiers. Unlike view(), this rechecks disk and ownership.
   * No append, repair, timestamp refresh or permit renewal occurs. Full OS process-identity verification
   * remains the caller's responsibility in addition to this ledger's lock-token/inode checks.
   */
  verifiedProjection(options: { prefix?: LedgerHead; expectedHead?: LedgerHead } = {}): VerifiedLedgerProjection {
    // Detach before callbacks; reject unsafe JSON and malformed/extraneous selectors.
    const input = JSON.parse(canonicalJson(options)) as typeof options;
    check(input !== null && typeof input === "object" && !Array.isArray(input) && Object.keys(input).every(k => k === "prefix" || k === "expectedHead"), "invalid projection selectors");
    for (const value of Object.values(input)) {
      check(value !== null && typeof value === "object" && Object.keys(value).length === 2 && Object.keys(value).every(k => k === "eventSeq" || k === "eventSha256"), "invalid ledger head selector");
      check(Number.isSafeInteger(value.eventSeq) && value.eventSeq >= 0 && (value.eventSeq === 0 ? value.eventSha256 === null : typeof value.eventSha256 === "string" && /^[a-f0-9]{64}$/.test(value.eventSha256)), "invalid ledger head selector");
    }
    const raw = this.raw;
    this.assertStable(raw);
    const head: LedgerHead = { eventSeq: this.projection.events.length, eventSha256: this.projection.events.at(-1)?.eventSha256 ?? null };
    if (input.expectedHead) check(same(input.expectedHead, head), "stale expected ledger head");
    const marker = this.readVerifiedHead(head);
    const current = this.read(raw);
    this.assertStable(raw);
    const prefix = input.prefix ?? head;
    check(prefix.eventSeq <= current.events.length && prefix.eventSha256 === (prefix.eventSeq === 0 ? null : current.events[prefix.eventSeq - 1]!.eventSha256), "ledger prefix does not match history");
    const projection = prefix.eventSeq === head.eventSeq ? current : replayLedger(current.events.slice(0, prefix.eventSeq), this.o);
    this.assertStable(raw);
    const after = this.readVerifiedHead(head);
    check(same(marker, after), "durable ledger head changed during verification");
    this.assertStable(raw);
    return clone({ writer: this.o.writer, head, projectionHead: prefix, projection });
  }
  /**
   * One synchronous read-only reconstruction operation. Cursor values are provisional until this method
   * returns: the unrequested suffix and all artifact bytes are checked before sealing the result. The
   * consumer must not publish a load result, repair a head, persist or submit inside the callback.
   * No event history is copied per prefix, and evidence/proof caches never survive this operation.
   * Full OS identity/freshness remain caller checks. File change tokens do not defeat privileged rewriting.
   * Evidence adapters must authenticate immutable content; sequential rereads of arbitrary mutable adapters
   * cannot establish that every external source was simultaneously unchanged at one instant.
   */
  withVerifiedReplay<T>(consume: (cursor: LedgerReplayCursor) => T, options: { expectedHead?: LedgerHead } = {}): T {
    check(!this.replayActive, "reentrant ledger replay");
    check(typeof consume === "function" && !nodeTypes.isProxy(consume), "invalid ledger replay consumer");
    const input = JSON.parse(canonicalJson(options)) as typeof options;
    check(input !== null && typeof input === "object" && !Array.isArray(input) && Object.keys(input).every(k => k === "expectedHead"), "invalid replay selectors");
    const expected = input.expectedHead === undefined ? undefined : headSelector(input.expectedHead);
    const raw = this.raw;
    this.assertStable(raw);
    const head = { eventSeq: this.projection.events.length, eventSha256: this.projection.events.at(-1)?.eventSha256 ?? null };
    if (expected) check(same(expected, head), "stale expected ledger head");
    const marker = this.readVerifiedHead(head), writer = clone(this.o.writer);
    const journalHead = this.finite ? this.o.journal.finiteSnapshot(this.finite) : undefined;
    const paths = [this.o.path, `${this.o.path}.head`, ...(this.finite ? [] : [this.lock, `${this.o.journal.path}.lock`])];
    const token = (path: string) => {
      const x = lstatSync(path, { bigint: true });
      check(x.isFile(), "replay file is not regular");
      return [x.dev, x.ino, x.size, x.mtimeNs, x.ctimeNs, x.mode, x.uid, x.gid].join(":");
    };
    const tokens = paths.map(token);
    const held = fstatSync(this.fd, { bigint: true });
    let active = true, reading = false, failed = false, calls = 0;
    const stable = () => {
      this.finite?.assertResource("ledger", this, false); this.finite?.assertResource("journal", this.o.journal, false);
      if (this.finite && !same(journalHead, this.o.journal.finiteSnapshot(this.finite))) { this.finite.poison(); fail("journal changed during verified replay"); }
      check(!failed && !this.closed && !this.poisoned && this.raw === raw, "ledger replay changed or invalidated");
      check(same(this.o.writer, writer), "ledger replay writer changed");
      const current = fstatSync(this.fd, { bigint: true });
      check(current.dev === held.dev && current.ino === held.ino && current.size === held.size, "held replay file changed");
      check(paths.every((path, i) => token(path) === tokens[i]), "replay file changed during verification");
    };
    const original: LedgerReplayOptions = { readArtifact: this.o.readArtifact, verifyProof: this.o.verifyProof, verifyCost: this.o.verifyCost, verifyJournalAnchor: this.o.verifyJournalAnchor, verifyJournalIntent: this.o.verifyJournalIntent };
    const evidence = new Map<string, Artifact>(), eventBytes = new Map<string, Uint8Array>();
    let metadataBytes = 0, eventEvidenceBytes = 0;
    const checked = <R>(f: () => R): R => { stable(); const result = f(); stable(); return result; };
    const verification: LedgerReplayOptions = {
      readArtifact: ref => {
        const id = canonicalJson(ref), old = eventBytes.get(id);
        if (old) return old;
        const bytes = checked(() => bytesOf(ref, original));
        eventEvidenceBytes += bytes.byteLength;
        check(eventEvidenceBytes <= MAX_LEDGER_BYTES, "replay event evidence exceeds bounded storage size");
        if (!evidence.has(id)) {
          metadataBytes += Buffer.byteLength(id);
          check(evidence.size < CONTRACT_LIMITS.nodes && metadataBytes <= MAX_LEDGER_BYTES, "replay evidence references exceed bound");
          evidence.set(id, clone(ref));
        }
        eventBytes.set(id, bytes); return bytes;
      },
      ...(original.verifyProof ? { verifyProof: (request, bytes, context) => checked(() => original.verifyProof!(request, bytes, context)) } : {}),
      ...(original.verifyCost ? { verifyCost: (cost, bytes, context) => checked(() => original.verifyCost!(cost, bytes, context)) } : {}),
      ...(original.verifyJournalAnchor ? { verifyJournalAnchor: a => checked(() => original.verifyJournalAnchor!(a)) } : {}),
      ...(original.verifyJournalIntent ? { verifyJournalIntent: (a, key, seq) => checked(() => original.verifyJournalIntent!(a, key, seq)) } : {}),
    };
    const state = emptyState(), events = parseEvents(raw);
    let cached: Omit<LedgerProjection, "events"> | undefined;
    const advance = (prefix: LedgerHead) => {
      check(prefix.eventSeq >= state.events.length && prefix.eventSeq <= head.eventSeq, "replay prefix regressed or exceeds head");
      while (state.events.length < prefix.eventSeq) {
        const next = events.next(); check(!next.done, "missing replay event");
        try { replayEvent(state, next.value, verification); }
        finally { eventBytes.clear(); eventEvidenceBytes = 0; }
        cached = undefined;
      }
      check(prefix.eventSha256 === (state.events.at(-1)?.eventSha256 ?? null), "ledger prefix does not match history");
    };
    const cursor: LedgerReplayCursor = Object.freeze({ at: (value: LedgerHead) => {
      try {
        check(active && !reading && !failed, "inactive or reentrant replay cursor");
        check(++calls <= 262_144, "replay prefix request limit");
        reading = true; stable(); const prefix = headSelector(value); advance(prefix);
        cached ??= JSON.parse(canonicalJson(inventory(state))) as Omit<LedgerProjection, "events">; stable();
        return clone({ writer, head, projectionHead: prefix, projection: cached });
      } catch (error) { failed = true; throw error; }
      finally { reading = false; }
    } });
    this.replayActive = true;
    try {
      let value: T;
      try { value = consume(cursor); } finally { active = false; }
      // Also rejects promises, functions, accessors, proxies and oversized expanded results.
      const result = JSON.parse(canonicalJson(value)) as T;
      stable(); advance(head); cached ??= JSON.parse(canonicalJson(inventory(state))) as Omit<LedgerProjection, "events">;
      check(events.next().done, "replay history exceeds held head");
      for (const ref of evidence.values()) checked(() => bytesOf(ref, original));
      this.assertStable(raw);
      check(same(marker, this.readVerifiedHead(head)), "durable ledger head changed during replay");
      stable(); this.assertStable(raw);
      return result;
    } finally { active = false; this.replayActive = false; }
  }
  private readVerifiedHead(expected: LedgerHead): { dev: number; ino: number; sha256: string } {
    const path = `${this.o.path}.head`;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const held = fstatSync(fd);
      check(held.isFile() && held.size <= CONTRACT_LIMITS.bytes, "invalid durable ledger head file");
      const bytes = Buffer.alloc(held.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const n = readSync(fd, bytes, count, bytes.length - count, count);
        if (!n) break;
        count += n;
      }
      const after = fstatSync(fd), named = lstatSync(path);
      check(count === held.size && after.size === held.size && named.isFile() && named.dev === held.dev && named.ino === held.ino, "durable ledger head changed while reading");
      const content = bytes.subarray(0, count);
      let value: unknown;
      try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)); }
      catch { fail("malformed durable ledger head"); }
      if (this.finite?.isOpening()) {
        const v = value as LedgerHead;
        check(v && Object.keys(v).length === 2 && Number.isSafeInteger(v.eventSeq) && v.eventSeq >= 0 && v.eventSeq <= expected.eventSeq && v.eventSha256 === (v.eventSeq === 0 ? null : this.projection.events[v.eventSeq - 1]?.eventSha256), "durable ledger head does not match verified prefix");
      } else check(same(value, expected), "durable ledger head does not match held history");
      return { dev: held.dev, ino: held.ino, sha256: sha(content) };
    } finally { closeSync(fd); }
  }
  assertSubmissionPermit(permitId: string, at: string, journalAnchor: Anchor): BudgetLedgerEvent {
    this.finite?.assertResource("ledger", this, true);
    check(!this.closed && !this.poisoned, "ledger handle closed or poisoned by an uncertain write"); this.assertWriter();
    const head = this.raw;
    this.assertStable(head);
    const receipt = assertSubmissionPermit(this.projection.events, permitId, at, journalAnchor, this.o);
    this.assertStable(head); return receipt;
  }
  /** Callback-free current-head seal for a finite dispatch, after all replay/admission callbacks. */
  assertCurrentHead(owner: FiniteStorageSession, expected: LedgerHead): void {
    check(owner === this.finite, "finite owner mismatch"); owner.assertResource("ledger", this, false);
    this.assertStable(this.raw);
    const head = { eventSeq: this.projection.events.length, eventSha256: this.projection.events.at(-1)?.eventSha256 ?? null };
    check(same(head, expected), "dispatch ledger head changed"); this.readVerifiedHead(head);
  }
  append(payload: LedgerPayload, at: string, journalAnchor: Anchor): BudgetLedgerEvent {
    this.finite?.assertResource("ledger", this, true);
    check(!this.closed && !this.poisoned, "ledger handle closed or poisoned by an uncertain write"); this.assertWriter();
    payload = JSON.parse(canonicalJson(payload)) as LedgerPayload;
    const held = fstatSync(this.fd), named = lstatSync(this.o.path);
    check(named.isFile() && held.dev === named.dev && held.ino === named.ino, "ledger file replaced outside its writer");
    const head = this.raw;
    this.assertStable(head);
    // Revalidate source hashes even on idempotent retries: changed history never becomes a free retry.
    const base = this.read(head); artifacts(payload, this.o);
    this.assertStable(head);
    const key = requestKey(payload), existing = key && base.events.find((e) => requestKey(e.payload) === key);
    if (existing) {
      check(equivalent(existing.payload, payload), `conflicting duplicate ${key}`);
      if (payload.type === "submission-permitted") return this.assertSubmissionPermit(payload.permitId, at, journalAnchor);
      this.assertStable(head); return clone(existing);
    }
    const body = { schemaVersion: 1 as const, kind: "soak-budget-ledger-event.v1" as const, authorizationId: this.o.authorizationId, eventSeq: base.events.length + 1,
      previousEventSha256: base.events.at(-1)?.eventSha256 ?? null, at, writer: clone(this.o.writer), journalAnchor: clone(journalAnchor), payload: clone(payload) };
    const event: BudgetLedgerEvent = { ...body, eventSha256: ledgerEventDigest(body) };
    const next = replayLedger([...base.events, event], this.o);
    this.assertStable(head);
    const encoded = Buffer.from(`${canonicalJson(event)}\n`);
    check(this.raw.length + encoded.length <= MAX_LEDGER_BYTES, "ledger exceeds bounded storage size");
    try {
      this.o.durabilityHook?.("before-write");
      this.assertStable(head);
      let offset = 0;
      while (offset < encoded.length) { this.finite?.assertResource("ledger", this, true); const n = writeSync(this.fd, encoded, offset, encoded.length - offset); check(n > 0, "short ledger write"); offset += n; }
      this.o.durabilityHook?.("after-write"); this.finite?.assertResource("ledger", this, true); fsyncSync(this.fd); this.o.durabilityHook?.("after-fsync");
      this.assertWriter(); this.assertDataFile(Buffer.concat([this.raw, encoded])); this.persistHead(event); this.assertWriter();
    } catch (err) { this.poisoned = true; this.finite?.poison(); throw err; }
    this.raw = Buffer.concat([this.raw, encoded]); this.projection = next; return clone(event);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.finite) { this.finite.childClosed("ledger", this); if (typeof this.fd === "number") closeSync(this.fd); return; }
    if (typeof this.fd === "number") closeSync(this.fd);
    this.assertLedgerLock();
    unlinkSync(this.lock); this.syncDirectory();
  }
  finiteSnapshot(owner: FiniteStorageSession) {
    check(owner === this.finite, "finite ledger owner mismatch"); owner.assertResource("ledger", this, false);
    const p = this.verifiedProjection(); const floor = fileFloor(this.o.path, MAX_LEDGER_BYTES);
    check(floor.sha256 === sha(this.raw), "finite ledger history changed"); owner.assertResource("ledger", this, false);
    return { floor, head: p.head, identity: p.projection.record?.identity };
  }
  finitePromote(owner: FiniteStorageSession): void {
    check(owner === this.finite, "finite ledger owner mismatch"); owner.assertPromotion("ledger", this);
    this.persistHead(this.projection.events.at(-1));
  }
}
