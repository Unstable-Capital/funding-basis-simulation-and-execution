/** Account for a completed bridge whose arrival and ordinary policy both have zero steps. */
import { parseUnits } from "viem";
import type { Config } from "../config/schema.ts";
import { BRIDGE_KIND, bridgeRouteFor, transferOf } from "../bridge/types.ts";
import { preOf } from "../exec/snapshot.ts";
import { NAV_MAX_READ_AGE_MS, navReadQualification, type NavReadWindow } from "../log/strategy-nav.ts";
import type { Journal } from "../state/journal.ts";
import { ARRIVAL_CASH_KIND, arrivalCashId } from "./arrival-cash-record.ts";
import { deliveredUnits, ourTransfers, type Arrival } from "./arrivals.ts";
import { navBorrowShares } from "./nav-credit.ts";
import { configHash, EPISODE_DATA, EPISODE_KIND, parseEpisodeStep, STEP_VENUE, type EngineSnapshot } from "./types.ts";

/** Conservative integer USDC endpoints. Only round fractional units introduced by binary floating point. */
function cashUnits(usd: number | undefined, bound: "lower" | "upper"): number | undefined {
  if (usd === undefined || !Number.isFinite(usd) || usd < 0) return;
  const scaled = usd * 1e6, rounded = Math.round(scaled);
  const units = Math.abs(scaled - rounded) <= 2 * Number.EPSILON * Math.max(1, scaled) ? rounded
    : bound === "lower" ? Math.floor(scaled) : Math.ceil(scaled);
  return Number.isSafeInteger(units) ? units : undefined;
}

/** A reloaded threshold or fee cap may change. The market, its tokens, chain and mode must still identify the same venues. */
function venueIdentity(config: Config): string | undefined {
  const market = config.markets?.[config.strategy?.market];
  if (!market || !config.chains?.[market.chain]) return;
  const { rebalance: _, ...identity } = market;
  return configHash({ mode: config.mode, key: config.strategy.market, chainId: config.chains[market.chain]!.chainId, market: identity });
}

/** Uses only the existing engine/bridge journal and its current venue read. No send, retry or fabricated episode. */
export function retainIdleArrival(journal: Journal, arrival: Arrival, snap: EngineSnapshot, read: NavReadWindow,
  scope: { config: Config; account?: string }): void {
  if (snap.down.base !== undefined || snap.down.hl !== undefined || snap.inFlight.length || snap.policy.inFlight ||
      navReadQualification(snap, read) !== undefined || read.readStartedAtMs < arrival.arrivedAt) return;
  const { config } = scope;
  const action = journal.action(arrival.id), sent = ourTransfers(journal).get(arrival.id);
  if (!action?.done || action.step !== "arrived" || !sent || sent.key.kind !== "bridge" || sent.key.direction !== arrival.direction ||
      !transferOf(action, config.markets[config.strategy.market]!.chain, bridgeRouteFor(config.mode))) return;
  if (config.mode === "live" && (!scope.account || String(action.data.recipient).toLowerCase() !== scope.account.toLowerCase())) return;
  const seq = action.steps.at(-1)!.seq;
  if (journal.action(arrivalCashId(seq))) return;
  const units = deliveredUnits(action);
  if (units === undefined) return;
  const source = journal.action(sent.episode);
  const planned = EPISODE_DATA.planned.safeParse(source?.steps[0]?.data);
  if (!source || !planned.success || venueIdentity(planned.data.config as Config) !== venueIdentity(config)) return;
  const initial = source.steps.find(x => x.seq === sent.seq);
  const intent = EPISODE_DATA.intent.safeParse(initial?.data);
  if (!intent.success || intent.data.target.kind !== "bridge" || intent.data.target.direction !== arrival.direction ||
      action.steps[0]!.seq <= sent.seq || String(parseUnits(sent.key.usd.toFixed(6), 6)) !== action.data.amount ||
      !source.steps.some(r => r.step === `step:${sent.step}:settled` && r.data.status === "applied" && r.data.by === "engine" &&
        r.data.intent === sent.intent && r.data.transferId === action.id)) return;
  const { pre, preRead } = intent.data, hl = arrival.direction === "toHyperCore", venue = hl ? "hl" : "base";
  if (!preRead?.[venue] || preRead.prices.block > snap.prices.block || preRead.prices.ts > snap.prices.ts) return;
  const sourceAt = Date.parse(action.steps.find(r => r.step === "sent" || r.step === "burned")?.at ?? "");
  if (config.mode === "live" && (!Number.isFinite(sourceAt) || (!hl && snap.prices.block <= preRead.prices.block))) return;
  if (hl && config.mode === "live" && (snap.hlAccountAtMs === undefined || !Number.isSafeInteger(snap.hlAccountAtMs) ||
      snap.hlAccountAtMs < sourceAt || snap.hlAccountAtMs > read.observedAtMs ||
      read.observedAtMs - snap.hlAccountAtMs > NAV_MAX_READ_AGE_MS)) return;
  // A second transfer or a local action might have raised the same cash balance. Leave such cases outstanding.
  if (journal.actions(BRIDGE_KIND).some(b => b.id !== action.id && (!b.done || b.steps.at(-1)!.seq >= sent.seq))) return;
  if (journal.actions(EPISODE_KIND).some(ep => ep.steps.some(row => {
    if (row.seq <= sent.seq || parseEpisodeStep(row.step)?.phase !== "intent") return false;
    const next = EPISODE_DATA.intent.safeParse(row.data);
    return !next.success || STEP_VENUE[next.data.target.kind] === venue || next.data.target.kind === "bridge";
  }))) return;
  const actual = preOf(snap);
  const market = config.markets[config.strategy.market]!;
  const unchangedDebt = pre.debt !== undefined && (pre.debt === snap.policy.debt || (pre.debt < snap.policy.debt &&
    preRead.borrowShares !== undefined && preRead.borrowShares === navBorrowShares(snap, market.collateral.decimals, market.loan.decimals)));
  if (hl ? pre.short === undefined || pre.short !== actual.short || pre.rawMargin === undefined || pre.rawMargin !== actual.rawMargin
         : pre.collateral === undefined || pre.collateral !== actual.collateral || !unchangedDebt ||
           preRead.walletCollateral === undefined || preRead.walletCollateral !== snap.policy.walletCollateral) return;
  // pre.wallet can include other stables; comparing against current USDC alone never credits their increase.
  const before = cashUnits(hl ? pre.freeMargin : pre.wallet, "upper");
  const after = cashUnits(hl ? actual.freeMargin : snap.balances.walletUsdc, "lower");
  if (before === undefined || after === undefined || BigInt(after - before) < units) return;
  journal.end(arrivalCashId(seq), ARRIVAL_CASH_KIND, "retained", { version: 1, transferId: action.id,
    arrivalSeq: seq, intentSeq: sent.seq, direction: arrival.direction, configHash: planned.data.configHash, netUnits: String(units),
    beforeUnits: before, afterUnits: after, baseBlock: snap.prices.block, observedAtMs: read.observedAtMs });
}
