import { erc20Abi, parseAbi, parseEventLogs, slice, zeroAddress, type Address, type TransactionReceipt } from "viem";
import { bridgeAddresses } from "../bridge/addresses.ts";
import { addressToBytes32, checkHyperCoreBurnMessage, checkWithdrawalMessage, decodeMessage, messageTransmitterV2Abi, tokenMessengerV2Abi } from "../bridge/cctp.ts";
import { matchesNavCredit, navRowsHash, uniqueCredits, type HistoricalNavCredit, type HistoricalNavCredits } from "../engine/nav-credit-history.ts";
import type { JournalAction } from "../state/journal.ts";

const routes = bridgeAddresses("mainnet", "base");
const walletAbi = parseAbi(["event SendAsset(address indexed coreRecipient,uint64 coreAmount,uint32 destinationDex)"]);
const hash = /^0x[0-9a-f]{64}$/, units = /^(0|[1-9][0-9]{0,77})$/;
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
export interface CreditHistoryReads {
  /** Successful receipt and matching canonical block with transaction membership, from the requested chain. */
  destination(chainId: 8453 | 999, tx: string, signal: AbortSignal): Promise<{ receipt: TransactionReceipt; utcMs: number; finalized?: { number: number; hash: string } }>;
  iris(sourceDomain: number, sourceTx: string, signal: AbortSignal): Promise<unknown>;
  /** A nontruncated response for this wallet/time interval. */
  ledger(owner: Address, start: number, end: number, signal: AbortSignal): Promise<unknown>;
}
function unique<T>(rows: T[]): T {
  if (rows.length !== 1) throw new Error("ambiguous or missing credit evidence");
  return rows[0]!;
}
type Ledger = { time: number; hash: string; delta: { type?: string; user?: string; destination?: string; token?: string; amount?: string; sourceDex?: string; destinationDex?: string } };
function matchedLedger(raw: unknown, owner: Address, net: bigint, utcMs: number) {
  if (!Array.isArray(raw) || raw.length >= 2000) throw new Error("incomplete ledger window");
  const rows: Ledger[] = raw;
  return unique(rows.filter(r => r && Number.isSafeInteger(r.time) && r.time >= utcMs && r.time < utcMs + 5000 && hash.test(r.hash) &&
    r.delta?.type === "send" && r.delta.sourceDex === "spot" && r.delta.destinationDex === "" && r.delta.token === "USDC" &&
    same(r.delta.user, routes.hyperEvm.coreDepositWallet) && same(r.delta.destination, owner) && typeof r.delta.amount === "string" &&
    /^(0|[1-9][0-9]*)(\.[0-9]{1,8})?$/.test(r.delta.amount) && BigInt(r.delta.amount.split(".")[0]! + (r.delta.amount.split(".")[1] ?? "").padEnd(8, "0")) === net * 100n));
}

export async function collectHistoricalNavCredits(actions: readonly JournalAction[], owner: Address, reads: CreditHistoryReads, signal: AbortSignal, previous?: HistoricalNavCredits): Promise<HistoricalNavCredits> {
  const throughSeq = actions.reduce((s, a) => Math.max(s, a.steps.at(-1)?.seq ?? 0), 0);
  const bridges = actions.filter(a => a.kind === "bridge" && a.done && a.step === "arrived");
  const candidates = bridges.filter(a => {
    const d = a.data;
    return d.network === "mainnet" && d.chain === "base" && same(d.recipient, owner) &&
      ((d.direction === "toHyperCore" && d.route === "cctp-fast") || (d.direction === "fromHyperCore" && d.route === "cctp-withdraw")) &&
      [d.sourceTx, d.destinationTx, d.messageNonce].every(v => typeof v === "string" && hash.test(v)) &&
      [d.amount, d.fee, d.feeExecuted].every(v => typeof v === "string" && units.test(v));
  });
  const verified: HistoricalNavCredit[] = [];
  const identities = new Set<string>(), duplicated = new Set<string>();
  for (const a of bridges) for (const value of [a.data.sourceTx, a.data.destinationTx, a.data.messageNonce]) {
    if (typeof value !== "string") continue;
    const key = value.toLowerCase(); if (identities.has(key)) duplicated.add(key); identities.add(key);
  }
  const knownAmbiguity = new Set(previous?.account === owner.toLowerCase() ? previous.ambiguousRows : []);
  const ambiguousRows = new Set<string>();
  const reusable = new Map(previous?.account === owner.toLowerCase() ? previous.credits.map(p => [p.bridge, p]) : []);
  const todo = candidates.filter(a => {
    if ([a.data.sourceTx, a.data.destinationTx, a.data.messageNonce].some(k => duplicated.has(String(k).toLowerCase()))) return false;
    const rowHash = navRowsHash(a);
    if (knownAmbiguity.has(rowHash)) { ambiguousRows.add(rowHash); return false; }
    const p = reusable.get(a.id);
    if (p && matchesNavCredit(p, a, owner.toLowerCase(), previous!.throughSeq)) { verified.push(p); return false; }
    return true;
  }).sort((a, b) => a.steps.at(-1)!.seq - b.steps.at(-1)!.seq);
  const pivot = todo.findIndex(a => a.steps.at(-1)!.seq > (previous?.resumeAfterSeq ?? 0));
  const work = pivot <= 0 ? todo : [...todo.slice(pivot), ...todo.slice(0, pivot)];
  // Offer every first-pass row its turn before retrying failed public reads. The limit counts
  // attempts across both passes. checked and resumeAfterSeq still describe distinct rows.
  const queue = work.slice(0, 128);
  const firstPass = queue.length;
  let next = 0;
  async function worker() {
    while (next < queue.length && !signal.aborted) {
      const index = next++;
      const a = queue[index]!, d = a.data;
      let reading = false;
      try {
        const tx = String(d.destinationTx), nonce = String(d.messageNonce);
        const forward = d.direction === "toHyperCore", dst = forward ? routes.hyperEvm : routes.evm, src = forward ? routes.evm : routes.hyperEvm;
        const amount = BigInt(String(d.amount)), fee = BigInt(String(d.feeExecuted)), net = amount - fee;
        if (fee > BigInt(String(d.fee)) || net <= 0n) continue;
        reading = true;
        const iris = await reads.iris(src.domain, String(d.sourceTx), signal) as { messages: { status: string; message: `0x${string}`; attestation: string; forwardTxHash: string }[] };
        reading = false;
        const attestation = unique(iris.messages);
        if (attestation.status !== "complete" || !/^0x(?:[a-f0-9]{2})+$/i.test(attestation.attestation) || !same(attestation.forwardTxHash, tx)) continue;
        const m = decodeMessage(attestation.message);
        if (m.version !== 1 || m.body.version !== 1 || m.nonce !== nonce || m.sourceDomain !== src.domain || m.destinationDomain !== dst.domain ||
            m.sender !== addressToBytes32(src.tokenMessenger).toLowerCase() || m.recipient !== addressToBytes32(dst.tokenMessenger).toLowerCase() ||
            m.body.feeExecuted !== fee || m.body.maxFee > BigInt(String(d.fee)) || m.body.feeExecuted > m.body.maxFee) continue;
        if (forward) {
          checkHyperCoreBurnMessage(routes, m, { recipient: owner, amount, maxFee: BigInt(String(d.fee)) });
          if (!same(m.body.messageSender, addressToBytes32(owner))) continue;
        } else checkWithdrawalMessage(routes, m, { recipient: owner, amount });
        reading = true;
        const { receipt, utcMs, finalized } = await reads.destination(forward ? 999 : 8453, tx, signal);
        reading = false;
        if (receipt.status !== "success" || receipt.transactionHash !== tx || !hash.test(receipt.blockHash) ||
            receipt.blockNumber <= 0n || receipt.blockNumber > BigInt(Number.MAX_SAFE_INTEGER) || !Number.isSafeInteger(utcMs) || utcMs <= 0 ||
            receipt.logs.some((l, i, logs) => l.removed !== false || l.blockHash !== receipt.blockHash || l.blockNumber !== receipt.blockNumber ||
              l.transactionHash !== receipt.transactionHash || l.transactionIndex !== receipt.transactionIndex || !Number.isSafeInteger(l.logIndex) ||
              l.logIndex < 0 || (i > 0 && l.logIndex <= logs[i - 1]!.logIndex))) continue;
        const logs = (issuer: Address) => receipt.logs.filter(l => same(l.address, issuer));
        const message = unique(parseEventLogs({ logs: logs(dst.messageTransmitter), abi: messageTransmitterV2Abi, eventName: "MessageReceived" }));
        if (message.args.nonce !== nonce || message.args.sourceDomain !== src.domain || !same(message.args.sender, m.sender) ||
            message.args.finalityThresholdExecuted !== m.finalityThresholdExecuted || message.args.messageBody !== slice(attestation.message, 148)) continue;
        const mint = unique(parseEventLogs({ logs: logs(dst.tokenMessenger), abi: tokenMessengerV2Abi, eventName: "MintAndWithdraw" }));
        if (!same(mint.args.mintRecipient, forward ? routes.hyperEvm.cctpForwarder : owner) || !same(mint.args.mintToken, dst.usdc) || mint.args.amount !== net || mint.args.feeCollected !== fee) continue;
        const recipient = forward ? routes.hyperEvm.coreDepositWallet : owner, sender = forward ? routes.hyperEvm.cctpForwarder : zeroAddress;
        unique(parseEventLogs({ logs: logs(dst.usdc), abi: erc20Abi, eventName: "Transfer" }).filter(e => same(e.args.from, sender) && same(e.args.to, recipient) && e.args.value === net));
        const proof = { bridge: a.id, rowsSha256: navRowsHash(a), destinationTx: tx, blockHash: receipt.blockHash, block: Number(receipt.blockNumber), messageNonce: nonce, creditedUsdcUnits: net.toString() };
        if (!forward) {
          if (finalized && Number.isSafeInteger(finalized.number) && finalized.number >= proof.block && hash.test(finalized.hash) &&
              (finalized.number !== proof.block || finalized.hash === proof.blockHash))
            verified.push({ ...proof, direction: "fromHyperCore", finalizedBlock: finalized.number, finalizedBlockHash: finalized.hash });
          continue;
        }
        const send = unique(parseEventLogs({ logs: logs(routes.hyperEvm.coreDepositWallet), abi: walletAbi, eventName: "SendAsset" }));
        if (!same(send.args.coreRecipient, owner) || send.args.destinationDex !== 0 || send.args.coreAmount !== net * 100n) continue;
        reading = true;
        const rawLedger = await reads.ledger(owner, utcMs, utcMs + 4999, signal);
        reading = false;
        const ledger = matchedLedger(rawLedger, owner, net, utcMs);
        verified.push({ ...proof, direction: "toHyperCore", ledgerHash: ledger.hash, ledgerUtcMs: ledger.time });
      } catch {
        if (reading && index < firstPass && queue.length < 128 && !signal.aborted) queue.push(a);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, work.length) }, worker));
  const checked = Math.min(next, firstPass);
  const credits = uniqueCredits(verified).sort((a, b) => a.bridge.localeCompare(b.bridge));
  const surviving = new Set(credits);
  for (const p of verified) if (!surviving.has(p)) ambiguousRows.add(p.rowsSha256);
  const reused = credits.filter(p => reusable.get(p.bridge) === p).length;
  return { kind: "lfa-historical-nav-credits.v3", account: owner.toLowerCase(), network: "mainnet", throughSeq, examined: bridges.length,
    credits, ambiguousRows: [...ambiguousRows].sort(), checked, reused, unprovedEligible: candidates.length - credits.length, resumeAfterSeq: checked ? work[checked - 1]!.steps.at(-1)!.seq : (previous?.resumeAfterSeq ?? 0) };
}
