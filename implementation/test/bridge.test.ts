import { mockBridgeFixture } from "./bridge-fixtures.ts";
import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const primaryActor = disposableAccountFromKey(generateDisposableKey()).address;
const alternativeActor = disposableAccountFromKey(generateDisposableKey()).address;
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExchangeClient, type InfoClient } from "@nktkas/hyperliquid";
import { ApiRequestError } from "@nktkas/hyperliquid/api/exchange";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  getAddress,
  keccak256,
  pad,
  parseAbiParameters,
  parseTransaction,
  serializeTransaction,
  slice,
  stringToHex,
  toEventSelector,
  toHex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionSerializable,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bridgeTransactions, NonceAllocator } from "../src/chain/nonce.ts";
import { decodeHandlerMessage, spokePoolAbi, validateAcrossQuote } from "../src/bridge/across.ts";
import { bridgeAddresses, CCTP_CHAINS, type BridgeAddresses, type BridgeNetwork, type EvmChain } from "../src/bridge/addresses.ts";
import { BRIDGE_RECEIPT_WAIT_MS, HyperCoreBridge, type HyperCoreBridgeDeps } from "../src/bridge/bridge.ts";
import {
  burnToHyperCoreCall,
  cctpFee,
  checkBurnCall,
  checkHyperCoreBurnMessage,
  checkWithdrawalMessage,
  decodeForwardHook,
  decodeMessage,
  encodeForwardHook,
  HYPERCORE_SPOT_DEX,
  messageTransmitterV2Abi,
  tokenMessengerV2Abi,
  type Iris,
  type IrisFees,
  type IrisMessage,
} from "../src/bridge/cctp.ts";
import { BRIDGE_DEFAULTS, bridgeConfigSchema, bridgeEnvSchema, feeCap, type BridgeConfig } from "../src/bridge/config.ts";
import { FakeBridge } from "../src/bridge/fake.ts";
import { systemTxHash, type SystemTx } from "../src/bridge/hypercore.ts";
import { BRIDGE_KIND, TransferInFlightError } from "../src/bridge/types.ts";
import type { Call } from "../src/markets/types.ts";
import { Journal } from "../src/state/journal.ts";

const ME: Address = primaryActor;
const tmpJournal = () => new Journal(join(mkdtempSync(join(tmpdir(), "lfa-bridge-")), "journal.ndjson"));
const hash = (n: number): Hex => pad(toHex(n), { size: 32 });

// ---------------------------------------------------------------------------------------------------------------
// Pinned addresses
// ---------------------------------------------------------------------------------------------------------------

test("addresses: pinned per network and chain, as Circle and Across publish them", () => {
  const main = { tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d", messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64" };
  const test_ = { tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA", messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" };
  assert.deepEqual(CCTP_CHAINS, {
    mainnet: {
      base: { key: "base", name: "Base", chainId: 8453, domain: 6, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", ...main },
      ethereum: { key: "ethereum", name: "Ethereum", chainId: 1, domain: 0, usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", ...main },
    },
    testnet: {
      base: { key: "base", name: "Base Sepolia", chainId: 84532, domain: 6, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", ...test_ },
      ethereum: { key: "ethereum", name: "Ethereum Sepolia", chainId: 11155111, domain: 0, usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", ...test_ },
    },
  });
  const m = bridgeAddresses("mainnet", "base");
  assert.equal(m.iris, "https://iris-api.circle.com");
  assert.deepEqual(m.hyperEvm, {
    name: "HyperEVM",
    chainId: 999,
    domain: 19,
    usdc: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
    ...main,
    cctpForwarder: "0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757",
    coreDepositWallet: "0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24",
    rpcUrl: "https://rpc.hyperliquid.xyz/evm",
  });
  assert.deepEqual(m.across, {
    api: "https://app.across.to/api",
    spokePool: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64",
    hyperliquidDepositHandler: "0xbFB53E9C8acCe6D6aC54885A8e33A7Aec95427D5",
    hyperCoreChainId: 1337,
    hyperEvmChainId: 999,
    hyperCorePerpsUsdc: "0x2100000000000000000000000000000000000000",
  });
  assert.equal(bridgeAddresses("mainnet", "ethereum").across!.spokePool, "0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5");
  const t = bridgeAddresses("testnet", "base");
  assert.equal(t.iris, "https://iris-api-sandbox.circle.com");
  assert.equal(t.hyperEvm.chainId, 998);
  assert.equal(t.hyperEvm.cctpForwarder, "0x02e39ECb8368b41bF68FF99ff351aC9864e5E2a2");
  assert.equal(t.hyperEvm.coreDepositWallet, "0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206");
  assert.equal(t.hyperEvm.usdc, "0x2B3370eE501B4a559b57D449569354196457D8Ab");
  assert.equal(t.across, undefined); // no Across testnet route to HyperCore
  // Every address is checksummed (a typo in one character would fail here).
  for (const net of ["mainnet", "testnet"] as const) {
    for (const chain of ["base", "ethereum"] as const) {
      const a = bridgeAddresses(net, chain);
      for (const v of [a.evm.usdc, a.evm.tokenMessenger, a.evm.messageTransmitter, a.hyperEvm.usdc, a.hyperEvm.cctpForwarder, a.hyperEvm.coreDepositWallet]) assert.equal(getAddress(v), v);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Forwarding hook
// ---------------------------------------------------------------------------------------------------------------

/** Circle's reference encoder, verbatim from developers.circle.com/cctp/howtos/transfer-usdc-from-ethereum-to-hypercore. */
function circleEncodeForwardHookData(hyperCoreMintRecipient?: `0x${string}`, hyperCoreDestinationDex: number = 0): `0x${string}` {
  const magicHex = Buffer.from("cctp-forward", "utf-8").toString("hex").padEnd(48, "0");
  const version = "00000000";
  if (!hyperCoreMintRecipient) return `0x${magicHex}${version}00000000`;
  const address = hyperCoreMintRecipient.slice(2).toLowerCase();
  const dex = (hyperCoreDestinationDex >>> 0).toString(16).padStart(8, "0");
  return `0x${magicHex}${version}00000018${address}${dex}`;
}

test("forward hook: Circle's byte layout (magic, version 0, length 24, recipient, dex)", () => {
  const hook = encodeForwardHook(ME);
  assert.equal(
    hook,
    "0x" +
      "636374702d666f7277617264" + "000000000000000000000000" + // "cctp-forward" padded to 24 bytes
      "00000000" + // version 0
      "00000018" + // 24 bytes follow
      ME.slice(2).toLowerCase() + // HyperCore recipient
      "00000000", // dex 0 = perps
  );
  assert.equal(hook, circleEncodeForwardHookData(ME, 0));
  assert.equal(encodeForwardHook(ME, HYPERCORE_SPOT_DEX), circleEncodeForwardHookData(ME, 4294967295));
  assert.deepEqual(decodeForwardHook(hook), { recipient: ME, dex: 0 });
  // The synthetic hook built for a USDC → HyperCore spot route (CCTP) matches ours byte for byte.
  const across = decodeFunctionData({ abi: tokenMessengerV2Abi, data: mockBridgeFixture("across-usdc-to-hypercore-spot-cctp.json", ME).swapTx.data }).args;
  assert.equal(across[7], encodeForwardHook(ME, HYPERCORE_SPOT_DEX));
  assert.equal(across[2], pad(bridgeAddresses("mainnet", "ethereum").hyperEvm.cctpForwarder.toLowerCase() as Hex, { size: 32 }));
  assert.equal(across[4], across[2]); // destinationCaller = mintRecipient = CctpForwarder
});

test("forward hook decoding rejects other hooks", () => {
  const hook = encodeForwardHook(ME);
  assert.throws(() => decodeForwardHook(circleEncodeForwardHookData()), /32 bytes, expected 56/);
  assert.throws(() => decodeForwardHook(`0x${"00".repeat(56)}`), /does not start with cctp-forward/);
  // Bytes 24–27 (hex characters 50–57 after "0x") hold the version.
  assert.throws(() => decodeForwardHook(`${hook.slice(0, 50)}00000001${hook.slice(58)}` as Hex), /version 0/);
  assert.throws(() => encodeForwardHook(ME, -1), /not a uint32/);
});

// ---------------------------------------------------------------------------------------------------------------
// Fees and the burn call
// ---------------------------------------------------------------------------------------------------------------

/** A copy of a burn call with argument `i` replaced. */
function tamperedBurn(call: Call, i: number, value: unknown): Call {
  const args = [...decodeFunctionData({ abi: tokenMessengerV2Abi, data: call.data }).args] as unknown[];
  args[i] = value;
  return { ...call, data: encodeFunctionData({ abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook", args: args as never }) };
}

const BASE_FEES: IrisFees = [
  // Iris mainnet, 6 → 19 with forward=true&hyperCoreDeposit=true, 2026-10-15.
  { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 230691, med: 243699, high: 256706 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 230691, med: 243699, high: 256706 } },
];

test("cctp fee: protocol fee in bps with a 20% margin (rounded up) plus Circle's high forwarding estimate", () => {
  // Circle's example: 10 USDC at 1 bp = 0.001 USDC, +20% = 0.0012.
  const eth = cctpFee(10_000_000n, [{ finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 211203, med: 216109, high: 221014 } }], 1000, true);
  assert.deepEqual(eth, { protocolFee: 1200n, forwardFee: 221014n, maxFee: 222214n });
  // Base fast is 1.3 bps: 10,000 USDC → 1.3 USDC → 1.56 with the margin.
  assert.deepEqual(cctpFee(10_000_000_000n, BASE_FEES, 1000, true), { protocolFee: 1_560_000n, forwardFee: 256706n, maxFee: 1_816_706n });
  // Standard: no protocol fee, only forwarding.
  assert.deepEqual(cctpFee(10_000_000_000n, BASE_FEES, 2000, true), { protocolFee: 0n, forwardFee: 256706n, maxFee: 256706n });
  // Rounding is up, never down: 1 base unit at 1.3 bps still pays 1 (+20% → 2).
  assert.equal(cctpFee(1n, BASE_FEES, 1000, false).protocolFee, 2n);
  assert.throws(() => cctpFee(1n, BASE_FEES, 1500, true), /no fee for finality 1500/);
  assert.throws(() => cctpFee(1n, [{ finalityThreshold: 1000, minimumFee: 1 }], 1000, true), /no forwarding fee/);
  // The cap: maxFeeUsd fixed + maxFeeBps of the amount.
  assert.equal(feeCap({ maxFeeUsd: 2, maxFeeBps: 10 }, 10_000_000_000n), 2_000_000n + 10_000_000n);
  assert.equal(feeCap({ maxFeeUsd: 0.5, maxFeeBps: 1.5 }, 1_000_000_000n), 500_000n + 150_000n);
});

test("config: the defaults parse; Across env vars are optional, empty counts as unset, and the integrator id is 2 bytes", () => {
  assert.deepEqual(bridgeConfigSchema.parse(BRIDGE_DEFAULTS), BRIDGE_DEFAULTS);
  assert.throws(() => bridgeConfigSchema.parse({ ...BRIDGE_DEFAULTS, mode: "relay" }));
  assert.deepEqual(bridgeEnvSchema.parse({ ACROSS_API_KEY: "", ACROSS_INTEGRATOR_ID: "" }), { ACROSS_API_KEY: undefined, ACROSS_INTEGRATOR_ID: undefined });
  assert.equal(bridgeEnvSchema.parse({ ACROSS_INTEGRATOR_ID: "0xdead" }).ACROSS_INTEGRATOR_ID, "0xdead");
  assert.throws(() => bridgeEnvSchema.parse({ ACROSS_INTEGRATOR_ID: "dead" }), /2-byte hex id/);
});

for (const chain of ["base", "ethereum"] as const) {
  test(`burn call (${chain}): TokenMessengerV2, domain 19, forwarder as mintRecipient and caller, hook to our perps`, () => {
    const a = bridgeAddresses("mainnet", chain);
    const p = { amount: 1_000_000_000n, maxFee: 400_000n, speed: "fast" as const, recipient: ME };
    const call = burnToHyperCoreCall(a, p);
    assert.equal(call.to, a.evm.tokenMessenger);
    const [amount, domain, mintRecipient, burnToken, caller, maxFee, finality, hook] = decodeFunctionData({ abi: tokenMessengerV2Abi, data: call.data }).args;
    assert.deepEqual([amount, domain, burnToken, maxFee, finality], [1_000_000_000n, 19, a.evm.usdc, 400_000n, 1000]);
    assert.equal(getAddress(`0x${mintRecipient.slice(26)}`), a.hyperEvm.cctpForwarder);
    assert.equal(caller, mintRecipient);
    assert.deepEqual(decodeForwardHook(hook), { recipient: ME, dex: 0 });
    checkBurnCall(a, call, p);
    assert.equal(decodeFunctionData({ abi: tokenMessengerV2Abi, data: burnToHyperCoreCall(a, { ...p, speed: "standard" }).data }).args[6], 2000);
    // Tampering with any argument is caught before signing.
    const other = alternativeActor;
    const reject = (i: number, value: unknown, re: RegExp) => assert.throws(() => checkBurnCall(a, tamperedBurn(call, i, value), p), re);
    reject(0, p.amount + 1n, /amount 1000000001, expected 1000000000/);
    reject(1, 3, /destination domain 3/);
    reject(2, b32(other), /mintRecipient is not the CctpForwarder/);
    reject(3, other, /burn token 0x[0-9a-fA-F]{40} is not USDC/);
    reject(4, b32(other), /destinationCaller is not the CctpForwarder/);
    reject(5, p.maxFee + 1n, /maxFee 400001/);
    reject(7, encodeForwardHook(other), /hook credits 0x[0-9a-fA-F]{40} dex 0/);
    reject(7, encodeForwardHook(ME, HYPERCORE_SPOT_DEX), /hook credits 0x[0-9a-fA-F]{40} dex 4294967295/);
    assert.throws(() => checkBurnCall(a, { ...call, to: other }, p), /not TokenMessengerV2/);
    assert.throws(() => checkBurnCall(a, call, { ...p, speed: "standard" }), /minFinalityThreshold 1000/);
    assert.throws(() => burnToHyperCoreCall(a, { ...p, maxFee: p.amount }), /not below the amount/);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------------------------

interface TestMessage {
  sourceDomain: number;
  destinationDomain: number;
  nonce: Hex;
  sender: Address;
  recipient: Address;
  destinationCaller: Address;
  finality: number;
  burnToken: Address;
  mintRecipient: Address;
  amount: bigint;
  messageSender: Address;
  maxFee: bigint;
  feeExecuted: bigint;
  hookData: Hex;
}
const b32 = (a: Address) => pad(a, { size: 32 });
/** A CCTP V2 burn message, laid out as MessageV2 + BurnMessageV2 (what the source chain emits and Circle attests). */
function encodeMessage(m: TestMessage): Hex {
  return encodePacked(
    ["uint32", "uint32", "uint32", "bytes32", "bytes32", "bytes32", "bytes32", "uint32", "uint32", "uint32", "bytes32", "bytes32", "uint256", "bytes32", "uint256", "uint256", "uint256", "bytes"],
    [1, m.sourceDomain, m.destinationDomain, m.nonce, b32(m.sender), b32(m.recipient), b32(m.destinationCaller), m.finality, m.finality, 1, b32(m.burnToken), b32(m.mintRecipient), m.amount, b32(m.messageSender), m.maxFee, m.feeExecuted, 0n, m.hookData],
  );
}
const toHyperCoreMessage = (a: BridgeAddresses, amount: bigint, maxFee: bigint, nonce: Hex = hash(0)): TestMessage => ({
  sourceDomain: a.evm.domain,
  destinationDomain: 19,
  nonce,
  sender: a.evm.tokenMessenger,
  recipient: a.hyperEvm.tokenMessenger,
  destinationCaller: a.hyperEvm.cctpForwarder,
  finality: 1000,
  burnToken: a.evm.usdc,
  mintRecipient: a.hyperEvm.cctpForwarder,
  amount,
  messageSender: ME,
  maxFee,
  feeExecuted: 0n,
  hookData: encodeForwardHook(ME),
});

test("burn message: decoded field by field, and every field that routes the money is checked", () => {
  const a = bridgeAddresses("mainnet", "base");
  const msg = toHyperCoreMessage(a, 5_000_000n, 300_000n, hash(77));
  const d = decodeMessage(encodeMessage(msg));
  assert.deepEqual([d.version, d.sourceDomain, d.destinationDomain, d.nonce, d.minFinalityThreshold], [1, 6, 19, hash(77), 1000]);
  assert.deepEqual([d.body.amount, d.body.maxFee, d.body.hookData], [5_000_000n, 300_000n, encodeForwardHook(ME)]);
  const expect = { recipient: ME, amount: 5_000_000n, maxFee: 300_000n };
  checkHyperCoreBurnMessage(a, d, expect);
  const other = alternativeActor;
  const bad = (m: Partial<TestMessage>) => decodeMessage(encodeMessage({ ...msg, ...m }));
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ destinationDomain: 3 }), expect), /destination domain 3/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ mintRecipient: other }), expect), /mintRecipient .* is not the CctpForwarder/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ destinationCaller: zeroAddress }), expect), /destinationCaller .* is not the CctpForwarder/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ hookData: encodeForwardHook(other) }), expect), /hook recipient/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ hookData: encodeForwardHook(ME, HYPERCORE_SPOT_DEX) }), expect), /expected perps/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ amount: 1n }), expect), /amount 1/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ maxFee: 1n }), expect), /maxFee 1, expected 300000/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ sourceDomain: 0 }), expect), /source domain 0/);
  assert.throws(() => checkHyperCoreBurnMessage(a, bad({ burnToken: other }), expect), /burn token .* is not USDC/);
});

const WITHDRAWAL = mockBridgeFixture("hypercore-withdrawal-testnet.json", ME);

test("withdrawal burn: Iris's hash of the HyperEVM system transaction, and the attested message checks out", () => {
  // Hyperliquid's RPC reports the system tx with r = s = 0; Iris indexes it signed with v = 2·chainId + 36, r = 1, s = sender.
  const tx = WITHDRAWAL.systemTx as SystemTx;
  assert.notEqual(tx.hash, WITHDRAWAL.iris.sourceTxHash);
  assert.equal(systemTxHash(tx), WITHDRAWAL.iris.sourceTxHash);
  const m = decodeMessage(WITHDRAWAL.iris.messages[0].message);
  assert.deepEqual([m.sourceDomain, m.destinationDomain, m.nonce], [19, 0, WITHDRAWAL.iris.messages[0].eventNonce]);
  // Circle's fixed 1.20 USDC service fee to Ethereum, taken at mint; the burn is the full 20 USDC.
  assert.deepEqual([m.body.amount, m.body.maxFee, m.body.feeExecuted], [20_000_000n, 1_200_000n, 1_200_000n]);
  // The CoreDepositWallet's own forwarding hook carries our HyperCore address and the Hyperliquid nonce.
  assert.equal(
    m.body.hookData,
    concat([stringToHex("cctp-forward", { size: 24 }), toHex(0, { size: 4 }), toHex(28, { size: 4 }), ME.toLowerCase() as Hex, toHex(BigInt(WITHDRAWAL.hlNonce), { size: 8 })]),
  );
  const a = bridgeAddresses("testnet", "ethereum");
  checkWithdrawalMessage(a, m, { recipient: ME, amount: 20_000_000n });
  assert.throws(() => checkWithdrawalMessage(a, m, { recipient: alternativeActor, amount: 20_000_000n }), /mintRecipient/);
  assert.throws(() => checkWithdrawalMessage(bridgeAddresses("testnet", "base"), m, { recipient: ME, amount: 20_000_000n }), /domains 19 → 0/);
  // Body fields patched in place (the body starts at byte 148).
  const raw = WITHDRAWAL.iris.messages[0].message as Hex;
  const patched = (at: number, value: Hex) => decodeMessage(concat([slice(raw, 0, at), value, slice(raw, at + 32)]));
  const other = b32(alternativeActor);
  assert.throws(() => checkWithdrawalMessage(a, patched(148 + 4, other), { recipient: ME, amount: 20_000_000n }), /burn token .* is not HyperEVM USDC/);
  assert.throws(() => checkWithdrawalMessage(a, patched(148 + 68, toHex(1n, { size: 32 })), { recipient: ME, amount: 20_000_000n }), /amount 1, expected 20000000/);
  assert.throws(() => checkWithdrawalMessage(a, patched(148 + 100, other), { recipient: ME, amount: 20_000_000n }), /is not the CoreDepositWallet/);
});

// ---------------------------------------------------------------------------------------------------------------
// Across
// ---------------------------------------------------------------------------------------------------------------

const ACROSS = {
  base: mockBridgeFixture("across-base-usdc-to-hypercore-perps.json", ME),
  ethereum: mockBridgeFixture("across-usdc-to-hypercore-perps.json", ME),
};
const depositArgs = (raw: { swapTx: { data: Hex } }) => decodeFunctionData({ abi: spokePoolAbi, data: raw.swapTx.data }).args;
/** A copy of a synthetic quote with its deposit arguments changed. */
function tampered(raw: { swapTx: { data: Hex } }, change: (args: unknown[]) => void) {
  const args = [...depositArgs(raw)] as unknown[];
  change(args);
  return { ...raw, swapTx: { ...raw.swapTx, data: encodeFunctionData({ abi: spokePoolAbi, functionName: "deposit", args: args as never }) } };
}

for (const chain of ["base", "ethereum"] as const) {
  test(`Across (${chain}): the synthetic USDC → HyperCore perps quote validates; every redirect is refused`, () => {
    const a = bridgeAddresses("mainnet", chain);
    const raw = ACROSS[chain];
    const now = depositArgs(raw)[8] as number; // validate as of the quote's own timestamp
    const expect = { inputToken: a.evm.usdc, amount: 100_000_000n, depositor: ME, recipient: ME, maxFee: 1_000_000n, now };
    const dep = validateAcrossQuote(a, raw, expect);
    assert.equal(dep.call.to, a.across!.spokePool);
    assert.equal(dep.inputAmount, 100_000_000n);
    assert.equal(dep.fee, 100_000_000n - dep.outputAmount);
    assert.ok(dep.fee > 0n && dep.fee < 50_000n, `fee ${dep.fee}`); // ~1.5 bps on 100 USDC
    assert.deepEqual(decodeHandlerMessage(depositArgs(raw)[11] as Hex), { mode: 0, user: ME, dex: 0 });

    const other = alternativeActor;
    const reject = (r: unknown, re: RegExp, e = expect) => assert.throws(() => validateAcrossQuote(a, r, e), re);
    reject(tampered(raw, (x) => (x[1] = b32(other))), /not Across's HyperliquidDepositHandler/);
    reject(tampered(raw, (x) => (x[0] = b32(other))), /depositor/);
    reject(tampered(raw, (x) => (x[3] = b32(a.evm.usdc))), /output token .* is not USDC on HyperEVM/);
    reject(tampered(raw, (x) => (x[4] = 1n)), /input amount 1/);
    reject(tampered(raw, (x) => (x[6] = 1337n)), /destination chain 1337/);
    reject(tampered(raw, (x) => (x[11] = `0x00${encodeAbiParameters([{ type: "address" }, { type: "uint32" }], [other, 0]).slice(2)}`)), /HyperCore recipient/);
    reject(tampered(raw, (x) => (x[11] = `0x00${encodeAbiParameters([{ type: "address" }, { type: "uint32" }], [ME, HYPERCORE_SPOT_DEX]).slice(2)}`)), /expected perps/);
    reject({ ...raw, swapTx: { ...raw.swapTx, to: other } }, /not the Across SpokePool/);
    reject({ ...raw, swapTx: { ...raw.swapTx, value: "1" } }, /sends 1 wei/);
    reject({ ...raw, swapTx: { ...raw.swapTx, chainId: 10 } }, /chain 10/);
    reject(raw, /fee .* above the cap/, { ...expect, maxFee: 1n });
    reject(raw, /fill deadline .* has passed/, { ...expect, now: depositArgs(raw)[9] as number });
    reject({ ...raw, swapTx: undefined }, /unexpected response shape/);
    reject(tampered(raw, (x) => (x[2] = b32(other))), /input token/);
    reject(tampered(raw, (x) => (x[5] = (x[4] as bigint) + 1n)), /output 100000001 exceeds input 100000000/);
    reject(tampered(raw, (x) => (x[11] = `0x02${(x[11] as Hex).slice(4)}`)), /handler activation mode 2/);
    reject({ ...raw, checks: { allowance: { token: a.evm.usdc, spender: other } } }, /approval spender 0x[0-9a-fA-F]{40} is not the SpokePool/);
  });
}

test("Across: a quote that routes through CCTP instead is refused (the cctp modes do that directly)", () => {
  const a = bridgeAddresses("mainnet", "ethereum");
  assert.throws(
    () => validateAcrossQuote(a, mockBridgeFixture("across-usdc-to-hypercore-spot-cctp.json", ME), { inputToken: a.evm.usdc, amount: 100_000_000n, depositor: ME, recipient: ME, maxFee: 10n ** 9n }),
    /Across chose its CCTP route \(provider cctp\)/,
  );
});


// ---------------------------------------------------------------------------------------------------------------
// HyperCoreBridge: send and resume against fake chains and APIs
// ---------------------------------------------------------------------------------------------------------------

type FakeLog = { address: Address; topics: Hex[]; data: Hex };
type FakeTx = { to: Address; data: Hex; nonce?: number };

interface FakeEvmOptions {
  chainId: number;
  latestNonce?: number;
  pendingNonce?: number;
  usedNonces?: Set<string>;
  /** Receipts already on chain, by transaction hash. */
  mined?: Record<string, { status: "success" | "reverted"; logs?: FakeLog[] }>;
  /** Called for each transaction as it is mined; may return its receipt logs. */
  onSend?: (tx: FakeTx) => FakeLog[] | void;
  /** Transactions to this address are mined reverted; with `simulation`, estimating their gas fails instead. */
  reverts?: Address;
  simulation?: "reverts";
  /** Signed transactions stay pending (no receipt; waiting for one times out) until release(). */
  hold?: boolean;
  /** Broadcasting a signed transaction fails: "lost" before the node took it, "late" after. */
  broadcastFails?: "lost" | "late";
  /**
   * A load-balanced RPC: whether the `n`th read since the last approval (of any kind, from 0) is answered by a node
   * a block behind it, which shows the allowance and pending nonce from before it and does not know it. By default
   * every read is in sync.
   */
  behind?: (read: "allowance" | "tx" | "nonce" | "simulate", n: number) => boolean;
}

/** USDC allowances (by spender) and the account's next nonce, as one node sees them. */
type ChainView = { allowance: Map<Address, bigint>; nonce: number };

/**
 * An EVM chain and signer: approvals, burns, deposits and mints are signed then broadcast raw. Approvals set the
 * allowance, which the call to the spender uses up and needs to simulate. hold/broadcastFails target the source
 * or mint (approval failure/restart coverage uses the real-signature FakeChain in txlane.test.ts).
 * `log` records the reads and sends around an approval, in order.
 */
function fakeEvm(o: FakeEvmOptions) {
  const sent: FakeTx[] = [];
  const log: string[] = [];
  const receipts = new Map<string, unknown>(Object.entries(o.mined ?? {}).map(([h, r]) => [h, { transactionHash: h, logs: [], ...r }]));
  const nonces = new Map<Hex, number>();
  const broadcast = new Set<Hex>();
  const held: [FakeTx, Hex][] = [];
  let synced: ChainView = { allowance: new Map(), nonce: o.pendingNonce ?? o.latestNonce ?? 0 };
  let before = synced;
  let lastApproval: Hex | undefined;
  let reads = 0;
  const behind = (read: Parameters<NonNullable<FakeEvmOptions["behind"]>>[0]) => o.behind?.(read, reads++) ?? false;
  const change = (f: (v: ChainView) => void) => {
    const next = { allowance: new Map(synced.allowance), nonce: synced.nonce };
    f(next);
    synced = next;
  };
  const mine = (tx: FakeTx, h: Hex) => {
    const status = tx.to === o.reverts ? "reverted" : "success";
    receipts.set(h, { status, transactionHash: h, blockNumber: 1000n, gasUsed: 21_000n, effectiveGasPrice: 1n, logs: o.onSend?.(tx) ?? [] });
    if (status === "success" && tx.data.startsWith("0x095ea7b3")) {
      const action = decodeFunctionData({ abi: erc20Abi, data: tx.data });
      assert.equal(action.functionName, "approve");
      if (action.functionName !== "approve") throw new Error("expected approval");
      const [spender, amount] = action.args;
      change((v) => v.allowance.set(getAddress(spender), amount));
    } else if (status === "success" && synced.allowance.has(tx.to)) change((v) => v.allowance.delete(tx.to));
  };
  const client = {
    getChainId: async () => o.chainId,
    getTransactionCount: async ({ blockTag }: { blockTag?: string }) => {
      if (blockTag !== "pending") return o.latestNonce ?? 0;
      const { nonce } = behind("nonce") ? before : synced;
      log.push(`nonce ${nonce}`);
      return nonce;
    },
    getBlockNumber: async () => 1000n,
    // TxLane's fee rule (baseFees): 3 × the base fee + the tip.
    getBlock: async () => ({ baseFeePerGas: 1n }),
    estimateMaxPriorityFeePerGas: async () => 1n,
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (functionName === "allowance") {
        const value = (behind("allowance") ? before : synced).allowance.get(args[1] as Address) ?? 0n;
        log.push(`allowance ${value}`);
        return value;
      }
      if (functionName === "usedNonces") return o.usedNonces?.has(args[0] as string) ? 1n : 0n;
      throw new Error(`unexpected read ${functionName}`);
    },
    getTransaction: async ({ hash: h }: { hash: Hex }) => {
      const nonce = behind("tx") && h === lastApproval ? undefined : nonces.get(h);
      log.push(`tx ${nonce ?? "unknown"}`);
      if (nonce === undefined) throw new TransactionNotFoundError({ hash: h });
      return { hash: h, nonce };
    },
    estimateGas: async ({ to }: { to: Address }) => {
      if (o.simulation === "reverts" && to === o.reverts) throw new Error("execution reverted: simulated");
      // A call to a spender needs the allowance, as the simulating node sees it.
      if (synced.allowance.has(to) || before.allowance.has(to)) {
        const allowance = (behind("simulate") ? before : synced).allowance.get(to) ?? 0n;
        log.push(`simulate with allowance ${allowance}`);
        if (allowance === 0n) throw new Error("execution reverted: ERC20: transfer amount exceeds allowance");
      }
      return 100_000n;
    },
    getTransactionReceipt: async ({ hash: h }: { hash: Hex }) => {
      if (!receipts.has(h)) throw new TransactionReceiptNotFoundError({ hash: h });
      return receipts.get(h);
    },
    waitForTransactionReceipt: async ({ hash: h }: { hash: Hex }) => {
      if (!receipts.has(h)) throw new Error(`timed out waiting for ${h}`);
      return receipts.get(h);
    },
  } as unknown as PublicClient;
  const wallet = {
    account: { address: ME, type: "local", signTransaction: async (r: TransactionSerializable) => serializeTransaction(r) },
    chain: { id: o.chainId },
    sendTransaction: async () => assert.fail("bridge approvals must be signed and journaled before broadcast"),
    prepareTransactionRequest: async (r: object) => ({ ...r, chainId: o.chainId, type: "eip1559", maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
    // Unsigned bytes stand in for a signature: the hash is still fixed before the broadcast.
    signTransaction: async (r: TransactionSerializable) => serializeTransaction(r),
    sendRawTransaction: async ({ serializedTransaction: raw }: { serializedTransaction: Hex }) => {
      const isApproval = parseTransaction(raw).data?.startsWith("0x095ea7b3");
      if (!isApproval && o.broadcastFails === "lost") throw new Error("socket hang up");
      const h = keccak256(raw);
      if (!broadcast.has(h)) {
        broadcast.add(h);
        const { to, data, nonce } = parseTransaction(raw);
        const tx = { to: getAddress(to!), data: data!, nonce };
        if (isApproval) {
          [before, lastApproval, reads] = [synced, h, 0];
          const [, amount] = decodeFunctionData({ abi: erc20Abi, data: tx.data }).args;
          log.push(`approve ${amount} at nonce ${nonce}`);
        }
        sent.push(tx);
        nonces.set(h, nonce!);
        if (nonce! >= synced.nonce) change((v) => (v.nonce = nonce! + 1));
        if (!isApproval) log.push(`broadcast at nonce ${nonce}`);
        if (o.hold && !isApproval) held.push([tx, h]);
        else mine(tx, h);
      }
      if (!isApproval && o.broadcastFails === "late") throw new Error("The operation was aborted due to timeout");
      return h;
    },
  } as unknown as NonNullable<HyperCoreBridgeDeps["evm"]["wallet"]>;
  client.sendRawTransaction = wallet.sendRawTransaction.bind(wallet) as typeof client.sendRawTransaction;
  return { client, wallet, sent, log, release: () => held.splice(0).forEach(([tx, h]) => mine(tx, h)) };
}

/** Run `f` with setTimeout mocked, running every timer as soon as it is set: polls take no real time. */
async function fastForward<T>(ctx: TestContext, f: () => Promise<T>): Promise<T> {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const run = f();
    let settled = false;
    run.then(() => (settled = true), () => (settled = true));
    while (!settled) {
      await new Promise((r) => setImmediate(r));
      ctx.mock.timers.runAll();
    }
    return await run;
  } finally {
    ctx.mock.timers.reset();
  }
}

/** A signed transaction as send() journals it. */
function signedTx(chainId: number, to: Address, data: Hex, nonce: number) {
  const raw = serializeTransaction({ chainId, type: "eip1559", to, data, nonce, gas: 100_000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n });
  return { nonce, hash: keccak256(raw), raw };
}

function fakeHyperEvm(o: { chainId: number; head?: bigint; systemTxs?: Map<bigint, unknown[]>; usedNonces?: Set<string> }) {
  return {
    getChainId: async () => o.chainId,
    getBlockNumber: async () => o.head ?? 1000n,
    request: async ({ method, params }: { method: string; params: [Hex] }) => {
      if (method !== "eth_getSystemTxsByBlockNumber") throw new Error(`unexpected ${method}`);
      return o.systemTxs?.get(BigInt(params[0])) ?? [];
    },
    readContract: async ({ args }: { args: [Hex] }) => (o.usedNonces?.has(args[0]) ? 1n : 0n),
  } as unknown as PublicClient;
}

function fakeIris(o: { fees?: IrisFees; messages?: Record<string, IrisMessage[]> } = {}): Iris & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fees: async (src, dst) => {
      calls.push(`fees ${src}→${dst}`);
      return o.fees ?? BASE_FEES;
    },
    messages: async (src, tx) => {
      calls.push(`messages ${src} ${tx}`);
      return o.messages?.[tx.toLowerCase()] ?? [];
    },
  };
}

/** A Hyperliquid info client on `network` with just the calls a test needs. */
const fakeInfo = (network: BridgeNetwork, calls: Record<string, unknown> = {}) => ({ config_: { transport: { isTestnet: network === "testnet" } }, ...calls }) as unknown as InfoClient;

function makeBridge(p: {
  network?: BridgeNetwork;
  chain?: EvmChain;
  config?: Partial<BridgeConfig>;
  journal?: Journal;
  evm: ReturnType<typeof fakeEvm>;
  hyperEvm?: PublicClient;
  iris?: Iris;
  info?: InfoClient;
  exchange?: ExchangeClient;
  account?: Address;
  apis?: HyperCoreBridgeDeps["apis"];
}) {
  const journal = p.journal ?? tmpJournal();
  const network = p.network ?? "mainnet";
  const chain = p.chain ?? "base";
  // This fixture serializes unsigned transactions. Mock only signature ownership, retaining the production
  // journal collector/allocation and settlement. Real-signature coverage lives in TxLane and fork tests.
  const nonces = new NonceAllocator({ client: p.evm.client, account: ME, journal, bridge: { chain, network } });
  nonces.journaled = async () => bridgeTransactions(journal, { chain, network });
  const bridge = new HyperCoreBridge({
    network,
    chain,
    config: { ...BRIDGE_DEFAULTS, ...p.config },
    journal,
    evm: { client: p.evm.client, account: ME, wallet: p.evm.wallet, nonces },
    hyperliquid: { info: p.info ?? fakeInfo(network), account: p.account ?? ME, exchange: p.exchange },
    hyperEvm: p.hyperEvm ?? fakeHyperEvm({ chainId: network === "mainnet" ? 999 : 998 }),
    apis: { iris: p.iris ?? fakeIris(), ...p.apis },
    sleep: async () => {},
  });
  return { bridge, journal, a: bridgeAddresses(network, chain) };
}

/** Seed the journal with a transfer that got as far as `steps`. */
function seed(j: Journal, intent: Record<string, unknown>, steps: [string, Record<string, unknown>][]): string {
  const id = Journal.newId(BRIDGE_KIND);
  j.append(id, BRIDGE_KIND, "intent", { network: "mainnet", chain: "base", recipient: ME, fee: 0n, ...intent });
  for (const [step, data] of steps) j.append(id, BRIDGE_KIND, step, data);
  return id;
}

/** The journal reopened as if every step had been recorded `ms` ago. */
function aged(j: Journal, ms: number): Journal {
  j.close();
  const at = new Date(Date.now() - ms).toISOString();
  writeFileSync(j.path, readFileSync(j.path, "utf8").replace(/"at":"[^"]+"/g, `"at":"${at}"`));
  return new Journal(j.path);
}

const MESSAGE_SENT = toEventSelector("MessageSent(bytes)");
const messageSentLog = (a: BridgeAddresses, m: TestMessage): FakeLog => ({ address: a.evm.messageTransmitter, topics: [MESSAGE_SENT], data: encodeAbiParameters([{ type: "bytes" }], [encodeMessage(m)]) });

/** Plays TokenMessengerV2: a burn emits the message its arguments describe (with `alter` applied). */
const tokenMessenger =
  (a: BridgeAddresses, alter: Partial<TestMessage> = {}) =>
  (tx: FakeTx) => {
    if (tx.to !== a.evm.tokenMessenger) return;
    const [amount, , , , , maxFee] = decodeFunctionData({ abi: tokenMessengerV2Abi, data: tx.data }).args;
    return [messageSentLog(a, { ...toHyperCoreMessage(a, amount, maxFee), ...alter })];
  };

/** Plays the SpokePool: the FundsDeposited event of a deposit call. */
function fundsDeposited(a: BridgeAddresses, data: Hex, depositId: bigint): FakeLog {
  const [depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId, relayer, quoteTimestamp, fillDeadline, exclusivity, message] = decodeFunctionData({ abi: spokePoolAbi, data }).args;
  return {
    address: a.across!.spokePool,
    topics: encodeEventTopics({ abi: spokePoolAbi, eventName: "FundsDeposited", args: { destinationChainId, depositId, depositor } }) as Hex[],
    data: encodeAbiParameters(parseAbiParameters("bytes32, bytes32, uint256, uint256, uint32, uint32, uint32, bytes32, bytes32, bytes"), [
      inputToken, outputToken, inputAmount, outputAmount, quoteTimestamp, fillDeadline, exclusivity, recipient, relayer, message,
    ]),
  };
}

const rejection = (p: Promise<unknown>) => p.then(() => assert.fail("expected a rejection"), (err: unknown) => err);

test("send (Base, CCTP fast): exact approval to TokenMessengerV2, the burn signed at a pinned nonce after it and journaled before it is broadcast", async () => {
  const journal = tmpJournal();
  let journaledBeforeBurn = false;
  const a = bridgeAddresses("mainnet", "base");
  const burn = tokenMessenger(a);
  const evm = fakeEvm({
    chainId: 8453,
    pendingNonce: 7,
    onSend: (tx) => {
      if (tx.to === a.evm.tokenMessenger) journaledBeforeBurn = journal.actions(BRIDGE_KIND)[0]!.step === "sending";
      return burn(tx);
    },
  });
  // Every receipt send() waits for (the approval's, the burn's) is waited for at most BRIDGE_RECEIPT_WAIT_MS: the
  // engine's tick waits for bridgeOnce, and an emergency must not wait for a transfer.
  const waits: (number | undefined)[] = [];
  const wait = evm.client.waitForTransactionReceipt;
  evm.client.waitForTransactionReceipt = ((w: { hash: Hex; timeout?: number }) => (waits.push(w.timeout), wait(w))) as typeof wait;
  const { bridge } = makeBridge({ journal, evm });
  const q = await bridge.quote(1_000_000_000n, "toHyperCore");
  assert.deepEqual([q.route, q.chain, q.fee], ["cctp-fast", "base", 156_000n + 256_706n]); // the fee is the burn's maxFee
  const t = await bridge.send(q);
  assert.deepEqual(waits, [BRIDGE_RECEIPT_WAIT_MS, BRIDGE_RECEIPT_WAIT_MS]);
  assert.ok(BRIDGE_RECEIPT_WAIT_MS <= 30_000);
  const { tx } = journal.action(t.id)!.data as { tx: { nonce: number; hash: Hex } };
  assert.deepEqual([t.status, t.sourceTx, t.note], ["sent", tx.hash, undefined]);
  assert.ok(journaledBeforeBurn, "the write-ahead step precedes the broadcast");
  assert.equal(evm.sent.length, 2);
  assert.equal(evm.sent[0]!.to, a.evm.usdc);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: evm.sent[0]!.data }).args, [a.evm.tokenMessenger, 1_000_000_000n]);
  checkBurnCall(a, { ...evm.sent[1]!, description: "" }, { recipient: ME, amount: 1_000_000_000n, maxFee: q.fee, speed: "fast" });
  // The approval took the account's next nonce, 7; the burn the one after.
  assert.deepEqual([evm.sent[0]!.nonce, evm.sent[1]!.nonce, tx.nonce], [7, 8, 8]);
  assert.deepEqual(journal.action(t.id)!.steps.map((s) => s.step), ["intent", "approving", "approving", "sending", "sent"]);
  assert.deepEqual([journal.action(t.id)!.data.network, journal.action(t.id)!.data.chain], ["mainnet", "base"]);
});

test("send: after the approval, waits until a lagging RPC shows it; the burn is simulated and signed after, above its nonce; never shown, nothing more is sent", async (ctx) => {
  const a = bridgeAddresses("mainnet", "base");
  // As on mainnet: the first reads after the approval come from a node a block behind (no allowance, the approval
  // unknown), and here the pending nonce stays behind even when the burn is signed.
  const lagging = fakeEvm({ chainId: 8453, pendingNonce: 7, onSend: tokenMessenger(a), behind: (read, n) => read === "nonce" || n < 5 });
  const made = makeBridge({ evm: lagging });
  const t = await fastForward(ctx, async () => made.bridge.send(await made.bridge.quote(1_000_000_000n, "toHyperCore")));
  assert.deepEqual([t.status, t.note], ["sent", undefined]);
  assert.deepEqual(lagging.log, [
    "allowance 0",
    "nonce 7", // the approval also reserves and journals its nonce before broadcast
    "approve 1000000000 at nonce 7",
    ...["tx unknown", "allowance 0", "tx unknown", "allowance 0", "tx unknown", "allowance 1000000000"], // polled every 2 s
    "tx 7",
    "allowance 1000000000",
    "nonce 7", // a node still behind: the burn takes 8 all the same
    "simulate with allowance 1000000000",
    "broadcast at nonce 8",
  ]);
  assert.equal((made.journal.action(t.id)!.data.tx as { nonce: number }).nonce, 8);

  // The RPC never shows the approval: the transfer fails before anything else is sent (the allowance stays for the
  // next one).
  const blind = fakeEvm({ chainId: 8453, pendingNonce: 7, onSend: tokenMessenger(a), behind: () => true });
  const never = makeBridge({ evm: blind });
  const err = await rejection(fastForward(ctx, async () => never.bridge.send(await never.bridge.quote(1_000_000_000n, "toHyperCore"))));
  assert.ok(!(err instanceof TransferInFlightError));
  assert.match(String(err), /the approval 0x[0-9a-f]{64} was mined but the RPC has not shown it for 10 s/);
  const [failed] = never.journal.actions(BRIDGE_KIND);
  assert.deepEqual(failed!.steps.map((s) => s.step), ["intent", "approving", "approving", "failed"]);
  assert.match(failed!.data.note as string, /^nothing was bridged: the approval 0x[0-9a-f]{64} was mined but the RPC has not shown it for 10 s$/);
  assert.deepEqual([blind.sent.length, blind.log.filter((x) => x.startsWith("allowance")).length], [1, 1 + 5]);
  assert.ok(!blind.log.some((x) => x.startsWith("simulate") || x.startsWith("broadcast")));
  assert.deepEqual(never.bridge.inFlight(), []);

  // Shown, but the burn's simulation then lands on a node still behind: refused there, before anything is signed.
  const flaky = fakeEvm({ chainId: 8453, pendingNonce: 7, onSend: tokenMessenger(a), behind: (read) => read === "simulate" });
  const late = makeBridge({ evm: flaky });
  await assert.rejects(late.bridge.send(await late.bridge.quote(1_000_000_000n, "toHyperCore")), /transfer amount exceeds allowance/);
  assert.match(late.journal.actions(BRIDGE_KIND)[0]!.data.note as string, /^nothing was bridged: execution reverted: ERC20: transfer amount exceeds allowance/);
  assert.equal(flaky.sent.length, 1);
});

test("S31: a CCTP quote exactly at its fee cap is accepted; a fee one USDC base unit above is refused", async () => {
  const amount = 1_000_000_000n;
  const route = "toHyperCore";
  const standard = makeBridge({ evm: fakeEvm({ chainId: 8453 }) }).bridge;
  const { fee } = await standard.quote(amount, route);
  assert.ok(fee > 1n);
  for (const delta of [-1n, 0n, 1n]) {
    const { bridge } = makeBridge({ evm: fakeEvm({ chainId: 8453 }), config: { maxFeeUsd: Number(fee + delta) / 1e6, maxFeeBps: 0 } });
    if (delta === -1n) await assert.rejects(bridge.quote(amount, route), /above the cap/);
    else assert.equal((await bridge.quote(amount, route)).fee, fee);
  }
});

test("S31: the ordinary route floor admits a positive-net CCTP quote for the active perps recipient only", async () => {
  let active = true, perps = true, paused = false, withdrawalFee = 200_000n;
  const client = { ...fakeHyperEvm({ chainId: 999 }),
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "paused") return paused;
      if (functionName === "enabledDestinationDexes") return perps;
      if (functionName === "isDexForwardingDisabled") return false;
      if (functionName === "calculateCrossChainWithdrawalFee") return withdrawalFee;
      throw new Error(functionName);
    },
    call: async ({ to, data }: { to: Address; data: Hex }) => {
      assert.equal(to, "0x0000000000000000000000000000000000000810");
      assert.equal(data, encodeAbiParameters([{ type: "address" }], [ME]));
      return { data: encodeAbiParameters([{ type: "bool" }], [active]) };
    },
  } as unknown as PublicClient;
  const { bridge } = makeBridge({ evm: fakeEvm({ chainId: 8453 }), hyperEvm: client,
    config: { minTransferUsd: 5, minRebalanceTransferUsd: .000001, maxFeeUsd: .5, maxFeeBps: 5 } });
  const amount = 4_932_935n;
  await assert.rejects(bridge.quote(amount, "toHyperCore"), /minimum/);
  const q = await bridge.quote(amount, "toHyperCore", "rebalance");
  assert.equal(q.amount, amount);
  assert.ok(q.fee > 0n && q.fee < q.amount);
  assert.equal(q.purpose, "rebalance");
  paused = true;
  await assert.rejects(bridge.quote(amount, "fromHyperCore", "rebalance"), /is paused/);
  await assert.rejects(bridge.send(q), /is paused/);
  paused = false;
  await assert.rejects(bridge.send({ ...q, purpose: undefined }), /configured minimum/);
  await assert.rejects(bridge.send({ ...q, route: "across" }), /different route/);
  perps = false;
  await assert.rejects(bridge.send(q), /forwarding is disabled/);
  perps = true;
  active = false;
  await assert.rejects(bridge.quote(amount, "toHyperCore", "rebalance"), /active HyperCore/);
  await assert.rejects(bridge.quote(0n, "fromHyperCore", "rebalance"), /minimum/);
  withdrawalFee = 300_000n;
  await assert.rejects(bridge.quote(withdrawalFee, "fromHyperCore", "rebalance"), /exceed the route fee/);
  assert.equal((await bridge.quote(withdrawalFee + 1n, "fromHyperCore", "rebalance")).fee, withdrawalFee);
  withdrawalFee = 600_000n;
  await assert.rejects(bridge.quote(amount, "fromHyperCore", "rebalance"), /above the cap/);
});

test("send: refuses below the minimum, above the fee cap, a stale quote, another chain's quote, or the wrong chain", async () => {
  const { bridge } = makeBridge({ evm: fakeEvm({ chainId: 8453 }) });
  await assert.rejects(bridge.quote(10_000_000n, "toHyperCore"), /below the minimum transfer of 50 USDC/);
  const { bridge: tight } = makeBridge({ evm: fakeEvm({ chainId: 8453 }), config: { maxFeeUsd: 0.1, maxFeeBps: 0 } });
  await assert.rejects(tight.quote(1_000_000_000n, "toHyperCore"), /fee up to 0\.412706 USDC .* above the cap of 0\.1 USDC/);
  const q = await bridge.quote(1_000_000_000n, "toHyperCore");
  await assert.rejects(bridge.send({ ...q, fee: 100_000_000n }), /fee up to 100 USDC is above the cap of 3 USDC/);
  await assert.rejects(bridge.send({ ...q, quotedAt: Date.now() - 6 * 60_000 }), /more than 5 minutes old/);
  await assert.rejects(bridge.send({ ...q, chain: "ethereum" }), /ethereum quote cannot be sent through the base bridge/);
  assert.throws(() => makeBridge({ evm: fakeEvm({ chainId: 1 }) }), /the base signer is on chain 1, expected 8453/);
  const wrongRpc = fakeEvm({ chainId: 8453 });
  wrongRpc.client.getChainId = async () => 1;
  const { bridge: wrongChain } = makeBridge({ evm: wrongRpc });
  await assert.rejects(wrongChain.send(q), /the base client is on chain 1, expected Base \(8453\)/);
});

test("send: a burn that fails its simulation or reverts is failed; nothing is left in flight", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const simulated = makeBridge({ evm: fakeEvm({ chainId: 8453, reverts: a.evm.tokenMessenger, simulation: "reverts" }) });
  await assert.rejects(simulated.bridge.send(await simulated.bridge.quote(1_000_000_000n, "toHyperCore")), /execution reverted: simulated/);
  assert.match(simulated.journal.actions(BRIDGE_KIND)[0]!.data.note as string, /^nothing was bridged: execution reverted/);
  // Mined but reverted: its nonce is spent, so it can never land.
  const { bridge, journal } = makeBridge({ evm: fakeEvm({ chainId: 8453, reverts: a.evm.tokenMessenger }) });
  await assert.rejects(bridge.send(await bridge.quote(1_000_000_000n, "toHyperCore")), /the burn 0x[0-9a-f]{64} reverted; nothing was bridged/);
  assert.equal(journal.actions(BRIDGE_KIND)[0]!.step, "failed");
  assert.deepEqual([simulated.bridge.inFlight(), bridge.inFlight()], [[], []]);
});

test("send: after the signed burn is journaled, an error leaves it in flight (with its id); another send waits; status() settles it by hash", async () => {
  const a = bridgeAddresses("mainnet", "base");
  // No receipt in time (e.g. a fee spike), a broadcast lost before the node took it, or one that timed out after.
  for (const extra of [{ hold: true }, { broadcastFails: "lost" }, { broadcastFails: "late", hold: true }] as const) {
    const o: FakeEvmOptions = { chainId: 8453, pendingNonce: 7, onSend: tokenMessenger(a), ...extra };
    const evm = fakeEvm(o);
    const { bridge, journal } = makeBridge({ evm });
    const err = await rejection(bridge.send(await bridge.quote(1_000_000_000n, "toHyperCore")));
    assert.ok(err instanceof TransferInFlightError, String(err));
    const { id, status } = err.transfer;
    assert.equal(status, "pending");
    const { tx } = journal.action(id)!.data as { tx: { nonce: number; hash: Hex } };
    await assert.rejects(bridge.send(await bridge.quote(1_000_000_000n, "toHyperCore")), new RegExp(`transfer ${id} has not left its source yet`));
    delete o.broadcastFails;
    // Not mined yet: the same signed bytes are broadcast again (a lost broadcast goes out now), never a new burn.
    let t = await bridge.status(id);
    assert.deepEqual([t.status, t.note], ["pending", "the transaction is still pending"]);
    assert.deepEqual(evm.sent.slice(1).map((x) => x.nonce), [8]); // the approval took 7
    evm.release();
    t = await bridge.status(id);
    assert.deepEqual([t.status, t.sourceTx, t.note], ["sent", tx.hash, "Circle has not indexed the burn yet"]);
    assert.equal(evm.sent.length, 2);
  }
});

test("resume (EVM send interrupted after its write-ahead step): settled by the journaled hash: mined, reverted, pending (sent again) or replaced", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const intent = { route: "cctp-fast", direction: "toHyperCore", amount: 1_000_000_000n, fee: 400_000n };
  const call = burnToHyperCoreCall(a, { amount: 1_000_000_000n, maxFee: 400_000n, speed: "fast", recipient: ME });
  const tx = signedTx(8453, call.to, call.data, 3);
  const sending: [string, Record<string, unknown>][] = [["sending", { tx }]];
  const burnLog = messageSentLog(a, toHyperCoreMessage(a, 1_000_000_000n, 400_000n));

  const landed = makeBridge({ evm: fakeEvm({ chainId: 8453, latestNonce: 4, mined: { [tx.hash]: { status: "success", logs: [burnLog] } } }) });
  let t = await landed.bridge.status(seed(landed.journal, intent, sending));
  assert.deepEqual([t.status, t.sourceTx, t.note], ["sent", tx.hash, "Circle has not indexed the burn yet"]);

  const reverted = makeBridge({ evm: fakeEvm({ chainId: 8453, latestNonce: 4, mined: { [tx.hash]: { status: "reverted" } } }) });
  t = await reverted.bridge.status(seed(reverted.journal, intent, sending));
  assert.deepEqual([t.status, t.note], ["failed", `the burn ${tx.hash} reverted; nothing was bridged`]);

  // Not mined and its nonce still free (e.g. a crash before the broadcast): the journaled bytes go out again.
  const pendingEvm = fakeEvm({ chainId: 8453, latestNonce: 3, onSend: tokenMessenger(a) });
  const pending = makeBridge({ evm: pendingEvm });
  const id = seed(pending.journal, intent, sending);
  t = await pending.bridge.status(id);
  assert.deepEqual([t.status, t.note], ["pending", "the transaction is still pending"]);
  assert.deepEqual(pendingEvm.sent, [{ to: call.to, data: call.data, nonce: 3 }]);
  assert.equal((await pending.bridge.status(id)).status, "sent");

  // Its nonce went to another transaction: it can never land.
  const replaced = makeBridge({ evm: fakeEvm({ chainId: 8453, latestNonce: 4 }) });
  t = await replaced.bridge.status(seed(replaced.journal, intent, sending));
  assert.deepEqual([t.status, t.note], ["failed", "nonce 3 went to another transaction, so this one can never land; nothing was bridged"]);

  // A legacy pending transaction is adopted with a deadline from its journal time, then cancelled by TxLane.
  const seeded = tmpJournal();
  const stuckId = seed(seeded, intent, sending);
  const stuck = makeBridge({ journal: aged(seeded, 16 * 60_000), evm: fakeEvm({ chainId: 8453, latestNonce: 3, hold: true }) });
  assert.equal((await stuck.bridge.status(stuckId)).note, "CHECK MANUALLY: no progress for over 15 min (the transaction is still pending)");
  assert.equal((stuck.journal.action(stuckId)!.data.txLaneKey as { cancelOf: Hex }).cancelOf, tx.hash);

  // A transfer stopped before its write-ahead step sent nothing but maybe an approval.
  const early = makeBridge({ evm: fakeEvm({ chainId: 8453 }) });
  t = await early.bridge.status(seed(early.journal, intent, []));
  assert.deepEqual([t.status, t.note], ["failed", "stopped before anything was sent; nothing was bridged"]);
});

test("resume: a burn whose nonce is used and whose receipt a lagging backend does not show yet is asked again, not called replaced (a second burn)", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const intent = { route: "cctp-fast", direction: "toHyperCore", amount: 1_000_000_000n, fee: 400_000n };
  const call = burnToHyperCoreCall(a, { amount: 1_000_000_000n, maxFee: 400_000n, speed: "fast", recipient: ME });
  const tx = signedTx(8453, call.to, call.data, 3);
  const burnLog = messageSentLog(a, toHyperCoreMessage(a, 1_000_000_000n, 400_000n));
  const evm = fakeEvm({ chainId: 8453, latestNonce: 4, mined: { [tx.hash]: { status: "success", logs: [burnLog] } } });
  const client = evm.client as unknown as { getTransactionReceipt: (p: { hash: Hex }) => Promise<unknown> };
  const receipt = client.getTransactionReceipt.bind(client);
  let hidden = 2;
  client.getTransactionReceipt = async (p) => {
    if (hidden-- > 0) throw new TransactionReceiptNotFoundError({ hash: p.hash });
    return receipt(p);
  };
  const lagging = makeBridge({ evm });
  const t = await lagging.bridge.status(seed(lagging.journal, intent, [["sending", { tx }]]));
  assert.deepEqual([t.status, t.sourceTx], ["sent", tx.hash]);
  assert.ok(hidden < 0, "asked again");
});

test("resume (CCTP to HyperCore): sent → attested → arrived as Iris and HyperEVM report, without sending anything", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const journal = tmpJournal();
  const id = seed(journal, { route: "cctp-fast", direction: "toHyperCore", amount: 1_000_000_000n, fee: 400_000n }, [["sent", { sourceTx: hash(5) }]]);
  const messages: Record<string, IrisMessage[]> = {};
  const used = new Set<string>();
  const evm = fakeEvm({ chainId: 8453 });
  const { bridge } = makeBridge({ journal, evm, iris: fakeIris({ messages }), hyperEvm: fakeHyperEvm({ chainId: 999, usedNonces: used }) });

  assert.equal((await bridge.status(id)).note, "Circle has not indexed the burn yet");
  messages[hash(5)] = [{ message: "0x", attestation: "PENDING", status: "pending_confirmations", delayReason: "insufficient_fee" }];
  assert.equal((await bridge.status(id)).note, "attestation pending_confirmations (insufficient_fee)");
  const nonce = hash(0xabc);
  const attested = encodeMessage({ ...toHyperCoreMessage(a, 1_000_000_000n, 400_000n, nonce), feeExecuted: 100_000n });
  messages[hash(5)] = [{ message: attested, attestation: "0x1234", status: "complete", forwardState: "PENDING" }];
  let t = await bridge.status(id);
  assert.deepEqual([t.status, t.messageNonce, t.note], ["attested", nonce, "waiting for Circle's forwarded mint"]);
  used.add(nonce);
  messages[hash(5)] = [{ ...messages[hash(5)]![0]!, forwardState: "COMPLETE", forwardTxHash: hash(6) }];
  t = await bridge.status(id);
  assert.deepEqual([t.status, t.destinationTx, t.note], ["arrived", hash(6), undefined]);
  assert.equal(evm.sent.length, 0);
  assert.deepEqual(bridge.inFlight(), []);
});

test("resume: a forwarded mint that does not come within 30 minutes asks for a manual check; arriving clears the note", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const nonce = hash(0xabc);
  const used = new Set<string>();
  const message = encodeMessage(toHyperCoreMessage(a, 1_000_000_000n, 400_000n, nonce));
  const messages: Record<string, IrisMessage[]> = { [hash(5)]: [{ message, attestation: "0x1234", status: "complete", forwardState: "PENDING" }] };
  const seeded = tmpJournal();
  const id = seed(seeded, { route: "cctp-fast", direction: "toHyperCore", amount: 1_000_000_000n, fee: 400_000n }, [["sent", { sourceTx: hash(5) }], ["attested", { messageNonce: nonce }]]);
  const { bridge } = makeBridge({ journal: aged(seeded, 31 * 60_000), evm: fakeEvm({ chainId: 8453 }), iris: fakeIris({ messages }), hyperEvm: fakeHyperEvm({ chainId: 999, usedNonces: used }) });
  let t = await bridge.status(id);
  assert.deepEqual([t.status, t.note], ["attested", "CHECK MANUALLY: no progress for over 30 min (waiting for Circle's forwarded mint)"]);
  used.add(nonce);
  messages[hash(5)] = [{ ...messages[hash(5)]![0]!, forwardState: "COMPLETE", forwardTxHash: hash(6) }];
  t = await bridge.status(id);
  assert.deepEqual([t.status, t.destinationTx, t.note], ["arrived", hash(6), undefined]);
});

test("forwarded mint: its nonce used before Iris reports the transaction, the transfer waits in flight for it, then arrives with it; after 3 minutes without", async () => {
  // HyperCore → Base as on mainnet: the forwarder used the nonce a second after the attestation, and Iris filled in
  // forwardTxHash a few seconds later.
  const s = withdrawalSetup({ mint: "forwarded", used: true });
  const reported = s.irisMessages[s.sourceKey]![0]!;
  s.irisMessages[s.sourceKey] = [{ ...reported, forwardState: "PENDING", forwardTxHash: null }];
  let t = await s.bridge.status(s.id);
  assert.deepEqual([t.status, t.destinationTx, t.note], ["attested", undefined, "minted; waiting for Iris to report the mint transaction"]);
  assert.deepEqual(s.bridge.inFlight().map((x) => x.id), [s.id]);
  const steps = () => s.journal.action(s.id)!.steps.map((x) => x.step);
  assert.deepEqual(steps(), ["intent", "sending", "sent", "burned", "attested", "minted"]);
  t = await s.bridge.status(s.id);
  assert.deepEqual([t.status, t.note, steps().length], ["attested", "minted; waiting for Iris to report the mint transaction", 6]); // nothing new journaled
  s.irisMessages[s.sourceKey] = [reported];
  t = await s.bridge.status(s.id);
  assert.deepEqual([t.status, t.destinationTx, t.note], ["arrived", WITHDRAWAL.iris.messages[0].forwardTxHash, undefined]);
  assert.deepEqual(steps(), ["intent", "sending", "sent", "burned", "attested", "minted", "arrived"]);
  assert.equal(s.evm.sent.length, 0);

  // Iris silent (or down) since the mint was seen: still waiting at 2 minutes (also after a restart), arrived
  // without the transaction after 3.
  const a = bridgeAddresses("mainnet", "base");
  const nonce = hash(0xabc);
  const message = encodeMessage(toHyperCoreMessage(a, 1_000_000_000n, 400_000n, nonce));
  const silent = fakeIris({ messages: { [hash(5)]: [{ message, attestation: "0x1234", status: "complete", forwardState: "PENDING" }] } });
  const down: Iris = {
    ...silent,
    messages: async () => {
      throw new Error("Iris /v2/messages: HTTP 503");
    },
  };
  for (const [ms, iris, status] of [[2 * 60_000, silent, "attested"], [2 * 60_000, down, "attested"], [3 * 60_000 + 5_000, silent, "arrived"], [3 * 60_000 + 5_000, down, "arrived"]] as const) {
    const seeded = tmpJournal();
    const intent = { route: "cctp-fast", direction: "toHyperCore", amount: 1_000_000_000n, fee: 400_000n };
    const id = seed(seeded, intent, [["sent", { sourceTx: hash(5) }], ["attested", { messageNonce: nonce }], ["minted", { note: "minted; waiting for Iris to report the mint transaction" }]]);
    const { bridge } = makeBridge({ journal: aged(seeded, ms), evm: fakeEvm({ chainId: 8453 }), iris, hyperEvm: fakeHyperEvm({ chainId: 999, usedNonces: new Set([nonce]) }) });
    t = await bridge.status(id);
    assert.deepEqual([t.status, t.destinationTx], [status, undefined], `${ms} ms`);
    assert.equal(t.note, status === "arrived" ? undefined : "minted; waiting for Iris to report the mint transaction");
  }
});

test("a message that does not check out holds the transfer in flight for a manual check: never arrived, never minted", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const nonce = hash(0xabc);
  const intent = { route: "cctp-fast", direction: "toHyperCore", amount: 1_000_000_000n, fee: 400_000n };
  const cases: [Partial<TestMessage>, RegExp][] = [
    [{ hookData: encodeForwardHook(alternativeActor) }, /hook recipient 0x[0-9a-fA-F]{40}/],
    [{ maxFee: 500_000n }, /maxFee 500000, expected 400000/], // compared with the journaled maxFee
  ];
  for (const [alter, re] of cases) {
    const message = encodeMessage({ ...toHyperCoreMessage(a, 1_000_000_000n, 400_000n, nonce), ...alter });
    const iris = fakeIris({ messages: { [hash(5)]: [{ message, attestation: "0x12", status: "complete" }] } });
    // Even with the message's nonce used on HyperEVM, it does not count as arrived.
    const { bridge, journal } = makeBridge({ evm: fakeEvm({ chainId: 8453 }), iris, hyperEvm: fakeHyperEvm({ chainId: 999, usedNonces: new Set([nonce]) }) });
    const id = seed(journal, intent, [["sent", { sourceTx: hash(5) }]]);
    for (let i = 0; i < 2; i++) {
      const t = await bridge.status(id);
      assert.equal(t.status, "sent");
      assert.match(t.note!, /^CHECK MANUALLY: CCTP burn message: /);
      assert.match(t.note!, re);
    }
    assert.deepEqual(bridge.inFlight().map((t) => t.id), [id]);
    assert.equal(journal.action(id)!.steps.length, 3); // the note is journaled once
  }

  // A withdrawal whose attested message mints to someone else is not self-minted.
  const s = withdrawalSetup({ mint: "self", recipient: alternativeActor });
  const t = await s.bridge.status(s.id);
  assert.equal(t.status, "burned");
  assert.match(t.note!, /^CHECK MANUALLY: CCTP withdrawal message: mintRecipient/);
  assert.equal(s.evm.sent.length, 0);

  // A burn whose MessageSent does not match is flagged as soon as it is sent.
  const { bridge } = makeBridge({ evm: fakeEvm({ chainId: 8453, onSend: tokenMessenger(a, { amount: 1n }) }) });
  const sent = await bridge.send(await bridge.quote(1_000_000_000n, "toHyperCore"));
  assert.equal(sent.status, "sent");
  assert.match(sent.note!, /^CHECK MANUALLY: CCTP burn message: amount 1, expected 1000000000/);
});

/** A generated withdrawal for this test account: HyperCore ledger, HyperEVM system tx, Iris and the EVM chain faked around it. */
function withdrawalSetup(o: { mint: "forwarded" | "self"; config?: "forwarded" | "self"; ledger?: boolean; used?: boolean; hold?: boolean; recipient?: Address }) {
  const message = WITHDRAWAL.iris.messages[0] as IrisMessage;
  const used = new Set<string>(o.used ? [message.eventNonce!] : []);
  const evm = fakeEvm({ chainId: 11155111, usedNonces: used, hold: o.hold, onSend: () => void used.add(message.eventNonce!) });
  const sourceKey = WITHDRAWAL.iris.sourceTxHash.toLowerCase() as string;
  const irisMessages: Record<string, IrisMessage[]> = { [sourceKey]: [message] };
  const iris = fakeIris({ messages: irisMessages });
  const info = fakeInfo("testnet", {
    userNonFundingLedgerUpdates: async () => (o.ledger === false ? [] : [{ time: WITHDRAWAL.hlNonce + 600, hash: hash(1), delta: { type: "send", nonce: WITHDRAWAL.hlNonce, amount: "20.0" } }]),
  });
  // The system tx lands two blocks after the head recorded at send time.
  const hyperEvm = fakeHyperEvm({ chainId: 998, head: 110n, systemTxs: new Map([[102n, [WITHDRAWAL.systemTx]]]) });
  const made = makeBridge({ network: "testnet", chain: "ethereum", config: { withdrawMint: o.config ?? o.mint }, evm, iris, info, hyperEvm });
  const intent = { network: "testnet", chain: "ethereum", route: "cctp-withdraw", direction: "fromHyperCore", amount: 20_000_000n, withdrawMint: o.mint, recipient: o.recipient ?? ME };
  const id = seed(made.journal, intent, [["sending", { hlNonce: WITHDRAWAL.hlNonce, hyperEvmFromBlock: 100n }]]);
  return { ...made, id, evm, used, message, irisMessages, sourceKey };
}

test("resume (HyperCore → EVM, forwarded): ledger → burn found by nonce on HyperEVM → Iris attestation → Circle's mint", async () => {
  const s = withdrawalSetup({ mint: "forwarded" });
  let t = await s.bridge.status(s.id);
  // One call walks every step whose evidence is already there; the mint is not yet seen.
  assert.deepEqual([t.status, t.sourceTx, t.messageNonce, t.note], ["attested", WITHDRAWAL.iris.sourceTxHash, s.message.eventNonce, "waiting for Circle's forwarded mint"]);
  assert.deepEqual(
    s.journal.action(s.id)!.steps.map((x) => x.step),
    ["intent", "sending", "sent", "burned", "attested", "attested"],
  );
  s.used.add(s.message.eventNonce!);
  t = await s.bridge.status(s.id);
  assert.deepEqual([t.status, t.destinationTx], ["arrived", WITHDRAWAL.iris.messages[0].forwardTxHash]);
  assert.equal(s.evm.sent.length, 0);
});

test("resume (HyperCore → EVM, self-mint): mints once, in the mode it was sent with; a mint still pending or checked twice at once is not repeated", async () => {
  const s = withdrawalSetup({ mint: "self" });
  const t = await s.bridge.status(s.id);
  assert.equal(t.status, "arrived");
  assert.equal(s.evm.sent.length, 1);
  const [message, attestation] = decodeFunctionData({ abi: messageTransmitterV2Abi, data: s.evm.sent[0]!.data }).args as [Hex, Hex];
  assert.equal(s.evm.sent[0]!.to, bridgeAddresses("testnet", "ethereum").evm.messageTransmitter);
  assert.deepEqual([message, attestation], [s.message.message, s.message.attestation]);
  assert.equal(t.destinationTx, (s.journal.action(s.id)!.data.mintTx as { hash: Hex }).hash);

  // Sent with the self-mint hook, then the config switched to forwarded: still minted (Circle will not forward it).
  const switched = withdrawalSetup({ mint: "self", config: "forwarded" });
  assert.equal((await switched.bridge.status(switched.id)).status, "arrived");
  assert.equal(switched.evm.sent.length, 1);

  // Two checks at once act once.
  const both = withdrawalSetup({ mint: "self" });
  await Promise.all([both.bridge.status(both.id), both.bridge.status(both.id)]);
  assert.equal(both.evm.sent.length, 1);

  // The mint is not mined in time: status() does not wait for it; later checks broadcast the same bytes again, never a
  // second mint.
  const slow = withdrawalSetup({ mint: "self", hold: true });
  const first = await slow.bridge.status(slow.id);
  assert.deepEqual([first.status, first.note, slow.evm.sent.length], ["attested", "the mint transaction is pending", 1]);
  const pending = await slow.bridge.status(slow.id);
  assert.deepEqual([pending.status, pending.note], ["attested", "the mint transaction is pending"]);
  await slow.bridge.status(slow.id);
  assert.equal(slow.evm.sent.length, 1);
  slow.evm.release();
  const done = await slow.bridge.status(slow.id);
  assert.deepEqual([done.status, done.destinationTx], ["arrived", (slow.journal.action(slow.id)!.data.mintTx as { hash: Hex }).hash]);
  assert.equal(slow.evm.sent.length, 1);

  // Minted by someone else (destinationCaller is zero): the used nonce means arrived, and nothing is sent.
  const again = withdrawalSetup({ mint: "self", used: true });
  assert.equal((await again.bridge.status(again.id)).status, "arrived");
  assert.equal(again.evm.sent.length, 0);
});

test("resume (HyperCore → EVM): a withdrawal Hyperliquid never recorded and nothing burned is fenced by a noop at its nonce after 15 minutes: accepted or too low, failed; duplicate, CHECK MANUALLY in flight; no signer, failed unfenced", async () => {
  const fenced: number[] = [];
  /** A testnet exchange client whose noop answers `reply` (null: accepted). */
  const exchange = (reply: string | null) =>
    ({
      config_: { transport: { isTestnet: true } },
      noop: async ({ nonce }: { nonce: number }) => {
        fenced.push(nonce);
        if (reply) throw new ApiRequestError({ status: "err", response: reply } as never, reply);
        return { status: "ok", response: { type: "default" } };
      },
    }) as unknown as ExchangeClient;
  const cases: [string | null | undefined, string, RegExp][] = [
    [null, "failed", /^Hyperliquid has no record of the withdrawal and nothing was burned; nothing left HyperCore, and a noop at its nonce fenced it out: it never will$/],
    ["Invalid nonce: nonce too low 5 < 7", "failed", /a noop at its nonce found it never seen: it never will$/],
    ["Invalid nonce: duplicate nonce 5", "pending", /^CHECK MANUALLY: the withdrawal's nonce \d+ was used \(a noop at it is a duplicate\), but neither the ledger nor HyperEVM shows it$/],
    [undefined, "failed", /^Hyperliquid has no record of the withdrawal and nothing was burned; nothing left HyperCore \(not fenced: no Hyperliquid signer\)$/],
  ];
  for (const [reply, status, note] of cases) {
    const s = withdrawalSetup({ mint: "forwarded", ledger: false });
    const hyperEvmNothing = fakeHyperEvm({ chainId: 998, head: 110n });
    const made = makeBridge({
      network: "testnet", chain: "ethereum", evm: s.evm, journal: s.journal, info: fakeInfo("testnet", { userNonFundingLedgerUpdates: async () => [] }), hyperEvm: hyperEvmNothing,
      ...(reply !== undefined && { exchange: exchange(reply) }),
    });
    const t = await made.bridge.status(s.id); // the recorded nonce is long past
    assert.equal(t.status, status, `${reply}`);
    assert.match(t.note!, note);
  }
  assert.equal(fenced.length, 3);
});

test("send (Across): the quoted deposit is checked again before signing; exact approval to the SpokePool; deposit id from FundsDeposited", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const raw = tampered(ACROSS.base, (x) => (x[9] = Math.floor(Date.now() / 1000) + 3600)); // a fill deadline still ahead
  const evm = fakeEvm({ chainId: 8453, pendingNonce: 2, onSend: (tx) => (tx.to === a.across!.spokePool ? [fundsDeposited(a, tx.data, 4242n)] : undefined) });
  const { bridge, journal } = makeBridge({ config: { mode: "across" }, evm, apis: { acrossQuote: async () => raw } });
  const q = await bridge.quote(100_000_000n, "toHyperCore");
  const t = await bridge.send(q);
  assert.deepEqual([t.route, t.status, t.depositId, t.note], ["across", "sent", "4242", undefined]);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: evm.sent[0]!.data }).args, [a.across!.spokePool, 100_000_000n]);
  assert.deepEqual(evm.sent[1], { to: a.across!.spokePool, data: raw.swapTx.data, nonce: 3 }); // the approval took 2
  assert.deepEqual(journal.action(t.id)!.steps.map((s) => s.step), ["intent", "approving", "approving", "sending", "sent"]);
  // A deposit changed after it was quoted is refused before anything is signed.
  const altered = tampered(raw, (x) => (x[1] = b32(alternativeActor))).swapTx.data;
  await assert.rejects(bridge.send({ ...q, across: { ...q.across!, call: { ...q.across!.call, data: altered } } }), /not Across's HyperliquidDepositHandler/);
  assert.equal(evm.sent.length, 2);
});

test("resume (Across): the deposit found by its hash, then the fill awaited; a refund fails; no fill or refund in 8 hours asks for a manual check", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const intent = { route: "across", direction: "toHyperCore", amount: 100_000_000n };
  const statuses: Record<string, unknown> = {};
  const data = ACROSS.base.swapTx.data as Hex;
  const tx = signedTx(8453, a.across!.spokePool, data, 1);
  const evm = fakeEvm({ chainId: 8453, latestNonce: 2, mined: { [tx.hash]: { status: "success", logs: [fundsDeposited(a, data, 77n)] } } });
  const acrossStatus = async (id: string) => (statuses[id] as never) ?? null;
  const { bridge, journal } = makeBridge({ config: { mode: "across" }, evm, apis: { acrossStatus } });
  const filled = seed(journal, intent, [["sending", { tx }]]);
  const refunded = seed(journal, intent, [["sent", { sourceTx: hash(4), depositId: "78" }]]);
  let t = await bridge.status(filled);
  assert.deepEqual([t.status, t.sourceTx, t.depositId, t.note], ["sent", tx.hash, "77", "Across has not indexed the deposit yet"]);
  statuses["77"] = { status: "pending" };
  assert.equal((await bridge.status(filled)).note, "Across: pending");
  statuses["77"] = { status: "expired" };
  assert.equal((await bridge.status(filled)).note, "fill deadline passed; Across refunds the USDC to the Base wallet");
  statuses["77"] = { status: "filled", fillTx: hash(8) };
  statuses["78"] = { status: "refunded", depositRefundTxHash: hash(9) };
  const done = await bridge.resume();
  assert.deepEqual(done.map((x) => [x.status, x.destinationTx ?? x.note]), [
    ["arrived", hash(8)],
    ["failed", `Across did not fill the deposit; refunded on Base (${hash(9)})`],
  ]);

  const seeded = tmpJournal();
  const late = seed(seeded, intent, [["sent", { sourceTx: hash(5), depositId: "79" }]]);
  statuses["79"] = { status: "expired" };
  const old = makeBridge({ config: { mode: "across" }, journal: aged(seeded, 8 * 3_600_000 + 60_000), evm: fakeEvm({ chainId: 8453 }), apis: { acrossStatus } });
  assert.equal((await old.bridge.status(late)).note, "CHECK MANUALLY: no progress for over 8 h (fill deadline passed; Across refunds the USDC to the Base wallet)");
});

const testSigningKey = generateDisposableKey();

test("send (HyperCore → EVM): sendToEvmWithData signed by the account's own key with the journaled nonce; an API wallet is refused", async () => {
  const owner = privateKeyToAccount(testSigningKey);
  const requests: { action: Record<string, unknown>; nonce: number }[] = [];
  const transport = {
    isTestnet: true,
    request: async <T,>(_endpoint: string, payload: unknown): Promise<T> => {
      requests.push(payload as (typeof requests)[number]);
      return { status: "ok", response: { type: "default" } } as T;
    },
  };
  const exchange = new ExchangeClient({ transport, wallet: owner }) as ExchangeClient;
  const iris = fakeIris({ fees: [{ finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 53_000, med: 54_000, high: 55_000 } }] });
  const made = makeBridge({ network: "testnet", chain: "base", config: { minTransferUsd: 5 }, evm: fakeEvm({ chainId: 84532 }), exchange, account: owner.address, iris });
  const q = await made.bridge.quote(20_000_000n, "fromHyperCore");
  assert.deepEqual([q.route, q.fee], ["cctp-withdraw", 200_000n]); // Circle's 0.20 service fee beats the gas estimate
  const t = await made.bridge.send(q);
  assert.equal(t.status, "sent");
  assert.equal(requests.length, 1);
  const { action, nonce } = requests[0]!;
  assert.equal(nonce, made.journal.action(t.id)!.data.hlNonce);
  assert.equal(made.journal.action(t.id)!.data.withdrawMint, "forwarded");
  assert.deepEqual(
    { ...action, signatureChainId: undefined },
    {
      type: "sendToEvmWithData",
      signatureChainId: undefined,
      hyperliquidChain: "Testnet",
      token: "USDC",
      amount: "20",
      sourceDex: "",
      destinationRecipient: ME,
      addressEncoding: "hex",
      destinationChainId: 6, // Base's CCTP domain
      gasLimit: 200_000,
      data: "0x",
      nonce,
    },
  );

  const api = makeBridge({ network: "testnet", chain: "base", config: { minTransferUsd: 5 }, evm: fakeEvm({ chainId: 84532 }), exchange, account: ME, iris });
  await assert.rejects(api.bridge.send(await api.bridge.quote(20_000_000n, "fromHyperCore")), /signed by the account's own key: signer 0x[0-9a-fA-F]{40} is not 0x[0-9a-fA-F]{40}/);
  assert.equal(requests.length, 1);
});

test("send (HyperCore → EVM): a rejection fails the transfer; a timeout leaves it in flight, found later in the ledger by its nonce", async () => {
  const owner = privateKeyToAccount(testSigningKey);
  let reply = async (): Promise<unknown> => ({ status: "err", response: "Insufficient balance for withdrawal" });
  const exchange = new ExchangeClient({ transport: { isTestnet: true, request: async <T,>() => (await reply()) as T }, wallet: owner }) as ExchangeClient;
  let ledger: number[] = [];
  const info = fakeInfo("testnet", { userNonFundingLedgerUpdates: async () => ledger.map((nonce) => ({ time: nonce, hash: hash(1), delta: { type: "send", nonce, amount: "20.0" } })) });
  const iris = fakeIris({ fees: [{ finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 1, med: 1, high: 1 } }] });
  const { bridge, journal } = makeBridge({ network: "testnet", config: { minTransferUsd: 5 }, evm: fakeEvm({ chainId: 84532 }), exchange, account: owner.address, info, iris });
  await assert.rejects(bridge.send(await bridge.quote(20_000_000n, "fromHyperCore")), /Hyperliquid rejected the withdrawal: Insufficient balance/);
  assert.equal(journal.actions(BRIDGE_KIND)[0]!.step, "failed");

  reply = async () => {
    throw new Error("The operation was aborted due to timeout");
  };
  const err = await rejection(bridge.send(await bridge.quote(20_000_000n, "fromHyperCore")));
  assert.ok(err instanceof TransferInFlightError, String(err));
  const a = journal.action(err.transfer.id)!;
  assert.equal(a.step, "sending");
  ledger = [a.data.hlNonce as number];
  const t = await bridge.status(err.transfer.id);
  assert.deepEqual([t.status, t.note], ["sent", "waiting for the burn on HyperEVM"]);
});

test("bridge: refuses Hyperliquid clients on another network and a signer that is not the account; leaves other networks' transfers alone", async () => {
  const exchange = new ExchangeClient({ transport: { isTestnet: false, request: async () => assert.fail("nothing is sent") }, wallet: privateKeyToAccount(testSigningKey) }) as ExchangeClient;
  assert.throws(() => makeBridge({ network: "testnet", evm: fakeEvm({ chainId: 84532 }), exchange }), /Hyperliquid exchange client is on mainnet, not testnet/);
  assert.throws(() => makeBridge({ network: "testnet", evm: fakeEvm({ chainId: 84532 }), info: fakeInfo("mainnet") }), /Hyperliquid info client is on mainnet, not testnet/);
  const evm = fakeEvm({ chainId: 8453 });
  (evm.wallet.account as { address: Address }).address = alternativeActor;
  assert.throws(() => makeBridge({ evm }), /signer 0x[0-9a-fA-F]{40} is not the account 0x[0-9a-fA-F]{40}/);
  Object.assign(evm.wallet.account, { address: ME, type: "json-rpc" }); // e.g. an account impersonated on anvil
  assert.throws(() => makeBridge({ evm }), /signer must be a local \(private-key\) account, not json-rpc/);
  // A testnet transfer in the journal is not the mainnet bridge's.
  const journal = tmpJournal();
  const id = seed(journal, { network: "testnet", route: "cctp-fast", direction: "toHyperCore", amount: 1n }, [["sent", { sourceTx: hash(1) }]]);
  const { bridge } = makeBridge({ journal, evm: fakeEvm({ chainId: 8453 }) });
  assert.deepEqual(bridge.inFlight(), []);
  await assert.rejects(bridge.status(id), /belongs to another bridge \(cctp-fast testnet base\)/);
});

// ---------------------------------------------------------------------------------------------------------------
// Fake bridge
// ---------------------------------------------------------------------------------------------------------------

test("fake bridge: debits on send, credits amount − fee once the delay has passed, and resumes after a restart", async () => {
  let now = 1_000;
  const journal = tmpJournal();
  const moves: string[] = [];
  const options = {
    journal,
    chain: "base" as const,
    delayMs: 5_000,
    fee: 250_000n,
    recipients: { toHyperCore: ME, fromHyperCore: ME },
    debit: async (t: { direction: string; amount: bigint }) => void moves.push(`debit ${t.direction} ${t.amount}`),
    credit: async (t: { direction: string }, amount: bigint) => void moves.push(`credit ${t.direction} ${amount}`),
    now: () => now,
  };
  const fake = new FakeBridge(options);
  const q = await fake.quote(100_000_000n, "toHyperCore");
  assert.deepEqual([q.route, q.chain, q.fee, q.etaSeconds], ["fake", "base", 250_000n, 5]);
  const t = await fake.send(q);
  assert.equal(t.status, "sent");
  now += 4_999;
  assert.equal((await fake.status(t.id)).status, "sent");
  // Restart: a new instance on the same journal picks the transfer up and delivers it once.
  const restarted = new FakeBridge(options);
  assert.equal(restarted.inFlight().length, 1);
  now += 1;
  assert.deepEqual((await restarted.resume()).map((x) => x.status), ["arrived"]);
  assert.deepEqual(await restarted.resume(), []);
  assert.deepEqual(moves, ["debit toHyperCore 100000000", "credit toHyperCore 99750000"]);
  // The real bridge leaves fake transfers alone, and vice versa.
  const { bridge } = makeBridge({ journal, evm: fakeEvm({ chainId: 8453 }) });
  assert.deepEqual(bridge.inFlight(), []);
  await assert.rejects(bridge.status(t.id), /belongs to another bridge/);
});

test("fake bridge: a check while send() is debiting leaves the transfer alone; concurrent checks credit once; another chain's bridge keeps out", async () => {
  const journal = tmpJournal();
  let credits = 0;
  let debited = () => {};
  const options = {
    journal,
    chain: "base" as const,
    delayMs: 0,
    recipients: { toHyperCore: ME, fromHyperCore: ME },
    debit: () => new Promise<void>((resolve) => (debited = resolve)),
    credit: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      credits++;
    },
  };
  const fake = new FakeBridge(options);
  const sending = fake.send(await fake.quote(100n, "toHyperCore"));
  const [open] = fake.inFlight();
  assert.equal((await fake.status(open!.id)).status, "pending"); // not failed under send()'s feet
  debited();
  const t = await sending;
  const ethereum = new FakeBridge({ ...options, chain: "ethereum" });
  assert.deepEqual(ethereum.inFlight(), []);
  await assert.rejects(ethereum.status(t.id), /belongs to another bridge \(fake base\)/);
  await Promise.all([fake.status(t.id), fake.status(t.id)]);
  assert.equal(credits, 1);
  assert.equal((await fake.status(t.id)).status, "arrived");
});
