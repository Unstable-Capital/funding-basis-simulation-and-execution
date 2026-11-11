import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { ApiRequestError } from "@nktkas/hyperliquid/api/exchange";
import { formatUnits, isAddressEqual, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { classifyRefusal, fenceResult } from "../perp/keyed.ts";
import { nextHlNonce } from "../perp/nonce.ts";
import { Journal, type JournalAction } from "../state/journal.ts";
import type { EvmChain } from "./addresses.ts";
import { BRIDGE_KIND, errorLine, journaledTransfers, resumeAll, transferFromJournal, TransferInFlightError, transferOf, type Bridge, type BridgeQuote, type Direction, type Transfer } from "./types.ts";

const ROUTE = "testnet-float";
/**
 * How long after its nonce a class transfer Hyperliquid did not answer for, and the ledger does not show, is given
 * up (the real bridge's horizon for a withdrawal): a debit then never applied; a credit, which a late request could
 * still apply, is never sent again but failed for an operator (CHECK MANUALLY). Also how long an applied one waits
 * for its ledger entry.
 */
export const FLOAT_SETTLE_MS = 15 * 60_000;
/** How much earlier than its nonce Hyperliquid may date a class transfer (its clock against ours). */
const CLOCK_SKEW_MS = 10_000;

/** The fork side: the strategy wallet's USDC on the fork (fake.ts `forkUsdc`). */
export interface ForkUsdcSide {
  balance(owner: Address): Promise<bigint>;
  mint(owner: Address, amount: bigint): Promise<void>;
  burn(owner: Address, amount: bigint): Promise<void>;
}

/** One usdClassTransfer on the account's ledger. */
export interface ClassTransferEntry {
  /** Hyperliquid's time, ms. */
  time: number;
  hash: Hex;
  usd: number;
  toPerp: boolean;
}

/** Hyperliquid answered and refused the action: it did not apply. */
export class FloatRefused extends Error {}

/** The Hyperliquid testnet side: the account's own key moves its USDC between spot (the float) and perps. */
export interface FloatAccount {
  readonly account: Address;
  /** usdClassTransfer of `usd` signed with `nonce`, spot → perps when `toPerp`. Throws FloatRefused when Hyperliquid refuses it. */
  classTransfer(p: { usd: string; toPerp: boolean; nonce: number }): Promise<void>;
  /** The account's class transfers dated at or after `since` (ms), from its ledger. */
  classTransfers(since: number): Promise<ClassTransferEntry[]>;
  /** Free spot USDC: the float. Throws unless the account keeps spot and perps apart (a standard account). */
  float(): Promise<number>;
  /**
   * A noop at `nonce` (HL-RULES 9b: user-signed actions share the signer's nonces): accepted or too low, a lost class
   * transfer at it never landed and never will; duplicate, it was processed. Throws when the answer is lost.
   */
  fence(nonce: number): Promise<"accepted" | "duplicate" | "tooLow">;
}

/** Hyperliquid testnet as the float, signed by the account's own key (an API wallet cannot move USDC). */
export function hyperliquidFloat(account: Address, key: Hex): FloatAccount {
  const wallet = privateKeyToAccount(key);
  if (!isAddressEqual(wallet.address, account)) {
    throw new Error(`the testnet float moves ${account}'s USDC, which only its own key may sign; HL_SIGNER_PRIVATE_KEY is ${wallet.address}'s`);
  }
  const transport = new HttpTransport({ isTestnet: true });
  const info = new InfoClient({ transport });
  return {
    account,
    async classTransfer({ usd, toPerp, nonce }) {
      const exchange = new ExchangeClient({ transport, wallet, nonceManager: () => nonce });
      try {
        await exchange.usdClassTransfer({ amount: usd, toPerp });
      } catch (err) {
        if (err instanceof ApiRequestError) throw new FloatRefused(err.message, { cause: err });
        throw err;
      }
    },
    async classTransfers(since) {
      const updates = await info.userNonFundingLedgerUpdates({ user: account, startTime: Math.max(0, since) });
      return updates.flatMap((u) => (u.delta.type === "accountClassTransfer" ? [{ time: u.time, hash: u.hash, usd: Number(u.delta.usdc), toPerp: u.delta.toPerp }] : []));
    },
    async fence(nonce) {
      try {
        await new ExchangeClient({ transport, wallet }).noop({ nonce });
        return "accepted";
      } catch (err) {
        if (err instanceof ApiRequestError) return fenceResult(classifyRefusal(err.message));
        throw err;
      }
    },
    async float() {
      const [abstraction, spot] = await Promise.all([info.userAbstraction({ user: account }), info.spotClearinghouseState({ user: account })]);
      if (abstraction === "unifiedAccount" || abstraction === "portfolioMargin") {
        throw new Error(`the testnet float needs a standard Hyperliquid account (spot apart from perps); ${account} uses ${abstraction}`);
      }
      const usdc = spot.balances.find((b) => b.coin === "USDC");
      return usdc ? Math.max(0, Number(usdc.total) - Number(usdc.hold)) : 0;
    },
  };
}

export interface TestnetFloatOptions {
  /** The process's one writer, shared with the engine. */
  journal: Journal;
  /** The EVM chain the fork stands for. */
  chain: EvmChain;
  /** The strategy wallet on the fork, and its USDC there. */
  user: Address;
  fork: ForkUsdcSide;
  hl: FloatAccount;
  /** Flat fee in USDC base units, taken from what arrives (as the rehearsal's fake bridge charges). */
  fee?: bigint;
  /** USDC base units taken from perps on top of a transfer out of Hyperliquid, into the float (its $1 withdrawal fee). */
  withdrawFee?: bigint;
  /** Delivery delay after send (default 1 s). */
  delayMs?: number;
  now?: () => number;
}

const usd = (x: bigint) => formatUnits(x, 6);

/**
 * The bridge in mode "testnet" (a fork long, a Hyperliquid testnet short), where no real route joins the two. The
 * fork side burns or mints the wallet's USDC on the fork (anvil storage); the Hyperliquid side moves the testnet
 * account's own USDC between its spot balance, the float standing in for USDC outside Hyperliquid, and its perps
 * with usdClassTransfer. toHyperCore: burn on the fork (the source, then "sent"), then credit perps from the float
 * (spot → perps) once due. fromHyperCore: debit perps into the float (perps → spot, the amount plus `withdrawFee`;
 * the source, then "sent"), then mint on the fork once due. Both sides arrive less `fee`.
 *
 * Same interface and journal as the real bridge (route "testnet-float"), and the same rules: every Hyperliquid action
 * is journaled with its nonce before it is signed and never sent twice for one nonce, and a credit whose outcome is
 * unknown is never sent again; a fork write is journaled with the wallet's balance before it and settled by that
 * balance (one writer, so nothing else moves it in between); an outcome send() cannot settle throws
 * TransferInFlightError. Once the source has moved (the fork burn, the debit out of perps; an ambiguous burn too) the
 * transfer carries `sourceMoved`, so a later failure is one after the burn (CHECK MANUALLY), never "nothing moved".
 *
 * The ledger shows a class transfer's amount, direction and time, not its nonce, so a transfer claims its entry (its
 * sourceTx or destinationTx) before it moves on, and only one class transfer is open (sent and not yet claimed, or
 * given up) at a time: a debit is not sent and a credit waits while another is open. An entry is then matched by
 * amount and direction among the unclaimed ones dated from its nonce on; the one other writer is an operator topping
 * up the float by hand (perps → spot), whose entry a lost debit of the same amount could take.
 */
export class TestnetFloatBridge implements Bridge {
  private readonly now: () => number;
  private readonly delayMs: number;
  /** As in the real bridge: status() leaves a transfer alone while send() runs, and concurrent checks act once. */
  private readonly transfers: ReturnType<typeof journaledTransfers>;

  constructor(private readonly o: TestnetFloatOptions) {
    this.now = o.now ?? Date.now;
    this.delayMs = o.delayMs ?? 1_000;
    this.transfers = journaledTransfers(o.journal, (a) => transferOf(a, o.chain, ROUTE));
  }

  private get fee() {
    return this.o.fee ?? 0n;
  }

  /** Refused when the account is not a standard one, or (toHyperCore) when the float cannot credit what arrives. */
  async quote(amount: bigint, direction: Direction): Promise<BridgeQuote> {
    if (amount <= this.fee) throw new Error(`testnet float: ${amount} USDC base units do not cover the ${this.fee} fee`);
    const float = await this.o.hl.float();
    if (direction === "toHyperCore") this.covers(float, amount - this.fee);
    return { route: ROUTE, chain: this.o.chain, direction, amount, fee: this.fee, etaSeconds: this.delayMs / 1000, quotedAt: this.now() };
  }

  async send(q: BridgeQuote): Promise<Transfer> {
    if (q.route !== ROUTE) throw new Error(`the testnet float bridge cannot send a ${q.route} quote`);
    if (q.chain !== this.o.chain) throw new Error(`testnet float: a ${q.chain} quote cannot be sent through the ${this.o.chain} bridge`);
    const busy = this.inFlight().find((t) => t.status === "pending" || (q.direction === "fromHyperCore" && this.classTransferOpen(t)));
    if (busy) throw new Error(`testnet float: transfer ${busy.id} has not settled its source yet; follow it with status() before sending another`);
    const id = Journal.newId(BRIDGE_KIND);
    return this.transfers.track(id, async () => {
      if (q.direction === "toHyperCore") await this.sendFromFork(id, q);
      else await this.sendFromHyperCore(id, q);
      return this.transfer(id);
    });
  }

  private async sendFromFork(id: string, q: BridgeQuote): Promise<void> {
    const { user, fork } = this.o;
    // Again here, as the quote may be old: a burn the float cannot credit would sit "sent" until it is topped up.
    this.covers(await this.o.hl.float(), q.amount - q.fee);
    const forkBefore = await fork.balance(user);
    if (forkBefore < q.amount) throw new Error(`testnet float: ${user} holds ${forkBefore} USDC base units on the fork, cannot send ${q.amount}`);
    this.step(id, "intent", { route: ROUTE, chain: this.o.chain, direction: q.direction, amount: q.amount, fee: q.fee, recipient: this.o.hl.account, forkBefore });
    try {
      await fork.burn(user, q.amount);
    } catch (err) {
      const burned = await this.forkMoved(user, forkBefore, -q.amount).catch(() => undefined);
      if (burned === false) {
        this.end(id, "failed", { note: `nothing moved: ${errorLine(err)}` });
        throw err;
      }
      if (burned === undefined) throw new TransferInFlightError(this.transfer(id), err);
    }
    this.step(id, "sent", { dueAt: this.now() + this.delayMs, sourceMoved: true });
  }

  private async sendFromHyperCore(id: string, q: BridgeQuote): Promise<void> {
    const debit = q.amount + (this.o.withdrawFee ?? 0n);
    const hlNonce = this.nextNonce();
    // Write-ahead: the nonce, so a restart settles the class transfer from the ledger instead of sending another.
    this.step(id, "intent", { route: ROUTE, chain: this.o.chain, direction: q.direction, amount: q.amount, fee: q.fee, recipient: this.o.user, hlNonce, debit });
    try {
      await this.o.hl.classTransfer({ usd: usd(debit), toPerp: false, nonce: hlNonce });
    } catch (err) {
      if (err instanceof FloatRefused) {
        this.end(id, "failed", { note: `Hyperliquid refused the class transfer to spot: ${err.message}; nothing moved` });
        throw err;
      }
      // The answer was lost: status() settles it from the ledger; until then it may still apply.
      throw new TransferInFlightError(this.transfer(id), err);
    }
    // Applied: perps were debited (the source moved). Its ledger entry is claimed now, or by status() before the mint.
    const found = await this.ledgerEntry(debit, false, hlNonce).catch(() => undefined);
    this.step(id, "sent", { dueAt: this.now() + this.delayMs, sourceMoved: true, ...(found && { sourceTx: found.hash }) });
  }

  status(id: string, mode: import("../engine/types.ts").SettlementMode = "active"): Promise<Transfer> {
    // This stand-in performs signed class transfers while polling; finite observe mode is not implemented here.
    if (mode !== "active") return Promise.reject(new Error("testnet_float_observation_unsupported"));
    return this.transfers.status(id, (a) => this.advance(a));
  }

  inFlight(): Transfer[] {
    return this.transfers.inFlight();
  }

  resume(): Promise<Transfer[]> {
    return resumeAll(this);
  }

  // ---------------------------------------------------------------------------------------------------------

  private async advance(a: JournalAction): Promise<Transfer> {
    const due = a.step === "sent" && this.now() >= Number(a.data.dueAt);
    if (a.data.direction === "toHyperCore") {
      if (a.step === "intent") await this.settleBurn(a);
      else if (due && !this.inFlight().some((t) => this.classTransferOpen(t))) await this.credit(a);
      else if (a.step === "minting") await this.settleCredit(a);
    } else {
      if (a.step === "intent") await this.settleDebit(a);
      else if (a.step === "sent" && (await this.claimDebit(a)) && due) await this.mint(a);
      else if (a.step === "minting") await this.settleMint(a);
    }
    return this.transfer(a.id);
  }

  /**
   * Whether `t`'s class transfer is open: a debit not yet answered or settled, or applied with its ledger entry not
   * claimed within FLOAT_SETTLE_MS; a credit until the transfer ends.
   */
  private classTransferOpen(t: Transfer): boolean {
    if (t.direction === "toHyperCore") return t.status === "attested";
    return t.status === "pending" || (t.status === "sent" && !t.sourceTx && this.now() < t.hlNonce! + FLOAT_SETTLE_MS);
  }

  /** Throws unless `float` USDC in spot covers a credit of `credit` base units to perps. */
  private covers(float: number, credit: bigint): void {
    if (float < Number(usd(credit))) {
      throw new Error(`testnet float: ${this.o.hl.account} holds ${float} USDC in spot (the float), short of the ${usd(credit)} this transfer credits to perps; move perps USDC to spot to top it up`);
    }
  }

  /** An intent left by a crash before its fork burn was recorded: the wallet's balance says whether it happened. */
  private async settleBurn(a: JournalAction): Promise<void> {
    const burned = await this.forkMoved(this.o.user, BigInt(a.data.forkBefore as string), -BigInt(a.data.amount as string));
    if (burned === true) this.step(a.id, "sent", { dueAt: this.now() + this.delayMs, sourceMoved: true });
    else if (burned === false) this.end(a.id, "failed", { note: "stopped before the fork burn: nothing moved" });
    // It may have burned: counted as after the burn (applied, CHECK MANUALLY: L5), never as nothing moved.
    else this.end(a.id, "failed", { sourceMoved: true, note: "CHECK MANUALLY: the fork wallet's USDC changed since the intent, so whether the burn happened is unknown" });
  }

  /**
   * A debit not answered (lost, or a crash): sent once the ledger shows it. Past FLOAT_SETTLE_MS without, a noop at its
   * nonce fences it: accepted or too low, it never applied and never will (failed, nothing moved); duplicate, it was
   * processed though the ledger does not show it (CHECK MANUALLY, failed as after the debit).
   */
  private async settleDebit(a: JournalAction): Promise<void> {
    const nonce = Number(a.data.hlNonce);
    const found = await this.ledgerEntry(BigInt(a.data.debit as string), false, nonce);
    if (found) return this.step(a.id, "sent", { dueAt: this.now() + this.delayMs, sourceMoved: true, sourceTx: found.hash });
    if (this.now() < nonce + FLOAT_SETTLE_MS) return;
    const fence = await this.fence(a, nonce);
    if (fence === "duplicate") this.end(a.id, "failed", { sourceMoved: true, note: `CHECK MANUALLY: the class transfer to spot (nonce ${nonce}) was processed (a noop at its nonce is a duplicate), but the ledger does not show it` });
    else if (fence) this.end(a.id, "failed", { note: `Hyperliquid never applied the class transfer to spot (nonce ${nonce}; fenced by a noop at it): nothing moved` });
  }

  /** A noop at a class transfer's nonce (FloatAccount.fence); undefined, noted on the transfer, when its answer is lost. */
  private async fence(a: JournalAction, nonce: number): Promise<"accepted" | "duplicate" | "tooLow" | undefined> {
    try {
      return await this.o.hl.fence(nonce);
    } catch (err) {
      this.step(a.id, a.step, { note: `fencing the class transfer at its nonce ${nonce} failed (${errorLine(err)}); tried again at the next check` });
      return undefined;
    }
  }

  /** An applied debit claims its ledger entry before the mint; past FLOAT_SETTLE_MS without one the mint goes ahead. */
  private async claimDebit(a: JournalAction): Promise<boolean> {
    if (a.data.sourceTx) return true;
    const nonce = Number(a.data.hlNonce);
    const found = await this.ledgerEntry(BigInt(a.data.debit as string), false, nonce);
    if (found) this.step(a.id, "sent", { sourceTx: found.hash });
    return found !== undefined || this.now() >= nonce + FLOAT_SETTLE_MS;
  }

  /** toHyperCore, due and no other class transfer open: credit perps from the float with a fresh nonce, journaled first. */
  private async credit(a: JournalAction): Promise<void> {
    const credit = BigInt(a.data.amount as string) - BigInt(a.data.fee as string);
    const creditNonce = this.nextNonce();
    this.step(a.id, "minting", { creditNonce, note: null });
    try {
      await this.o.hl.classTransfer({ usd: usd(credit), toPerp: true, nonce: creditNonce });
    } catch (err) {
      // Refused: not applied, so the next check tries again with a new nonce. Unknown: the ledger settles it.
      if (err instanceof FloatRefused) this.step(a.id, "sent", { creditNonce: null, note: `Hyperliquid refused the credit from the float (${err.message}); retried at the next check` });
      else this.step(a.id, "minting", { note: `credit outcome unknown (${errorLine(err)}); settled from the ledger` });
      return;
    }
    this.step(a.id, "minting", { credited: true });
    await this.settleCredit(this.o.journal.action(a.id)!);
  }

  /**
   * A credit sent: arrived once its ledger entry is claimed. Past FLOAT_SETTLE_MS without one, an applied credit
   * arrives anyway; an unknown one is fenced by a noop at its nonce: accepted or too low, it never applied and never
   * will, so it is credited again under a new nonce at the next check; duplicate, it was processed though the ledger
   * does not show it: failed for an operator (CHECK MANUALLY), never sent again.
   */
  private async settleCredit(a: JournalAction): Promise<void> {
    const nonce = Number(a.data.creditNonce);
    const credit = BigInt(a.data.amount as string) - BigInt(a.data.fee as string);
    const found = await this.ledgerEntry(credit, true, nonce);
    if (found) return this.end(a.id, "arrived", { note: null, destinationTx: found.hash });
    if (this.now() < nonce + FLOAT_SETTLE_MS) return;
    if (a.data.credited) return this.end(a.id, "arrived", { note: `Hyperliquid applied the credit (nonce ${nonce}), but its ledger entry was not found` });
    const fence = await this.fence(a, nonce);
    if (fence === "duplicate") {
      this.end(a.id, "failed", {
        note: `CHECK MANUALLY: the credit to perps (nonce ${nonce}) went unanswered and is not in the ledger after ${FLOAT_SETTLE_MS / 60_000} min, though its nonce was used (a noop at it is a duplicate); not sent again (the fork side was burned)`,
      });
    } else if (fence) this.step(a.id, "sent", { creditNonce: null, note: `the credit at nonce ${nonce} never applied (fenced by a noop at it); credited again at the next check` });
  }

  /** fromHyperCore, due: mint on the fork, the wallet's balance journaled first. */
  private async mint(a: JournalAction): Promise<void> {
    const forkBefore = await this.o.fork.balance(this.o.user);
    this.step(a.id, "minting", { forkBefore });
    await this.settleMint(this.o.journal.action(a.id)!, true);
  }

  /** Mint unless the balance shows it happened (one writer: nothing else moves the wallet in between). */
  private async settleMint(a: JournalAction, fresh = false): Promise<void> {
    const credit = BigInt(a.data.amount as string) - BigInt(a.data.fee as string);
    const before = BigInt(a.data.forkBefore as string);
    if (!fresh) {
      const minted = await this.forkMoved(this.o.user, before, credit);
      if (minted === true) return void this.end(a.id, "arrived", {});
      if (minted === undefined) {
        return void this.end(a.id, "failed", { note: "CHECK MANUALLY: the fork wallet's USDC changed while minting, so whether the mint happened is unknown (the Hyperliquid side was debited)" });
      }
    }
    try {
      await this.o.fork.mint(this.o.user, credit);
    } catch (err) {
      const minted = await this.forkMoved(this.o.user, before, credit).catch(() => undefined);
      if (minted !== true) return void this.step(a.id, "minting", { note: `fork mint failed (${errorLine(err)}); settled at the next check` });
    }
    this.end(a.id, "arrived", {});
  }

  /** Whether the wallet's balance moved by exactly `delta` from `before` (true), not at all (false), or otherwise. */
  private async forkMoved(owner: Address, before: bigint, delta: bigint): Promise<boolean | undefined> {
    const now = await this.o.fork.balance(owner);
    return now === before + delta ? true : now === before ? false : undefined;
  }

  /**
   * The ledger's class transfer of `amount` toward perps (`toPerp`) dated from `nonce` (less the clock skew) to
   * FLOAT_SETTLE_MS after it, not yet claimed by a float transfer's sourceTx or destinationTx: the earliest.
   */
  private async ledgerEntry(amount: bigint, toPerp: boolean, nonce: number): Promise<ClassTransferEntry | undefined> {
    const claimed = new Set(
      this.o.journal
        .actions(BRIDGE_KIND)
        .filter((a) => a.data.route === ROUTE)
        .flatMap((a) => [a.data.sourceTx, a.data.destinationTx]),
    );
    const want = Number(usd(amount));
    const entries = await this.o.hl.classTransfers(nonce - CLOCK_SKEW_MS);
    return entries
      .filter((e) => e.toPerp === toPerp && Math.abs(e.usd - want) < 1e-6 && e.time <= nonce + FLOAT_SETTLE_MS && !claimed.has(e.hash))
      .sort((x, y) => x.time - y.time)[0];
  }

  /** The account's next Hyperliquid nonce, from the process's one allocator (perp/nonce.ts). */
  private nextNonce(): number {
    return nextHlNonce(this.o.hl.account, this.now());
  }

  private step(id: string, step: string, data: Record<string, unknown>) {
    this.o.journal.append(id, BRIDGE_KIND, step, data);
  }

  private end(id: string, step: "arrived" | "failed", data: Record<string, unknown>) {
    this.o.journal.end(id, BRIDGE_KIND, step, data);
  }

  private transfer(id: string): Transfer {
    return transferFromJournal(this.o.journal.action(id)!);
  }
}
