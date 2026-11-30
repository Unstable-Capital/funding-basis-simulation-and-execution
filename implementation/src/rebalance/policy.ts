/**
 * The rebalancing policy: one reading of both legs → an ordered plan of steps. Pure: nothing here executes (the
 * monitor computes the plan and alerts on it).
 *
 * It is simulate() in simulation/4_simulate/rebalance_sim.py (rebalance_sim_btc.py runs the same engine), decision
 * for decision; test/replay.test.ts replays exported windows of the simulation through it:
 *
 * - emergency (lines 301–319): a leg below its emergency distance, even with a transfer in flight → shrink both legs
 *   so that leg is back at its trigger on its own equity (the lending cut also brings the oracle LTV back).
 * - re-centre (331–369): a leg below its trigger, or leverage below target × (1 − relever), and no transfer in flight
 *   → both legs on their targets for the total equity, not counting money in transit; the side holding the excess
 *   decides the direction (recentre()). A transfer goes only if it exceeds its fees.
 * - arrival (223–237): bridged USDC landed → Hyperliquid margin, or on the chain: repay, then resize both legs.
 *
 * Rules "simulation" reproduce simulate() exactly (the replay). Rules "live" depart from it where we chose to or where
 * Hyperliquid differs from the simulated venue (src/perp/paper.ts, measured on testnet):
 *
 * - Both legs in emergency: the larger cut (the smaller size), which fixes both at once; the simulation cuts for the
 *   lending leg. A leg with no equity left closes both legs; the simulation sizes them below zero.
 * - The simulation has one Hyperliquid balance; live, free perps USDC counts as perp equity and goes on the position
 *   (first of all when the short is in emergency: that waits for no chain step).
 * - Margin comes off a position only down to max(notional / leverage, 10% of notional) at its own leverage setting,
 *   and removals keep room above that for the mark rising ADVERSE_MOVE before they execute.
 * - Growing a short takes size × mark / leverage of free USDC at order time (Hyperliquid fills only what that covers,
 *   and nothing below $10): surplus margin is moved out first, and the long grows no further than the short can
 *   follow now. The rest of a short's growth waits for USDC being bridged in; with none coming, a re-centre (cause
 *   "hedge") bridges the perp's share over.
 * - Reducing a short releases the same share of its margin, less the taker fee, to free USDC: it is put back on the
 *   position.
 * - A short off collateral × ratio by more than monitor.maxNetDeltaRatio is adjusted alone (not simulated); when
 *   Hyperliquid can do that on its own (a reduction always can), it does not wait for a transfer in flight.
 * - Stablecoins in the chain's wallet (a transfer that landed, a deposit) are repaid and both legs resized, as on
 *   arrival, from bridge.minTransferUsd up. Less than that (but over MIN_IDLE_USD) is counted in equity and repaid by
 *   the next re-centre (or lending emergency) as its first step. Collateral left in the wallet (`walletCollateral`) is
 *   counted with the long and supplied by its next resize. Transfers below bridge.minTransferUsd are not sent. With
 *   capital.maxEquityUsd, wallet stablecoins beyond the cap are idle: not counted, so neither repaid nor re-levered.
 * - A withdrawal from Hyperliquid pays Hyperliquid's fee (HL_WITHDRAW_FEE_USD) on top of the amount: it leaves the
 *   amount plus HL_WITHDRAW_RESERVE_USD (the fee and HyperEVM's gas) free, and goes only if the amount beats both fees
 *   (bridge.ts's cap and Hyperliquid's).
 * - Short sizes are whole lots (PolicyState.lot): every resizeShort target is on the lot grid, so the order (held −
 *   target) is a whole number of lots. Hyperliquid takes no order under MIN_ORDER_USD, reduce-only included, but one
 *   closing the whole short (R0b); an order is valued at orderPrice, the least price it may be judged at. The legs
 *   resize together or not at all (none when the short's change is not such an order); an emergency's cut is rounded
 *   up to one instead (never skipped). The hedge is off when |collateral × ratio − short| × mark exceeds
 *   max(maxNetDeltaRatio × N, MIN_ORDER_USD + one lot), what isSafe allows.
 * - The short's leverage setting is never lowered; a growth raises it to the target's (R0b: raising keeps the margin
 *   and, from 10x, lowers the removal floor to 10% of notional), so new fills are planned at the higher of the two,
 *   while the surplus margin moved out before the growth is sized at the current setting (the removal runs first).
 * - Live, a re-centre that shrinks the long and bridges x keeps it in the shrink (resizeLong.keep: the shrink and the
 *   borrow in one executor transaction; shrinkKeeps), as much of x as its proceeds' minimum covers with a least repay
 *   left (the post-state within x − k of the borrow's, and less than a transfer's worth); the simulation borrows after
 *   the resize.
 *
 * Forward growth can reserve margin first. Both legs settle before the separate borrow that funds its transfer.
 */
import type { GrowthOrder } from "../log/growth-order.ts";
import { bridgeSuppressionText, type BridgeSuppression } from "../log/bridge-suppression.ts";
import { feeCapUsd } from "../bridge/config.ts";
import { HL_WITHDRAW_RESERVE_USD, withdrawalCostUsd } from "../bridge/hypercore.ts";
import type { Direction } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { pct, usd } from "../format.ts";
import type { Alert } from "../monitor/evaluate.ts";
import { MIN_ORDER_USD, orderable, removalFloor, TAKER_FEE } from "../perp/venue.ts";
import { lendingDistance, ltvFor, perpDistance, perpMarginFor, type Targets } from "../strategy/targets.ts";
import { projectReductionFunding } from "./reduction-funding.ts";

/** One reading of both legs. */
export interface PolicyState {
  /** Collateral tokens (Q). */
  collateral: number;
  /** Debt in loan tokens, taken as USD (D). */
  debt: number;
  /** Morpho oracle price of one collateral token: LTV and the lending distance. */
  oracle: number;
  /** Hedge coin's Hyperliquid mark: the short's distance and value. */
  mark: number;
  /** Live: observed mid for the reduction's buyback limit and the local margin needed for a growth sell. */
  mid?: number;
  /** Hedge-coin units per collateral token; the collateral's market price is mark × ratio (trades, equity). */
  ratio: number;
  /** Hedge coins shorted (S). */
  short: number;
  /** The short's isolated margin, unrealized PnL included (M). */
  margin: number;
  /** Free USDC in the Hyperliquid perps account, not on the position (0 in the simulation). */
  freeMargin: number;
  /**
   * Stablecoins in the strategy's wallet on the chain (the loan token and bridged USDC, taken as USD): a transfer
   * that landed and is not repaid yet, or a deposit. The simulation repays on arrival, so it has some only then.
   */
  wallet: number;
  /** The short's isolated leverage setting; without a short, the target's (set before one is opened). */
  perpLeverage?: number;
  /** The short is cross-margined: refused, the plans move isolated margin. */
  cross?: boolean;
  /**
   * Live: the short's entry price. Its removal floor is taken on the notional at the higher of the entry and the mark:
   * R0b could not tell which Hyperliquid uses (HL-RULES row 3), and they differ most where a withdrawal matters, a
   * short's profit after a fall (entry over the mark).
   */
  entryPrice?: number;
  /**
   * Live: collateral tokens in the strategy's wallet, not supplied (what a router or a close left there). Counted with
   * the long (its equity and hedge, and a resize's target), and supplied by the long's next resize: a resizeLong
   * target includes it, and the action supplies it before trading the rest. The lending distance stays Morpho's.
   */
  walletCollateral?: number;
  /** Live (required): the hedge coin's lot, 10^−szDecimals coins; Hyperliquid's sizes are whole lots. */
  lot?: number;
  /** A bridge transfer is in flight: only emergencies act. */
  inFlight: boolean;
}

/** Collateral and short sizes are targets; USD amounts are moved as given. */
export type Step =
  /**
   * The long to `collateral` tokens at the market price: grow = flash-loan open with no equity, shrink = close repaying
   * debt with all of the proceeds. Live, the target counts PolicyState.walletCollateral: supplied first, the rest traded.
   * `keep` (live, a shrink only): USD of the proceeds the close leaves in the wallet instead of repaying them, staged
   * for the bridge to Hyperliquid after it: the shrink and the borrow of a rise's re-centre in one transaction
   * (recentre(), shrinkKeeps). It is the most kept, the bridge's x: the close keeps k ≤ x of its quote's minimum
   * (executor.ts keepTerms), and the bridge sends what it kept.
   */
  | { kind: "resizeLong"; collateral: number; keep?: number }
  | { kind: "borrow"; usd: number }
  /** Repay from the wallet's stablecoins. */
  | { kind: "repay"; usd: number }
  /** Send USDC between the chain's wallet and Hyperliquid perps; it lands later (planArrival). */
  | { kind: "bridge"; direction: Direction; usd: number }
  | { kind: "resizeShort"; size: number }
  /** Isolated margin: free perps USDC onto the short (add), or off it (remove). */
  | { kind: "addMargin"; usd: number; restoreGrowthRelease?: true }
  | { kind: "removeMargin"; usd: number };

export interface Plan {
  bridgeSuppression?: BridgeSuppression;
  growthOrder?: GrowthOrder;
  cashSource?: "counted-wallet" | "bridge-arrival";
  kind: "none" | "emergency" | "recentre" | "arrival" | "hedge";
  /**
   * Emergency: the leg cut for ("both": the larger cut). Re-centre: what fired it, lending first, then perp, then
   * leverage; live, "hedge": a short Hyperliquid cannot grow back to collateral × ratio on its own.
   */
  cause?: "lending" | "perp" | "both" | "leverage" | "hedge";
  steps: Step[];
  reason: string;
}

/** What steps cost in loan tokens (USD) beyond the amounts they move. */
export interface Costs {
  /** A resize trading `usd` of collateral: swap cost, added to the debt (the simulation books gas here too). */
  resize(usd: number): number;
  /** Repaying bridged USDC on arrival, added to the debt (the simulation: mint and repay gas). */
  repay: number;
  /**
   * What a transfer of `usd` costs: its fee, taken out of the amount; live, a withdrawal from Hyperliquid also pays
   * Hyperliquid's fee (HL_WITHDRAW_FEE_USD), debited on top of the amount.
   */
  bridgeFee(usd: number, direction: Direction): number;
}

export interface Policy {
  targets: Targets;
  rules: "live" | "simulation";
  /** Live: the short is adjusted alone when off collateral × ratio by more than this share of the larger leg. */
  maxNetDeltaRatio: number;
  /** Live: no smaller transfer (the bridge refuses it), and no smaller wallet balance is repaid. */
  minTransferUsd: number;
  minRebalanceTransferUsd?: number;
  /** Live: how far a sell's IOC limit sits under the mid (config.execution.slippageBps): see orderPrice. */
  slippageBps: number;
  /** Live: capital.maxEquityUsd. Wallet stablecoins that would take equity past it are idle (see counted()). */
  maxEquityUsd?: number;
  /**
   * Live: a re-centre that shrinks the long and bridges keeps what it bridges in the shrink (resizeLong.keep,
   * shrinkKeeps) rather than borrowing it after; default true. False plans the separate borrow (tests compare the two).
   */
  keepOnShrink?: boolean;
  /** Fixed-snapshot ordinary-reduction projection; absent inputs explicitly leave the legacy path unsupported. */
  reductionBounds?: { collateralDecimals: number; loanDecimals: number; maxOracleDeviationBps: number; bridgeFee: { maxFeeUsd: number; maxFeeBps: number } };
  costs: Costs;
}

/** resize() skips a long trade below $1 (and then leaves the short alone too). */
const MIN_RESIZE_USD = 1;
/** Live: no margin moves below $1 (the engine's goals take the same floor). */
export const MIN_MARGIN_MOVE_USD = 1;
/** Live: wallet stablecoins over this are repaid by the next plan acting on the chain (less is not worth a transaction). */
export const MIN_IDLE_USD = 1;
/**
 * Live: the least a shrink that keeps part of its proceeds (resizeLong.keep) still repays, at the planned proceeds net
 * of their costs (shrinkKeeps) and at the signed quote's minimum when it runs (executor.ts keepTerms). The executor's
 * close flash-borrows and repays repayAssets = minOut − k (repayShares 0), and Morpho Blue reverts a flash loan of
 * nothing (flashLoan: `require(assets != 0, ZERO_ASSETS)`) and a repay of no assets and no shares (repay:
 * `exactlyOneZero(assets, shares)`, INCONSISTENT_INPUT): one base unit is the least valid. A cent: the least amount
 * the engine moves anywhere (engine.ts call()), clear of the USD → base-unit conversion (actions.ts shrinkKeep), and
 * all it costs the bridge. No allowance for a quote under the plan's: keepTerms takes it off the quote it signs (the
 * re-quote right before the send), and the cap at the target LTV, not the repay, keeps the close's withdrawal healthy.
 */
export const MIN_KEEP_REPAY_USD = 0.01;
/**
 * Live: how far the mark may rise between the reading and a Hyperliquid step. Margin removals leave room for it above
 * the floor, growth asks for that much more free USDC, and margin released by a reduction is counted net of its loss.
 */
export const ADVERSE_MOVE = 0.005;

/**
 * Live: how far under the mark a growth's fill is budgeted, as a share of the mark. Hyperliquid takes notional /
 * leverage at the mark plus size × (mark − fill) of free USDC to open (HL-RULES test 6: fills 1–4.4 bps under the
 * mark), on top of the room ADVERSE_MOVE keeps for the mark itself.
 */
export const GROWTH_FILL_ALLOWANCE = 0.001;

/** Local USDC required per coin sold, including the mark/mid spread and adverse execution allowance. */
export const shortGrowthUnit = (mark: number, mid: number, leverage: number) =>
  mark * (1 + ADVERSE_MOVE) / leverage + Math.max(0, mark - mid) + mark * GROWTH_FILL_ALLOWANCE;

/** A prefunded grow crosses venue reads before it can sell. Budget an extra 50 bps of
 * incremental notional for a widening spread. Before submitting the long, require 10 bps still
 * free above the current sell estimate. The eventual sell uses its own fresh affordability check. */
export function shortGrowthReservationUnit(mark: number, mid: number, leverage: number, phase: "plan" | "before-long"): number {
  const headroom = phase === "plan" ? ADVERSE_MOVE : GROWTH_FILL_ALLOWANCE;
  return shortGrowthUnit(mark, mid, leverage) + mark * headroom;
}

/** Margin to retain on the existing short against a move before the matching growth lands. */
export function growthMarginFloor(mark: number, short: number, t: Targets, boundary: "emergency" | "trigger"): number {
  const moved = mark * (1 + ADVERSE_MOVE);
  return perpMarginFor(t.perp[boundary], t.maintenanceMargin) * short * moved + short * (moved - mark);
}

/** Recognize journaled, explicitly prefunded pairs. Older long-first plans keep their original execution order. */
export function prefundedShortIndex(plan: { kind: string; steps: readonly Step[] }): number {
  if (plan.kind !== "recentre") return -1;
  return plan.steps.findIndex((step, i, steps) => {
    if (step.kind !== "resizeShort" || steps[i - 1]?.kind !== "resizeLong") return false;
    if (i === steps.length - 1 && steps[i - 2]?.kind === "removeMargin") return true;
    const borrow = steps[i + 1]?.kind === "addMargin" ? i + 2 : i + 1;
    const bridge = steps[borrow + 1];
    return steps[borrow]?.kind === "borrow" && bridge?.kind === "bridge" && bridge.direction === "toHyperCore";
  });
}

/**
 * Live: what a sale of collateral may cost beyond its market price (mark × ratio): the aggregator's fee, price impact
 * and the pools' distance from the mark (the fork's real routes: within 30 bps; the plan budgets ≈ 6 bps). An emergency
 * cut is sized for it (see emergencyCosts).
 */
export const SWAP_COST_ALLOWANCE = 0.003;

/**
 * Live: what an emergency's own trades cost, so that it lands at or above its trigger once they are paid (a cut sized
 * on the reading alone lands a hair under it: the fork's L6 at d_L 27.7% for 28%, the +7% perp emergency at 7.97% for
 * 8%). The simulation's cut is sized on the reading (`sale` 1, `perUnit` 0).
 *
 * - `sale`: the share of a sale's value at the market price that repays debt. The executor's shrink repays the
 *   quote's minimum out (executor.ts shrinkTerms: the quote less execution.slippageBps; the rest of the proceeds
 *   lands in the wallet), after the route's own cost (SWAP_COST_ALLOWANCE).
 * - `perUnit`: what reducing the short costs per USD of notional at the mark: Hyperliquid's taker fee, and the
 *   buy-back's fill above the mark (as far as a growth's under it: GROWTH_FILL_ALLOWANCE).
 */
export function emergencyCosts(p: Pick<Policy, "rules" | "slippageBps">): { sale: number; perUnit: number } {
  if (p.rules === "simulation") return { sale: 1, perUnit: 0 };
  return { sale: (1 - p.slippageBps / 10_000) * (1 - SWAP_COST_ALLOWANCE), perUnit: TAKER_FEE + GROWTH_FILL_ALLOWANCE };
}

/**
 * The live policy. Gas is paid in ETH, not added to the debt, and swap costs are known only once quoted, so the plan
 * counts neither; a transfer must beat the bridge's fee cap, plus Hyperliquid's withdrawal fee on the way out.
 */
export function rebalancePolicy(config: Config, targets: Targets): Policy {
  const market = config.markets[config.strategy.market]!;
  return {
    targets,
    rules: "live",
    maxNetDeltaRatio: config.monitor.maxNetDeltaRatio,
    minTransferUsd: config.bridge.minTransferUsd,
    minRebalanceTransferUsd: config.bridge.minRebalanceTransferUsd,
    slippageBps: config.execution.slippageBps,
    ...(config.execution.reductionFundingProjection && { reductionBounds: {
      collateralDecimals: market.collateral.decimals, loanDecimals: market.loan.decimals, maxOracleDeviationBps: config.execution.maxOracleDeviationBps,
      bridgeFee: { maxFeeUsd: config.bridge.maxFeeUsd, maxFeeBps: config.bridge.maxFeeBps },
    } }),
    ...(config.capital.maxEquityUsd !== undefined && { maxEquityUsd: config.capital.maxEquityUsd }),
    costs: {
      resize: () => 0,
      repay: 0,
      bridgeFee: (x, direction) => (direction === "fromHyperCore" ? withdrawalCostUsd(feeCapUsd(config.bridge, x)) : feeCapUsd(config.bridge, x)),
    },
  };
}

/** The collateral's market price: mark × ratio. */
const price = (s: Pick<PolicyState, "mark" | "ratio">) => s.mark * s.ratio;
/** The chain's equity: the long (live, collateral in the wallet counted with it: see counted()) less the debt. */
const lendingEquity = (s: Pick<PolicyState, "collateral" | "debt" | "mark" | "ratio">) => s.collateral * price(s) - s.debt;
const perpEquity = (s: Pick<PolicyState, "margin" | "freeMargin">) => s.margin + s.freeMargin;
/** Total equity: both legs and the wallet's stablecoins (money in transit is not counted). */
export const equity = (s: PolicyState) => lendingEquity(s) + s.wallet + perpEquity(s);

/** Distances from liquidation, as simulated (lines 272–274): the lending one at the oracle, the perp one at the mark. */
export function distances(s: PolicyState, t: Targets): { lending: number; perp: number } {
  return {
    lending: s.collateral > 0 ? lendingDistance(s.debt / (s.collateral * s.oracle), t.lltv) : 1,
    perp: s.short > 0 ? perpDistance(s.margin / (s.short * s.mark), t.maintenanceMargin) : 1,
  };
}

/** Ordinary triggers in production priority order. Other work such as emergencies can supersede them. */
export function ordinaryTriggers(s: PolicyState, d: ReturnType<typeof distances>, t: Targets) {
  const leverage = s.collateral * price(s) / equity(s);
  const leverageTrigger = t.leverage * (1 - t.relever);
  const fired: ("lending" | "perp" | "leverage")[] = [];
  if (d.lending < t.lending.trigger) fired.push("lending");
  if (d.perp < t.perp.trigger) fired.push("perp");
  if (t.relever > 0 && leverage < leverageTrigger) fired.push("leverage");
  return { leverage, leverageTrigger, fired };
}

/**
 * cap_q (lines 120–130): the largest long the lending leg can grow to, buying at the market price, with the oracle LTV
 * still at target. Matters when the oracle lags the market.
 */
export function capCollateral(q: number, s: Pick<PolicyState, "collateral" | "debt" | "oracle" | "mark" | "ratio">, t: Targets): number {
  const px = price(s);
  const denom = px - t.targetLtv * s.oracle;
  if (q > s.collateral && denom > 0) {
    const qMax = (s.collateral * px - s.debt) / denom;
    if (q > qMax) return Math.max(qMax, s.collateral);
  }
  return q;
}

/** Refuse a reading no plan should be made on. */
function check(s: PolicyState, p: Policy) {
  const bad = Object.entries(s).filter(([, v]) => typeof v === "number" && !Number.isFinite(v));
  if (bad.length > 0) throw new Error(`cannot plan a rebalance on a non-finite ${bad.map(([k]) => k).join(", ")}`);
  if (!(s.oracle > 0 && s.mark > 0 && s.ratio > 0)) throw new Error("cannot plan a rebalance on a price or hedge ratio of zero");
  if (p.rules === "live" && !(s.lot! > 0)) throw new Error("the live rules need the hedge coin's lot (PolicyState.lot: 10^−szDecimals)");
  if (s.short < 0) throw new Error("the hedge coin's perp position is a long, not a short: close it by hand");
  if (s.cross) throw new Error("the short is cross-margined and the plans move isolated margin: make it isolated by hand");
}

export function planRebalance(reading: PolicyState, p: Policy): Plan {
  check(reading, p);
  const t = p.targets;
  const live = p.rules === "live";
  if (!(reading.collateral > 0)) {
    // The simulation stops managing once the long is gone; live, a stray short is closed.
    return live && reading.short > 0 ? hedge(reading, p) : { kind: "none", steps: [], reason: "no long position" };
  }
  const s = counted(reading, p);
  // Live: a short off collateral × ratio that Hyperliquid can fix on its own (a reduction always can).
  const hedging = live && hedgeOff(s, p);
  const fixable = hedging && perpSteps(s, p, s.collateral * s.ratio, {}).missing === 0;
  const d = distances(reading, t);
  if (d.lending < t.lending.emergency || d.perp < t.perp.emergency) return emergency(s, p, d);
  const { leverage, fired } = ordinaryTriggers(s, d, t);
  const cause = fired[0];
  const state = `lending ${pct(d.lending)} · perp ${pct(d.perp)} from liquidation · leverage ${leverage.toFixed(2)}x (target ${t.leverage.toFixed(2)}x)`;
  if (s.inFlight) {
    if (fixable) return hedge(s, p);
    return { kind: "none", steps: [], reason: `${state}${cause ? `: ${cause} past its trigger, waiting for the transfer in flight` : ""}` };
  }
  if (live && s.wallet >= p.minTransferUsd) return planArrival(reading, p, "fromHyperCore", s.wallet, "counted-wallet");
  // Idle wallet cash above is handled under its own baseline. Only ordinary transfers use the override.
  if (live && p.minRebalanceTransferUsd !== undefined) p = { ...p, minTransferUsd: p.minRebalanceTransferUsd };
  if (cause) return recentre(s, p, d, cause, leverage);
  if (hedging) return fixable ? hedge(s, p) : recentre(s, p, d, "hedge", leverage);
  return { kind: "none", steps: [], reason: `${state}: within the triggers` };
}

/**
 * Live: the reading as the plans count it: the wallet's collateral with the long (`collateral` includes it,
 * `walletCollateral` says how much of it is still in the wallet), for its equity, its hedge and a resize's target; and
 * the wallet's stablecoins only up to Policy.maxEquityUsd ({@link countedWallet}). distances() is taken on the reading
 * itself. The simulation's reading as it is.
 */
function counted(s: PolicyState, p: Policy): PolicyState {
  return p.rules === "simulation" ? s : countedState(s, p.maxEquityUsd);
}

/** The live reading as the plans count it (counted()): the wallet's collateral with the long, its stablecoins up to `maxEquityUsd`. */
export function countedState(s: PolicyState, maxEquityUsd: number | undefined): PolicyState {
  const w = s.walletCollateral ?? 0;
  const r = w > 0 && s.collateral > 0 ? { ...s, collateral: s.collateral + w } : s;
  return { ...r, wallet: countedWallet(r, maxEquityUsd) };
}

/**
 * The wallet's stablecoins counted in equity under capital.maxEquityUsd: at most what keeps the total at the cap (none
 * when the legs alone are past it). The rest is idle by design, as start left it: neither repaid nor re-levered.
 */
export function countedWallet(s: Pick<PolicyState, "collateral" | "debt" | "mark" | "ratio" | "wallet" | "margin" | "freeMargin">, maxEquityUsd?: number): number {
  if (maxEquityUsd === undefined) return s.wallet;
  return Math.max(0, s.wallet - Math.max(0, lendingEquity(s) + s.wallet + perpEquity(s) - maxEquityUsd));
}

/** Live: idle wallet stablecoins over MIN_IDLE_USD repay debt first (counted in equity all along), never more than the debt. */
function repayIdle(s: PolicyState): { s: PolicyState; steps: Step[] } {
  const usd = Math.min(s.wallet, s.debt);
  if (!(s.wallet > MIN_IDLE_USD && usd > 0)) return { s, steps: [] };
  return { s: { ...s, debt: s.debt - usd, wallet: s.wallet - usd }, steps: [{ kind: "repay", usd }] };
}

/**
 * Lines 301–319: shrink both legs so the endangered leg is back at its trigger using only its own equity. Lending:
 * the long's equity at the trigger LTV, and also at the oracle (it can sit below the market). Perp: the perp equity
 * at the trigger margin. Live, each cut is sized for its own trades (emergencyCosts), so it lands at or above its
 * trigger once they are paid:
 *
 * - lending: selling Q − q at the market price px repays (Q − q) × px × sale, so D − (Q − q) × px × sale = LTV_t × q ×
 *   price, i.e. q = (Q × px × sale − D) / (px × sale − LTV_t × price), at the market price and at the oracle;
 * - perp: reducing the short from S to x pays (S − x) × mark × perUnit off its equity E, so E − (S − x) × mark ×
 *   perUnit = m_t × x × mark, i.e. x = (E − S × mark × perUnit) / (mark × (m_t − perUnit)).
 */
function emergency(s0: PolicyState, p: Policy, d: { lending: number; perp: number }): Plan {
  const t = p.targets;
  const live = p.rules === "live";
  const px = price(s0);
  const lending = d.lending < t.lending.emergency;
  const perp = d.perp < t.perp.emergency;
  // Live: an endangered lending leg is repaid from idle wallet stablecoins first (a chain step, as the cut).
  const idle = live && lending ? repayIdle(s0) : { s: s0, steps: [] };
  const s = idle.s;
  const ltvTrigger = ltvFor(t.lending.trigger, t.lltv);
  const marginTrigger = perpMarginFor(t.perp.trigger, t.maintenanceMargin);
  // Live, each cut net of its own trades' costs; the simulation's identity costs ({ sale: 1, perUnit: 0 }) give its
  // formulas exactly (bit for bit).
  const costs = emergencyCosts(p);
  // The lending equity a sale leaves to the debt, and the cut at the market price and at the oracle (the larger cut).
  const equityL = s.collateral * px * costs.sale - s.debt;
  let qLending = equityL / (costs.sale - ltvTrigger) / px;
  const denom = px * costs.sale - ltvTrigger * s.oracle;
  if (denom > 0 && equityL / denom < qLending) qLending = equityL / denom;
  const qPerp = (perpEquity(s) - s.short * s.mark * costs.perUnit) / ((marginTrigger - costs.perUnit) * s.mark) / s.ratio;
  const cause = lending && perp && live ? "both" : lending ? "lending" : "perp";
  const cut = cause === "both" ? Math.min(qLending, qPerp) : cause === "lending" ? qLending : qPerp;
  // A leg with no equity left closes both legs (the simulation would size them below zero).
  const q = live ? Math.max(0, cut) : cut;
  const why =
    cause === "both"
      ? `lending at ${pct(d.lending)} and perp at ${pct(d.perp)}, both below their emergency distances: the larger cut`
      : cause === "lending"
        ? `lending at ${pct(d.lending)}, below its ${pct(t.lending.emergency)} emergency distance${perp ? " (perp too: the simulation cuts for lending)" : ""}`
        : `perp at ${pct(d.perp)}, below its ${pct(t.perp.emergency)} emergency distance`;
  // Live: free USDC goes onto an endangered short at once (it waits for no chain step), then the cut.
  const first: Step[] = live && perp && s.freeMargin >= MIN_MARGIN_MOVE_USD ? [{ kind: "addMargin", usd: s.freeMargin }] : [];
  const r = first.length > 0 ? { ...s, margin: s.margin + s.freeMargin, freeMargin: 0 } : s;
  if (!live) {
    // A leg already within its cut needs no shrinking.
    const steps = q < s.collateral ? resize(r, p, q) : perpSteps(r, p, keep(r, p), {}).steps;
    return plan("emergency", cause, [...first, ...steps], `${why}: back to the trigger`);
  }
  // Live: the cut is rounded up to an order Hyperliquid takes on the short (never skipped), and the long is cut even if
  // the short cannot follow (it is then within an order of the hedge). Free USDC may still go on the position.
  const c = roundCut(r, p, q);
  const steps = c.q < r.collateral && (r.collateral - c.q) * px >= MIN_RESIZE_USD ? [{ kind: "resizeLong", collateral: c.q } as Step, ...perpSteps(r, p, c.q * r.ratio, {}).steps] : perpSteps(r, p, keep(r, p), {}).steps;
  return plan("emergency", cause, [...first, ...idle.steps, ...steps], `${why}: back to the trigger${c.deeper ? " (rounded up to an order Hyperliquid takes)" : ""}`);
}

/**
 * Live: an emergency cut of the long to `q`, the short's cut to q × ratio rounded up to whole lots and, if Hyperliquid
 * would refuse that reduction (under MIN_ORDER_USD, reduce-only too, but closing the whole short: R0b), deepened to
 * the least order it takes, or to closing both legs: never skipped. A deeper cut only moves both legs further from
 * liquidation. Returns the long's target (its × ratio is on the lot grid) and whether it was deepened.
 */
function roundCut(s: PolicyState, p: Policy, q: number): { q: number; deeper: boolean } {
  const n = lotsPerCoin(s);
  const held = Math.round(s.short * n);
  const target = Math.floor(q * s.ratio * n + 1e-9);
  if (!(q > 0 && q < s.collateral && held > target)) return { q, deeper: false };
  // Lots in the least reduction Hyperliquid takes, valued at the least price it may be judged at.
  const least = Math.ceil((MIN_ORDER_USD * n) / orderPrice(s, p, "buy") - 1e-9);
  const lots = held - target >= least ? target : Math.max(0, held - least);
  return { q: lots / n / s.ratio, deeper: lots < target };
}

/**
 * Lines 331–369: both legs on their targets for the total equity, notional = equity × leverage.
 *
 * - The chain holds the excess (its equity ≥ notional × (1 − target LTV); typically the price rose): resize both legs
 *   now, growth capped so the oracle LTV stays at target (live: and so the short can follow); then borrow the excess,
 *   never past the target LTV on the oracle, and bridge it to Hyperliquid. Live, a shrink keeps the excess instead of
 *   borrowing it after (shrinkKeeps: what its proceeds' minimum covers, a pure rise's too): one Base transaction fewer
 *   while the hedge is off, the post-state within x − k of the borrow's and less than a transfer's worth from it.
 * - Hyperliquid holds the excess (typically the price fell): withdraw down to m_t × notional and bridge it to the chain;
 *   on arrival, repay and resize (planArrival). Live, the amount plus Hyperliquid's fee leaves perps; with too little
 *   to bridge, both legs go as far towards target as each side can on its own.
 *
 * Live, idle wallet stablecoins are repaid first.
 */
function recentre(s0: PolicyState, p: Policy, d: { lending: number; perp: number }, cause: "lending" | "perp" | "leverage" | "hedge", leverage: number): Plan {
  const t = p.targets;
  const live = p.rules === "live";
  const idle = live ? repayIdle(s0) : { s: s0, steps: [] };
  const s = idle.s;
  const px = price(s);
  const total = equity(s);
  const notional = total * t.leverage;
  const lendingNeed = notional * (1 - t.targetLtv);
  const fired =
    cause === "lending"
      ? `lending at ${pct(d.lending)}, below its ${pct(t.lending.trigger)} trigger`
      : cause === "perp"
        ? `perp at ${pct(d.perp)}, below its ${pct(t.perp.trigger)} trigger`
        : cause === "leverage"
          ? `leverage ${leverage.toFixed(2)}x, below ${t.leverage.toFixed(2)}x × (1 − ${pct(t.relever)})`
          : `short ${s.short.toFixed(6)} vs ${(s.collateral * s.ratio).toFixed(6)} of collateral × ratio, which Hyperliquid cannot grow it to now`;
  const why = `${fired}: re-centre on ${usd(total)} × ${t.leverage.toFixed(2)}x`;

  if (lendingEquity(s) >= lendingNeed) {
    let q = capLong(notional / px, s, p);
    const forwardFunding = (q: number) => {
      const traded = Math.abs(q - s.collateral) * px;
      const resized = resizes(s, p, q);
      // The long after the resize: its trade and costs go on the debt (resize(), line 110).
      const collateral = resized ? q : s.collateral;
      const debt = resized ? s.debt + (q - s.collateral) * px + p.costs.resize(traded) : s.debt;
      // Borrowing is against what Morpho holds: without a resize, not the wallet's collateral (live).
      const onMorpho = resized ? q : s.collateral - (s.walletCollateral ?? 0);
      const equitySurplusUsd = collateral * px - debt - lendingNeed;
      const oracleHeadroomUsd = t.targetLtv * onMorpho * s.oracle - debt;
      return { x: Math.min(equitySurplusUsd, oracleHeadroomUsd), resized, equitySurplusUsd, oracleHeadroomUsd };
    };
    let funding = forwardFunding(q);
    if (live && funding.resized && q > s.collateral && transferable(p, funding.x, "toHyperCore")) {
      // An outbound grow reserves at the current setting and preserves the emergency buffer.
      q = capLong(q, s, p, true);
      funding = forwardFunding(q);
    }
    let { x } = funding;
    const { resized, equitySurplusUsd, oracleHeadroomUsd } = funding;
    const fee = p.costs.bridgeFee(x, "toHyperCore");
    const send = transferable(p, x, "toHyperCore", fee);
    // Live: a shrink that bridges keeps x in the wallet (one transaction: k ≤ x of it, by its quote), else the borrow.
    let keeps = send && resized && shrinkKeeps(p, s, { soldUsd: (s.collateral - q) * px, x, maxDebt: t.targetLtv * q * s.oracle });
    let projection = "";
    if (live && p.reductionBounds && send && resized && q < s.collateral && onGrid(s, q * s.ratio) < s.short) {
      const funding = projectReductionFunding(s, p, q, {
        validPair: candidate => resizes(s, p, candidate),
        plannedTopUp: candidate => perpSteps(s, p, candidate * s.ratio, {}).steps.reduce((sum, step) => sum + (step.kind === "addMargin" ? step.usd : 0), 0),
        minRepayUsd: MIN_KEEP_REPAY_USD, minMarginUsd: MIN_MARGIN_MOVE_USD,
      });
      if (funding.status === "blocked") return plan("none", undefined, [], `${why}; reduction funding blocked: ${funding.reason}`);
      if (funding.status === "funded") {
        q = funding.collateral;
        x = funding.usd;
        keeps = funding.keep;
        projection = "; target margin funded at snapshot sale/IOC/bridge bounds";
      } else projection = `; reduction funding projection unsupported: ${funding.reason}`;
    }
    const long: Step[] = resized ? [keeps ? { kind: "resizeLong", collateral: q, keep: x } : { kind: "resizeLong", collateral: q }] : [];
    const borrow: Step[] = send && !keeps ? [{ kind: "borrow", usd: x }] : [];
    const transfer: Step[] = send ? [{ kind: "bridge", direction: "toHyperCore", usd: x }] : [];
    const growFirst = live && send && resized && q > s.collateral && onGrid(s, q * s.ratio) > s.short;
    const perp = perpSteps(s, p, resized ? q * s.ratio : keep(s, p), { prefundGrowth: growFirst });
    const first = perp.steps[0];
    const buybackFirst = live && keeps && first?.kind === "resizeShort" && first.size < s.short;
    const steps = [...idle.steps];
    const early = !send ? earlyMarginGrowth(s, p, q) : undefined;
    if (growFirst) {
      // Reserve local cash at the existing leverage before exposing Base. Recheck it before the
      // long, then settle its matching sell before borrowing or quoting/sending the transfer.
      const reserve = first?.kind === "removeMargin" ? 1 : 0;
      steps.push(...perp.steps.slice(0, reserve), ...long, ...perp.steps.slice(reserve), ...borrow, ...transfer);
    } else if (!send && resized) {
      steps.push(...(early?.steps ?? [...long, ...perp.steps]));
    } else {
      steps.push(...long, ...borrow, ...(buybackFirst ? [...perp.steps, ...transfer] : [...transfer, ...perp.steps]));
    }
    const rest = perp.missing > 0 ? (send ? "; the short grows the rest of the way on arrival" : `; Hyperliquid lacks ${usd(perp.missing)} to grow the short the rest of the way`) : "";
    const suppression = !send && bridgeSuppression(p, x, fee, { direction: "toHyperCore", equitySurplusUsd, oracleHeadroomUsd });
    const reason = `${why}, the chain holds the excess${send ? "" : " (too little to bridge)"}${suppression ? `; ${bridgeSuppressionText(suppression)}` : ""}${projection}${rest}`;
    return { ...plan("recentre", cause, steps, reason), ...(suppression && { bridgeSuppression: suppression }), ...(early && { growthOrder: early.decision }) };
  }
  // Live: a target notional under the legs (the targets' leverage lowered, or equity lost) shrinks both legs first,
  // the long before the short (K3): the withdrawal then leaves the smaller short at its target margin, where beside
  // the short as it is it would leave the perp under its trigger (which the engine refuses: unfit()).
  const down = notional / px;
  const first = live && down < s.collateral && resizes(s, p, down);
  const perp = perpSteps(s, p, first ? down * s.ratio : keep(s, p), { withdraw: perpEquity(s) - t.perpMarginRatio * notional });
  // Live: Hyperliquid debits its fee (and HyperEVM's gas) on top of the amount: what is left free covers both.
  const x = live ? perp.withdrawn - HL_WITHDRAW_RESERVE_USD : perp.withdrawn;
  const fee = p.costs.bridgeFee(x, "fromHyperCore");
  if (!transferable(p, x, "fromHyperCore", fee)) {
    // Live: nothing worth bridging, so both legs go as far towards target as each side can on its own (a relever
    // whose long grew only as far as its short could follow finishes here once the margin has landed).
    const q = live ? capLong(notional / px, s, p) : down;
    const early = earlyMarginGrowth(s, p, q);
    const steps = live ? early?.steps ?? resize(s, p, q) : [];
    const suppression = bridgeSuppression(p, x, fee, { direction: "fromHyperCore", withdrawableUsd: perp.withdrawn, reserveUsd: HL_WITHDRAW_RESERVE_USD });
    const reason = `${why}, Hyperliquid holds the excess: ${usd(Math.max(0, x))} is too little to bridge${suppression ? `; ${bridgeSuppressionText(suppression)}` : ""}`;
    return { ...plan("recentre", cause, [...idle.steps, ...steps], reason), ...(suppression && { bridgeSuppression: suppression }), ...(early && { growthOrder: early.decision }) };
  }
  const shrink: Step[] = first ? [{ kind: "resizeLong", collateral: down }] : [];
  return plan("recentre", cause, [...idle.steps, ...shrink, ...perp.steps, { kind: "bridge", direction: "fromHyperCore", usd: x }], `${why}, Hyperliquid holds the excess${first ? " (both legs shrink first: the target notional is under them)" : ""}; on arrival repay, then resize both legs`);
}

/**
 * Bridged USDC has landed (lines 223–237); `s` is the state once it has: in the chain's wallet (`wallet`), or free on
 * Hyperliquid. On the chain: repay with it, then resize both legs for the total equity at this moment, growth capped
 * so the oracle LTV stays at target. On Hyperliquid the simulation counts it as margin at once; live, the short goes
 * to collateral × ratio (one that waited for it grows now), and the rest goes on the position.
 */
export function planArrival(reading: PolicyState, p: Policy, direction: Direction, amount: number, cashSource: NonNullable<Plan["cashSource"]> = "bridge-arrival"): Plan {
  check(reading, p);
  if (!(Number.isFinite(amount) && amount > 0)) throw new Error(`cannot plan the arrival of ${amount} USDC`);
  const live = p.rules === "live";
  const s = counted(reading, p);
  if (direction === "toHyperCore") {
    const steps = live ? perpSteps(s, p, s.collateral * s.ratio, {}).steps : [];
    return { ...plan("arrival", undefined, steps, `${usd(amount)} arrived on Hyperliquid`), cashSource };
  }
  const t = p.targets;
  // An existing long's target equity includes all unstaged, cap-counted cash. Repay that pool in this same
  // arrival, or idle cash can constrain debt capacity while inflating the growth target. Retain the explicit
  // arrival fallback and no-long behavior; execution still checks physical affordability.
  const repay = live ? Math.min(reading.collateral > 0 ? Math.max(amount, s.wallet) : amount, s.debt) : amount;
  const repaid = { ...s, debt: s.debt - repay + p.costs.repay, wallet: s.wallet - repay };
  const repaying: Step[] = repay > 0 ? [{ kind: "repay", usd: repay }] : [];
  const why = cashSource === "counted-wallet" ? `deploy ${usd(amount)} of counted wallet cash: repay, then resize both legs` : `${usd(amount)} arrived on the chain: repay, then resize both legs for the total equity`;
  if (live && !(reading.collateral > 0)) return { ...plan("arrival", undefined, repaying, why), cashSource };
  const q = capLong((equity(repaid) * t.leverage) / price(repaid), repaid, p);
  return { ...plan("arrival", undefined, [...repaying, ...resize(repaid, p, q)], why), cashSource };
}

/** A positive, observed isolated short and book, matched to the pledged long on the current lot grid. */
export function matchedIsolatedGrowth(s: PolicyState): boolean {
  const positive = [s.perpLeverage, s.mid, s.entryPrice, s.mark, s.ratio, s.lot, s.short];
  return s.cross === false && (s.walletCollateral ?? 0) === 0 &&
    positive.every(n => n !== undefined && Number.isFinite(n) && n > 0) &&
    onGrid(s, s.collateral * s.ratio) === s.short;
}

/** For an already matched pair growing without a transfer, move a fully funded margin release
 * out of the hedge gap only if the existing short still clears its ordinary trigger at the
 * adverse mark. No change in either target or in fallback ordering when the full sell cannot fit. */
function earlyMarginGrowth(s: PolicyState, p: Policy, q: number): { decision: GrowthOrder; steps?: Step[] } | undefined {
  if (p.rules !== "live" || q <= s.collateral) return;
  const size = onGrid(s, q * s.ratio);
  const inputs = { targetCollateral: q, targetShort: size, freeUsdc: s.freeMargin };
  if (!matchedIsolatedGrowth(s)) return { decision: { ...inputs, reason: "unmatched-or-unobserved" } };
  if (!resizes(s, p, q)) return { decision: { ...inputs, reason: "below-resize-minimum" } };
  const [first, second] = perpSteps(s, p, size, { prefundGrowth: true }).steps;
  const releaseUsdc = first?.kind === "removeMargin" ? first.usd : 0;
  const sell = first?.kind === "removeMargin" ? second : first;
  const projectedMarginUsdc = s.margin - releaseUsdc;
  const adverseTriggerFloorUsdc = growthMarginFloor(s.mark, s.short, p.targets, "trigger");
  const projection = { ...inputs, releaseUsdc, projectedMarginUsdc, adverseTriggerFloorUsdc };
  if (sell?.kind !== "resizeShort" || sell.size !== size) return { decision: { ...projection, reason: "full-sell-unfunded" } };
  if (first?.kind !== "removeMargin") return { decision: { ...projection, reason: "release-unneeded" } };
  if (projectedMarginUsdc < adverseTriggerFloorUsdc) return { decision: { ...projection, reason: "ordinary-margin-floor" } };
  return { decision: { ...projection, reason: "release-first" }, steps: [first, { kind: "resizeLong", collateral: q }, sell] };
}

/** resize() (lines 101–117): the long to `q` tokens at the market price and the short to q × ratio, if it `resizes`. */
function resize(s: PolicyState, p: Policy, q: number): Step[] {
  if (!resizes(s, p, q)) return perpSteps(s, p, keep(s, p), {}).steps;
  return [{ kind: "resizeLong", collateral: q }, ...perpSteps(s, p, q * s.ratio, {}).steps];
}

/**
 * Whether both legs resize to `q`: not for a long trade below $1 (resize(), which then leaves the short alone too);
 * live, the legs resize together or not at all, so not when the short's change to q × ratio (on the lot grid) is an
 * order Hyperliquid refuses (see shortOrder).
 */
const resizes = (s: PolicyState, p: Policy, q: number) =>
  Math.abs(q - s.collateral) * price(s) >= MIN_RESIZE_USD && (p.rules === "simulation" || shortOrder(s, p, s.short, onGrid(s, q * s.ratio)));

/** Live: lots per coin of the hedge coin (10^szDecimals). */
const lotsPerCoin = (s: PolicyState) => Math.round(1 / s.lot!);
/** Live: `size` coins on the lot grid, the nearest whole number of lots (`down`: rounded down), as k / 10^szDecimals. */
const onGrid = (s: PolicyState, size: number, down = false) => {
  const n = lotsPerCoin(s);
  return Math.max(0, down ? Math.floor(size * n + 1e-9) : Math.round(size * n)) / n;
};

/**
 * Live: the least price Hyperliquid may value an order on the short at against MIN_ORDER_USD: the mark less
 * ADVERSE_MOVE (it may move before the order is placed), and for a sell (a growth) less the slippage its IOC limit
 * sits under the mid. R0b did not measure whether Hyperliquid takes the mark, the mid or the limit.
 */
const orderPrice = (s: PolicyState, p: Policy, side: "sell" | "buy") => s.mark * (1 - ADVERSE_MOVE) * (side === "sell" ? 1 - p.slippageBps / 10_000 : 1);

/** Live: whether Hyperliquid takes the order moving the short from `from` to `to` (both on the lot grid). */
const shortOrder = (s: PolicyState, p: Policy, from: number, to: number) => orderable(from, to, orderPrice(s, p, to > from ? "sell" : "buy"), s.lot!);

/**
 * cap_q, and live: no further than the short can follow now, in whole lots (the rest of the growth waits for a later
 * re-centre). Surplus margin moves out at the current setting; new fills take margin at the raised one.
 */
function capLong(q: number, s: PolicyState, p: Policy, prefundGrowth = false): number {
  const capped = capCollateral(q, s, p.targets);
  if (p.rules === "simulation" || capped <= s.collateral) return capped;
  const hl = isolated(s, p);
  const growable = prefundGrowth ? (s.freeMargin + hl.reservable) / hl.reservationUnit : (s.freeMargin + hl.surplus(s.margin, s.short)) / isolated(s, p, true).unit;
  return Math.min(capped, Math.max(s.collateral, onGrid(s, s.short + growable, true) / s.ratio));
}

/**
 * Live: how far off collateral × ratio the short may be, in USD: max(maxNetDeltaRatio × N, MIN_ORDER_USD + one lot), N
 * the larger leg at the mark. It is isSafe's (EXECUTION.netDeltaFloorUsd is MIN_ORDER_USD): beyond it the policy acts.
 */
export function hedgeToleranceUsd(s: Pick<PolicyState, "collateral" | "ratio" | "short" | "mark" | "lot">, maxNetDeltaRatio: number): number {
  if (!(s.lot! > 0)) throw new Error("the hedge tolerance needs the hedge coin's lot");
  const n = Math.max(s.collateral * s.ratio, s.short) * s.mark;
  return Math.max(maxNetDeltaRatio * n, MIN_ORDER_USD + s.lot! * s.mark);
}

/** The short is off collateral × ratio by more than the hedge tolerance (then always by an order Hyperliquid takes). */
const hedgeOff = (s: PolicyState, p: Policy) => Math.abs(s.collateral * s.ratio - s.short) * s.mark > hedgeToleranceUsd(s, p.maxNetDeltaRatio);

/** The short when the long is not resized: live, back to collateral × ratio if off by more than the tolerance. */
const keep = (s: PolicyState, p: Policy) => (p.rules === "live" && hedgeOff(s, p) ? s.collateral * s.ratio : s.short);

/** Live only: the short alone back to collateral × ratio (staking drift, ADL, a Morpho liquidation, a stray short). */
function hedge(s: PolicyState, p: Policy): Plan {
  const target = s.collateral * s.ratio;
  const perp = perpSteps(s, p, target, {});
  return plan("hedge", undefined, perp.steps, `short ${s.short.toFixed(6)} vs ${target.toFixed(6)} of collateral × ratio, off by more than ${usd(hedgeToleranceUsd(s, p.maxNetDeltaRatio))}`);
}

/**
 * Live: Hyperliquid's isolated margin at the short's leverage setting, the mark taken ADVERSE_MOVE higher: the margin
 * a removal must leave on a short of `size` (the removal floor on its notional at the higher of that and the entry,
 * plus the loss getting there), what of `margin` can move out (none below $1), and the free USDC one more coin of short
 * takes (its margin at the moved mark, and its fill GROWTH_FILL_ALLOWANCE under the mark). `grow`: at the setting a
 * growth raises it to (ensureShort, before the order), the target's if higher (the setting is never lowered); a
 * removal planned before the growth runs at the current setting.
 */
function isolated(s: PolicyState, p: Policy, grow = false) {
  const setting = s.perpLeverage ?? p.targets.perpLeverage;
  const lev = grow ? Math.max(setting, p.targets.perpLeverage) : setting;
  const moved = s.mark * (1 + ADVERSE_MOVE);
  const floor = (size: number) => removalFloor(size * Math.max(moved, s.entryPrice ?? 0), lev) + size * (moved - s.mark);
  const surplus = (margin: number, size: number) => {
    const above = margin - floor(size);
    return above >= MIN_MARGIN_MOVE_USD ? above : 0;
  };
  /**
   * The margin a withdrawal must leave on a short of `size` for the perp to stay at or above its trigger with the mark
   * ADVERSE_MOVE higher (K3: the engine refuses a staging removal that leaves it under its trigger at the mark now).
   */
  const atTrigger = (size: number) => perpMarginFor(p.targets.perp.trigger, p.targets.maintenanceMargin) * size * moved + size * (moved - s.mark);
  // Early margin release must leave room above the emergency boundary even at the adverse mark.
  const emergencyFloor = growthMarginFloor(s.mark, s.short, p.targets, "emergency");
  const available = s.margin - Math.max(floor(s.short), emergencyFloor);
  return { lev, floor, surplus, atTrigger, reservable: available >= MIN_MARGIN_MOVE_USD ? available : 0,
    unit: shortGrowthUnit(s.mark, s.mid ?? s.mark, lev), reservationUnit: shortGrowthReservationUnit(s.mark, s.mid ?? s.mark, lev, "plan") };
}

/**
 * The Hyperliquid steps taking the short to `size` and leaving `withdraw` USDC free for a transfer; returns what can
 * actually be withdrawn, and the free USDC the growth still lacks (`missing`: it grows only as far as it can now).
 * Simulation: the short's resize, and the withdrawal as a margin removal (one balance). Live: Hyperliquid's
 * isolated-margin rules (see the header): no order it refuses, and every other free USDC goes on the position.
 */
function perpSteps(s: PolicyState, p: Policy, size: number, o: { withdraw?: number; prefundGrowth?: boolean }): { steps: Step[]; withdrawn: number; missing: number } {
  const withdraw = o.withdraw ?? 0;
  if (p.rules === "simulation") {
    const steps: Step[] = size !== s.short ? [{ kind: "resizeShort", size }] : [];
    if (withdraw > 0) steps.push({ kind: "removeMargin", usd: withdraw });
    return { steps, withdrawn: withdraw, missing: 0 };
  }

  let hl = isolated(s, p);
  const steps: Step[] = [];
  let { margin, freeMargin: free, short } = s;
  let missing = 0;
  const target = onGrid(s, size);
  if (target < short && shortOrder(s, p, short, target)) {
    // Reducing releases the same share of the margin, after the taker fee, to free USDC (counted net of the loss
    // the reduced part takes if the mark rises first).
    const fee = (short - target) * s.mark * TAKER_FEE;
    const released = (margin - fee) * (1 - target / short);
    steps.push({ kind: "resizeShort", size: target });
    margin -= fee + released;
    free += Math.max(0, released - (short - target) * s.mark * ADVERSE_MOVE);
    short = target;
  } else if (target > short && shortOrder(s, p, short, target)) {
    // Surplus margin is moved out first, at the current setting (the removal runs before ensureShort raises it); new
    // fills take margin at the raised setting. Hyperliquid fills only what free USDC covers, so grow only that far.
    const raised = o.prefundGrowth ? hl : isolated(s, p, true);
    const surplus = o.prefundGrowth ? hl.reservable : hl.surplus(margin, short);
    const unit = o.prefundGrowth ? raised.reservationUnit : raised.unit;
    let grown = Math.min(target, onGrid(s, short + (free + surplus) / unit, true));
    if (!shortOrder(s, p, short, grown)) grown = short;
    missing = (target - grown) * unit;
    if (grown > short) {
      const take = (grown - short) * unit;
      const move = take > free ? Math.max(take - free, MIN_MARGIN_MOVE_USD) : 0;
      if (move > 0) steps.push({ kind: "removeMargin", usd: move });
      steps.push({ kind: "resizeShort", size: grown });
      margin += -move + ((grown - short) * s.mark) / raised.lev - (grown - short) * s.mark * TAKER_FEE;
      free += move - take;
      short = grown;
      hl = raised;
    }
  }
  // Everything free goes on the position, except what is withdrawn; margin comes off only down to the floor.
  let withdrawn = Math.min(withdraw, free);
  if (free - withdraw >= MIN_MARGIN_MOVE_USD && short > 0) {
    steps.push({ kind: "addMargin", usd: free - withdraw });
  } else if (withdraw > free) {
    // Down to the removal floor, and never under the perp's trigger (K3): a withdrawal never breaks the perp trigger.
    const remove = Math.min(withdraw - free, Math.max(0, margin - Math.max(hl.floor(short), hl.atTrigger(short))));
    if (remove >= MIN_MARGIN_MOVE_USD) steps.push({ kind: "removeMargin", usd: remove });
    withdrawn = free + (remove >= MIN_MARGIN_MOVE_USD ? remove : 0);
  }
  return { steps, withdrawn, missing: missing >= MIN_MARGIN_MOVE_USD ? missing : 0 };
}

/**
 * Live: whether a re-centre's shrink selling `o.soldUsd` at the market price keeps the `o.x` the chain bridges
 * (resizeLong.keep, staged for the bridge after it) instead of a borrow after it: one Base transaction fewer while the
 * hedge is off, and the LTV never above the post-state's (a borrow before the shrink would put the long past its
 * trigger). The close repays its quote's minimum out less what it keeps, k = min(x, the room under `o.maxDebt`,
 * minOut − MIN_KEEP_REPAY_USD) (executor.ts keepTerms: the room maxDebt − (debt − minOut), the cap the borrow after
 * the shrink takes, engine.ts call()), and the bridge sends k. Budgeted here at minOut = soldUsd ×
 * emergencyCosts().sale (the route's SWAP_COST_ALLOWANCE and execution.slippageBps under the quote). Against the
 * shrink and that borrow, b = min(x, the room): the same collateral and the same swap surplus left idle in the wallet
 * (repaid by the next re-centre: repayIdle); the debt, and what the bridge takes to Hyperliquid's margin, lower by d =
 * b − k ≤ x − k. It keeps unless:
 * - k is not worth a transfer (transferable, as x is: at or below zero, or under the bridge's minimum, the close would
 *   stage what no bridge sends);
 * - the repay, minOut − k, reaches the debt (keepTerms then repays all of it by shares, as a shrink alone; the debt a
 *   re-centre leaves is the target's on what is left, so its own x never gets there);
 * - d reaches minTransferUsd (and, with an ordinary floor override, covers its own fee): no keep leaves a transfer's worth of the excess unmoved, which the policy would bridge
 *   (an excess under it it leaves where it is anyway). A debt under its target does: the $18 profile's L3, after
 *   L7a's local repaid what its shrink kept, sells $1.25 to bridge $2.97.
 *
 * A pure rise from the targets sells about x before costs (proceeds − x = D − LTV_t × the new notional): b is x less
 * the sale's costs (the room under the target LTV is that much less), k ≈ x less the sale's costs and the least
 * repay, d = (x − proceeds + MIN_KEEP_REPAY_USD)⁺ at the oracle the mark: a cent from the targets, more by what the
 * debt sits under its target (equity gained since: funding over interest). A lower notional (the targets' leverage
 * lowered, as acceptance's rise overlay does) or debt over its target sells more than x and keeps all of it, d = 0.
 * Not in the simulation (its replay is simulate()'s steps), nor with policy.keepOnShrink false.
 */
function shrinkKeeps(p: Policy, s: Pick<PolicyState, "debt">, o: { soldUsd: number; x: number; maxDebt: number }): boolean {
  if (p.rules !== "live" || p.keepOnShrink === false || !(o.soldUsd > 0)) return false;
  const minOut = o.soldUsd * emergencyCosts(p).sale;
  const borrowed = Math.min(o.x, o.maxDebt - (s.debt - minOut));
  const k = Math.min(borrowed, minOut - MIN_KEEP_REPAY_USD);
  const residual = borrowed - k;
  // With a sub-fee ordinary floor, a residual must pay for its own transfer to justify a separate borrow.
  const leaveResidual = p.minRebalanceTransferUsd === undefined ? residual < p.minTransferUsd : !transferable(p, residual, "toHyperCore");
  return transferable(p, k, "toHyperCore") && minOut - k < s.debt && leaveResidual;
}

/** A transfer goes only if it exceeds its fee (and, live, the bridge's minimum). */
const transferable = (p: Policy, x: number, direction: Direction, fee = p.costs.bridgeFee(x, direction)) => x > fee && (p.rules === "simulation" || x >= p.minTransferUsd);

function bridgeSuppression(p: Policy, candidateUsd: number, feeThresholdUsd: number, bounds:
  { direction: "toHyperCore"; equitySurplusUsd: number; oracleHeadroomUsd: number }
  | { direction: "fromHyperCore"; withdrawableUsd: number; reserveUsd: number }): BridgeSuppression | undefined {
  // Local-only planning uses an infinite floor. It never proposes an ordinary inter-venue transfer.
  if (p.rules !== "live" || !Number.isFinite(p.minTransferUsd) || !Number.isFinite(feeThresholdUsd)) return;
  return { ...bounds, candidateUsd, minimumUsd: p.minTransferUsd, feeThresholdUsd,
    belowMinimum: candidateUsd < p.minTransferUsd, feeNotCovered: candidateUsd <= feeThresholdUsd };
}

function plan(kind: Plan["kind"], cause: Plan["cause"], steps: Step[], why: string): Plan {
  const what = steps.length > 0 ? steps.map(describeStep).join(", ") : "nothing to do";
  return { kind, ...(cause ? { cause } : {}), steps, reason: `${why} → ${what}` };
}

function describeStep(s: Step): string {
  switch (s.kind) {
    case "resizeLong":
      return `long to ${s.collateral.toFixed(6)} collateral${s.keep ? `, keeping up to ${usd(s.keep)} of the proceeds` : ""}`;
    case "borrow":
      return `borrow ${usd(s.usd)}`;
    case "repay":
      return `repay ${usd(s.usd)}`;
    case "bridge":
      return `bridge ${usd(s.usd)} ${s.direction === "toHyperCore" ? "to Hyperliquid" : "to the chain"}`;
    case "resizeShort":
      return `short to ${s.size.toFixed(6)}`;
    case "addMargin":
      return `add ${usd(s.usd)} of margin`;
    case "removeMargin":
      return `remove ${usd(s.usd)} of margin`;
  }
}

/** Alert when the plan changes kind (amounts move every tick); `prev` is the last plan's kind. */
export function rebalanceAlert(prev: string, next: { kind: string; reason: string }): Alert | null {
  if (next.kind === prev) return null;
  if (next.kind === "failed") return { severity: "warn", text: `cannot plan a rebalance: ${next.reason}` };
  if (next.kind === "none") return { severity: "info", text: `no rebalance needed: ${next.reason}` };
  return { severity: next.kind === "emergency" ? "critical" : "warn", text: `rebalance needed (not executed automatically yet): ${next.reason}` };
}
