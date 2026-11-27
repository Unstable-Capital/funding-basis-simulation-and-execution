// Receipt fields arrive as RPC hex quantities or as viem's formatted bigints and type names.
const fjordMinTransactionBytes = 100n;
const ordinaryTypes = new Set(["0x0", "legacy", "0x1", "eip2930", "0x2", "eip1559", "0x4", "eip7702"]);
const extraFeeTerms = ["blobGasPrice", "operatorFeeScalar", "operatorFeeConstant", "operatorFee", "opGasRefund"];

export const isBaseChain = (chainId: number) => chainId === 8453 || chainId === 84532;

function quantity(value: unknown): bigint | undefined {
  if (typeof value === "bigint" && value >= 0n && value < (1n << 256n)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(value)) return BigInt(value);
  return undefined;
}

/** Can the execution fee plus reported L1 fee cover every reported fee term? */
export function receiptFeeTermsCovered(chainId: number, receipt: Record<string, unknown>): boolean {
  const ordinary = typeof receipt.type === "string" && ordinaryTypes.has(receipt.type);
  if (receipt.type != null && !ordinary) return false;
  if (extraFeeTerms.some(key => receipt[key] != null && quantity(receipt[key]) !== 0n)) return false;
  if (receipt.daFootprintGasScalar == null) return receipt.blobGasUsed == null || quantity(receipt.blobGasUsed) === 0n;

  // OP Jovian reuses blobGasUsed for a transaction's estimated compressed bytes times a uint16 scalar.
  // Both fields belong to this receipt. A footprint has no separately payable price.
  if (!isBaseChain(chainId) || !ordinary) return false;
  const scalar = quantity(receipt.daFootprintGasScalar), footprint = quantity(receipt.blobGasUsed);
  if (scalar === undefined || scalar === 0n || scalar > 65535n || footprint === undefined) return false;
  return footprint >= fjordMinTransactionBytes * scalar && footprint % scalar === 0n;
}
