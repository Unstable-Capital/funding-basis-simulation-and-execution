/**
 * What a rebalance would do for one reading. Placeholder stage: the decision is computed, logged and
 * alerted, but nothing is executed yet — transfers and resizing are stubs (see transfers.ts).
 *
 * Price falls  → the long's LTV rises: repay debt with the short's profit (USDC: Hyperliquid → lending chain).
 * Price rises  → the short's margin shrinks: borrow against the grown collateral, add margin (lending chain → Hyperliquid).
 * Either way, with fixed capital, total leverage then drifts from target, so both legs are resized together.
 */
import type { Config } from "../config/schema.ts";
import { pct } from "../format.ts";
import type { Alert } from "../monitor/evaluate.ts";
import type { Health, HealthInput } from "../monitor/health.ts";
import { removalFloor } from "../perp/venue.ts";
import { perpMarginFor, type Targets } from "../strategy/targets.ts";

export type RebalanceAction =
  | { kind: "none"; reason: string }
  /** shortDelta > 0: short this many more coins; < 0: buy them back. */
  | { kind: "adjust-hedge"; shortDelta: number; reason: string }
  /** Debt to repay, and how much of it the short can spare (the rest comes from the strategy wallet). */
  | { kind: "repay-long"; usd: number; fromShortUsd: number; reason: string }
  /** Margin to add, and how much of it the long can borrow (the rest comes from the Hyperliquid reserve). */
  | { kind: "add-short-margin"; usd: number; borrowUsd: number; reason: string }
  /** Both legs by this fraction: < 0 shrink, > 0 grow. */
  | { kind: "resize"; fraction: number; reason: string }
  | { kind: "emergency-deleverage-long"; usd: number; shortDelta: number; reason: string }
  | { kind: "emergency-shrink"; fraction: number; reason: string };

export interface RebalancePolicy {
  /** What the rebalancing setup derives: target LTV and perp margin, leverage, Hyperliquid leverage setting. */
  targets: Targets;
  maxNetDeltaRatio: number;
}

export function rebalancePolicy(config: Config, targets: Targets): RebalancePolicy {
  return { targets, maxNetDeltaRatio: config.monitor.maxNetDeltaRatio };
}

const usd = (x: number) => `${x.toFixed(2)} USD`;
const hedgeChange = (shortDelta: number) => `${shortDelta >= 0 ? "short" : "buy back"} ${Math.abs(shortDelta).toFixed(4)}`;

export function decideRebalance(input: HealthInput, h: Health, p: RebalancePolicy): RebalanceAction {
  const { longExposure: exposure, markPrice: mark } = input;
  const debt = input.lending.debtUsd;
  const shortSize = input.short?.size ?? 0;
  const readings = { collateral: input.lending.collateralValueUsd, debt, exposure, mark, shortSize, longRoom: h.longRoom, shortRoom: h.shortRoom };
  const bad = Object.entries(readings).filter(([, v]) => !Number.isFinite(v));
  if (bad.length > 0) throw new Error(`cannot decide a rebalance on a non-finite ${bad.map(([k]) => k).join(", ")}`);
  if (input.lending.collateralValueUsd === 0 && !input.short) return { kind: "none", reason: "no position" };

  // The long is valued at the lending oracle, as its room is; at the target LTV it is at its target distance.
  const t = p.targets;
  const collateral = input.lending.collateralValueUsd;
  const targetLtv = t.targetLtv;
  // An isolated Hyperliquid short is liquidated where its equity E falls to mm × notional N:
  // liq = P + (E − mm·N) / (S·(1 + mm)), so room = (E/N − mm)/(1 + mm), and room r takes margin (r·(1 + mm) + mm)·N.
  const shortNotional = shortSize * mark;
  const marginFor = (room: number) => perpMarginFor(room, t.maintenanceMargin) * shortNotional;

  if (h.band === "emergency") {
    if (h.tightestLeg === "long") {
      // Sell x of collateral to repay x of debt (no bridge needed): (D − x) / (C − x) = targetLtv; at most all of it.
      const x = Math.min(collateral, Math.max(0, (debt - targetLtv * collateral) / (1 - targetLtv)));
      // Keep the hedge neutral: the short goes to the exposure left (which also fixes any earlier drift).
      const shortDelta = (collateral > 0 ? exposure * (1 - x / collateral) : 0) - shortSize;
      return { kind: "emergency-deleverage-long", usd: x, shortDelta, reason: `long at ${pct(h.longRoom)} room: sell ${usd(x)} of collateral to repay debt, ${hedgeChange(shortDelta)} of the short` };
    }
    // Buying back f of an isolated short releases f of its margin (seen on testnet); moved back onto the position,
    // margin/notional goes from m to m / (1 − f): f = 1 − m / m_target.
    const fraction = Math.min(1, Math.max(0, 1 - marginFor(h.shortRoom) / marginFor(t.perp.target)));
    const long = input.lending.collateralValueUsd > 0 ? " and shrink the long to match" : "";
    return { kind: "emergency-shrink", fraction, reason: `short at ${pct(h.shortRoom)} room: buy back ${pct(fraction)} of the short, put its released margin back on it${long}` };
  }

  if (h.band === "rebalance") {
    if (h.tightestLeg === "long") {
      // Repaying leaves collateral as is: debt goes to targetLtv × collateral. The short can give margin down to
      // its target room, and Hyperliquid only releases it down to max(notional / leverage, 10% of notional).
      const repay = Math.max(0, debt - targetLtv * collateral);
      const floor = removalFloor(shortNotional, t.perpLeverage);
      const spare = Math.max(0, Math.min((input.short?.equityUsd ?? 0) - floor, marginFor(h.shortRoom) - marginFor(t.perp.target)));
      const fromShortUsd = Math.min(repay, spare);
      return { kind: "repay-long", usd: repay, fromShortUsd, reason: `long at ${pct(h.longRoom)} room: repay ${usd(repay)} of debt, ${usd(fromShortUsd)} of it from the short's profit and the rest from the strategy wallet` };
    }
    // Borrowing more must not push the long below its own target room (or it would need repaying next).
    const margin = Math.max(0, marginFor(t.perp.target) - marginFor(h.shortRoom));
    const borrowUsd = Math.min(margin, Math.max(0, targetLtv * collateral - debt));
    return { kind: "add-short-margin", usd: margin, borrowUsd, reason: `short at ${pct(h.shortRoom)} room: add ${usd(margin)} of margin, ${usd(borrowUsd)} of it borrowed on the long and the rest from the Hyperliquid reserve` };
  }

  if (Math.abs(h.netDeltaRatio) > p.maxNetDeltaRatio) {
    return { kind: "adjust-hedge", shortDelta: h.netDelta, reason: `hedge off by ${pct(Math.abs(h.netDeltaRatio))}: ${hedgeChange(h.netDelta)} of the short` };
  }

  // With fixed capital, total leverage (notional over equity on both venues) rises with the price whichever leg
  // holds the equity; the targets give its target. Lending leverage alone would read a price rise as room to grow
  // while the short's margin is draining.
  const targetLeverage = t.leverage;
  const leverage = `leverage ${h.leverage.toFixed(2)}x vs ${targetLeverage.toFixed(2)}x target`;
  if (h.equityUsd > 0 && Math.abs(h.leverage / targetLeverage - 1) > t.relever) {
    const fraction = targetLeverage / h.leverage - 1;
    // Grow only while the trade earns more than it costs (both legs are outside their triggers by now).
    if (fraction > 0 && !(h.carryApr > 0)) return { kind: "none", reason: `${leverage}, but carry is ${pct(h.carryApr)}: not adding` };
    return { kind: "resize", fraction, reason: `${leverage}: ${fraction < 0 ? "shrink" : "grow"} both legs by ${pct(Math.abs(fraction))}` };
  }

  return { kind: "none", reason: `${h.band}: ${pct(h.room)} room, hedge within ${pct(p.maxNetDeltaRatio)}, ${leverage}` };
}

/** Alert when the decision changes kind (amounts move every tick); `prev` is the last decision's kind. */
export function rebalanceAlert(prev: string, next: { kind: string; reason: string }): Alert | null {
  if (next.kind === prev) return null;
  if (next.kind === "failed") return { severity: "warn", text: `cannot decide on rebalancing: ${next.reason}` };
  if (next.kind === "none") return { severity: "info", text: `no rebalance needed: ${next.reason}` };
  return { severity: next.kind.startsWith("emergency") ? "critical" : "warn", text: `rebalance needed (not executed automatically yet): ${next.reason}` };
}
