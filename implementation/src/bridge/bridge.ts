import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { ApiRequestError } from "@nktkas/hyperliquid/api/exchange";
import {
  createPublicClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  http,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  TransactionNotFoundError,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from "viem";
import { NonceAllocator } from "../chain/nonce.ts";
import { PinnedReader, type ReadFloor } from "../chain/rpc.ts";
import { baseFees, lookupNonce, TxLane, type BaseTxKey, type KeyContext } from "../chain/txlane.ts";
import { EXECUTION, checkSettlementMode, type SettlementMode } from "../engine/types.ts";
import type { Logger } from "../log/logger.ts";
import { receiptTelemetry, submissionTelemetry } from "../log/telemetry.ts";
import { prepareApproval } from "../markets/approval.ts";
import type { Call } from "../markets/types.ts";
import { classifyRefusal, fenceResult } from "../perp/keyed.ts";
import { nextHlNonce } from "../perp/nonce.ts";
import { Journal } from "../state/journal.ts";
import { checkAcrossDeposit, fetchAcrossQuote, fetchAcrossStatus, spokePoolAbi, validateAcrossQuote, type AcrossStatus } from "./across.ts";
import { bridgeAddresses, type BridgeAddresses, type BridgeNetwork, type EvmChain } from "./addresses.ts";
import {
  burnToHyperCoreCall,
  cctpFee,
  checkBurnCall,
  checkHyperCoreBurnMessage,
  checkWithdrawalMessage,
  createIris,
  decodeMessage,
  FINALITY,
  isAttested,
  messageTransmitterV2Abi,
  type Iris,
  type Speed,
} from "./cctp.ts";
import { feeCap, type BridgeConfig, type BridgeEnv } from "./config.ts";
import { checkOwnKey, coreDepositRouteAbi, findWithdrawalBurn, SELF_MINT_HOOK, sendWithdrawal, withdrawalInLedger } from "./hypercore.ts";
import { BRIDGE_KIND, errorLine, isStandIn, journaledTransfers, resumeAll, transferFromJournal, TransferInFlightError, transferOf, type Bridge, type BridgeQuote, type Direction, type Transfer } from "./types.ts";
import { sleep } from "../time.ts";
import type { RawSender } from "../chain/admitted-send.ts";
import { submissionDenial } from "../exec/admission.ts";

export interface HyperCoreBridgeDeps {
  network: BridgeNetwork;
  /** The EVM side: Base (the cbBTC/USDC market) or Ethereum. */
  chain: EvmChain;
  config: BridgeConfig;
  /** The process's one writable journal. */
  journal: Journal;
  /**
   * That chain (mainnet or testnet, or an anvil fork of it): `account` is the strategy wallet, `wallet` its signer.
   * Transactions are signed before they are broadcast, so the signer must sign locally (a private-key account).
   */
  evm: {
    client: PublicClient;
    account: Address;
    wallet?: WalletClient<Transport, Chain, Account>;
    /** Optional finite-run sender shared by source, approval, mint, replay and cancellation paths. */
    sendRaw?: RawSender;
    gasMultiplier?: number;
    nonces?: NonceAllocator;
    /**
     * Where a journaled transaction's nonce and receipt are read together, on one endpoint (as TxLane does): behind a
     * fallback client the receipt could come from a node behind the one that counted the nonce. Default: `client`.
     */
    reader?: PinnedReader;
    /** The chain's read-your-writes floor (chain/rpc.ts), raised by a receipt `reader` finds (as TxLane does). */
    floor?: ReadFloor;
  };
  /** Pauses between re-reads of a transaction's nonce and receipt; default real time. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for EVM transaction deadlines; default wall time. */
  now?: () => number;
  /** On the bridge's network. `exchange` must sign with the account's own key: withdrawals cannot be signed by an API wallet. */
  hyperliquid: { info: InfoClient; account: Address; exchange?: ExchangeClient };
  /** Read-only HyperEVM client; defaults to config.hyperEvmRpcUrl or the network's public RPC. */
  hyperEvm?: PublicClient;
  env?: BridgeEnv;
  log?: Logger;
  /** External APIs, replaceable in tests. */
  apis?: {
    iris?: Iris;
    acrossQuote?: (p: { inputToken: Address; amount: bigint; depositor: Address; recipient: Address }) => Promise<unknown>;
    acrossStatus?: (depositId: string) => Promise<AcrossStatus | null>;
  };
}

/** A quote older than this is refused by send(); Across deposits are re-quoted after a minute. */
const QUOTE_MAX_AGE_MS = 5 * 60_000;
const ACROSS_REQUOTE_MS = 60_000;
/** A HyperCore withdrawal neither in the ledger nor burned on HyperEVM this long after its nonce never happened. */
const WITHDRAWAL_GIVE_UP_MS = 15 * 60_000;
/** HyperEVM blocks (~1 s each) searched for a withdrawal's burn before asking for a manual check. */
const BURN_SCAN_BLOCKS = 3600n;
/** How long a transfer may wait at one step before asking for a manual check (an Across refund follows a 2 h fill deadline). */
const ALERT_AFTER_MS = { tx: 15 * 60_000, attestation: 60 * 60_000, mint: 30 * 60_000, across: 8 * 60 * 60_000 };
const MANUAL = "CHECK MANUALLY";
/** How long the RPC may take to show a mined approval before the burn or deposit is given up (nothing sent). */
const APPROVAL_VISIBLE = { polls: 5, everyMs: 2_000 };
/**
 * How long send() waits for a receipt (the approval's, the burn's, a self-mint's) before handing over: the engine's
 * tick waits for bridgeOnce, and an emergency must not wait for a transfer (principle 7). An unresolved approval,
 * burn or mint is followed by status(); a stopped approval must settle before a fresh quote can be sent.
 */
export const BRIDGE_RECEIPT_WAIT_MS = 20_000;
/** How long a forwarded mint, its nonce used, waits for Iris to report the forwarder's transaction. */
const FORWARD_TX_WAIT_MS = 3 * 60_000;
const FORWARD_TX_NOTE = "minted; waiting for Iris to report the mint transaction";

const usdc = (x: bigint) => `${formatUnits(x, 6)} USDC`;

/** An EVM transaction signed at a pinned nonce: journaled before it is broadcast, then looked up by hash. */
interface SignedTx {
  nonce: number;
  hash: Hex;
  raw: Hex;
  /** Absent in older journals; recovered from the write-ahead entry's time. */
  deadline?: number;
}

/**
 * The real bridge between the strategy's wallet on an EVM chain (Base or Ethereum; Base Sepolia or Sepolia on
 * testnet) and its HyperCore perps balance: CCTP fast/standard or Across to HyperCore, CCTP back. See types.ts
 * for the interface and addresses.ts for every pinned address.
 *
 * Journal steps per transfer: intent → [approving (signed approvals)] → sending (signed EVM tx or HL nonce)
 * → sent (source tx / deposit id) → [burned (withdrawals: the burn on HyperEVM)] → attested (CCTP nonce) →
 * [minting (the signed self-mint) | minted (Circle's forwarder used the nonce; its transaction awaited from Iris)]
 * → arrived; or failed. Each status() call reconciles from the last step against chain or API state. A message
 * that fails its checks holds the transfer, in flight, with a CHECK MANUALLY note.
 */
export class HyperCoreBridge implements Bridge {
  readonly addresses: BridgeAddresses;
  private readonly hyperEvm: PublicClient;
  private readonly iris: Iris;
  /** This bridge's transfers (real routes on its network and EVM chain): status() leaves one send() is writing alone, and concurrent checks act once. */
  private readonly transfers: ReturnType<typeof journaledTransfers>;
  private readonly checked = { evm: false, hyperEvm: false };
  /** Next HyperEVM block to scan for each withdrawal's burn (in memory: a restart rescans from the journaled start). */
  private readonly burnScan = new Map<string, bigint>();
  /** The account's one nonce allocator, shared with TxLane (chain/nonce.ts): every transaction the bridge signs takes its nonce here. */
  private readonly nonces: NonceAllocator;
  private readonly evmReader: PinnedReader;
  private readonly evmLane?: TxLane;

  constructor(private readonly d: HyperCoreBridgeDeps) {
    this.addresses = bridgeAddresses(d.network, d.chain);
    // A testnet bridge handed a mainnet exchange client would sign a real withdrawal.
    for (const [name, client] of [["info", d.hyperliquid.info], ["exchange", d.hyperliquid.exchange]] as const) {
      const testnet = client?.config_.transport.isTestnet;
      if (client && testnet !== (d.network === "testnet")) throw new Error(`bridge: the Hyperliquid ${name} client is on ${testnet ? "testnet" : "mainnet"}, not ${d.network}`);
    }
    const signer = d.evm.wallet?.account;
    if (signer && !isAddressEqual(signer.address, d.evm.account)) throw new Error(`bridge: the ${d.chain} signer ${signer.address} is not the account ${d.evm.account}`);
    // Each transaction is signed and journaled before it is broadcast, which a node-held (or impersonated) account cannot do.
    if (signer && signer.type !== "local") throw new Error(`bridge: the ${d.chain} signer must be a local (private-key) account, not ${signer.type}`);
    const signerChain = d.evm.wallet?.chain?.id;
    if (d.evm.wallet && signerChain !== this.addresses.evm.chainId) throw new Error(`bridge: the ${d.chain} signer is on chain ${signerChain ?? "unknown"}, expected ${this.addresses.evm.chainId}`);
    this.nonces = d.evm.nonces ?? new NonceAllocator({ client: d.evm.client, account: d.evm.account, journal: d.journal, bridge: { chain: d.chain, network: d.network } });
    if (!isAddressEqual(this.nonces.account, d.evm.account) || this.nonces.journal !== d.journal) throw new Error("bridge: the nonce allocator belongs to another account or journal");
    this.evmReader = d.evm.reader ?? new PinnedReader([{ name: d.chain, client: d.evm.client }], { waitMs: 0 });
    if (d.evm.wallet) this.evmLane = new TxLane({
      client: d.evm.client, wallet: d.evm.wallet, nonces: this.nonces, reader: this.evmReader,
      sendRaw: d.evm.sendRaw,
      gasMultiplier: d.evm.gasMultiplier, floor: d.evm.floor, sleep: d.sleep, now: d.now, log: d.log,
    });
    this.transfers = journaledTransfers(d.journal, (a) => transferOf(a, d.chain, d.network));
    this.hyperEvm = d.hyperEvm ?? (createPublicClient({ transport: http(d.config.hyperEvmRpcUrl ?? this.addresses.hyperEvm.rpcUrl, { timeout: 15_000 }) }) as PublicClient);
    this.iris = d.apis?.iris ?? createIris(this.addresses.iris);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Quote
  // ---------------------------------------------------------------------------------------------------------

  private minimum(purpose?: "rebalance"): bigint {
    const c = this.d.config;
    const usd = purpose === "rebalance" ? c.minRebalanceTransferUsd ?? c.minTransferUsd : c.minTransferUsd;
    return BigInt(Math.max(1, Math.ceil(usd * 1e6 - 1e-9)));
  }

  /** Verify the existing hedge recipient or fetch the live withdrawal fee at one HyperEVM block. */
  private async smallRouteFee(direction: Direction): Promise<bigint> {
    await this.checkHyperEvmChain();
    const address = this.addresses.hyperEvm.coreDepositWallet;
    const blockNumber = await this.hyperEvm.getBlockNumber();
    const read = { address, abi: coreDepositRouteAbi, blockNumber } as const;
    if (await this.hyperEvm.readContract({ ...read, functionName: "paused" })) throw new Error("bridge: HyperEVM CoreDepositWallet is paused");
    if (direction === "fromHyperCore") {
      return this.hyperEvm.readContract({ ...read, functionName: "calculateCrossChainWithdrawalFee",
        args: [this.d.config.withdrawMint === "forwarded", this.addresses.evm.domain] });
    }
    // An ordinary rebalance credits the existing hedge account. A new account has separate activation fees.
    const [disabled, perps, user] = await Promise.all([
      this.hyperEvm.readContract({ ...read, functionName: "isDexForwardingDisabled" }),
      this.hyperEvm.readContract({ ...read, functionName: "enabledDestinationDexes", args: [0] }),
      this.hyperEvm.call({ to: "0x0000000000000000000000000000000000000810", blockNumber,
        data: encodeAbiParameters([{ type: "address" }], [this.d.hyperliquid.account]) }),
    ]);
    if (disabled || !perps) throw new Error("bridge: HyperCore perps forwarding is disabled");
    if (!user.data || !decodeAbiParameters([{ type: "bool" }], user.data)[0]) throw new Error("bridge: small rebalance deposit needs an active HyperCore hedge account");
    return 0n;
  }

  async quote(amount: bigint, direction: Direction, purpose?: "rebalance"): Promise<BridgeQuote> {
    const min = this.minimum(purpose);
    if (amount < min) throw new Error(`bridge: ${usdc(amount)} is below the minimum transfer of ${usdc(min)}`);
    const q = direction === "toHyperCore" ? await this.quoteToHyperCore(amount) : await this.quoteFromHyperCore(amount);
    if (amount < this.minimum() && q.route !== "across") {
      const fee = await this.smallRouteFee(direction);
      if (fee > q.fee) q.fee = fee;
    }
    if (q.fee >= amount) throw new Error("bridge: transfer must exceed the route fee");
    const cap = feeCap(this.d.config, amount);
    if (q.fee > cap) throw new Error(`bridge: ${q.route} fee up to ${usdc(q.fee)} for ${usdc(amount)} is above the cap of ${usdc(cap)}`);
    return purpose ? { ...q, purpose } : q;
  }

  private async quoteToHyperCore(amount: bigint): Promise<BridgeQuote> {
    const a = this.addresses;
    const base = { chain: this.d.chain, direction: "toHyperCore" as const, amount, quotedAt: Date.now() };
    if (this.d.config.mode === "across") {
      const p = { inputToken: a.evm.usdc, amount, depositor: this.d.evm.account, recipient: this.d.hyperliquid.account };
      const raw = await (this.d.apis?.acrossQuote ?? ((x) => fetchAcrossQuote(a, x, { apiKey: this.d.env?.ACROSS_API_KEY, integratorId: this.d.env?.ACROSS_INTEGRATOR_ID })))(p);
      const across = validateAcrossQuote(a, raw, { ...p, maxFee: feeCap(this.d.config, amount) });
      return { ...base, route: "across", fee: across.fee, etaSeconds: across.expectedFillSeconds, across };
    }
    const speed: Speed = this.d.config.mode === "cctp-fast" ? "fast" : "standard";
    const fees = await this.iris.fees(a.evm.domain, a.hyperEvm.domain, { forward: true, hyperCoreDeposit: true });
    // Attestation in seconds (fast) or after Ethereum finality, ~15–19 min (standard, also for Base, an L2), then
    // the forwarder's HyperEVM transaction. The fee is the burn's maxFee.
    return { ...base, route: this.d.config.mode, fee: cctpFee(amount, fees, FINALITY[speed], true).maxFee, etaSeconds: speed === "fast" ? 60 : 20 * 60 };
  }

  private async quoteFromHyperCore(amount: bigint): Promise<BridgeQuote> {
    const a = this.addresses;
    // The CoreDepositWallet sets the burn's maxFee itself: Circle's fixed service fee (1.20 USDC to Ethereum,
    // 0.20 to other chains, docs: concepts/forwarding-service). Iris's forwarding fee estimate is used when higher.
    // Self-minting pays the EVM chain's gas in ETH instead. Hyperliquid also takes HL_WITHDRAW_FEE_USD on top.
    let fee = 0n;
    if (this.d.config.withdrawMint === "forwarded") {
      const fees = await this.iris.fees(a.hyperEvm.domain, a.evm.domain, { forward: true });
      const service = a.evm.key === "ethereum" ? 1_200_000n : 200_000n;
      const estimate = cctpFee(amount, fees, FINALITY.standard, true).maxFee;
      fee = estimate > service ? estimate : service;
    }
    // HyperEVM burns attest in ~5 s; the forwarded mint followed ~20 s later on testnet.
    return { route: "cctp-withdraw", chain: this.d.chain, direction: "fromHyperCore", amount, fee, etaSeconds: 60, quotedAt: Date.now() };
  }

  // ---------------------------------------------------------------------------------------------------------
  // Send
  // ---------------------------------------------------------------------------------------------------------

  /**
   * See {@link Bridge.send}. Refused while another transfer of this bridge has not left its source yet: a caller
   * retrying after an error must not bridge the same money twice.
   */
  async send(quote: BridgeQuote): Promise<Transfer> {
    if (isStandIn(quote.route)) throw new Error(`a ${quote.route} quote cannot be sent through the real bridge`);
    if (quote.chain !== this.d.chain) throw new Error(`bridge: a ${quote.chain} quote cannot be sent through the ${this.d.chain} bridge`);
    if (Date.now() - quote.quotedAt > QUOTE_MAX_AGE_MS) throw new Error("bridge: the quote is more than 5 minutes old; quote again");
    if (quote.amount < this.minimum(quote.purpose)) throw new Error("bridge: quoted amount below the configured minimum");
    if (quote.fee < 0n || quote.fee >= quote.amount) throw new Error("bridge: transfer must exceed the route fee");
    const cap = feeCap(this.d.config, quote.amount);
    if (quote.fee > cap) throw new Error(`bridge: a fee up to ${usdc(quote.fee)} is above the cap of ${usdc(cap)}`);
    const pending = this.inFlight().find((t) => t.status === "pending");
    if (pending) throw new Error(`bridge: transfer ${pending.id} has not left its source yet; follow it with status() before sending another`);
    // The SpokePool rejects stale quote timestamps and the relayer prices the fill now: refresh an old Across quote.
    const staleAcross = quote.route === "across" && Date.now() - quote.quotedAt > ACROSS_REQUOTE_MS;
    const q = staleAcross ? await this.quote(quote.amount, quote.direction, quote.purpose) : quote;
    if (q.amount < this.minimum()) {
      const expectedRoute = q.direction === "fromHyperCore" ? "cctp-withdraw" : this.d.config.mode;
      if (q.route !== expectedRoute) throw new Error("bridge: small rebalance quote uses a different route");
      if (q.route !== "across" && await this.smallRouteFee(q.direction) > q.fee) throw new Error("bridge: on-chain withdrawal fee exceeds quoted fee; quote again");
    }
    await this.checkEvmChain();
    if (q.direction === "fromHyperCore") await this.checkHyperEvmChain();
    const id = Journal.newId(BRIDGE_KIND);
    const fromHyperCore = q.direction === "fromHyperCore";
    const recipient = fromHyperCore ? this.d.evm.account : this.d.hyperliquid.account;
    await this.transfers.track(id, async () => {
      try {
        this.step(id, "intent", { network: this.d.network, route: q.route, chain: q.chain, direction: q.direction, amount: q.amount, fee: q.fee, recipient, ...(fromHyperCore ? { withdrawMint: this.d.config.withdrawMint } : {}) });
        if (fromHyperCore) await this.sendFromHyperCore(id, q);
        else await this.sendFromEvm(id, q);
      } catch (err) {
        const denied = submissionDenial(err); if (denied) throw denied;
        const a = this.d.journal.action(id);
        if (a && !a.done) {
          // A pending approval also owns its nonce: keep following it before allowing another transfer.
          const onlyConfirmedApproval = a.step === "approving" && a.data.approvalConfirmed === true;
          if (a.step !== "intent" && !onlyConfirmedApproval) throw new TransferInFlightError(this.transfer(id), err);
          this.fail(id, `nothing was bridged: ${errorLine(err)}`);
        }
        throw err;
      }
    });
    const t = this.transfer(id);
    if (t.status === "failed") throw new Error(`bridge transfer ${id} failed: ${t.note}`);
    return t;
  }

  private async sendFromEvm(id: string, q: BridgeQuote): Promise<void> {
    const a = this.addresses;
    const { client, wallet, account } = this.d.evm;
    if (!wallet) return this.fail(id, `no ${a.evm.name} signer (STRATEGY_PRIVATE_KEY)`);
    const call = this.sourceCall(q);
    const approvals = await prepareApproval(client, a.evm.usdc, account, call.to, q.amount, "USDC");
    const minNonce = approvals.length ? await this.approve(id, approvals, call.to, q.amount) : 0;
    // Write-ahead: the signed transaction itself, so a restart looks it up by hash (or broadcasts it again)
    // instead of sending another.
    const tx = await this.signCall(call, (signed) => this.step(id, "sending", { tx: signed }), minNonce);
    await this.broadcast(tx);
    // Not mined in time, or replaced at its nonce: status() follows it (the transfer is in flight).
    const receipt = await client.waitForTransactionReceipt({ hash: tx.hash, timeout: BRIDGE_RECEIPT_WAIT_MS });
    receiptTelemetry(this.d.log, receipt, this.addresses.evm.chainId);
    if (receipt.transactionHash !== tx.hash) throw new Error(`${receipt.transactionHash} took the burn's nonce ${tx.nonce}`);
    this.settleSource(this.transfer(id), receipt);
  }

  /** All direct EVM bridge writes share the same optional physical-send barrier as its recovery lane. */
  private async broadcast(tx: SignedTx): Promise<Hex> {
    try {
      return await submissionTelemetry(this.d.log, tx.hash, this.addresses.evm.chainId,
        () => this.d.evm.sendRaw ? this.d.evm.sendRaw(tx.raw) : this.d.evm.wallet!.sendRawTransaction({ serializedTransaction: tx.raw }));
    } catch (error) {
      throw submissionDenial(error) ?? error;
    }
  }

  /**
   * Send the approvals, then wait until the RPC shows them. A load-balanced RPC can answer the next reads from a node
   * a block behind the receipt: the burn's simulation there sees no allowance (and fails), and its pending nonce is
   * the approval's own (the burn would be rejected after its write-ahead step). Returns the nonce after the
   * approval's, the lowest the burn may be signed at whichever node answers. Throws, nothing more sent, after ~60 s.
   */
  private async approve(id: string, calls: Call[], spender: Address, amount: bigint): Promise<number> {
    const { client, account } = this.d.evm;
    let last!: SignedTx;
    for (const call of calls) {
      last = await this.signCall(call, (tx) => this.step(id, "approving", { approvalTx: tx, approvalConfirmed: false }));
      await this.broadcast(last);
      const receipt = await client.waitForTransactionReceipt({ hash: last.hash, timeout: BRIDGE_RECEIPT_WAIT_MS });
      receiptTelemetry(this.d.log, receipt, this.addresses.evm.chainId);
      if (receipt.transactionHash !== last.hash) throw new Error(`${receipt.transactionHash} took the approval's nonce ${last.nonce}`);
      this.step(id, "approving", { approvalConfirmed: true });
      if (receipt.status !== "success") throw new Error(`the approval ${last.hash} reverted`);
    }
    const hash = last.hash;
    for (let i = 0; i < APPROVAL_VISIBLE.polls; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, APPROVAL_VISIBLE.everyMs));
      const [approval, allowance] = await Promise.all([
        client.getTransaction({ hash }).catch((err: unknown) => {
          if (err instanceof TransactionNotFoundError) return null;
          throw err;
        }),
        client.readContract({ address: this.addresses.evm.usdc, abi: erc20Abi, functionName: "allowance", args: [account, spender] }),
      ]);
      if (approval && allowance >= amount) return last.nonce + 1;
    }
    throw new Error(`the approval ${hash} was mined but the RPC has not shown it for ${(APPROVAL_VISIBLE.polls * APPROVAL_VISIBLE.everyMs) / 1000} s`);
  }

  /** The burn, built and checked against the pinned addresses, or the Across deposit, checked again before signing. */
  private sourceCall(q: BridgeQuote): Call {
    const a = this.addresses;
    const recipient = this.d.hyperliquid.account;
    if (q.route === "across") {
      const expect = { inputToken: a.evm.usdc, amount: q.amount, depositor: this.d.evm.account, recipient, maxFee: feeCap(this.d.config, q.amount) };
      return checkAcrossDeposit(a, q.across!.call, expect).call;
    }
    const p = { amount: q.amount, maxFee: q.fee, speed: (q.route === "cctp-fast" ? "fast" : "standard") as Speed, recipient };
    const call = burnToHyperCoreCall(a, p);
    checkBurnCall(a, call, p);
    return call;
  }

  /** A mined burn or deposit: "sent" with what it emitted, or failed if it reverted (its nonce is spent: it can never land). */
  private settleSource(t: Transfer, receipt: TransactionReceipt): void {
    if (receipt.status !== "success") return this.fail(t.id, `the ${t.route === "across" ? "deposit" : "burn"} ${receipt.transactionHash} reverted; nothing was bridged`);
    this.step(t.id, "sent", this.sourceFromReceipt(t, receipt));
  }

  /** The deposit id, or the burn's message checked: an event missing or not checking out asks for a manual check. */
  private sourceFromReceipt(t: Transfer, receipt: TransactionReceipt): Record<string, unknown> {
    const a = this.addresses;
    const sourceTx = receipt.transactionHash;
    if (t.route === "across") {
      const [dep] = parseEventLogs({ abi: spokePoolAbi, eventName: "FundsDeposited", logs: receipt.logs }).filter((l) => isAddressEqual(l.address, a.across!.spokePool));
      return dep ? { sourceTx, depositId: dep.args.depositId.toString() } : { sourceTx, note: `${MANUAL}: the deposit emitted no FundsDeposited event` };
    }
    const [sent] = parseEventLogs({ abi: messageTransmitterV2Abi, eventName: "MessageSent", logs: receipt.logs }).filter((l) => isAddressEqual(l.address, a.evm.messageTransmitter));
    try {
      if (!sent) throw new Error("the burn emitted no MessageSent event");
      checkHyperCoreBurnMessage(a, decodeMessage(sent.args.message), { recipient: t.recipient, amount: t.amount, maxFee: t.fee });
    } catch (err) {
      return { sourceTx, note: `${MANUAL}: ${errorLine(err)}` };
    }
    return { sourceTx };
  }

  private async sendFromHyperCore(id: string, q: BridgeQuote): Promise<void> {
    const { exchange, account } = this.d.hyperliquid;
    if (!exchange) return this.fail(id, "no Hyperliquid signer");
    await checkOwnKey(exchange, account);
    const hyperEvmFromBlock = await this.hyperEvm.getBlockNumber();
    // The account signs (checkOwnKey): its nonce from the process's one allocator, never one of its other actions'.
    const hlNonce = nextHlNonce(account);
    // Write-ahead: the action's nonce, so a restart finds the withdrawal instead of sending another.
    this.step(id, "sending", { hlNonce, hyperEvmFromBlock });
    try {
      await sendWithdrawal(exchange, {
        amount: q.amount,
        recipient: this.d.evm.account,
        destinationDomain: this.addresses.evm.domain,
        data: this.d.config.withdrawMint === "forwarded" ? "0x" : SELF_MINT_HOOK,
        nonce: hlNonce,
      });
    } catch (err) {
      // Hyperliquid answered with a rejection: nothing moved. Anything else (a timeout) may have gone through.
      if (err instanceof ApiRequestError) return this.fail(id, `Hyperliquid rejected the withdrawal: ${err.message}`);
      throw err;
    }
    this.step(id, "sent", {});
  }

  // ---------------------------------------------------------------------------------------------------------
  // Status / resume
  // ---------------------------------------------------------------------------------------------------------

  inFlight(): Transfer[] {
    return this.transfers.inFlight();
  }

  resume(): Promise<Transfer[]> {
    return resumeAll(this);
  }

  status(id: string, mode: SettlementMode = "active"): Promise<Transfer> {
    checkSettlementMode(mode);
    return this.transfers.status(id, (a) => this.reconcile(a.id, mode), mode);
  }

  private async reconcile(id: string, mode: SettlementMode): Promise<Transfer> {
    await this.checkEvmChain();
    // Each pass moves at most one step; stop when the step stays the same (a new note is not progress).
    for (let i = 0; i < 6; i++) {
      const before = this.d.journal.action(id)!;
      await this.advance(before.step, transferFromJournal(before), before.data, mode);
      const after = this.d.journal.action(id)!;
      if (after.done || after.step === before.step) break;
    }
    return this.transfer(id);
  }

  private async advance(step: string, t: Transfer, d: Record<string, unknown>, mode: SettlementMode): Promise<void> {
    const a = this.addresses;
    const toHyperCore = t.direction === "toHyperCore";
    switch (step) {
      case "intent":
        // Stopped before the write-ahead step: nothing was broadcast but maybe an approval.
        return this.fail(t.id, "stopped before anything was sent; nothing was bridged");
      case "approving": {
        // The source call was never recorded. Settle/cancel the approval, then require a fresh quote, never
        // resurrect an Across deposit or burn from a quote that may have expired while this process was down.
        const approval = d.approvalTx as SignedTx;
        if (!approval) throw new Error(`bridge ${t.id}: approving without a journaled approval transaction`);
        const outcome = await this.settleTx(t.id, approval, "approving", mode);
        if (outcome === "pending") return this.waiting(t.id, "the approval transaction is still pending", ALERT_AFTER_MS.tx);
        return this.fail(t.id, "approval settled with no source transaction recorded; nothing was bridged; request a fresh quote");
      }
      case "sending":
        return toHyperCore ? this.reconcileEvmSend(t, d, mode) : this.reconcileWithdrawalSend(t, d, mode);
      case "sent":
        if (!toHyperCore) {
          if (!(await this.findBurn(t, d))) this.note(t.id, "waiting for the burn on HyperEVM");
          return;
        }
        if (t.route === "across") return this.checkAcrossFill(t);
        return this.checkAttestation(t, a.evm.domain);
      case "burned":
        return this.checkAttestation(t, a.hyperEvm.domain);
      case "attested":
      case "minting":
        return this.checkArrival(t, d, mode);
      case "minted":
        return this.checkForwardTx(t);
    }
  }

  /** The burn or deposit was signed and journaled, its receipt was not: look it up by hash. */
  private async reconcileEvmSend(t: Transfer, d: Record<string, unknown>, mode: SettlementMode): Promise<void> {
    const tx = d.tx as SignedTx;
    const state = await this.settleTx(t.id, tx, "sending", mode);
    if (state === "pending") return this.waiting(t.id, "the transaction is still pending", ALERT_AFTER_MS.tx);
    if (state === "replaced") return this.fail(t.id, `nonce ${tx.nonce} went to another transaction, so this one can never land; nothing was bridged`);
    this.settleSource(t, state);
  }

  /**
   * TxLane owns the nonce decision: same bytes before the deadline, journaled cancellation after it. A receipt
   * returned here is always the original operation's; a cancel means replaced, never a burn or mint receipt.
   */
  private async settleTx(id: string, tx: SignedTx, step: "approving" | "sending" | "minting", mode: SettlementMode): Promise<TransactionReceipt | "pending" | "replaced"> {
    const action = this.d.journal.action(id)!;
    const written = action.steps.find((e) => ["approvalTx", "tx", "mintTx"].some((field) => (e.data[field] as SignedTx | undefined)?.hash === tx.hash));
    const deadline = tx.deadline === undefined ? Date.parse(written?.at ?? action.startedAt) + EXECUTION.baseDeadlineMs.normal : tx.deadline;
    if (!Number.isFinite(deadline) || deadline < 0) throw new Error(`bridge ${id}: invalid transaction deadline; check the journal manually`);
    const key: BaseTxKey = {
      kind: "baseTx", nonce: tx.nonce, hash: tx.hash, raw: tx.raw,
      deadline,
    };
    if (this.evmLane) {
      const { settlement, receipt } = await this.evmLane.settleWithReceipt(key, this.txContext(id, step), mode);
      if (receipt) return receipt;
      return settlement.status === "none" ? "replaced" : "pending";
    }
    // A read-only bridge uses the lane's exact nonce/receipt lookup, but cannot re-submit or cancel anything.
    const seen = await lookupNonce({ reader: this.evmReader, nonces: this.nonces, sleep: this.d.sleep ?? sleep }, key);
    if (!seen) return "pending";
    const floor = this.d.evm.floor;
    if (seen.mined && floor) {
      if (seen.mined.receipt.blockNumber > floor.block) floor.block = seen.mined.receipt.blockNumber;
      floor.at = (this.d.now ?? Date.now)();
    }
    if (seen.mined?.tx.hash !== key.hash) return "replaced";
    // Source settlement advances out of sending. A read-only mint can be polled repeatedly.
    if (step === "sending") receiptTelemetry(this.d.log, seen.mined.receipt, this.addresses.evm.chainId);
    return seen.mined.receipt;
  }

  /** Cancels are write-ahead bridge keys too; they never replace the source/mint hash used to decode events. */
  private txContext(id: string, step: "approving" | "sending" | "minting"): KeyContext {
    return {
      urgent: false,
      record: (key) => {
        if (key.kind !== "baseTx") throw new Error("bridge: expected a Base transaction key");
        this.step(id, step, { txLaneKey: key });
      },
      settled: (key, settlement) => {
        if (key.kind !== "baseTx") throw new Error("bridge: expected a Base transaction key");
        this.step(id, step, { txLaneSettlement: { hash: key.hash, ...settlement } });
      },
    };
  }

  /** A withdrawal's nonce was recorded but not Hyperliquid's answer: look for it in the ledger and on HyperEVM. */
  private async reconcileWithdrawalSend(t: Transfer, d: Record<string, unknown>, mode: SettlementMode): Promise<void> {
    const nonce = Number(d.hlNonce);
    if (await withdrawalInLedger(this.d.hyperliquid.info, this.d.hyperliquid.account, nonce)) return this.step(t.id, "sent", {});
    if (await this.findBurn(t, d)) return;
    if (mode === "observe") return this.note(t.id, "withdrawal has no expiry and remains unresolved; observation does not fence its nonce");
    if (Date.now() - nonce > WITHDRAWAL_GIVE_UP_MS) return this.giveUpWithdrawal(t, nonce);
    return this.note(t.id, "waiting for the withdrawal to show in the ledger");
  }

  /**
   * A withdrawal neither in the ledger nor burned WITHDRAWAL_GIVE_UP_MS after its nonce. It carries no expiresAfter,
   * so a delayed request could still land: a noop at its nonce fences it first (HL-RULES 9b). Accepted, or too low (never
   * seen, below the signer's window): it never landed and never will, failed with nothing bridged. Duplicate: the
   * nonce was used (applied, or refused) though neither the ledger nor HyperEVM shows it: CHECK MANUALLY, in flight.
   * Without a Hyperliquid signer it cannot be fenced and is failed as before.
   */
  private async giveUpWithdrawal(t: Transfer, nonce: number): Promise<void> {
    const nothing = "Hyperliquid has no record of the withdrawal and nothing was burned; nothing left HyperCore";
    const { exchange } = this.d.hyperliquid;
    if (!exchange) return this.fail(t.id, `${nothing} (not fenced: no Hyperliquid signer)`);
    let fence: "accepted" | "duplicate" | "tooLow";
    try {
      await exchange.noop({ nonce });
      fence = "accepted";
    } catch (err) {
      const denied = submissionDenial(err); if (denied) throw denied;
      if (!(err instanceof ApiRequestError)) return this.note(t.id, `fencing the withdrawal at its nonce ${nonce} failed (${errorLine(err)}); tried again at the next check`);
      fence = fenceResult(classifyRefusal(err.message));
    }
    if (fence === "duplicate") return this.note(t.id, `${MANUAL}: the withdrawal's nonce ${nonce} was used (a noop at it is a duplicate), but neither the ledger nor HyperEVM shows it`);
    this.fail(t.id, `${nothing}, and a noop at its nonce ${fence === "accepted" ? "fenced it out" : "found it never seen"}: it never will`);
  }

  /** The CoreDepositWallet's burn of a withdrawal, on HyperEVM. Returns whether it was found. */
  private async findBurn(t: Transfer, d: Record<string, unknown>): Promise<boolean> {
    await this.checkHyperEvmChain();
    const start = BigInt(d.hyperEvmFromBlock as string);
    const fromBlock = this.burnScan.get(t.id) ?? start;
    if (fromBlock > start + BURN_SCAN_BLOCKS) {
      this.note(t.id, `${MANUAL}: no burn on HyperEVM within ${BURN_SCAN_BLOCKS} blocks of the withdrawal`);
      return false;
    }
    const { burn, next } = await findWithdrawalBurn(this.hyperEvm, this.addresses, { fromBlock, account: this.d.hyperliquid.account, nonce: t.hlNonce! });
    this.burnScan.set(t.id, next);
    if (!burn) return false;
    if (t.status === "pending") this.step(t.id, "sent", {});
    this.step(t.id, "burned", { sourceTx: burn.txHash, burnAmount: burn.amount });
    return true;
  }

  private async checkAttestation(t: Transfer, sourceDomain: number): Promise<void> {
    const [m] = await this.iris.messages(sourceDomain, t.sourceTx!);
    if (!m) return this.waiting(t.id, "Circle has not indexed the burn yet", ALERT_AFTER_MS.attestation);
    if (!isAttested(m)) return this.waiting(t.id, `attestation ${m.status}${m.delayReason ? ` (${m.delayReason})` : ""}`, ALERT_AFTER_MS.attestation);
    const message = decodeMessage(m.message as Hex);
    try {
      if (t.direction === "toHyperCore") checkHyperCoreBurnMessage(this.addresses, message, { recipient: t.recipient, amount: t.amount, maxFee: t.fee });
      else checkWithdrawalMessage(this.addresses, message, { recipient: t.recipient, amount: t.amount });
    } catch (err) {
      // Held here, in flight: a message that does not check out is never counted as arrived, nor minted.
      return this.note(t.id, `${MANUAL}: ${errorLine(err)}`);
    }
    // Kept for a self-mint (destinationCaller is zero on withdrawals, so anyone may submit it).
    const forMint = t.direction === "fromHyperCore" ? { message: m.message, attestation: m.attestation } : {};
    this.step(t.id, "attested", { messageNonce: message.nonce, feeExecuted: message.body.feeExecuted, ...forMint });
  }

  private async checkArrival(t: Transfer, d: Record<string, unknown>, mode: SettlementMode): Promise<void> {
    const a = this.addresses;
    const toHyperCore = t.direction === "toHyperCore";
    const [client, transmitter] = toHyperCore ? [this.hyperEvm, a.hyperEvm.messageTransmitter] : [this.d.evm.client, a.evm.messageTransmitter];
    if (toHyperCore) await this.checkHyperEvmChain();
    // Our own mint, if one was sent, is settled before the nonce is read: a mint landing in between is not sent again.
    const mint = d.mintTx ? await this.settleTx(t.id, d.mintTx as SignedTx, "minting", mode) : undefined;
    if (typeof mint === "object" && mint.status === "success") return this.end(t.id, "arrived", { destinationTx: mint.transactionHash });
    const used = await client.readContract({ address: transmitter, abi: messageTransmitterV2Abi, functionName: "usedNonces", args: [t.messageNonce!] });
    // The mint mode the withdrawal was sent with (its hook), not today's config.
    const forwarded = toHyperCore || d.withdrawMint !== "self";
    if (used === 1n) {
      // Circle's forwarder minted: its transaction is looked up next (Iris reports it seconds after the nonce is
      // used). A withdrawal sent for a self-mint was minted by someone else (destinationCaller is zero).
      if (forwarded) return this.step(t.id, "minted", { note: FORWARD_TX_NOTE });
      return this.end(t.id, "arrived", {});
    }
    if (mint === "pending") return this.waiting(t.id, "the mint transaction is pending", ALERT_AFTER_MS.tx);
    if (forwarded) return this.waiting(t.id, "waiting for Circle's forwarded mint", ALERT_AFTER_MS.mint);
    if (mode === "observe") return this.note(t.id, "attested; observation does not sign or send a self-mint");
    // Self-mint, again if an earlier one reverted or was replaced: signed and journaled before it is broadcast.
    const { wallet } = this.d.evm;
    if (!wallet) return this.note(t.id, "attested; minting needs STRATEGY_PRIVATE_KEY");
    const tx = await this.signCall(
      {
        to: a.evm.messageTransmitter,
        data: encodeFunctionData({ abi: messageTransmitterV2Abi, functionName: "receiveMessage", args: [d.message as Hex, d.attestation as Hex] }),
        description: `CCTP mint of ${usdc(t.amount)} to ${t.recipient}`,
      },
      (signed) => this.step(t.id, "minting", { mintTx: signed }),
    );
    await this.broadcast(tx);
    // Not mined in time, replaced or reverted: the next check settles the journaled mint (settleTx) and acts again.
    const receipt = await client.waitForTransactionReceipt({ hash: tx.hash, timeout: BRIDGE_RECEIPT_WAIT_MS }).catch(() => undefined);
    if (receipt) receiptTelemetry(this.d.log, receipt, this.addresses.evm.chainId);
    if (receipt?.status === "success" && receipt.transactionHash === tx.hash) this.end(t.id, "arrived", { destinationTx: tx.hash });
  }

  /**
   * The forwarded mint happened: arrived with the forwarder's transaction once Iris reports it, so the record shows
   * where the money landed, or without it (Iris lagging or down) a few minutes after the mint was seen.
   */
  private async checkForwardTx(t: Transfer): Promise<void> {
    const a = this.addresses;
    const [m] = await this.iris.messages(t.direction === "toHyperCore" ? a.evm.domain : a.hyperEvm.domain, t.sourceTx!).catch(() => []);
    const destinationTx = (m?.forwardTxHash ?? undefined) as Hex | undefined;
    if (destinationTx || this.atStepMs(t.id) >= FORWARD_TX_WAIT_MS) return this.end(t.id, "arrived", { destinationTx });
    this.note(t.id, FORWARD_TX_NOTE);
  }

  private async checkAcrossFill(t: Transfer): Promise<void> {
    if (!t.depositId) return; // the deposit emitted no event: already flagged for a manual check
    const status = await (this.d.apis?.acrossStatus ?? ((id) => fetchAcrossStatus(this.addresses, id, { apiKey: this.d.env?.ACROSS_API_KEY })))(t.depositId);
    const wait = (note: string) => this.waiting(t.id, note, ALERT_AFTER_MS.across);
    if (!status) return wait("Across has not indexed the deposit yet");
    if (status.status === "filled") return this.end(t.id, "arrived", { destinationTx: status.fillTx ?? undefined });
    if (status.status === "refunded") return this.fail(t.id, `Across did not fill the deposit; refunded on ${this.addresses.evm.name}${status.depositRefundTxHash ? ` (${status.depositRefundTxHash})` : ""}`);
    if (status.status === "expired") return wait(`fill deadline passed; Across refunds the USDC to the ${this.addresses.evm.name} wallet`);
    return wait(`Across: ${status.status}`);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------------------

  /**
   * Simulate `call` (estimateGas surfaces a revert) and sign it at the allocator's next nonce, at least `minNonce`
   * (past a transaction of ours the RPC node answering may not have seen yet), with TxLane's fee rule (3 × base fee +
   * tip: a stuck one blocks every later nonce), then `record` it (the write-ahead step) while the allocator still holds
   * the nonce; nothing is broadcast.
   */
  private async signCall(call: Call, record: (tx: SignedTx) => void, minNonce = 0): Promise<SignedTx> {
    const { client, gasMultiplier = 1.3 } = this.d.evm;
    const wallet = this.d.evm.wallet!;
    return this.nonces.withNonce(
      async (nonce) => {
        const estimate = await client.estimateGas({ account: wallet.account, to: call.to, data: call.data });
        const gas = (estimate * BigInt(Math.round(gasMultiplier * 100))) / 100n;
        const fees = await baseFees(client, false);
        const raw = await wallet.signTransaction(await wallet.prepareTransactionRequest({ to: call.to, data: call.data, gas, nonce, ...fees }));
        const tx = { nonce, hash: keccak256(raw), raw, deadline: (this.d.now ?? Date.now)() + EXECUTION.baseDeadlineMs.normal };
        record(tx);
        return tx;
      },
      { min: minNonce },
    );
  }

  /** Pinned addresses must be used on the chains they belong to (an anvil fork keeps its chain id). */
  private async checkEvmChain(): Promise<void> {
    if (this.checked.evm) return;
    const id = await this.d.evm.client.getChainId();
    if (id !== this.addresses.evm.chainId) throw new Error(`bridge: the ${this.d.chain} client is on chain ${id}, expected ${this.addresses.evm.name} (${this.addresses.evm.chainId})`);
    this.checked.evm = true;
  }

  private async checkHyperEvmChain(): Promise<void> {
    if (this.checked.hyperEvm) return;
    const id = await this.hyperEvm.getChainId();
    if (id !== this.addresses.hyperEvm.chainId) throw new Error(`bridge: the HyperEVM client is on chain ${id}, expected ${this.addresses.hyperEvm.chainId}`);
    this.checked.hyperEvm = true;
  }

  private transfer(id: string): Transfer {
    return transferFromJournal(this.d.journal.action(id)!);
  }

  /** Journal a step. Progress clears the last note; only note() and steps that bring their own set one. */
  private step(id: string, step: string, data: Record<string, unknown>, final = false): void {
    const entry = "note" in data ? data : { note: null, ...data };
    this.d.journal.append(id, BRIDGE_KIND, step, entry, final);
    const manual = typeof entry.note === "string" && entry.note.startsWith(MANUAL);
    this.d.log?.[manual ? "error" : step === "failed" ? "warn" : "info"]("bridge.step", { id, step, ...forLog(entry) });
  }

  private end(id: string, step: "arrived" | "failed", data: Record<string, unknown>): void {
    this.step(id, step, data, true);
  }

  private fail(id: string, note: string): void {
    this.end(id, "failed", { note });
  }

  /** Record a changed in-flight note under the current step (journaled only when it changes). */
  private note(id: string, note: string): void {
    const a = this.d.journal.action(id)!;
    const current = a.data.note;
    // A routine note never hides one asking for a manual check.
    if (current === note || (typeof current === "string" && current.startsWith(MANUAL) && !note.startsWith(MANUAL))) return;
    this.step(id, a.step, { note });
  }

  /** A routine note while waiting, or a call for a manual check once the transfer has sat at this step over `alertMs`. */
  private waiting(id: string, note: string, alertMs: number): void {
    const span = alertMs >= 2 * 3_600_000 ? `${alertMs / 3_600_000} h` : `${alertMs / 60_000} min`;
    this.note(id, this.atStepMs(id) > alertMs ? `${MANUAL}: no progress for over ${span} (${note})` : note);
  }

  /** How long the transfer has been at its current step (since that step was first journaled). */
  private atStepMs(id: string): number {
    const a = this.d.journal.action(id)!;
    return Date.now() - Date.parse(a.steps.find((s) => s.step === a.step)!.at);
  }
}

/** Log-friendly step data: no message, attestation or signed-transaction bytes. */
const forLog = (d: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(d).filter(([k]) => k !== "message" && k !== "attestation").map(([k, v]) => [k, ["approvalTx", "tx", "mintTx", "txLaneKey"].includes(k) ? (v as SignedTx).hash : v]));
