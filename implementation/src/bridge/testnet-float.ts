import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { ApiRequestError } from "@nktkas/hyperliquid/api/exchange";
import { formatUnits, isAddressEqual, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Journal, type JournalAction } from "../state/journal.ts";
import type { EvmChain } from "./addresses.ts";
import { BRIDGE_KIND, errorLine, once, resumeAll, transferFromJournal, TransferInFlightError, transferOf, type Bridge, type BridgeQuote, type Direction, type Transfer } from "./types.ts";

const ROUTE = "testnet-float";
/** A class transfer missing from the ledger this long after its nonce was never applied (only we hold its signature). */
export const FLOAT_SETTLE_MS = 60_000;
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
 * is journaled with its nonce before it is signed and settled from the account's ledger, never sent twice for one
 * nonce; a fork write is journaled with the wallet's balance before it and settled by that balance (one writer, so
 * nothing else moves it in between); an outcome send() cannot settle throws TransferInFlightError.
 */
export class TestnetFloatBridge implements Bridge {
  private readonly now: () => number;
  private readonly delayMs: number;
  private lastNonce = 0;
  /** As in the real bridge: status() leaves a transfer alone while send() runs, and concurrent checks act once. */
  private readonly active = new Set<string>();
  private readonly running = new Map<string, Promise<Transfer>>();

  constructor(private readonly o: TestnetFloatOptions) {
    this.now = o.now ?? Date.now;
    this.delayMs = o.delayMs ?? 1_000;
  }

  private get fee() {
    return this.o.fee ?? 0n;
  }

  /** Refused when the account is not a standard one, or (toHyperCore) when the float cannot credit what arrives. */
  async quote(amount: bigint, direction: Direction): Promise<BridgeQuote> {
    if (amount <= this.fee) throw new Error(`testnet float: ${amount} USDC base units do not cover the ${this.fee} fee`);
    const float = await this.o.hl.float();
    const credit = amount - this.fee;
    if (direction === "toHyperCore" && float < Number(usd(credit))) {
      throw new Error(`testnet float: ${this.o.hl.account} holds ${float} USDC in spot (the float), short of the ${usd(credit)} this transfer credits to perps; move perps USDC to spot to top it up`);
    }
    return { route: ROUTE, chain: this.o.chain, direction, amount, fee: this.fee, etaSeconds: this.delayMs / 1000, quotedAt: this.now() };
  }

  async send(q: BridgeQuote): Promise<Transfer> {
    if (q.route !== ROUTE) throw new Error(`the testnet float bridge cannot send a ${q.route} quote`);
    if (q.chain !== this.o.chain) throw new Error(`testnet float: a ${q.chain} quote cannot be sent through the ${this.o.chain} bridge`);
    const pending = this.inFlight().find((t) => t.status === "pending");
    if (pending) throw new Error(`testnet float: transfer ${pending.id} has not left its source yet; follow it with status() before sending another`);
    const id = Journal.newId(BRIDGE_KIND);
    this.active.add(id);
    try {
      if (q.direction === "toHyperCore") await this.sendFromFork(id, q);
      else await this.sendFromHyperCore(id, q);
      return this.transfer(id);
    } finally {
      this.active.delete(id);
    }
  }

  private async sendFromFork(id: string, q: BridgeQuote): Promise<void> {
    const { user, fork } = this.o;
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
    this.step(id, "sent", { dueAt: this.now() + this.delayMs });
  }

  private async sendFromHyperCore(id: string, q: BridgeQuote): Promise<void> {
    const debit = q.amount + (this.o.withdrawFee ?? 0n);
    const hlNonce = this.nextNonce();
    // Write-ahead: the nonce, so a restart finds the class transfer in the ledger instead of sending another.
    this.step(id, "intent", { route: ROUTE, chain: this.o.chain, direction: q.direction, amount: q.amount, fee: q.fee, recipient: this.o.user, hlNonce, debit });
    try {
      await this.o.hl.classTransfer({ usd: usd(debit), toPerp: false, nonce: hlNonce });
    } catch (err) {
      if (err instanceof FloatRefused) {
        this.end(id, "failed", { note: `Hyperliquid refused the class transfer to spot: ${err.message}; nothing moved` });
        throw err;
      }
      // The answer was lost: the ledger says whether it applied; until it does, the transfer may still be in flight.
      const found = await this.ledgerEntry(debit, false, hlNonce).catch(() => undefined);
      if (!found) throw new TransferInFlightError(this.transfer(id), err);
      this.step(id, "sent", { dueAt: this.now() + this.delayMs, sourceTx: found.hash });
      return;
    }
    const found = await this.ledgerEntry(debit, false, hlNonce).catch(() => undefined);
    this.step(id, "sent", { dueAt: this.now() + this.delayMs, ...(found && { sourceTx: found.hash }) });
  }

  async status(id: string): Promise<Transfer> {
    const a = this.o.journal.action(id);
    if (!a || a.kind !== BRIDGE_KIND) throw new Error(`no bridge transfer ${id} in the journal`);
    if (!transferOf(a, this.o.chain, ROUTE)) throw new Error(`transfer ${id} belongs to another bridge (${a.data.route} ${a.data.chain})`);
    if (a.done || this.active.has(id)) return transferFromJournal(a);
    return once(this.running, id, () => this.advance(a));
  }

  inFlight(): Transfer[] {
    return this.o.journal
      .open(BRIDGE_KIND)
      .filter((a) => transferOf(a, this.o.chain, ROUTE))
      .map(transferFromJournal);
  }

  resume(): Promise<Transfer[]> {
    return resumeAll(this);
  }

  // ---------------------------------------------------------------------------------------------------------

  private async advance(a: JournalAction): Promise<Transfer> {
    const toHyperCore = a.data.direction === "toHyperCore";
    if (a.step === "intent") await (toHyperCore ? this.settleBurn(a) : this.settleDebit(a));
    else if (a.step === "sent" && this.now() >= Number(a.data.dueAt)) await (toHyperCore ? this.credit(a) : this.mint(a));
    else if (a.step === "minting") await (toHyperCore ? this.settleCredit(a) : this.settleMint(a));
    return this.transfer(a.id);
  }

  /** An intent left by a crash before its fork burn was recorded: the wallet's balance says whether it happened. */
  private async settleBurn(a: JournalAction): Promise<void> {
    const burned = await this.forkMoved(this.o.user, BigInt(a.data.forkBefore as string), -BigInt(a.data.amount as string));
    if (burned === true) this.step(a.id, "sent", { dueAt: this.now() + this.delayMs });
    else if (burned === false) this.end(a.id, "failed", { note: "stopped before the fork burn: nothing moved" });
    else this.end(a.id, "failed", { note: "CHECK MANUALLY: the fork wallet's USDC changed since the intent, so whether the burn happened is unknown" });
  }

  /** An intent whose class transfer to spot was not seen to apply: the ledger settles it once FLOAT_SETTLE_MS passed. */
  private async settleDebit(a: JournalAction): Promise<void> {
    const nonce = Number(a.data.hlNonce);
    const found = await this.ledgerEntry(BigInt(a.data.debit as string), false, nonce);
    if (found) this.step(a.id, "sent", { dueAt: this.now() + this.delayMs, sourceTx: found.hash });
    else if (this.now() >= nonce + FLOAT_SETTLE_MS) this.end(a.id, "failed", { note: `Hyperliquid never applied the class transfer to spot (nonce ${nonce}): nothing moved` });
  }

  /** toHyperCore, due: credit perps from the float with a fresh nonce, journaled first. */
  private async credit(a: JournalAction): Promise<void> {
    const credit = BigInt(a.data.amount as string) - BigInt(a.data.fee as string);
    const creditNonce = this.nextNonce();
    this.step(a.id, "minting", { creditNonce, note: null });
    try {
      await this.o.hl.classTransfer({ usd: usd(credit), toPerp: true, nonce: creditNonce });
    } catch (err) {
      // Refused: not applied, so the next check tries again with a new nonce. Unknown: the ledger settles it.
      if (err instanceof FloatRefused) this.step(a.id, "sent", { creditNonce: null, note: `Hyperliquid refused the credit from the float (${err.message}); retried at the next check` });
      else this.step(a.id, "minting", { note: `credit outcome unknown (${errorLine(err)}); settled from the ledger at the next check` });
      return;
    }
    const found = await this.ledgerEntry(credit, true, creditNonce).catch(() => undefined);
    this.end(a.id, "arrived", { note: null, ...(found && { destinationTx: found.hash }) });
  }

  /** A credit whose outcome is unknown: the ledger shows it, or after FLOAT_SETTLE_MS it never applied and is redone. */
  private async settleCredit(a: JournalAction): Promise<void> {
    const nonce = Number(a.data.creditNonce);
    const credit = BigInt(a.data.amount as string) - BigInt(a.data.fee as string);
    const found = await this.ledgerEntry(credit, true, nonce);
    if (found) this.end(a.id, "arrived", { note: null, destinationTx: found.hash });
    else if (this.now() >= nonce + FLOAT_SETTLE_MS) {
      this.step(a.id, "sent", { creditNonce: null, note: `the credit with nonce ${nonce} never reached the ledger; credited again` });
      await this.credit(this.o.journal.action(a.id)!);
    }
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
   * The ledger's class transfer of `amount` toward perps (`toPerp`) dated around `nonce`, not yet claimed by another
   * float transfer's sourceTx or destinationTx.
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

  /** A Hyperliquid nonce: the time in ms, never repeated by this bridge. */
  private nextNonce(): number {
    this.lastNonce = Math.max(this.now(), this.lastNonce + 1);
    return this.lastNonce;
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
