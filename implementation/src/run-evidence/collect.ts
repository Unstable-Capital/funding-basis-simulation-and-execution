/** Post-run public reads only. No signer, journal writer or exchange action. */
import { decodeEventLog, erc20Abi } from "viem";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { decimal, units, type Candidate } from "../execution-gaps/model.ts";
import { collectSystemExecution, type SystemEvidence } from "./system.ts";
import { LIMITS, type Network, type RunSnapshot, type Transaction } from "./model.ts";
import { EVM_POSITION_ISSUES, evmInclusionPosition, type EvmInclusionPosition } from "../evidence/evm-position.ts";

export interface ReadSources {
  evm(chainId: number, method: "eth_chainId" | "eth_getTransactionReceipt" | "eth_getBlockByHash" | "eth_blockNumber" | "eth_getBlockByNumber" | "eth_getSystemTxsByBlockHash", params: unknown[], signal: AbortSignal): Promise<unknown>;
  cctp?(sourceHash: string, signal: AbortSignal): Promise<unknown>;
  info(body: { type: "orderStatus" | "userFillsByTime" | "userFunding"; [key: string]: unknown }, signal: AbortSignal): Promise<unknown>;
}
export interface GasEvidence {
  nativeAsset: "ETH" | "HYPE"; payer: "evm-account" | "other";
  coverage: "complete" | "incomplete"; gasUsed?: string; effectiveGasPriceWei?: string; executionWei?: string;
  l1DataFee: { status: "reported" | "missing" | "not-applicable"; wei?: string }; totalWei?: string;
}
export interface SwapFlow {
  coverage: "verified-net-swap-flow" | "not-applied" | "unavailable"; issue?: string;
  direction?: "buy" | "sell"; collateral?: { address: string; symbol: string; decimals: number; amountBaseUnits: string; quantity: string };
  stable?: { address: string; symbol: string; decimals: number; amountBaseUnits: string; quantity: string }; stablePerCollateral?: string;
}
export interface EvmEvidence extends Transaction {
  coverage: "verified" | "incomplete" | "unavailable"; issue?: string; receiptStatus?: "success" | "reverted";
  receiptAvailability?: "available" | "missing" | "unsupported-system"; systemExecution?: SystemEvidence;
  withinWindow?: boolean;
  inclusionPosition?: EvmInclusionPosition;
  block?: { number: number; hash: string; timeMs: number; resolutionMs: 1000 }; gas?: GasEvidence; swapFlow: SwapFlow;
}
export interface Fill {
  oid: number; tid: number; transactionHash: string; timeMs: number; withinWindow: boolean; size: string;
  price?: string; fee?: string; feeToken?: string; closedPnl?: string; builderFee?: string; issues: string[];
}
export interface OrderEvidence {
  id: string; episode: string; seq: number; cloid: string; coin: string; side: "buy" | "sell";
  requestedSize: string; journalOutcome: string; coverage: "verified" | "incomplete" | "unavailable" | "not-applied";
  issue?: string; oid?: number; matchedSize?: string; quantityComplete?: boolean; vwap?: string; fills: Fill[];
}
export interface FundingEntry { transactionHash: string; timeMs: number; coin: "BTC" | "ETH" | "unsupported"; coinId: string; usdc: string; positionSize: string; rate: string }
export interface FundingEvidence {
  startTime: number; endTime: number; coverage: "reported-window" | "incomplete" | "unavailable";
  apiWindowComplete: boolean; historicalRetention: "unproven"; attribution: "account-ledger-not-exclusive-strategy-pnl";
  issue?: string; entries: FundingEntry[]; reportedNetUsdc?: string;
}
export interface RunEvidenceReport {
  schemaVersion: 1; generatedAt: string; network: Network; account: string; evmAccount: string;
  journal: Pick<RunSnapshot, "sha256" | "throughSeq" | "range" | "episodes" | "scope" | "window" | "omittedBridgeRecords">;
  evmTransactions: EvmEvidence[]; hyperliquid: { orders: OrderEvidence[]; funding: FundingEvidence };
  coverage: { ordinaryReceipts: { selected: number; verified: number; missing: number; systemUnavailableByDesign: number }; systemExecutions: { selected: number; membershipVerified: number; attested: number; mintVerified: number; gasUnknown: number }; evm: { selected: number; verified: number; missing: number }; swaps: { selected: number; verified: number; missing: number }; orders: { selected: number; verified: number; missing: number }; funding: FundingEvidence["coverage"] };
  summary: { readCalls: number; decodedResponseBytes: number; budgetExhausted: boolean; unresolved: number; gasByNativeAsset: { nativeAsset: "ETH" | "HYPE"; payer: "evm-account"; reportedWei?: string; complete: boolean }[] };
  qualifications: string[];
}
type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid_response"); return v as Obj; };
const integer = (v: unknown): number => { if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Error("invalid_number"); return v as number; };
const hash = (v: unknown): string => { if (typeof v !== "string" || !/^0x[a-f0-9]{64}$/i.test(v)) throw new Error("invalid_hash"); return v.toLowerCase(); };
const address = (v: unknown): string => { if (typeof v !== "string" || !/^0x[a-f0-9]{40}$/i.test(v)) throw new Error("invalid_address"); return v.toLowerCase(); };
const hex = (v: unknown): bigint => { if (typeof v !== "string" || !/^0x[a-f0-9]{1,64}$/i.test(v)) throw new Error("invalid_hex"); return BigInt(v); };
const numberHex = (v: unknown): number => { const n = hex(v); if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("invalid_number"); return Number(n); };
const signedUnits = (v: unknown): bigint => { if (typeof v !== "string" || v.length > 100 || !/^-?\d+(?:\.\d+)?$/.test(v)) throw new Error("invalid_decimal"); return v.startsWith("-") ? -units(v.slice(1)) : units(v); };
const dec = (n: bigint): string => n < 0n ? `-${decimal(-n)}` : decimal(n);
const qty = (v: unknown): string => { const n = signedUnits(v); if (n <= 0n) throw new Error("invalid_quantity"); return dec(n); };
const signed = (v: unknown): string => dec(signedUnits(v));
const issues = new Set(["invalid_response", "invalid_number", "invalid_hash", "invalid_address", "invalid_hex", "invalid_decimal", "invalid_quantity", "request_failed", "request_timeout", "budget_exhausted", "wrong_chain", "receipt_mismatch", "block_mismatch", "future_timestamp", "receipt_missing", "order_missing", "order_mismatch", "fill_mismatch", "fill_quantity_mismatch", "duplicate_conflict", "fill_window_incomplete", "funding_window_incomplete", "funding_mismatch", "missing_fee", "missing_price", "missing_closed_pnl", "unsupported_fee_token", "unsupported_coin", "ambiguous_token_flow"]);
const code = (e: unknown): string => e instanceof Error && issues.has(e.message) ? e.message : "request_failed";
for (const issue of EVM_POSITION_ISSUES) issues.add(issue);
const nativeAsset = (chainId: number): "ETH" | "HYPE" => chainId === 998 || chainId === 999 ? "HYPE" : "ETH";
const tokenQuantity = (n: bigint, decimals: number) => { const s = n.toString().padStart(decimals + 1, "0"); return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "") : s; };

/** Net executor/DEX token flow, excluding owner sweeps and Morpho financing; never infer exposure from supply alone. */
function swapFlow(t: Transaction, r: Obj): SwapFlow {
  if (r.status === "0x0") return { coverage: "not-applied", issue: "reverted_no_swap" };
  if (!t.swap || !t.destination) return { coverage: "unavailable", issue: "unsupported_or_ambiguous_flow" };
  try {
    if (!Array.isArray(r.logs) || r.logs.length > LIMITS.records) throw new Error("ambiguous_token_flow");
    const s = t.swap; const net = new Map([[s.collateral.address, 0n], [s.stable.address, 0n]]); const seen = new Set<number>();
    for (const raw of r.logs) {
      const l = object(raw); const token = address(l.address); if (!net.has(token)) continue;
      // ERC20 Approval and other events do not carry token flow.
      if (!Array.isArray(l.topics) || l.topics[0] !== "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef") continue;
      const index = numberHex(l.logIndex);
      if (seen.has(index) || l.removed === true || hash(l.transactionHash) !== t.hash || hash(l.blockHash) !== hash(r.blockHash)) throw new Error("ambiguous_token_flow");
      seen.add(index);
      const log = decodeEventLog({ abi: erc20Abi, eventName: "Transfer", data: l.data as `0x${string}`, topics: l.topics as [`0x${string}`, ...`0x${string}`[]] });
      const from = log.args.from.toLowerCase(), to = log.args.to.toLowerCase();
      if (from === t.sender || to === t.sender || from === s.morpho || to === s.morpho) continue;
      const n = net.get(token)!;
      net.set(token, n + (to === t.destination ? log.args.value : 0n) - (from === t.destination ? log.args.value : 0n));
    }
    const c = net.get(s.collateral.address)! * (s.direction === "buy" ? 1n : -1n);
    const stable = net.get(s.stable.address)! * (s.direction === "buy" ? -1n : 1n);
    if (c <= 0n || stable <= 0n) throw new Error("ambiguous_token_flow");
    const price = stable * 10n ** BigInt(s.collateral.decimals) * 10n ** 18n / (c * 10n ** BigInt(s.stable.decimals));
    return { coverage: "verified-net-swap-flow", direction: s.direction, collateral: { ...s.collateral, amountBaseUnits: String(c), quantity: tokenQuantity(c, s.collateral.decimals) }, stable: { ...s.stable, amountBaseUnits: String(stable), quantity: tokenQuantity(stable, s.stable.decimals) }, stablePerCollateral: decimal(price) };
  } catch { return { coverage: "unavailable", issue: "ambiguous_token_flow" }; }
}

export async function collectRunEvidence(snapshot: RunSnapshot, sources: ReadSources, o: { account: string; evmAccount: string; network: Network; now?: number; totalMs?: number }): Promise<RunEvidenceReport> {
  const account = address(o.account), evmAccount = address(o.evmAccount); const now = o.now ?? Date.now();
  if (snapshot.transactions.length > LIMITS.transactions || snapshot.orders.length > LIMITS.orders) throw new Error("run evidence: selection exceeds limits");
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(snapshot.window.startTime) || !Number.isSafeInteger(snapshot.window.endTime) || snapshot.window.startTime < 0 || snapshot.window.endTime < snapshot.window.startTime || snapshot.window.endTime > now || snapshot.window.endTime - snapshot.window.startTime > LIMITS.windowMs) throw new Error("run evidence: invalid or future funding window");
  const totalMs = Math.min(o.totalMs ?? LIMITS.totalMs, LIMITS.totalMs); if (!(totalMs > 0)) throw new Error("run evidence: invalid deadline");
  const deadline = performance.now() + totalMs; let readCalls = 0; let decodedResponseBytes = 0; let budgetExhausted = false; let records = 0;
  const cache = new Map<string, Promise<unknown>>();
  const read = (key: string, f: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> => {
    if (budgetExhausted || performance.now() >= deadline) { budgetExhausted = true; return Promise.reject(new Error("budget_exhausted")); }
    const old = cache.get(key); if (old) return old;
    const result = (async () => {
      const started = performance.now();
      if (started >= deadline || readCalls >= LIMITS.requests) { budgetExhausted = true; throw new Error("budget_exhausted"); }
      const requestDeadline = Math.min(deadline, started + LIMITS.requestMs);
      const cappedByTotal = requestDeadline === deadline;
      readCalls++; const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = () => {
        // A total-budget timer can fire slightly early because timers truncate fractional milliseconds.
        // Its scheduled boundary, not a rounded wall-clock reading, determines budget exhaustion.
        if (cappedByTotal || performance.now() >= deadline) budgetExhausted = true;
        controller.abort(); return new Error("request_timeout");
      };
      const checkReply = () => { if (controller.signal.aborted || performance.now() >= requestDeadline) throw expired(); };
      try {
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(expired()), Math.max(0, requestDeadline - performance.now())); });
        const value = await Promise.race([Promise.resolve().then(() => { checkReply(); return f(controller.signal); }), timeout]);
        // Promise continuations can run before an already-due timer when a transport blocks the event loop.
        checkReply();
        const encoded = JSON.stringify(value); checkReply();
        if (encoded === undefined) throw new Error("invalid_response");
        const size = Buffer.byteLength(encoded);
        if (size > LIMITS.responseBytes || decodedResponseBytes + size > LIMITS.responseBudgetBytes) { budgetExhausted = true; throw new Error("budget_exhausted"); }
        checkReply(); decodedResponseBytes += size;
        return value;
      }
      finally { if (timer) clearTimeout(timer); }
    })();
    cache.set(key, result); return result;
  };
  const time = (v: unknown) => { const n = integer(v); if (n > now + 60_000) throw new Error("future_timestamp"); return n; };
  const rows = (v: unknown) => { if (!Array.isArray(v) || v.length > LIMITS.pageRows) throw new Error("invalid_response"); return v; };
  const evmTransactions: EvmEvidence[] = [];
  for (const t of snapshot.transactions) {
    const e: EvmEvidence = { ...t, coverage: "unavailable", swapFlow: { coverage: "unavailable", issue: "receipt_unverified" } }; evmTransactions.push(e);
    try {
      if (t.issue) { e.issue = "candidate_identity_unproven"; continue; }
      if (t.identity === "signed-owner" && t.sender !== evmAccount) throw new Error("receipt_mismatch");
      if (numberHex(await read(`chain:${t.chainId}`, signal => sources.evm(t.chainId, "eth_chainId", [], signal))) !== t.chainId) throw new Error("wrong_chain");
      const value = await read(`receipt:${t.chainId}:${t.hash}`, signal => sources.evm(t.chainId, "eth_getTransactionReceipt", [t.hash], signal));
      if (value === null) {
        e.receiptAvailability = "missing";
        if (t.systemWithdrawal) {
          e.systemExecution = await collectSystemExecution(t, sources, read, { network: o.network, account, evmAccount, now });
          if (e.systemExecution.membership === "verified") {
            e.receiptAvailability = "unsupported-system"; e.block = e.systemExecution.block;
            e.withinWindow = e.block!.timeMs >= snapshot.window.startTime && e.block!.timeMs <= snapshot.window.endTime;
            e.coverage = "incomplete"; e.issue = "system_gas_unknown"; continue;
          }
        }
        throw new Error("receipt_missing");
      }
      e.receiptAvailability = "available";
      const r = object(value);
      if (hash(r.transactionHash) !== t.hash || (t.sender && address(r.from) !== t.sender) || (t.destination && address(r.to) !== t.destination) || r.status !== "0x0" && r.status !== "0x1") throw new Error("receipt_mismatch");
      const number = numberHex(r.blockNumber); const blockHash = hash(r.blockHash);
      if (t.journalBlock !== undefined && t.journalBlock !== number) throw new Error("receipt_mismatch");
      const b = object(await read(`block:${t.chainId}:${blockHash}`, signal => sources.evm(t.chainId, "eth_getBlockByHash", [blockHash, false], signal)));
      if (hash(b.hash) !== blockHash || numberHex(b.number) !== number || !Array.isArray(b.transactions) || !b.transactions.some(h => typeof h === "string" && h.toLowerCase() === t.hash)) throw new Error("block_mismatch");
      e.block = { number, hash: blockHash, timeMs: time(numberHex(b.timestamp) * 1000), resolutionMs: 1000 };
      e.inclusionPosition = evmInclusionPosition(t.hash, r.transactionIndex, b.transactions);
      e.withinWindow = e.block.timeMs >= snapshot.window.startTime && e.block.timeMs <= snapshot.window.endTime;
      e.receiptStatus = r.status === "0x1" ? "success" : "reverted";
      const gas: GasEvidence = { nativeAsset: nativeAsset(t.chainId), payer: address(r.from) === evmAccount ? "evm-account" : "other", coverage: "incomplete", l1DataFee: { status: t.chainId === 8453 || t.chainId === 84532 ? "missing" : "not-applicable" } };
      e.gas = gas;
      if (r.gasUsed !== undefined && r.effectiveGasPrice !== undefined) {
        const used = hex(r.gasUsed), price = hex(r.effectiveGasPrice); gas.gasUsed = String(used); gas.effectiveGasPriceWei = String(price); gas.executionWei = String(used * price);
        if (gas.l1DataFee.status === "not-applicable") gas.l1DataFee.wei = "0";
        if (r.l1Fee !== undefined && r.l1Fee !== null) gas.l1DataFee = { status: "reported", wei: String(hex(r.l1Fee)) };
        // Additional fee schedules change across hardforks. Do not mislabel execution+L1 as the full total when
        // a nonzero operator term or unsupported blob fee is present; never guess a hardfork from the current date.
        const extra = r.type === "0x3" || [r.operatorFeeScalar, r.operatorFeeConstant].some(v => v !== undefined && v !== null && hex(v) !== 0n);
        if (gas.l1DataFee.wei !== undefined && !extra) { gas.totalWei = String(used * price + BigInt(gas.l1DataFee.wei)); gas.coverage = "complete"; }
      }
      e.swapFlow = swapFlow(t, r);
      e.coverage = gas.coverage === "complete" ? "verified" : "incomplete";
      if (gas.coverage !== "complete") e.issue = "gas_terms_missing_or_unsupported";
    } catch (err) { e.issue = code(err); }
  }
  const orders: OrderEvidence[] = [];
  const seenOrders = new Set<string>();
  const order = async (c: Candidate, e: OrderEvidence) => {
    if (!c.cloid || seenOrders.has(c.cloid)) throw new Error("order_mismatch"); seenOrders.add(c.cloid);
    if (c.problem || c.accountProof !== "direct-owner-l1" || c.account !== account || c.network !== o.network) { e.issue = "hl_account_association_unproven"; return; }
    if (c.journalOutcome === "none") { e.coverage = "not-applied"; return; }
    if (c.journalOutcome !== "applied") { e.issue = "unsettled_journal_order"; return; }
    const response = object(await read(`order:${c.cloid}`, signal => sources.info({ type: "orderStatus", user: account, oid: c.cloid }, signal)));
    if (response.status !== "order") throw new Error("order_missing");
    const details = object(response.order), remote = object(details.order); const side = c.direction === "increase" ? "A" : "B";
    if (remote.cloid !== c.cloid || remote.coin !== c.coin || remote.side !== side || units(String(remote.origSz)) !== units(c.requestedSize!)) throw new Error("order_mismatch");
    const oid = integer(remote.oid); e.oid = oid;
    const expected = c.expectedFilled ?? (details.status === "filled" ? c.requestedSize : undefined);
    if (expected !== undefined && units(expected) > units(c.requestedSize!)) throw new Error("fill_quantity_mismatch");
    if (expected !== undefined && units(expected) === 0n) { e.coverage = "not-applied"; e.quantityComplete = true; e.matchedSize = "0"; return; }
    const fills = new Map<string, Fill>(); let cursor = c.startTime!; let sum = 0n;
    for (let page = 0; page < LIMITS.pages; page++) {
      const batch = rows(await read(`fills:${cursor}:${c.endTime}`, signal => sources.info({ type: "userFillsByTime", user: account, startTime: cursor, endTime: c.endTime, aggregateByTime: false, reversed: false }, signal)));
      let last = cursor; const before = fills.size;
      for (const raw of batch) {
        const f = object(raw); const at = time(f.time); if (at < cursor || at > c.endTime!) throw new Error("fill_mismatch"); last = Math.max(last, at);
        if (f.oid !== oid) continue;
        if (f.coin !== c.coin || f.side !== side || f.cloid !== undefined && f.cloid !== c.cloid) throw new Error("fill_mismatch");
        const fill: Fill = { oid, tid: integer(f.tid), transactionHash: hash(f.hash), timeMs: at, withinWindow: at >= snapshot.window.startTime && at <= snapshot.window.endTime, size: qty(f.sz), issues: [] };
        for (const [field, label] of [["px", "price"], ["fee", "fee"], ["closedPnl", "closedPnl"], ["builderFee", "builderFee"]] as const) {
          if (f[field] === undefined) { if (field !== "builderFee") fill.issues.push(field === "px" ? "missing_price" : field === "fee" ? "missing_fee" : "missing_closed_pnl"); }
          else fill[label] = field === "px" ? qty(f[field]) : signed(f[field]);
        }
        if (["USDC", "USDT", "HYPE", "USDH", "USDE", "USDS"].includes(String(f.feeToken))) fill.feeToken = String(f.feeToken); else fill.issues.push("unsupported_fee_token");
        const key = `${oid}:${fill.tid}`; const previous = fills.get(key);
        if (previous) { if (JSON.stringify(previous) !== JSON.stringify(fill)) throw new Error("duplicate_conflict"); continue; }
        if (++records > LIMITS.records) { budgetExhausted = true; throw new Error("budget_exhausted"); }
        fills.set(key, fill); sum += units(fill.size);
        if (sum > units(c.requestedSize!) || expected !== undefined && sum > units(expected)) throw new Error("fill_quantity_mismatch");
      }
      if (expected !== undefined && sum === units(expected)) break;
      if (batch.length === 0 || last <= cursor && fills.size === before) break;
      cursor = last; // Inclusive pagination: never skip another fill at the boundary millisecond.
    }
    e.fills = [...fills.values()].sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid); e.matchedSize = decimal(sum);
    e.quantityComplete = expected !== undefined && sum === units(expected);
    if (e.quantityComplete && sum > 0n && e.fills.every(f => f.price !== undefined)) e.vwap = decimal(e.fills.reduce((n, f) => n + units(f.price!) * units(f.size), 0n) / sum);
    e.coverage = e.quantityComplete && e.fills.every(f => f.issues.length === 0) ? "verified" : "incomplete";
    if (!e.quantityComplete) e.issue = "fill_window_incomplete"; else if (e.coverage !== "verified") e.issue = "fill_economics_incomplete";
  };
  for (const c of snapshot.orders) {
    const e: OrderEvidence = { id: c.id, episode: c.episode, seq: c.seq, cloid: c.cloid!, coin: ["BTC", "ETH"].includes(c.coin) ? c.coin : "unsupported", side: c.direction === "increase" ? "sell" : "buy", requestedSize: c.requestedSize!, journalOutcome: c.journalOutcome, coverage: "unavailable", fills: [] }; orders.push(e);
    try { await order(c, e); } catch (err) { e.issue = code(err); }
  }
  const funding: FundingEvidence = { ...snapshot.window, coverage: "unavailable", apiWindowComplete: false, historicalRetention: "unproven", attribution: "account-ledger-not-exclusive-strategy-pnl", entries: [] };
  const payments = new Map<string, FundingEntry>(); let cursor = snapshot.window.startTime;
  try {
    for (let page = 0; page < LIMITS.pages; page++) {
      const batch = rows(await read(`funding:${cursor}:${snapshot.window.endTime}`, signal => sources.info({ type: "userFunding", user: account, startTime: cursor, endTime: snapshot.window.endTime }, signal)));
      let last = cursor;
      for (const raw of batch) {
        const row = object(raw), delta = object(row.delta), at = time(row.time);
        if (delta.type !== "funding" || at < cursor || at > snapshot.window.endTime) throw new Error("funding_mismatch");
        last = Math.max(last, at);
        if (typeof delta.coin !== "string" || !/^[A-Za-z0-9:_./@-]{1,64}$/.test(delta.coin)) throw new Error("funding_mismatch");
        // Unknown public coin labels stay redacted, but their stable digest prevents cross-coin collisions both
        // here and when a consumer deduplicates overlapping reports. They never certify supported-coin coverage.
        const coinId = createHash("sha256").update(delta.coin).digest("hex");
        const f: FundingEntry = { transactionHash: hash(row.hash), timeMs: at, coin: delta.coin === "BTC" || delta.coin === "ETH" ? delta.coin : "unsupported", coinId, usdc: signed(delta.usdc), positionSize: signed(delta.szi), rate: signed(delta.fundingRate) };
        const key = `${f.transactionHash}:${f.timeMs}:${coinId}`; const old = payments.get(key);
        if (old) { if (JSON.stringify(old) !== JSON.stringify(f)) throw new Error("duplicate_conflict"); continue; }
        if (++records > LIMITS.records) { budgetExhausted = true; throw new Error("budget_exhausted"); } payments.set(key, f);
      }
      // Info time-range pages are capped at 500 elements/distinct blocks. A short page exhausts the returned window,
      // never proves the venue retained all historical payments. Exact-order fill completeness is separate above.
      if (batch.length < 500) { funding.apiWindowComplete = true; break; }
      if (last <= cursor) break;
      cursor = last;
    }
    funding.coverage = funding.apiWindowComplete ? "reported-window" : "incomplete";
    if (!funding.apiWindowComplete) funding.issue = "funding_window_incomplete";
    if ([...payments.values()].some(f => f.coin === "unsupported")) { funding.coverage = "incomplete"; funding.issue = "unsupported_coin"; }
  } catch (err) { funding.issue = code(err); funding.coverage = payments.size ? "incomplete" : "unavailable"; }
  funding.entries = [...payments.values()].sort((a, b) => a.timeMs - b.timeMs || a.transactionHash.localeCompare(b.transactionHash));
  if (funding.entries.length) funding.reportedNetUsdc = dec(funding.entries.reduce((n, f) => n + signedUnits(f.usdc), 0n));
  const evmMissing = evmTransactions.filter(e => e.coverage !== "verified").length; const orderMissing = orders.filter(e => e.coverage !== "verified" && e.coverage !== "not-applied").length;
  const totals: RunEvidenceReport["summary"]["gasByNativeAsset"] = [];
  for (const asset of ["ETH", "HYPE"] as const) {
    const selected = evmTransactions.filter(t => t.withinWindow !== false && nativeAsset(t.chainId) === asset && (t.identity === "signed-owner" || t.gas?.payer === "evm-account"));
    if (selected.length) totals.push({ nativeAsset: asset, payer: "evm-account", ...(selected.some(t => t.gas?.totalWei !== undefined) && { reportedWei: String(selected.reduce((sum, t) => sum + BigInt(t.gas?.totalWei ?? 0), 0n)) }), complete: selected.every(t => t.gas?.totalWei !== undefined) });
  }
  const { transactions: _, orders: __, ...journal } = snapshot;
  const swaps = evmTransactions.filter(t => t.receiptStatus !== "reverted" && (t.role === "open" || t.role === "close" || t.role === "swap"));
  const verifiedSwaps = swaps.filter(t => t.swapFlow.coverage === "verified-net-swap-flow").length;
  return { schemaVersion: 1, generatedAt: new Date(now).toISOString(), network: o.network, account, evmAccount, journal, evmTransactions, hyperliquid: { orders, funding }, coverage: { ordinaryReceipts: { selected: evmTransactions.filter(e => e.receiptAvailability !== "unsupported-system").length, verified: evmTransactions.filter(e => e.receiptStatus !== undefined).length, missing: evmTransactions.filter(e => e.receiptStatus === undefined && e.receiptAvailability !== "unsupported-system").length, systemUnavailableByDesign: evmTransactions.filter(e => e.receiptAvailability === "unsupported-system").length }, systemExecutions: { selected: evmTransactions.filter(e => e.systemWithdrawal).length, membershipVerified: evmTransactions.filter(e => e.systemExecution?.membership === "verified").length, attested: evmTransactions.filter(e => ["iris-attested", "mint-verified"].includes(e.systemExecution?.outcome ?? "")).length, mintVerified: evmTransactions.filter(e => e.systemExecution?.outcome === "mint-verified").length, gasUnknown: evmTransactions.filter(e => e.systemExecution?.gas.coverage === "unknown").length }, evm: { selected: evmTransactions.length, verified: evmTransactions.length - evmMissing, missing: evmMissing }, swaps: { selected: swaps.length, verified: verifiedSwaps, missing: swaps.length - verifiedSwaps }, orders: { selected: orders.length, verified: orders.filter(e => e.coverage === "verified").length, missing: orderMissing }, funding: funding.coverage }, summary: { readCalls, decodedResponseBytes, budgetExhausted, unresolved: evmMissing + orderMissing + swaps.length - verifiedSwaps + Number(funding.coverage !== "reported-window") + snapshot.omittedBridgeRecords, gasByNativeAsset: totals }, qualifications: [
    "Read-only evidence, not a PnL statement or a trading-time safety bound. No hot-path queries, signing or journal mutation.",
    "Gas is native wei, ETH on Base/Ethereum and HYPE on HyperEVM; no gas/USD valuation is inferred. Partial sums are labeled incomplete. External relayer gas is not account spend.",
    "Base L1 fee absent is missing, not zero. Reverted receipts still spend gas. Unsupported blob/nonzero operator fee terms leave total unknown; no unreported fee components are invented.",
    "Swap price is transaction aggregate executor/DEX net flow for supported tokens, excluding owner sweeps and Morpho financing; no per-route execution price, oracle price or supply/withdraw exposure delta is inferred. Stablecoin units are not independently priced USD.",
    "HL fill fees are actual reported feeToken amounts; fee already includes builderFee, which is retained only as a breakdown. closedPnl excludes fees/funding and is not net strategy PnL.",
    "Fills are reconciled to exact journal/filled-order quantity; retained history is limited to the most recent 10000 fills. Missing economics are never set to zero. API-wallet/vault association remains unsupported.",
    "Funding is +USDC received / -USDC paid for the public account window, not exclusively the selected strategy. A scanned API window does not prove historical retention; empty history does not prove zero funding.",
    "Journal selection retains full context of touched episodes/bridge actions; older transaction context may be included. Missing bridge association is counted. Read calls are logical operations; an RPC operation can try up to three endpoints under one deadline.",
    "withinWindow uses actual receipt-block/fill time; false marks earlier/later context, not observation-window spend. Gas sums exclude known outside-window receipts. Order VWAP reconciles the entire order; use withinWindow fills for window-specific economics.",
    "HyperCore system membership, Iris outcome and destination mint are separate from ordinary receipts. Declared zero gas price does not prove zero native or HyperCore withdrawal cost; system gas stays unknown. Missing system scans never prove absence.",
    "Except separately reported source-bound CCTP feeExecuted, bridge service/withdrawal fees, lending interest, token USD depegs, gas USD conversion and current unrealized PnL are unsupported here, not zero. This evidence must not be substituted for the engine's monetary limits.",
  ] };
}
