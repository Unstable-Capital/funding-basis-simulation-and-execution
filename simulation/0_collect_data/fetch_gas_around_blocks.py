"""Gas prices per block around an event (e.g. a sharp oracle drop).

For each block in [first - pad, last + pad]: base fee and priority-fee percentiles
(10th/50th/90th, from eth_feeHistory, weighted by gas used), gas used ratio, and the
Morpho wstETH/USDT oracle price from the per-block series.

Usage:
    python 0_collect_data/fetch_gas_around_blocks.py --first 21762902 --last 21762905 --pad 100 --name feb3_2025
"""

import argparse
import json
import os
import urllib.request

import numpy as np
import pandas as pd

RPC = os.environ.get("RPC_URL_MAINNET", "http://127.0.0.1:8545")
DATA = os.path.join(os.path.dirname(__file__), "..", "data")
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}) if "127.0.0.1" in RPC or "localhost" in RPC
                                      else urllib.request.ProxyHandler())


def rpc(method, params):
    req = urllib.request.Request(RPC, json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                 {"content-type": "application/json"})
    out = json.load(_opener.open(req, timeout=120))
    if "error" in out:
        raise RuntimeError(out["error"])
    return out["result"]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--first", type=int, required=True, help="first block of the event")
    parser.add_argument("--last", type=int, required=True, help="last block of the event")
    parser.add_argument("--pad", type=int, default=100)
    parser.add_argument("--name", required=True)
    args = parser.parse_args()

    lo, hi = args.first - args.pad, args.last + args.pad
    fh = rpc("eth_feeHistory", [hex(hi - lo + 1), hex(hi), [10, 50, 90]])
    blocks = range(int(fh["oldestBlock"], 16), hi + 1)
    gwei = lambda h: int(h, 16) / 1e9  # noqa: E731
    df = pd.DataFrame({
        "block": list(blocks),
        "base_fee_gwei": [gwei(x) for x in fh["baseFeePerGas"][:len(blocks)]],
        "tip_p10_gwei": [gwei(r[0]) for r in fh["reward"]],
        "tip_p50_gwei": [gwei(r[1]) for r in fh["reward"]],
        "tip_p90_gwei": [gwei(r[2]) for r in fh["reward"]],
        "gas_used_ratio": fh["gasUsedRatio"],
    })
    df["timestamp"] = [pd.Timestamp(int(rpc("eth_getBlockByNumber", [hex(b), False])["timestamp"], 16), unit="s", tz="UTC") for b in df.block]

    z = np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))
    df["oracle_price"] = z["price"][df.block.to_numpy() - int(z["start_block"])]

    out = os.path.join(DATA, "gas", f"{args.name}.csv")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    df.to_csv(out, index=False)
    print(f"Wrote {len(df)} blocks {lo} -> {hi} to {out}")


if __name__ == "__main__":
    main()
