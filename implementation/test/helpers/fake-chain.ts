import { custom, keccak256, numberToHex, parseTransaction, recoverTransactionAddress, type Address, type Hex } from "viem";

/** A transaction in the pool or mined, as the fake chain keeps it. */
export interface FakeChainTx {
  hash: Hex;
  raw: Hex;
  from: Address;
  to: Address | null;
  data: Hex;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  gas: bigint;
}

interface Mined {
  tx: FakeChainTx;
  block: bigint;
  status: "success" | "reverted";
  effectiveGasPrice: bigint;
}

export interface FakeChainOptions {
  chainId?: number;
  /**
   * The base fee every block reports (eth_getBlockByNumber). A block mined with mine({ baseFee }) includes only what
   * pays that one instead (a spike, for inclusion only: blocks still report this).
   */
  baseFee?: bigint;
  /** What eth_maxPriorityFeePerGas answers. */
  tip?: bigint;
  /** Mine a block after every accepted transaction. */
  automine?: boolean;
  /** Estimating gas for such a call fails as a revert (a refused simulation). */
  refuses?: (call: { to?: Address; data?: Hex }) => boolean;
  /** Such a mined transaction reverts. */
  reverts?: (tx: FakeChainTx) => boolean;
  /** Such a broadcast is lost before the node takes it (a network error). */
  loses?: (tx: FakeChainTx) => boolean;
  /** An address's ETH (eth_getBalance), wei; default 1 ETH. */
  balance?: (address: Address) => bigint;
}

const rpcError = (message: string, code = -32000) => Object.assign(new Error(message), { code });
const hex = (n: bigint | number) => numberToHex(n);

/**
 * An in-memory EVM chain answering the JSON-RPC calls TxLane, the nonce allocator and the bridge make, through a
 * viem custom transport: a mempool with one transaction per sender and nonce (a replacement must raise both fees by
 * 10%, like geth), blocks mined on demand at a set base fee (a transaction under it waits in the pool), receipts and
 * historical nonces. `broadcasts` keeps every raw transaction offered, accepted or not.
 */
export class FakeChain {
  readonly chainId: number;
  baseFee: bigint;
  tip: bigint;
  automine: boolean;
  head = 100n;
  readonly pool = new Map<string, FakeChainTx>();
  readonly mined = new Map<Hex, Mined>();
  readonly broadcasts: Hex[] = [];
  /** Every JSON-RPC method called, in order. */
  readonly calls: string[] = [];
  /** Called with each offered transaction before the pool decides (e.g. to check what was journaled by then). */
  onBroadcast?: (tx: FakeChainTx) => void;
  /** Runs before each JSON-RPC call is answered: it may move the chain, hold the call, or throw (a failed call). */
  onRequest?: (method: string, params: unknown[]) => void | Promise<void>;

  constructor(private readonly o: FakeChainOptions = {}) {
    this.chainId = o.chainId ?? 8453;
    this.baseFee = o.baseFee ?? 5_000_000n;
    this.tip = o.tip ?? 1_000_000n;
    this.automine = o.automine ?? false;
  }

  /** viem transport over this chain. */
  transport() {
    return custom({ request: ({ method, params }) => this.request(method, params as unknown[]) }, { retryCount: 0 });
  }

  /** The sender's nonce after block `block` (default: the head). */
  nonceAt(address: Address, block = this.head): number {
    let n = 0;
    for (const m of this.mined.values()) if (m.tx.from.toLowerCase() === address.toLowerCase() && m.block <= block) n++;
    return n;
  }

  pendingNonce(address: Address): number {
    let n = this.nonceAt(address);
    while (this.pool.has(this.slot(address, n))) n++;
    return n;
  }

  /** The mined transactions of `address` at `nonce` (never more than one). */
  minedAt(address: Address, nonce: number): FakeChainTx[] {
    return [...this.mined.values()].filter((m) => m.tx.from.toLowerCase() === address.toLowerCase() && m.tx.nonce === nonce).map((m) => m.tx);
  }

  inPool(hash: Hex): boolean {
    return [...this.pool.values()].some((t) => t.hash === hash);
  }

  /** anvil_dropTransaction. */
  drop(hash: Hex): void {
    for (const [k, t] of this.pool) if (t.hash === hash) this.pool.delete(k);
  }

  /** Mine one block: each sender's transactions in nonce order while they pay the block's base fee. */
  mine({ baseFee }: { baseFee?: bigint } = {}): FakeChainTx[] {
    const fee = baseFee ?? this.baseFee;
    const block = this.head + 1n;
    const included: FakeChainTx[] = [];
    const senders = new Set([...this.pool.values()].map((t) => t.from.toLowerCase() as Address));
    for (const sender of senders) {
      for (let n = this.nonceAt(sender); ; n++) {
        const tx = this.pool.get(this.slot(sender, n));
        if (!tx || tx.maxFeePerGas < fee) break;
        const tip = tx.maxFeePerGas - fee < tx.maxPriorityFeePerGas ? tx.maxFeePerGas - fee : tx.maxPriorityFeePerGas;
        this.mined.set(tx.hash, { tx, block, status: this.o.reverts?.(tx) ? "reverted" : "success", effectiveGasPrice: fee + tip });
        this.pool.delete(this.slot(sender, n));
        included.push(tx);
      }
    }
    this.head = block;
    // Transactions at nonces now used can never be mined.
    for (const [k, t] of this.pool) if (t.nonce < this.nonceAt(t.from)) this.pool.delete(k);
    return included;
  }

  private slot(address: Address, nonce: number) {
    return `${address.toLowerCase()}:${nonce}`;
  }

  private async accept(raw: Hex): Promise<Hex> {
    const p = parseTransaction(raw);
    const tx: FakeChainTx = {
      hash: keccak256(raw),
      raw,
      from: await recoverTransactionAddress({ serializedTransaction: raw as never }),
      to: p.to ?? null,
      data: p.data ?? "0x",
      nonce: p.nonce!,
      maxFeePerGas: p.maxFeePerGas ?? p.gasPrice ?? 0n,
      maxPriorityFeePerGas: p.maxPriorityFeePerGas ?? p.gasPrice ?? 0n,
      gas: p.gas ?? 0n,
    };
    this.broadcasts.push(raw);
    this.onBroadcast?.(tx);
    if (p.chainId !== this.chainId) throw rpcError(`invalid chain id ${p.chainId}`);
    if (this.o.loses?.(tx)) throw new Error("socket hang up");
    if (this.mined.has(tx.hash) || tx.nonce < this.nonceAt(tx.from)) throw rpcError("nonce too low");
    const existing = this.pool.get(this.slot(tx.from, tx.nonce));
    if (existing?.hash === tx.hash) throw rpcError("already known");
    if (existing && !(tx.maxFeePerGas * 10n >= existing.maxFeePerGas * 11n && tx.maxPriorityFeePerGas * 10n >= existing.maxPriorityFeePerGas * 11n)) {
      throw rpcError("replacement transaction underpriced");
    }
    this.pool.set(this.slot(tx.from, tx.nonce), tx);
    if (this.automine) this.mine();
    return tx.hash;
  }

  private block(number: bigint) {
    return {
      number: hex(number),
      hash: keccak256(numberToHex(number, { size: 32 })),
      parentHash: keccak256(numberToHex(number - 1n, { size: 32 })),
      timestamp: hex(1_700_000_000n + number * 2n),
      baseFeePerGas: hex(this.baseFee),
      gasLimit: hex(30_000_000n),
      gasUsed: "0x0",
      miner: "0x0000000000000000000000000000000000000000",
      extraData: "0x",
      logsBloom: `0x${"00".repeat(256)}`,
      transactions: [],
      uncles: [],
      nonce: "0x0000000000000000",
      difficulty: "0x0",
      size: "0x0",
    };
  }

  private receipt(m: Mined) {
    return {
      transactionHash: m.tx.hash,
      transactionIndex: "0x0",
      blockHash: keccak256(numberToHex(m.block, { size: 32 })),
      blockNumber: hex(m.block),
      from: m.tx.from,
      to: m.tx.to,
      cumulativeGasUsed: hex(21_000n),
      gasUsed: hex(21_000n),
      effectiveGasPrice: hex(m.effectiveGasPrice),
      contractAddress: null,
      logs: [],
      logsBloom: `0x${"00".repeat(256)}`,
      status: m.status === "success" ? "0x1" : "0x0",
      type: "0x2",
    };
  }

  async request(method: string, params: unknown[] = []): Promise<unknown> {
    this.calls.push(method);
    await this.onRequest?.(method, params);
    switch (method) {
      case "eth_chainId":
        return hex(this.chainId);
      case "eth_blockNumber":
        return hex(this.head);
      case "eth_getBlockByNumber": {
        const tag = params[0] as string;
        return this.block(tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized" ? this.head : BigInt(tag));
      }
      case "eth_maxPriorityFeePerGas":
        return hex(this.tip);
      case "eth_estimateGas": {
        const call = params[0] as { to?: Address; data?: Hex };
        if (this.o.refuses?.(call)) throw rpcError("execution reverted: refused by the fake chain", 3);
        return hex(call.data && call.data !== "0x" ? 50_000n : 21_000n);
      }
      case "eth_call":
        // Allowances (the bridge's approval check): unlimited.
        return `0x${"ff".repeat(32)}`;
      case "eth_getTransactionCount": {
        const [address, tag] = params as [Address, string];
        if (tag === "pending") return hex(this.pendingNonce(address));
        return hex(this.nonceAt(address, tag === "latest" || tag === "safe" || tag === "finalized" ? this.head : BigInt(tag)));
      }
      case "eth_getBalance":
        return hex(this.o.balance?.(params[0] as Address) ?? 10n ** 18n);
      case "eth_getTransactionReceipt": {
        const m = this.mined.get(params[0] as Hex);
        return m ? this.receipt(m) : null;
      }
      case "eth_sendRawTransaction":
        return this.accept(params[0] as Hex);
      default:
        throw rpcError(`fake chain: ${method} is not supported`, -32601);
    }
  }
}
