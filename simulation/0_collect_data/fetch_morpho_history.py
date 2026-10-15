"""Fetch hourly history for Morpho Blue markets from the Morpho API.

HOUR is the finest interval the API offers. Per-series requests are capped at
5000 points, so long ranges are fetched in windows.

Output columns per market: borrow/supply APY, supplied, borrowed and available
(liquidity) in USD and loan-token units, utilization.

Usage:
    python 0_collect_data/fetch_morpho_history.py --days 30
    python 0_collect_data/fetch_morpho_history.py --market cbbtc_usdc_base --start 2025-01-01
"""

import argparse
import os
import time

import pandas as pd
import requests

API_URL = "https://blue-api.morpho.org/graphql"
DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "morpho")
MAX_POINTS = 5000
HOUR = 3600

# Highest LLTV, then largest size, per collateral type (screened 2026-10-12).
MARKETS = {
    "cbbtc_usdc_base": {
        "chain_id": 8453,
        "market_id": "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
    },
    "wsteth_usdt_ethereum": {
        "chain_id": 1,
        "market_id": "0xe7e9694b754c4d4f7e21faf7223f6fa71abaeb10296a4c43a54a7977149687d2",
    },
    # ETH collateral on Base (largest by supply, 2026-10-15): WETH has no staking yield; the wstETH market is ~$3M
    "weth_usdc_base": {
        "chain_id": 8453,
        "market_id": "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda",
    },
    "wsteth_usdc_base": {
        "chain_id": 8453,
        "market_id": "0x13c42741a359ac4a8aa8287d2be109dcf28344484f91185f9a79bd5a805a55ae",
    },
    "wsteth_usdc_ethereum": {
        "chain_id": 1,
        "market_id": "0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc",
    },
    # Cheaper BTC alternatives (WBTC/cbBTC collateral, USDC/USDT debt only).
    "cbbtc_usdc_ethereum": {
        "chain_id": 1,
        "market_id": "0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64",
    },
    "wbtc_usdt_ethereum": {
        "chain_id": 1,
        "market_id": "0xa921ef34e2fc7a27ccc50ae7e4b154e16c9799d3387076c421423ef52ac4df99",
    },
    "wbtc_usdc_ethereum": {
        "chain_id": 1,
        "market_id": "0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49",
    },
}

FIELDS = [
    "borrowApy",
    "supplyApy",
    "utilization",
    "supplyAssetsUsd",
    "borrowAssetsUsd",
    "liquidityAssetsUsd",
    "supplyAssets",
    "borrowAssets",
    "liquidityAssets",
]

QUERY = """
query($marketId: String!, $chainId: Int!, $opts: TimeseriesOptions) {
  marketById(marketId: $marketId, chainId: $chainId) {
    lltv
    loanAsset { symbol decimals }
    collateralAsset { symbol }
    historicalState { %s }
  }
}
""" % " ".join(f"{f}(options: $opts) {{ x y }}" for f in FIELDS)


def fetch_window(market, start, end):
    variables = {
        "marketId": market["market_id"],
        "chainId": market["chain_id"],
        "opts": {"startTimestamp": start, "endTimestamp": end, "interval": "HOUR"},
    }
    for attempt in range(5):
        try:
            resp = requests.post(API_URL, json={"query": QUERY, "variables": variables}, timeout=60)
            resp.raise_for_status()
            body = resp.json()
            if body.get("errors"):
                raise RuntimeError(body["errors"])
            return body["data"]["marketById"]
        except (requests.RequestException, RuntimeError):
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)


def fetch_market(name, market, start, end):
    frames, meta = [], None
    window = (MAX_POINTS - 1) * HOUR  # both endpoints are inclusive
    for w_start in range(start, end, window):
        data = fetch_window(market, w_start, min(w_start + window, end))
        meta = data
        hist = data["historicalState"]
        cols = {f: pd.Series({p["x"]: p["y"] for p in hist[f]}, dtype=float) for f in FIELDS}
        frames.append(pd.DataFrame(cols))
        time.sleep(0.2)

    df = pd.concat(frames)
    df = df[~df.index.duplicated()].sort_index()
    df.index.name = "time_s"
    decimals = meta["loanAsset"]["decimals"]
    for f in ("supplyAssets", "borrowAssets", "liquidityAssets"):
        df[f] = df[f] / 10 ** decimals
    df.insert(0, "timestamp", pd.to_datetime(df.index, unit="s", utc=True))
    df["market"] = name
    df["loan"] = meta["loanAsset"]["symbol"]
    df["collateral"] = meta["collateralAsset"]["symbol"]
    df["lltv"] = int(meta["lltv"]) / 1e18
    return df


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--market", choices=list(MARKETS), action="append", help="default: all markets")
    parser.add_argument("--days", type=int, default=30, help="lookback from now (ignored if --start is given)")
    parser.add_argument("--start", help="UTC start date, e.g. 2025-01-01")
    args = parser.parse_args()

    end = int(time.time()) // HOUR * HOUR
    start = int(pd.Timestamp(args.start, tz="UTC").timestamp()) if args.start else end - args.days * 86400
    os.makedirs(DATA_DIR, exist_ok=True)

    for name in args.market or MARKETS:
        df = fetch_market(name, MARKETS[name], start, end)
        out = os.path.join(DATA_DIR, f"{name}_hourly.csv")
        df.to_csv(out)
        print(f"{name}: {len(df)} rows {df.timestamp.min()} -> {df.timestamp.max()} -> {out}")


if __name__ == "__main__":
    main()
