/** Read-only projection. Signed keys are consumed locally and never retained in a report. */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { decodeFunctionData, keccak256, parseTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerialized } from "viem";
import { fold, type EpisodeState } from "../engine/episode.ts";
import { episodeEntrySchema, type EpisodeEntry } from "../engine/types.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { ownerSigned } from "../state/hl-identity.ts";

export const LIMITS = { journalBytes: 64 * 1024 * 1024, actions: 500, requests: 1024, pagesPerOrder: 8, fillsPerOrder: 10_000, reportBytes: 8 * 1024 * 1024, requestMs: 10_000, explorerBlockMs: 80_000, explorerBlockBytes: 16 << 20, totalMs: 120_000 } as const;
export type Network = "mainnet" | "testnet";
export interface JournalRange { fromSeqExclusive: number; toSeqInclusive: number }
export interface Selection { episodes?: readonly string[]; since?: number; until?: number; range?: JournalRange }
export interface Snapshot { sha256: string; throughSeq: number; range?: JournalRange; episodes: { state: EpisodeState; entries: EpisodeEntry[] }[] }
export interface Candidate {
  id: string; episode: string; step: number; intent: number; seq: number; journalAtMs: number; planGeneration: number;
  journalOutcome: "applied" | "none" | "unsettled";
  network: Network; chainId: number; coin: string;
  leg: "long" | "short"; direction: "increase" | "decrease";
  hash?: Hex; sender?: string; destination?: string; journalBlock?: number;
  cloid?: Hex; requestedSize?: string; expectedFilled?: string; startTime?: number; endTime?: number;
  account?: string; accountProof?: "direct-owner-l1";
  rangeContext?: "intent-in-range" | "settlement-in-range" | "pre-range-context";
  problem?: string;
}

/** Snapshot a stable complete prefix once. Concurrent append/torn final lines cannot change the evidence selected. */
export function journalSnapshot(path: string, selection: Selection = {}): Snapshot {
  const range = selection.range;
  if (range && (!Number.isSafeInteger(range.fromSeqExclusive) || !Number.isSafeInteger(range.toSeqInclusive) || range.fromSeqExclusive < 0 || range.toSeqInclusive < range.fromSeqExclusive)) throw new Error("execution gaps: invalid journal range");
  if (statSync(path).size > LIMITS.journalBytes) throw new Error("execution gaps: journal exceeds 64 MiB; archive/select a smaller journal");
  const bytes = readFileSync(path);
  if (bytes.length > LIMITS.journalBytes) throw new Error("execution gaps: journal exceeds 64 MiB");
  const complete = bytes.subarray(0, bytes.lastIndexOf(10) + 1);
  const grouped = new Map<string, EpisodeEntry[]>();
  let throughSeq = 0;
  let end = 0;
  for (let offset = 0; offset < complete.length && (!range || throughSeq < range.toSeqInclusive);) {
    end = complete.indexOf(10, offset) + 1;
    const line = complete.subarray(offset, end - 1).toString("utf8");
    offset = end;
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(line); } catch { throw new Error("execution gaps: invalid journal JSON"); }
    if (!Number.isSafeInteger(entry.seq) || entry.seq !== throughSeq + 1) throw new Error("execution gaps: inconsistent journal sequence");
    throughSeq = entry.seq as number;
    if (entry.kind !== "episode") continue;
    if (selection.episodes && !selection.episodes.includes(String(entry.id))) continue;
    const parsed = episodeEntrySchema.safeParse(entry);
    if (!parsed.success) throw new Error(`execution gaps: invalid episode record at seq ${throughSeq}`);
    const entries = grouped.get(parsed.data.id) ?? [];
    entries.push(parsed.data); grouped.set(parsed.data.id, entries);
  }
  if (range && throughSeq !== range.toSeqInclusive) throw new Error("execution gaps: journal range is not fully present");
  const prefix = range ? complete.subarray(0, end) : complete;
  if (selection.episodes?.some(id => !grouped.has(id))) throw new Error("execution gaps: a requested episode is absent from the journal");
  const episodes = [...grouped.values()].filter(entries => {
    const at = Date.parse(entries[0]!.at);
    return (!range || entries.some(e => e.seq > range.fromSeqExclusive)) && (selection.since === undefined || at >= selection.since) && (selection.until === undefined || at <= selection.until);
  }).map(entries => {
    try { return { state: fold(entries), entries }; } catch { throw new Error("execution gaps: inconsistent episode history"); }
  });
  return { sha256: createHash("sha256").update(prefix).digest("hex"), throughSeq, ...(range && { range: { ...range } }), episodes };
}

/** Exact nonnegative decimal quantities, including JS settlement numbers rendered in exponent notation. */
export function units(value: string): bigint {
  const m = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!m || value.length > 100) throw new Error("invalid quantity");
  const exp = Number(m[3] ?? 0) - (m[2]?.length ?? 0) + 18;
  if (!Number.isSafeInteger(exp) || exp < 0 || exp > 36) throw new Error("unsupported quantity precision");
  return BigInt(m[1]! + (m[2] ?? "")) * 10n ** BigInt(exp);
}
export function decimal(value: bigint): string {
  const n = value.toString().padStart(19, "0");
  return `${n.slice(0, -18)}.${n.slice(-18)}`.replace(/\.?0+$/, "") || "0";
}

/** Only executor open/close change the hedged long quantity. Debt-only and margin/bridge/preparatory actions are excluded. */
export async function candidates(snapshot: Snapshot, o: { account: string; evmAccount: string; network: Network }): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const ids = new Set<string>();
  for (const { state: ep, entries } of snapshot.episodes) {
    const cfg = ep.config as { mode?: string; strategy?: { market?: string }; markets?: Record<string, { chain: string; hedge: { coin: string } }>; chains?: Record<string, { chainId: number }> };
    const market = cfg.markets?.[cfg.strategy?.market ?? ""];
    const chainId = market && cfg.chains?.[market.chain]?.chainId;
    if (!market || !Number.isSafeInteger(chainId)) throw new Error("execution gaps: episode market/chain is unavailable");
    const network: Network | undefined = cfg.mode === "live" ? "mainnet" : cfg.mode === "testnet" ? "testnet" : undefined;
    if (!network || network !== o.network) throw new Error("execution gaps: selected history is a fork or a different Hyperliquid network");
    for (const step of ep.steps) {
      const intentEntries = entries.filter(e => e.phase === "intent" && e.index === step.index);
      for (const [intent, rec] of step.intents.entries()) {
        const key = rec.key;
        const s = step.settled.find(x => x.intent === intent);
        const entry = intentEntries[intent]!;
        const planGeneration = entries.findLast(e => e.seq <= entry.seq && (e.phase === "planned" || e.phase === "replanned" || e.phase === "recovery"))!.seq;
        const settlementEntry = entries.find(e => e.phase === "settled" && e.index === step.index && e.data.intent === intent);
        const rangeContext: Candidate["rangeContext"] = snapshot.range ? entry.seq > snapshot.range.fromSeqExclusive ? "intent-in-range" : settlementEntry && settlementEntry.seq > snapshot.range.fromSeqExclusive ? "settlement-in-range" : "pre-range-context" : undefined;
        const common = { id: `${ep.id}:${step.index}:${intent}`, episode: ep.id, step: step.index, intent, seq: entry.seq, journalAtMs: Date.parse(entry.at), planGeneration, journalOutcome: s?.status ?? "unsettled" as const, network, chainId: chainId!, coin: market.hedge.coin, ...(rangeContext && { rangeContext }) };
        let c: Candidate | undefined;
        if (key.kind === "baseTx" && !key.cancelOf && rec.target.kind === "resizeLong") {
          let parsed: ReturnType<typeof parseTransaction>;
          try { parsed = parseTransaction(key.raw); } catch { throw new Error("execution gaps: malformed signed transaction in journal"); }
          let method: string;
          try { method = decodeFunctionData({ abi: leverageExecutorAbi, data: parsed.data ?? "0x" }).functionName; } catch { continue; }
          if (method !== "open" && method !== "close") continue;
          const sender = await recoverTransactionAddress({ serializedTransaction: key.raw as TransactionSerialized });
          c = { ...common, leg: "long", direction: method === "open" ? "increase" : "decrease", hash: key.hash, sender, destination: parsed.to ?? undefined, ...(s?.block !== undefined && { journalBlock: s.block }) };
          if (keccak256(key.raw).toLowerCase() !== key.hash.toLowerCase() || parsed.chainId !== chainId || parsed.nonce !== key.nonce || sender.toLowerCase() !== o.evmAccount.toLowerCase() || !parsed.to) c.problem = "journal_transaction_identity_mismatch";
        } else if (key.kind === "hlOrder" && rec.target.kind === "resizeShort") {
          c = { ...common, leg: "short", direction: key.side === "sell" ? "increase" : "decrease", cloid: key.cloid, requestedSize: key.size, ...(s?.status === "applied" && s.filled !== undefined && { expectedFilled: String(s.filled) }), startTime: Math.max(0, (key.signed?.nonce ?? common.journalAtMs) - 60_000), endTime: key.expiresAfter + 60_000 };
          try { if (units(key.size) <= 0n || (c.expectedFilled !== undefined && units(c.expectedFilled) > units(key.size))) c.problem = "invalid_order_quantity"; } catch { c.problem = "invalid_order_quantity"; }
          // Remote order fields alone cannot bind a journal key to its historical account. This pure check
          // recovers the direct owner and network without enrolling, loading secrets or modifying the journal.
          const account = o.account.toLowerCase() as Address;
          if (await ownerSigned(key, { account, signer: account, network })) {
            c.account = account; c.accountProof = "direct-owner-l1";
          } else c.problem = "hl_account_association_unproven";
        }
        if (c) {
          const identity = c.hash ?? c.cloid!;
          if (ids.has(identity)) c.problem = "duplicate_journal_action_identity";
          ids.add(identity); out.push(c);
          if (out.length > LIMITS.actions) throw new Error("execution gaps: more than 500 resize actions; select fewer episodes");
        }
      }
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}
