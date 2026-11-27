import { BaseError, ExecutionRevertedError, RpcRequestError, formatTransactionRequest, isHex, type Account, type Address, type Chain, type Hex, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import { getCallError } from "viem/utils";
import type { Call } from "../markets/types.ts";
import { errorLine, isViemRevert } from "./rpc.ts";

/** Explicit EIP-1559 fees for one transaction (both in wei). */
export interface TxFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** Both send paths reserve the protocol's missing state-dependent work, then apply the ordinary multiplier. */
export function gasForCall(estimate: bigint, multiplier: number, call: Pick<Call, "gasHeadroom">): bigint {
  const headroom = call.gasHeadroom ?? 0n;
  if (typeof headroom !== "bigint" || headroom < 0n) throw new Error("call gas headroom must be a nonnegative bigint");
  return ((estimate + headroom) * BigInt(Math.round(multiplier * 100))) / 100n;
}

/** Aggregator routes may take different branches at different gas limits. Check the final EVM message directly. */
export async function simulateSwapGas(client: PublicClient, from: Address, tx: TxFees & { to: Address; data: Hex; gas: bigint; nonce?: number }): Promise<void> {
  const request = formatTransactionRequest({ ...tx, from, type: "eip1559", value: 0n });
  // A raw eth_call preserves the sender and propagates EVM reverts, including OffchainLookup.
  const result = await client.request({ method: "eth_call", params: [request, "latest"] }).catch((error: unknown) => {
    // Only a node response can report an EVM failure. A transport can echo "execution reverted" in its body.
    if (error instanceof BaseError && error.walk(cause => {
      if (!(cause instanceof Error) || !("code" in cause)) return false;
      if (cause.code === ExecutionRevertedError.code) return true;
      // Some nodes use a generic JSON-RPC code and put the EVM reason in its message.
      return (cause instanceof RpcRequestError || !(cause instanceof BaseError)) && (cause.code === -32000 || cause.code === -32603);
    })) {
      throw getCallError(error, { ...tx, account: from });
    }
    throw error;
  });
  if (!isHex(result) || result.length % 2 !== 0) throw new Error("swap gas simulation returned invalid EVM data");
}

export interface SendOptions {
  /**
   * Multiply the passing estimate plus any protocol-specific Call.gasHeadroom; default 1.3.
   */
  gasMultiplier?: number;
  onSent?: (call: Call, receipt: TransactionReceipt) => void;
  /** Called before each re-quote after a simulated revert (attempt 2, 3), with why the last one was refused. */
  onRequote?: (call: Call, attempt: number, err: Error) => void;
  /** Pause before each re-quote (default 1 s): a route through moving pools may simulate again a moment later. */
  requoteDelayMs?: number;
  /**
   * The fees each transaction is signed with. For quoted calls the default EIP-1559 fees are fixed before the final simulation. A fork
   * rehearsal passes the live chain's (anvil's default tip is ~140× Base's), the bridge TxLane's rule (chain/txlane.ts
   * baseFees).
   */
  fees?: () => Promise<TxFees>;
  /** How long to wait for each receipt before UnconfirmedTransactionError (default: viem's, 180 s). */
  receiptTimeoutMs?: number;
}

/** A transaction was sent but no receipt came in time (viem stops waiting after 3 minutes): it may still land. */
export class UnconfirmedTransactionError extends Error {}

/**
 * Another transaction from the wallet took the sent one's nonce (viem's waitForTransactionReceipt then answers with the
 * replacement's receipt): the call did not land, and never will.
 */
export class ReplacedTransactionError extends Error {}

/** A call's simulation reverted on every attempt: nothing was signed or sent. */
export class SimulationRevertedError extends Error {}

/**
 * L0 for a quoted call (one with Call.refresh): after a simulated revert, re-quote and simulate again up to this many
 * more times. Each re-quote passes the same checks as the first (slippage, minOut, the oracle-deviation bound): no
 * attempt loosens them.
 */
export const REQUOTES_ON_REVERT = 2;

/**
 * Whether an estimate failed because the call reverted (rather than, say, the RPC failing): for viem's errors, a
 * revert error in its chain of causes (a transport error that mentions "revert" is not one); a plain error by its
 * message.
 */
export function isRevert(err: unknown): boolean {
  if (err instanceof BaseError) return isViemRevert(err);
  return /revert/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * Send calls one at a time, in order: rebuild a call's data if it says so (a fresh swap quote), estimate gas (which
 * also simulates and so surfaces reverts before anything is signed), pad it, verify a quoted swap at its final gas and fees, send, and require a successful receipt
 * of that very transaction before the next call (one that another transaction at its nonce replaced did not land:
 * ReplacedTransactionError). A quoted call whose simulation reverts (e.g. an aggregator route that no longer fills its
 * minimum) is quoted again and re-simulated, at most REQUOTES_ON_REVERT more times, under the same checks; then it is
 * refused (SimulationRevertedError), nothing sent. A call without refresh() is never retried.
 */
export async function sendCalls(
  client: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
  calls: Call[],
  options: SendOptions = {},
): Promise<TransactionReceipt[]> {
  const receipts: TransactionReceipt[] = [];
  for (const prepared of calls) {
    const { call, gas, fees } = await simulate(client, wallet, prepared, options);
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data, gas, ...fees });
    const { receiptTimeoutMs } = options;
    const receipt = await client.waitForTransactionReceipt({ hash, ...(receiptTimeoutMs !== undefined && { timeout: receiptTimeoutMs }) }).catch((err: unknown) => {
      throw new UnconfirmedTransactionError(`transaction ${hash} (${call.description}) was sent but not confirmed and may still land: ${errorLine(err)}`, { cause: err });
    });
    if (receipt.transactionHash !== hash) {
      throw new ReplacedTransactionError(`transaction ${hash} (${call.description}) did not land: ${receipt.transactionHash} took its nonce`);
    }
    if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted: ${call.description}`);
    options.onSent?.(call, receipt);
    receipts.push(receipt);
  }
  return receipts;
}

/** An estimate or final-gas revert can require a fresh quote. Each attempt holds one destination and calldata. */
async function simulate(
  client: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
  prepared: Call,
  { gasMultiplier = 1.3, fees, onRequote, requoteDelayMs = 1_000 }: SendOptions,
): Promise<{ call: Call; gas: bigint; fees?: TxFees }> {
  const refresh = prepared.refresh?.bind(prepared);
  const attempts = refresh ? 1 + REQUOTES_ON_REVERT : 1;
  for (let attempt = 1; ; attempt++) {
    const data = refresh ? await refresh() : prepared.data;
    const call = { ...prepared, data };
    try {
      const estimate = await client.estimateGas({ account: wallet.account, to: call.to, data });
      const gas = gasForCall(estimate, gasMultiplier, call);
      if (!refresh) return { call, gas, fees: await fees?.() };
      const { maxFeePerGas, maxPriorityFeePerGas } = fees ? await fees() : await client.estimateFeesPerGas();
      const fixedFees = { maxFeePerGas, maxPriorityFeePerGas };
      await simulateSwapGas(client, wallet.account.address, { to: call.to, data, gas, ...fixedFees });
      return { call, gas, fees: fixedFees };
    } catch (err) {
      if (!refresh || !isRevert(err)) throw err;
      if (attempt >= attempts) {
        throw new SimulationRevertedError(`${call.description}: its simulation reverted on ${attempts} quotes (last: ${errorLine(err)}); nothing was sent`, { cause: err });
      }
      onRequote?.(prepared, attempt + 1, err as Error);
      if (requoteDelayMs) await new Promise((r) => setTimeout(r, requoteDelayMs));
    }
  }
}
