"""Fetch daily Lido stETH staking APY history from DefiLlama.

wstETH accrues this yield in its exchange rate, so a wstETH-collateral long earns
it on top of funding. Source: DefiLlama's free yields chart for the Lido stETH pool.

Usage:
    python 0_collect_data/fetch_lido_apr.py
"""

import os

import pandas as pd
import requests

POOL_ID = "747c1d2a-c668-4682-b9f9-296708a3dd90"  # Lido stETH, Ethereum
URL = f"https://yields.llama.fi/chart/{POOL_ID}"
OUTPUT = os.path.join(os.path.dirname(__file__), "..", "data", "lido", "steth_apy_daily.csv")


def main():
    resp = requests.get(URL, timeout=60)
    resp.raise_for_status()
    df = pd.DataFrame(resp.json()["data"])
    df["date"] = pd.to_datetime(df["timestamp"], utc=True).dt.normalize()
    df["staking_apy"] = df["apyBase"].astype(float) / 100
    df = df.groupby("date", as_index=False)["staking_apy"].mean()
    os.makedirs(os.path.dirname(OUTPUT), exist_ok=True)
    df.to_csv(OUTPUT, index=False)
    print(f"Wrote {len(df)} days {df.date.min().date()} -> {df.date.max().date()} to {OUTPUT}")


if __name__ == "__main__":
    main()
