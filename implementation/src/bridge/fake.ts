import { encodeAbiParameters, erc20Abi, keccak256, toHex, type Address, type PublicClient, type TestClient } from "viem";
import { Journal } from "../state/journal.ts";
import type { EvmChain } from "./addresses.ts";
import { BRIDGE_KIND, once, resumeAll, transferFromJournal, type Bridge, type BridgeQuote, type Direction, type Transfer } from "./types.ts";

export interface FakeBridgeOptions {
  journal: Journal;
  /** The EVM chain it stands in for. */
  chain: EvmChain;
  /** Delivery delay after send. */
  delayMs: number;
  /** Flat fee in USDC base units, taken from what arrives. */
  fee?: bigint;
  /** Recipient per direction (the HyperCore account / the EVM wallet), recorded on each transfer. */
  recipients: Record<Direction, Address>;
  /** Take the amount on the source when sent: e.g. burn USDC from the fork wallet, or debit the paper account. */
  debit?: (t: Transfer) => Promise<void>;
  /** Hand over amount − fee on arrival: e.g. credit the paper Hyperliquid account, or mint USDC on the fork. */
  credit: (t: Transfer, amount: bigint) => Promise<void>;
  now?: () => number;
}

/**
 * Bridge stand-in for forks and paper trading: same interface and journal as the real one, delivering after a
 * fixed delay through callbacks. Delivery happens when status()/resume() sees the delay has passed, so a test
 * controls time by when it asks (or by `now`). A crash between debit and the "sent" record is resolved as
 * failed (the debit is not undone), and one between credit and "arrived" credits again: fine for tests only.
 */
export class FakeBridge implements Bridge {
  private readonly now: () => number;
  /** As in the real bridge: status() leaves a transfer alone while send() runs, and concurrent checks act once. */
  private readonly active = new Set<string>();
  private readonly running = new Map<string, Promise<Transfer>>();

  constructor(private readonly o: FakeBridgeOptions) {
    this.now = o.now ?? Date.now;
  }

  async quote(amount: bigint, direction: Direction): Promise<BridgeQuote> {
    if (amount <= 0n) throw new Error("bridge: amount must be positive");
    const fee = this.o.fee ?? 0n;
    return {
      route: "fake",
      chain: this.o.chain,
      direction,
      amount,
      fee,
      etaSeconds: this.o.delayMs / 1000,
      quotedAt: this.now(),
    };
  }

  async send(q: BridgeQuote): Promise<Transfer> {
    if (q.route !== "fake") throw new Error(`the fake bridge cannot send a ${q.route} quote`);
    const id = Journal.newId(BRIDGE_KIND);
    const j = this.o.journal;
    this.active.add(id);
    try {
      j.append(id, BRIDGE_KIND, "intent", { route: "fake", chain: this.o.chain, direction: q.direction, amount: q.amount, fee: q.fee, recipient: this.o.recipients[q.direction] });
      await this.o.debit?.(transferFromJournal(j.action(id)!));
      j.append(id, BRIDGE_KIND, "sent", { dueAt: this.now() + this.o.delayMs });
    } finally {
      this.active.delete(id);
    }
    return transferFromJournal(j.action(id)!);
  }

  async status(id: string): Promise<Transfer> {
    const a = this.o.journal.action(id);
    if (!a || a.kind !== BRIDGE_KIND) throw new Error(`no bridge transfer ${id} in the journal`);
    if (a.data.route !== "fake" || a.data.chain !== this.o.chain) throw new Error(`transfer ${id} belongs to another bridge (${a.data.route} ${a.data.chain})`);
    if (a.done || this.active.has(id)) return transferFromJournal(a);
    return once(this.running, id, () => this.deliver(id));
  }

  private async deliver(id: string): Promise<Transfer> {
    const j = this.o.journal;
    const a = j.action(id)!;
    if (a.step === "intent") {
      j.end(id, BRIDGE_KIND, "failed", { note: "stopped before the fake send completed" });
    } else if (this.now() >= Number(a.data.dueAt)) {
      const t = transferFromJournal(a);
      await this.o.credit(t, t.amount - t.fee);
      j.end(id, BRIDGE_KIND, "arrived", {});
    }
    return transferFromJournal(j.action(id)!);
  }

  inFlight(): Transfer[] {
    return this.o.journal
      .open(BRIDGE_KIND)
      .map(transferFromJournal)
      .filter((t) => t.route === "fake" && t.chain === this.o.chain);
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
