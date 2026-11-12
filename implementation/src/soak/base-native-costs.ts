/** Read-only Base fee/FX producer. An allowance estimate is not a dispatch permit or an inclusion-price guarantee. */
import { parseAbi, serializeTransaction, size, type Address, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { configHash } from "../engine/types.ts";
import { digest, usdString } from "./primitives.ts";
import { nativeCostClient, type NativeCostRpc } from "./native-cost-rpc.ts";

export const BASE_GAS_ORACLE = "0x420000000000000000000000000000000000000F" as const;
const oracleAbi = parseAbi([
  "function version() view returns (string)",
  "function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns (uint256)",
]);
const feedAbi = parseAbi([
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const policySchema = z.strictObject({
  schemaVersion: z.literal(1), chainId: z.literal(8453),
  ethUsdFeed: address, sequencerFeed: address, oracleVersion: z.string().min(1).max(32),
  maxHeadAgeMs: z.number().int().min(1).max(60_000), maxAcquisitionMs: z.number().int().min(1).max(30_000),
  maxPriceAgeSeconds: z.number().int().min(1).max(3600), sequencerGraceSeconds: z.number().int().min(3600).max(86400),
  validityMs: z.number().int().min(1).max(60_000), feeUpliftBps: z.number().int().min(0).max(100_000), fxUpliftBps: z.number().int().min(0).max(10_000),
});
export type BaseNativeCostPolicy = z.infer<typeof policySchema>;
export interface BaseNativeQuote {
  schemaVersion: 1; kind: "base-native-cost-quote.v1"; requestSha256: string; policySha256: string;
  chainId: 8453; account: Address; startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  block: { number: string; hash: Hex; timestampSeconds: string };
  balanceWei: string;
  transaction: { unsignedBytes: number; worstSignedBytes: number; gas: string; maxFeePerGas: string };
  source: { oracle: typeof BASE_GAS_ORACLE; version: string; l1UpperWei: string; operatorUpperWei: string;
    ethUsdFeed: string; decimals: number; priceRound: string[]; sequencerFeed: string; sequencerRound: string[] };
  allowance: { executionWei: string; l1DataWei: string; operatorWei: string; totalWei: string; fxCeilingUsdPerEth: string; totalUsd: string };
  sha256: string;
}
const check = (ok: unknown, code: string): void => { if (!ok) throw new Error(`native-cost:${code}`); };
const uint = (n: bigint) => typeof n === "bigint" && n >= 0n && n < 2n ** 256n;
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
function freeze<T>(x: T): T { if (x && typeof x === "object") { for (const child of Object.values(x)) freeze(child); Object.freeze(x); } return x; }

/** Actual encoding, not calldata length plus an assumed fixed signature overhead. Never signs. */
export function preparedEvmEncoding(request: PreparedEvmRequest): { unsigned: Hex; worstSigned: Hex } {
  try {
  const r = structuredClone(request), { requestSha256, ...body } = r;
  check(requestSha256 === configHash(body) && r.kind === "prepared-evm-request.v1" && r.schemaVersion === 1 && r.chainId === 8453, "request-binding");
  check(time(r.nonce) && time(r.deadline) && /^0x(?:[0-9a-fA-F]{2}){0,131072}$/.test(r.data) && r.value === "0", "request-fields");
  address.parse(r.account); address.parse(r.to);
  check([r.gas, r.maxFeePerGas, r.maxPriorityFeePerGas].every(s => typeof s === "string" && /^(0|[1-9][0-9]{0,77})$/.test(s) && uint(BigInt(s))), "fee-fields");
  check(BigInt(r.gas) > 0n && BigInt(r.maxFeePerGas) > 0n && BigInt(r.maxPriorityFeePerGas) <= BigInt(r.maxFeePerGas), "fee-order");
  const tx = { type: "eip1559" as const, chainId: r.chainId, to: r.to, data: r.data, value: 0n, nonce: r.nonce,
    gas: BigInt(r.gas), maxFeePerGas: BigInt(r.maxFeePerGas), maxPriorityFeePerGas: BigInt(r.maxPriorityFeePerGas) };
  // Width-only signature. No ECDSA signature or private key is produced.
  const wide = `0x${"ff".repeat(32)}` as Hex;
  return { unsigned: serializeTransaction(tx), worstSigned: serializeTransaction(tx, { r: wide, s: wide, yParity: 1 }) };
  } catch { throw new Error("native-cost:invalid-prepared-request"); }
}

function allowanceFor(r: PreparedEvmRequest, price: bigint, decimals: number, l1: bigint, operator: bigint, p: BaseNativeCostPolicy): BaseNativeQuote["allowance"] {
  const uplift = (n: bigint) => ceil(n * BigInt(10_000 + p.feeUpliftBps), 10_000n);
  const execution = BigInt(r.gas) * BigInt(r.maxFeePerGas), l1Data = uplift(l1), op = uplift(operator), total = execution + l1Data + op;
  const fx = ceil(price * 10n ** 18n * BigInt(10_000 + p.fxUpliftBps), 10n ** BigInt(decimals) * 10_000n);
  return { executionWei: String(execution), l1DataWei: String(l1Data), operatorWei: String(op), totalWei: String(total),
    fxCeilingUsdPerEth: usdString(fx), totalUsd: usdString(ceil(total * fx, 10n ** 18n)) };
}

/** Pure historical consistency check, not fresh spendability or authentication of unowned bytes.
 * The original allowance is still an estimate: missing final receipt fees require actual cost evidence. */
export function validateRetainedBaseNativeQuote(request: PreparedEvmRequest, quote: Readonly<BaseNativeQuote>, policy: BaseNativeCostPolicy): void {
  try {
    const r = structuredClone(request), q = structuredClone(quote), p = policySchema.parse(structuredClone(policy));
    check(p.ethUsdFeed.toLowerCase() !== p.sequencerFeed.toLowerCase(), "feed-identity");
    const encoding = preparedEvmEncoding(r), { sha256, ...body } = q, s = q.source;
    check(q.schemaVersion === 1 && q.kind === "base-native-cost-quote.v1" && sha256 === digest(body) &&
      q.requestSha256 === r.requestSha256 && q.policySha256 === digest(p) && q.chainId === 8453 && q.account.toLowerCase() === r.account.toLowerCase(), "retained-binding");
    const n = (v: string): bigint => { check(typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v), "retained-units");
      const value = BigInt(v); check(uint(value), "retained-units"); return value; };
    n(q.block.number); n(q.balanceWei); const timestamp = n(q.block.timestampSeconds), blockAt = Number(timestamp * 1000n);
    check(/^0x[0-9a-fA-F]{64}$/.test(q.block.hash) && time(blockAt) && [q.startedAtUtcMs, q.completedAtUtcMs, q.notAfterUtcMs].every(time) &&
      blockAt <= q.startedAtUtcMs && q.startedAtUtcMs - blockAt < p.maxHeadAgeMs && q.startedAtUtcMs <= q.completedAtUtcMs &&
      q.completedAtUtcMs < q.notAfterUtcMs && q.completedAtUtcMs - q.startedAtUtcMs < p.maxAcquisitionMs, "retained-window");
    check(configHash(q.transaction) === configHash({ unsignedBytes: size(encoding.unsigned), worstSignedBytes: size(encoding.worstSigned), gas: r.gas, maxFeePerGas: r.maxFeePerGas }) &&
      s.oracle === BASE_GAS_ORACLE && s.version === p.oracleVersion && s.ethUsdFeed.toLowerCase() === p.ethUsdFeed.toLowerCase() &&
      s.sequencerFeed.toLowerCase() === p.sequencerFeed.toLowerCase() && Number.isSafeInteger(s.decimals) && s.decimals >= 0 && s.decimals <= 18, "retained-source");
    check(Array.isArray(s.priceRound) && s.priceRound.length === 5 && Array.isArray(s.sequencerRound) && s.sequencerRound.length === 5, "retained-rounds");
    const price = s.priceRound.map(n), seq = s.sequencerRound.map(n);
    check(price[0]! > 0n && price[1]! > 0n && price[2]! > 0n && price[2]! <= price[3]! && price[3]! <= timestamp && price[4]! >= price[0]!, "retained-price");
    check(seq[0]! > 0n && seq[1] === 0n && seq[2]! > 0n && seq[2]! <= seq[3]! && seq[3]! <= timestamp && seq[4]! >= seq[0]! &&
      timestamp - seq[2]! > BigInt(p.sequencerGraceSeconds), "retained-sequencer");
    const priceExpiry = Number(price[3]! * 1000n) + p.maxPriceAgeSeconds * 1000;
    check(time(priceExpiry) && q.notAfterUtcMs <= Math.min(r.deadline, q.startedAtUtcMs + p.validityMs, blockAt + p.maxHeadAgeMs, priceExpiry), "retained-expiry");
    check(configHash(q.allowance) === configHash(allowanceFor(r, price[1]!, s.decimals, n(s.l1UpperWei), n(s.operatorUpperWei), p)), "retained-arithmetic");
  } catch { throw Error("native-cost:invalid-retained-quote"); }
}

/**
 * One owned bounded RPC transport, no fallback-to-zero and no reusable "verified" flag. All on-chain reads use one named
 * block, whose canonical hash is rechecked. The caller must supply the journal's read-your-writes floor and must
 * bind the reviewed policy plus exact returned evidence to its durable reservation before signing.
 */
export class BaseNativeCostSource {
  readonly policy: Readonly<BaseNativeCostPolicy>;
  private readonly rpc: NativeCostRpc;
  constructor(rpc: NativeCostRpc, policy: BaseNativeCostPolicy, private readonly now: () => number = Date.now) {
    try {
      this.rpc = Object.freeze({ url: new URL(rpc.url).href, ...(rpc.dispatch && { dispatch: rpc.dispatch.bind(rpc) }) });
      check(["http:", "https:"].includes(new URL(this.rpc.url).protocol) && !new URL(this.rpc.url).hash, "rpc-configuration");
      this.policy = freeze(policySchema.parse(structuredClone(policy)));
      check(this.policy.ethUsdFeed.toLowerCase() !== this.policy.sequencerFeed.toLowerCase(), "feed-identity");
    } catch { throw new Error("native-cost:invalid-policy"); }
  }

  async quote(request: PreparedEvmRequest, options: { minimumBlock: bigint; notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<BaseNativeQuote>> {
    try { return await this.acquire(request, options); } catch { throw new Error("native-cost:quote-unavailable"); }
  }

  private async acquire(request: PreparedEvmRequest, options: { minimumBlock: bigint; notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<BaseNativeQuote>> {
    const r = freeze(structuredClone(request)), o = Object.freeze({ ...options }), p = this.policy;
    const encoding = preparedEvmEncoding(r), started = this.now(), mono = performance.now();
    check(time(started) && time(o.notAfterUtcMs) && uint(o.minimumBlock) && started < Math.min(r.deadline, o.notAfterUtcMs), "expired-request");
    const end = Math.min(started + p.maxAcquisitionMs, r.deadline, o.notAfterUtcMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController(), client = nativeCostClient(this.rpc, controller.signal);
    const cancel = () => controller.abort();
    check(o.signal === undefined || o.signal instanceof AbortSignal, "invalid-signal");
    check(!o.signal?.aborted, "aborted"); o.signal?.addEventListener("abort", cancel, { once: true });
    let finished = false;
    let budgetEnd = end;
    const current = (notAfter = end) => { const utc = this.now(), elapsed = performance.now() - mono;
      budgetEnd = Math.min(budgetEnd, notAfter);
      check(!finished && !controller.signal.aborted && time(utc) && utc >= started && utc < budgetEnd && elapsed >= 0 && elapsed < budgetEnd - started, "acquisition-expired");
      if (timer) { clearTimeout(timer); timer = setTimeout(cancel, Math.ceil(Math.min(budgetEnd - utc, budgetEnd - started - elapsed))); }
    };
    // A late RPC completion can finish reads but cannot publish an evidence object or renew its age.
    try {
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("native-cost:acquisition-expired")), { once: true });
        timer = setTimeout(cancel, end - started);
      });
      return await Promise.race([this.read(client, r, o, encoding, started, current), aborted]);
    } finally { finished = true; controller.abort(); o.signal?.removeEventListener("abort", cancel); if (timer) clearTimeout(timer); }
  }

  private async read(client: PublicClient, r: PreparedEvmRequest, o: { minimumBlock: bigint; notAfterUtcMs: number }, encoding: { unsigned: Hex; worstSigned: Hex }, started: number, current: (notAfter?: number) => void): Promise<Readonly<BaseNativeQuote>> {
    const p = this.policy;
    current();
    check(await client.getChainId() === 8453, "wrong-chain"); current();
    const block = await client.getBlock({ blockTag: "latest" }); current();
    check(block.number !== null && block.number >= o.minimumBlock && block.hash !== null && /^0x[0-9a-f]{64}$/i.test(block.hash), "block-floor");
    const blockAt = Number(block.timestamp * 1000n);
    check(time(blockAt) && blockAt <= started && started - blockAt < p.maxHeadAgeMs, "stale-head");
    const blockNumber = block.number!;
    const pin = { blockHash: block.hash!, requireCanonical: true } as const;
    // getL1FeeUpperBound expects UNSIGNED size and adds 68 itself. Passing worst SIGNED size intentionally
    // over-reserves by that padding, including all RLP prefix growth. The oracle remains an estimate, not a theorem.
    const [balance, version, l1, operator, description, decimals, price, sequencer] = await Promise.all([
      client.getBalance({ address: r.account, ...pin }),
      client.readContract({ address: BASE_GAS_ORACLE, abi: oracleAbi, functionName: "version", ...pin }),
      client.readContract({ address: BASE_GAS_ORACLE, abi: oracleAbi, functionName: "getL1FeeUpperBound", args: [BigInt(size(encoding.worstSigned))], ...pin }),
      client.readContract({ address: BASE_GAS_ORACLE, abi: oracleAbi, functionName: "getOperatorFee", args: [BigInt(r.gas)], ...pin }),
      client.readContract({ address: p.ethUsdFeed as Address, abi: feedAbi, functionName: "description", ...pin }),
      client.readContract({ address: p.ethUsdFeed as Address, abi: feedAbi, functionName: "decimals", ...pin }),
      client.readContract({ address: p.ethUsdFeed as Address, abi: feedAbi, functionName: "latestRoundData", ...pin }),
      client.readContract({ address: p.sequencerFeed as Address, abi: feedAbi, functionName: "latestRoundData", ...pin }),
    ]); current();
    check(uint(balance) && uint(l1) && uint(operator) && version === p.oracleVersion, "unsupported-fees");
    check(description === "ETH / USD" && Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 18, "price-identity");
    check(price.length === 5 && price.every(uint) && price[0] > 0n && price[1] > 0n && price[2] > 0n && price[2] <= price[3] && price[3] <= block.timestamp && price[4] >= price[0], "invalid-price-round");
    check(sequencer.length === 5 && sequencer.every(uint) && sequencer[0] > 0n && sequencer[1] === 0n && sequencer[2] > 0n && sequencer[2] <= sequencer[3] && sequencer[3] <= block.timestamp && sequencer[4] >= sequencer[0] && block.timestamp - sequencer[2] > BigInt(p.sequencerGraceSeconds), "sequencer-unavailable");
    const until = Math.min(r.deadline, o.notAfterUtcMs, started + p.validityMs, blockAt + p.maxHeadAgeMs, Number(price[3] * 1000n) + p.maxPriceAgeSeconds * 1000);
    current(until);
    const [sameBlock, chainId] = await Promise.all([client.getBlock({ blockNumber }), client.getChainId()]); current();
    check(chainId === 8453 && sameBlock.hash === block.hash && sameBlock.number === blockNumber && sameBlock.timestamp === block.timestamp, "block-changed");
    const completed = this.now(); check(time(completed) && completed < until, "stale-quote");
    const body: Omit<BaseNativeQuote, "sha256"> = { schemaVersion: 1, kind: "base-native-cost-quote.v1", requestSha256: r.requestSha256, policySha256: digest(p), chainId: 8453,
      account: r.account, startedAtUtcMs: started, completedAtUtcMs: completed, notAfterUtcMs: until,
      block: { number: String(blockNumber), hash: block.hash!, timestampSeconds: String(block.timestamp) }, balanceWei: String(balance),
      transaction: { unsignedBytes: size(encoding.unsigned), worstSignedBytes: size(encoding.worstSigned), gas: r.gas, maxFeePerGas: r.maxFeePerGas },
      source: { oracle: BASE_GAS_ORACLE, version, l1UpperWei: String(l1), operatorUpperWei: String(operator), ethUsdFeed: p.ethUsdFeed, decimals,
        priceRound: price.map(String), sequencerFeed: p.sequencerFeed, sequencerRound: sequencer.map(String) },
      allowance: allowanceFor(r, price[1], decimals, l1, operator, p) };
    const result = freeze({ ...body, sha256: digest(body) }); validateRetainedBaseNativeQuote(r, result, p);
    current(); return result;
  }
}
