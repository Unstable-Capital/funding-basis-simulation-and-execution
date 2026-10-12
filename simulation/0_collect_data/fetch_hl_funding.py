"""Fetch historical funding rates for a Hyperliquid perp.

Hyperliquid settles funding hourly; the info API returns one row per settlement
(max 500 per request), so we page forward by timestamp.

Incremental by default: appends records newer than the last row in the output
file. Use --fresh to refetch from the start.

Usage:
    python 0_collect_data/fetch_hl_funding.py --coin BTC
"""

import argparse
import os
import time

import pandas as pd
import requests

API_URL = "https://api.hyperliquid.xyz/info"
PAGE_SIZE = 500
DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "hyperliquid")


def fetch_page(coin, start_ms):
    for attempt in range(5):
        try:
            resp = requests.post(
                API_URL,
                json={"type": "fundingHistory", "coin": coin, "startTime": start_ms},
                timeout=30,
            )
            if resp.status_code == 429:
                time.sleep(2 ** attempt)
                continue
            resp.raise_for_status()
            return resp.json()
        except requests.RequestException:
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)
    return []


def fetch_all(coin, start_ms):
    rows = []
    while True:
        page = fetch_page(coin, start_ms)
        if not page:
            break
        rows.extend(page)
        last = page[-1]["time"]
        print(f"  {len(rows):>6} rows, up to {pd.to_datetime(last, unit='ms', utc=True)}")
        if len(page) < PAGE_SIZE:
            break
        start_ms = last + 1
        time.sleep(0.2)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--coin", default="BTC")
    parser.add_argument("--output", default=None, help="CSV path (default: data/hyperliquid/<coin>_funding.csv)")
    parser.add_argument("--fresh", action="store_true", help="ignore existing file and refetch everything")
    args = parser.parse_args()

    output = args.output or os.path.join(DATA_DIR, f"{args.coin.lower()}_funding.csv")
    os.makedirs(os.path.dirname(output), exist_ok=True)

    existing = None
    start_ms = 0
    if os.path.exists(output) and not args.fresh:
        existing = pd.read_csv(output)
        start_ms = int(existing["time_ms"].max()) + 1
        print(f"Resuming {output} from {pd.to_datetime(start_ms, unit='ms', utc=True)}")

    rows = fetch_all(args.coin, start_ms)
    new = pd.DataFrame(rows)
    if not new.empty:
        new = new.rename(columns={"time": "time_ms"})
        new["funding_rate"] = new.pop("fundingRate").astype(float)
        new["premium"] = new["premium"].astype(float)
        new["timestamp"] = pd.to_datetime(new["time_ms"], unit="ms", utc=True)
        new = new[["timestamp", "time_ms", "coin", "funding_rate", "premium"]]

    df = pd.concat([existing, new]) if existing is not None else new
    df = df.drop_duplicates("time_ms").sort_values("time_ms")
    df.to_csv(output, index=False)
    print(f"Wrote {len(df)} rows ({len(new)} new) to {output}")


if __name__ == "__main__":
    main()
