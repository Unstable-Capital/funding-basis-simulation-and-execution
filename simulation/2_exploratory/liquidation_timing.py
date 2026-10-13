"""When do Morpho liquidations happen relative to oracle price updates?

1. Timing: for every liquidation in each market (Oct 2024 onward), how many blocks
   after that market's oracle last changed price did it land? 0 means the
   liquidation was in the same block as the oracle update (MEV back-run).
2. Event check: around one block range (default: the 3 Feb 2025 crash), read every
   borrower's position at every block and flag positions that were liquidatable
   (debt > collateral x oracle price x LLTV): how long did each stay liquidatable?

Needs an archive Ethereum RPC (RPC_URL_MAINNET, default local reth).

Usage:
    python 2_exploratory/liquidation_timing.py
"""

import argparse
import json
import os
import time
import urllib.request

import pandas as pd

RPC = os.environ.get("RPC_URL_MAINNET", "http://127.0.0.1:8545")
OUT = os.path.join(os.path.dirname(__file__), "..", "output")
MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"
MORPHO_DEPLOY_BLOCK = 18883124

SEL_PARAMS, SEL_POSITION, SEL_MARKET, SEL_PRICE = "0x2c3c9157", "0x93c52062", "0x5c60e39a", "0xa035b1fe"
T_BORROW = "0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43"
T_SUPPLY_COLLATERAL = "0xa3b9472a1399e17e123f3c2e6586c23e504184d504de59cdaa2b375e880c6184"
T_LIQUIDATE = "0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41"

MARKETS = {
    "wstETH/USDT": "0xe7e9694b754c4d4f7e21faf7223f6fa71abaeb10296a4c43a54a7977149687d2",
    "wstETH/USDC": "0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc",
    "WBTC/USDC": "0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49",
    "WBTC/USDT": "0xa921ef34e2fc7a27ccc50ae7e4b154e16c9799d3387076c421423ef52ac4df99",
    "cbBTC/USDC": "0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64",
}

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}) if "127.0.0.1" in RPC or "localhost" in RPC
                                      else urllib.request.ProxyHandler())


def batch(calls, size=1000):
    out = []
    for i in range(0, len(calls), size):
        body = [{"jsonrpc": "2.0", "id": j, "method": m, "params": p} for j, (m, p) in enumerate(calls[i:i + size])]
        for attempt in range(5):
            try:
                resp = json.load(_opener.open(urllib.request.Request(RPC, json.dumps(body).encode(), {"content-type": "application/json"}), timeout=300))
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(2 ** attempt)
        by_id = {r["id"]: r.get("result") for r in resp}
        out.extend(by_id.get(j) for j in range(len(body)))
    return out


def call(to, data, block):
    return ("eth_call", [{"to": to, "data": data}, hex(block)])


def words(h):
    h = h[2:]
    return [int(h[64 * i:64 * (i + 1)], 16) for i in range(len(h) // 64)]


def logs(topics, start, end, step=500_000):
    out = []
    for b in range(start, end + 1, step):
        out += batch([("eth_getLogs", [{"address": MORPHO, "fromBlock": hex(b), "toBlock": hex(min(b + step - 1, end)), "topics": topics}])])[0]
    return out


def market_params(mid, block):
    w = words(batch([call(MORPHO, SEL_PARAMS + mid[2:], block)])[0])
    return {"oracle": "0x" + hex(w[2])[2:].rjust(40, "0"), "lltv": w[4] / 1e18}


def prices(oracle, blocks):
    return [int(r, 16) if r and r != "0x" else None for r in batch([call(oracle, SEL_PRICE, b) for b in blocks])]


def liquidation_timing(name, mid, start, head, lookback=300):
    """Blocks between each liquidation and the oracle's last price change before it."""
    params = market_params(mid, head)
    rows = []
    for log in logs([T_LIQUIDATE, mid], start, head):
        blk = int(log["blockNumber"], 16)
        back = list(range(blk, blk - lookback - 1, -1))
        px = prices(params["oracle"], back)
        after = next((k for k in range(len(px) - 1) if px[k] != px[k + 1]), None)
        w = words(log["data"])
        rows.append({"market": name, "block": blk, "tx_index": int(log["transactionIndex"], 16),
                     "blocks_after_oracle_change": after, "oracle_step_pct": (px[after] / px[after + 1] - 1) * 100 if after is not None else None,
                     "repaid_assets_raw": w[0], "bad_debt_raw": w[3]})
    return rows


def event_check(name, mid, lo, hi):
    """Per block in [lo, hi]: positions whose debt exceeded collateral x price x LLTV."""
    params = market_params(mid, hi)
    borrowers = {"0x" + log["topics"][2][-40:] for log in logs([T_BORROW, mid], MORPHO_DEPLOY_BLOCK, hi)}
    borrowers |= {"0x" + log["topics"][3][-40:] for log in logs([T_SUPPLY_COLLATERAL, mid], MORPHO_DEPLOY_BLOCK, hi)}
    borrowers = sorted(borrowers)
    liq_blocks = {}
    for log in logs([T_LIQUIDATE, mid], lo, hi):
        liq_blocks.setdefault("0x" + log["topics"][3][-40:], []).append(int(log["blockNumber"], 16))

    blocks = list(range(lo, hi + 1))
    px = prices(params["oracle"], blocks)
    mk = [words(r) for r in batch([call(MORPHO, SEL_MARKET + mid[2:], b) for b in blocks])]
    calls = [call(MORPHO, SEL_POSITION + mid[2:] + u[2:].rjust(64, "0"), b) for b in blocks for u in borrowers]
    pos = batch(calls)

    rows, n = [], len(borrowers)
    for bi, b in enumerate(blocks):
        tba, tbs = mk[bi][2], mk[bi][3]
        for ui, u in enumerate(borrowers):
            w = words(pos[bi * n + ui])
            shares, coll = w[1], w[2]
            if not shares or not px[bi]:
                continue
            debt = -(-shares * (tba + 1) // (tbs + 10 ** 6))  # Morpho rounds borrow assets up
            max_debt = coll * px[bi] // 10 ** 36 * params["lltv"]
            rows.append({"market": name, "block": b, "borrower": u, "debt_raw": debt, "max_debt_raw": max_debt,
                         "ltv_over_lltv": debt / max_debt if max_debt else float("inf"), "liquidatable": debt > max_debt})
    df = pd.DataFrame(rows)
    price_change_blocks = [b for i, b in enumerate(blocks[1:], 1) if px[i] != px[i - 1]]
    return df, liq_blocks, len(borrowers), price_change_blocks, params


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from-block", type=int, default=20_945_812, help="timing analysis start (default Oct 12 2024)")
    parser.add_argument("--event", default="21762800:21763100", help="block range for the liquidatable-position check")
    args = parser.parse_args()
    head = int(batch([("eth_blockNumber", [])])[0], 16)
    lo, hi = map(int, args.event.split(":"))
    os.makedirs(OUT, exist_ok=True)

    timing, event_rows = [], []
    for name, mid in MARKETS.items():
        t = liquidation_timing(name, mid, args.from_block, head)
        timing += t
        df, liq_blocks, n, changes, params = event_check(name, mid, lo, hi)
        event_rows.append(df)
        bad = df[df.liquidatable] if len(df) else df
        print(f"\n== {name}: LLTV {params['lltv']:.3f}, {n} borrowers ever, oracle changed in blocks {changes}")
        print(f"   liquidations {args.from_block}..head: {len(t)}; in event range: {sum(len(v) for v in liq_blocks.values())} at {sorted(b for v in liq_blocks.values() for b in v)}")
        if len(df):
            print(f"   highest debt / max debt in event range: {df.ltv_over_lltv.max():.3f} (block {int(df.loc[df.ltv_over_lltv.idxmax(), 'block'])})")
        for u, g in (bad.groupby("borrower") if len(bad) else []):
            print(f"   liquidatable {u[:10]}: blocks {g.block.min()}..{g.block.max()} ({len(g)} blocks), liquidated at {liq_blocks.get(u, 'never in range')}")

    timing = pd.DataFrame(timing)
    timing.to_csv(os.path.join(OUT, "liquidation_timing.csv"), index=False)
    pd.concat(event_rows).to_csv(os.path.join(OUT, "liquidation_event_positions.csv"), index=False)
    print("\nBlocks between oracle price change and liquidation (all markets, Oct 2024 onward):")
    s = timing.blocks_after_oracle_change
    print(f"  {len(timing)} liquidations; same block {(s == 0).mean() * 100:.1f}%, within 1 block {(s <= 1).mean() * 100:.1f}%, "
          f"within 5 {(s <= 5).mean() * 100:.1f}%, later {(s > 5).mean() * 100:.1f}%")
    print(timing.groupby("market").blocks_after_oracle_change.agg(count="size", same_block=lambda x: f"{(x == 0).mean() * 100:.0f}%",
                                                                   median="median", max="max").to_string())


if __name__ == "__main__":
    main()
