"""Fetch 1-minute mark-price candles (proxy for Hyperliquid's liquidation price), ETH by default.

Hyperliquid liquidates on its mark price, but its API only serves the most recent
5000 candles (trade prices, ~3.5 days at 1m) and mark-price history is only in a
requester-pays S3 archive. As a 2-year proxy we use Binance ETHUSDT perpetual
1m mark-price klines (data.binance.vision), and also save Hyperliquid's own recent
1m ETH candles so the proxy can be checked against it.

Usage:
    python 0_collect_data/fetch_eth_mark_1m.py --start 2024-10 --end 2026-10-12
    python 0_collect_data/fetch_eth_mark_1m.py --coin BTC --start 2024-01 --end 2026-10-12
"""

import argparse
import io
import os
import time
import zipfile

import pandas as pd
import requests

BASE = "https://data.binance.vision/data/futures/um"
COLS = ["open_time", "open", "high", "low", "close", "volume", "close_time",
        "quote_volume", "count", "taker_buy_volume", "taker_buy_quote_volume", "ignore"]
DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")


def read_zip(url):
    resp = requests.get(url, timeout=120)
    if resp.status_code == 404:
        return None
    resp.raise_for_status()
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        raw = zf.read(zf.namelist()[0]).decode()
    first = raw.split("\n", 1)[0]
    header = 0 if first.startswith("open_time") else None
    df = pd.read_csv(io.StringIO(raw), header=header, names=None if header == 0 else COLS)
    return df[["open_time", "open", "high", "low", "close"]]


def fetch_binance_mark(start_month, end_day, symbol="ETHUSDT"):
    frames = []
    months = pd.period_range(start_month, end_day.to_period("M"), freq="M")
    for m in months:
        url = f"{BASE}/monthly/markPriceKlines/{symbol}/1m/{symbol}-1m-{m}.zip"
        df = read_zip(url)
        if df is None:  # current month: monthly file not published yet, use daily files
            days = pd.date_range(m.start_time, min(m.end_time, end_day), freq="D")
            for d in days:
                daily = read_zip(f"{BASE}/daily/markPriceKlines/{symbol}/1m/{symbol}-1m-{d:%Y-%m-%d}.zip")
                if daily is not None:
                    frames.append(daily)
            print(f"  {m}: daily files")
            continue
        frames.append(df)
        print(f"  {m}: {len(df)} rows")
    df = pd.concat(frames)
    df["time"] = pd.to_datetime(df["open_time"], unit="ms", utc=True)
    df = df.drop_duplicates("open_time").sort_values("open_time")
    return df[["time", "open", "high", "low", "close"]]


def fetch_hl_candles(coin="ETH"):
    end = int(time.time() * 1000)
    start = end - 5000 * 60_000
    rows = []
    while start < end:
        resp = requests.post("https://api.hyperliquid.xyz/info", timeout=60, json={
            "type": "candleSnapshot",
            "req": {"coin": coin, "interval": "1m", "startTime": start, "endTime": end}})
        resp.raise_for_status()
        page = resp.json()
        if not page:
            break
        rows.extend(page)
        start = page[-1]["t"] + 60_000
        if len(page) < 500:
            break
        time.sleep(0.2)
    df = pd.DataFrame(rows).drop_duplicates("t")
    df["time"] = pd.to_datetime(df["t"], unit="ms", utc=True)
    for c in ("o", "h", "l", "c"):
        df[c] = df[c].astype(float)
    return df.rename(columns={"o": "open", "h": "high", "l": "low", "c": "close"})[["time", "open", "high", "low", "close"]]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--start", default="2024-10", help="first month, YYYY-MM")
    parser.add_argument("--end", default=pd.Timestamp.utcnow().strftime("%Y-%m-%d"), help="last day, YYYY-MM-DD")
    parser.add_argument("--coin", default="ETH", help="Hyperliquid coin; the Binance symbol is <coin>USDT")
    args = parser.parse_args()
    symbol = f"{args.coin}USDT"

    out_dir = os.path.join(DATA_DIR, "binance")
    os.makedirs(out_dir, exist_ok=True)
    mark = fetch_binance_mark(args.start, pd.Timestamp(args.end), symbol)
    path = os.path.join(out_dir, f"{symbol.lower()}_mark_1m.csv")
    mark.to_csv(path, index=False)
    print(f"Binance mark: {len(mark)} rows {mark.time.min()} -> {mark.time.max()} -> {path}")

    hl = fetch_hl_candles(args.coin)
    hl_path = os.path.join(DATA_DIR, "hyperliquid", f"{args.coin.lower()}_candles_1m.csv")
    os.makedirs(os.path.dirname(hl_path), exist_ok=True)
    hl.to_csv(hl_path, index=False)
    print(f"Hyperliquid 1m: {len(hl)} rows {hl.time.min()} -> {hl.time.max()} -> {hl_path}")


if __name__ == "__main__":
    main()
