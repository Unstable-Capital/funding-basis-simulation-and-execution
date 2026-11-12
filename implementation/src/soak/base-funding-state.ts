/** Exact-block funding facts for prepared Base actions. Observations alone never authorize signing or spending. */
import { encodeAbiParameters, erc20Abi, keccak256, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import type { PreparedEvmRequest } from "../exec/evm-preparation.ts";
import { validateExecutionTerms } from "../markets/execution-terms.ts";
import { MORPHO_BLUE, type MarketParams } from "../markets/morpho/adapter.ts";
import { morphoBlueAbi, irmAbi, oracleAbi } from "../markets/morpho/abi.ts";
import { accrue, toAssetsUp, type MarketTotals } from "../markets/morpho/math.ts";
import { preparedEvmEncoding, type BaseNativeQuote } from "./base-native-costs.ts";
import { nativeCostClient, type NativeCostRpc } from "./native-cost-rpc.ts";
import { digest } from "./primitives.ts";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/), hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const uintString = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const schema = z.strictObject({ nativePolicySha256: z.string().regex(/^[a-f0-9]{64}$/), schemaVersion: z.literal(1), chainId: z.literal(8453), owner: address, executor: address, marketId: hash,
  loan: z.strictObject({ address, decimals: z.number().int().min(0).max(36) }),
  collateral: z.strictObject({ address, decimals: z.number().int().min(0).max(36) }),
  lltvWad: uintString, maxAcquisitionMs: z.number().int().min(1).max(30000), maxBlockAgeMs: z.number().int().min(1).max(60000) });
export type BaseFundingPolicy = z.infer<typeof schema>;
type Strings<T> = { [K in keyof T]: string };
export interface BaseFundingState {
  schemaVersion: 1; kind: "base-funding-state.v1"; requestSha256: string; nativeQuoteSha256: string; policySha256: string; chainId: 8453;
  account: string; executor: string; marketId: string; startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  block: { number: string; hash: Hex; timestampSeconds: string };
  params: { loanToken: string; collateralToken: string; oracle: string; irm: string; lltv: string };
  tokens: { loan: { address: string; decimals: number; walletUnits: string; morphoUnits: string };
    collateral: { address: string; decimals: number; walletUnits: string } };
  allowance: null | { token: string; owner: string; spender: string; units: string };
  executorAuthorized: boolean;
  position: { supplyShares: string; borrowShares: string; suppliedCollateralUnits: string; debtAtBlockUnits: string };
  marketAvailableAssetsUnits: string;
  storedMarket: Strings<MarketTotals>; accruedMarket: Strings<MarketTotals>; borrowRatePerSecondWad: string; oraclePrice: string;
  sha256: string;
}
const check = (ok: unknown): void => { if (!ok) throw new Error("base-funding:source-unavailable"); };
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const safeTime = (n: number) => Number.isSafeInteger(n) && n >= 0;
const uint = (n: bigint) => typeof n === "bigint" && n >= 0n && n < 2n ** 256n;
function freeze<T>(x: T): T { if (x && typeof x === "object") { for (const v of Object.values(x)) freeze(v); Object.freeze(x); } return x; }
const strings = (m: MarketTotals): Strings<MarketTotals> => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, String(v)])) as Strings<MarketTotals>;

/** Shared immutable policy validation for owned Base readers; supplies no execution authority. */
export function checkedBaseFundingPolicy(policy: BaseFundingPolicy): Readonly<BaseFundingPolicy> {
  const p = freeze(schema.parse(structuredClone(policy)));
  check(BigInt(p.lltvWad) > 0n && BigInt(p.lltvWad) <= 10n ** 18n && !sameAddress(p.loan.address, p.collateral.address));
  return p;
}

export class BaseFundingStateSource {
  readonly policy: Readonly<BaseFundingPolicy>;
  private readonly rpc: NativeCostRpc;
  constructor(rpc: NativeCostRpc, policy: BaseFundingPolicy, private readonly now: () => number = Date.now) {
    try {
      const url = new URL(rpc.url); check(["http:", "https:"].includes(url.protocol) && !url.hash);
      this.rpc = Object.freeze({ url: url.href, ...(rpc.dispatch && { dispatch: rpc.dispatch.bind(rpc) }) });
      this.policy = checkedBaseFundingPolicy(policy);
    } catch { throw new Error("base-funding:invalid-policy"); }
  }
  async observe(request: PreparedEvmRequest, options: { nativeQuote: Readonly<BaseNativeQuote>; notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<BaseFundingState>> {
    try { return await this.acquire(request, options, false); } catch { throw new Error("base-funding:observation-unavailable"); }
  }
  /** Read-only cleanup facts. This does not relax ordinary observation or any finite registrar/send gate. */
  async observeCleanup(request: PreparedEvmRequest, options: { nativeQuote: Readonly<BaseNativeQuote>; notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<BaseFundingState>> {
    try { return await this.acquire(request, options, true); } catch { throw new Error("base-funding:observation-unavailable"); }
  }
  private async acquire(request: PreparedEvmRequest, options: { nativeQuote: Readonly<BaseNativeQuote>; notAfterUtcMs: number; signal?: AbortSignal }, cleanup: boolean): Promise<Readonly<BaseFundingState>> {
    const r = freeze(structuredClone(request)), q = freeze(structuredClone(options.nativeQuote)), p = this.policy;
    const { sha256: quoteHash, ...quoteBody } = q;
    check(quoteHash === digest(quoteBody) && q.schemaVersion === 1 && q.kind === "base-native-cost-quote.v1" &&
      q.requestSha256 === r.requestSha256 && q.policySha256 === p.nativePolicySha256 && q.chainId === 8453 && sameAddress(q.account, p.owner));
    check(/^(0|[1-9][0-9]{0,77})$/.test(q.block.number) && /^(0|[1-9][0-9]{0,77})$/.test(q.block.timestampSeconds));
    const o = Object.freeze({ blockNumber: BigInt(q.block.number), blockHash: q.block.hash, blockTimestamp: BigInt(q.block.timestampSeconds),
      nativeQuoteSha256: q.sha256, notAfterUtcMs: Math.min(q.notAfterUtcMs, options.notAfterUtcMs), signal: options.signal });
    preparedEvmEncoding(r);
    check(r.builder && sameAddress(r.account, p.owner) && r.cancelOf === null);
    validateExecutionTerms(r.builder!, r);
    const terms = r.builder!.terms;
    if (cleanup) check(r.builder!.sizing?.kind === "base-flat-sizing.v1" && r.origin.operation === "resizeLong" &&
      ["erc20-approval", "morpho-authorization", "executor-close", "executor-swap", "morpho"].includes(terms.kind));
    else if (terms.kind === "executor-swap" || r.builder!.sizing?.kind === "base-flat-sizing.v1") throw Error("base-funding:cleanup-not-supported");
    let allowance: { token: Address; spender: Address } | null = null;
    const tokens = [p.loan.address, p.collateral.address];
    if (terms.kind === "erc20-approval") {
      check(tokens.some(t => sameAddress(t, terms.token)) && sameAddress(r.to, terms.token) &&
        [MORPHO_BLUE, p.executor].some(a => sameAddress(a, terms.spender)) && (terms.owner === null || sameAddress(terms.owner, p.owner)));
      allowance = { token: terms.token as Address, spender: terms.spender as Address };
    } else if (terms.kind === "morpho-authorization") {
      check(sameAddress(r.to, MORPHO_BLUE) && sameAddress(terms.owner, p.owner) && sameAddress(terms.executor, p.executor));
    } else if (terms.kind === "executor-swap") {
      check(cleanup && sameAddress(r.to, p.executor) && sameAddress(terms.owner, p.owner) && terms.swaps.length === 1 &&
        sameAddress(terms.tokenOut.address, p.loan.address) && terms.tokenOut.decimals === p.loan.decimals &&
        sameAddress(terms.swaps[0]!.tokenIn.address, p.collateral.address) && terms.swaps[0]!.tokenIn.decimals === p.collateral.decimals &&
        sameAddress(terms.swaps[0]!.tokenOut.address, p.loan.address) && terms.swaps[0]!.tokenOut.decimals === p.loan.decimals);
      allowance = { token: p.collateral.address as Address, spender: p.executor as Address };
    } else {
      check(sameAddress(terms.owner, p.owner) && terms.market.marketId.toLowerCase() === p.marketId.toLowerCase() &&
        sameAddress(terms.market.loan.address, p.loan.address) && sameAddress(terms.market.collateral.address, p.collateral.address) &&
        terms.market.loan.decimals === p.loan.decimals && terms.market.collateral.decimals === p.collateral.decimals);
      check(sameAddress(r.to, terms.kind === "morpho" ? MORPHO_BLUE : p.executor));
      if (terms.kind === "morpho") {
        check(sameAddress(terms.receiver, p.owner));
        // A share-repayment observation reports the actual allowance; the separate cleanup checker bounds it.
        check(cleanup ? ["repay", "withdrawCollateral"].includes(terms.method) : terms.method !== "repay" || terms.shares === "0");
        if (terms.method === "repay") allowance = { token: p.loan.address as Address, spender: MORPHO_BLUE };
        if (terms.method === "supplyCollateral") allowance = { token: p.collateral.address as Address, spender: MORPHO_BLUE };
      } else if (terms.kind === "executor-open") {
        check(sameAddress(terms.equityToken.address, p.loan.address) && terms.equityToken.decimals === p.loan.decimals);
        allowance = { token: p.loan.address as Address, spender: p.executor as Address };
      }
    }
    const started = this.now(), mono = performance.now();
    check(safeTime(started) && safeTime(q.startedAtUtcMs) && safeTime(q.completedAtUtcMs) &&
      q.startedAtUtcMs <= q.completedAtUtcMs && q.completedAtUtcMs <= started && safeTime(q.notAfterUtcMs) && safeTime(o.notAfterUtcMs) && uint(o.blockNumber) && /^0x[0-9a-f]{64}$/i.test(o.blockHash));
    let until = Math.min(started + p.maxAcquisitionMs, o.notAfterUtcMs, r.deadline);
    check(until > started && (o.signal === undefined || o.signal instanceof AbortSignal) && !o.signal?.aborted);
    const controller = new AbortController(), cancel = () => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined, finished = false;
    const current = (limit = until) => {
      until = Math.min(until, limit);
      const utc = this.now(), elapsed = performance.now() - mono;
      check(!finished && !controller.signal.aborted && safeTime(utc) && utc >= started && utc < until && elapsed >= 0 && elapsed < until - started);
      if (timer) { clearTimeout(timer); timer = setTimeout(cancel, Math.ceil(Math.min(until - utc, until - started - elapsed))); }
    };
    try {
      o.signal?.addEventListener("abort", cancel, { once: true });
      const aborted = new Promise<never>((_, reject) => { controller.signal.addEventListener("abort", () => reject(new Error("base-funding:source-unavailable")), { once: true }); timer = setTimeout(cancel, until - started); });
      return await Promise.race([this.read(nativeCostClient(this.rpc, controller.signal), r, o, allowance, started, current), aborted]);
    } finally { finished = true; cancel(); o.signal?.removeEventListener("abort", cancel); if (timer) clearTimeout(timer); }
  }
  private async read(client: PublicClient, r: PreparedEvmRequest, o: { blockNumber: bigint; blockHash: Hex; blockTimestamp: bigint; nativeQuoteSha256: string; notAfterUtcMs: number },
    allowance: { token: Address; spender: Address } | null, started: number, current: (limit?: number) => void): Promise<Readonly<BaseFundingState>> {
    const p = this.policy, owner = p.owner as Address, id = p.marketId as Hex, pin = { blockHash: o.blockHash, requireCanonical: true } as const;
    current(); check(await client.getChainId() === 8453); current();
    const block = await client.getBlock({ blockHash: o.blockHash }); current();
    check(block.hash?.toLowerCase() === o.blockHash.toLowerCase() && block.number === o.blockNumber && block.timestamp === o.blockTimestamp);
    const blockAt = Number(block.timestamp * 1000n), until = Math.min(r.deadline, o.notAfterUtcMs, started + p.maxAcquisitionMs, blockAt + p.maxBlockAgeMs);
    check(safeTime(blockAt) && blockAt <= started); current(until);
    const [loanToken, collateralToken, oracle, irm, lltv] = await client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi,
      functionName: "idToMarketParams", args: [id], ...pin }); current();
    const params: MarketParams = { loanToken, collateralToken, oracle, irm, lltv };
    const actualId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }], [loanToken, collateralToken, oracle, irm, lltv]));
    check(actualId.toLowerCase() === id.toLowerCase() && sameAddress(loanToken, p.loan.address) && sameAddress(collateralToken, p.collateral.address) && lltv === BigInt(p.lltvWad));
    const t = r.builder!.terms;
    if ("market" in t) check(sameAddress(t.market.params.loanToken, loanToken) && sameAddress(t.market.params.collateralToken, collateralToken) &&
      sameAddress(t.market.params.oracle, oracle) && sameAddress(t.market.params.irm, irm) && BigInt(t.market.params.lltv) === lltv);
    const [raw, position, authorized, loanDecimals, collateralDecimals, loanBalance, collateralBalance, liquidity, approved, price] = await Promise.all([
      client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "market", args: [id], ...pin }),
      client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [id, owner], ...pin }),
      client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "isAuthorized", args: [owner, p.executor as Address], ...pin }),
      client.readContract({ address: loanToken, abi: erc20Abi, functionName: "decimals", ...pin }),
      client.readContract({ address: collateralToken, abi: erc20Abi, functionName: "decimals", ...pin }),
      client.readContract({ address: loanToken, abi: erc20Abi, functionName: "balanceOf", args: [owner], ...pin }),
      client.readContract({ address: collateralToken, abi: erc20Abi, functionName: "balanceOf", args: [owner], ...pin }),
      client.readContract({ address: loanToken, abi: erc20Abi, functionName: "balanceOf", args: [MORPHO_BLUE], ...pin }),
      allowance ? client.readContract({ address: allowance.token, abi: erc20Abi, functionName: "allowance", args: [owner, allowance.spender], ...pin }) : Promise.resolve(null),
      client.readContract({ address: oracle, abi: oracleAbi, functionName: "price", ...pin }),
    ]); current();
    check(loanDecimals === p.loan.decimals && collateralDecimals === p.collateral.decimals &&
      [...raw, ...position, loanBalance, collateralBalance, liquidity, price].every(uint) && price > 0n && (approved === null || uint(approved)));
    const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] = raw;
    const stored: MarketTotals = { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee };
    check(lastUpdate > 0n && lastUpdate <= block.timestamp && totalBorrowAssets <= totalSupplyAssets && fee <= 10n ** 18n && position[1] <= totalBorrowShares && position[0] <= totalSupplyShares);
    const rate = sameAddress(irm, zeroAddress) ? 0n : await client.readContract({ address: irm, abi: irmAbi, functionName: "borrowRateView", args: [params, stored], ...pin }); current();
    check(uint(rate));
    const accrued = accrue(stored, rate, block.timestamp), debt = toAssetsUp(position[1], accrued.totalBorrowAssets, accrued.totalBorrowShares);
    check(Object.values(accrued).every(uint) && uint(debt));
    const [named, chain] = await Promise.all([client.getBlock({ blockNumber: block.number! }), client.getChainId()]); current();
    check(chain === 8453 && named.hash?.toLowerCase() === o.blockHash.toLowerCase() && named.number === block.number && named.timestamp === block.timestamp);
    const body: Omit<BaseFundingState, "sha256"> = { schemaVersion: 1, kind: "base-funding-state.v1", requestSha256: r.requestSha256, nativeQuoteSha256: o.nativeQuoteSha256, policySha256: digest(p),
      chainId: 8453, account: p.owner, executor: p.executor, marketId: p.marketId, startedAtUtcMs: started, completedAtUtcMs: this.now(), notAfterUtcMs: until,
      block: { number: String(block.number), hash: o.blockHash, timestampSeconds: String(block.timestamp) },
      params: { loanToken, collateralToken, oracle, irm, lltv: String(lltv) },
      tokens: { loan: { address: loanToken, decimals: loanDecimals, walletUnits: String(loanBalance), morphoUnits: String(liquidity) },
        collateral: { address: collateralToken, decimals: collateralDecimals, walletUnits: String(collateralBalance) } },
      allowance: allowance && { token: allowance.token, owner, spender: allowance.spender, units: String(approved) }, executorAuthorized: authorized,
      position: { supplyShares: String(position[0]), borrowShares: String(position[1]), suppliedCollateralUnits: String(position[2]), debtAtBlockUnits: String(debt) },
      marketAvailableAssetsUnits: String(accrued.totalSupplyAssets - accrued.totalBorrowAssets),
      storedMarket: strings(stored), accruedMarket: strings(accrued), borrowRatePerSecondWad: String(rate), oraclePrice: String(price) };
    current(); return freeze({ ...body, sha256: digest(body) });
  }
}
