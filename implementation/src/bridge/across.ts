import { decodeAbiParameters, decodeFunctionData, hexToNumber, isAddressEqual, parseAbi, size, slice, type Address, type Hex } from "viem";
import { z } from "zod";
import type { Call } from "../markets/types.ts";
import type { BridgeAddresses } from "./addresses.ts";
import { bytes32ToAddress, HYPERCORE_PERPS_DEX } from "./cctp.ts";
import { errorLine } from "./types.ts";

/**
 * Across Swap API, EVM chain (Base or Ethereum) → HyperCore perps (https://docs.across.to/introduction/hypercore). The API returns
 * calldata; nothing from it is sent before {@link checkAcrossDeposit} has decoded it and checked every field
 * that decides where the money goes against pinned addresses.
 */

export const spokePoolAbi = parseAbi([
  "function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes message) payable",
  "event FundsDeposited(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 indexed destinationChainId, uint256 indexed depositId, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes32 indexed depositor, bytes32 recipient, bytes32 exclusiveRelayer, bytes message)",
]);

const acrossQuoteSchema = z.looseObject({
  crossSwapType: z.string().optional(),
  checks: z.looseObject({ allowance: z.looseObject({ token: z.string(), spender: z.string() }) }).optional(),
  steps: z.looseObject({ bridge: z.looseObject({ provider: z.string().optional() }).optional() }).optional(),
  inputAmount: z.string(),
  expectedOutputAmount: z.string(),
  minOutputAmount: z.string(),
  /** Seconds. */
  expectedFillTime: z.number(),
  swapTx: z.looseObject({ chainId: z.number(), to: z.string(), data: z.string(), value: z.string().optional() }),
  id: z.string().optional(),
});

export interface AcrossOptions {
  apiKey?: string;
  integratorId?: string;
  timeoutMs?: number;
}

const requireAcross = (a: BridgeAddresses) => {
  if (!a.across) throw new Error("Across has no route to HyperCore on this network");
  return a.across;
};

/** GET an Across API path; null on 404. */
async function acrossGet(a: BridgeAddresses, path: string, params: Record<string, string>, o: AcrossOptions): Promise<unknown | null> {
  const res = await fetch(`${requireAcross(a).api}${path}?${new URLSearchParams(params)}`, {
    headers: { accept: "application/json", ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}) },
    signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Across ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

/** GET /swap/approval for `amount` of `inputToken` on the EVM chain to `recipient`'s HyperCore perps (USDC-PERPS). */
export async function fetchAcrossQuote(
  a: BridgeAddresses,
  p: { inputToken: Address; amount: bigint; depositor: Address; recipient: Address },
  o: AcrossOptions = {},
): Promise<unknown> {
  const across = requireAcross(a);
  const quote = await acrossGet(
    a,
    "/swap/approval",
    {
      tradeType: "exactInput",
      originChainId: String(a.evm.chainId),
      destinationChainId: String(across.hyperCoreChainId),
      inputToken: p.inputToken,
      outputToken: across.hyperCorePerpsUsdc,
      amount: p.amount.toString(),
      depositor: p.depositor,
      recipient: p.recipient,
      ...(o.integratorId ? { integratorId: o.integratorId } : {}),
    },
    o,
  );
  if (quote === null) throw new Error("Across /swap/approval: HTTP 404 (no route)");
  return quote;
}

export interface AcrossDeposit {
  /** SpokePool.deposit, decoded and checked. Approve exactly `inputAmount` of `inputToken` to `call.to` first. */
  call: Call;
  inputToken: Address;
  inputAmount: bigint;
  /** USDC (6 decimals) the HyperEVM fill hands to the deposit handler for our HyperCore perps. */
  outputAmount: bigint;
  fee: bigint;
  quoteTimestamp: number;
  fillDeadline: number;
  expectedFillSeconds: number;
  quoteId?: string;
}

export interface AcrossExpect {
  inputToken: Address;
  amount: bigint;
  depositor: Address;
  recipient: Address;
  maxFee: bigint;
  now?: number;
}

/**
 * Check a quote from the Swap API and decode its deposit transaction ({@link checkAcrossDeposit}): for the EVM
 * chain, no ETH, approval to the SpokePool. Across sometimes answers with its own CCTP route instead; that is
 * refused, since the cctp modes do the same.
 */
export function validateAcrossQuote(a: BridgeAddresses, raw: unknown, expect: AcrossExpect): AcrossDeposit {
  const across = requireAcross(a);
  const fail = (what: string): never => {
    throw new Error(`Across quote rejected: ${what}`);
  };
  const parsed = acrossQuoteSchema.safeParse(raw);
  if (!parsed.success) fail(`unexpected response shape (${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")})`);
  const q = parsed.data!;
  const tx = q.swapTx;
  if (tx.chainId !== a.evm.chainId) fail(`transaction is for chain ${tx.chainId}, expected ${a.evm.chainId}`);
  if (tx.value && BigInt(tx.value) !== 0n) fail(`transaction sends ${tx.value} wei of ETH`);
  if (isAddressEqual(tx.to as Address, a.evm.tokenMessenger)) fail(`Across chose its CCTP route (provider ${q.steps?.bridge?.provider}); use a cctp mode instead`);
  if (q.checks && !isAddressEqual(q.checks.allowance.spender as Address, across.spokePool)) fail(`approval spender ${q.checks.allowance.spender} is not the SpokePool`);
  return { ...checkAcrossDeposit(a, { to: tx.to as Address, data: tx.data as Hex }, expect), expectedFillSeconds: q.expectedFillTime, quoteId: q.id };
}

/**
 * Decode a deposit transaction and check it pays `recipient`'s HyperCore perps: sent to the pinned SpokePool,
 * from `depositor`, `amount` of `inputToken` in, USDC on HyperEVM out to Across's HyperliquidDepositHandler,
 * whose message names `recipient` and the perps dex, a fill deadline still ahead and a fee of at most `maxFee`.
 * Run on the quote and again right before signing.
 */
export function checkAcrossDeposit(a: BridgeAddresses, tx: { to: Address; data: Hex }, expect: AcrossExpect): Omit<AcrossDeposit, "expectedFillSeconds" | "quoteId"> {
  const across = requireAcross(a);
  const fail = (what: string): never => {
    throw new Error(`Across quote rejected: ${what}`);
  };
  if (!isAddressEqual(tx.to, across.spokePool)) fail(`transaction target ${tx.to} is not the Across SpokePool ${across.spokePool}`);
  let args: readonly unknown[];
  try {
    const decoded = decodeFunctionData({ abi: spokePoolAbi, data: tx.data });
    if (decoded.functionName !== "deposit") fail(`calls ${decoded.functionName}, expected deposit`);
    args = decoded.args;
  } catch (err) {
    return fail(`calldata is not SpokePool.deposit (${errorLine(err)})`);
  }
  const [depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId, , quoteTimestamp, fillDeadline, , message] = args as [
    Hex, Hex, Hex, Hex, bigint, bigint, bigint, Hex, number, number, number, Hex,
  ];
  const addr = (b: Hex, what: string) => {
    try {
      return bytes32ToAddress(b);
    } catch {
      return fail(`${what} ${b} is not an EVM address`);
    }
  };
  if (!isAddressEqual(addr(depositor, "depositor"), expect.depositor)) fail(`depositor ${depositor} is not ${expect.depositor}`);
  if (!isAddressEqual(addr(inputToken, "input token"), expect.inputToken)) fail(`input token ${inputToken} is not ${expect.inputToken}`);
  if (inputAmount !== expect.amount) fail(`input amount ${inputAmount}, expected ${expect.amount}`);
  if (destinationChainId !== BigInt(across.hyperEvmChainId)) fail(`destination chain ${destinationChainId}, expected HyperEVM ${across.hyperEvmChainId}`);
  if (!isAddressEqual(addr(outputToken, "output token"), a.hyperEvm.usdc)) fail(`output token ${outputToken} is not USDC on HyperEVM`);
  if (!isAddressEqual(addr(recipient, "recipient"), across.hyperliquidDepositHandler)) fail(`recipient ${recipient} is not Across's HyperliquidDepositHandler`);
  const hc = decodeHandlerMessage(message);
  if (!isAddressEqual(hc.user, expect.recipient)) fail(`HyperCore recipient ${hc.user}, expected ${expect.recipient}`);
  if (hc.dex !== HYPERCORE_PERPS_DEX) fail(`destination dex ${hc.dex}, expected perps (0)`);
  const now = expect.now ?? Math.floor(Date.now() / 1000);
  if (fillDeadline <= now) fail(`fill deadline ${fillDeadline} has passed`);
  const fee = inputAmount - outputAmount;
  if (fee < 0n) fail(`output ${outputAmount} exceeds input ${inputAmount}`);
  if (fee > expect.maxFee) fail(`fee ${fee} is above the cap of ${expect.maxFee}`);
  return {
    call: { to: across.spokePool, data: tx.data, description: `Across deposit of ${inputAmount} → ${outputAmount} USDC to HyperCore perps of ${expect.recipient}` },
    inputToken: expect.inputToken,
    inputAmount,
    outputAmount,
    fee,
    quoteTimestamp,
    fillDeadline,
  };
}

/**
 * HyperliquidDepositHandler's message: one byte of account-activation mode (0 none, 1 from the user's funds),
 * then abi.encode(address user, uint32 destinationDex). Mode 2 (Across's donation box) carries a signature and
 * is not expected for an existing account.
 */
export function decodeHandlerMessage(message: Hex): { mode: number; user: Address; dex: number } {
  if (size(message) !== 65) throw new Error(`Across quote rejected: handler message is ${size(message)} bytes, expected 65`);
  const mode = hexToNumber(slice(message, 0, 1));
  if (mode > 1) throw new Error(`Across quote rejected: handler activation mode ${mode}`);
  const [user, dex] = decodeAbiParameters([{ type: "address" }, { type: "uint32" }], slice(message, 1));
  return { mode, user, dex };
}

const statusSchema = z.looseObject({
  status: z.string(),
  depositId: z.union([z.string(), z.number()]).optional(),
  fillTx: z.string().nullish(),
  depositRefundTxHash: z.string().nullish(),
});
export type AcrossStatus = z.infer<typeof statusSchema>;

/** GET /deposit/status; null while Across has not indexed the deposit. Status: pending | filled | expired | refunded. */
export async function fetchAcrossStatus(a: BridgeAddresses, depositId: string, o: AcrossOptions = {}): Promise<AcrossStatus | null> {
  const status = await acrossGet(a, "/deposit/status", { originChainId: String(a.evm.chainId), depositId }, o);
  return status === null ? null : statusSchema.parse(status);
}
