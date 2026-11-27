/** Original Actions inputs, never a source receipt, funding proof or submission permit. */
import { formatSize } from "@nktkas/hyperliquid/utils";
import { z } from "zod";
import { cloidFor, configHash, legStateSchema, type ActionContext, type SignedHlAction } from "../engine/types.ts";
import { limitPriceFor, lotOf, MIN_ORDER_USD, removalFloor, TAKER_FEE } from "../perp/venue.ts";
import { ADVERSE_MOVE, GROWTH_FILL_ALLOWANCE } from "../rebalance/policy.ts";
import { perpDistance, type Targets } from "../strategy/targets.ts";
import { hlLegs, type HlReading } from "./snapshot.ts";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), number = z.number(), positive = number.positive();
const leverage = z.strictObject({ type: z.enum(["cross", "isolated"]), value: positive.int().max(1000) });
const acquisition = z.strictObject({ clockId: z.string().uuid(), startedAtUtcMs: count, completedAtUtcMs: count,
  startedAtMonotonicNs: z.string().regex(/^(0|[1-9][0-9]{0,29})$/), completedAtMonotonicNs: z.string().regex(/^(0|[1-9][0-9]{0,29})$/) });
const reading = z.strictObject({
  at: count, acquisition: acquisition.optional(),
  source: z.strictObject({ kind: z.literal("hl-account-source.v1"), sourceId: z.string().uuid(), policySha256: z.string().regex(/^[a-f0-9]{64}$/), observationSha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  market: z.strictObject({ coin: z.string().min(1).max(64), asset: count.max(100000), mid: positive, mark: positive,
    fundingRateHourly: number, maxLeverage: positive.int().max(1000), szDecimals: count.max(8) }),
  state: z.strictObject({
    clearinghouseUtcMs: count.optional(), leverage,
    position: z.strictObject({ size: number, entryPrice: number.nonnegative(), rawMargin: number, margin: number,
      liquidationPrice: number.nonnegative().nullable() }).nullable(),
    account: z.strictObject({ abstraction: z.string().min(1).max(64), perpEquity: number, withdrawable: number.nonnegative(), spotUsdc: number.nonnegative(),
      positions: z.array(z.strictObject({ coin: z.string().min(1).max(64), size: number, entryPrice: number.nonnegative(),
        liquidationPrice: number.nonnegative().nullable(), marginUsed: number, fundingSinceOpen: number.optional(), leverage })).max(256) }),
  }),
});
const decision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("order"), side: z.enum(["buy", "sell"]), size: positive, reduceOnly: z.boolean() }),
  z.strictObject({ kind: z.literal("leverage"), purpose: z.enum(["initial-isolation", "growth-leverage"]), leverage: positive.int().max(1000) }),
  z.strictObject({ kind: z.literal("margin"), purpose: z.enum(["growth-release", "target-margin"]), usd: number }),
]);
export const hlSizingSchema = z.strictObject({
  kind: z.literal("hl-action-sizing.v1"),
  target: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("short"), size: number.nonnegative() }),
    z.strictObject({ kind: z.literal("margin"), rawMargin: number, restoreGrowthRelease: z.literal(true).optional() })]),
  context: z.strictObject({ pre: legStateSchema, hlAt: count.nullable(), credit: z.strictObject({ freeMargin: number.nonnegative(), wallet: number.nonnegative() }),
    rawFundingSlack: number.nonnegative(), slippageBps: count.max(9999), slippageFrom: z.enum(["config", "context"]) }),
  targets: z.strictObject({ openingLeverage: positive.int().max(1000), maintenanceMargin: positive, perpTrigger: number.nonnegative() }),
  initial: reading,
  decisions: z.array(z.strictObject({ ordinal: count.max(3), reading, decision })).min(1).max(4),
});
export type HlActionSizing = z.infer<typeof hlSizingSchema>;
type Decision = z.infer<typeof decision>;
const freeze = <T>(x: T): T => { if (x && typeof x === "object") { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
const check = (x: unknown): void => { if (!x) throw new Error("hl-sizing:mismatch"); };
const same = (a: unknown, b: unknown) => configHash(a) === configHash(b);
const microDown = (usd: number) => Math.floor(usd * 1e6 + 1e-6) / 1e6;
const microUp = (usd: number) => Math.ceil(usd * 1e6 - 1e-6) / 1e6;
function removable(r: HlReading): number {
  const p = r.state.position; if (!p) return 0;
  const size = Math.abs(p.size), moved = r.market.mark * (1 + ADVERSE_MOVE);
  return Math.max(0, p.margin - (removalFloor(size * Math.max(moved, p.entryPrice), r.state.leverage.value) + size * (moved - r.market.mark)));
}

/** Each returned snapshot has its own immutable prefix; later readbacks cannot rewrite an earlier request. */
export class HlSizingTrace {
  readonly #base: Omit<HlActionSizing, "decisions">;
  readonly #decisions: HlActionSizing["decisions"] = [];
  constructor(target: HlActionSizing["target"], initial: HlReading, ctx: ActionContext, t: Targets, slippageBps: number, rawFundingSlack: number) {
    this.#base = freeze(structuredClone({ kind: "hl-action-sizing.v1", target, initial,
      context: { pre: ctx.pre, hlAt: ctx.hlAt ?? null, credit: { freeMargin: ctx.credit?.freeMargin ?? 0, wallet: ctx.credit?.wallet ?? 0 },
        rawFundingSlack, slippageBps: ctx.slippageBps ?? slippageBps, slippageFrom: ctx.slippageBps === undefined ? "config" : "context" },
      targets: { openingLeverage: t.perpLeverage, maintenanceMargin: t.maintenanceMargin, perpTrigger: t.perp.trigger } }));
  }
  next(reading: HlReading, decision: Decision): HlActionSizing {
    this.#decisions.push(freeze(structuredClone({ ordinal: this.#decisions.length, reading, decision })));
    return freeze(structuredClone({ ...this.#base, decisions: this.#decisions }));
  }
}

/** Reproduce each required next decision, including skipped setup branches; inputs still require independent authentication. */
export function validateHlSizing(input: HlActionSizing): HlActionSizing {
  const v = hlSizingSchema.parse(input), initial = v.initial;
  const held = hlLegs(initial).short!, lot = lotOf(initial.market.szDecimals);
  check(!initial.state.position || initial.state.position.size <= 0 && initial.state.leverage.type === "isolated");
  let previousRank = -1;
  for (const [i, item] of v.decisions.entries()) {
    const r = item.reading, d = item.decision, before = v.decisions.slice(0, i);
    check(item.ordinal === i && (i !== 0 || same(r, initial)));
    check(r.market.coin === initial.market.coin && r.market.asset === initial.market.asset && r.market.szDecimals === initial.market.szDecimals);
    check(r.at >= (i === 0 ? initial.at : v.decisions[i - 1]!.reading.at));
    if (r.acquisition) {
      const a = r.acquisition; check(a.startedAtUtcMs === r.at && a.completedAtUtcMs >= a.startedAtUtcMs &&
        BigInt(a.completedAtMonotonicNs) >= BigInt(a.startedAtMonotonicNs));
      const old = i > 0 ? v.decisions[i - 1]!.reading.acquisition : undefined;
      if (old) check(a.clockId === old.clockId && a.startedAtUtcMs >= old.completedAtUtcMs && BigInt(a.startedAtMonotonicNs) >= BigInt(old.completedAtMonotonicNs));
    }
    if (v.target.kind === "margin") {
      check(v.decisions.length === 1 && d.kind === "margin" && d.purpose === "target-margin" && r.state.position);
      if (d.kind !== "margin" || !r.state.position) throw new Error("hl-sizing:mismatch");
      const delta = v.target.rawMargin - (v.context.pre.rawMargin ?? r.state.position.rawMargin);
      if (v.target.restoreGrowthRelease) {
        const owed = Math.round(delta * 1e6) / 1e6;
        check(owed > 0 && owed <= microDown(hlLegs(r).freeMargin!) && d.usd === owed);
      } else {
        const expected = delta > 0 ? microDown(Math.min(delta, hlLegs(r).freeMargin!)) : -microDown(Math.min(-delta, removable(r)));
        check(Math.abs(delta) >= .01 && Math.abs(expected) >= .01 && d.usd === expected);
      }
      continue;
    }
    const lots = Math.floor(Math.abs(v.target.size - held) / lot + 1e-9), shrinking = v.target.size < held;
    check(lots > 0);
    const closing = shrinking && v.target.size < lot / 2;
    const size = closing ? held : lots / 10 ** initial.market.szDecimals;
    check(closing || size * Math.min(initial.market.mark, initial.market.mid) >= MIN_ORDER_USD);
    const mark = initial.market.mark;
    const need = (lev: number) => size * ((mark * (1 + ADVERSE_MOVE)) / lev + Math.max(0, mark - r.market.mid) + mark * GROWTH_FILL_ALLOWANCE);
    const lacks = (lev: number) => need(lev) - hlLegs(r).freeMargin! > 1e-6;
    // Resume after the previous branch. Actions never revisits release after raising leverage,
    // or re-releases margin if a readback's price/free balance has changed.
    let rank = 3, expected: Decision = { kind: "order", side: shrinking ? "buy" : "sell", size, reduceOnly: shrinking };
    const openingLeverage = v.context.pre.perpLeverage ?? v.targets.openingLeverage;
    if (!shrinking && previousRank < 0 && !r.state.position &&
        (r.state.leverage.type !== "isolated" || r.state.leverage.value !== openingLeverage)) {
      rank = 0; expected = { kind: "leverage", purpose: "initial-isolation", leverage: openingLeverage };
    }
    if (!shrinking && rank === 3 && previousRank < 1 && r.state.position && lacks(r.state.leverage.value)) {
      const move = microUp(Math.min(removable(r), need(r.state.leverage.value) - hlLegs(r).freeMargin!));
      if (move >= .01) { rank = 1; expected = { kind: "margin", purpose: "growth-release", usd: -move }; }
    }
    if (!shrinking && rank === 3 && previousRank < 2 && lacks(r.state.leverage.value)) {
      let chosen: number | undefined;
      for (let lev = r.state.leverage.value + 1; lev <= r.market.maxLeverage; lev++) {
        const margin = (r.state.position?.margin ?? 0) + size * mark / lev - size * mark * TAKER_FEE;
        if (perpDistance(margin / ((held + size) * mark), v.targets.maintenanceMargin) < v.targets.perpTrigger) break;
        if (!lacks(lev)) { chosen = lev; break; }
      }
      // No feasible setting deliberately falls through to an IOC, which may only fill partially.
      if (chosen !== undefined) { rank = 2; expected = { kind: "leverage", purpose: "growth-leverage", leverage: chosen }; }
    }
    check(same(d, expected) && rank > previousRank);
    if (rank === 3) check(i === v.decisions.length - 1 && (!shrinking || v.decisions.length === 1));
    previousRank = rank;
    // Readbacks prove no effect by themselves; later registration must bind each earlier signed key/settlement.
    check(before.every(x => x.decision.kind !== "order"));
  }
  return freeze(v);
}

/** The exact SDK-canonical request is the last decision, with a cloid derived from the real attempt. */
export function checkHlSizingAction(sizing: HlActionSizing, action: SignedHlAction["action"], origin: { episode: string; step: number; attempt: number; operation: string }): HlActionSizing {
  const v = validateHlSizing(sizing), last = v.decisions.at(-1)!, d = last.decision, r = last.reading;
  check(origin.operation === (v.target.kind === "short" ? "resizeShort" : d.kind === "margin" && d.usd < 0 ? "removeMargin" : "addMargin"));
  let expected: SignedHlAction["action"];
  if (d.kind === "order") expected = { type: "order", orders: [{ a: r.market.asset, b: d.side === "buy", p: limitPriceFor(r.market.mid, d.side, v.context.slippageBps, r.market.szDecimals),
    s: formatSize(d.size, r.market.szDecimals), r: d.reduceOnly, t: { limit: { tif: "Ioc" } }, c: cloidFor(origin.episode, origin.step, origin.attempt) }], grouping: "na" };
  else if (d.kind === "margin") expected = { type: "updateIsolatedMargin", asset: r.market.asset, isBuy: (r.state.position?.size ?? 0) > 0, ntli: Math.round(d.usd * 1e6) };
  else expected = { type: "updateLeverage", asset: r.market.asset, isCross: false, leverage: d.leverage };
  check(same(action, expected));
  return v;
}
