/** RPC-reported position inside a hash-bound block, not canonical ancestry/finality or cross-chain order. */
export interface EvmInclusionPosition { transactionIndex: number; source: "receipt-and-block" | "block-array-only" }
export const EVM_POSITION_ISSUES = ["invalid_block_transactions", "invalid_transaction_index", "transaction_index_mismatch", "transaction_membership_missing"] as const;
const fail = (code: typeof EVM_POSITION_ISSUES[number]): never => { throw new Error(code); };
const hash = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-f]{64}$/i.test(x);

/**
 * Both callers already fetched eth_getBlockByHash(..., false). Validate its entire bounded dense hash array.
 * A missing index may be derived from that array; a malformed or conflicting receipt index never falls back.
 * QUANTITY encoding: https://eips.ethereum.org/EIPS/eip-1474#quantity
 */
export function evmInclusionPosition(transactionHash: string, receiptIndex: unknown, transactions: unknown): EvmInclusionPosition {
  if (!hash(transactionHash) || !Array.isArray(transactions) || transactions.length === 0 || transactions.length > 100_000) return fail("invalid_block_transactions");
  const seen = new Set<string>(); let index = -1;
  for (let i = 0; i < transactions.length; i++) {
    if (!Object.hasOwn(transactions, i) || !hash(transactions[i])) return fail("invalid_block_transactions");
    const h = (transactions[i] as string).toLowerCase();
    if (seen.has(h)) return fail("invalid_block_transactions"); seen.add(h);
    if (h === transactionHash.toLowerCase()) index = i;
  }
  if (index < 0) return fail("transaction_membership_missing");
  if (receiptIndex === undefined) return { transactionIndex: index, source: "block-array-only" };
  if (typeof receiptIndex !== "string" || receiptIndex.length > 16 || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(receiptIndex)) return fail("invalid_transaction_index");
  const supplied = BigInt(receiptIndex);
  if (supplied > BigInt(Number.MAX_SAFE_INTEGER)) return fail("invalid_transaction_index");
  if (Number(supplied) !== index) return fail("transaction_index_mismatch");
  return { transactionIndex: index, source: "receipt-and-block" };
}
