/** Raw final Base-zero facts only. The owning collector must authenticate the complete
 * receipt/preflight inventory; this reader neither settles keys nor reconciles accounting. */
import { encodeAbiParameters, erc20Abi, keccak256, type Hex } from "viem";
import { configHash } from "../engine/types.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { checkedBaseFundingPolicy, type BaseFundingPolicy } from "./base-funding-state.ts";
import { nativeCostClient, type NativeCostRpc } from "./native-cost-rpc.ts";

export interface BaseInclusionFloor { number: string; hash: Hex; timestampSeconds: string }
export interface FinalBaseState {
  schemaVersion: 1; kind: "final-base-zero.v1"; chainId: 8453; account: string; marketId: string; policySha256: string;
  block: BaseInclusionFloor; inclusionFloors: BaseInclusionFloor[];
  params: { loanToken: string; collateralToken: string; oracle: string; irm: string; lltv: string };
  suppliedCollateralUnits: "0"; walletCollateralUnits: "0"; borrowSharesUnits: "0"; debtUnits: "0";
  supplySharesUnits: string; collateralDecimals: number; debtDecimals: number;
  startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string; notAfterMonotonicNs: string;
  sha256: string;
}
export interface FinalBaseInput {
  rpc: NativeCostRpc; policy: BaseFundingPolicy;
  /** Complete authenticated floors from ALL stage receipts, including preparatory and reverted transactions. */
  receiptFloors: readonly BaseInclusionFloor[];
  /** Required when there are no receipts; caller must authenticate its original preflight provenance. */
  preflightFloor?: BaseInclusionFloor;
  notAfterUtcMs: number; signal?: AbortSignal;
  /** Synchronous owned journal/ledger/boot seal. Must return undefined; cannot renew this read window. */
  current(): void; now(): number;
}
const check = (ok: unknown): void => { if (!ok) throw Error("final-base:source-unavailable"); };
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uint = (n: bigint) => typeof n === "bigint" && n >= 0n && n < 2n ** 256n;
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };

export async function readFinalBaseFlat(input: FinalBaseInput): Promise<Readonly<FinalBaseState>> {
  let timer: ReturnType<typeof setTimeout> | undefined, done = false;
  const controller = new AbortController(), abort = () => controller.abort(), external = input.signal;
  try {
    // All caller-owned values and callable references are captured before the first await.
    const p = checkedBaseFundingPolicy(input.policy), now = input.now.bind(input), seal = input.current.bind(input);
    const rpc = Object.freeze({ url: input.rpc.url, ...(input.rpc.dispatch && { dispatch: input.rpc.dispatch.bind(input.rpc) }) });
    check(Array.isArray(input.receiptFloors) && input.receiptFloors.length <= 64);
    const receipts = structuredClone(input.receiptFloors), preflight = input.preflightFloor && structuredClone(input.preflightFloor);
    const requested = input.notAfterUtcMs, started = now(), mono = process.hrtime.bigint();
    check(time(started) && time(requested) && requested > started && (!external || external instanceof AbortSignal) && !external?.aborted);
    check(Array.isArray(receipts) && receipts.length <= 64 && (receipts.length > 0 || preflight));
    const floors = [...receipts, ...(preflight ? [preflight] : [])]; check(floors.length <= 64);
    const distinct = new Map<string, BaseInclusionFloor>();
    for (const f of floors) {
      check(f && Object.keys(f).sort().join(",") === "hash,number,timestampSeconds" &&
        [f.number, f.timestampSeconds].every(n => typeof n === "string" && /^(0|[1-9][0-9]{0,77})$/.test(n)) &&
        /^0x[0-9a-fA-F]{64}$/.test(f.hash) && BigInt(f.number) < 2n ** 256n && BigInt(f.timestampSeconds) < 2n ** 256n);
      const old = distinct.get(f.number); check(!old || same(old.hash, f.hash) && old.timestampSeconds === f.timestampSeconds);
      distinct.set(f.number, freeze({ ...f }));
    }
    const retained = freeze([...distinct.values()].sort((a, b) => BigInt(a.number) < BigInt(b.number) ? -1 : BigInt(a.number) > BigInt(b.number) ? 1 : 0));
    let until = Math.min(requested, started + p.maxAcquisitionMs), latestUtc = started;
    const clock = () => { const utc = now(), elapsed = process.hrtime.bigint() - mono;
      check(!done && !controller.signal.aborted && time(utc) && utc >= latestUtc && utc < until && elapsed >= 0n && elapsed < BigInt(until - started) * 1000000n);
      latestUtc = utc; return utc;
    };
    const current = () => { clock(); const result: unknown = seal();
      if (result !== undefined) { if (result instanceof Promise) void result.catch(() => {}); check(false); } clock(); };
    const arm = () => { current();
      const remaining = Math.min(until - now(), Number(BigInt(until - started) * 1000000n - (process.hrtime.bigint() - mono)) / 1000000);
      check(remaining > 0); if (timer) clearTimeout(timer); timer = setTimeout(abort, Math.max(1, remaining));
    };
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("final-base:source-unavailable")), { once: true }));
    void aborted.catch(() => {}); external?.addEventListener("abort", abort, { once: true });
    if (external?.aborted) abort(); current(); arm();
    const acquire = async (): Promise<Readonly<FinalBaseState>> => {
      const client = nativeCostClient(rpc, controller.signal);
      const [chain, block] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: "latest" })]); current();
      check(chain === 8453 && block.number !== null && uint(block.number) && block.hash && /^0x[0-9a-fA-F]{64}$/.test(block.hash) && uint(block.timestamp));
      const number = block.number!, hash = block.hash!, at = Number(block.timestamp * 1000n);
      check(time(at) && at <= now() && now() - at < p.maxBlockAgeMs);
      for (const f of retained) check(number >= BigInt(f.number) && block.timestamp >= BigInt(f.timestampSeconds) &&
        (number !== BigInt(f.number) || same(hash, f.hash) && String(block.timestamp) === f.timestampSeconds));
      until = Math.min(until, at + p.maxBlockAgeMs); current(); arm();
      const pin = { blockHash: hash, requireCanonical: true } as const;
      const [params, position, wallet, collateralDecimals, debtDecimals] = await Promise.all([
        client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "idToMarketParams", args: [p.marketId as Hex], ...pin }),
        client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [p.marketId as Hex, p.owner as Hex], ...pin }),
        client.readContract({ address: p.collateral.address as Hex, abi: erc20Abi, functionName: "balanceOf", args: [p.owner as Hex], ...pin }),
        client.readContract({ address: p.collateral.address as Hex, abi: erc20Abi, functionName: "decimals", ...pin }),
        client.readContract({ address: p.loan.address as Hex, abi: erc20Abi, functionName: "decimals", ...pin }),
      ]); current();
      const marketId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }], params));
      check(same(marketId, p.marketId) && same(params[0], p.loan.address) && same(params[1], p.collateral.address) && String(params[4]) === p.lltvWad &&
        collateralDecimals === p.collateral.decimals && debtDecimals === p.loan.decimals && position.every(uint) && uint(wallet) &&
        position[2] === 0n && position[1] === 0n && wallet === 0n);
      // Bound historical reads in batches. The single original deadline covers every batch.
      for (let offset = 0; offset < retained.length; offset += 4) {
        current(); const batch = retained.slice(offset, offset + 4);
        const blocks = await Promise.all(batch.map(f => nativeCostClient(rpc, controller.signal).getBlock({ blockNumber: BigInt(f.number) }))); current();
        check(blocks.every((b, n) => b.hash && same(b.hash, batch[n]!.hash) && String(b.number) === batch[n]!.number && String(b.timestamp) === batch[n]!.timestampSeconds));
      }
      const [named, head, again] = await Promise.all([client.getBlock({ blockNumber: number }), client.getBlock({ blockTag: "latest" }), client.getChainId()]); current();
      check(again === 8453 && named.number === number && named.hash && same(named.hash, hash) && named.timestamp === block.timestamp &&
        head.number !== null && head.number >= number && head.timestamp >= block.timestamp && time(Number(head.timestamp * 1000n)) && Number(head.timestamp * 1000n) <= now() &&
        (head.number !== number || head.hash !== null && same(head.hash, hash) && head.timestamp === block.timestamp));
      const completed = now(), end = process.hrtime.bigint();
      const body: Omit<FinalBaseState, "sha256"> = { schemaVersion: 1, kind: "final-base-zero.v1", chainId: 8453, account: p.owner,
        marketId: p.marketId, policySha256: configHash(p), block: { number: String(number), hash, timestampSeconds: String(block.timestamp) }, inclusionFloors: retained,
        params: { loanToken: params[0], collateralToken: params[1], oracle: params[2], irm: params[3], lltv: String(params[4]) },
        suppliedCollateralUnits: "0", walletCollateralUnits: "0", borrowSharesUnits: "0", debtUnits: "0", supplySharesUnits: String(position[0]), collateralDecimals, debtDecimals,
        startedAtUtcMs: started, completedAtUtcMs: completed, notAfterUtcMs: until, startedAtMonotonicNs: String(mono), completedAtMonotonicNs: String(end),
        notAfterMonotonicNs: String(mono + BigInt(until - started) * 1000000n) };
      const result = freeze({ ...body, sha256: configHash(body) }); current(); return result;
    };
    const result = await Promise.race([acquire(), aborted]); current(); return result;
  } catch { throw Error("final-base:source-unavailable"); }
  finally { done = true; if (timer) clearTimeout(timer); external?.removeEventListener("abort", abort); abort(); }
}
