"""Read the Morpho wstETH/USDT market oracle price at every block.

The oracle (MorphoChainlinkOracle 0x95DB…6992) prices wstETH in USDT as
    price = custom wstETH/ETH feed / Chainlink USDT/ETH
and liquidations use it, so this is the price the lending leg's LTV is measured
with. It is a step function: it only changes in blocks where an input feed updates.

Calls price() at every block from --start to the chain head (needs an archive RPC,
RPC_URL_MAINNET, default the local reth node; ~5 min for two years locally) and saves
the full per-block series as data/morpho/oracle_wsteth_usdt_blocks.npz
(start_block, start_timestamp, end_timestamp, price[]).

Other markets: pass --oracle, --scale (1e36 * 10^(loan decimals - collateral decimals)) and
--out; --start-block/--end-block pin the range (e.g. to the wstETH series' range so the
per-block gas data lines up).

Usage:
    python 0_collect_data/fetch_morpho_oracle_history.py --start 2024-10-12
    python 0_collect_data/fetch_morpho_oracle_history.py --oracle 0x008bF4B1cDA0cc9f0e882E0697f036667652E1ef \
        --scale 1e34 --out data/morpho/oracle_wbtc_usdt_blocks.npz --start-block 19122760 --end-block 26195364
"""

import argparse
import json
import os
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd

RPC = os.environ.get("RPC_URL_MAINNET", "http://127.0.0.1:8545")
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "morpho", "oracle_wsteth_usdt_blocks.npz")
ORACLE = "0x95DB30fAb9A3754e42423000DF27732CB2396992"
SEL_PRICE = "0xa035b1fe"
PRICE_SCALE = 1e24  # 1e36 * 10^(USDT decimals 6 - wstETH decimals 18)
BATCH = 1000
THREADS = 16

_local = "127.0.0.1" in RPC or "localhost" in RPC
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}) if _local else urllib.request.ProxyHandler())


def rpc(body):
    for attempt in range(6):
        try:
            req = urllib.request.Request(RPC, json.dumps(body).encode(), {"content-type": "application/json"})
            return json.load(_opener.open(req, timeout=180))
        except Exception:
            if attempt == 5:
                raise
            time.sleep(2 ** attempt)


def block_ts(n):
    return int(rpc({"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber", "params": [hex(n), False]})["result"]["timestamp"], 16)


def block_at(ts, lo, hi):
    """First block with timestamp >= ts (binary search)."""
    while lo < hi:
        mid = (lo + hi) // 2
        if block_ts(mid) < ts:
            lo = mid + 1
        else:
            hi = mid
    return lo


def prices(blocks, oracle=ORACLE, scale=PRICE_SCALE):
    body = [{"jsonrpc": "2.0", "id": i, "method": "eth_call",
             "params": [{"to": oracle, "data": SEL_PRICE}, hex(b)]} for i, b in enumerate(blocks)]
    res = {r["id"]: r.get("result") for r in rpc(body)}
    out = np.full(len(blocks), np.nan)
    for i in range(len(blocks)):
        r = res.get(i)
        if r and r != "0x":
            out[i] = int(r, 16) / scale
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--start", default="2024-10-12")
    parser.add_argument("--start-block", type=int, help="overrides --start")
    parser.add_argument("--end-block", type=int, help="default: chain head")
    parser.add_argument("--oracle", default=ORACLE)
    parser.add_argument("--scale", type=float, default=PRICE_SCALE)
    parser.add_argument("--out", default=OUT)
    args = parser.parse_args()

    head = args.end_block or int(rpc({"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []})["result"], 16)
    if args.start_block:
        start = args.start_block
    else:
        start_ts = int(pd.Timestamp(args.start, tz="UTC").timestamp())
        # ~7,200 blocks a day; search far enough back for the requested start
        days_back = (time.time() - start_ts) / 86400
        start = block_at(start_ts, max(1, head - int(days_back * 7_300) - 100_000), head)
    print(f"blocks {start} -> {head} ({head - start + 1:,} blocks)")

    chunks = [list(range(b, min(b + BATCH, head + 1))) for b in range(start, head + 1, BATCH)]
    t0 = time.time()
    with ThreadPoolExecutor(THREADS) as ex:
        parts = []
        for i, part in enumerate(ex.map(lambda c: prices(c, args.oracle, args.scale), chunks)):
            parts.append(part)
            if i % 500 == 0:
                print(f"  {i * BATCH:>9,} / {head - start + 1:,} blocks, {time.time() - t0:.0f}s")
    price = np.concatenate(parts)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    np.savez_compressed(args.out, start_block=start, start_timestamp=block_ts(start), end_timestamp=block_ts(head), price=price)
    changes = int((np.diff(price) != 0).sum())
    print(f"Wrote {len(price):,} block prices ({np.isnan(price).sum()} missing, {changes:,} changes) to {args.out}")


if __name__ == "__main__":
    main()
