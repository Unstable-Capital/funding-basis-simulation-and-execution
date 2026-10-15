import type { Account, Chain, PublicClient, TransactionReceipt, Transport, WalletClient } from "viem";
import type { Call } from "../markets/types.ts";

export interface SendOptions {
  /**
   * Gas estimates for Morpho calls can be too low: if the market was touched in the latest block the estimate
   * skips interest accrual, which then runs when the transaction lands later. Pad estimates by this factor.
   */
  gasMultiplier?: number;
  onSent?: (call: Call, receipt: TransactionReceipt) => void;
}

/** A transaction was sent but no receipt came (viem stops waiting after 3 minutes): it may still land. */
export class UnconfirmedTransactionError extends Error {}

/**
 * Send calls one at a time, in order: rebuild a call's data if it says so (a fresh swap quote), estimate gas
 * (which also simulates and so surfaces reverts before anything is sent), pad it, send, and require a successful
 * receipt before the next call.
 */
export async function sendCalls(
  client: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
  calls: Call[],
  { gasMultiplier = 1.3, onSent }: SendOptions = {},
): Promise<TransactionReceipt[]> {
  const receipts: TransactionReceipt[] = [];
  for (const prepared of calls) {
    const call = prepared.refresh ? { ...prepared, data: await prepared.refresh() } : prepared;
    const estimate = await client.estimateGas({ account: wallet.account, to: call.to, data: call.data });
    const gas = (estimate * BigInt(Math.round(gasMultiplier * 100))) / 100n;
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data, gas });
    const receipt = await client.waitForTransactionReceipt({ hash }).catch((err: Error) => {
      throw new UnconfirmedTransactionError(`transaction ${hash} (${call.description}) was sent but not confirmed and may still land: ${err.message}`);
    });
    if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted: ${call.description}`);
    onSent?.(call, receipt);
    receipts.push(receipt);
  }
  return receipts;
}
