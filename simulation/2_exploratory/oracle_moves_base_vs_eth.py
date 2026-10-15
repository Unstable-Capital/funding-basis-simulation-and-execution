"""Morpho oracle moves on Base (cbBTC -> USDC) against Ethereum (WBTC -> USDT, cbBTC -> USDC).

The lending leg's buffer has to cover how far the oracle can fall before a rebalance lands, so this
compares the oracles themselves, over the days all three markets existed (5 Sep 2024 -> 12 Oct 2026),
sampled at the simulation's 12-second steps (Ethereum block times; Base is read at the same moment).

For each window (1 step, 1 min, 10 min, 1 hour, 5 hours), starting at every step: largest fall and
largest rise from the window's start, at the 99.9th and 99.99th percentile and the maximum, plus how
often the fall reached 2%, 5% and 10%. Also per calendar year (worst 1-hour and 5-hour fall), the
largest single-step jumps, and the gap between each oracle and the market price.

Base: the price as of the block the Chainlink answer was published (what a liquidation-auction winner
can use); since 26 Aug 2026 Morpho's public price() shows it ~12 s later (SVR).

Writes output/dashboard_rebalance_btc/base_oracle_moves.csv and base_oracle_years.csv.

Usage:
    python 2_exploratory/oracle_moves_base_vs_eth.py
"""

import os
import sys

import numpy as np
import pandas as pd

HERE = os.path.dirname(__file__)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "4_simulate"))
from price_move_distribution import forward_extremes  # noqa: E402
import rebalance_sim_btc as B  # noqa: E402

OUT = os.path.join(HERE, "..", "output", "dashboard_rebalance_btc")
START = "2024-09-05"
WINDOWS = [("1 step (12 s)", 1), ("1 min", 5), ("10 min", 50), ("1 hour", 300), ("5 hours", 1500)]
MARKETS = [("cbBTC -> USDC, Base", "cbbtc_usdc_base"), ("WBTC -> USDT, Ethereum", "wbtc_usdt"), ("cbBTC -> USDC, Ethereum", "cbbtc_usdc")]


def main():
    os.makedirs(OUT, exist_ok=True)
    inputs = {name: B.load_inputs(m, start=START) for name, m in MARKETS}
    # the same steps for every series (Base starts a few minutes later on 5 Sep in some cases)
    common = set(inputs[MARKETS[0][0]]["ts"])
    for name, _ in MARKETS[1:]:
        common &= set(inputs[name]["ts"])
    rows, years, jumps, gaps = [], [], [], []
    for name, _ in MARKETS:
        inp = inputs[name]
        keep = np.isin(inp["ts"], np.fromiter(common, np.int64))
        p, ts, mkt = inp["po"][keep], inp["ts"][keep], inp["po_mkt"][keep]
        for label, w in WINDOWS:
            up, down = forward_extremes(p, p, p, w + 1)
            row = {"market": name, "window": label, "windows": len(up)}
            for q in (99.9, 99.99):
                row[f"fall_p{q}"] = -np.percentile(down, 100 - q) * 100
                row[f"rise_p{q}"] = np.percentile(up, q) * 100
            row["fall_max"], row["rise_max"] = -down.min() * 100, up.max() * 100
            k = int(np.argmin(down))
            row["fall_max_at"] = pd.Timestamp(int(ts[k]), unit="s").strftime("%Y-%m-%d %H:%M")
            for t in (2, 5, 10):
                row[f"fall_ge_{t}pct"] = int(np.sum(-down * 100 >= t))
            rows.append(row)
            if label in ("1 hour", "5 hours"):
                yr = pd.Series(-down * 100, index=pd.to_datetime(ts[: len(down)], unit="s").year)
                for y, v in yr.groupby(level=0).max().items():
                    years.append({"market": name, "window": label, "year": str(y), "fall_max": v})
        step = np.diff(p) / p[:-1] * 100
        jumps.append({"market": name, "updates": int(np.sum(step != 0)), "updates_per_day": np.sum(step != 0) / ((ts[-1] - ts[0]) / 86400),
                      "largest_step_fall": -step.min(), "largest_step_rise": step.max(),
                      "steps_falling_over_1pct": int(np.sum(step <= -1)), "steps_falling_over_2pct": int(np.sum(step <= -2))})
        gap = (p / mkt - 1) * 100
        gaps.append({"market": name, "above_max_pct": gap.max(), "above_p99_99_pct": np.percentile(gap, 99.99),
                     "median_abs_pct": np.median(np.abs(gap)), "steps_above_2pct": int(np.sum(gap > 2))})
    df = pd.DataFrame(rows).round(4)
    extra = pd.DataFrame(jumps).merge(pd.DataFrame(gaps), on="market").round(4)
    df.to_csv(os.path.join(OUT, "base_oracle_moves.csv"), index=False)
    pd.DataFrame(years).round(4).to_csv(os.path.join(OUT, "base_oracle_years.csv"), index=False)
    extra.to_csv(os.path.join(OUT, "base_oracle_steps.csv"), index=False)
    with pd.option_context("display.width", 250):
        print(df[["market", "window", "fall_p99.9", "fall_p99.99", "fall_max", "fall_max_at", "rise_p99.99", "rise_max", "fall_ge_2pct", "fall_ge_5pct"]].to_string(index=False))
        print(pd.DataFrame(years).pivot_table(index=["window", "year"], columns="market", values="fall_max").round(2).to_string())
        print(extra.to_string(index=False))


if __name__ == "__main__":
    main()
