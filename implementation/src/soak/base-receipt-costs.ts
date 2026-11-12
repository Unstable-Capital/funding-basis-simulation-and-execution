/** Source-derived native receipt costs. Never releases reservations or infers that a missing receipt did not execute. */
import { keccak256, parseAbi, parseTransaction, recoverTransactionAddress, serializeTransaction, size, type Address, type Hex, type PublicClient, type TransactionSerialized } from "viem";
import type { BaseTxKey } from "../chain/txlane.ts";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { BASE_GAS_ORACLE, BaseNativeCostSource, preparedEvmEncoding, type BaseNativeCostPolicy } from "./base-native-costs.ts";
import { nativeCostClient, type NativeCostRpc } from "./native-cost-rpc.ts";
import { digest, usdString } from "./primitives.ts";

const L1_ATTRIBUTES = "0x4200000000000000000000000000000000000015" as const;
const abi = parseAbi(["function version() view returns (string)", "function getOperatorFee(uint256 gasUsed) view returns (uint256)", "function isJovian() view returns (bool)",
  "function operatorFeeScalar() view returns (uint32)", "function operatorFeeConstant() view returns (uint64)",
  "function description() view returns (string)", "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"]);
export interface BaseReceiptCostObservation {
  schemaVersion: 1; kind: "base-receipt-cost.v1"; requestSha256: string; transactionHash: Hex; account: Address; chainId: 8453; policySha256: string;
  startedAtUtcMs: number; completedAtUtcMs: number; status: "pending" | "unavailable" | "incomplete" | "verified"; reasonCodes: string[];
  block: null | { number: string; hash: Hex; timestampSeconds: string; transactionIndex: number; confirmations: number };
  receipt: null | { outcome: "success" | "reverted"; gasUsed: string; effectiveGasPriceWei: string;
    executionWei: string; l1DataWei: string | null; operatorWei: string | null; totalWei: string | null;
    fxCeilingUsdPerEth: string | null; totalUsd: string | null; usdPricingStatus: "conservative-bounded" | null };
  source: null | { oracle: typeof BASE_GAS_ORACLE; version: string | null; isJovian: boolean | null; operatorFeeScalar: string | null; operatorFeeConstant: string | null;
    daFootprintGasUnits: string | null; ethUsdFeed: string; decimals: number | null; priceRound: string[] | null; sequencerFeed: string; sequencerRound: string[] | null };
  /** Present on newly verified observations; absence remains historical partial evidence, never fabricated. */
  verification?: { blockBaseFeeWei: string; checkedAtUtcMs: number; headNumber: string; headTimestampSeconds: string; ethUsdDescription: string;
    receiptTerms: Record<"operatorFeeScalar" | "operatorFeeConstant" | "blobGasUsed" | "blobGasPrice" | "daFootprintGasScalar" | "opGasRefund", string | null> };
  sha256: string;
}
const check = (ok: unknown): void => { if (!ok) throw new Error("native-receipt:source-unavailable"); };
const uint = (n: bigint) => typeof n === "bigint" && n >= 0n && n < 2n ** 256n;
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
const quantity = (s: unknown) => { check(typeof s === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(s)); return BigInt(s as string); };
const hash = (s: unknown): Hex => { check(typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s)); return (s as Hex).toLowerCase() as Hex; };
const addr = (s: unknown): Address => { check(typeof s === "string" && /^0x[0-9a-f]{40}$/i.test(s)); return (s as Address).toLowerCase() as Address; };
const obj = (x: unknown): Record<string, unknown> => { check(x !== null && typeof x === "object" && !Array.isArray(x)); return x as Record<string, unknown>; };
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
function freeze<T>(x: T): T { if (x && typeof x === "object") { for (const v of Object.values(x)) freeze(v); Object.freeze(x); } return x; }
function value<T>(result: PromiseSettledResult<T>): T | null { return result.status === "fulfilled" ? result.value : null; }

/** Pure complete-receipt consistency. The caller still owns canonical source provenance and signed-request authentication. */
export function validateRetainedBaseReceiptCost(request: PreparedEvmRequest, key: BaseTxKey, observation: BaseReceiptCostObservation, policy: BaseNativeCostPolicy, minimumConfirmations: number): void {
  try {
    const r = structuredClone(request), k = structuredClone(key), o = structuredClone(observation);
    const p = new BaseNativeCostSource({ url: "http://127.0.0.1:1" }, policy).policy;
    const { sha256, ...body } = o, b = o.block!, paid = o.receipt!, source = o.source!, v = o.verification!;
    const n = (s: string): bigint => { check(typeof s === "string" && /^(0|[1-9][0-9]{0,77})$/.test(s)); const x = BigInt(s); check(uint(x)); return x; };
    const encoding = preparedEvmEncoding(r), tx = parseTransaction(k.raw as TransactionSerialized), { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = tx;
    check(sha256 === digest(body) && o.schemaVersion === 1 && o.kind === "base-receipt-cost.v1" && o.chainId === 8453 &&
      o.policySha256 === digest(p) && o.requestSha256 === r.requestSha256 && o.account.toLowerCase() === r.account.toLowerCase() &&
      k.kind === "baseTx" && k.hash.toLowerCase() === keccak256(k.raw) && o.transactionHash.toLowerCase() === k.hash.toLowerCase() &&
      k.nonce === r.nonce && k.deadline === r.deadline && (k.cancelOf ?? null) === r.cancelOf && serializeTransaction(unsigned) === encoding.unsigned);
    check(o.status === "verified" && o.reasonCodes.length === 0 && b && paid && source && v &&
      time(o.startedAtUtcMs) && time(o.completedAtUtcMs) && time(v.checkedAtUtcMs) && o.startedAtUtcMs <= v.checkedAtUtcMs &&
      v.checkedAtUtcMs <= o.completedAtUtcMs && o.completedAtUtcMs - o.startedAtUtcMs < p.maxAcquisitionMs);
    const at = n(b.timestampSeconds), headAt = Number(n(v.headTimestampSeconds) * 1000n), blockAt = Number(at * 1000n);
    check(time(blockAt) && time(headAt) && blockAt <= headAt && headAt <= v.checkedAtUtcMs && v.checkedAtUtcMs - headAt < p.maxHeadAgeMs &&
      n(v.headNumber) >= n(b.number) && Number.isSafeInteger(b.confirmations) && b.confirmations === Number(n(v.headNumber) - n(b.number) + 1n) &&
      Number.isSafeInteger(minimumConfirmations) && minimumConfirmations >= 1 && minimumConfirmations <= 100 && b.confirmations >= minimumConfirmations &&
      Number.isSafeInteger(b.transactionIndex) && b.transactionIndex >= 0 && hash(b.hash) === b.hash.toLowerCase());
    const used = n(paid.gasUsed), price = n(paid.effectiveGasPriceWei), baseFee = n(v.blockBaseFeeWei), cap = n(r.maxFeePerGas), wanted = baseFee + n(r.maxPriorityFeePerGas);
    check(["success", "reverted"].includes(paid.outcome) && used > 0n && used <= n(r.gas) && price > 0n && price <= cap && baseFee <= cap &&
      price === (wanted < cap ? wanted : cap) && n(paid.executionWei) === used * price);
    check(source.oracle.toLowerCase() === BASE_GAS_ORACLE.toLowerCase() && source.version === p.oracleVersion &&
      source.ethUsdFeed.toLowerCase() === p.ethUsdFeed.toLowerCase() && source.sequencerFeed.toLowerCase() === p.sequencerFeed.toLowerCase() && v.ethUsdDescription === "ETH / USD" &&
      source.decimals !== null && Number.isSafeInteger(source.decimals) && source.decimals >= 0 && source.decimals <= 18 &&
      Array.isArray(source.priceRound) && source.priceRound.length === 5 && Array.isArray(source.sequencerRound) && source.sequencerRound.length === 5);
    const fx = source.priceRound!.map(n), seq = source.sequencerRound!.map(n);
    check(fx[0]! > 0n && fx[1]! > 0n && fx[2]! > 0n && fx[2]! <= fx[3]! && fx[3]! <= at && fx[4]! >= fx[0]! && at - fx[3]! < BigInt(p.maxPriceAgeSeconds) &&
      seq[0]! > 0n && seq[1] === 0n && seq[2]! > 0n && seq[2]! <= seq[3]! && seq[3]! <= at && seq[4]! >= seq[0]! && at - seq[2]! > BigInt(p.sequencerGraceSeconds));
    const fxCeiling = ceil(fx[1]! * 10n ** 18n * BigInt(10000 + p.fxUpliftBps), 10n ** BigInt(source.decimals!) * 10000n);
    check(paid.fxCeilingUsdPerEth === usdString(fxCeiling));
    const op = n(paid.operatorWei!), l1 = n(paid.l1DataWei!), terms = v.receiptTerms;
    check(Object.keys(terms).sort().join(",") === "blobGasPrice,blobGasUsed,daFootprintGasScalar,opGasRefund,operatorFeeConstant,operatorFeeScalar");
    for (const name of ["operatorFeeScalar", "operatorFeeConstant"] as const) if (terms[name] !== null) check(source[name] !== null && quantity(terms[name]) === n(source[name]!));
    if (source.isJovian === true && source.operatorFeeScalar !== null && source.operatorFeeConstant !== null) check(op === used * n(source.operatorFeeScalar) * 100n + n(source.operatorFeeConstant));
    check(source.isJovian === null || typeof source.isJovian === "boolean");
    if (source.operatorFeeScalar !== null) check(n(source.operatorFeeScalar) < 2n ** 32n);
    if (source.operatorFeeConstant !== null) check(n(source.operatorFeeConstant) < 2n ** 64n);
    if (terms.blobGasUsed !== null) { const footprint = quantity(terms.blobGasUsed); check(footprint === 0n || source.isJovian === true); check(source.daFootprintGasUnits === String(footprint)); }
    else check(source.daFootprintGasUnits === null);
    if (terms.blobGasPrice !== null) check(quantity(terms.blobGasPrice) === 0n);
    if (terms.daFootprintGasScalar !== null) { quantity(terms.daFootprintGasScalar); check(source.isJovian === true); }
    if (terms.opGasRefund !== null) check(quantity(terms.opGasRefund) === 0n);
    const total = n(paid.executionWei) + l1 + op;
    check(n(paid.totalWei!) === total && paid.totalUsd === usdString(ceil(total * fxCeiling, 10n ** 18n)) && paid.usdPricingStatus === "conservative-bounded");
  } catch { throw Error("native-receipt:invalid-retained-complete-evidence"); }
}

export class BaseReceiptCostSource {
  readonly policy: Readonly<BaseNativeCostPolicy>;
  private readonly rpc: NativeCostRpc;
  constructor(rpc: NativeCostRpc, policy: BaseNativeCostPolicy, private readonly now: () => number = Date.now) {
    try { this.rpc = Object.freeze({ ...rpc }); this.policy = new BaseNativeCostSource(this.rpc, policy, now).policy; }
    catch { throw new Error("native-receipt:invalid-policy"); }
  }

  async observe(request: PreparedEvmRequest, key: BaseTxKey, options: { minimumConfirmations: number; signal?: AbortSignal }): Promise<Readonly<BaseReceiptCostObservation>> {
    try { return await this.observeBound(request, key, options); } catch { throw new Error("native-receipt:observation-failed"); }
  }

  private async observeBound(request: PreparedEvmRequest, key: BaseTxKey, options: { minimumConfirmations: number; signal?: AbortSignal }): Promise<Readonly<BaseReceiptCostObservation>> {
    let r: PreparedEvmRequest, k: BaseTxKey, minimum: number, signal: AbortSignal | undefined;
    try {
      r = freeze(structuredClone(request)); k = freeze(structuredClone(key)); minimum = options.minimumConfirmations; signal = options.signal;
      check(Number.isSafeInteger(minimum) && minimum >= 1 && minimum <= 100 && (signal === undefined || signal instanceof AbortSignal));
      const encoding = preparedEvmEncoding(r);
      check(typeof k.raw === "string" && k.raw.length <= size(encoding.worstSigned) * 2 + 2 && /^0x(?:[0-9a-f]{2})+$/i.test(k.raw));
      const tx = parseTransaction(k.raw);
      check(k.kind === "baseTx" && k.hash.toLowerCase() === keccak256(k.raw) && k.nonce === r.nonce && k.deadline === r.deadline &&
        (k.cancelOf ?? null) === r.cancelOf && tx.type === "eip1559" && tx.r && tx.s && tx.chainId === 8453);
      const { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = tx;
      check(serializeTransaction(unsigned) === encoding.unsigned &&
        (await recoverTransactionAddress({ serializedTransaction: k.raw as TransactionSerialized })).toLowerCase() === r.account.toLowerCase());
    } catch { throw new Error("native-receipt:invalid-binding"); }
    const started = this.now(), mono = performance.now(), controller = new AbortController(), cancel = () => controller.abort();
    check(time(started)); const end = started + this.policy.maxAcquisitionMs;
    const body: Omit<BaseReceiptCostObservation, "sha256"> = { schemaVersion: 1, kind: "base-receipt-cost.v1", requestSha256: r.requestSha256,
      transactionHash: k.hash, account: r.account, chainId: 8453, policySha256: digest(this.policy), startedAtUtcMs: started, completedAtUtcMs: started,
      status: "unavailable", reasonCodes: [], block: null, receipt: null, source: null };
    let timer: ReturnType<typeof setTimeout> | undefined, finished = false;
    const current = () => { const utc = this.now(), elapsed = performance.now() - mono;
      check(!finished && !controller.signal.aborted && time(utc) && utc >= started && utc < end && elapsed >= 0 && elapsed < end - started);
      if (timer) { clearTimeout(timer); timer = setTimeout(cancel, Math.ceil(Math.min(end - utc, end - started - elapsed))); }
    };
    try {
      check(!signal?.aborted); signal?.addEventListener("abort", cancel, { once: true });
      const aborted = new Promise<never>((_, reject) => { controller.signal.addEventListener("abort", () => reject(new Error("native-receipt:source-unavailable")), { once: true }); timer = setTimeout(cancel, end - started); });
      const result = await Promise.race([this.read(nativeCostClient(this.rpc, controller.signal), r, k, minimum, body, current), aborted]);
      current(); body.completedAtUtcMs = this.now(); const observed = freeze({ ...result, completedAtUtcMs: body.completedAtUtcMs, sha256: digest({ ...result, completedAtUtcMs: body.completedAtUtcMs }) });
      if (observed.status === "verified") validateRetainedBaseReceiptCost(r, k, observed, this.policy, minimum);
      current(); return observed;
    } catch {
      // Source read failure cannot make provisional receipt fields authoritative.
      body.status = "unavailable"; body.reasonCodes = ["source-unavailable"]; body.block = body.receipt = body.source = null; delete body.verification;
      const now = this.now(); body.completedAtUtcMs = time(now) && now >= started ? now : started;
      return freeze({ ...body, sha256: digest(body) });
    } finally { finished = true; cancel(); signal?.removeEventListener("abort", cancel); if (timer) clearTimeout(timer); }
  }

  private async read(client: PublicClient, r: PreparedEvmRequest, key: BaseTxKey, minimum: number, result: Omit<BaseReceiptCostObservation, "sha256">, current: () => void): Promise<Omit<BaseReceiptCostObservation, "sha256">> {
    current(); check(await client.getChainId() === 8453); current();
    const raw = await client.request({ method: "eth_getTransactionReceipt", params: [key.hash] }); current();
    if (raw === null) { result.status = "pending"; result.reasonCodes = ["receipt-not-observed"]; return result; }
    const receipt = obj(raw);
    check(hash(receipt.transactionHash) === key.hash.toLowerCase() && addr(receipt.from) === r.account.toLowerCase() && addr(receipt.to) === r.to.toLowerCase() &&
      receipt.type === "0x2" && ["0x0", "0x1"].includes(String(receipt.status)));
    const number = quantity(receipt.blockNumber), blockHash = hash(receipt.blockHash), index = Number(quantity(receipt.transactionIndex));
    const used = quantity(receipt.gasUsed), price = quantity(receipt.effectiveGasPrice);
    check(Number.isSafeInteger(index) && used > 0n && used <= BigInt(r.gas) && price > 0n && price <= BigInt(r.maxFeePerGas));
    const block = await client.getBlock({ blockHash }); current();
    check(block.hash === blockHash && block.number === number && block.transactions[index]?.toLowerCase() === key.hash.toLowerCase() && block.transactions.filter(x => x.toLowerCase() === key.hash.toLowerCase()).length === 1);
    check(time(Number(block.timestamp * 1000n)) && Number(block.timestamp * 1000n) <= this.now());
    check(block.baseFeePerGas !== null && uint(block.baseFeePerGas) && block.baseFeePerGas <= BigInt(r.maxFeePerGas));
    const wanted = block.baseFeePerGas! + BigInt(r.maxPriorityFeePerGas), cap = BigInt(r.maxFeePerGas);
    check(price === (wanted < cap ? wanted : cap));
    const p = this.policy;
    const pin = { blockHash, requireCanonical: true } as const;
    const responses = await Promise.allSettled([
      client.readContract({ address: BASE_GAS_ORACLE, abi, functionName: "version", ...pin }),
      client.readContract({ address: BASE_GAS_ORACLE, abi, functionName: "getOperatorFee", args: [used], ...pin }),
      client.readContract({ address: p.ethUsdFeed as Address, abi, functionName: "description", ...pin }),
      client.readContract({ address: p.ethUsdFeed as Address, abi, functionName: "decimals", ...pin }),
      client.readContract({ address: p.ethUsdFeed as Address, abi, functionName: "latestRoundData", ...pin }),
      client.readContract({ address: p.sequencerFeed as Address, abi, functionName: "latestRoundData", ...pin }),
      client.readContract({ address: BASE_GAS_ORACLE, abi, functionName: "isJovian", ...pin }),
      client.readContract({ address: L1_ATTRIBUTES, abi, functionName: "operatorFeeScalar", ...pin }),
      client.readContract({ address: L1_ATTRIBUTES, abi, functionName: "operatorFeeConstant", ...pin }),
    ] as const); current();
    const version = value(responses[0]), operator = value(responses[1]), description = value(responses[2]), decimals = value(responses[3]), fx = value(responses[4]), seq = value(responses[5]);
    const jovian = value(responses[6]), scalar = value(responses[7]), constant = value(responses[8]);
    const [named, head, chain] = await Promise.all([client.getBlock({ blockNumber: number }), client.getBlock({ blockTag: "latest" }), client.getChainId()]); current();
    check(chain === 8453 && named.hash === blockHash && named.number === number && named.timestamp === block.timestamp && head.number !== null && head.number >= number);
    const headAt = Number(head.timestamp * 1000n), now = this.now(), confirmations = Number(head.number! - number + 1n);
    check(time(headAt) && head.timestamp >= block.timestamp && headAt <= now && now - headAt < p.maxHeadAgeMs && Number.isSafeInteger(confirmations));
    const reasons: string[] = [];
    if (confirmations < minimum) reasons.push("inclusion-not-deep-enough");
    let l1: bigint | null = null, op: bigint | null = null, fxCeiling: bigint | null = null;
    try { l1 = quantity(receipt.l1Fee); } catch { reasons.push("l1-fee-unavailable"); }
    if (version === p.oracleVersion && operator !== null && uint(operator)) op = operator; else reasons.push("operator-fee-unavailable");
    // Receipt scalar/constant, when supplied, must agree with the named block's L1 attributes. Absence alone is
    // never treated as a zero fee. getOperatorFee selects the active historical formula.
    try {
      if (receipt.operatorFeeScalar != null) check(scalar !== null && quantity(receipt.operatorFeeScalar) === BigInt(scalar));
      if (receipt.operatorFeeConstant != null) check(constant !== null && quantity(receipt.operatorFeeConstant) === constant);
      if (jovian === true && scalar !== null && constant !== null && op !== null) check(op === used * BigInt(scalar) * 100n + constant);
    } catch { op = null; reasons.push("operator-fee-conflict"); }
    let footprint: bigint | null = null, unknownNativeTerm = false;
    try {
      if (receipt.blobGasUsed != null) { footprint = quantity(receipt.blobGasUsed); check(footprint === 0n || jovian === true); }
      if (receipt.blobGasPrice != null) check(quantity(receipt.blobGasPrice) === 0n);
      if (receipt.daFootprintGasScalar != null) { quantity(receipt.daFootprintGasScalar); check(jovian === true); }
      if (receipt.opGasRefund != null) check(quantity(receipt.opGasRefund) === 0n);
    } catch { unknownNativeTerm = true; reasons.push("unsupported-extra-gas-terms"); }
    if (description === "ETH / USD" && decimals !== null && Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 18 &&
      fx && fx.every(uint) && fx[0] > 0n && fx[1] > 0n && fx[2] > 0n && fx[2] <= fx[3] && fx[3] <= block.timestamp && fx[4] >= fx[0] && block.timestamp - fx[3] < BigInt(p.maxPriceAgeSeconds) &&
      seq && seq.every(uint) && seq[0] > 0n && seq[1] === 0n && seq[2] > 0n && seq[2] <= seq[3] && seq[3] <= block.timestamp && seq[4] >= seq[0] && block.timestamp - seq[2] > BigInt(p.sequencerGraceSeconds)) {
      fxCeiling = ceil(fx[1] * 10n ** 18n * BigInt(10_000 + p.fxUpliftBps), 10n ** BigInt(decimals) * 10_000n);
    } else reasons.push("historical-fx-unavailable");
    const execution = used * price, total = l1 !== null && op !== null && !unknownNativeTerm ? execution + l1 + op : null;
    result.status = reasons.length ? "incomplete" : "verified"; result.reasonCodes = reasons;
    result.block = { number: String(number), hash: blockHash, timestampSeconds: String(block.timestamp), transactionIndex: index, confirmations };
    result.receipt = { outcome: receipt.status === "0x1" ? "success" : "reverted", gasUsed: String(used), effectiveGasPriceWei: String(price), executionWei: String(execution),
      l1DataWei: l1 === null ? null : String(l1), operatorWei: op === null ? null : String(op), totalWei: total === null ? null : String(total),
      fxCeilingUsdPerEth: fxCeiling === null ? null : usdString(fxCeiling), totalUsd: total === null || fxCeiling === null ? null : usdString(ceil(total * fxCeiling, 10n ** 18n)),
      usdPricingStatus: total === null || fxCeiling === null ? null : "conservative-bounded" };
    result.source = { oracle: BASE_GAS_ORACLE, version: version === p.oracleVersion ? p.oracleVersion : null, isJovian: jovian, operatorFeeScalar: scalar === null ? null : String(scalar), operatorFeeConstant: constant === null ? null : String(constant),
      daFootprintGasUnits: footprint === null ? null : String(footprint), ethUsdFeed: p.ethUsdFeed, decimals, priceRound: fx?.map(String) ?? null, sequencerFeed: p.sequencerFeed, sequencerRound: seq?.map(String) ?? null };
    if (result.status === "verified") result.verification = { blockBaseFeeWei: String(block.baseFeePerGas), checkedAtUtcMs: now,
      headNumber: String(head.number), headTimestampSeconds: String(head.timestamp), ethUsdDescription: description!,
      receiptTerms: Object.fromEntries(["operatorFeeScalar", "operatorFeeConstant", "blobGasUsed", "blobGasPrice", "daFootprintGasScalar", "opGasRefund"].map(name => [name, receipt[name] == null ? null : String(receipt[name])])) as NonNullable<BaseReceiptCostObservation["verification"]>["receiptTerms"] };
    return result;
  }
}
