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

import os

import pandas as pd

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "output")
HOURS_PER_YEAR = 8760
FIXED_LEVERAGE = [5, 3]

FUNDING = {"BTC": "hyperliquid/btc_funding.csv", "ETH": "hyperliquid/eth_funding.csv"}

# market name (= fetch_morpho_history.py key) -> asset hedged on Hyperliquid, display label
STRATEGIES = {
    "cbbtc_usdc_base": {"asset": "BTC", "label": "cbBTC → USDC · Base"},
    "cbbtc_usdc_ethereum": {"asset": "BTC", "label": "cbBTC → USDC · Ethereum"},
    "wbtc_usdt_ethereum": {"asset": "BTC", "label": "WBTC → USDT · Ethereum"},
    "wbtc_usdc_ethereum": {"asset": "BTC", "label": "WBTC → USDC · Ethereum"},
    "wsteth_usdt_ethereum": {"asset": "ETH", "label": "wstETH → USDT · Ethereum"},
}


def load_funding(asset):
    f = pd.read_csv(os.path.join(DATA, FUNDING[asset]))
    f["hour"] = pd.to_datetime(f["time_ms"] // 3_600_000 * 3600, unit="s", utc=True)
    return f.groupby("hour")["funding_rate"].sum()


def load(name, cfg):
    m = pd.read_csv(os.path.join(DATA, "morpho", f"{name}_hourly.csv"))
    m["hour"] = pd.to_datetime(m["time_s"], unit="s", utc=True)
    m = m.set_index("hour").sort_index()
    lltv = m["lltv"].iloc[-1]
    # Funding stamped at hour t pays for (t-1, t]; use the borrow rate in force at t-1.
    m["borrow_apy_start"] = m["borrowApy"].shift(1)

    df = pd.DataFrame({"funding_h": load_funding(cfg["asset"])})
    df = df.join(m[["borrow_apy_start", "liquidityAssetsUsd", "utilization"]], how="inner")
    df = df.dropna(subset=["borrow_apy_start"])
    df["borrow_h"] = (1 + df["borrow_apy_start"]) ** (1 / HOURS_PER_YEAR) - 1
    df["funding_apr"] = df["funding_h"] * HOURS_PER_YEAR
    df["borrow_apr"] = df["borrow_h"] * HOURS_PER_YEAR
    df["spread_apr"] = df["funding_apr"] - df["borrow_apr"]

    levels = {"max": 1 / (1 - lltv), **{f"{x}x": float(x) for x in FIXED_LEVERAGE}}
    for lev_name, lev in levels.items():
        df[f"ret_h_{lev_name}"] = lev * df["funding_h"] - (lev - 1) * df["borrow_h"]
    return df, lltv, levels


def summarize(g, levels):
    row = {"hours": len(g), "funding_apr": g["funding_apr"].mean(),
           "borrow_apr": g["borrow_apr"].mean(), "spread_apr": g["spread_apr"].mean()}
    for name in levels:
        growth = (1 + g[f"ret_h_{name}"]).prod()
        row[f"ret_{name}"] = growth - 1
        row[f"ann_{name}"] = growth ** (HOURS_PER_YEAR / len(g)) - 1
    return row


def monthly(df, levels):
    rows = [{"month": month, **summarize(g, levels)} for month, g in df.groupby(df.index.strftime("%Y-%m"))]
    rows.append({"month": "Full period", **summarize(df, levels)})
    return pd.DataFrame(rows)


def main():
    os.makedirs(OUT, exist_ok=True)
    hourly_all, monthly_all, summary = [], [], []
    for name, cfg in STRATEGIES.items():
        df, lltv, levels = load(name, cfg)
        df.to_csv(os.path.join(OUT, f"{name}_hourly_spread.csv"))
        mon = monthly(df, levels)
        mon.to_csv(os.path.join(OUT, f"{name}_monthly.csv"), index=False)

        full = mon.iloc[-1]
        summary.append({"market": name, "asset": cfg["asset"], "label": cfg["label"], "lltv": lltv,
                        "max_leverage": levels["max"], "from": df.index.min(), "to": df.index.max(),
                        "avg_available_usd": df["liquidityAssetsUsd"].mean(),
                        "min_available_usd": df["liquidityAssetsUsd"].min(),
                        **{k: full[k] for k in full.index if k != "month"}})

        h = df[["funding_apr", "borrow_apr", "spread_apr", "liquidityAssetsUsd"]].copy()
        h.insert(0, "market", name)
        hourly_all.append(h)
        mon.insert(0, "market", name)
        monthly_all.append(mon)

    summary = pd.DataFrame(summary)
    summary.to_csv(os.path.join(OUT, "summary.csv"), index=False)
    pd.concat(monthly_all).to_csv(os.path.join(OUT, "monthly_all.csv"), index=False)
    pd.concat(hourly_all).to_csv(os.path.join(OUT, "hourly_all.csv"))

    cols = ["label", "funding_apr", "borrow_apr", "spread_apr", "ann_max", "ann_5x", "ann_3x"]
    with pd.option_context("display.width", 200, "display.float_format", lambda v: f"{v * 100:7.2f}"):
        print(summary[cols].to_string(index=False))
    print(f"\nWrote results to {os.path.abspath(OUT)}")


if __name__ == "__main__":
    main()
