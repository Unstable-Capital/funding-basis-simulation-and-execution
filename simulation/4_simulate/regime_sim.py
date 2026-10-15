"""Alert regime test: tighter "calm" distances, wider ones after a large recent move.

An alert starts when ETH moves >= threshold within the trailing 60 minutes (Binance mark,
completed minutes only) and lasts hold hours after the last such move. While it is active
the policy uses wide alert distances (lending 15-20% -> 20-25%, perp 10-12% -> 13-16%);
otherwise the tighter calm distances. Compared with fixed settings under several reaction delays.

Two ways to enter an alert:
  switch: only the distances change; the position is then inside the wider trigger, so the
          normal re-centre moves money across venues (emergencies cover the bridge time)
  shrink: also shrink both legs at once to the alert target size for total equity

Swap cost sensitivity:
  standard: size-dependent cost per swap (KyberSwap quotes, up to 26 bps at $2.5M)
  split:    large swaps executed as <= $100k pieces, each at the $100k cost (2.1 bps)

Usage:
    python 4_simulate/regime_sim.py
"""

import itertools
import os
import sys
import time

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
import rebalance_sim as R  # noqa: E402

OUT = os.path.join(os.path.dirname(__file__), "..", "output", "rebalance")
ALERT_RULES = [(60, 0.05, 12), (60, 0.05, 24)]   # lookback min, move, hold h (60 min / 4% was worse in every case)
CALM_L = [(0.08, 0.11), (0.10, 0.13), (0.12, 0.16)]
CALM_P = [(0.10, 0.13), (0.08, 0.11)]
ALERT_L = [(0.15, 0.20), (0.18, 0.23), (0.20, 0.25)]
ALERT_P = [(0.10, 0.13), (0.12, 0.16)]
FIXED_WIDE = [((0.15, 0.20), (0.10, 0.13)), ((0.18, 0.23), (0.10, 0.13)), ((0.20, 0.25), (0.12, 0.16))]
DELAYS = [("1 block", dict(lat=1)), ("5 blocks", dict(lat=5)), ("25 blocks", dict(lat=25)),
          ("1 block, +25 congested", dict(lat=1, lat_congest=25))]
SPLIT_BPS = np.where(R.SWAP_SIZES <= 1e5, R.SWAP_BPS, np.interp(1e5, R.SWAP_SIZES, R.SWAP_BPS))
SWAPS = {"standard": R.SWAP_BPS, "split": SPLIT_BPS}


def tag(tl, gl, tp, gp):
    return f"L{tl * 100:.0f}-{gl * 100:.0f} P{tp * 100:.0f}-{gp * 100:.0f}"


def configs():
    out = []
    for (tl, gl), (tp, gp) in FIXED_WIDE:
        out.append(dict(name=f"fixed {tag(tl, gl, tp, gp)}", trig_l=tl, tgt_l=gl, em_l=tl / 2, trig_p=tp, tgt_p=gp, em_p=tp / 2))
    for (tl, gl), (tp, gp) in itertools.product(CALM_L, CALM_P):
        calm = dict(trig_l=tl, tgt_l=gl, em_l=tl / 2, trig_p=tp, tgt_p=gp, em_p=tp / 2)
        out.append(dict(name=f"fixed {tag(tl, gl, tp, gp)}", **calm))
        for (lb, thr, hold), derisk, (atl, agl), (atp, agp) in itertools.product(ALERT_RULES, (0, 1), ALERT_L, ALERT_P):
            alert = dict(a_trig_l=atl, a_tgt_l=agl, a_em_l=atl / 2, a_trig_p=atp, a_tgt_p=agp, a_em_p=atp / 2)
            out.append(dict(name=f"{tag(tl, gl, tp, gp)} / alert {tag(atl, agl, atp, agp)} | {lb}m {thr * 100:.0f}% {hold}h "
                                 f"{'shrink' if derisk else 'switch'}",
                            alert_rule=(lb, thr, hold), derisk=derisk, **calm, **alert))
    return out


def ytd(res, inp, start="2026-01-01"):
    """Simple annualized return from the start of 2026 (daily end-of-day equity)."""
    eq = res["_equity"]
    d0 = int((pd.Timestamp(start, tz="UTC").timestamp() - inp["ts"][0]) // 86400) - 1
    days = len(eq) - 1 - d0
    return (eq[-1] / eq[d0] - 1) * 365 / days if eq[d0] > 0 else np.nan


def main():
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    inp = R.load_inputs()
    alerts = {rule: R.alert_signal(inp, *rule) for rule in ALERT_RULES}
    rows = []
    for swap_name, bps in SWAPS.items():
        for cfg in configs():
            kw = {k: v for k, v in cfg.items() if k not in ("name", "alert_rule")}
            if "alert_rule" in cfg:
                kw["_alert"] = alerts[cfg["alert_rule"]]
            for dname, dk in DELAYS:
                r = R.run(inp, **kw, **dk, swap_bps=bps)
                y, e0 = r["years"], r["e0"]
                rows.append(dict(swap=swap_name, name=cfg["name"], delay=dname,
                                 net=(r["final_equity"] / e0 - 1) / y, cagr=r["return_ann"], ytd_2026=ytd(r, inp),
                                 liquidations=int(r["liq_lending"] + r["liq_perp"]),
                                 closest_lending=r["min_dist_lending"], closest_perp=r["min_dist_perp"],
                                 avg_leverage=r["avg_leverage"], rebalances_per_month=r["rebalances_per_month"],
                                 derisks=int(r["derisks"]), emergencies=int(r["emergencies"]), time_in_alert=r["alert_frac"],
                                 swap_cost=r["cost_swap"] / e0 / y, perp_fees=r["cost_perp_fees"] / e0 / y,
                                 gas=r["cost_gas"] / e0 / y, carry=(r["funding"] + r["staking"] - r["interest"]) / e0 / y,
                                 max_drawdown=r["max_drawdown"]))
    df = pd.DataFrame(rows)
    df.round(5).to_csv(os.path.join(OUT, "regime_results.csv"), index=False)

    # one line per setting: worst case over the delays, plus the 1-block numbers
    g = df.groupby(["swap", "name"], sort=False)
    one = df[df.delay == "1 block"].set_index(["swap", "name"])
    summ = pd.DataFrame({
        "net_1blk": one["net"], "ytd26_1blk": one["ytd_2026"], "net_worst": g["net"].min(),
        "liqs_all_delays": g["liquidations"].sum(), "closest_L": g["closest_lending"].min(), "closest_P": g["closest_perp"].min(),
        "lev": one["avg_leverage"], "rb_m": one["rebalances_per_month"], "alert": one["time_in_alert"],
        "carry": one["carry"], "swap_cost": one["swap_cost"], "perp_fees": one["perp_fees"], "dd_worst": g["max_drawdown"].min()}).reset_index()
    summ.round(4).to_csv(os.path.join(OUT, "regime_summary.csv"), index=False)
    with pd.option_context("display.width", 260, "display.max_rows", 300, "display.max_colwidth", 60,
                           "display.float_format", lambda v: f"{v:.4f}"):
        for swap_name in SWAPS:
            s = summ[summ.swap == swap_name].drop(columns="swap").sort_values("net_worst", ascending=False)
            print(f"\n=== swap cost: {swap_name} (sorted by worst-case net over delays) ===")
            print(s.to_string(index=False))
    print(f"\nWrote {OUT}/regime_results.csv, regime_summary.csv ({len(df)} runs, {time.time() - t0:.0f}s)")


if __name__ == "__main__":
    main()
