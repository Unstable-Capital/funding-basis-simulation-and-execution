/** Presentation of collector-reported EVM positions. No canonical ancestry, finality or cross-chain inference. */
import { array, object, type Row } from "./model.ts";

const hash = (x: unknown) => typeof x === "string" && /^0x[0-9a-f]{64}$/i.test(x) ? x.toLowerCase() : undefined;
const integer = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
/** Same supported-system qualification used for ordinary receipt/gas accounting. */
export function hasSystemMembership(t: Row): boolean {
  const system = object(t.systemExecution), block = object(system.block), txHash = hash(t.hash);
  return t.receiptAvailability === "unsupported-system" && (t.chainId === 998 || t.chainId === 999) && system.membership === "verified" &&
    txHash !== undefined && hash(system.canonicalSourceHash) === txHash && integer(block.number) !== undefined && hash(block.hash) !== undefined && integer(block.timeMs) !== undefined;
}
export interface InclusionRow {
  hash?: string; chainId?: number; blockNumber?: number; blockHash?: string; blockTime?: number;
  transactionIndex?: number; source?: "receipt-and-block" | "block-array-only";
  receiptStatus?: "success" | "reverted"; journalSequences: number[];
  status: "observed" | "unavailable" | "ambiguous"; reasons: string[];
}

export function inclusionOrder(transactions: readonly Row[]) {
  if (transactions.length > 500) throw new Error("inclusion_order_transaction_limit");
  const rows: InclusionRow[] = []; let excludedSystemTransactions = 0;
  for (const t of transactions) {
    if (hasSystemMembership(t)) { excludedSystemTransactions++; continue; }
    const p = object(t.inclusionPosition);
    const row: InclusionRow = { hash: hash(t.hash), chainId: integer(t.chainId), blockNumber: integer(t.blockNumber), blockHash: hash(t.blockHash), blockTime: integer(t.blockTime),
      transactionIndex: integer(p.transactionIndex), source: p.source === "receipt-and-block" || p.source === "block-array-only" ? p.source : undefined,
      receiptStatus: t.receiptStatus === "success" || t.receiptStatus === "reverted" ? t.receiptStatus : undefined,
      journalSequences: [...new Set(array(t.refs).flatMap(ref => { const seq = integer(object(ref).seq); return seq !== undefined && seq > 0 ? [seq] : []; }))].sort((a, b) => a - b),
      status: "observed", reasons: [] };
    if (!row.hash || !row.chainId || row.blockNumber === undefined || !row.blockHash || row.blockTime === undefined || row.transactionIndex === undefined || !row.source || !row.receiptStatus) {
      row.status = "unavailable"; row.reasons.push("missing-or-invalid-inclusion-position");
    }
    // Identical references do not invent a second transaction; retain genuinely different observations.
    const same = rows.find(r => r.hash && r.chainId && r.hash === row.hash && r.chainId === row.chainId && r.blockNumber === row.blockNumber && r.blockHash === row.blockHash && r.transactionIndex === row.transactionIndex && r.blockTime === row.blockTime && r.receiptStatus === row.receiptStatus && r.status === row.status);
    if (same) {
      same.journalSequences = [...new Set([...same.journalSequences, ...row.journalSequences])].sort((a, b) => a - b);
      if (row.source === "receipt-and-block") same.source = row.source;
    }
    else rows.push(row);
  }
  const mark = (a: InclusionRow, b: InclusionRow, why: string) => {
    for (const r of [a, b]) { r.status = "ambiguous"; if (!r.reasons.includes(why)) r.reasons.push(why); }
  };
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const a = rows[i]!, b = rows[j]!;
    if (!a.chainId || a.chainId !== b.chainId) continue;
    if (a.hash && a.hash === b.hash && ["blockHash", "blockNumber", "transactionIndex", "receiptStatus", "blockTime"].some(k => {
      const x = a[k as keyof InclusionRow], y = b[k as keyof InclusionRow]; return x !== undefined && y !== undefined && x !== y;
    })) mark(a, b, "transaction-position-conflict");
    if (a.blockHash && a.blockHash === b.blockHash && a.blockNumber !== undefined && b.blockNumber !== undefined && a.blockNumber !== b.blockNumber) mark(a, b, "block-height-conflict");
    if (a.blockNumber !== undefined && a.blockNumber === b.blockNumber && a.blockHash && b.blockHash) {
      if (a.blockHash !== b.blockHash) mark(a, b, "competing-block-hashes");
      else if (a.blockTime !== undefined && b.blockTime !== undefined && a.blockTime !== b.blockTime) mark(a, b, "block-time-conflict");
      else if (a.transactionIndex !== undefined && a.transactionIndex === b.transactionIndex && a.hash && b.hash && a.hash !== b.hash) mark(a, b, "block-position-conflict");
    }
  }
  const chains = [...new Set(rows.map(r => r.chainId).filter((n): n is number => n !== undefined && n > 0))].sort((a, b) => a - b).map(chainId => {
    const selected = rows.filter(r => r.chainId === chainId), ambiguous = selected.some(r => r.status === "ambiguous");
    // A conflicting chain view is not sorted into a seemingly authoritative total order.
    const positions = ambiguous ? [] : selected.filter(r => r.status === "observed").toSorted((a, b) => a.blockNumber! - b.blockNumber! || a.transactionIndex! - b.transactionIndex!);
    return { chainId, status: ambiguous ? "ambiguous" as const : selected.some(r => r.status === "unavailable") ? "partial" as const : "observed" as const, positions };
  });
  return { rows, chains, excludedSystemTransactions, unavailable: rows.filter(r => r.status === "unavailable").length, ambiguous: rows.filter(r => r.status === "ambiguous").length,
    qualification: "Collector-reported positions within returned EVM blocks. Block-array-only lacks receipt-index corroboration. No common canonical ancestry, finality, internal-call ordering, total transaction coverage or cross-chain ordering is established. Journal sequence is intention/observation order, not inclusion order." };
}

export function inclusionMarkdown(order: ReturnType<typeof inclusionOrder>): string[] {
  const cell = (x: unknown) => String(x ?? "unavailable").replace(/[|\r\n<>]/g, " ");
  const lines = ["## Observed EVM inclusion positions", "", order.qualification, "",
    `${order.rows.length} retained observations; ${order.unavailable} unavailable; ${order.ambiguous} conflicting. ${order.excludedSystemTransactions} HyperCore system records excluded from ordinary EVM positions.`, "",
    "| Chain | Transaction | Block / index | Block hash | Receipt | Source / position status | Journal sequences |", "|---|---|---|---|---|---|---|"];
  const ordered = order.chains.flatMap(c => c.positions), rest = order.rows.filter(r => !ordered.includes(r));
  for (const r of [...ordered, ...rest].slice(-100)) lines.push(`| ${cell(r.chainId)} | ${cell(r.hash)} | ${cell(r.blockNumber)} / ${cell(r.transactionIndex)} | ${cell(r.blockHash)} | ${cell(r.receiptStatus)} | ${cell(r.source)} / ${r.status}${r.reasons.length ? ` (${r.reasons.join(", ")})` : ""} | ${r.journalSequences.join(", ") || "unavailable"} |`);
  if (order.rows.length > 100) lines.push("", `${order.rows.length - 100} observations omitted from this table; all remain in JSON.`);
  if (!order.rows.length) lines.push("| No ordinary EVM position evidence supplied | — | — | — | — | — | — |");
  return lines;
}
