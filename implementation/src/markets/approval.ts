import { withExecutionTerms, executionTermsFor } from "./execution-terms.ts";
import { encodeFunctionData, erc20Abi, type Address, type PublicClient } from "viem";
import type { Call } from "./types.ts";

/**
 * Calls needed so `spender` may pull `amount` of `token` from `owner`, given the current allowance.
 * An existing non-zero allowance is reset to 0 first: USDT reverts on changing one non-zero
 * allowance to another. Approves the exact amount, never unlimited.
 */
export function approvalCalls(token: Address, spender: Address, allowance: bigint, amount: bigint, symbol = "token"): Call[] {
  if (allowance >= amount) return [];
  const approve = (value: bigint): Call => withExecutionTerms({
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, value] }),
    description: `approve ${spender} to spend ${value} ${symbol} base units`,
  }, { kind: "erc20-approval", token, spender, owner: null, amount: String(value) });
  return allowance > 0n ? [approve(0n), approve(amount)] : [approve(amount)];
}

export async function prepareApproval(
  client: PublicClient,
  token: Address,
  owner: Address,
  spender: Address,
  amount: bigint,
  symbol?: string,
): Promise<Call[]> {
  const allowance = await client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  return approvalCalls(token, spender, allowance, amount, symbol).map(call => {
    const terms = executionTermsFor(call, call)!.terms;
    if (terms.kind !== "erc20-approval") throw new Error("approval_builder_terms_missing");
    return withExecutionTerms(call, { ...terms, owner });
  });
}
