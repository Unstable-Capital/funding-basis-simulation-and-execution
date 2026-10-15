"""Block-by-block data for one crash window: Morpho oracle vs Binance, plus gas.

For every block in [first - pad, last + pad]:
  - Morpho wstETH/USDT oracle price (from the per-block series) and its inputs:
    Chainlink ETH/USD (from the USDT/ETH feed) and the custom wstETH/ETH feed
  - Lido stEthPerToken, to express Binance's ETH price in wstETH terms
  - Binance ETHUSDT perp: last trade before the block, lowest and highest trade since
    the previous block (from the public aggTrades archive)
  - base fee and 50th/90th percentile priority fee

Usage:
    python 0_collect_data/fetch_crash_window.py --first 20458948 --last 20458998 --pad 100 --name aug5_2024
"""

import argparse
import io
import json
import os
import urllib.request
import zipfile

import numpy as np
import pandas as pd
import requests

RPC = os.environ.get("RPC_URL_MAINNET", "http://127.0.0.1:8545")
DATA = os.path.join(os.path.dirname(__file__), "..", "data")
USDT_ETH_PROXY = "0xEe9F2375b4bdF6387aa8265dD4FB8F16512A1d46"
WSTETH_ETH_FEED = "0x4F67e4d9BD67eFa28236013288737D39AeF48e79"
WSTETH = "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0"
SEL_LATEST_ROUND_DATA, SEL_STETH_PER_TOKEN = "0xfeaf968c", "0x035faf82"
AGG_URL = "https://data.binance.vision/data/futures/um/daily/aggTrades/ETHUSDT/ETHUSDT-aggTrades-{day}.zip"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}) if "127.0.0.1" in RPC or "localhost" in RPC
                                      else urllib.request.ProxyHandler())


def batch(calls):
    body = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]
    out = json.load(_opener.open(urllib.request.Request(RPC, json.dumps(body).encode(), {"content-type": "application/json"}), timeout=300))
    res = {r["id"]: r.get("result") for r in out}
    return [res.get(i) for i in range(len(calls))]


def call(to, data, block):
    return ("eth_call", [{"to": to, "data": data}, hex(block)])


def word(h, k):
    return int(h[2 + 64 * k: 2 + 64 * (k + 1)], 16)


def binance_trades(t0, t1):
    days = sorted({pd.Timestamp(t0, unit="s").strftime("%Y-%m-%d"), pd.Timestamp(t1, unit="s").strftime("%Y-%m-%d")})
    frames = []
    for day in days:
        resp = requests.get(AGG_URL.format(day=day), timeout=900)
        resp.raise_for_status()
        with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
            raw = zf.read(zf.namelist()[0])
        head = raw[:40].decode(errors="ignore").startswith("agg_trade_id")
        df = pd.read_csv(io.BytesIO(raw), header=0 if head else None,
                         names=None if head else ["agg_trade_id", "price", "quantity", "first_trade_id", "last_trade_id", "transact_time", "is_buyer_maker"],
                         usecols=["price", "transact_time"])
        frames.append(df[(df.transact_time >= (t0 - 60) * 1000) & (df.transact_time <= t1 * 1000)])
    return pd.concat(frames).sort_values("transact_time")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--first", type=int, required=True)
    parser.add_argument("--last", type=int, required=True)
    parser.add_argument("--pad", type=int, default=100)
    parser.add_argument("--name", required=True)
    args = parser.parse_args()
    lo, hi = args.first - args.pad, args.last + args.pad
    blocks = list(range(lo, hi + 1))

    hdr = batch([("eth_getBlockByNumber", [hex(b), False]) for b in blocks])
    ts = np.array([int(h["timestamp"], 16) for h in hdr])
    fh = batch([("eth_feeHistory", [hex(len(blocks)), hex(hi), [50, 90]])])[0]
    calls = []
    for b in blocks:
        calls += [call(USDT_ETH_PROXY, SEL_LATEST_ROUND_DATA, b), call(WSTETH_ETH_FEED, SEL_LATEST_ROUND_DATA, b),
                  call(WSTETH, SEL_STETH_PER_TOKEN, b)]
    res = batch(calls)

    z = np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))
    oracle = z["price"][np.array(blocks) - int(z["start_block"])]

    tr = binance_trades(int(ts[0]), int(ts[-1]))
    t_ms, px = tr.transact_time.to_numpy(), tr.price.to_numpy(float)
    last, low, high = [], [], []
    prev = (ts[0] - 12) * 1000
    for t in ts * 1000:
        k = np.searchsorted(t_ms, t, side="right") - 1
        last.append(px[k] if k >= 0 else np.nan)
        sel = px[(t_ms > prev) & (t_ms <= t)]
        low.append(sel.min() if len(sel) else np.nan)
        high.append(sel.max() if len(sel) else np.nan)
        prev = t

    df = pd.DataFrame({
        "block": blocks, "timestamp": pd.to_datetime(ts, unit="s").strftime("%Y-%m-%d %H:%M:%S"),
        "oracle_price": oracle,
        "chainlink_eth_usd": [1e18 / word(res[3 * i], 1) for i in range(len(blocks))],
        "wsteth_eth_feed": [word(res[3 * i + 1], 1) / 1e8 for i in range(len(blocks))],
        "lido_rate": [int(res[3 * i + 2], 16) / 1e18 for i in range(len(blocks))],
        "binance_last": last, "binance_low": low, "binance_high": high,
        "base_fee_gwei": [int(x, 16) / 1e9 for x in fh["baseFeePerGas"][:len(blocks)]],
        "tip_p50_gwei": [int(r[0], 16) / 1e9 for r in fh["reward"]],
        "tip_p90_gwei": [int(r[1], 16) / 1e9 for r in fh["reward"]],
    })
    # Binance ETH price in wstETH terms, comparable with the Morpho oracle (USDT per wstETH)
    for c in ("last", "low", "high"):
        df[f"binance_wsteth_{c}"] = df[f"binance_{c}"] * df["lido_rate"]
    out = os.path.join(DATA, "crashes", f"{args.name}.csv")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    df.round(4).to_csv(out, index=False)
    print(f"Wrote {len(df)} blocks {lo} -> {hi} ({df.timestamp.iloc[0]} -> {df.timestamp.iloc[-1]}), {len(tr):,} trades -> {out}")


if __name__ == "__main__":
    main()
