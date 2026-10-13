"""Per-block base fee and timestamp, plus Lido's daily wstETH->stETH rate.

Aligned to the block range of data/morpho/oracle_wsteth_usdt_blocks.npz so the
rebalancing simulation can step block by block:
  - base fee (gwei) for every block, from eth_feeHistory (1024 blocks per call)
  - timestamp for every block, interpolated from headers sampled every 600 blocks
    (exact at samples; missed slots make the error at most a few seconds)
  - wstETH.stEthPerToken() once per day (ETH exposure of the wstETH collateral)

Usage:
    python 0_collect_data/fetch_block_meta.py
"""

import json
import os
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np

RPC = os.environ.get("RPC_URL_MAINNET", "http://127.0.0.1:8545")
DATA = os.path.join(os.path.dirname(__file__), "..", "data")
WSTETH = "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0"
SEL_STETH_PER_TOKEN = "0x035faf82"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}) if "127.0.0.1" in RPC or "localhost" in RPC
                                      else urllib.request.ProxyHandler())


def rpc_batch(calls):
    body = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]
    for attempt in range(5):
        try:
            resp = json.load(_opener.open(urllib.request.Request(RPC, json.dumps(body).encode(), {"content-type": "application/json"}), timeout=300))
            break
        except Exception:
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)
    by_id = {r["id"]: r.get("result") for r in resp}
    return [by_id.get(i) for i in range(len(calls))]


def main():
    z = np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))
    start, n = int(z["start_block"]), len(z["price"])
    end = start + n - 1

    # Base fee: eth_feeHistory returns baseFeePerGas for blockCount blocks (+1 next).
    chunks = list(range(start, end + 1, 1024))
    def fee_chunk(b0):
        cnt = min(1024, end - b0 + 1)
        r = rpc_batch([("eth_feeHistory", [hex(cnt), hex(b0 + cnt - 1), []])])[0]
        return int(r["oldestBlock"], 16), [int(x, 16) / 1e9 for x in r["baseFeePerGas"][:cnt]]
    base_fee = np.zeros(n, dtype=np.float32)
    with ThreadPoolExecutor(16) as ex:
        for oldest, fees in ex.map(fee_chunk, chunks):
            base_fee[oldest - start: oldest - start + len(fees)] = fees
    print(f"base fee: {n:,} blocks, median {np.median(base_fee):.2f} gwei, max {base_fee.max():.0f} gwei")

    # Timestamps: sample every 600 blocks, interpolate.
    sample = list(range(start, end + 1, 600)) + [end]
    res = []
    for i in range(0, len(sample), 1000):
        res += rpc_batch([("eth_getBlockByNumber", [hex(b), False]) for b in sample[i:i + 1000]])
    ts_s = np.array([int(r["timestamp"], 16) for r in res], dtype=np.float64)
    timestamps = np.interp(np.arange(start, end + 1), np.array(sample, dtype=np.float64), ts_s).round().astype(np.int64)

    # Lido rate once per day (block nearest each UTC midnight).
    day0 = timestamps[0] // 86400 * 86400 + 86400
    days = np.arange(day0, timestamps[-1], 86400)
    day_blocks = start + np.searchsorted(timestamps, days)
    rates = rpc_batch([("eth_call", [{"to": WSTETH, "data": SEL_STETH_PER_TOKEN}, hex(int(b))]) for b in day_blocks])
    lido = np.array([int(r, 16) / 1e18 for r in rates])
    print(f"Lido stEthPerToken: {len(lido)} days, {lido[0]:.5f} -> {lido[-1]:.5f}")

    out = os.path.join(DATA, "morpho", "block_meta.npz")
    np.savez_compressed(out, start_block=start, base_fee_gwei=base_fee, timestamp=timestamps,
                        lido_day_ts=days, lido_steth_per_wsteth=lido)
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
