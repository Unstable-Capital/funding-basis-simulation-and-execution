import { SubmissionDeniedError } from "../exec/admission.ts";
import { executionTermsFor, type BuilderExecutionTerms } from "../markets/execution-terms.ts";
import {
  formatEther,
  keccak256,
  parseTransaction,
  TransactionReceiptNotFoundError,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from "viem";
import { EXECUTION, checkSettlementMode, type ActionContext, type ActionKey, type KnownSettlement, type Settlement, type SettlementMode } from "../engine/types.ts";
import type { Logger } from "../log/logger.ts";
import type { Call } from "../markets/types.ts";
import type { JournaledTx, NonceAllocator } from "./nonce.ts";
import { errorLine, PinnedReader, type ReadFloor } from "./rpc.ts";
import { gasForCall, simulateSwapGas, type TxFees } from "./send.ts";
import { sleep } from "../time.ts";
import { emitQuotes, receiptTelemetry, submissionTelemetry } from "../log/telemetry.ts";
import type { RawSender } from "./admitted-send.ts";
import { submissionDenial } from "../exec/admission.ts";
import { prepareEvm, type EvmPreparation, type EvmPreparationOrigin } from "../exec/evm-preparation.ts";

/** A Base transaction's key (decision 5): its nonce, the signed bytes, their hash and the deadline. */
export type BaseTxKey = Extract<ActionKey, { kind: "baseTx" }>;

/** What TxLane needs of the step's context: journal a key before acting, journal its outcome, and the urgency. */
export type KeyContext = Pick<ActionContext, "record" | "settled" | "urgent"> & { preparationOrigin?: EvmPreparationOrigin };

/**
 * Boundaries of one send, for drills (exec/actions maps its fault points onto them): around the intent's record,
 * around the broadcast, and around the settlement journaled once a receipt is in.
 */
export type TxPoint = `${"before" | "after"}:${"intent" | "send" | "confirmed"}`;

export interface TxLaneDeps {
  /** Reads, receipts and the broadcast. */
  client: PublicClient;
  /** Optional finite-run sender; owns and authorizes each physical attempt, including RPC fallback. */
  sendRaw?: RawSender;
  /** Concrete finite registrar, before signing and after durable recording. Does not replace sendRaw admission. */
  prepare?: EvmPreparation;
  /** Signs locally (a private-key account): a transaction is journaled before it is broadcast. */
  wallet: WalletClient<Transport, Chain, Account>;
  /** The account's one allocator, shared with the bridge (chain/nonce.ts). */
  nonces: NonceAllocator;
  /**
   * Where the reads that settle a nonce run (the head, the nonce NONCE_DEPTH blocks deep, the receipts), all three on
   * one endpoint: behind a viem fallback client the receipt could come from a node behind the one that counted the
   * nonce, and a mined transaction of ours would settle none. Default: `client` alone (one endpoint); live, a
   * PinnedReader over the chain's RPCs (chain/rpc.ts createPinnedReader).
   */
  reader?: PinnedReader;
  /** The priority fee (wei) sends pay; default the client's estimate. A fork rehearsal passes the live chain's. */
  tip?: () => Promise<bigint>;
  /** Multiplies the passing estimate plus Call.gasHeadroom; default 1.3. */
  gasMultiplier?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often a send polls for its receipt; default 1 s (Base makes a block every 2 s). */
  pollMs?: number;
  /** How often a send that is not mined broadcasts its bytes again; default 10 s. */
  rebroadcastMs?: number;
  /**
   * The chain's read-your-writes floor (chain/rpc.ts readYourWrites), shared with the client and the wallet: a receipt
   * TxLane finds on its own reader raises it, so the client's reads and the wallet's "pending" nonce that follow (an
   * estimate, an allowance, the bridge's approval) never come from a backend that has not seen our transaction.
   */
  floor?: ReadFloor;
  log?: Logger;
}

/** A send's known outcome; every key it recorded is settled. `cancels`: the cancels recorded at its nonce, oldest first. */
export type TxOutcome =
  /** Mined: success, or reverted (atomic: nothing changed but the gas). */
  | { status: "success" | "reverted"; key: BaseTxKey; cancels: BaseTxKey[]; receipt: TransactionReceipt; costWei: bigint; note: string }
  /** It never happened: a cancel took the nonce (`receipt`: the cancel's, `costWei` its gas), or another transaction did. */
  | { status: "cancelled"; key: BaseTxKey; cancels: BaseTxKey[]; receipt?: TransactionReceipt; costWei: bigint; note: string };

/** The re-quote or the simulation (gas estimate) refused the call: nothing was signed, journaled or sent. */
export class TxRefusedError extends Error {}

/** Neither the transaction nor a cancel mined by the last cancel's deadline: every key the send recorded stays open, for TxLane.settle. */
export class TxPendingError extends Error {
  constructor(
    readonly key: BaseTxKey,
    readonly cancel: BaseTxKey | undefined,
  ) {
    super(`transaction ${key.hash} at nonce ${key.nonce}${cancel ? ` and its cancel ${cancel.hash}` : ""} not mined yet: the outcome is unknown; settle on resume`);
  }
}

/**
 * Decision 5's Base fee rule, fixed at signing: maxFeePerGas = multiple × base fee + tip (3 ×, 10 × for emergencies),
 * the tip the client's estimate (or `tip`'s). The bridge signs its transactions with it too.
 */
export async function baseFees(client: PublicClient, urgent: boolean, tip?: () => Promise<bigint>): Promise<TxFees> {
  const [block, t] = await Promise.all([client.getBlock({ blockTag: "latest" }), tip ? tip() : client.estimateMaxPriorityFeePerGas()]);
  const multiple = BigInt(EXECUTION.baseFeeMultiple[urgent ? "urgent" : "normal"]);
  return { maxFeePerGas: multiple * (block.baseFeePerGas ?? 0n) + t, maxPriorityFeePerGas: t };
}

/**
 * What took a nonce: one of our journaled transactions (`mined`), or one the journal does not know (no `mined`).
 * `head`: the block of the endpoint that answered (the nonce was read NONCE_DEPTH blocks under it).
 */
export type Seen = { mined?: { tx: JournaledTx; receipt: TransactionReceipt }; head: bigint };

/** A nonce counts as taken by someone else only this many blocks deep, where any node in sync also has our own receipt. */
export const NONCE_DEPTH = 5n;
/**
 * A nonce used with none of our journaled receipts found is asked again this many times, this far apart, before it
 * counts as taken by a transaction outside the journal: on a load-balanced endpoint the receipt query can reach a
 * backend behind the one that counted the nonce, and a mined transaction of ours read as never landed would be sent
 * again (a second borrow).
 */
export const FOREIGN_RECHECKS = { times: 3, everyMs: 2_000 };
/** An urgent send whose fee the wallet cannot pay at the urgent multiple goes at a lower one, never under this one. */
const MIN_URGENT_MULTIPLE = 2n;
/** A cancel is a 0-value send to ourselves. */
const CANCEL_GAS = 21_000n;

const deadlineMs = (urgent: boolean) => EXECUTION.baseDeadlineMs[urgent ? "urgent" : "normal"];
/** × cancelFeeBump, and at least one wei more: a replacement must raise both fees. */
const bumped = (fee: bigint) => {
  const scaled = (fee * BigInt(Math.round(EXECUTION.cancelFeeBump * 100)) + 99n) / 100n;
  return scaled > fee ? scaled : fee + 1n;
};
const max = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));
/** A signed transaction's fees. */
const feesOf = (raw: Hex): TxFees => {
  const tx = parseTransaction(raw);
  return { maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice ?? 0n, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? tx.gasPrice ?? 0n };
};
/** The journaled cancel whose deadline is the latest (the last made, priced highest). */
const latest = (keys: BaseTxKey[]) => keys.reduce<BaseTxKey | undefined>((a, k) => (!a || k.deadline > a.deadline ? k : a), undefined);

/**
 * The journaled Base sender (decision 5, "Base tx"): re-quote (Call.refresh) → estimate (which simulates) → sign with
 * fee headroom (baseFees: maxFeePerGas = 3 × base fee + tip, 10 × for emergencies) at the allocator's nonce → record
 * {nonce, raw, hash, deadline} through the step's journal (fsynced) → broadcast. The receipt settles it. Before the
 * deadline the same bytes are broadcast again; past it (120 s, 30 s urgent) a 0-value self-send at that nonce with
 * both fees × 1.5 cancels it, recorded before its own broadcast, and whichever of them mines settles all. Never a fee
 * bump of the transaction itself, never a re-quote after signing. Hashes the bridge journaled count as ours.
 *
 * A nonce of ours that stays unused blocks every later one (a stale-priced cancel after a base-fee jump, a bridge
 * transaction journaled before a crash): a send past its deadline also cancels a lower journaled nonce blocking it,
 * and one whose cancels passed their deadlines records a further cancel at the lowest nonce the chain has not used,
 * its own included, priced from the base fee now at the urgent multiple and above everything journaled there (see
 * unblock()). Whichever transaction mines at a nonce settles every key journaled at it.
 */
export class TxLane {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly reader: PinnedReader;
  private chainChecked = false;

  constructor(private readonly d: TxLaneDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? sleep;
    this.reader = d.reader ?? new PinnedReader([{ name: "rpc", client: d.client }], { waitMs: 0, now: this.now, sleep: this.sleep });
    const signer = d.wallet.account;
    if (signer.type !== "local") throw new Error(`txlane: the signer must be a local (private-key) account, not ${signer.type}`);
    if (signer.address.toLowerCase() !== d.nonces.account.toLowerCase()) throw new Error(`txlane: the signer ${signer.address} is not the allocator's account ${d.nonces.account}`);
  }

  get account(): Address {
    return this.d.wallet.account.address;
  }

  /**
   * Send `call` as one key of the step: re-quote, estimate, sign, record, broadcast, then follow it to a known
   * outcome, settling every key it recorded. Throws TxRefusedError (nothing sent) when the re-quote or the simulation
   * refuses it, and TxPendingError (its keys open) when neither it nor a cancel mined by the last cancel's deadline.
   */
  async send(call: Call, ctx: KeyContext & { at?: (p: TxPoint) => void | Promise<void> }): Promise<TxOutcome> {
    const { client, wallet, gasMultiplier = 1.3 } = this.d;
    await this.checkChain();
    emitQuotes(this.d.log, call, "initial");
    // P4's re-quote of a swap belongs here, before the estimate and the signature: never after.
    const refresh = call.refresh?.bind(call);
    let data: Hex;
    try {
      data = refresh ? await refresh() : call.data;
    } catch (err) {
      throw new TxRefusedError(`${call.description}: re-quote refused (${errorLine(err)}); nothing was sent`, { cause: err });
    }
    const finalCall = Object.freeze({ to: call.to, data, description: call.description,
      ...(call.gasHeadroom !== undefined && { gasHeadroom: call.gasHeadroom }) });
    let builder: BuilderExecutionTerms | null = null;
    if (this.d.prepare) { try { builder = executionTermsFor(call, finalCall); } catch { throw new SubmissionDeniedError("verification-failed"); } }
    let estimate: bigint;
    try {
      estimate = await client.estimateGas({ account: wallet.account, to: finalCall.to, data: finalCall.data });
    } catch (err) {
      throw new TxRefusedError(`${call.description}: refused by its simulation (${errorLine(err)}); nothing was sent`, { cause: err });
    }
    const gas = gasForCall(estimate, gasMultiplier, finalCall);
    const fees = await this.affordable(finalCall, gas, await baseFees(client, ctx.urgent, this.d.tip), ctx.urgent);
    const key = await this.d.nonces.withNonce(async (nonce) => {
      const tx = { to: finalCall.to, data: finalCall.data, gas, nonce, ...fees };
      if (refresh) {
        try {
          await simulateSwapGas(client, this.account, tx);
        } catch (err) {
          throw new TxRefusedError(`${finalCall.description}: refused by final gas simulation at ${gas} gas (${errorLine(err)}); nothing was sent`, { cause: err });
        }
      }
      const prepared = await this.prepareKey(tx, ctx, ctx.urgent, undefined, builder);
      const k = prepared.key;
      await ctx.at?.("before:intent");
      prepared.assertCurrent?.();
      await this.record(k, ctx);
      await prepared.recorded?.(k);
      return k;
    });
    await ctx.at?.("after:intent");
    emitQuotes(this.d.log, call, "signed", key.hash);
    this.d.log?.info("txlane.signed", { description: call.description, nonce: key.nonce, hash: key.hash, maxFeePerGas: fees.maxFeePerGas, deadline: new Date(key.deadline).toISOString() });
    await ctx.at?.("before:send");
    await this.broadcast(key.raw);
    await ctx.at?.("after:send");
    return this.follow(key, ctx);
  }

  /**
   * The fees the wallet's ETH pays for: a node refuses a transaction whose gas × maxFeePerGas the balance does not
   * cover, and a send it refuses only waits out its deadline and a cancel. An urgent send goes at the multiple the
   * balance affords (at least MIN_URGENT_MULTIPLE × the base fee, enough for the next block); otherwise it is refused
   * here, nothing signed, naming the ETH it needs.
   */
  private async affordable(call: Call, gas: bigint, fees: TxFees, urgent: boolean): Promise<TxFees> {
    let balance: bigint;
    try {
      balance = await this.d.client.getBalance({ address: this.account });
    } catch (err) {
      // Unreadable: the node judges it at the broadcast.
      this.d.log?.warn("txlane.balance", { error: errorLine(err) });
      return fees;
    }
    const need = gas * fees.maxFeePerGas;
    if (balance >= need) return fees;
    const multiple = BigInt(EXECUTION.baseFeeMultiple[urgent ? "urgent" : "normal"]);
    const baseFee = (fees.maxFeePerGas - fees.maxPriorityFeePerGas) / multiple;
    const affords = balance / gas;
    if (urgent && affords >= MIN_URGENT_MULTIPLE * baseFee + fees.maxPriorityFeePerGas) {
      this.d.log?.warn("txlane.fee", { description: call.description, maxFeePerGas: affords, wanted: fees.maxFeePerGas, balance: formatEther(balance) });
      return { maxFeePerGas: affords, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
    }
    throw new TxRefusedError(`${call.description}: the wallet holds ${formatEther(balance)} ETH; its gas at ${urgent ? "the urgent" : "the"} fee needs ${formatEther(need)} ETH: need ${formatEther(need - balance)} more ETH; nothing was sent`);
  }

  /**
   * On resume: where a recorded key stands, journaling a known outcome through ctx.settled. Not mined: before its
   * deadline the same bytes go out again; past it, a cancel (recorded through ctx.record before its broadcast), and a
   * further one at a lower nonce blocking it. A key with a cancel at its nonce (a cancel's own key included) has the
   * latest cancel broadcast again until that one's deadline, then a further cancel (unblock). Pending until one mines.
   */
  async settle(key: BaseTxKey, ctx: KeyContext, mode: SettlementMode = "active"): Promise<Settlement> {
    return (await this.settleWithReceipt(key, ctx, mode)).settlement;
  }

  /** The same settlement, with the original transaction's receipt for bridge event decoding (never a cancel's). */
  async settleWithReceipt(key: BaseTxKey, ctx: KeyContext, mode: SettlementMode = "active"): Promise<{ settlement: Settlement; receipt?: TransactionReceipt }> {
    checkSettlementMode(mode);
    await this.checkChain();
    const seen = await this.lookAll(key);
    if (seen) {
      const s = this.settlementOf(key, seen);
      ctx.settled(key, s);
      if (seen.mined?.tx.hash === key.hash) receiptTelemetry(this.d.log, seen.mined.receipt, this.d.wallet.chain.id);
      return { settlement: s, ...(seen.mined?.tx.hash === key.hash && { receipt: seen.mined.receipt }) };
    }
    if (mode === "observe") return { settlement: { status: "pending", note: "no definitive nonce/receipt outcome; observation does not retransmit or cancel" } };
    return { settlement: await this.settlePending(key, ctx) };
  }

  /** Re-submit or cancel an unresolved key; one status call never waits out the transaction's deadline. */
  private async settlePending(key: BaseTxKey, ctx: KeyContext): Promise<Settlement> {
    const last = latest(await this.cancelsAt(key.nonce));
    if (last) {
      if (this.now() < last.deadline) {
        await this.broadcast(last.raw);
        return { status: "pending", note: `cancel ${last.hash} at nonce ${key.nonce} not mined yet; broadcast again` };
      }
      const further = await this.unblock(key, ctx, { own: true });
      if (further) return { status: "pending", note: `cancels at nonce ${key.nonce} past their deadline: further cancel ${further.hash} at nonce ${further.nonce}` };
      await this.broadcast(last.raw);
      return { status: "pending", note: `cancel ${last.hash} at nonce ${key.nonce} not mined yet; broadcast again` };
    }
    if (this.now() < key.deadline) {
      await this.broadcast(key.raw);
      return { status: "pending", note: `not mined; the same bytes broadcast again, ${Math.ceil((key.deadline - this.now()) / 1000)} s before its deadline` };
    }
    const c = await this.cancel(key, ctx);
    const below = await this.unblock(key, ctx);
    return { status: "pending", note: `past its deadline: cancel ${c.hash} broadcast at nonce ${key.nonce}${below ? `, and ${below.hash} at nonce ${below.nonce} below it` : ""}` };
  }

  /**
   * Follow a broadcast key to a known outcome: rebroadcast; at its deadline a cancel at its nonce, and a further one
   * at a lower nonce blocking it; past the cancels' deadlines one further cancel (unblock), then TxPendingError. Keys
   * recorded at a lower nonce are settled first (that nonce is used first), then whichever mined at the key's.
   */
  private async follow(key: BaseTxKey, ctx: KeyContext & { at?: (p: TxPoint) => void | Promise<void> }): Promise<TxOutcome> {
    const { pollMs = 1_000, rebroadcastMs = 10_000 } = this.d;
    const cancels = await this.cancelsOf(key);
    /** Further cancels this send recorded at lower nonces that blocked it, until each settles. */
    const below: BaseTxKey[] = [];
    let escalated = false;
    let lastBroadcast = this.now();
    let seen: Seen | undefined;
    for (;;) {
      try {
        await this.settleBelow(below, ctx);
        seen ??= await this.lookAll(key);
      } catch (err) {
        // A failed read is retried at the next poll; the deadline still applies.
        this.d.log?.warn("txlane.read", { hash: key.hash, error: errorLine(err) });
      }
      if (seen && below.length === 0) {
        await ctx.at?.("before:confirmed");
        const outcome = this.settleAll(key, cancels, seen, ctx);
        await ctx.at?.("after:confirmed");
        return outcome;
      }
      const now = this.now();
      const last = cancels.at(-1);
      const until = Math.max(...[...cancels, ...below].map((k) => k.deadline));
      if (!seen && !last && now >= key.deadline) {
        cancels.push(await this.cancel(key, ctx));
        const u = await this.unblock(key, ctx);
        if (u) below.push(u);
        lastBroadcast = now;
        continue;
      }
      if ((seen || last) && now >= until) {
        // Its nonce used, the lower ones are too (they settle within NONCE_DEPTH blocks); otherwise one further cancel.
        const u = seen || escalated ? undefined : await this.unblock(key, ctx, { own: true });
        escalated = true;
        if (!u) throw new TxPendingError(key, last);
        (u.nonce === key.nonce ? cancels : below).push(u);
        lastBroadcast = now;
        continue;
      }
      if (now - lastBroadcast >= rebroadcastMs) {
        for (const k of [...(seen ? [] : [cancels.at(-1) ?? key]), ...below]) await this.broadcast(k.raw);
        lastBroadcast = now;
      }
      await this.sleep(pollMs);
    }
  }

  /** Settle the keys of `below` whose nonce's outcome is known, taking them off the list. */
  private async settleBelow(below: BaseTxKey[], ctx: KeyContext): Promise<void> {
    for (const u of [...below]) {
      const seen = await this.lookAll(u);
      if (!seen) continue;
      const s = this.settlementOf(u, seen);
      ctx.settled(u, s);
      this.d.log?.[s.status === "applied" ? "info" : "warn"]("txlane.settled", { hash: u.hash, nonce: u.nonce, status: s.status, note: s.note });
      below.splice(below.indexOf(u), 1);
    }
  }

  /** lookupNonce on this lane's reader and allocator; a receipt found raises the read-your-writes floor. */
  private async lookAll(key: BaseTxKey): Promise<Seen | undefined> {
    const seen = await lookupNonce({ reader: this.reader, nonces: this.d.nonces, sleep: this.sleep }, key);
    if (seen?.mined) this.raiseFloor(seen.mined.receipt.blockNumber);
    return seen;
  }

  /** A receipt of ours at `block`: the chain's reads pin at or after it from now on (readYourWrites). */
  private raiseFloor(block: bigint): void {
    const f = this.d.floor;
    if (!f) return;
    if (block > f.block) f.block = block;
    f.at = this.now();
  }

  private settlementOf(key: BaseTxKey, seen: Seen): KnownSettlement {
    return nonceSettlement(key, seen);
  }

  /** Settle the key and its cancels from what took their nonce. The mined one is journaled first. */
  private settleAll(key: BaseTxKey, cancels: BaseTxKey[], seen: Seen, ctx: KeyContext): TxOutcome {
    const minedHash = seen.mined?.tx.hash;
    const all = [key, ...cancels];
    const keys = [...all.filter((k) => k.hash === minedHash), ...all.filter((k) => k.hash !== minedHash)];
    const settled = new Map(keys.map((k) => [k.hash, this.settlementOf(k, seen)]));
    for (const k of keys) ctx.settled(k, settled.get(k.hash)!);
    const own = settled.get(key.hash)!;
    const receipt = seen.mined?.receipt;
    const ours = receipt && all.some((k) => k.hash === minedHash);
    const costWei = ours ? gasCost(receipt) : 0n;
    if (ours) receiptTelemetry(this.d.log, receipt, this.d.wallet.chain.id);
    this.d.log?.[own.status === "applied" ? "info" : "warn"]("txlane.settled", { hash: key.hash, nonce: key.nonce, status: own.status, note: own.note });
    if (minedHash === key.hash) return { status: receipt!.status === "success" ? "success" : "reverted", key, cancels, receipt: receipt!, costWei, note: own.note };
    return { status: "cancelled", key, cancels, receipt: ours ? receipt : undefined, costWei, note: own.note };
  }

  /** The cancel of `key`: a 0-value self-send at its nonce with both fees × 1.5, recorded before it is broadcast. */
  private async cancel(key: BaseTxKey, ctx: KeyContext): Promise<BaseTxKey> {
    const f = feesOf(key.raw);
    return this.recordCancel(key.nonce, key.hash, { maxFeePerGas: bumped(f.maxFeePerGas), maxPriorityFeePerGas: bumped(f.maxPriorityFeePerGas) }, ctx.urgent, ctx);
  }

  /**
   * A further cancel at the lowest nonce of the account the chain has not used, when it lies below `key`'s (or, with
   * `own`, is `key`'s own): a 0-value self-send priced from the base fee now at the urgent multiple, and above both
   * fees of every transaction journaled at that nonce × 1.5 (a replacement must raise both), recorded through
   * ctx.record (cancelOf: the transaction it clears) before its broadcast, with the urgent deadline. Whichever mines
   * there settles every key journaled at it (a bridge transfer whose burn it clears fails, nothing bridged). None when
   * that nonce holds no journaled transaction (not ours to clear), a transaction there already pays the urgent price
   * now, or a cancel is still within its deadline. Urgent work may replace a lower cancel before its deadline when
   * it no longer pays the urgent price; it must not wait for a normal bridge cancel after a fee jump.
   */
  private async unblock(key: BaseTxKey, ctx: KeyContext, o: { own?: boolean } = {}): Promise<BaseTxKey | undefined> {
    const low = await this.d.client.getTransactionCount({ address: this.account, blockTag: "latest" });
    if (low > key.nonce || (low === key.nonce && !o.own)) return undefined;
    const there = await this.d.nonces.at(low);
    const target = there.find((t) => !t.cancelOf) ?? there[0];
    if (!target) return undefined;
    const waitingCancel = there.some((t) => t.cancelOf && (t.deadline ?? 0) > this.now());
    if (waitingCancel && (!ctx.urgent || low === key.nonce)) return undefined;
    const now = await baseFees(this.d.client, true, this.d.tip);
    const prior = there.map((t) => feesOf(t.raw));
    // One there already pays what a further cancel would (broadcasting it again is all that helps): no fee spiral.
    if (max(...prior.map((f) => f.maxFeePerGas)) >= now.maxFeePerGas) return undefined;
    const maxPriorityFeePerGas = max(now.maxPriorityFeePerGas, ...prior.map((f) => bumped(f.maxPriorityFeePerGas)));
    const maxFeePerGas = max(now.maxFeePerGas, maxPriorityFeePerGas, ...prior.map((f) => bumped(f.maxFeePerGas)));
    return this.recordCancel(low, target.hash, { maxFeePerGas, maxPriorityFeePerGas }, true, ctx);
  }

  /** Sign a 0-value self-send at `nonce` cancelling `cancelOf`, record it, then broadcast it. */
  private async recordCancel(nonce: number, cancelOf: Hex, fees: TxFees, urgent: boolean, ctx: KeyContext): Promise<BaseTxKey> {
    // Deterministic bytes: a cancel made again after a crash before its record is the same transaction.
    const prepared = await this.prepareKey({ to: this.account, data: "0x", gas: CANCEL_GAS, nonce, ...fees }, ctx, urgent, cancelOf);
    const cancel = prepared.key;
    prepared.assertCurrent?.();
    await this.record(cancel, ctx);
    await prepared.recorded?.(cancel);
    this.d.log?.warn("txlane.cancel", { cancels: cancelOf, cancel: cancel.hash, nonce, maxFeePerGas: fees.maxFeePerGas });
    await this.broadcast(cancel.raw);
    return cancel;
  }

  /** The journaled cancels of `key`, oldest first. */
  private async cancelsOf(key: BaseTxKey): Promise<BaseTxKey[]> {
    return (await this.cancelsAt(key.nonce)).filter((t) => t.cancelOf === key.hash);
  }

  /** Every journaled cancel at `nonce`, including one recorded by a bridge status call. */
  private async cancelsAt(nonce: number): Promise<BaseTxKey[]> {
    return (await this.d.nonces.at(nonce)).filter((t) => t.cancelOf).map((t) => this.keyOf(t));
  }

  /** Journal the key through the step (fsynced), and refuse to go on unless the allocator now sees it. */
  private async record(key: BaseTxKey, ctx: KeyContext): Promise<void> {
    ctx.record(key);
    if (!(await this.d.nonces.at(key.nonce)).some((t) => t.hash === key.hash && t.raw === key.raw && t.nonce === key.nonce &&
      t.deadline === key.deadline && (t.cancelOf ?? null) === (key.cancelOf ?? null))) {
      throw new Error(`txlane: record() did not journal ${key.hash} in the allocator's journal; nothing was broadcast`);
    }
  }

  private keyOf(t: JournaledTx): BaseTxKey {
    return { kind: "baseTx", nonce: t.nonce, raw: t.raw, hash: t.hash, deadline: t.deadline ?? 0, ...(t.cancelOf ? { cancelOf: t.cancelOf } : {}) };
  }

  private async sign(tx: { to: Address; data: Hex; gas: bigint; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<Hex> {
    const { wallet } = this.d;
    return wallet.account.signTransaction!({ ...tx, type: "eip1559", chainId: wallet.chain.id, value: 0n }, { serializer: wallet.chain.serializers?.transaction });
  }

  private async prepareKey(tx: Parameters<TxLane["sign"]>[0], ctx: KeyContext, urgent: boolean, cancelOf?: Hex, builder: BuilderExecutionTerms | null = null) {
    // Snapshot after refresh, estimate, gas/fee selection and nonce allocation. Never sign a mutable Call.
    const held = Object.freeze({ ...tx }), deadline = this.now() + deadlineMs(urgent);
    const prepared = this.d.prepare ? await prepareEvm(this.d.prepare, {
      origin: ctx.preparationOrigin!, chainId: this.d.wallet.chain.id, account: this.account,
      to: held.to, data: held.data, value: "0", nonce: held.nonce, gas: String(held.gas),
      maxFeePerGas: String(held.maxFeePerGas), maxPriorityFeePerGas: String(held.maxPriorityFeePerGas), deadline, cancelOf: cancelOf ?? null, builder,
    }, () => this.now()) : undefined;
    prepared?.assertCurrent();
    const raw = await this.sign(held);
    const key: BaseTxKey = { kind: "baseTx", nonce: held.nonce, raw, hash: keccak256(raw),
      deadline: prepared ? deadline : this.now() + deadlineMs(urgent), ...(cancelOf && { cancelOf }) };
    if (prepared) { await prepared.validateSigned(key); Object.freeze(key); }
    return { key, recorded: prepared?.recorded, assertCurrent: prepared?.assertCurrent };
  }

  /** Broadcast signed bytes. A refusal (already known, nonce too low, underpriced) is not an outcome: the chain settles it. */
  private async broadcast(raw: Hex): Promise<void> {
    try {
      await submissionTelemetry(this.d.log, keccak256(raw), this.d.wallet.chain.id, () => this.d.sendRaw ? this.d.sendRaw(raw) : this.d.client.sendRawTransaction({ serializedTransaction: raw }));
    } catch (err) {
      // A denied attempt is terminal for this invocation, not proof that any earlier broadcast did not land.
      const denied = submissionDenial(err); if (denied) throw denied;
      this.d.log?.warn("txlane.broadcast", { hash: keccak256(raw), error: errorLine(err) });
    }
  }

  /** The client and the signer must be on one chain (an anvil fork keeps its chain id). */
  private async checkChain(): Promise<void> {
    if (this.chainChecked) return;
    const id = await this.d.client.getChainId();
    if (id !== this.d.wallet.chain.id) throw new Error(`txlane: the client is on chain ${id}, the signer on ${this.d.wallet.chain.id}`);
    this.chainChecked = true;
  }
}

/**
 * The known outcome of nonce `key.nonce`, if any (TxLane's lookup; `lfa resolve` checks the operator's word with the
 * same one): the receipt of whichever of the account's journaled transactions at it mined (the key, a cancel, a
 * bridge transaction), or the nonce taken by one the journal does not know; undefined while the nonce is unused. On
 * one endpoint (the reader's), its head is read, then the nonce NONCE_DEPTH blocks under it, then the receipts (the
 * bridge's settleTx order): a transaction counted there mined that many blocks before the receipts were asked for, so
 * that endpoint has its receipt if it is ours. A nonce used with none of our receipts found is asked again
 * FOREIGN_RECHECKS times before it counts as someone else's.
 */
export async function lookupNonce(d: { reader: PinnedReader; nonces: NonceAllocator; sleep: (ms: number) => Promise<void> }, key: BaseTxKey): Promise<Seen | undefined> {
  const account = d.nonces.account;
  const ours = await d.nonces.at(key.nonce);
  // Another signer's or chain's key (a rotated key, a moved market): this account's nonce says nothing about it.
  if (!ours.some((t) => t.hash === key.hash)) throw new Error(`txlane: ${key.hash} is not a journaled transaction of ${account} on this chain; settle it by hand`);
  for (let i = 0; ; i++) {
    const { value } = await d.reader.read(async ({ client, blockNumber: head }): Promise<Seen | undefined> => {
      const used = await client.getTransactionCount({ address: account, blockNumber: head > NONCE_DEPTH ? head - NONCE_DEPTH : 0n });
      const receipts = await Promise.all(ours.map(async (tx) => ({ tx, receipt: await receiptOf(client, tx.hash) })));
      const mined = receipts.find((r) => r.receipt);
      if (mined) return { mined: { tx: mined.tx, receipt: mined.receipt! }, head };
      return used > key.nonce ? { head } : undefined;
    });
    // Used, and none of our receipts found: asked again before it counts as someone else's (FOREIGN_RECHECKS).
    if (!value || value.mined || i >= FOREIGN_RECHECKS.times) return value;
    await d.sleep(FOREIGN_RECHECKS.everyMs);
  }
}

/** What `seen` (lookupNonce's answer) settles `key` as: applied only when the key's own transaction mined successfully. */
export function nonceSettlement(key: BaseTxKey, seen: Seen): KnownSettlement {
  const n = key.nonce;
  if (!seen.mined) return { status: "none", note: `nonce ${n} went to a transaction not in the journal; ${key.hash} can never land` };
  const { tx, receipt } = seen.mined;
  const block = Number(receipt.blockNumber);
  if (tx.hash === key.hash) {
    if (receipt.status !== "success") return { status: "none", note: `${key.cancelOf ? "cancel" : "transaction"} ${key.hash} reverted in block ${block}` };
    return { status: "applied", note: key.cancelOf ? `cancel mined in block ${block}: ${key.cancelOf} never lands` : `mined in block ${block}`, block };
  }
  if (tx.cancelOf === key.hash) return { status: "none", note: `cancelled: ${tx.hash} took nonce ${n} in block ${block}` };
  if (key.cancelOf === tx.hash) return { status: "none", note: `${tx.hash} mined first at nonce ${n} (block ${block}); the cancel never lands` };
  return { status: "none", note: `nonce ${n} went to ${tx.hash} (${tx.source} ${tx.ref}) in block ${block}` };
}

/** A transaction's receipt, or undefined while there is none. */
export async function receiptOf(client: PublicClient, hash: Hex): Promise<TransactionReceipt | undefined> {
  try {
    return await client.getTransactionReceipt({ hash });
  } catch (err) {
    if (err instanceof TransactionReceiptNotFoundError) return undefined;
    throw err;
  }
}

/** Gas paid by a receipt, with the OP-stack L1 data fee where the chain reports it. */
function gasCost(r: TransactionReceipt): bigint {
  const l1Fee = (r as { l1Fee?: bigint | null }).l1Fee ?? 0n;
  return r.gasUsed * r.effectiveGasPrice + l1Fee;
}
