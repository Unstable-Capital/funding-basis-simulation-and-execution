/** Reuse the funded pilot's pinned, keyless venue observations against the final frozen journal. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { capture, sha256 } from "../report-bundle/files.ts";
import type { RunEvidenceReport } from "../run-evidence/collect.ts";
import type { ActionEvidence } from "./collect.ts";
import { LIMITS, units, type Candidate, type Network, type Snapshot } from "./model.ts";

const integer = z.number().int().nonnegative().safe();
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/i);
const stamp = z.object({ blockNumber: integer, blockHash: hash, timestampMs: integer.positive(), transactionHash: hash });
const baseStamp = stamp.extend({
  chain: z.literal("evm"), chainId: integer, resolutionMs: z.literal(1000),
  inclusionPosition: z.object({ transactionIndex: integer, source: z.enum(["receipt-and-block", "block-array-only"]) }).strict()
}).strict();
const coreStamp = stamp.extend({ chain: z.literal("hypercore"), resolutionMs: z.literal(1) }).strict();
const fillSchema = z.object({
  oid: integer, tid: integer, size: z.string().max(100), fillTimeMs: integer,
  transactionHash: hash, block: coreStamp
}).strict();
const reportSchema = z.object({
  schemaVersion: z.literal(1), metric: z.literal("paired-resize-execution-intervals"),
  generatedAt: z.iso.datetime(), account: address, evmAccount: address, network: z.enum(["mainnet", "testnet"]),
  journal: z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/), throughSeq: integer.positive(),
    scope: z.literal("selected-episodes"), episodes: z.tuple([z.string()])
  }).strict(),
  actions: z.array(z.record(z.string(), z.unknown())).max(LIMITS.actions)
});
const cacheSchema = z.object({ schema: z.literal("lfa-execution-gap-cache.v1"), reports: z.array(reportSchema).max(LIMITS.actions) }).strict();

function journalPrefixes(path: string, needed: Set<number>, snapshot: Snapshot) {
  const bytes = readFileSync(path);
  if (bytes.length > LIMITS.journalBytes || sha256(bytes) !== snapshot.sha256) throw new Error("gap_cache_checkpoint_mismatch");
  const prefixes = new Map<number, string>();
  const h = createHash("sha256");
  let seq = 0;
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, start);
    if (end < 0) break;
    const row = bytes.subarray(start, end + 1);
    h.update(row); start = end + 1;
    if (row.toString("utf8").trim() && needed.has(++seq)) prefixes.set(seq, h.copy().digest("hex"));
  }
  return prefixes;
}

function verified(c: Candidate, raw: Record<string, unknown>, observedAt: number): ActionEvidence | undefined {
  const { status, block, fills, oid, matchedSize, quantityComplete, partialOrder, ...identity } = raw;
  if (status !== "verified" || c.journalOutcome !== "applied" || c.problem || !isDeepStrictEqual(c, identity)) return;
  if (c.leg === "long") {
    const parsed = baseStamp.safeParse(block);
    if (!parsed.success || [fills, oid, matchedSize, quantityComplete, partialOrder].some(x => x !== undefined)) return;
    const s = parsed.data;
    if (s.chainId !== c.chainId || s.transactionHash !== c.hash?.toLowerCase() ||
      c.journalBlock !== undefined && s.blockNumber !== c.journalBlock || s.timestampMs % 1000 !== 0 || s.timestampMs > observedAt + 60_000) return;
    return { ...c, status, block: s };
  }
  const list = z.array(fillSchema).min(1).max(LIMITS.fillsPerOrder).safeParse(fills);
  if (block !== undefined || !list.success || quantityComplete !== true || typeof matchedSize !== "string" ||
    typeof oid !== "number" || !Number.isSafeInteger(oid) || oid < 0 || !c.requestedSize || !c.startTime || !c.endTime) return;
  let sum = 0n;
  const seen = new Set<number>();
  for (const f of list.data) {
    if (seen.has(f.tid) || f.oid !== oid || f.block.timestampMs !== f.fillTimeMs || f.transactionHash !== f.block.transactionHash ||
      f.fillTimeMs < c.startTime || f.fillTimeMs > c.endTime || f.fillTimeMs > observedAt + 60_000 || units(f.size) <= 0n) return;
    seen.add(f.tid); sum += units(f.size);
  }
  const requested = units(c.requestedSize);
  if (sum > requested || sum !== units(c.expectedFilled ?? c.requestedSize) || sum !== units(matchedSize) || partialOrder !== (sum < requested)) return;
  return { ...c, status, oid, fills: list.data, matchedSize, quantityComplete, partialOrder };
}

/** A cache miss, including bad pins, is always retried through the ordinary public collector. */
export function readGapCache(path: string | undefined, pin: string | undefined, journal: string, snapshot: Snapshot, selected: readonly Candidate[],
  identity: { account: string; evmAccount: string; network: Network }, now: number): ReadonlyMap<string, ActionEvidence> {
  if (!path || !pin || !/^[a-f0-9]{64}$/.test(pin)) return new Map();
  try {
    const file = capture(path, LIMITS.reportBytes);
    if (file.source.tornTailBytes || sha256(file.bytes) !== pin) return new Map();
    const { reports } = cacheSchema.parse(JSON.parse(file.bytes.toString()));
    if (reports.reduce((n, r) => n + r.actions.length, 0) > LIMITS.actions) return new Map();
    const prefixes = journalPrefixes(journal, new Set(reports.map(r => r.journal.throughSeq)), snapshot);
    const candidates = new Map(selected.map(c => [c.id, c]));
    const episodes = new Map(snapshot.episodes.map(e => [e.state.id, e]));
    const accepted = new Map<string, ActionEvidence>();
    const duplicates = new Set<string>();
    for (const r of reports) {
      const id = r.journal.episodes[0], ep = episodes.get(id), when = Date.parse(r.generatedAt);
      if (r.account.toLowerCase() !== identity.account.toLowerCase() || r.evmAccount.toLowerCase() !== identity.evmAccount.toLowerCase() ||
        r.network !== identity.network || prefixes.get(r.journal.throughSeq) !== r.journal.sha256 || when > now + 60_000 ||
        !ep?.state.endedAt || ep.entries.at(-1)!.seq > r.journal.throughSeq) continue;
      for (const a of r.actions) {
        const c = typeof a.id === "string" && candidates.get(a.id);
        if (!c || c.episode !== id) continue;
        let item: ActionEvidence | undefined;
        try { item = verified(c, a, when); } catch { continue; }
        if (!item) continue;
        if (accepted.has(c.id)) duplicates.add(c.id);
        else accepted.set(c.id, item);
      }
    }
    for (const id of duplicates) accepted.delete(id);
    return accepted;
  } catch { return new Map(); }
}

/** Reorgs and corrected venue fills can invalidate an earlier, once-valid observation. */
export function economicAgreement(report: Pick<RunEvidenceReport, "evmTransactions" | "hyperliquid">) {
  const receipts = new Map(report.evmTransactions.filter(t => t.receiptStatus && t.block)
    .map(t => [`${t.chainId}:${t.hash}`, t]));
  const orders = new Map(report.hyperliquid.orders.filter(o => o.coverage === "verified" || o.coverage === "not-applied")
    .map(o => [o.cloid, o]));
  return (action: ActionEvidence): boolean => {
    if (action.leg === "long") {
      const tx = receipts.get(`${action.chainId}:${action.hash}`);
      if (!tx) return true;
      const stamp = action.block;
      return tx.receiptStatus === "success" && !!stamp && tx.block!.hash === stamp.blockHash &&
        tx.block!.number === stamp.blockNumber && tx.block!.timeMs === stamp.timestampMs &&
        (!tx.inclusionPosition || tx.inclusionPosition.transactionIndex === stamp.inclusionPosition?.transactionIndex);
    }
    const order = action.cloid && orders.get(action.cloid);
    if (!order) return true;
    if (order.coverage !== "verified" || order.oid !== action.oid || !order.quantityComplete ||
        order.fills.length !== action.fills?.length) return false;
    const fills = new Map(order.fills.map(f => [f.tid, f]));
    return action.fills.every(f => {
      const ref = fills.get(f.tid);
      return ref !== undefined && f.oid === ref.oid && f.transactionHash === ref.transactionHash &&
        f.fillTimeMs === ref.timeMs && units(f.size) === units(ref.size);
    });
  };
}
