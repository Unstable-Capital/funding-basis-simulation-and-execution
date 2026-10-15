"""Round-trip swap cost by trade size from KyberSwap quotes, on Ethereum and Base.

For each pair and size: quote stable -> collateral token, then quote selling exactly what that
returns back to the stable. Round-trip loss = 1 - stable back / stable in; the one-way cost the
simulations use is half of it. Buy and sell legs are also split against a $1,000 reference quote.
Gas is excluded (KyberSwap's gasUsd is recorded separately).

Each run appends one snapshot to data/swaps/quotes.csv, so running it several times gives an
average and a spread.

Usage:
    python 0_collect_data/fetch_swap_quotes.py                 # one snapshot
    python 0_collect_data/fetch_swap_quotes.py --rounds 3 --gap 300
"""

import argparse
import os
import time

import pandas as pd
import requests

OUT = os.path.join(os.path.dirname(__file__), "..", "data", "swaps", "quotes.csv")
TOKENS = {
    "ethereum": {"USDC": ("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6), "USDT": ("0xdAC17F958D2ee523a2206206994597C13D831ec7", 6),
                 "WBTC": ("0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", 8), "cbBTC": ("0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8),
                 "wstETH": ("0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", 18)},
    "base": {"USDC": ("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6), "cbBTC": ("0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8)},
}
PAIRS = [("base", "USDC", "cbBTC"), ("ethereum", "USDC", "cbBTC"), ("ethereum", "USDT", "WBTC"), ("ethereum", "USDC", "WBTC"),
         ("ethereum", "USDT", "wstETH")]
SIZES = [10_000, 100_000, 250_000, 500_000, 1_000_000, 2_500_000]


def quote(chain, tin, tout, amount):
    url = f"https://aggregator-api.kyberswap.com/{chain}/api/v1/routes"
    params = {"tokenIn": TOKENS[chain][tin][0], "tokenOut": TOKENS[chain][tout][0], "amountIn": str(amount), "gasInclude": "true"}
    for attempt in range(4):
        try:
            r = requests.get(url, params=params, headers={"x-client-id": "unstable-capital-research"}, timeout=30).json()
            d = (r.get("data") or {}).get("routeSummary")
            if d:
                pools = sorted({s["exchange"] for route in d["route"] for s in route})
                return int(d["amountOut"]), float(d.get("gasUsd") or 0), "+".join(pools)
        except (requests.RequestException, ValueError):
            pass
        time.sleep(2 * (attempt + 1))
    return None


def snapshot():
    at = pd.Timestamp.now("UTC").strftime("%Y-%m-%d %H:%M:%S")
    rows = []
    for chain, stable, coin in PAIRS:
        ref = quote(chain, stable, coin, 1000 * 10 ** 6)
        px = 1000 * 10 ** 6 / ref[0]  # stable raw units per coin raw unit
        for usd in SIZES:
            a = usd * 10 ** 6
            b = quote(chain, stable, coin, a)
            time.sleep(0.4)
            c = quote(chain, coin, stable, b[0]) if b else None
            time.sleep(0.4)
            if not (b and c):
                rows.append({"at": at, "chain": chain, "pair": f"{stable}/{coin}", "size_usd": usd})
                continue
            rows.append({"at": at, "chain": chain, "pair": f"{stable}/{coin}", "size_usd": usd,
                         "buy_bps": (1 - b[0] * px / a) * 1e4, "sell_bps": (1 - c[0] / (b[0] * px)) * 1e4,
                         "roundtrip_bps": (1 - c[0] / a) * 1e4, "one_way_bps": (1 - c[0] / a) * 1e4 / 2,
                         "gas_usd_buy": b[1], "gas_usd_sell": c[1], "venues_buy": b[2], "venues_sell": c[2]})
        print(f"  {at} {chain} {stable}/{coin} done")
    return pd.DataFrame(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--gap", type=int, default=300, help="seconds between rounds")
    args = parser.parse_args()
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    for k in range(args.rounds):
        df = snapshot()
        df.to_csv(OUT, mode="a", header=not os.path.exists(OUT), index=False)
        if k + 1 < args.rounds:
            time.sleep(args.gap)
    allq = pd.read_csv(OUT)
    print(allq.groupby(["chain", "pair", "size_usd"])[["one_way_bps", "buy_bps", "sell_bps"]].agg(["mean", "min", "max", "count"]).round(1).to_string())


if __name__ == "__main__":
    main()
