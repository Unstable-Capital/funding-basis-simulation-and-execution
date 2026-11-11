/** Exact intended-call validation for the first finite EVM slice. No liquidity, receipt or cost proof is inferred. */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, keccak256, parseTransaction, parseUnits, type Hex } from "viem";
import { parseConfig } from "../config/load.ts";
import { fold, type EpisodeState } from "../engine/episode.ts";
import { configHash, type EpisodeEntry } from "../engine/types.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import type { Anchor, ChildAllocation, GroupReservation, Identity, RunManifest } from "./types.ts";

const check = (ok: unknown): void => { if (!ok) throw new Error("finite EVM semantics: unsupported or mismatched intent"); };
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
const address = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Exact parsed engine values, including fractional quantities; unrelated to the rounded no-progress fingerprint. */
export function repaymentPlanDigest(ep: EpisodeState, anchor: Anchor, identity: Identity, campaignId: string, stageId: string): string {
  return configHash({ kind: "finite-repayment-plan.v1", episodeId: ep.id, goal: ep.goal, planGoal: ep.planGoal,
    config: ep.config, configHash: ep.configHash, plan: ep.plan, planBase: ep.planBase, planned: ep.planned,
    replans: ep.replans, staged: ep.staged, anchor, identity, campaignId, stageId });
}

/** Must be called with the actual authenticated journal prefix and manifest, never a caller's verification flag. */
export function verifyRepaymentIntent(o: {
  raw: Hex; account: string; chainId: number; admissionAtMs: number; entries: readonly EpisodeEntry[]; intentSeq: number;
  group: GroupReservation; allocation: ChildAllocation; manifest: RunManifest;
}): { role: "repay" | "approval"; loanToken: string; intendedAssets: string; planDigest: string; validUntilMs: number } {
  const { group, allocation, manifest } = o;
  const ep = fold(o.entries), pastEntries = o.entries.filter(e => e.seq <= group.stateAnchor.seq);
  check(pastEntries.length > 0 && group.stateAnchor.seq < o.intentSeq);
  const past = fold(pastEntries), intent = o.entries.find(e => e.seq === o.intentSeq);
  check(intent?.phase === "intent"); if (intent?.phase !== "intent") throw new Error("finite EVM semantics: missing intent");
  check(!ep.end && !ep.halted && !ep.unplanned && !past.end && !past.halted && !past.unplanned);
  check(ep.planBase === past.planBase && ep.planned === past.planned && ep.replans === past.replans &&
    same(ep.plan, past.plan) && same(ep.goal, past.goal) && same(ep.planGoal, past.planGoal) && same(ep.staged, past.staged));
  check(group.campaignId === manifest.campaignId && group.stageId === manifest.stageId &&
    address(manifest.identity.evmAccount, o.account) && manifest.identity.chainId === o.chainId);
  // The manifest must name the canonical engine config bytes, whose digest is independently recomputed here.
  check(ep.configHash === configHash(ep.config) && ep.configHash === past.configHash &&
    ep.configHash === group.configSha256 && ep.configHash === manifest.build.configSha256 &&
    ep.configHash === manifest.build.configArtifact.sha256);
  const rawConfig = structuredClone(ep.config) as Record<string, any>;
  delete rawConfig.rebalance;
  for (const market of Object.values(rawConfig.markets) as any[]) for (const side of ["lending", "perp"]) delete market.rebalance[side].target;
  const cfg = parseConfig(rawConfig), market = cfg.markets[cfg.strategy.market]!;
  check(same(cfg, ep.config)); // Validate every derived/default field without normalizing hashed evidence away.
  check(cfg.chains[market.chain]!.chainId === o.chainId && market.chain === "base" && o.chainId === 8453 &&
    market.protocol === "morpho-blue" && market.loan.decimals === 6 &&
    market.marketId?.toLowerCase() === manifest.identity.marketId.toLowerCase() &&
    market.hedge.coin === manifest.identity.hedgeCoin && (cfg.mode === "live" ? "mainnet" : cfg.mode) === manifest.identity.network);
  const planDigest = repaymentPlanDigest(past, group.stateAnchor, manifest.identity, group.campaignId, group.stageId);
  check(planDigest === group.planFingerprint && group.purpose === "ordinary" && ep.goal.kind === "run" &&
    ["arrival", "recentre"].includes(ep.plan.kind));
  check(intent.index >= ep.planBase && intent.index < ep.planned);
  check(!past.steps.find(s => s.index === intent.index)?.done && !ep.steps.find(s => s.index === intent.index)?.done);
  check(same(intent.data.staged, past.staged));
  const preRead = intent.data.preRead, at = Date.parse(intent.at), maxAge = manifest.maxAccountingAgeSeconds * 1000;
  check(preRead?.base === true && Number.isSafeInteger(o.admissionAtMs) && at <= o.admissionAtMs &&
    preRead.prices.ts <= at && o.admissionAtMs - preRead.prices.ts <= maxAge);
  const validUntilMs = preRead!.prices.ts + maxAge;
  const step = ep.plan.steps[intent.index - ep.planBase];
  check(step?.kind === "repay" && same(intent.data.target, step));
  if (step?.kind !== "repay") throw new Error("finite EVM semantics: unsupported step");
  // This slice has no proof adapter for consumed economic progress, staged cash, or approval dependencies.
  check(ep.staged.chainUsd === 0 && past.staged.chainUsd === 0 && intent.data.staged.chainUsd === 0 &&
    allocation.dependsOnAllocationIds.length === 0);
  const earlier = o.entries.filter(e => e.phase === "intent" && e.index === intent.index && e.seq < intent.seq);
  check(earlier.length === 0);
  const { debt, wallet } = intent.data.pre;
  check(Number.isFinite(debt) && debt! > 0 && Number.isFinite(wallet) && wallet! >= 0 && step.usd >= 0.01);
  // Match engine.call's resolved partial-repay target; wallet is aggregate stablecoin value, NOT loan cash proof.
  const all = step.usd >= debt! - 0.01 && wallet! >= debt! * (1 + 1e-4) + 0.01;
  check(!all);
  const target = Math.max(0.01, debt! - Math.min(step.usd, wallet!));
  const assets = parseUnits(debt!.toFixed(6), 6) - parseUnits(target.toFixed(6), 6);
  check(assets >= 10_000n && assets <= BigInt(Number.MAX_SAFE_INTEGER) &&
    parseUnits(debt!.toFixed(6), 6) <= BigInt(Number.MAX_SAFE_INTEGER) && assets <= parseUnits(step.usd.toFixed(6), 6));
  const tx = parseTransaction(o.raw), key = intent.data.key;
  check(key.kind === "baseTx" && !key.cancelOf && key.raw === o.raw && tx.to && tx.chainId === o.chainId && (tx.value ?? 0n) === 0n);
  check(tx.data && tx.data.length >= 10); if (!tx.data || !tx.to) throw new Error("finite EVM semantics: missing call");
  if (address(tx.to, market.loan.address)) {
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    check(d.functionName === "approve"); if (d.functionName !== "approve") throw new Error("finite EVM semantics: unsupported token call");
    check(allocation.role === "approval" && address(d.args[0], MORPHO_BLUE) && d.args[1] === assets &&
      encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: d.args }).toLowerCase() === tx.data.toLowerCase());
    check(same(intent.data.expectedPost, {}));
    // Reset-to-zero is a separate preparation sequence and cannot claim this allowance's proof.
    return { role: "approval", loanToken: market.loan.address, intendedAssets: String(assets), planDigest, validUntilMs };
  }
  check(address(tx.to, MORPHO_BLUE) && allocation.role === "repay");
  const d = decodeFunctionData({ abi: morphoBlueAbi, data: tx.data });
  check(d.functionName === "repay"); if (d.functionName !== "repay") throw new Error("finite EVM semantics: unsupported Morpho call");
  const [params, actualAssets, shares, onBehalf, callback] = d.args;
  const marketId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
    [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv]));
  check(marketId.toLowerCase() === market.marketId!.toLowerCase() && address(params.loanToken, market.loan.address) &&
    address(params.collateralToken, market.collateral.address) && params.lltv === parseUnits(String(market.lltv), 18) &&
    address(onBehalf, o.account) && callback === "0x" && shares === 0n && actualAssets === assets &&
    encodeFunctionData({ abi: morphoBlueAbi, functionName: "repay", args: d.args }).toLowerCase() === tx.data.toLowerCase());
  check(same(intent.data.expectedPost, { debt: debt! - Number(assets) / 1e6 }));
  return { role: "repay", loanToken: market.loan.address, intendedAssets: String(assets), planDigest, validUntilMs };
}
