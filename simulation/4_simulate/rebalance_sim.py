"""Block-by-block rebalancing simulation of the wstETH long / ETH perp short.

Each Ethereum block (12 s), Oct 2024 -> Oct 2026:
  1. accrue Morpho borrow interest; at each hour boundary, Hyperliquid funding
  2. mark the short to market (Binance ETHUSDT 1m mark close as Hyperliquid proxy)
  3. deliver bridge transfers that have arrived
  4. check liquidation: lending on the Morpho oracle, perp on the minute's mark high
  5. apply the policy:
       - emergency: a leg closer than its emergency distance -> shrink both legs now,
         so that leg is back at its target using only its own equity
       - trigger: a leg closer than its trigger distance (no transfer in flight) ->
         re-centre both legs on their targets for the current total equity:
           * Ethereum has the excess (price rose): resize both legs now, borrow the
             excess and bridge it to Hyperliquid as margin
           * Hyperliquid has the excess (price fell): withdraw it and bridge it to
             Ethereum; on arrival repay debt, then resize both legs
"Distance" is the price move left before liquidation:
    lending  d_L = 1 - LTV / LLTV                (price fall, Morpho oracle)
    perp     d_P = (margin / notional - mm) / (1 + mm)   (price rise, mark)

Optional alert regime: while an alert is active (ETH moved >= a threshold within a trailing
window, held for some hours after the last such move; completed minutes only), the policy
uses a second, wider set of distances. When an alert starts the position is usually inside
the wider trigger, so the normal re-centre moves money across venues (emergencies still
cover the bridge time). With derisk=1 both legs are also shrunk at once to the alert
target size for total equity (no bridging needed for that part). When the alert ends, the
re-lever rule grows the position back to the calm targets.

Costs: gas (per-block base fee + tip) x gas units, size-dependent swap cost from live
KyberSwap quotes, Hyperliquid taker fee, bridge fee. Morpho liquidation pays the
liquidation incentive on the whole debt; Hyperliquid liquidation closes the short at
the minute high and loses the maintenance margin.

Usage:
    python 4_simulate/rebalance_sim.py                 # main grid + baselines
    python 4_simulate/rebalance_sim.py --quick         # a few scenarios
"""

import argparse
import itertools
import os
import time

import numpy as np
import pandas as pd
from numba import njit

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "output", "rebalance")
BLOCK_SECONDS = 12.0
YEAR_SECONDS = 365 * 86400.0

LLTV = 0.86
LIF = 1 / (0.3 * LLTV + 0.7)  # Morpho liquidation incentive factor, capped at 1.15
MAINT_MARGIN = 0.02           # Hyperliquid ETH: 25x max leverage -> 2% maintenance
TAKER_FEE = 0.00045
# Gas units per action. Measured on Morpho's wstETH/USDT market over the last year (median gasUsed):
# bundled supplyCollateral+borrow ~297k, borrow ~256k, repay ~139k. The resize adds room for a
# multi-hop aggregator swap inside the flash loan.
GAS_RESIZE = 500_000           # flash-loan leverage/deleverage with swap
GAS_BORROW = 260_000
GAS_REPAY = 140_000
GAS_BRIDGE = 150_000           # CCTP depositForBurn on Ethereum (sending to Hyperliquid)
GAS_MINT = 150_000             # CCTP receiveMessage/mint on Ethereum (receiving from Hyperliquid)
# Priority tip: 75th-percentile tip for normal rebalances, 90th for emergencies, each the median over
# the previous 25 blocks (eth_feeHistory reward percentiles, data/morpho/block_tips.npz).
BRIDGE_FEE_USD = 0.0           # CCTP standard: Circle charges no fee; costs are the burn and mint gas
HL_WITHDRAW_FEE_USD = 1.0      # Hyperliquid withdrawal fee on money leaving Hyperliquid
# One-way USDT <-> wstETH cost, KyberSwap round-trip quotes on 2026-10-13.
SWAP_SIZES = np.array([0.0, 1e4, 1e5, 2.5e5, 5e5, 1e6, 2.5e6, 1e7])
SWAP_BPS = np.array([1.4, 1.4, 2.1, 6.1, 11.1, 15.7, 26.1, 26.1 + (26.1 - 15.7) / 1.5e6 * 7.5e6])

# Parameter vector layout (keeps the jitted signature simple).
(P_TRIG_L, P_TGT_L, P_EM_L, P_TRIG_P, P_TGT_P, P_EM_P, P_BRIDGE, P_MODE, P_SRC, P_SWAP_MULT, P_GAS_MULT, P_E0, P_RELEVER,
 P_BRIDGE_FLAT, P_BRIDGE_BPS, P_LAT, P_LAT_CONGEST, P_CONGEST_GWEI,
 P_REGIME, P_A_TRIG_L, P_A_TGT_L, P_A_EM_L, P_A_TRIG_P, P_A_TGT_P, P_A_EM_P, P_DERISK) = range(26)
N_PARAMS = 26
MAX_EVENTS = 200_000
EVENT_COLS = ["block_idx", "type", "amount", "collateral_usd", "debt", "margin", "short_usd", "dist_lending", "dist_perp"]
EV_REBAL_ETH_SENDS, EV_REBAL_HL_SENDS, EV_ARRIVE_HL, EV_ARRIVE_ETH, EV_EMERG_L, EV_EMERG_P, EV_LIQ_L, EV_LIQ_P, EV_DERISK = range(1, 10)
MODE_NORMAL, MODE_NONE, MODE_SHRINK_ONLY = 0, 1, 2
STAT_NAMES = ["rebalances", "rebal_lending", "rebal_perp", "emergencies", "liq_lending", "liq_perp",
              "usd_bridged", "usd_resized", "cost_gas", "cost_swap", "cost_perp_fees", "cost_bridge",
              "liq_loss", "interest", "funding", "final_equity", "min_dist_lending", "min_dist_perp",
              "avg_leverage", "min_leverage", "max_leverage", "rebal_relever", "n_events", "staking", "gas_bridge_mint",
              "derisks", "alert_frac", "min_dist_lending_blk", "min_dist_perp_blk"]
N_STATS = len(STAT_NAMES)
# Components tracked per day: (name, index in STAT_NAMES)
DAILY_COMPONENTS = [("funding", 14), ("staking", 23), ("interest", 13), ("cost_gas", 8), ("cost_swap", 9),
                    ("cost_perp_fees", 10), ("cost_bridge", 11), ("liq_loss", 12), ("usd_bridged", 6), ("usd_resized", 7),
                    ("gas_bridge_mint", 24)]
DAILY_IDX = np.array([k for _, k in DAILY_COMPONENTS], dtype=np.int64)


@njit(cache=True)
def swap_cost(usd, sizes, bps, mult):
    return usd * np.interp(usd, sizes, bps) * 1e-4 * mult


@njit(cache=True)
def resize(Q, D, M, S, q_t, px_w, r_i, px_eth, gas_px, sizes, bps, swap_mult, st):
    """Move the long to q_t wstETH (flash loan + swap at market) and match the short. Returns new Q, D, M, S."""
    dq = q_t - Q
    if abs(dq) * px_w < 1.0:
        return Q, D, M, S
    usd = abs(dq) * px_w
    c_swap = swap_cost(usd, sizes, bps, swap_mult)
    c_gas = GAS_RESIZE * gas_px
    D += dq * px_w + c_swap + c_gas
    st[7] += usd
    st[9] += c_swap
    st[8] += c_gas
    s_t = q_t * r_i
    fee = abs(s_t - S) * px_eth * TAKER_FEE
    st[10] += fee
    return q_t, D, M - fee, s_t


@njit(cache=True)
def cap_q(q_t, Q, D, px_w, po_i, ltv_t):
    """Largest long the lending leg can hold so that, after buying at the market price, the Morpho
    oracle LTV is still at the target. Matters when the oracle lags the market."""
    e_l = Q * px_w - D
    denom = px_w - ltv_t * po_i
    if q_t > Q and denom > 0:
        q_max = e_l / denom
        if q_t > q_max:
            return max(q_max, Q)
    return q_t


@njit(cache=True)
def log_event(ev, n_ev, i, typ, amt, Q, D, M, S, px_w, px_eth, d_l, d_p):
    if n_ev < MAX_EVENTS:
        ev[n_ev, 0], ev[n_ev, 1], ev[n_ev, 2] = i, typ, amt
        ev[n_ev, 3], ev[n_ev, 4], ev[n_ev, 5], ev[n_ev, 6] = Q * px_w, D, M, S * px_eth
        ev[n_ev, 7], ev[n_ev, 8] = d_l, d_p
    return n_ev + 1


@njit(cache=True)
def simulate(po, po_mkt, mkc, mkh, r, basefee, tip75, tip90, fund, hour_idx, borrow_pb, day_idx, n_days, sizes, bps, p, daily_idx,
             alert):
    """po: Morpho oracle (LTV, liquidation). po_mkt: market wstETH price (trades, valuation). mkc/mkh: ETH mark close/high.
    alert: 1 where the alert regime is active (used only when p[P_REGIME] is set)."""
    n = len(po)
    trig_l, tgt_l, em_l = p[P_TRIG_L], p[P_TGT_L], p[P_EM_L]
    trig_p, tgt_p, em_p = p[P_TRIG_P], p[P_TGT_P], p[P_EM_P]
    bridge_blocks, mode, src = int(p[P_BRIDGE]), int(p[P_MODE]), int(p[P_SRC])
    swap_mult, gas_mult, e0, relever = p[P_SWAP_MULT], p[P_GAS_MULT], p[P_E0], p[P_RELEVER]
    bridge_flat, bridge_bps = p[P_BRIDGE_FLAT], p[P_BRIDGE_BPS]
    # Reaction delay: an action decided at block i lands at block i + lat (+ lat_congest when the base fee
    # is above congest_gwei). Liquidation checks keep running every block in between.
    lat, lat_congest, congest_gwei = int(p[P_LAT]), int(p[P_LAT_CONGEST]), p[P_CONGEST_GWEI]
    pend_at = -1
    regime, cur_alert, derisk = int(p[P_REGIME]), 0, False
    ltv_t = LLTV * (1 - tgt_l)
    ltv_trig = LLTV * (1 - trig_l)
    m_t = MAINT_MARGIN + tgt_p * (1 + MAINT_MARGIN)
    m_trig = MAINT_MARGIN + trig_p * (1 + MAINT_MARGIN)
    lev_t = 1.0 / (1 - ltv_t + m_t)

    st = np.zeros(N_STATS)
    ev = np.zeros((MAX_EVENTS, 9))
    n_ev = 0
    equity = np.zeros(n_days)
    traj = np.zeros((n_days, 4))
    comp = np.zeros((n_days, len(daily_idx)))
    comp_prev = np.zeros(len(daily_idx))
    st[16], st[17], st[19] = 1.0, 1e9, 1e9

    # Open at targets (sized on market prices; debt set to the target LTV on the oracle).
    n0 = e0 * lev_t
    Q = n0 / po_mkt[0]
    D = ltv_t * Q * po[0]
    S = Q * r[0]
    M = e0 - (Q * po_mkt[0] - D)
    last_mk, last_hour = mkc[0], hour_idx[0]
    t_amt, t_dest, t_arrive = 0.0, 0, 0
    lev_sum, lev_cnt = 0.0, 0

    for i in range(n):
        px_eth, px_w = mkc[i], po_mkt[i]
        gas_px = (basefee[i] + tip75[i]) * 1e-9 * px_eth * gas_mult      # USD per gas unit, normal action
        gas_em = (basefee[i] + tip90[i]) * 1e-9 * px_eth * gas_mult      # USD per gas unit, urgent action
        # 0. regime switch: alert distances while an alert is active, calm ones otherwise
        if regime == 1:
            if alert[i] != cur_alert:
                cur_alert = alert[i]
                if cur_alert == 1:
                    trig_l, tgt_l, em_l = p[P_A_TRIG_L], p[P_A_TGT_L], p[P_A_EM_L]
                    trig_p, tgt_p, em_p = p[P_A_TRIG_P], p[P_A_TGT_P], p[P_A_EM_P]
                    derisk = p[P_DERISK] > 0
                else:
                    trig_l, tgt_l, em_l = p[P_TRIG_L], p[P_TGT_L], p[P_EM_L]
                    trig_p, tgt_p, em_p = p[P_TRIG_P], p[P_TGT_P], p[P_EM_P]
                    derisk = False
                ltv_t = LLTV * (1 - tgt_l)
                ltv_trig = LLTV * (1 - trig_l)
                m_t = MAINT_MARGIN + tgt_p * (1 + MAINT_MARGIN)
                m_trig = MAINT_MARGIN + trig_p * (1 + MAINT_MARGIN)
                lev_t = 1.0 / (1 - ltv_t + m_t)
            if cur_alert == 1:
                st[26] += 1

        # 1. interest and funding
        interest = D * borrow_pb[i] if D > 0 else 0.0
        D += interest
        st[13] += interest
        if hour_idx[i] != last_hour:
            pay = S * px_eth * fund[i]
            M += pay
            st[14] += pay
            last_hour = hour_idx[i]
        # staking: wstETH gains ETH via the Lido rate; the ETH-price part of the collateral move is hedged
        if i > 0:
            st[23] += Q * px_eth * (r[i] - r[i - 1])
        # 2. mark-to-market of the short
        M -= S * (px_eth - last_mk)
        last_mk = px_eth

        # 3. arrivals
        if t_dest != 0 and i >= t_arrive:
            if t_dest == 2:
                M += t_amt
                n_ev = log_event(ev, n_ev, i, EV_ARRIVE_HL, t_amt, Q, D, M, S, px_w, px_eth, 0.0, 0.0)
            else:
                D -= t_amt
                D += (GAS_MINT + GAS_REPAY) * gas_px  # CCTP mint + repay transactions
                st[8] += (GAS_MINT + GAS_REPAY) * gas_px
                st[24] += GAS_MINT * gas_px
                e_tot = Q * px_w - D + M
                q_t = cap_q(e_tot * lev_t / px_w, Q, D, px_w, po[i], ltv_t)
                Q, D, M, S = resize(Q, D, M, S, q_t, px_w, r[i], px_eth, gas_px, sizes, bps, swap_mult, st)
                n_ev = log_event(ev, n_ev, i, EV_ARRIVE_ETH, t_amt, Q, D, M, S, px_w, px_eth, 0.0, 0.0)
            t_amt, t_dest = 0.0, 0

        # 4. liquidations (lending on the oracle, perp on the minute high)
        if Q > 0 and D > LLTV * Q * po[i]:
            loss = D * (LIF - 1)
            Q -= D * LIF / po[i]
            D = 0.0
            st[4] += 1
            st[12] += loss
            s_t = Q * r[i]
            fee = abs(s_t - S) * px_eth * TAKER_FEE
            M -= fee
            st[10] += fee
            S = s_t
            n_ev = log_event(ev, n_ev, i, EV_LIQ_L, loss, Q, D, M, S, px_w, px_eth, 0.0, 0.0)
        acct_h = M - S * (mkh[i] - px_eth)
        if S > 0 and acct_h < MAINT_MARGIN * S * mkh[i]:
            pen = MAINT_MARGIN * S * mkh[i]
            M = max(acct_h - pen, 0.0)
            st[5] += 1
            st[12] += pen
            S = 0.0
            # the long is now unhedged: shrink it to what total equity supports and re-open the short
            # (with no rebalancing policy the strategy just stops here, leaving the long unhedged)
            if mode != MODE_NONE:
                e_tot = Q * px_w - D + M
                q_t = cap_q(e_tot * lev_t / px_w, Q, D, px_w, po[i], ltv_t)
                Q, D, M, S = resize(Q, D, M, S, q_t, px_w, r[i], px_eth, gas_em, sizes, bps, swap_mult, st)
            n_ev = log_event(ev, n_ev, i, EV_LIQ_P, pen, Q, D, M, S, px_w, px_eth, 0.0, 0.0)

        # 5. distances
        if Q <= 0:
            # nothing left to manage; keep recording what remains (Hyperliquid margin, cash in transit)
            equity[day_idx[i]] = Q * px_w - D + M + t_amt
            continue
        d_l = 1 - (D / (Q * po[i])) / LLTV
        d_l_trig = d_l if src == 0 else 1 - (D / (Q * px_w)) / LLTV
        d_p = (M / (S * px_eth) - MAINT_MARGIN) / (1 + MAINT_MARGIN) if S > 0 else 1.0
        if d_l < st[16]:
            st[16] = d_l
            st[27] = i
        if d_p < st[17]:
            st[17] = d_p
            st[28] = i

        act = False
        if mode != MODE_NONE:
            trig_hit = d_l_trig < trig_l or d_p < trig_p
            em_hit = d_l_trig < em_l or d_l < em_l or d_p < em_p
            low_lev_hit = mode == MODE_NORMAL and relever > 0 and (Q * px_w / (Q * px_w - D + M)) < lev_t * (1 - relever)
            need = em_hit or derisk or (mode == MODE_NORMAL and t_dest == 0 and (trig_hit or low_lev_hit)) or (mode == MODE_SHRINK_ONLY and trig_hit)
            if lat == 0 and lat_congest == 0:
                act = need
            elif pend_at < 0:
                if need:
                    # decision made now; the transaction lands later at the prices of that block
                    pend_at = i + lat + (lat_congest if basefee[i] >= congest_gwei else 0)
                    if pend_at == i:
                        pend_at = -1
                        act = True
            elif i >= pend_at:
                pend_at = -1
                act = True  # re-evaluated with the state and prices of the landing block
        if act:
                if d_l_trig < em_l or d_l < em_l or d_p < em_p:
                    # emergency: shrink both legs just enough to put the endangered leg back at its trigger.
                    # Cash still in transit is not counted: a liquidation would come before it arrives.
                    if d_l_trig < em_l or d_l < em_l:
                        e_l = Q * px_w - D
                        q_t = e_l / (1 - ltv_trig) / px_w
                        # the oracle LTV must also come back to the trigger (it can sit below the market)
                        denom = px_w - ltv_trig * po[i]
                        if denom > 0 and e_l / denom < q_t:
                            q_t = e_l / denom
                        typ = EV_EMERG_L
                    else:
                        q_t = M / (m_trig * px_eth) / r[i]
                        typ = EV_EMERG_P
                    if q_t < Q:
                        st[3] += 1
                        amt = (q_t - Q) * px_w
                        Q, D, M, S = resize(Q, D, M, S, q_t, px_w, r[i], px_eth, gas_em, sizes, bps, swap_mult, st)
                        n_ev = log_event(ev, n_ev, i, typ, amt, Q, D, M, S, px_w, px_eth, d_l, d_p)
                elif derisk:
                    # alert started: shrink both legs now to the alert target size for total equity. Sizing on
                    # each venue's own equity instead would overshoot: the re-lever rule would regrow it once
                    # the excess margin is bridged over. The normal re-centre then moves that margin across.
                    derisk = False
                    q_t = (Q * px_w - D + M) * lev_t / px_w
                    if q_t < Q:
                        st[25] += 1
                        amt = (q_t - Q) * px_w
                        Q, D, M, S = resize(Q, D, M, S, q_t, px_w, r[i], px_eth, gas_em, sizes, bps, swap_mult, st)
                        n_ev = log_event(ev, n_ev, i, EV_DERISK, amt, Q, D, M, S, px_w, px_eth, d_l, d_p)
                elif mode == MODE_NORMAL and t_dest == 0:
                    e_l = Q * px_w - D
                    e_tot = e_l + M
                    lev = Q * px_w / e_tot
                    low_lev = relever > 0 and lev < lev_t * (1 - relever)
                    if d_l_trig < trig_l or d_p < trig_p or low_lev:
                        st[0] += 1
                        if d_l_trig < trig_l:
                            st[1] += 1
                        elif d_p < trig_p:
                            st[2] += 1
                        else:
                            st[21] += 1
                        n_t = e_tot * lev_t
                        need_l = n_t * (1 - ltv_t)
                        if e_l >= need_l:
                            # Ethereum has the excess: resize both legs now, borrow the excess, bridge it to Hyperliquid
                            q_t = cap_q(n_t / px_w, Q, D, px_w, po[i], ltv_t)
                            Q, D, M, S = resize(Q, D, M, S, q_t, px_w, r[i], px_eth, gas_px, sizes, bps, swap_mult, st)
                            # borrow the excess, but never past the target LTV on the oracle
                            x = min((Q * px_w - D) - need_l, ltv_t * Q * po[i] - D)
                            fee = bridge_flat + x * bridge_bps * 1e-4
                            if x > fee:
                                D += x + (GAS_BORROW + GAS_BRIDGE) * gas_px  # borrow + bridge transactions
                                st[8] += (GAS_BORROW + GAS_BRIDGE) * gas_px
                                st[11] += fee
                                st[6] += x
                                t_amt, t_dest, t_arrive = x - fee, 2, i + bridge_blocks
                                n_ev = log_event(ev, n_ev, i, EV_REBAL_ETH_SENDS, x, Q, D, M, S, px_w, px_eth, d_l, d_p)
                        else:
                            # Hyperliquid has the excess: withdraw it and bridge it to Ethereum
                            x = M - m_t * n_t
                            fee = bridge_flat + HL_WITHDRAW_FEE_USD + x * bridge_bps * 1e-4
                            if x > fee:
                                M -= x
                                st[11] += fee
                                st[6] += x
                                t_amt, t_dest, t_arrive = x - fee, 1, i + bridge_blocks + lat
                                n_ev = log_event(ev, n_ev, i, EV_REBAL_HL_SENDS, x, Q, D, M, S, px_w, px_eth, d_l, d_p)
                elif mode == MODE_SHRINK_ONLY and (d_l_trig < trig_l or d_p < trig_p):
                    st[0] += 1
                    if d_l_trig < trig_l:
                        st[1] += 1
                        q_t = (Q * px_w - D) / (1 - ltv_t) / px_w
                    else:
                        st[2] += 1
                        q_t = M / (m_t * px_eth) / r[i]
                    if q_t < Q:
                        Q, D, M, S = resize(Q, D, M, S, q_t, px_w, r[i], px_eth, gas_px, sizes, bps, swap_mult, st)

        eq = Q * px_w - D + M + t_amt
        d = day_idx[i]
        for j in range(len(daily_idx)):
            v = st[daily_idx[j]]
            comp[d, j] += v - comp_prev[j]
            comp_prev[j] = v
        equity[d] = eq
        traj[d, 0], traj[d, 1], traj[d, 2], traj[d, 3] = Q * px_w, D, M, S * px_eth
        if i % 300 == 0 and eq > 0:
            lev = Q * px_w / eq
            lev_sum += lev
            lev_cnt += 1
            if lev < st[19]:
                st[19] = lev
            if lev > st[20]:
                st[20] = lev

    st[15] = Q * po_mkt[n - 1] - D + M + t_amt
    st[18] = lev_sum / max(lev_cnt, 1)
    st[22] = n_ev
    st[26] /= n
    return st, equity, traj, ev[:min(n_ev, MAX_EVENTS)], comp


def load_inputs():
    z = np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))
    meta = np.load(os.path.join(DATA, "morpho", "block_meta.npz"))
    po = z["price"].astype(np.float64)
    ts = meta["timestamp"]
    basefee = meta["base_fee_gwei"].astype(np.float64)

    mk = pd.read_csv(os.path.join(DATA, "binance", "ethusdt_mark_1m.csv"))
    mk_t = ((pd.to_datetime(mk["time"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds()).to_numpy().astype(np.int64)
    # blocks covered by the mark data and after the oracle contract went live (price is NaN before)
    keep = (ts >= mk_t[0]) & (ts < mk_t[-1] + 60) & ~np.isnan(po)
    tips = np.load(os.path.join(DATA, "morpho", "block_tips.npz"))
    pct = list(tips["percentiles"])
    # A bot prices its tip from recent blocks, not from the block it lands in (a single block's
    # percentile can be extreme when a few MEV transactions dominate it): median over the previous 25 blocks.
    def recent(col):
        raw = pd.Series(tips["tips_gwei"][:, pct.index(col)].astype(np.float64))
        return raw.rolling(25, min_periods=1).median().to_numpy()[keep]
    tip75, tip90 = recent(75), recent(90)
    po, ts, basefee = po[keep], ts[keep], basefee[keep]
    mi = np.clip(np.searchsorted(mk_t, ts, side="right") - 1, 0, len(mk_t) - 1)
    # No look-ahead: a block only knows the close of the last completed minute. The liquidation check
    # uses the high of the minute the block is in (conservative).
    mkc = mk["close"].to_numpy(float)[np.clip(mi - 1, 0, None)]
    mkh = np.maximum(mk["high"].to_numpy(float)[mi], mkc)

    r = np.interp(ts, meta["lido_day_ts"], meta["lido_steth_per_wsteth"])
    po_mkt = mkc * r  # wstETH price implied by the market (ahead of the oracle)

    f = pd.read_csv(os.path.join(DATA, "hyperliquid", "eth_funding.csv"))
    f_hour = (f["time_ms"] // 3_600_000).to_numpy()
    hour_idx = ts // 3600
    fund_map = pd.Series(f["funding_rate"].to_numpy(), index=f_hour).groupby(level=0).sum()
    fund = fund_map.reindex(hour_idx).fillna(0.0).to_numpy()

    b = pd.read_csv(os.path.join(DATA, "morpho", "wsteth_usdt_ethereum_hourly.csv"))
    apy = pd.Series(b["borrowApy"].to_numpy(), index=(b["time_s"] // 3600).to_numpy())
    apy = apy[~apy.index.duplicated()].sort_index()
    apy_b = apy.reindex(hour_idx, method="ffill").bfill().to_numpy()
    borrow_pb = (1 + apy_b) ** (BLOCK_SECONDS / YEAR_SECONDS) - 1

    day = (ts - ts[0]) // 86400
    congest_gwei = float(np.percentile(basefee, 99))  # top 1% of base fees = congested
    mk_bars = (mk_t, mk["high"].to_numpy(float), mk["low"].to_numpy(float))
    return dict(po=po, po_mkt=po_mkt, mkc=mkc, mkh=mkh, r=r, mk_bars=mk_bars, basefee=basefee, tip75=tip75, tip90=tip90, fund=fund, hour_idx=hour_idx,
                congest_gwei=congest_gwei,
                borrow_pb=borrow_pb, day_idx=day.astype(np.int64), n_days=int(day[-1]) + 1, ts=ts)


def alert_signal(inp, lookback_min=60, threshold=0.05, hold_h=24.0):
    """Per-block alert flag: ETH's move within the trailing lookback (highest 1m high / lowest 1m low - 1,
    Binance mark) reached the threshold at a minute that closed no more than hold_h hours before the block."""
    mk_t, hi, lo = inp["mk_bars"]
    idx = pd.to_datetime(mk_t, unit="s")
    w = f"{lookback_min}min"
    move = pd.Series(hi, index=idx).rolling(w).max().to_numpy() / pd.Series(lo, index=idx).rolling(w).min().to_numpy() - 1
    trig_close = mk_t[move >= threshold] + 60
    ts = inp["ts"]
    k = np.searchsorted(trig_close, ts, side="right") - 1
    last = np.where(k >= 0, trig_close[np.clip(k, 0, None)], -10**12)
    return ((ts - last) <= hold_h * 3600).astype(np.int8)


def run(inp, **kw):
    p = np.zeros(N_PARAMS)
    p[P_TRIG_L], p[P_TGT_L], p[P_EM_L] = kw["trig_l"], kw["tgt_l"], kw["em_l"]
    p[P_TRIG_P], p[P_TGT_P], p[P_EM_P] = kw["trig_p"], kw["tgt_p"], kw["em_p"]
    p[P_BRIDGE] = max(1, round(kw.get("bridge_min", 20) * 60 / BLOCK_SECONDS))
    p[P_MODE], p[P_SRC] = kw.get("mode", MODE_NORMAL), kw.get("src", 0)
    p[P_SWAP_MULT], p[P_GAS_MULT], p[P_E0] = kw.get("swap_mult", 1.0), kw.get("gas_mult", 1.0), kw.get("e0", 1e6)
    p[P_RELEVER] = kw.get("relever", 0.10)
    p[P_LAT], p[P_LAT_CONGEST] = kw.get("lat", 1), kw.get("lat_congest", 0)
    p[P_CONGEST_GWEI] = kw.get("congest_gwei", inp["congest_gwei"])
    p[P_BRIDGE_FLAT] = kw.get("bridge_flat", BRIDGE_FEE_USD)
    p[P_BRIDGE_BPS] = kw.get("bridge_bps", 0.0)
    # alert regime: pass _alert (per-block flags from alert_signal) and the alert distances a_trig_l ... a_em_p
    alert = kw.get("_alert")
    if alert is None:
        alert = np.zeros(len(inp["po"]), dtype=np.int8)
    else:
        p[P_REGIME] = 1
        p[P_A_TRIG_L], p[P_A_TGT_L], p[P_A_EM_L] = kw["a_trig_l"], kw["a_tgt_l"], kw["a_em_l"]
        p[P_A_TRIG_P], p[P_A_TGT_P], p[P_A_EM_P] = kw["a_trig_p"], kw["a_tgt_p"], kw["a_em_p"]
        p[P_DERISK] = kw.get("derisk", 0)
    st, equity, traj, ev, comp = simulate(inp["po"], inp["po_mkt"], inp["mkc"], inp["mkh"], inp["r"], inp["basefee"],
                                          inp["tip75"], inp["tip90"], inp["fund"],
                          inp["hour_idx"], inp["borrow_pb"], inp["day_idx"], inp["n_days"], SWAP_SIZES,
                          kw.get("swap_bps", SWAP_BPS), p, DAILY_IDX,
                          alert)
    res = dict(zip(STAT_NAMES, st))
    years = (inp["ts"][-1] - inp["ts"][0]) / YEAR_SECONDS
    e0 = p[P_E0]
    res["years"] = years
    res["e0"] = e0
    res["return_ann"] = (res["final_equity"] / e0) ** (1 / years) - 1 if res["final_equity"] > 0 else -1.0
    peak = np.maximum.accumulate(equity)
    res["max_drawdown"] = float(np.min(equity / peak - 1))
    res["rebalances_per_month"] = res["rebalances"] / (years * 12)
    res["total_cost"] = res["cost_gas"] + res["cost_swap"] + res["cost_perp_fees"] + res["cost_bridge"]
    # everything not explained by the named components: hedge drift between rebalances (the short is
    # resized only at rebalances while staking grows the long), oracle/market timing, rounding
    res["residual"] = res["final_equity"] - e0 - (res["funding"] + res["staking"] - res["interest"]
                                                  - res["total_cost"] - res["liq_loss"])
    res["cost_pct_per_year"] = res["total_cost"] / e0 / years
    res["_traj"] = traj
    res["_equity"] = equity
    res["_daily_comp"] = pd.DataFrame(comp, columns=[n for n, _ in DAILY_COMPONENTS])
    res["_events"] = pd.DataFrame(ev, columns=EVENT_COLS)
    return {**kw, **res}


def scenarios(quick=False):
    rows = []
    # Baselines at the proposed levels (lending 12% -> 17%, perp 8% -> 11%).
    base = dict(trig_l=0.173, tgt_l=0.237, em_l=0.081, trig_p=0.157, tgt_p=0.228, em_p=0.076)
    rows.append({**base, "name": "B1 no rebalancing", "mode": MODE_NONE})
    rows.append({**base, "name": "B2 single threshold", "tgt_l": 0.12, "tgt_p": 0.08})
    rows.append({**base, "name": "B3 shrink only", "mode": MODE_SHRINK_ONLY})
    trig_l = [0.173] if quick else [0.153, 0.173, 0.193]
    gap_l = [0.064] if quick else [0.044, 0.064, 0.084]
    trig_p = [0.157] if quick else [0.137, 0.157, 0.177]
    gap_p = [0.071] if quick else [0.051, 0.071, 0.091]
    for tl, gl, tp, gp in itertools.product(trig_l, gap_l, trig_p, gap_p):
        rows.append(dict(name="grid", trig_l=tl, tgt_l=tl + gl, em_l=tl / 2, trig_p=tp, tgt_p=tp + gp, em_p=tp / 2))
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    inp = load_inputs()
    print(f"inputs: {len(inp['po']):,} blocks loaded in {time.time() - t0:.0f}s")
    results = []
    for k, sc in enumerate(scenarios(args.quick)):
        t1 = time.time()
        results.append(run(inp, **sc))
        if k < 2:
            print(f"  scenario {k} ran in {time.time() - t1:.2f}s")
    df = pd.DataFrame([{k: v for k, v in r.items() if not k.startswith("_")} for r in results])
    df.to_csv(os.path.join(OUT, "grid_results.csv"), index=False)
    cols = ["name", "trig_l", "tgt_l", "trig_p", "tgt_p", "rebalances_per_month", "emergencies", "liq_lending", "liq_perp",
            "usd_bridged", "cost_pct_per_year", "min_dist_lending", "min_dist_perp", "avg_leverage", "return_ann", "max_drawdown"]
    with pd.option_context("display.width", 250, "display.max_rows", 300, "display.float_format", lambda v: f"{v:,.4g}"):
        print(df[cols].to_string(index=False))
    print(f"\nWrote {os.path.join(OUT, 'grid_results.csv')} ({len(df)} scenarios, {time.time() - t0:.0f}s)")


if __name__ == "__main__":
    main()
