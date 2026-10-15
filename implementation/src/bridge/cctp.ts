import { concat, decodeFunctionData, encodeFunctionData, getAddress, hexToBigInt, hexToNumber, isAddressEqual, pad, parseAbi, size, slice, stringToHex, toHex, type Address, type Hex } from "viem";
import { z } from "zod";
import type { Call } from "../markets/types.ts";
import type { BridgeAddresses } from "./addresses.ts";

/**
 * Circle CCTP V2 pieces shared by both directions: the HyperCore forwarding hook, fee math, the burn call, message
 * decoding and the Iris API. Contract interfaces: https://developers.circle.com/cctp/references/contract-interfaces
 * and circlefin/evm-cctp-contracts (src/v2).
 */

export const tokenMessengerV2Abi = parseAbi([
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
  "event MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected)",
]);

export const messageTransmitterV2Abi = parseAbi([
  "function receiveMessage(bytes message, bytes attestation) returns (bool)",
  "function usedNonces(bytes32 nonce) view returns (uint256)",
  "event MessageSent(bytes message)",
  "event MessageReceived(address indexed caller, uint32 sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody)",
]);

/** minFinalityThreshold: fast transfers are attested at "confirmed" (1000), standard ones at "finalized" (2000). */
export const FINALITY = { fast: 1000, standard: 2000 } as const;
export type Speed = keyof typeof FINALITY;

/** HyperCore destination dex in the forwarding hook: 0 credits perps, uint32 max credits spot. */
export const HYPERCORE_PERPS_DEX = 0;
export const HYPERCORE_SPOT_DEX = 0xffffffff;

const FORWARD_MAGIC = stringToHex("cctp-forward", { size: 24 });

/**
 * Hook data asking Circle's CctpForwarder on HyperEVM to deposit the minted USDC into `recipient`'s HyperCore
 * account (https://developers.circle.com/cctp/howtos/transfer-usdc-from-ethereum-to-hypercore):
 *
 *   bytes 0–23  bytes24  "cctp-forward", zero-padded
 *   bytes 24–27 uint32   version 0
 *   bytes 28–31 uint32   data length 24
 *   bytes 32–51 address  HyperCore recipient
 *   bytes 52–55 uint32   destination dex (0 perps, 0xffffffff spot)
 */
export function encodeForwardHook(recipient: Address, dex: number = HYPERCORE_PERPS_DEX): Hex {
  if (!Number.isInteger(dex) || dex < 0 || dex > 0xffffffff) throw new Error(`dex ${dex} is not a uint32`);
  return concat([FORWARD_MAGIC, toHex(0, { size: 4 }), toHex(24, { size: 4 }), getAddress(recipient).toLowerCase() as Hex, toHex(dex, { size: 4 })]);
}

/** Inverse of {@link encodeForwardHook}; throws on anything else (another magic, version or length). */
export function decodeForwardHook(hook: Hex): { recipient: Address; dex: number } {
  if (size(hook) !== 56) throw new Error(`forward hook is ${size(hook)} bytes, expected 56`);
  if (slice(hook, 0, 24).toLowerCase() !== FORWARD_MAGIC) throw new Error("hook does not start with cctp-forward");
  if (hexToNumber(slice(hook, 24, 28)) !== 0 || hexToNumber(slice(hook, 28, 32)) !== 24) throw new Error("forward hook is not version 0 with a 24-byte payload");
  return { recipient: getAddress(slice(hook, 32, 52)), dex: hexToNumber(slice(hook, 52, 56)) };
}

export const addressToBytes32 = (a: Address): Hex => pad(getAddress(a).toLowerCase() as Hex, { size: 32 });
export const bytes32ToAddress = (b: Hex): Address => {
  if (size(b) !== 32 || hexToBigInt(slice(b, 0, 12)) !== 0n) throw new Error(`${b} is not a left-padded address`);
  return getAddress(slice(b, 12, 32));
};

// ---------------------------------------------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------------------------------------------

const irisFeesSchema = z.array(
  z.object({
    finalityThreshold: z.number().int(),
    /** Protocol fee in basis points (may be fractional, e.g. 1.3). */
    minimumFee: z.number().min(0),
    /** Forwarding fee in USDC base units; the docs call the middle value `medium`, the API returns `med`. */
    forwardFee: z
      .object({ low: z.number().int().min(0), med: z.number().int().min(0).optional(), medium: z.number().int().min(0).optional(), high: z.number().int().min(0) })
      .optional(),
  }),
);
export type IrisFees = z.infer<typeof irisFeesSchema>;

export interface CctpFee {
  /** Circle's protocol fee with a 20% margin. */
  protocolFee: bigint;
  /** Forwarding fee (destination gas + service fee), at Circle's "high" estimate. */
  forwardFee: bigint;
  /**
   * The burn's maxFee: protocolFee + forwardFee. With forwarding, everything above the actual protocol fee is spent
   * by the forwarder as destination gas and priority fee and not refunded
   * (https://developers.circle.com/cctp/concepts/forwarding-service), so the whole maxFee is the cost.
   */
  maxFee: bigint;
}

/**
 * maxFee for burning `amount` USDC base units at `finalityThreshold`, from Iris's fee table. Circle advises a
 * 10–20% margin on the protocol fee (https://developers.circle.com/cctp/concepts/fees#maximum-fee-parameter); a
 * maxFee below protocol + forwarding fee silently turns a fast transfer into a standard one.
 */
export function cctpFee(amount: bigint, fees: IrisFees, finalityThreshold: number, forward: boolean): CctpFee {
  const row = fees.find((f) => f.finalityThreshold === finalityThreshold);
  if (!row) throw new Error(`Iris returned no fee for finality ${finalityThreshold}`);
  // Basis points with two decimals → parts per million, rounded up.
  const ppm = BigInt(Math.round(row.minimumFee * 100));
  const base = (amount * ppm + 999_999n) / 1_000_000n;
  const protocolFee = (base * 12n + 9n) / 10n;
  if (forward && !row.forwardFee) throw new Error(`Iris returned no forwarding fee for finality ${finalityThreshold}`);
  const forwardFee = forward ? BigInt(row.forwardFee!.high) : 0n;
  return { protocolFee, forwardFee, maxFee: protocolFee + forwardFee };
}

// ---------------------------------------------------------------------------------------------------------------
// Burn (EVM chain → HyperCore)
// ---------------------------------------------------------------------------------------------------------------

export interface BurnParams {
  amount: bigint;
  maxFee: bigint;
  speed: Speed;
  /** HyperCore account credited by the forwarder. */
  recipient: Address;
}

/**
 * TokenMessengerV2.depositForBurnWithHook to HyperEVM with mintRecipient = destinationCaller = Circle's
 * CctpForwarder and the forwarding hook crediting `recipient`'s perps balance. All addresses come from
 * {@link BRIDGE_ADDRESSES}; nothing here is caller-supplied except the recipient and amounts.
 */
export function burnToHyperCoreCall(a: BridgeAddresses, p: BurnParams): Call {
  if (p.amount <= 0n) throw new Error("burn amount must be positive");
  if (p.maxFee >= p.amount) throw new Error(`maxFee ${p.maxFee} is not below the amount ${p.amount}`);
  const forwarder = addressToBytes32(a.hyperEvm.cctpForwarder);
  return {
    to: a.evm.tokenMessenger,
    data: encodeFunctionData({
      abi: tokenMessengerV2Abi,
      functionName: "depositForBurnWithHook",
      args: [p.amount, a.hyperEvm.domain, forwarder, a.evm.usdc, forwarder, p.maxFee, FINALITY[p.speed], encodeForwardHook(p.recipient, HYPERCORE_PERPS_DEX)],
    }),
    description: `CCTP ${p.speed} burn of ${p.amount} USDC base units to HyperCore perps of ${p.recipient} (maxFee ${p.maxFee})`,
  };
}

/**
 * Decode a burn call and check it against the pinned addresses before it is signed: TokenMessengerV2 on
 * the EVM chain, HyperEVM domain, forwarder as mintRecipient and destinationCaller, USDC, and a hook crediting
 * `recipient`'s perps. Guards against a bug anywhere between building the call and sending it.
 */
export function checkBurnCall(a: BridgeAddresses, call: Call, expect: { recipient: Address; amount: bigint; maxFee: bigint; speed: Speed }): void {
  const fail = (what: string): never => {
    throw new Error(`CCTP burn call: ${what}`);
  };
  if (!isAddressEqual(call.to, a.evm.tokenMessenger)) fail(`target ${call.to} is not TokenMessengerV2`);
  const { functionName, args } = decodeFunctionData({ abi: tokenMessengerV2Abi, data: call.data });
  if (functionName !== "depositForBurnWithHook") fail(`calls ${functionName}`);
  const [amount, domain, mintRecipient, burnToken, destinationCaller, maxFee, finality, hookData] = args;
  if (amount !== expect.amount) fail(`amount ${amount}, expected ${expect.amount}`);
  if (domain !== a.hyperEvm.domain) fail(`destination domain ${domain}`);
  if (!isAddressEqual(bytes32ToAddress(mintRecipient), a.hyperEvm.cctpForwarder)) fail("mintRecipient is not the CctpForwarder");
  if (!isAddressEqual(bytes32ToAddress(destinationCaller), a.hyperEvm.cctpForwarder)) fail("destinationCaller is not the CctpForwarder");
  if (!isAddressEqual(burnToken, a.evm.usdc)) fail(`burn token ${burnToken} is not USDC`);
  if (maxFee !== expect.maxFee || maxFee >= amount) fail(`maxFee ${maxFee}`);
  if (finality !== FINALITY[expect.speed]) fail(`minFinalityThreshold ${finality} for a ${expect.speed} transfer`);
  const hook = decodeForwardHook(hookData);
  if (!isAddressEqual(hook.recipient, expect.recipient) || hook.dex !== HYPERCORE_PERPS_DEX) fail(`hook credits ${hook.recipient} dex ${hook.dex}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------------------------

export interface CctpMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  /** Assigned by Circle: zero in the source chain's MessageSent event, set in the attested message. */
  nonce: Hex;
  sender: Hex;
  recipient: Hex;
  destinationCaller: Hex;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  body: {
    version: number;
    burnToken: Hex;
    mintRecipient: Hex;
    amount: bigint;
    messageSender: Hex;
    maxFee: bigint;
    feeExecuted: bigint;
    expirationBlock: bigint;
    hookData: Hex;
  };
}

/** Decode a CCTP V2 burn message (https://developers.circle.com/cctp/references/technical-guide#message-format). */
export function decodeMessage(message: Hex): CctpMessage {
  if (size(message) < 148 + 228) throw new Error(`CCTP message is ${size(message)} bytes, too short for a burn message`);
  const u32 = (at: number) => hexToNumber(slice(message, at, at + 4));
  const b32 = (at: number) => slice(message, at, at + 32);
  const body = slice(message, 148);
  const bu256 = (at: number) => hexToBigInt(slice(body, at, at + 32));
  return {
    version: u32(0),
    sourceDomain: u32(4),
    destinationDomain: u32(8),
    nonce: b32(12),
    sender: b32(44),
    recipient: b32(76),
    destinationCaller: b32(108),
    minFinalityThreshold: u32(140),
    finalityThresholdExecuted: u32(144),
    body: {
      version: hexToNumber(slice(body, 0, 4)),
      burnToken: slice(body, 4, 36),
      mintRecipient: slice(body, 36, 68),
      amount: bu256(68),
      messageSender: slice(body, 100, 132),
      maxFee: bu256(132),
      feeExecuted: bu256(164),
      expirationBlock: bu256(196),
      hookData: size(body) > 228 ? slice(body, 228) : "0x",
    },
  };
}

/**
 * What a burn toward HyperCore must say, checked on the message itself (the bytes Circle attests): destination
 * HyperEVM, minted to and callable only by the CctpForwarder, the hook crediting `recipient`'s perps.
 */
export function checkHyperCoreBurnMessage(a: BridgeAddresses, m: CctpMessage, expect: { recipient: Address; amount: bigint; maxFee: bigint }): void {
  const fail = (what: string) => {
    throw new Error(`CCTP burn message: ${what}`);
  };
  if (m.sourceDomain !== a.evm.domain) fail(`source domain ${m.sourceDomain}`);
  if (m.destinationDomain !== a.hyperEvm.domain) fail(`destination domain ${m.destinationDomain}, expected ${a.hyperEvm.domain}`);
  if (!isAddressEqual(bytes32ToAddress(m.destinationCaller), a.hyperEvm.cctpForwarder)) fail(`destinationCaller ${m.destinationCaller} is not the CctpForwarder`);
  if (!isAddressEqual(bytes32ToAddress(m.body.mintRecipient), a.hyperEvm.cctpForwarder)) fail(`mintRecipient ${m.body.mintRecipient} is not the CctpForwarder`);
  if (!isAddressEqual(bytes32ToAddress(m.body.burnToken), a.evm.usdc)) fail(`burn token ${m.body.burnToken} is not USDC`);
  if (m.body.amount !== expect.amount) fail(`amount ${m.body.amount}, expected ${expect.amount}`);
  if (m.body.maxFee !== expect.maxFee) fail(`maxFee ${m.body.maxFee}, expected ${expect.maxFee}`);
  const hook = decodeForwardHook(m.body.hookData);
  if (!isAddressEqual(hook.recipient, expect.recipient)) fail(`hook recipient ${hook.recipient}, expected ${expect.recipient}`);
  if (hook.dex !== HYPERCORE_PERPS_DEX) fail(`hook dex ${hook.dex}, expected perps (0)`);
}

/**
 * What a HyperCore withdrawal's burn must say before we trust (or self-mint) it: from HyperEVM to our chain, USDC
 * burned by the CoreDepositWallet, minted to `recipient`, the full withdrawn amount (Circle's fee comes off at mint).
 */
export function checkWithdrawalMessage(a: BridgeAddresses, m: CctpMessage, expect: { recipient: Address; amount: bigint }): void {
  const fail = (what: string): never => {
    throw new Error(`CCTP withdrawal message: ${what}`);
  };
  if (m.sourceDomain !== a.hyperEvm.domain || m.destinationDomain !== a.evm.domain) fail(`domains ${m.sourceDomain} → ${m.destinationDomain}`);
  if (!isAddressEqual(bytes32ToAddress(m.body.burnToken), a.hyperEvm.usdc)) fail(`burn token ${m.body.burnToken} is not HyperEVM USDC`);
  if (!isAddressEqual(bytes32ToAddress(m.body.messageSender), a.hyperEvm.coreDepositWallet)) fail(`sender ${m.body.messageSender} is not the CoreDepositWallet`);
  if (!isAddressEqual(bytes32ToAddress(m.body.mintRecipient), expect.recipient)) fail(`mintRecipient ${m.body.mintRecipient}, expected ${expect.recipient}`);
  if (m.body.amount !== expect.amount) fail(`amount ${m.body.amount}, expected ${expect.amount}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Iris API (https://developers.circle.com/api-reference/cctp/all/get-messages-v2)
// ---------------------------------------------------------------------------------------------------------------

const irisMessageSchema = z.looseObject({
  /** "0x" until attested. */
  message: z.string(),
  eventNonce: z.string().nullish(),
  /** "PENDING" (or null) until attested. */
  attestation: z.string().nullish(),
  status: z.string(),
  delayReason: z.string().nullish(),
  forwardState: z.string().nullish(),
  forwardTxHash: z.string().nullish(),
});
export type IrisMessage = z.infer<typeof irisMessageSchema>;

export interface Iris {
  fees(sourceDomain: number, destinationDomain: number, opts: { forward: boolean; hyperCoreDeposit?: boolean }): Promise<IrisFees>;
  /** Messages emitted by a source transaction; empty while Iris has not indexed it yet. */
  messages(sourceDomain: number, txHash: Hex): Promise<IrisMessage[]>;
}

/** Iris over HTTP (no key needed). 404 means "not indexed yet". Rate limit: 40 req/s, then 5 minutes blocked. */
export function createIris(baseUrl: string, timeoutMs = 15_000): Iris {
  const get = async (path: string): Promise<unknown | null> => {
    const res = await fetch(`${baseUrl}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Iris ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  return {
    async fees(src, dst, { forward, hyperCoreDeposit }) {
      const q = new URLSearchParams({ forward: String(forward), ...(hyperCoreDeposit ? { hyperCoreDeposit: "true" } : {}) });
      const raw = await get(`/v2/burn/USDC/fees/${src}/${dst}?${q}`);
      if (raw === null) throw new Error(`Iris has no fees for ${src} → ${dst}`);
      return irisFeesSchema.parse(raw);
    },
    async messages(src, txHash) {
      const raw = await get(`/v2/messages/${src}?transactionHash=${txHash}`);
      if (raw === null) return [];
      return z.object({ messages: z.array(irisMessageSchema) }).parse(raw).messages;
    },
  };
}

/** An Iris message with its attestation ready to submit. */
export const isAttested = (m: IrisMessage) => m.status === "complete" && !!m.attestation && m.attestation.startsWith("0x") && m.message !== "0x";
