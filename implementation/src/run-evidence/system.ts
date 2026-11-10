/** HyperCore-origin calls have a separate public membership source, not ordinary EVM receipt accounting. */
import { decodeEventLog, decodeFunctionData, type Hex, type Address } from "viem";
import { bridgeAddresses } from "../bridge/addresses.ts";
import { bytes32ToAddress, checkWithdrawalMessage, decodeMessage, messageTransmitterV2Abi } from "../bridge/cctp.ts";
import { coreDepositWalletAbi, SELF_MINT_HOOK, systemTxHash, type SystemTx } from "../bridge/hypercore.ts";
import { LIMITS, type Network, type Transaction } from "./model.ts";
import type { ReadSources } from "./collect.ts";

export interface SystemEvidence {
  membership: "verified" | "incomplete";
  outcome: "unproven" | "iris-attested" | "mint-verified";
  issue?: string; outcomeIssue?: string;
  scan: { fromBlock: number; maxBlocks: 100; scanned: number };
  block?: { number: number; hash: string; timeMs: number; resolutionMs: 1000 };
  canonicalSourceHash?: string; systemRpcHash?: string;
  gas: { coverage: "unknown"; nativeAsset: "HYPE"; declaredGasLimit?: string; declaredGasPriceWei?: string };
  cctp?: { nonce: string; feeExecutedBaseUnits: string; maxFeeBaseUnits: string; source: "circle-iris-v2"; destinationMint: "unproven" | "verified" };
}
type Read = (key: string, f: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>;
const obj = (v: unknown): Record<string, any> => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(); return v as Record<string, any>; };
const hex = (v: unknown): Hex => { if (typeof v !== "string" || !/^0x(?:[a-f0-9]{2})*$/i.test(v) || v.length > 32_770) throw new Error(); return v.toLowerCase() as Hex; };
const quantity = (v: unknown): Hex => { if (typeof v !== "string" || !/^0x[a-f0-9]{1,64}$/i.test(v)) throw new Error(); return v.toLowerCase() as Hex; };
const hash = (v: unknown): Hex => { const h = hex(v); if (h.length !== 66) throw new Error(); return h; };
const addr = (v: unknown): Address => { const a = hex(v); if (a.length !== 42) throw new Error(); return a; };
const number = (v: unknown): number => { const n = BigInt(quantity(v)); if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(); return Number(n); };
const SYSTEM_USDC = "0x2000000000000000000000000000000000000000";
const ZERO = `0x${"0".repeat(40)}`;
const safeIssue = (e: unknown, fallback: string) => e instanceof Error && ["request_failed", "request_timeout", "budget_exhausted"].includes(e.message) ? e.message : fallback;

/** Only a validated source-hash match changes receiptAvailability; scan misses are always incomplete. */
export async function collectSystemExecution(t: Transaction, sources: ReadSources, read: Read, o: { network: Network; account: string; evmAccount: string; now: number }): Promise<SystemEvidence> {
  const w = t.systemWithdrawal!;
  const evidence: SystemEvidence = { membership: "incomplete", outcome: "unproven", scan: { fromBlock: w.fromBlock, maxBlocks: 100, scanned: 0 }, gas: { coverage: "unknown", nativeAsset: "HYPE" } };
  const a = bridgeAddresses(o.network, w.chain);
  try {
    if (t.chainId !== a.hyperEvm.chainId || w.recipient !== o.evmAccount || !Number.isSafeInteger(w.fromBlock) || w.fromBlock < 0 || !Number.isSafeInteger(w.hlNonce) || w.hlNonce < 0 || !/^\d{1,78}$/.test(w.amountBaseUnits) || BigInt(w.amountBaseUnits) <= 0n || !/^\d{1,78}$/.test(w.maxFeeBaseUnits) || BigInt(w.maxFeeBaseUnits) >= BigInt(w.amountBaseUnits) || !["self", "forwarded"].includes(w.mintMode)) throw new Error();
    const head = number(await read(`system-head:${t.chainId}`, signal => sources.evm(t.chainId, "eth_blockNumber", [], signal)));
    let found: SystemTx | undefined;
    for (let n = w.fromBlock; n <= head && n < w.fromBlock + 100; n++) {
      const h = obj(await read(`system-header:${t.chainId}:${n}`, signal => sources.evm(t.chainId, "eth_getBlockByNumber", [`0x${n.toString(16)}`, false], signal)));
      const bh = hash(h.hash); if (number(h.number) !== n) throw new Error();
      // Query by immutable hash, then recheck canonical height after a match (reorg/provider-race guard).
      const values = await read(`system-list:${t.chainId}:${bh}`, signal => sources.evm(t.chainId, "eth_getSystemTxsByBlockHash", [bh], signal));
      if (!Array.isArray(values) || values.length > LIMITS.pageRows) throw new Error();
      evidence.scan.scanned++;
      for (const v of values) {
        const r = obj(v);
        const tx: SystemTx = { hash: hash(r.hash), from: addr(r.from), to: addr(r.to), nonce: quantity(r.nonce), gasPrice: quantity(r.gasPrice), gas: quantity(r.gas), value: quantity(r.value), input: hex(r.input), chainId: quantity(r.chainId) };
        if (systemTxHash(tx).toLowerCase() !== t.hash) continue;
        if (found) throw new Error();
        if (number(tx.chainId) !== t.chainId || tx.from !== SYSTEM_USDC || tx.to?.toLowerCase() !== a.hyperEvm.coreDepositWallet.toLowerCase() || BigInt(tx.value) !== 0n || r.blockHash !== undefined && hash(r.blockHash) !== bh || r.blockNumber !== undefined && number(r.blockNumber) !== n) throw new Error();
        const d = decodeFunctionData({ abi: coreDepositWalletAbi, data: tx.input });
        const [account, recipient, domain, amount, nonce, data] = d.args;
        if (account.toLowerCase() !== o.account || bytes32ToAddress(recipient).toLowerCase() !== w.recipient || domain !== a.evm.domain || amount !== BigInt(w.amountBaseUnits) || nonce !== BigInt(w.hlNonce) || data.toLowerCase() !== (w.mintMode === "self" ? SELF_MINT_HOOK : "0x")) throw new Error();
        found = tx;
      }
      if (!found) continue;
      const after = obj(await read(`system-header-after:${t.chainId}:${n}:${t.hash}`, signal => sources.evm(t.chainId, "eth_getBlockByNumber", [`0x${n.toString(16)}`, false], signal)));
      if (number(after.number) !== n || hash(after.hash) !== bh || quantity(after.timestamp) !== quantity(h.timestamp)) throw new Error();
      const timeMs = number(h.timestamp) * 1000;
      if (!Number.isSafeInteger(timeMs) || timeMs > o.now + 60_000) throw new Error();
      evidence.block = { number: n, hash: bh, timeMs, resolutionMs: 1000 };
      evidence.canonicalSourceHash = t.hash; evidence.systemRpcHash = found.hash;
      evidence.gas.declaredGasLimit = String(BigInt(found.gas)); evidence.gas.declaredGasPriceWei = String(BigInt(found.gasPrice));
      evidence.membership = "verified"; break;
    }
    if (evidence.membership !== "verified") { evidence.issue = "system_scan_incomplete"; return evidence; }
  } catch (e) { evidence.issue = safeIssue(e, "system_identity_or_header_unproven"); return evidence; }

  try {
    if (!sources.cctp) { evidence.outcomeIssue = "iris_source_unavailable"; return evidence; }
    // Fixed-origin source-hash lookup is the association proof; persisted equal-amount messages alone are insufficient.
    const response = obj(await read(`iris:${o.network}:${t.hash}`, signal => sources.cctp!(t.hash, signal)));
    if (!Array.isArray(response.messages) || response.messages.length !== 1) throw new Error();
    const r = obj(response.messages[0]); const message = hex(r.message); const attestation = hex(r.attestation);
    if (r.status !== "complete" || attestation === "0x") throw new Error();
    const m = decodeMessage(message);
    checkWithdrawalMessage(a, m, { recipient: w.recipient as Address, amount: BigInt(w.amountBaseUnits) });
    if (m.version !== 1 || m.body.version !== 1 || bytes32ToAddress(m.sender).toLowerCase() !== a.hyperEvm.tokenMessenger.toLowerCase() || bytes32ToAddress(m.recipient).toLowerCase() !== a.evm.tokenMessenger.toLowerCase() || bytes32ToAddress(m.destinationCaller).toLowerCase() !== ZERO || m.body.feeExecuted > m.body.maxFee || m.body.maxFee > BigInt(w.maxFeeBaseUnits) || m.body.maxFee >= m.body.amount || w.messageNonce !== undefined && hash(w.messageNonce) !== m.nonce.toLowerCase() || r.eventNonce !== undefined && r.eventNonce !== null && hash(r.eventNonce) !== m.nonce.toLowerCase()) throw new Error();
    // Exact empty/nonempty source calldata proves recorded mint mode. Default forwarding data is Circle-generated
    // and opaque here; do not guess its address/nonce payload layout. Self-mint must preserve our literal hook.
    if (w.mintMode === "self" ? m.body.hookData !== SELF_MINT_HOOK : m.body.hookData === "0x" || m.body.hookData === SELF_MINT_HOOK) throw new Error();
    evidence.cctp = { nonce: m.nonce.toLowerCase(), feeExecutedBaseUnits: String(m.body.feeExecuted), maxFeeBaseUnits: String(m.body.maxFee), source: "circle-iris-v2", destinationMint: "unproven" };
    evidence.outcome = "iris-attested";
    if (!w.destinationTx) { evidence.outcomeIssue = "destination_mint_unproven"; return evidence; }
    if (number(await read(`chain:${a.evm.chainId}`, signal => sources.evm(a.evm.chainId, "eth_chainId", [], signal))) !== a.evm.chainId) throw new Error();
    const receipt = obj(await read(`receipt:${a.evm.chainId}:${w.destinationTx}`, signal => sources.evm(a.evm.chainId, "eth_getTransactionReceipt", [w.destinationTx], signal)));
    if (hash(receipt.transactionHash) !== w.destinationTx || receipt.status !== "0x1" || !Array.isArray(receipt.logs) || receipt.logs.length > LIMITS.records) throw new Error();
    const bh = hash(receipt.blockHash); const bn = number(receipt.blockNumber);
    const header = obj(await read(`block:${a.evm.chainId}:${bh}`, signal => sources.evm(a.evm.chainId, "eth_getBlockByHash", [bh, false], signal)));
    const timeMs = number(header.timestamp) * 1000;
    if (hash(header.hash) !== bh || number(header.number) !== bn || !Array.isArray(header.transactions) || !header.transactions.some(x => typeof x === "string" && x.toLowerCase() === w.destinationTx) || !Number.isSafeInteger(timeMs) || timeMs < evidence.block!.timeMs || timeMs > o.now + 60_000) throw new Error();
    let matches = 0; const seen = new Set<number>();
    for (const raw of receipt.logs) {
      const l = obj(raw); if (addr(l.address) !== a.evm.messageTransmitter.toLowerCase()) continue;
      let event;
      try { event = decodeEventLog({ abi: messageTransmitterV2Abi, eventName: "MessageReceived", data: hex(l.data), topics: l.topics }); } catch { continue; }
      if (event.args.nonce.toLowerCase() !== m.nonce.toLowerCase()) continue;
      const index = number(l.logIndex);
      if (seen.has(index) || l.removed === true || hash(l.transactionHash) !== w.destinationTx || hash(l.blockHash) !== bh || event.args.sourceDomain !== m.sourceDomain || event.args.sender.toLowerCase() !== m.sender.toLowerCase() || event.args.finalityThresholdExecuted !== m.finalityThresholdExecuted || event.args.messageBody.toLowerCase() !== `0x${message.slice(2 + 148 * 2)}`) throw new Error();
      seen.add(index); matches++;
    }
    if (matches !== 1) throw new Error();
    evidence.cctp.destinationMint = "verified"; evidence.outcome = "mint-verified";
  } catch (e) { evidence.outcomeIssue = safeIssue(e, evidence.outcome === "iris-attested" ? "destination_mint_unproven" : "iris_message_unproven"); }
  return evidence;
}
