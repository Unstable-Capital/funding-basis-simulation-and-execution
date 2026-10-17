import { encodeAbiParameters, erc20Abi, keccak256, toHex, type Address, type PublicClient, type TestClient } from "viem";
import type { FakeBridgeFaults } from "../engine/types.ts";
import { Journal } from "../state/journal.ts";
import type { EvmChain } from "./addresses.ts";
import { BRIDGE_KIND, journaledTransfers, resumeAll, transferFromJournal, transferOf, type Bridge, type BridgeQuote, type Direction, type Transfer } from "./types.ts";

/** What one direction of the fake bridge charges, in USDC base units. */
export interface FakeFee {
  /** Per transfer, taken from what arrives. */
  fixed: bigint;
  /** Of the amount, in basis points (rounded up), taken from what arrives. */
  bps?: number;
  /** Taken on the source on top of the amount, not from what arrives: Hyperliquid's withdrawal fee. */
  sourceDebit?: bigint;
}

/**
 * About what the real routes cost: CCTP fast into HyperCore 0.25 USDC (Circle's forwarding) + 1.3 bps; back to Base
 * Circle's 0.20 USDC, with Hyperliquid debiting its $1 withdrawal fee on top (R0a item 1).
 */
export const FAKE_BRIDGE_FEES: Record<Direction, FakeFee> = {
  toHyperCore: { fixed: 250_000n, bps: 1.3 },
  fromHyperCore: { fixed: 200_000n, sourceDebit: 1_000_000n },
};

/**
 * Hyperliquid's withdrawal fee when it charges only HyperEVM's gas, USDC base units: $0.001631, the mainnet ledger's
 * second withdrawal (2026-10-15; the first was $1.002189: the $1 is not charged on every withdrawal).
 */
export const HL_GAS_ONLY_WITHDRAW_FEE = 1_631n;

/** How a fake withdrawal is charged on Hyperliquid: its $1 fee (the plan's), or HyperEVM's gas alone (bridge/hypercore.ts). */
export type FakeHlWithdrawFee = "flat" | "gas";

/** FAKE_BRIDGE_FEES with Hyperliquid's withdrawal fee as `hl` says (default "flat": its $1). */
export function fakeBridgeFees(hl: FakeHlWithdrawFee = "flat"): Record<Direction, FakeFee> {
  return hl === "flat" ? FAKE_BRIDGE_FEES : { ...FAKE_BRIDGE_FEES, fromHyperCore: { ...FAKE_BRIDGE_FEES.fromHyperCore, sourceDebit: HL_GAS_ONLY_WITHDRAW_FEE } };
}

export interface FakeBridgeOptions {
  journal: Journal;
  /** The EVM chain it stands in for. */
  chain: EvmChain;
  /** Delivery delay after send, or one per direction. */
  delayMs: number | Record<Direction, number>;
  /** A flat fee in USDC base units taken from what arrives, or a fee per direction (e.g. FAKE_BRIDGE_FEES). */
  fee?: bigint | Partial<Record<Direction, FakeFee>>;
  /** Recipient per direction (the HyperCore account / the EVM wallet), recorded on each transfer. */
  recipients: Record<Direction, Address>;
  /**
   * Take the amount on the source when sent: e.g. burn USDC from the fork wallet, or debit the paper account.
   * `total` adds the direction's sourceDebit (Hyperliquid's withdrawal fee) to the amount.
   */
  debit?: (t: Transfer, total: bigint) => Promise<void>;
  /** Hand over amount − fee on arrival: e.g. credit the paper Hyperliquid account, or mint USDC on the fork. */
  credit: (t: Transfer, amount: bigint) => Promise<void>;
  now?: () => number;
}

const MANUAL = "CHECK MANUALLY";

/**
 * Bridge stand-in for forks and paper trading: same interface and journal as the real one, delivering after a
 * fixed delay through callbacks. Delivery happens when status()/resume() sees the delay has passed, so a test
 * controls time by when it asks (or by `now`). A crash between debit and the "sent" record is resolved as
 * failed (the debit is not undone), and one between credit and "arrived" credits again: fine for tests only.
 *
 * `faults` (engine/types.ts FakeBridgeFaults) arms the next transfers' failures: refused at quote or send (nothing
 * moved), failed after the burn (debited, held in flight with a CHECK MANUALLY note), stuck (held "sent"), or late.
 * A held transfer is journaled as held, so a restarted bridge holds it too; clear() disarms what has not fired and
 * releases what is held (it arrives at its due time, as after an operator's manual completion).
 */
export class FakeBridge implements Bridge {
  private readonly now: () => number;
  /** As in the real bridge: status() leaves a transfer alone while send() runs, and concurrent checks act once. */
  private readonly transfers: ReturnType<typeof journaledTransfers>;
  private armed = FakeBridge.unarmed();

  readonly faults: FakeBridgeFaults = {
    fail: (stage, times = 1) => {
      if (!Number.isInteger(times) || times < 1) throw new Error(`fake bridge: fail ${stage} needs a positive count, not ${times}`);
      this.armed.fail[stage] += times;
    },
    stuck: () => void (this.armed.stuck = true),
    late: (ms) => {
      if (!(ms >= 0)) throw new Error(`fake bridge: late needs a delay ≥ 0, not ${ms}`);
      this.armed.lateMs = ms;
    },
    clear: () => {
      this.armed = FakeBridge.unarmed();
      for (const a of this.o.journal.open(BRIDGE_KIND).filter((x) => transferOf(x, this.o.chain, "fake") && x.data.hold)) {
        this.o.journal.append(a.id, BRIDGE_KIND, "sent", { hold: null, note: null });
      }
    },
  };

  constructor(private readonly o: FakeBridgeOptions) {
    this.now = o.now ?? Date.now;
    this.transfers = journaledTransfers(o.journal, (a) => transferOf(a, o.chain, "fake"));
  }

  private static unarmed() {
    return { fail: { quote: 0, send: 0, afterBurn: 0 }, stuck: false, lateMs: 0 };
  }

  private delay(direction: Direction): number {
    return typeof this.o.delayMs === "number" ? this.o.delayMs : this.o.delayMs[direction];
  }

  private feeOf(direction: Direction): FakeFee {
    const fee = this.o.fee;
    if (fee === undefined || typeof fee === "bigint") return { fixed: fee ?? 0n };
    return fee[direction] ?? { fixed: 0n };
  }

  async quote(amount: bigint, direction: Direction): Promise<BridgeQuote> {
    if (amount <= 0n) throw new Error("bridge: amount must be positive");
    if (this.armed.fail.quote > 0) {
      this.armed.fail.quote--;
      throw new Error("bridge: the fake route refused the quote (armed fault)");
    }
    const f = this.feeOf(direction);
    const fee = f.fixed + (amount * BigInt(Math.round((f.bps ?? 0) * 100)) + 999_999n) / 1_000_000n;
    return {
      route: "fake",
      chain: this.o.chain,
      direction,
      amount,
      fee,
      etaSeconds: this.delay(direction) / 1000,
      quotedAt: this.now(),
    };
  }

  async send(q: BridgeQuote): Promise<Transfer> {
    if (q.route !== "fake") throw new Error(`the fake bridge cannot send a ${q.route} quote`);
    const id = Journal.newId(BRIDGE_KIND);
    const j = this.o.journal;
    const sourceDebit = this.feeOf(q.direction).sourceDebit ?? 0n;
    await this.transfers.track(id, async () => {
      j.append(id, BRIDGE_KIND, "intent", { route: "fake", chain: this.o.chain, direction: q.direction, amount: q.amount, fee: q.fee, recipient: this.o.recipients[q.direction], ...(sourceDebit ? { sourceDebit } : {}) });
      if (this.armed.fail.send > 0) {
        // As the real bridge refused before its burn: journaled failed, a plain error, nothing moved.
        this.armed.fail.send--;
        j.end(id, BRIDGE_KIND, "failed", { note: "nothing was bridged: the fake route refused the send (armed fault)" });
        throw new Error(`bridge transfer ${id}: the fake route refused the send (armed fault); nothing was bridged`);
      }
      await this.o.debit?.(transferFromJournal(j.action(id)!), q.amount + sourceDebit);
      const dueAt = this.now() + this.delay(q.direction) + this.armed.lateMs;
      this.armed.lateMs = 0;
      if (this.armed.fail.afterBurn > 0) {
        this.armed.fail.afterBurn--;
        j.append(id, BRIDGE_KIND, "sent", { dueAt, hold: "manual", note: `${MANUAL}: the fake burn's message failed its checks (armed fault)` });
      } else if (this.armed.stuck) {
        this.armed.stuck = false;
        j.append(id, BRIDGE_KIND, "sent", { dueAt, hold: "stuck", note: "attestation delayed (fake: stuck until clear())" });
      } else {
        j.append(id, BRIDGE_KIND, "sent", { dueAt });
      }
    });
    return transferFromJournal(j.action(id)!);
  }

  status(id: string): Promise<Transfer> {
    return this.transfers.status(id, (a) => this.deliver(a.id));
  }

  private async deliver(id: string): Promise<Transfer> {
    const j = this.o.journal;
    const a = j.action(id)!;
    if (a.step === "intent") {
      j.end(id, BRIDGE_KIND, "failed", { note: "stopped before the fake send completed" });
    } else if (!a.data.hold && this.now() >= Number(a.data.dueAt)) {
      const t = transferFromJournal(a);
      await this.o.credit(t, t.amount - t.fee);
      j.end(id, BRIDGE_KIND, "arrived", {});
    }
    return transferFromJournal(j.action(id)!);
  }

  inFlight(): Transfer[] {
    return this.transfers.inFlight();
  }

  resume(): Promise<Transfer[]> {
    return resumeAll(this);
  }
}

/** USDC (FiatToken) keeps balances in mapping slot 9; see src/chain/rehearsal.ts. */
const USDC_BALANCE_SLOT = 9n;

/** Mint or burn USDC on an anvil fork by writing its balance slot: debit/credit callbacks for {@link FakeBridge}. */
export function forkUsdc(test: TestClient, client: PublicClient, usdc: Address) {
  const slot = (owner: Address) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [owner, USDC_BALANCE_SLOT]));
  const balance = (owner: Address) => client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  const set = (owner: Address, value: bigint) => test.setStorageAt({ address: usdc, index: slot(owner), value: toHex(value, { size: 32 }) });
  return {
    balance,
    async mint(owner: Address, amount: bigint) {
      await set(owner, (await balance(owner)) + amount);
    },
    async burn(owner: Address, amount: bigint) {
      const b = await balance(owner);
      if (b < amount) throw new Error(`fake bridge: ${owner} holds ${b} USDC base units, cannot send ${amount}`);
      await set(owner, b - amount);
    },
  };
}
