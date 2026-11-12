/** Exact historical exposure facts for the Base registrar. Read-only; no native quote or invented EVM request. */
import { encodeAbiParameters, erc20Abi, formatUnits, keccak256, type Hex } from "viem";
import type { Config } from "../config/schema.ts";
import type { GroupAdmissionRequest } from "../engine/group-admission.ts";
import type { BaseTxKey } from "../chain/txlane.ts";
import { exposure } from "../engine/safe.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import type { BaseFundingPolicy } from "./base-funding-state.ts";
import type { BaseReceiptCostObservation } from "./base-receipt-costs.ts";
import { nativeCostClient, type NativeCostRpc } from "./native-cost-rpc.ts";
import type { Anchor, Artifact } from "./types.ts";

export interface BaseExposureObservation {
  schemaVersion: 1; kind: "finite-base-exposure.v1"; groupId: string; allocationId: string;
  admissionRequestSha256: string; policy: Artifact; journalAnchor: Anchor;
  chainId: 8453; account: string; marketId: string;
  block: { number: string; hash: Hex; timestampSeconds: string };
  positionCollateralUnits: string; walletCollateralUnits: string; collateralDecimals: number;
  /** Raw Morpho borrow shares at the same canonical block. Zero hedge exposure alone does not prove zero debt. */
  borrowSharesUnits: string;
  /** Present only for the owned protected flat proof; zero debt follows from canonical zero shares. */
  cleanup?: { programEvidence: Artifact; admissionEvidence: Artifact; debtUnits: "0" };
  /** Exact Number-to-string representations of the existing engine formula, not additional decimal arithmetic. */
  ratio: string; hedgeExposure: string;
  predecessors: { prepared: Artifact; key: BaseTxKey; receipt: BaseReceiptCostObservation; bindingEventSeq: number; permitId: string }[];
  startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  freshnessBootId: string; freshnessUntilMonotonicNs: string; sha256: string;
}
const check = (x: unknown): void => { if (!x) throw Error("finite-base:exposure-unavailable"); };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uint = (x: bigint) => typeof x === "bigint" && x >= 0n && x < 2n ** 256n;

/** Internal reader; only the owning registrar binds these facts to durable preparations and authorizations. */
export async function readPinnedBaseExposure(input: { rpc: NativeCostRpc; policy: BaseFundingPolicy; admission: GroupAdmissionRequest;
  receipts: readonly BaseReceiptCostObservation[]; signal: AbortSignal; current(): void; now(): number }) {
  const { rpc, policy: p, admission: a, receipts, signal, current, now } = input;
  const cfg = a.episode.config as Config, m = cfg.markets[cfg.strategy.market]!, snapshot = a.snapshot.policy;
  check(m && same(m.marketId!, p.marketId) && same(m.collateral.address, p.collateral.address) && m.collateral.decimals === p.collateral.decimals &&
    same(m.loan.address, p.loan.address) && m.loan.decimals === p.loan.decimals && m.hedge.ratio.type === "fixed");
  if (m.hedge.ratio.type !== "fixed") throw Error("finite-base:unsupported-ratio");
  check(snapshot.ratio === m.hedge.ratio.value && Number.isSafeInteger(a.snapshot.prices.block) && a.snapshot.prices.block! >= 0);
  const client = nativeCostClient(rpc, signal), number = BigInt(a.snapshot.prices.block!);
  current(); const [chain, block] = await Promise.all([client.getChainId(), client.getBlock({ blockNumber: number })]); current();
  check(chain === 8453 && block.number === number && block.hash && /^0x[0-9a-f]{64}$/i.test(block.hash));
  const blockAt = Number(block.timestamp * 1000n);
  check(Number.isSafeInteger(blockAt) && blockAt >= 0 && blockAt <= now() && now() - blockAt < p.maxBlockAgeMs &&
    a.readWindow && blockAt <= a.readWindow.completedAtMs && blockAt <= a.observedAtMs);
  for (const r of receipts) check(r.block && number >= BigInt(r.block.number) && block.timestamp >= BigInt(r.block.timestampSeconds) &&
    (number !== BigInt(r.block.number) || block.hash === r.block.hash));
  const pin = { blockHash: block.hash!, requireCanonical: true } as const;
  const [params, position, wallet, decimals] = await Promise.all([
    client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "idToMarketParams", args: [p.marketId as Hex], ...pin }),
    client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [p.marketId as Hex, p.owner as Hex], ...pin }),
    client.readContract({ address: p.collateral.address as Hex, abi: erc20Abi, functionName: "balanceOf", args: [p.owner as Hex], ...pin }),
    client.readContract({ address: p.collateral.address as Hex, abi: erc20Abi, functionName: "decimals", ...pin }),
  ]); current();
  const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }], params));
  check(same(id, p.marketId) && same(params[0], p.loan.address) && same(params[1], p.collateral.address) && String(params[4]) === p.lltvWad &&
    position.every(uint) && uint(wallet) && decimals === p.collateral.decimals);
  const collateral = Number(formatUnits(position[2], decimals)), walletCollateral = Number(formatUnits(wallet, decimals));
  check(Number.isFinite(collateral) && collateral >= 0 && Number.isFinite(walletCollateral) && walletCollateral >= 0 &&
    collateral === snapshot.collateral && walletCollateral === (snapshot.walletCollateral ?? 0));
  const blocks = new Map<string, NonNullable<BaseReceiptCostObservation["block"]>>();
  for (const r of receipts) {
    const block = r.block!, old = blocks.get(block.number);
    check(!old || old.hash === block.hash && old.timestampSeconds === block.timestampSeconds);
    blocks.set(block.number, block);
  }
  const distinct = [...blocks.values()];
  // Each historical recheck has a bounded reader; total count is bounded by the registrar's complete inventory cap.
  const [named, head, again, historical] = await Promise.all([
    client.getBlock({ blockNumber: number }), client.getBlock({ blockTag: "latest" }), client.getChainId(),
    Promise.all(distinct.map(b => nativeCostClient(rpc, signal).getBlock({ blockNumber: BigInt(b.number) }))),
  ]); current();
  check(again === 8453 && named.number === number && named.hash === block.hash && named.timestamp === block.timestamp &&
    head.number !== null && head.number >= number && head.timestamp >= block.timestamp && Number(head.timestamp * 1000n) <= now());
  check(historical.every((b, i) => b.hash === distinct[i]!.hash && String(b.number) === distinct[i]!.number && String(b.timestamp) === distinct[i]!.timestampSeconds));
  check(now() >= blockAt && now() - blockAt < p.maxBlockAgeMs);
  const ratio = m.hedge.ratio.value, hedgeExposure = exposure({ collateral, walletCollateral, ratio }); check(Number.isFinite(hedgeExposure));
  return { block: { number: String(number), hash: block.hash!, timestampSeconds: String(block.timestamp) },
    positionCollateralUnits: String(position[2]), walletCollateralUnits: String(wallet), borrowSharesUnits: String(position[1]),
    collateralDecimals: decimals, ratio: String(ratio), hedgeExposure: String(hedgeExposure),
    notAfterUtcMs: blockAt + p.maxBlockAgeMs };
}
