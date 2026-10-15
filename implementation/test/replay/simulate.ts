/**
 * simulate() of simulation/4_simulate/rebalance_sim.py, re-run in TypeScript around src/rebalance/policy.ts (rules
 * "simulation") on a golden window exported by scripts/export-golden.py. The simulation's execution and cost model is
 * kept here, line for line: interest and funding, mark-to-market, bridge delays and fees, liquidations, the reaction
 * delay, resize costs (swap curve + gas, taker fee). The policy decides; this applies its plan as the simulation
 * would, with one Hyperliquid balance M (so margin moves are bookkeeping) and the short resized with the long.
 * The alert regime (derisk) and congestion delays are not ported: the golden windows do not use them.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Direction } from "../../src/bridge/types.ts";
import { capCollateral, distances, planArrival, planRebalance, type Policy, type PolicyState, type Step } from "../../src/rebalance/policy.ts";
import { deriveTargets, sizeLegs, type Targets } from "../../src/strategy/targets.ts";

type Rle = [number[], number[]];

export interface Golden {
  name: string;
  market: string;
  from: string;
  to: string;
  setup: {
    trig_l: number; tgt_l: number; em_l: number; trig_p: number; tgt_p: number; em_p: number; relever: number; e0: number; lat: number;
    bridge_blocks: number; bridge_flat: number; bridge_bps: number; swap_mult: number; gas_mult: number;
    swap_sizes: number[]; swap_bps: number[]; lltv: number; lif: number; maint_margin: number; taker_fee: number; hl_withdraw_fee: number;
    gas: { resize: number; borrow: number; repay: number; bridge: number; mint: number };
  };
  steps: number;
  inputs: Record<"po" | "mkc" | "mkh" | "r" | "fund" | "hour_idx" | "borrow_pb" | "gas75" | "gas90", Rle>;
  events: SimEvent[];
  final: Record<string, number>;
}

/** EVENT_COLS of rebalance_sim.py. */
export interface SimEvent {
  block_idx: number;
  type: number;
  amount: number;
  collateral_usd: number;
  debt: number;
  margin: number;
  short_usd: number;
  dist_lending: number;
  dist_perp: number;
}

/** Event types (EV_* in rebalance_sim.py). */
export const EV = { chainSends: 1, hyperliquidSends: 2, arriveHyperliquid: 3, arriveChain: 4, emergencyLending: 5, emergencyPerp: 6, liqLending: 7, liqPerp: 8 } as const;

export const loadGolden = (path: string): Golden => JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));

function unRle([values, counts]: Rle, n: number): Float64Array {
  const out = new Float64Array(n);
  let i = 0;
  values.forEach((v, k) => out.fill(v, i, (i += counts[k]!)));
  if (i !== n) throw new Error(`run lengths cover ${i} steps, not ${n}`);
  return out;
}

/** np.interp as numba computes it (scalar, within or beyond the sample points). */
function interp(x: number, xp: number[], fp: number[]): number {
  const n = xp.length;
  if (x < xp[0]!) return fp[0]!;
  if (x > xp[n - 1]!) return fp[n - 1]!;
  let j = 0;
  while (j + 1 < n && x >= xp[j + 1]!) j++;
  if (j === n - 1 || xp[j] === x) return fp[j]!;
  return ((fp[j + 1]! - fp[j]!) / (xp[j + 1]! - xp[j]!)) * (x - xp[j]!) + fp[j]!;
}

export interface Replay {
  events: SimEvent[];
  /** The simulation's stats (STAT_NAMES) that this replay tracks. */
  stats: ReturnType<typeof newStats>;
  /** traj's last row: collateral and short in USD, debt, margin. */
  final: { collateral_usd: number; debt: number; margin: number; short_usd: number };
}

const newStats = () => ({
  rebalances: 0, rebal_lending: 0, rebal_perp: 0, rebal_relever: 0, emergencies: 0, liq_lending: 0, liq_perp: 0, usd_bridged: 0, usd_resized: 0,
  cost_gas: 0, cost_swap: 0, cost_perp_fees: 0, cost_bridge: 0, liq_loss: 0, interest: 0, funding: 0, gas_bridge_mint: 0,
  min_dist_lending: 1, min_dist_perp: 1e9, min_dist_lending_blk: 0, min_dist_perp_blk: 0, final_equity: 0, n_events: 0,
});

/** A window's per-step inputs, and the targets its setting derives. */
export function windowOf(g: Golden): { input: Record<keyof Golden["inputs"], Float64Array>; targets: Targets } {
  const c = g.setup;
  const input = Object.fromEntries(Object.entries(g.inputs).map(([k, v]) => [k, unRle(v, g.steps)])) as Record<keyof Golden["inputs"], Float64Array>;
  const lending = { trigger: c.trig_l, gap: c.tgt_l - c.trig_l, target: c.tgt_l, emergency: c.em_l };
  const perp = { trigger: c.trig_p, gap: c.tgt_p - c.trig_p, target: c.tgt_p, emergency: c.em_p };
  const targets = deriveTargets({ lending, perp, relever: c.relever }, c.lltv, 1 / (2 * c.maint_margin));
  if (targets.maintenanceMargin !== c.maint_margin) throw new Error(`maintenance margin ${targets.maintenanceMargin} != ${c.maint_margin}`);
  return { input, targets };
}

export function replay(g: Golden): Replay {
  const c = g.setup;
  const n = g.steps;
  const { input, targets } = windowOf(g);
  const { po, mkc, mkh, r, fund, hour_idx: hour, borrow_pb: borrow, gas75, gas90 } = input;
  const G = c.gas;
  const swapCost = (usd: number) => usd * interp(usd, c.swap_sizes, c.swap_bps) * 1e-4 * c.swap_mult;
  const bridgeFee = (x: number, d: Direction) => (d === "fromHyperCore" ? c.bridge_flat + c.hl_withdraw_fee : c.bridge_flat) + x * c.bridge_bps * 1e-4;
  const policy = (gas: number): Policy => ({
    targets, rules: "simulation", maxNetDeltaRatio: 0, minTransferUsd: 0, slippageBps: 0,
    costs: { resize: (usd) => swapCost(usd) + G.resize * gas, repay: (G.mint + G.repay) * gas, bridgeFee },
  });

  const st = newStats();
  const events: SimEvent[] = [];

  // Open at the targets (lines 173–178): sized on the market price, debt at the target LTV on the oracle.
  const open = sizeLegs(targets, c.e0 * targets.leverage, { mark: mkc[0]!, ratio: r[0]!, oracle: po[0]! });
  let Q = open.collateral;
  let D = open.debt;
  let S = Q * r[0]!;
  let M = c.e0 - (Q * (mkc[0]! * r[0]!) - D);
  let lastMark = mkc[0]!;
  let lastHour = hour[0]!;
  // Set inside apply(): typed by hand so the checker does not narrow it to null.
  let transfer = null as { amount: number; direction: Direction; arrive: number } | null;
  let pendAt = -1;
  let final = { collateral_usd: 0, debt: 0, margin: 0, short_usd: 0 };

  for (let i = 0; i < n; i++) {
    const px = mkc[i]!;
    const pxW = px * r[i]!;
    const gasPx = gas75[i]! * 1e-9 * px * c.gas_mult;
    const gasEm = gas90[i]! * 1e-9 * px * c.gas_mult;
    const log = (type: number, amount: number, dL = 0, dP = 0) =>
      events.push({ block_idx: i, type, amount, collateral_usd: Q * pxW, debt: D, margin: M, short_usd: S * px, dist_lending: dL, dist_perp: dP });
    const state = (wallet = 0): PolicyState => ({ collateral: Q, debt: D, oracle: po[i]!, mark: px, ratio: r[i]!, short: S, margin: M, freeMargin: 0, wallet, inFlight: transfer !== null });
    /** Apply steps as the simulation does (gas `gas` per unit). */
    const apply = (steps: Step[], gas: number) => {
      for (const step of steps) {
        switch (step.kind) {
          case "resizeLong": {
            // resize(), lines 104–112
            const dq = step.collateral - Q;
            const usd = Math.abs(dq) * pxW;
            const cSwap = swapCost(usd);
            const cGas = G.resize * gas;
            D += dq * pxW + cSwap + cGas;
            st.usd_resized += usd;
            st.cost_swap += cSwap;
            st.cost_gas += cGas;
            Q = step.collateral;
            break;
          }
          case "resizeShort": {
            const fee = Math.abs(step.size - S) * px * c.taker_fee;
            st.cost_perp_fees += fee;
            M -= fee;
            S = step.size;
            break;
          }
          case "borrow": // lines 354–355: the burn's gas is booked with the borrow
            D += step.usd + (G.borrow + G.bridge) * gas;
            st.cost_gas += (G.borrow + G.bridge) * gas;
            break;
          case "repay": // lines 229–232: the mint's gas with the repay
            D -= step.usd;
            D += (G.mint + G.repay) * gas;
            st.cost_gas += (G.mint + G.repay) * gas;
            st.gas_bridge_mint += G.mint * gas;
            break;
          case "bridge": {
            const fee = bridgeFee(step.usd, step.direction);
            if (step.direction === "fromHyperCore") M -= step.usd;
            st.cost_bridge += fee;
            st.usd_bridged += step.usd;
            // Back to the chain the mint and repay also wait for the reaction delay (line 368).
            transfer = { amount: step.usd - fee, direction: step.direction, arrive: i + c.bridge_blocks + (step.direction === "fromHyperCore" ? c.lat : 0) };
            break;
          }
          case "addMargin":
          case "removeMargin":
            break; // one balance
        }
      }
    };

    // 1. interest and funding; 2. mark-to-market of the short (lines 208–221)
    const interest = D > 0 ? D * borrow[i]! : 0;
    D += interest;
    st.interest += interest;
    if (hour[i] !== lastHour) {
      const pay = S * px * fund[i]!;
      M += pay;
      st.funding += pay;
      lastHour = hour[i]!;
    }
    M -= S * (px - lastMark);
    lastMark = px;

    // 3. arrivals (lines 224–237): on Hyperliquid as margin; on the chain in the wallet, repaid at once
    if (transfer && i >= transfer.arrive) {
      const { amount, direction } = transfer;
      transfer = null;
      if (direction === "toHyperCore") M += amount;
      apply(planArrival(state(direction === "toHyperCore" ? 0 : amount), policy(gasPx), direction, amount).steps, gasPx);
      log(direction === "toHyperCore" ? EV.arriveHyperliquid : EV.arriveChain, amount);
    }

    // 4. liquidations: lending on the oracle, perp on the minute high (lines 240–265)
    if (Q > 0 && D > c.lltv * Q * po[i]!) {
      const loss = D * (c.lif - 1);
      Q -= (D * c.lif) / po[i]!;
      D = 0;
      st.liq_lending += 1;
      st.liq_loss += loss;
      apply([{ kind: "resizeShort", size: Q * r[i]! }], 0);
      log(EV.liqLending, loss);
    }
    const accountAtHigh = M - S * (mkh[i]! - px);
    if (S > 0 && accountAtHigh < c.maint_margin * S * mkh[i]!) {
      const penalty = c.maint_margin * S * mkh[i]!;
      M = Math.max(accountAtHigh - penalty, 0);
      st.liq_perp += 1;
      st.liq_loss += penalty;
      S = 0;
      // the long is unhedged: shrink it to what total equity supports and re-open the short
      const q = capCollateral(((Q * pxW - D + M) * targets.leverage) / pxW, state(), targets);
      if (Math.abs(q - Q) * pxW >= 1) apply([{ kind: "resizeLong", collateral: q }, { kind: "resizeShort", size: q * r[i]! }], gasEm);
      log(EV.liqPerp, penalty);
    }

    // 5. distances and the policy, with the reaction delay (lines 268–299)
    if (Q <= 0) continue;
    const { lending: dL, perp: dP } = distances(state(), targets);
    if (dL < st.min_dist_lending) [st.min_dist_lending, st.min_dist_lending_blk] = [dL, i];
    if (dP < st.min_dist_perp) [st.min_dist_perp, st.min_dist_perp_blk] = [dP, i];
    const plan = planRebalance(state(), policy(gasPx));
    let act = false;
    if (c.lat === 0) {
      act = plan.kind !== "none";
    } else if (pendAt < 0) {
      // decided now, landing `lat` steps later at that step's prices and state
      if (plan.kind !== "none") pendAt = i + c.lat;
    } else if (i >= pendAt) {
      pendAt = -1;
      act = true;
    }
    const cut = plan.steps.find((s) => s.kind === "resizeLong");
    if (act && plan.kind === "emergency" && cut?.kind === "resizeLong") {
      st.emergencies += 1;
      const amount = (cut.collateral - Q) * pxW;
      apply(plan.steps, gasEm);
      log(plan.cause === "perp" ? EV.emergencyPerp : EV.emergencyLending, amount, dL, dP);
    } else if (act && plan.kind === "recentre") {
      st.rebalances += 1;
      st[plan.cause === "lending" ? "rebal_lending" : plan.cause === "perp" ? "rebal_perp" : "rebal_relever"] += 1;
      apply(plan.steps, gasPx);
      const sent = plan.steps.find((s) => s.kind === "bridge");
      if (sent?.kind === "bridge") log(sent.direction === "toHyperCore" ? EV.chainSends : EV.hyperliquidSends, sent.usd, dL, dP);
    }
    // traj (line 388): the last step with a long to manage
    final = { collateral_usd: Q * pxW, debt: D, margin: M, short_usd: S * px };
  }

  st.final_equity = Q * (mkc[n - 1]! * r[n - 1]!) - D + M + (transfer?.amount ?? 0);
  st.n_events = events.length;
  return { events, stats: st, final };
}
