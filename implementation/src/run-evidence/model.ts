/** Bounded historical projection. Signed bytes are consumed locally, never copied into evidence. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decodeFunctionData, erc20Abi, keccak256, parseTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerialized } from "viem";
import DEFAULT_CONFIG from "../../config/default.json" with { type: "json" };
import { bridgeAddresses } from "../bridge/addresses.ts";
import { parseConfig } from "../config/load.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { decimal, units, journalSnapshot, type Candidate, type JournalRange, type Network, type Selection, type Snapshot } from "../execution-gaps/model.ts";
import { ownerSigned } from "../state/hl-identity.ts";

export const LIMITS = { journalBytes: 64 << 20, transactions: 500, orders: 500, requests: 2048, pageRows: 2000, pages: 32, records: 10_000, responseBytes: 8 << 20, responseBudgetBytes: 32 << 20, reportBytes: 8 << 20, requestMs: 10_000, totalMs: 120_000, windowMs: 7 * 86_400_000 } as const;
export type { Network, JournalRange, Selection };
/** Bundle inventory selects action context independently from the cash/funding window. */
export interface RunSelection extends Selection { inventory?: { episodes: readonly string[]; bridges: readonly string[] } }
export interface Token { address: string; symbol: string; decimals: number }
export interface Ref { action: string; seq: number; step?: number; intent?: number }
export interface SwapSpec { direction: "buy" | "sell"; collateral: Token; stable: Token; morpho: string }
export interface SystemWithdrawal {
  chain: "base" | "ethereum"; fromBlock: number; hlNonce: number; amountBaseUnits: string;
  recipient: string; mintMode: "forwarded" | "self"; maxFeeBaseUnits: string;
  messageNonce?: string; destinationTx?: string;
}
export interface Transaction {
  chainId: number; hash: string; refs: Ref[]; identity: "signed-owner" | "journal-reference";
  sender?: string; destination?: string; nonce?: number; journalBlock?: number;
  role: "open" | "close" | "swap" | "approval" | "borrow" | "repay" | "bridge" | "cancellation" | "other";
  swap?: SwapSpec; systemWithdrawal?: SystemWithdrawal; issue?: string;
}
export interface RunSnapshot {
  sha256: string; throughSeq: number; range?: JournalRange; episodes: string[];
  window: { startTime: number; endTime: number }; transactions: Transaction[]; orders: Candidate[];
  scope: "selected-actions-with-full-episode-context"; omittedBridgeRecords: number;
}
const addr = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v);
const hash = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
const obj = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const MORPHO = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const trusted = new Map(Object.values(DEFAULT_CONFIG.markets).flatMap(m => [m.loan, m.collateral, m.depositAsset]).map(t => [t.address.toLowerCase(), t]));
const token = (t: { address: string; symbol: string; decimals: number }): Token => ({ address: t.address.toLowerCase(), symbol: trusted.get(t.address.toLowerCase())?.symbol ?? "unsupported", decimals: t.decimals });
const knownChain = (n: number) => [1, 8453, 11155111, 84532, 998, 999].includes(n);

/** Episodes persist effective Config, including derived target/alias fields; parse only its original configuration. */
function effectiveConfig(value: unknown) {
  try {
    const raw = structuredClone(value) as Record<string, any>;
    delete raw.rebalance;
    for (const market of Object.values(raw.markets) as any[]) for (const side of ["lending", "perp"]) delete market.rebalance[side].target;
    return parseConfig(raw);
  } catch { throw new Error("run evidence: invalid effective episode config"); }
}

/** Read one complete prefix; compare the second read to the strict episode snapshot to detect replacement. */
export async function runSnapshot(path: string, selection: RunSelection, o: { account: string; evmAccount: string; network: Network; now?: number }): Promise<RunSnapshot> {
  if (!addr(o.account) || !addr(o.evmAccount) || o.network !== "mainnet" && o.network !== "testnet") throw new Error("run evidence: invalid public account or network");
  if (selection.since !== undefined && (!Number.isSafeInteger(selection.since) || selection.since < 0) || selection.until !== undefined && (!Number.isSafeInteger(selection.until) || selection.until < 0) || selection.since !== undefined && selection.until !== undefined && selection.since > selection.until) throw new Error("run evidence: invalid time range");
  const inventory = selection.inventory;
  if (inventory && (selection.episodes !== undefined || selection.range !== undefined || selection.since === undefined || selection.until === undefined ||
    [inventory.episodes, inventory.bridges].some(ids => !Array.isArray(ids) || ids.length > 500 || new Set(ids).size !== ids.length || ids.some(id => !/^[A-Za-z0-9_.:-]{1,180}$/.test(id))))) throw new Error("run evidence: invalid explicit inventory");
  const source = journalSnapshot(path, { episodes: inventory?.episodes ?? selection.episodes, range: selection.range });
  const bytes = readFileSync(path);
  if (bytes.length > LIMITS.journalBytes) throw new Error("run evidence: journal too large");
  const rows: { seq: number; at: string; id: string; kind: string; data: Record<string, unknown> }[] = [];
  let end = 0;
  for (let offset = 0; offset < bytes.length && rows.length < source.throughSeq;) {
    end = bytes.indexOf(10, offset) + 1;
    if (!end) break;
    let r: any;
    try { r = JSON.parse(bytes.subarray(offset, end - 1).toString("utf8")); } catch { throw new Error("run evidence: invalid journal prefix"); }
    if (r.seq !== rows.length + 1 || !Number.isFinite(Date.parse(r.at)) || typeof r.id !== "string" || !obj(r.data)) throw new Error("run evidence: inconsistent journal prefix");
    rows.push(r); offset = end;
  }
  if (createHash("sha256").update(bytes.subarray(0, end)).digest("hex") !== source.sha256 || rows.length !== source.throughSeq) throw new Error("run evidence: journal changed during snapshot");
  const inTime = (at: string) => (selection.since === undefined || Date.parse(at) >= selection.since) && (selection.until === undefined || Date.parse(at) <= selection.until);
  const scoped: Snapshot = { ...source, episodes: inventory ? source.episodes : source.episodes.filter(e => e.entries.some(r => inTime(r.at))) };
  const first = scoped.episodes.flatMap(e => e.entries.map(r => Date.parse(r.at)));
  const startTime = selection.since ?? Math.min(...(first.length ? first : rows.map(r => Date.parse(r.at))));
  const now = o.now ?? Date.now(); const endTime = selection.until ?? now;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < 0 || endTime < startTime || endTime > now || endTime - startTime > LIMITS.windowMs) throw new Error("run evidence: select a completed funding window of at most seven days");
  const txs = new Map<string, Transaction>();
  const orders: Candidate[] = [];
  const links = new Set<string>();
  const add = (t: Transaction) => {
    const id = `${t.chainId}:${t.hash}`;
    const old = txs.get(id);
    if (old) {
      old.refs.push(...t.refs.filter(r => !old.refs.some(x => x.action === r.action && x.seq === r.seq)));
      if (t.issue && !old.issue) old.issue = t.issue;
      if (old.systemWithdrawal && t.systemWithdrawal && JSON.stringify(old.systemWithdrawal) !== JSON.stringify(t.systemWithdrawal)) old.issue = "system_metadata_conflict";
      if (old.identity === "journal-reference" && t.identity === "signed-owner") txs.set(id, { ...t, refs: old.refs, ...(old.issue && { issue: old.issue }) });
    } else txs.set(id, t);
    if (txs.size > LIMITS.transactions) throw new Error("run evidence: select at most 500 transactions");
  };
  const signed = async (key: Record<string, unknown>, chainId: number, ref: Ref, role: Transaction["role"], market?: ReturnType<typeof parseConfig>["markets"][string]) => {
    if (!knownChain(chainId) || !hash(key.hash) || typeof key.raw !== "string" || key.raw.length > 2_000_000) throw new Error("run evidence: invalid signed transaction reference");
    let parsed: ReturnType<typeof parseTransaction>; let sender: string;
    try { parsed = parseTransaction(key.raw as Hex); sender = (await recoverTransactionAddress({ serializedTransaction: key.raw as TransactionSerialized })).toLowerCase(); }
    catch { throw new Error("run evidence: invalid signed transaction"); }
    if (keccak256(key.raw as Hex).toLowerCase() !== key.hash.toLowerCase() || parsed.chainId !== chainId || parsed.nonce !== key.nonce || sender !== o.evmAccount.toLowerCase()) throw new Error("run evidence: signed transaction identity mismatch");
    const t: Transaction = { chainId, hash: key.hash.toLowerCase(), refs: [ref], identity: "signed-owner", sender, nonce: parsed.nonce, ...(parsed.to && { destination: parsed.to.toLowerCase() }), role: key.cancelOf ? "cancellation" : role };
    if (!key.cancelOf && parsed.data) {
      try { if (decodeFunctionData({ abi: erc20Abi, data: parsed.data }).functionName === "approve") t.role = "approval"; } catch {}
      if (market) try {
        const decoded = decodeFunctionData({ abi: leverageExecutorAbi, data: parsed.data });
        if (decoded.functionName === "open" || decoded.functionName === "close") {
          t.role = decoded.functionName;
          const params = decoded.args[0];
          const stable = token(market.loan); const collateral = token(market.collateral);
          const swaps = decoded.functionName === "open" ? decoded.args[4] : decoded.args[5];
          const input = decoded.functionName === "open" ? stable.address : collateral.address;
          if (params.loanToken.toLowerCase() === stable.address && params.collateralToken.toLowerCase() === collateral.address && trusted.get(stable.address)?.decimals === stable.decimals && trusted.get(collateral.address)?.decimals === collateral.decimals && swaps.length > 0 && swaps.every(s => s.tokenIn.toLowerCase() === input)) t.swap = { direction: decoded.functionName === "open" ? "buy" : "sell", stable, collateral, morpho: MORPHO };
        } else if (decoded.functionName === "swap") t.role = "swap";
      } catch {}
    }
    add(t);
  };
  for (const { state: ep, entries } of scoped.episodes) {
    const cfg = effectiveConfig(ep.config);
    if ((cfg.mode === "live" ? "mainnet" : cfg.mode === "testnet" ? "testnet" : undefined) !== o.network) throw new Error("run evidence: selected episode network mismatch");
    const market = cfg.markets[cfg.strategy.market]!; const chainId = cfg.chains[market.chain]!.chainId;
    if (!["BTC", "ETH"].includes(market.hedge.coin)) throw new Error("run evidence: unsupported hedge coin");
    for (const e of entries) if (e.phase === "settled" && e.data.status === "applied" && e.data.transferId) links.add(e.data.transferId);
    for (const step of ep.steps) {
      const intents = entries.filter(e => e.phase === "intent" && e.index === step.index);
      for (const [intent, rec] of step.intents.entries()) {
        const entry = intents[intent]!;
        const ref = { action: ep.id, seq: entry.seq, step: step.index, intent };
        if (rec.key.kind === "baseTx") {
          await signed(rec.key, chainId, ref, rec.target.kind === "borrow" || rec.target.kind === "repay" ? rec.target.kind : "other", market);
          const t = txs.get(`${chainId}:${rec.key.hash.toLowerCase()}`)!;
          const settled = step.settled.find(s => s.intent === intent);
          if (settled?.block !== undefined) t.journalBlock = settled.block;
        } else if (rec.key.kind === "hlOrder") {
          const key = rec.key; const settlement = step.settled.find(s => s.intent === intent);
          let requestedSize: string;
          try { if (units(key.size) <= 0n) throw new Error(); requestedSize = decimal(units(key.size)); } catch { throw new Error("run evidence: invalid order quantity"); }
          const proven = await ownerSigned(key, { account: o.account.toLowerCase() as Address, signer: o.account.toLowerCase() as Address, network: o.network });
          orders.push({ id: `${ep.id}:${step.index}:${intent}`, episode: ep.id, step: step.index, intent, seq: entry.seq, journalAtMs: Date.parse(entry.at), planGeneration: 0, journalOutcome: settlement?.status ?? "unsettled", network: o.network, chainId, coin: market.hedge.coin, leg: "short", direction: key.side === "sell" ? "increase" : "decrease", cloid: key.cloid, requestedSize, ...(settlement?.status === "applied" && settlement.filled !== undefined && { expectedFilled: String(settlement.filled) }), startTime: Math.max(0, (key.signed?.nonce ?? Date.parse(entry.at)) - 60_000), endTime: key.expiresAfter + 60_000, ...(proven ? { account: o.account.toLowerCase(), accountProof: "direct-owner-l1" as const } : { problem: "hl_account_association_unproven" }) });
          if (orders.length > LIMITS.orders) throw new Error("run evidence: select at most 500 orders");
        }
      }
    }
  }
  const bridges = new Map<string, typeof rows>();
  for (const r of rows) if (r.kind === "bridge") { const group = bridges.get(r.id) ?? []; group.push(r); bridges.set(r.id, group); }
  if (inventory?.bridges.some(id => !bridges.has(id))) throw new Error("run evidence: requested bridge absent");
  let omittedBridgeRecords = 0;
  for (const [id, group] of bridges) {
    if (inventory ? !inventory.bridges.includes(id) : selection.episodes && !links.has(id) || !group.some(r => inTime(r.at) && (!selection.range || r.seq > selection.range.fromSeqExclusive))) continue;
    const data = Object.assign({}, ...group.map(r => r.data));
    if (data.network !== o.network || !["base", "ethereum"].includes(data.chain) || !["toHyperCore", "fromHyperCore"].includes(data.direction) || !addr(data.recipient) || data.recipient.toLowerCase() !== (data.direction === "toHyperCore" ? o.account : o.evmAccount).toLowerCase()) { omittedBridgeRecords++; continue; }
    const addresses = bridgeAddresses(o.network, data.chain);
    for (const r of group) {
      for (const field of ["approvalTx", "tx", "mintTx", "txLaneKey"]) {
        const key = obj(r.data[field]); if (!key) continue;
        await signed(key, addresses.evm.chainId, { action: id, seq: r.seq }, "bridge");
      }
      for (const field of ["sourceTx", "destinationTx"]) {
        const h = r.data[field]; if (!hash(h)) continue;
        const hyper = (field === "sourceTx") === (data.direction === "fromHyperCore");
        const t: Transaction = { hash: h.toLowerCase(), chainId: hyper ? addresses.hyperEvm.chainId : addresses.evm.chainId, refs: [{ action: id, seq: r.seq }], identity: "journal-reference", role: "bridge" };
        if (field === "sourceTx" && data.direction === "fromHyperCore") {
          const uint = (v: unknown) => (typeof v === "string" && /^\d{1,78}$/.test(v)) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
          const fromBlock = uint(data.hyperEvmFromBlock) ? Number(data.hyperEvmFromBlock) : NaN;
          // This is only an eligibility hint. The public source call is independently checked before any proof.
          const fixed = ["network", "chain", "direction", "recipient", "amount", "fee", "hlNonce", "hyperEvmFromBlock", "withdrawMint", "burnAmount", "sourceTx", "messageNonce", "destinationTx"];
          const consistent = fixed.every(k => new Set(group.filter(x => x.data[k] !== undefined).map(x => String(x.data[k]).toLowerCase())).size <= 1);
          if (consistent && Number.isSafeInteger(fromBlock) && fromBlock >= 0 && Number.isSafeInteger(data.hlNonce) && data.hlNonce >= 0 && uint(data.amount) && uint(data.burnAmount) && BigInt(data.amount) > 0n && BigInt(data.amount) === BigInt(data.burnAmount) && uint(data.fee) && BigInt(data.fee) < BigInt(data.amount) && ["forwarded", "self"].includes(data.withdrawMint) && (data.messageNonce === undefined || hash(data.messageNonce)) && (data.destinationTx === undefined || hash(data.destinationTx))) {
            t.systemWithdrawal = { chain: data.chain, fromBlock, hlNonce: data.hlNonce, amountBaseUnits: String(data.amount), recipient: data.recipient.toLowerCase(), mintMode: data.withdrawMint, maxFeeBaseUnits: String(data.fee), ...(data.messageNonce && { messageNonce: data.messageNonce.toLowerCase() }), ...(data.destinationTx && { destinationTx: data.destinationTx.toLowerCase() }) };
          } else t.issue = "system_metadata_unproven";
        }
        add(t);
      }
    }
  }
  return { sha256: source.sha256, throughSeq: source.throughSeq, ...(source.range && { range: source.range }), episodes: scoped.episodes.map(e => e.state.id), window: { startTime, endTime }, transactions: [...txs.values()], orders, scope: "selected-actions-with-full-episode-context", omittedBridgeRecords };
}
