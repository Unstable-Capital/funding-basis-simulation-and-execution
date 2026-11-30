/** Public, bounded post-execution evidence. Nothing here submits a transaction or changes the journal. */
import type { Candidate, JournalRange, Network, Snapshot } from "./model.ts";
import { decimal, LIMITS, units } from "./model.ts";
import { EVM_POSITION_ISSUES, evmInclusionPosition, type EvmInclusionPosition } from "../evidence/evm-position.ts";

export interface ReadSources {
  evm(chainId: number, method: "eth_chainId" | "eth_getTransactionReceipt" | "eth_getBlockByHash", params: unknown[], signal: AbortSignal): Promise<unknown>;
  info(body: { type: "orderStatus" | "userFillsByTime"; [key: string]: unknown }, signal: AbortSignal): Promise<unknown>;
  explorer(body: { type: "txDetails" | "blockDetails"; [key: string]: unknown }, signal: AbortSignal): Promise<unknown>;
}
export interface Stamp { chain: "evm" | "hypercore"; chainId?: number; blockNumber: number; blockHash: string; timestampMs: number; resolutionMs: 1000 | 1; transactionHash: string; inclusionPosition?: EvmInclusionPosition }
export interface FillEvidence { oid: number; tid: number; size: string; fillTimeMs: number; transactionHash: string; block?: Stamp; issue?: string }
export interface ActionEvidence extends Candidate {
  status: "verified" | "incomplete" | "unverified" | "not-applied" | "unsettled";
  issue?: string; block?: Stamp; oid?: number; fills?: FillEvidence[];
  matchedSize?: string; quantityComplete?: boolean; partialOrder?: boolean;
}
export interface Interval {
  episode: string; longActions: string[]; shortActions: string[];
  kind: "long-to-short" | "short-to-long" | "long-unwind" | "unpaired-long" | "unpaired-short";
  status: "verified" | "incomplete" | "unpaired";
  relationship: "same-plan" | "cross-plan-or-recovery";
  fromTimestampMs?: number; firstCounterpartTimestampMs?: number; lastCounterpartTimestampMs?: number;
  firstGapMs?: number; lastGapMs?: number; negativeClockOrder?: boolean;
  note: string;
}
export interface ExecutionGapReport {
  schemaVersion: 1; generatedAt: string; network: Network; account: string; evmAccount: string;
  journal: { sha256: string; throughSeq: number; episodes: string[]; range?: JournalRange; scope: "selected-episodes" | "full-history-of-episodes-touched-in-range" };
  metric: "paired-resize-execution-intervals";
  cache?: { sha256: string; reusedActions: string[] };
  qualifications: string[]; actions: ActionEvidence[]; intervals: Interval[];
  summary: { verifiedActions: number; unresolvedActions: number; verifiedIntervals: number; largestNonnegativePairedGapMs?: number; requests: number; explorerRetries: number; budgetExhausted: boolean };
}
type Obj = Record<string, unknown>;
const object = (x: unknown): Obj => { if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("invalid_response"); return x as Obj; };
const hash = (x: unknown): string => { if (typeof x !== "string" || !/^0x[0-9a-f]{64}$/i.test(x)) throw new Error("invalid_hash"); return x.toLowerCase(); };
const integer = (x: unknown, positive = false): number => { if (!Number.isSafeInteger(x) || (x as number) < (positive ? 1 : 0)) throw new Error("invalid_number"); return x as number; };
const hexNumber = (x: unknown): number => { if (typeof x !== "string" || !/^0x[0-9a-f]+$/i.test(x)) throw new Error("invalid_hex_number"); const n = BigInt(x); if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("invalid_hex_number"); return Number(n); };
const quantity = (x: unknown): string => { if (typeof x !== "string" || units(x) <= 0n) throw new Error("invalid_fill_quantity"); return x; };
const sameAddress = (a: unknown, b: string | undefined) => typeof a === "string" && b !== undefined && /^0x[0-9a-f]{40}$/i.test(a) && a.toLowerCase() === b.toLowerCase();

/** Errors are finite local codes only; remote messages can contain credentials or whole payloads. */
const knownIssues = new Set(["request_failed", "request_timeout", "budget_exhausted", "invalid_response", "invalid_hash", "invalid_number", "invalid_hex_number", "invalid_fill_quantity", "wrong_chain", "receipt_mismatch", "receipt_not_success", "receipt_block_mismatch", "block_mismatch", "future_timestamp", "order_not_found", "order_mismatch", "order_quantity_mismatch", "fill_mismatch", "fill_quantity_mismatch", "duplicate_fill_conflict", "fill_window_incomplete", "explorer_transaction_mismatch", "explorer_block_mismatch", "explorer_membership_missing", "fill_block_time_mismatch"]);
const code = (e: unknown) => e instanceof Error && knownIssues.has(e.message) ? e.message : "request_failed";
for (const issue of EVM_POSITION_ISSUES) knownIssues.add(issue);

export async function collectExecutionGaps(snapshot: Snapshot, selected: readonly Candidate[], sources: ReadSources, o: { account: string; evmAccount: string; network: Network; now?: number; totalMs?: number; agreesWithEconomics?: (a: ActionEvidence) => boolean; cached?: { sha256: string; actions: ReadonlyMap<string, ActionEvidence> } }): Promise<ExecutionGapReport> {
  if (selected.length > LIMITS.actions) throw new Error("execution gaps: too many selected actions");
  const now = o.now ?? Date.now();
  const totalMs = Math.min(o.totalMs ?? LIMITS.totalMs, LIMITS.totalMs);
  if (!(totalMs > 0)) throw new Error("execution gaps: invalid collection deadline");
  const expires = performance.now() + totalMs;
  let requests = 0;
  let totalFills = 0;
  let explorerRetries = 0;
  let budgetExhausted = false;
  const cache = new Map<string, Promise<unknown>>();
  const attempt = async <T>(f: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> => {
    const started = performance.now();
    if (started >= expires || requests >= LIMITS.requests) { budgetExhausted = true; throw new Error("budget_exhausted"); }
    requests++;
    const controller = new AbortController();
    const requestDeadline = Math.min(expires, started + timeoutMs);
    const cappedByTotal = requestDeadline === expires;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = () => {
      // Latch the scheduled total-budget boundary even if timer rounding fires slightly before the clock.
      if (cappedByTotal || performance.now() >= expires) budgetExhausted = true;
      controller.abort(); return new Error("request_timeout");
    };
    const checkReply = () => { if (controller.signal.aborted || performance.now() >= requestDeadline) throw expired(); };
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(expired()), Math.max(0, requestDeadline - performance.now())); });
      const value = await Promise.race([Promise.resolve().then(() => { checkReply(); return f(controller.signal); }), timeout]);
      // A synchronous transport can return after the deadline before the due timer gets its turn.
      checkReply();
      return value;
    } finally { if (timer) clearTimeout(timer); }
  };
  const read = <T>(key: string, f: (signal: AbortSignal) => Promise<T>, explorer?: "transaction" | "block"): Promise<T> => {
    if (budgetExhausted || performance.now() >= expires) { budgetExhausted = true; return Promise.reject(new Error("budget_exhausted")); }
    const cached = cache.get(key); if (cached) return cached as Promise<T>;
    const timeoutMs = explorer === "block" ? LIMITS.explorerBlockMs : LIMITS.requestMs;
    const result = attempt(f, timeoutMs).catch(async (error: unknown) => {
      const transient = error instanceof TypeError || error instanceof Error && ["temporarily_unavailable", "request_timeout"].includes(error.message);
      if (!explorer || !transient || budgetExhausted || requests >= LIMITS.requests || performance.now() + 250 >= expires) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      if (performance.now() >= expires) { budgetExhausted = true; throw error; }
      explorerRetries++;
      return attempt(f, timeoutMs);
    });
    cache.set(key, result); return result;
  };
  const timestamp = (x: unknown) => { const t = integer(x, true); if (t > now + 60_000) throw new Error("future_timestamp"); return t; };

  const evm = async (c: Candidate): Promise<Stamp> => {
    const id = await read(`chain:${c.chainId}`, s => sources.evm(c.chainId, "eth_chainId", [], s));
    if (hexNumber(id) !== c.chainId) throw new Error("wrong_chain");
    const r = object(await read(`receipt:${c.chainId}:${c.hash}`, s => sources.evm(c.chainId, "eth_getTransactionReceipt", [c.hash], s)));
    if (hash(r.transactionHash) !== c.hash!.toLowerCase() || !sameAddress(r.from, c.sender) || !sameAddress(r.to, c.destination)) throw new Error("receipt_mismatch");
    if (r.status !== "0x1") throw new Error("receipt_not_success");
    const height = hexNumber(r.blockNumber);
    if (c.journalBlock !== undefined && c.journalBlock !== height) throw new Error("receipt_block_mismatch");
    const blockHash = hash(r.blockHash);
    const b = object(await read(`evmblock:${c.chainId}:${blockHash}`, s => sources.evm(c.chainId, "eth_getBlockByHash", [blockHash, false], s)));
    if (hash(b.hash) !== blockHash || hexNumber(b.number) !== height || !Array.isArray(b.transactions) || !b.transactions.some(x => typeof x === "string" && x.toLowerCase() === c.hash!.toLowerCase())) throw new Error("block_mismatch");
    const time = timestamp(hexNumber(b.timestamp) * 1000);
    return { chain: "evm", chainId: c.chainId, blockNumber: height, blockHash, timestampMs: time, resolutionMs: 1000, transactionHash: c.hash!, inclusionPosition: evmInclusionPosition(c.hash!, r.transactionIndex, b.transactions) };
  };
  const fillsByHash = new Map<string, FillEvidence[]>();
  const hlBlock = async (transactionHash: string): Promise<Stamp> => {
    const { height, txTime } = await read(`hltx:${transactionHash}`, async signal => {
      const response = object(await sources.explorer({ type: "txDetails", hash: transactionHash }, signal));
      const tx = object(response.tx);
      if (response.type !== "txDetails" || hash(tx.hash) !== transactionHash || tx.error !== null) throw new Error("explorer_transaction_mismatch");
      return { height: integer(tx.block, true), txTime: timestamp(tx.time) };
    }, "transaction");
    // Retain only the requested members of each multi-megabyte block in the shared cache.
    const block = await read(`hlblock:${height}`, async signal => {
      const reply = object(await sources.explorer({ type: "blockDetails", height }, signal));
      const b = object(reply.blockDetails);
      if (reply.type !== "blockDetails" || integer(b.height) !== height || !Array.isArray(b.txs) ||
          b.numTxs !== undefined && b.numTxs !== b.txs.length) throw new Error("explorer_block_mismatch");
      const members = new Map<string, { block: unknown; time: unknown; succeeded: boolean } | null>();
      for (const row of b.txs) {
        const member = object(row), memberHash = hash(member.hash);
        if (fillsByHash.has(memberHash)) members.set(memberHash, members.has(memberHash) ? null : { block: member.block, time: member.time, succeeded: member.error === null });
      }
      return { hash: hash(b.hash), time: timestamp(b.blockTime), members };
    }, "block");
    const member = block.members.get(transactionHash);
    if (member === undefined) throw new Error("explorer_membership_missing");
    if (!member || integer(member.block) !== height || timestamp(member.time) !== txTime || !member.succeeded) throw new Error("explorer_transaction_mismatch");
    if (txTime !== block.time) throw new Error("fill_block_time_mismatch");
    return { chain: "hypercore", blockNumber: height, blockHash: block.hash, timestampMs: block.time, resolutionMs: 1, transactionHash };
  };
  const short = async (c: Candidate): Promise<Partial<ActionEvidence>> => {
    const status = object(await read(`order:${c.cloid}`, s => sources.info({ type: "orderStatus", user: o.account, oid: c.cloid }, s)));
    if (status.status !== "order") throw new Error("order_not_found");
    const details = object(status.order);
    const order = object(details.order);
    const side = c.direction === "increase" ? "A" : "B";
    if (order.cloid !== c.cloid || order.coin !== c.coin || order.side !== side || units(String(order.origSz)) !== units(c.requestedSize!)) throw new Error("order_mismatch");
    const oid = integer(order.oid);
    const expected = c.expectedFilled ?? (details.status === "filled" ? c.requestedSize : undefined);
    if (expected !== undefined && units(expected) === 0n) return { oid, fills: [], matchedSize: "0", quantityComplete: true, partialOrder: true, status: "not-applied", issue: "zero_filled_quantity" };
    const byId = new Map<string, FillEvidence>();
    let cursor = c.startTime!;
    let sum = 0n;
    let paginationIssue: string | undefined;
    for (let page = 0; page < LIMITS.pagesPerOrder; page++) {
      const rows = await read(`fills:${cursor}:${c.endTime}`, s => sources.info({ type: "userFillsByTime", user: o.account, startTime: cursor, endTime: c.endTime, aggregateByTime: false, reversed: false }, s));
      if (!Array.isArray(rows) || rows.length > 2000) throw new Error("invalid_response");
      let last = cursor;
      for (const raw of rows) {
        const f = object(raw);
        const at = timestamp(f.time);
        if (at < cursor || at > c.endTime!) throw new Error("fill_mismatch");
        last = Math.max(last, at);
        if (f.oid !== oid) continue;
        if (f.coin !== c.coin || f.side !== side || (f.cloid !== undefined && f.cloid !== c.cloid)) throw new Error("fill_mismatch");
        const fill: FillEvidence = { oid, tid: integer(f.tid), size: quantity(f.sz), fillTimeMs: at, transactionHash: hash(f.hash) };
        const key = `${fill.oid}:${fill.tid}`;
        const previous = byId.get(key);
        if (previous) { if (JSON.stringify(previous) !== JSON.stringify(fill)) throw new Error("duplicate_fill_conflict"); continue; }
        if (++totalFills > LIMITS.fillsPerOrder) { budgetExhausted = true; throw new Error("budget_exhausted"); }
        byId.set(key, fill); sum += units(fill.size);
        if (byId.size > LIMITS.fillsPerOrder || sum > units(c.requestedSize!) || (expected !== undefined && sum > units(expected))) throw new Error("fill_quantity_mismatch");
      }
      // Exact journal settlement quantity, not page length, proves all fills of this order were found.
      if (expected !== undefined && sum === units(expected)) break;
      if (rows.length === 0 || last <= cursor) { paginationIssue = "fill_window_incomplete"; break; }
      cursor = last; // Inclusive boundary: do not skip other fills sharing the last millisecond.
      if (page + 1 === LIMITS.pagesPerOrder) paginationIssue = "fill_window_incomplete";
    }
    const fills = [...byId.values()].sort((a, b) => a.fillTimeMs - b.fillTimeMs || a.tid - b.tid);
    for (const f of fills) {
      const group = fillsByHash.get(f.transactionHash);
      if (group) group.push(f); else fillsByHash.set(f.transactionHash, [f]);
    }
    const complete = expected !== undefined && sum === units(expected) && sum > 0n;
    return { oid, fills, matchedSize: decimal(sum), quantityComplete: complete, partialOrder: sum < units(c.requestedSize!), status: "incomplete",
      issue: paginationIssue ?? (complete ? "fill_block_unverified" : "fill_quantity_unproven") };
  };
  const actions: ActionEvidence[] = [];
  const reusedActions: string[] = [];
  for (const c of selected) {
    const cached = o.cached?.actions.get(c.id);
    if (cached && (!o.agreesWithEconomics || o.agreesWithEconomics(cached))) {
      actions.push(cached); reusedActions.push(c.id); continue;
    }
    const record: ActionEvidence = { ...c, status: c.journalOutcome === "none" ? "not-applied" : c.journalOutcome === "unsettled" ? "unsettled" : "unverified" };
    if (c.network !== o.network) record.issue = "candidate_network_mismatch";
    else if (c.leg === "long" && !sameAddress(c.sender, o.evmAccount)) record.issue = "candidate_account_mismatch";
    else if (c.leg === "short" && (c.accountProof !== "direct-owner-l1" || !sameAddress(c.account, o.account))) record.issue = "hl_account_association_unproven";
    else if (c.problem) record.issue = c.problem;
    else if (c.journalOutcome === "applied") {
      try { if (c.leg === "long") { record.block = await evm(c); record.status = "verified"; } else Object.assign(record, await short(c)); }
      catch (e) { record.issue = code(e); }
    }
    actions.push(record);
  }
  // Get every available receipt and account fill before spending the remaining shared budget on blocks.
  const pending = fillsByHash.entries();
  const resolveBlocks = async () => {
    for (const [transactionHash, fills] of pending) {
      try {
        const block = await hlBlock(transactionHash);
        for (const fill of fills) {
          if (fill.fillTimeMs === block.timestampMs) fill.block = block;
          else fill.issue = "fill_block_time_mismatch";
        }
      } catch (error) { for (const fill of fills) fill.issue = code(error); }
    }
  };
  await Promise.all([resolveBlocks(), resolveBlocks()]);
  for (const a of actions) {
    if (a.quantityComplete && a.fills?.length && a.fills.every(f => f.block)) { a.status = "verified"; delete a.issue; }
  }
  for (const a of actions) {
    if (a.status === "verified" && o.agreesWithEconomics && !o.agreesWithEconomics(a)) {
      a.status = "incomplete"; a.issue = "conflicting_economic_observation";
      delete a.block;
      for (const f of a.fills ?? []) { delete f.block; f.issue = a.issue; }
    }
  }
  const intervals = pairedIntervals(actions);
  const gaps = intervals.filter(i => i.status === "verified" && i.kind !== "long-unwind" && i.lastGapMs !== undefined && i.lastGapMs >= 0).map(i => i.lastGapMs!);
  return {
    schemaVersion: 1, generatedAt: new Date(now).toISOString(), network: o.network, account: o.account, evmAccount: o.evmAccount,
    journal: { sha256: snapshot.sha256, throughSeq: snapshot.throughSeq, episodes: snapshot.episodes.map(e => e.state.id), ...(snapshot.range && { range: snapshot.range }), scope: snapshot.range ? "full-history-of-episodes-touched-in-range" : "selected-episodes" }, metric: "paired-resize-execution-intervals",
    qualifications: ["Intervals pair consecutive resize steps within an episode; they do not reconstruct total net-delta exposure or prove a full hedge.", "Base/Ethereum block timestamps have one-second resolution; HyperCore block timestamps have millisecond resolution. Cross-chain clocks are independent.", "First/all fill times refer to all matched, quantity-reconciled fills of the paired step, including partial orders; they are not local receipt/readback times.", "Unknown, failed, missing and unpaired actions remain explicit. No local/fill timestamp is substituted for a missing block timestamp.", "Only original executor open/close and short orders are paired. Debt-only, margin, approval, cancellation and bridge actions do not change the paired leg quantity.", "Hyperliquid fill history is retention-limited; exact quantity reconciliation is required even when a response page is short.", "Short-order account association currently supports direct-owner L1 proof only. API-wallet, unsigned or vault histories remain unverified, including metadata-bound API wallets.", ...(snapshot.range ? [`Journal scope is (${snapshot.range.fromSeqExclusive}, ${snapshot.range.toSeqInclusive}]: all episodes touched from before stage settlement through final cleanup/watcher restoration. Their earlier history is included as context; per-action rangeContext describes journal intent/settlement records, not when execution occurred.`] : [])],
    ...(o.cached && { cache: { sha256: o.cached.sha256, reusedActions } }),
    actions, intervals,
    summary: { verifiedActions: actions.filter(a => a.status === "verified").length, unresolvedActions: actions.filter(a => a.status === "incomplete" || a.status === "unverified" || a.status === "unsettled").length, verifiedIntervals: intervals.filter(i => i.status === "verified").length, ...(gaps.length > 0 && { largestNonnegativePairedGapMs: Math.max(...gaps) }), requests, explorerRetries, budgetExhausted: budgetExhausted || performance.now() >= expires },
  };
}

/** Pair by journal step order, not timestamps (sorting by independent clocks could hide negative gaps). */
export function pairedIntervals(actions: readonly ActionEvidence[]): Interval[] {
  const out: Interval[] = [];
  for (const episode of new Set(actions.map(a => a.episode))) {
    const steps = new Map<number, ActionEvidence[]>();
    for (const a of actions.filter(a => a.episode === episode)) { const s = steps.get(a.step) ?? []; s.push(a); steps.set(a.step, s); }
    // Failed-only short steps remain in the sequence but cannot consume the long anchor before a later unwind.
    const groups = [...steps.values()].filter(g => g.some(a => a.journalOutcome !== "none"));
    for (let i = 0; i < groups.length; i++) {
      const first = groups[i]!;
      const next = groups[i + 1];
      const a = first[0]!;
      const b = next?.[0];
      const opposite = b && a.leg !== b.leg;
      const unwind = b && a.leg === "long" && b.leg === "long" && a.direction !== b.direction;
      const paired = Boolean(opposite || unwind);
      const gs = paired ? [first, next!] : [first];
      const ids = (leg: "long" | "short") => gs.flat().filter(x => x.leg === leg).map(x => x.id);
      const kind: Interval["kind"] = unwind ? "long-unwind" : opposite ? a.leg === "long" ? "long-to-short" : "short-to-long" : a.leg === "long" ? "unpaired-long" : "unpaired-short";
      const stamps = (group: ActionEvidence[]) => group.flatMap(x => x.block ? [x.block.timestampMs] : x.fills?.flatMap(f => f.block ? [f.block.timestampMs] : []) ?? []);
      const known = (group: ActionEvidence[]) => group.every(x => x.status === "verified" || x.status === "not-applied") && group.some(x => x.status === "verified");
      const from = stamps(first); const to = paired ? stamps(next!) : [];
      const verified = paired && known(first) && known(next!) && from.length > 0 && to.length > 0;
      const relationship = new Set(gs.flat().map(x => x.planGeneration)).size === 1 ? "same-plan" : "cross-plan-or-recovery";
      const interval: Interval = { episode, longActions: ids("long"), shortActions: ids("short"), kind, relationship, status: verified ? "verified" : paired ? "incomplete" : "unpaired", note: unwind ? "Consecutive opposite long resizes; an unwind interval, not proof of restored flatness." : "Consecutive resize-step execution interval; no claim that the final net delta is zero." };
      if (verified) {
        const start = Math.min(...from); const earliest = Math.min(...to); const latest = Math.max(...to);
        Object.assign(interval, { fromTimestampMs: start, firstCounterpartTimestampMs: earliest, lastCounterpartTimestampMs: latest, firstGapMs: earliest - start, lastGapMs: latest - start, negativeClockOrder: earliest < start });
      }
      out.push(interval);
      if (paired) i++;
    }
  }
  return out;
}
