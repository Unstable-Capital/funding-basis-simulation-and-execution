import { isAddressEqual, parseTransaction, recoverTransactionAddress, type Address, type Hex, type PublicClient, type TransactionSerialized } from "viem";
import type { BridgeNetwork, EvmChain } from "../bridge/addresses.ts";
import { BRIDGE_KIND, transferOf } from "../bridge/types.ts";
import { EPISODE_KIND, parseEpisodeStep } from "../engine/types.ts";
import type { Journal } from "../state/journal.ts";

/** A signed transaction of the account, as the journal holds it (before or after its broadcast). */
export interface JournaledTx {
  nonce: number;
  hash: Hex;
  raw: Hex;
  /** "txlane": an episode intent; "bridge": a transfer's approval, burn, deposit, mint or cancel. */
  source: "txlane" | "bridge";
  /** The episode step (`<episode>:<step>`) or the bridge transfer id it belongs to. */
  ref: string;
  /** A TxLane key's deadline (epoch ms). */
  deadline?: number;
  /** A TxLane cancel: the hash of the transaction it cancels. */
  cancelOf?: Hex;
}

export interface NonceAllocatorOptions {
  /** Answers the pending nonce. */
  client: PublicClient;
  account: Address;
  /** The process's one writer, shared by the engine (TxLane's keys) and the bridge. */
  journal: Journal;
  /** The real bridge whose transactions this account signs (its EVM chain and network): only its transfers count. */
  bridge: { chain: EvmChain; network: BridgeNetwork };
}

/**
 * The one nonce source of an account (SERVICE-PLAN decision 5, keys table): TxLane and the bridge both take their
 * nonces here. next = max(the RPC's pending nonce, the highest nonce journaled by TxLane or the bridge + 1, counting
 * only transactions this account signed for this chain), so a transaction journaled but never broadcast (a crash
 * between the two), or broadcast to a node that lost it, keeps its nonce: its owner rebroadcasts or cancels it on
 * resume, and nothing else is ever signed at it.
 *
 * Allocation is serialized in-process per journal and account (every allocator on the same Journal shares one lock):
 * `withNonce` holds it while the caller signs and journals, so two senders never sign at one nonce.
 */
export class NonceAllocator {
  /** Whether each journaled transaction (by hash) was signed by this account for this chain: its bytes never change. */
  private readonly ours = new Map<Hex, boolean>();
  private chainId?: number;

  constructor(readonly o: NonceAllocatorOptions) {}

  get account(): Address {
    return this.o.account;
  }

  get journal(): Journal {
    return this.o.journal;
  }

  /**
   * Every signed transaction of this account on the client's chain in the journal, oldest first: TxLane's keys, then
   * the bridge's. Another signer's (a rotated key) or another chain's (a market moved) would put a nonce gap ahead of
   * every new transaction.
   */
  async journaled(): Promise<JournaledTx[]> {
    const all = [...txlaneTxs(this.o.journal), ...bridgeTransactions(this.o.journal, this.o.bridge)];
    const unknown = all.filter((t) => !this.ours.has(t.hash));
    if (unknown.length > 0) {
      this.chainId ??= await this.o.client.getChainId();
      for (const t of unknown) this.ours.set(t.hash, await signedBy(t.raw, this.chainId, this.o.account));
    }
    return all.filter((t) => this.ours.get(t.hash));
  }

  /** The journaled transactions at `nonce`: the candidates for what took it. */
  async at(nonce: number): Promise<JournaledTx[]> {
    return (await this.journaled()).filter((t) => t.nonce === nonce);
  }

  /** The highest journaled nonce, or −1. */
  async highestJournaled(): Promise<number> {
    return (await this.journaled()).reduce((m, t) => Math.max(m, t.nonce), -1);
  }

  /** max(pending, highest journaled + 1, min). Not reserved: sign at it only inside {@link withNonce}. */
  async next(min = 0): Promise<number> {
    const pending = await this.o.client.getTransactionCount({ address: this.o.account, blockTag: "pending" });
    return Math.max(pending, (await this.highestJournaled()) + 1, min);
  }

  /**
   * Run `use` with the next nonce (at least `min`), holding the in-process lock until it settles. `use` must journal
   * its signed transaction at that nonce before it resolves (or sign nothing): the journal is what keeps the nonce
   * taken once the lock is released.
   */
  withNonce<T>(use: (nonce: number) => Promise<T>, { min = 0 }: { min?: number } = {}): Promise<T> {
    return serialized(this.o.journal, this.o.account, async () => use(await this.next(min)));
  }
}

/** One promise chain per journal and account: the in-process lock. */
const locks = new WeakMap<Journal, Map<string, Promise<unknown>>>();

function serialized<T>(journal: Journal, account: Address, f: () => Promise<T>): Promise<T> {
  let byAccount = locks.get(journal);
  if (!byAccount) locks.set(journal, (byAccount = new Map()));
  const key = account.toLowerCase();
  const run = (byAccount.get(key) ?? Promise.resolve()).then(() => f());
  // The next caller waits for this one to settle, whatever its outcome.
  byAccount.set(key, run.catch(() => undefined));
  return run;
}

/** Whether `raw` is a transaction signed by `account` for `chainId` (bytes that do not parse never went out). */
async function signedBy(raw: Hex, chainId: number, account: Address): Promise<boolean> {
  try {
    if (parseTransaction(raw).chainId !== chainId) return false;
    return isAddressEqual(await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized }), account);
  } catch {
    return false;
  }
}

const isTx = (v: unknown): v is { nonce: number; hash: Hex; raw: Hex } =>
  typeof v === "object" && v !== null && Number.isInteger((v as { nonce?: unknown }).nonce) && typeof (v as { hash?: unknown }).hash === "string" && typeof (v as { raw?: unknown }).raw === "string";

/** TxLane's transactions: the `baseTx` keys of episode intents (`step:<i>:intent`). */
function txlaneTxs(journal: Journal): JournaledTx[] {
  const out: JournaledTx[] = [];
  for (const a of journal.actions(EPISODE_KIND)) {
    for (const e of a.steps) {
      const name = parseEpisodeStep(e.step);
      if (name?.phase !== "intent") continue;
      const key = (e.data as { key?: { kind?: unknown; deadline?: number; cancelOf?: Hex } }).key;
      if (key?.kind !== "baseTx" || !isTx(key)) continue;
      out.push({ nonce: key.nonce, hash: key.hash, raw: key.raw, source: "txlane", ref: `${a.id}:${name.index}`, deadline: key.deadline, ...(key.cancelOf ? { cancelOf: key.cancelOf } : {}) });
    }
  }
  return out;
}

/** Bridge transactions on this chain/network; raw signatures are checked by NonceAllocator.journaled(). */
export function bridgeTransactions(journal: Journal, bridge: NonceAllocatorOptions["bridge"]): JournaledTx[] {
  const out = new Map<Hex, JournaledTx>();
  for (const a of journal.actions(BRIDGE_KIND)) {
    if (!transferOf(a, bridge.chain, bridge.network)) continue;
    for (const e of a.steps) {
      for (const field of ["approvalTx", "tx", "mintTx", "txLaneKey"] as const) {
        const tx = e.data[field];
        if (!isTx(tx)) continue;
        const extra = tx as typeof tx & { deadline?: number; cancelOf?: Hex };
        out.set(tx.hash, {
          nonce: tx.nonce, hash: tx.hash, raw: tx.raw, source: "bridge", ref: a.id,
          ...(extra.deadline !== undefined && { deadline: extra.deadline }),
          ...(extra.cancelOf && { cancelOf: extra.cancelOf }),
        });
      }
    }
  }
  return [...out.values()];
}
