"""Hourly funding-vs-borrow spread backtest.

Position per unit of lending equity E at leverage L:
  - long leg: L*E of collateral on Morpho, (L-1)*E of stablecoin debt
  - short leg: L*E notional short perp on Hyperliquid (delta neutral)

Hourly return on E:  r = L * (funding_h + staking_h) - (L - 1) * borrow_h
  funding_h = Hyperliquid hourly funding rate (paid to shorts when positive)
  staking_h = Lido staking APY as an hourly rate for wstETH collateral, else 0
  borrow_h  = Morpho borrow APY converted to an hourly rate, taken from the
              state at the start of the hour

Not modelled: perp margin capital, trading/gas fees, rebalancing, liquidation,
wstETH/ETH price deviations, and the rate impact of our own borrow.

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
    "wsteth_usdt_ethereum": {"asset": "ETH", "label": "wstETH → USDT · Ethereum", "staking": True},
    "wsteth_usdc_ethereum": {"asset": "ETH", "label": "wstETH → USDC · Ethereum", "staking": True},
}


def load_funding(asset):
    f = pd.read_csv(os.path.join(DATA, FUNDING[asset]))
    f["hour"] = pd.to_datetime(f["time_ms"] // 3_600_000 * 3600, unit="s", utc=True)
    return f.groupby("hour")["funding_rate"].sum()


def load_staking():
    s = pd.read_csv(os.path.join(DATA, "lido", "steth_apy_daily.csv"), parse_dates=["date"])
    return s.set_index("date")["staking_apy"]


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
    if cfg.get("staking"):
        apy = load_staking().reindex(df.index.floor("D")).ffill().to_numpy()
        df["staking_h"] = (1 + apy) ** (1 / HOURS_PER_YEAR) - 1
    else:
        df["staking_h"] = 0.0
    df["staking_apr"] = df["staking_h"] * HOURS_PER_YEAR
    df["funding_apr"] = df["funding_h"] * HOURS_PER_YEAR
    df["borrow_apr"] = df["borrow_h"] * HOURS_PER_YEAR
    df["spread_apr"] = df["funding_apr"] - df["borrow_apr"]

    levels = {"max": 1 / (1 - lltv), **{f"{x}x": float(x) for x in FIXED_LEVERAGE}}
    for lev_name, lev in levels.items():
        df[f"ret_h_{lev_name}"] = lev * (df["funding_h"] + df["staking_h"]) - (lev - 1) * df["borrow_h"]
    return df, lltv, levels


def summarize(g, levels):
    row = {"hours": len(g), "funding_apr": g["funding_apr"].mean(), "staking_apr": g["staking_apr"].mean(),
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


def yearly(df, levels):
    return pd.DataFrame([{"year": str(year), **summarize(g, levels)} for year, g in df.groupby(df.index.year)])


def main():
    os.makedirs(OUT, exist_ok=True)
    hourly_all, monthly_all, yearly_all, summary = [], [], [], []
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

        yr = yearly(df, levels)
        yr.insert(0, "market", name)
        yearly_all.append(yr)

        h = df[["funding_apr", "staking_apr", "borrow_apr", "spread_apr", "liquidityAssetsUsd"]].copy()
        h.insert(0, "market", name)
        hourly_all.append(h)
        mon.insert(0, "market", name)
        monthly_all.append(mon)

    summary = pd.DataFrame(summary)
    summary.to_csv(os.path.join(OUT, "summary.csv"), index=False)
    pd.concat(monthly_all).to_csv(os.path.join(OUT, "monthly_all.csv"), index=False)
    pd.concat(hourly_all).to_csv(os.path.join(OUT, "hourly_all.csv"))
    yearly_all = pd.concat(yearly_all)
    yearly_all.to_csv(os.path.join(OUT, "yearly_all.csv"), index=False)

    cols = ["label", "funding_apr", "staking_apr", "borrow_apr", "spread_apr", "ann_max", "ann_5x", "ann_3x"]
    with pd.option_context("display.width", 200, "display.float_format", lambda v: f"{v * 100:7.2f}"):
        print(summary[cols].to_string(index=False))
        labels = summary.set_index("market")["label"]
        for col in ("ret_5x", "funding_apr", "borrow_apr"):
            print(f"\n{col} by calendar year (ret = return in that year's hours)")
            print(yearly_all.pivot(index="market", columns="year", values=col).rename(index=labels).to_string())
    print(f"\nWrote results to {os.path.abspath(OUT)}")


if __name__ == "__main__":
    main()
