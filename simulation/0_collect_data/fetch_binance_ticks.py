"""Fetch Binance ETHUSDT perp trades (tick level) for a time window.

Binance's finest historical mark price is 1-minute candles; for sub-minute detail
the archive has every perp trade (aggTrades) and 1-second spot candles. This saves
the perp trades inside [--from, --to] for one UTC day.

Usage:
    python 0_collect_data/fetch_binance_ticks.py --from "2025-02-03 01:45" --to "2025-02-03 02:35"
"""

import argparse
import io
import os
import zipfile

import pandas as pd
import requests

URL = "https://data.binance.vision/data/futures/um/daily/aggTrades/ETHUSDT/ETHUSDT-aggTrades-{day}.zip"
OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "binance")
COLS = ["agg_trade_id", "price", "quantity", "first_trade_id", "last_trade_id", "transact_time", "is_buyer_maker"]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from", dest="start", required=True, help="UTC start, e.g. '2025-02-03 01:45'")
    parser.add_argument("--to", dest="end", required=True, help="UTC end, same day")
    args = parser.parse_args()
    start, end = pd.Timestamp(args.start, tz="UTC"), pd.Timestamp(args.end, tz="UTC")
    day = start.strftime("%Y-%m-%d")

    resp = requests.get(URL.format(day=day), timeout=600)
    resp.raise_for_status()
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        raw = zf.read(zf.namelist()[0])
    first = raw[:40].decode(errors="ignore")
    df = pd.read_csv(io.BytesIO(raw), header=0 if first.startswith("agg_trade_id") else None,
                     names=None if first.startswith("agg_trade_id") else COLS, usecols=["price", "quantity", "transact_time"])
    df["time"] = pd.to_datetime(df["transact_time"], unit="ms", utc=True)
    df = df[(df.time >= start) & (df.time <= end)].sort_values("transact_time")

    os.makedirs(OUT_DIR, exist_ok=True)
    out = os.path.join(OUT_DIR, f"ethusdt_perp_trades_{start:%Y%m%d_%H%M}_{end:%H%M}.csv")
    df[["transact_time", "time", "price", "quantity"]].to_csv(out, index=False)
    print(f"Wrote {len(df):,} trades {df.time.min()} -> {df.time.max()} to {out}")


if __name__ == "__main__":
    main()
