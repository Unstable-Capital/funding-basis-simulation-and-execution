"""Hourly funding-vs-borrow spread backtest.

Position per unit of lending equity E at leverage L:
  - long leg: L*E of collateral on Morpho, (L-1)*E of stablecoin debt
  - short leg: L*E notional short perp on Hyperliquid (delta neutral)

Hourly return on E:  r = L * funding_h - (L - 1) * borrow_h
  funding_h = Hyperliquid hourly funding rate (paid to shorts when positive)
  borrow_h  = Morpho borrow APY converted to an hourly rate, taken from the
              state at the start of the hour

Not modelled: perp margin capital, collateral yield (e.g. wstETH staking),
trading/gas fees, rebalancing, liquidation, and the rate impact of our own borrow.

Usage:
    python 4_simulate/spread_backtest.py
"""

import json
import os

import numpy as np
import pandas as pd

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "output")
HOURS_PER_YEAR = 8760

STRATEGIES = {
    "BTC": {"funding": "hyperliquid/btc_funding.csv", "market": "morpho/cbbtc_usdc_base_hourly.csv"},
    "ETH": {"funding": "hyperliquid/eth_funding.csv", "market": "morpho/wsteth_usdt_ethereum_hourly.csv"},
}
FIXED_LEVERAGE = [5, 3]


def load(asset, cfg):
    f = pd.read_csv(os.path.join(DATA, cfg["funding"]))
    f["hour"] = pd.to_datetime(f["time_ms"] // 3_600_000 * 3600, unit="s", utc=True)
    f = f.groupby("hour")["funding_rate"].sum()

    m = pd.read_csv(os.path.join(DATA, cfg["market"]))
    m["hour"] = pd.to_datetime(m["time_s"], unit="s", utc=True)
    m = m.set_index("hour").sort_index()
    lltv = m["lltv"].iloc[-1]
    # Funding stamped at hour t pays for (t-1, t]; use the borrow rate in force at t-1.
    m["borrow_apy_start"] = m["borrowApy"].shift(1)

    df = pd.DataFrame({"funding_h": f}).join(m[["borrow_apy_start", "liquidityAssetsUsd", "utilization"]], how="inner")
    df = df.dropna(subset=["borrow_apy_start"])
    df["borrow_h"] = (1 + df["borrow_apy_start"]) ** (1 / HOURS_PER_YEAR) - 1
    df["funding_apr"] = df["funding_h"] * HOURS_PER_YEAR
    df["borrow_apr"] = df["borrow_h"] * HOURS_PER_YEAR
    df["spread_apr"] = df["funding_apr"] - df["borrow_apr"]

    max_lev = 1 / (1 - lltv)
    levels = {"max": max_lev, **{f"{x}x": float(x) for x in FIXED_LEVERAGE}}
    for name, lev in levels.items():
        df[f"ret_h_{name}"] = lev * df["funding_h"] - (lev - 1) * df["borrow_h"]
        df[f"ret_apr_{name}"] = df[f"ret_h_{name}"] * HOURS_PER_YEAR
    df["asset"] = asset
    return df, lltv, levels


def monthly(df, levels):
    rows = []
    for month, g in df.groupby(df.index.strftime("%Y-%m")):
        row = {"month": month, "hours": len(g),
               "funding_apr": g["funding_apr"].mean(), "borrow_apr": g["borrow_apr"].mean(),
               "spread_apr": g["spread_apr"].mean()}
        for name in levels:
            growth = (1 + g[f"ret_h_{name}"]).prod()
            row[f"ret_{name}"] = growth - 1
            row[f"ann_{name}"] = growth ** (HOURS_PER_YEAR / len(g)) - 1
        rows.append(row)
    total = {"month": "Full period", "hours": len(df),
             "funding_apr": df["funding_apr"].mean(), "borrow_apr": df["borrow_apr"].mean(),
             "spread_apr": df["spread_apr"].mean()}
    for name in levels:
        growth = (1 + df[f"ret_h_{name}"]).prod()
        total[f"ret_{name}"] = growth - 1
        total[f"ann_{name}"] = growth ** (HOURS_PER_YEAR / len(df)) - 1
    rows.append(total)
    return pd.DataFrame(rows)


def main():
    os.makedirs(OUT, exist_ok=True)
    payload = {}
    for asset, cfg in STRATEGIES.items():
        df, lltv, levels = load(asset, cfg)
        df.to_csv(os.path.join(OUT, f"{asset.lower()}_hourly_spread.csv"))
        mon = monthly(df, levels)
        mon.to_csv(os.path.join(OUT, f"{asset.lower()}_monthly.csv"), index=False)

        print(f"\n=== {asset}: LLTV {lltv:.0%}, max leverage {levels['max']:.2f}x, "
              f"{df.index.min()} -> {df.index.max()} ({len(df)} h) ===")
        show = mon[["month", "funding_apr", "borrow_apr", "spread_apr"] + [f"ret_{n}" for n in levels] + [f"ann_{n}" for n in levels]]
        with pd.option_context("display.width", 200, "display.float_format", lambda v: f"{v * 100:8.2f}"):
            print(show.to_string(index=False))

        payload[asset] = {
            "lltv": lltv,
            "leverage": levels,
            "hourly": {
                "t": (df.index.astype("int64") // 10**9).tolist(),
                "funding_apr": np.round(df["funding_apr"] * 100, 4).tolist(),
                "borrow_apr": np.round(df["borrow_apr"] * 100, 4).tolist(),
                "spread_apr": np.round(df["spread_apr"] * 100, 4).tolist(),
                "available_musd": np.round(df["liquidityAssetsUsd"] / 1e6, 3).tolist(),
            },
            "monthly": json.loads(mon.to_json(orient="records")),
        }
    with open(os.path.join(OUT, "spread_backtest.json"), "w") as fh:
        json.dump(payload, fh)
    print(f"\nWrote results to {os.path.abspath(OUT)}")


if __name__ == "__main__":
    main()
