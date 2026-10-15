"""Priority-fee (tip) percentiles for every block, from eth_feeHistory.

Aligned to the block range of data/morpho/oracle_wsteth_usdt_blocks.npz. Each block's
10/25/50/75/90th percentile tip (gas-weighted, in gwei) is what the simulation uses to
price the tip a bot would pay. Needs an Ethereum RPC (RPC_URL_MAINNET, default local reth).

Usage:
    python 0_collect_data/fetch_block_tips.py
"""

import json
import os
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np

RPC = os.environ.get("RPC_URL_MAINNET", "http://127.0.0.1:8545")
DATA = os.path.join(os.path.dirname(__file__), "..", "data", "morpho")
PERCENTILES = [10, 25, 50, 75, 90]
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}) if "127.0.0.1" in RPC or "localhost" in RPC
                                      else urllib.request.ProxyHandler())


def rpc(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    for attempt in range(5):
        try:
            out = json.load(_opener.open(urllib.request.Request(RPC, body, {"content-type": "application/json"}), timeout=300))
            return out["result"]
        except Exception:
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)


def main():
    z = np.load(os.path.join(DATA, "oracle_wsteth_usdt_blocks.npz"))
    start, n = int(z["start_block"]), len(z["price"])
    end = start + n - 1

    def chunk(b0):
        cnt = min(1024, end - b0 + 1)
        r = rpc("eth_feeHistory", [hex(cnt), hex(b0 + cnt - 1), PERCENTILES])
        rows = np.array([[int(x, 16) / 1e9 for x in row] for row in r["reward"]], dtype=np.float32)
        return int(r["oldestBlock"], 16), rows

    tips = np.zeros((n, len(PERCENTILES)), dtype=np.float32)
    t0 = time.time()
    with ThreadPoolExecutor(16) as ex:
        for k, (oldest, rows) in enumerate(ex.map(chunk, range(start, end + 1, 1024))):
            tips[oldest - start: oldest - start + len(rows)] = rows
            if k % 1000 == 0:
                print(f"  {k * 1024:>9,} / {n:,} blocks, {time.time() - t0:.0f}s")
    out = os.path.join(DATA, "block_tips.npz")
    np.savez_compressed(out, start_block=start, percentiles=np.array(PERCENTILES), tips_gwei=tips)
    print(f"Wrote {n:,} blocks of tip percentiles to {out} ({time.time() - t0:.0f}s)")


if __name__ == "__main__":
    main()
