/**
 * isSafe and the breakers (SERVICE-PLAN decision 5). isSafe is what every tick reports and every test of the engine
 * ends on; the breakers stop non-emergency work (L5) but never flatten.
 */
import { distances, type PolicyState } from "../rebalance/policy.ts";
import type { Targets } from "../strategy/targets.ts";
import type { EpisodeState } from "./episode.ts";
import { EXECUTION, type EngineConfig, type OpenAction, type SafeVerdict } from "./types.ts";

/** The long's hedge-coin exposure, the collateral still in the wallet counted with it (as the policy counts it). */
export const exposure = (s: Pick<PolicyState, "collateral" | "walletCollateral" | "ratio">) => (s.collateral + (s.walletCollateral ?? 0)) * s.ratio;

/** |Q·r − S| × mark, and what isSafe allows of it: max(maxNetDeltaRatio × N, $10 + 1 lot), N the larger leg. */
export function netDelta(s: PolicyState, maxNetDeltaRatio: number): { netDeltaUsd: number; toleranceUsd: number; netLong: boolean } {
  const q = exposure(s);
  return {
    netDeltaUsd: Math.abs(q - s.short) * s.mark,
    toleranceUsd: Math.max(maxNetDeltaRatio * Math.max(q, s.short) * s.mark, EXECUTION.netDeltaFloorUsd + (s.lot ?? 0) * s.mark),
    netLong: q > s.short,
  };
}

/** Hedged within tolerance, both legs at or above their emergency distances, and no key open (an outcome not known yet). */
export function isSafe(s: PolicyState, t: Targets, maxNetDeltaRatio: number, open: readonly OpenAction[]): SafeVerdict {
  const { netDeltaUsd, toleranceUsd } = netDelta(s, maxNetDeltaRatio);
  const d = distances(s, t);
  const reasons = [
    ...(netDeltaUsd > toleranceUsd ? [`net delta ${netDeltaUsd.toFixed(2)} USD over its ${toleranceUsd.toFixed(2)} tolerance`] : []),
    ...(d.lending < t.lending.emergency ? [`lending ${(d.lending * 100).toFixed(2)}% from liquidation, below its ${(t.lending.emergency * 100).toFixed(2)}% emergency`] : []),
    ...(d.perp < t.perp.emergency ? [`perp ${(d.perp * 100).toFixed(2)}% from liquidation, below its ${(t.perp.emergency * 100).toFixed(2)}% emergency`] : []),
    ...(open.length > 0 ? [`${open.length} key(s) open: ${open.map((o) => `${o.episode}:${o.step}:${o.intent}`).join(", ")}`] : []),
  ];
  return { safe: reasons.length === 0, netDeltaUsd, toleranceUsd, reasons };
}

/**
 * The breakers, over a rolling EXECUTION.breakerWindowMs (journal times): an episode costing more than
 * maxEpisodeCostUsd, the window's cost over maxDailyCostUsd, or EXECUTION.maxAbortedEpisodes aborted episodes. An
 * episode aborted at an armed fault point (`aborted:drill`) counts for none of them. Returns why one trips.
 */
export function breaker(episodes: readonly EpisodeState[], e: EngineConfig, now: number): string | undefined {
  const since = now - EXECUTION.breakerWindowMs;
  const counted = episodes.filter((x) => x.end !== "aborted:drill" && (x.endedAt === undefined || x.endedAt >= since));
  const costly = counted.find((x) => x.costUsd > e.maxEpisodeCostUsd);
  if (costly) return `episode ${costly.id} cost ${costly.costUsd.toFixed(2)} USD, over engine.maxEpisodeCostUsd (${e.maxEpisodeCostUsd})`;
  const daily = counted.reduce((a, x) => a + x.costs.filter((c) => c.at >= since).reduce((b, c) => b + c.usd, 0), 0);
  if (daily > e.maxDailyCostUsd) return `${daily.toFixed(2)} USD spent in 24 h, over engine.maxDailyCostUsd (${e.maxDailyCostUsd})`;
  const aborted = counted.filter((x) => x.end === "aborted").length;
  if (aborted >= EXECUTION.maxAbortedEpisodes) return `${aborted} episodes aborted in 24 h (at most ${EXECUTION.maxAbortedEpisodes - 1})`;
  return undefined;
}
