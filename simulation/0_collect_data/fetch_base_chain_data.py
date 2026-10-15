"""Base chain history for the Morpho cbBTC -> USDC market on Base (needs an archive RPC: Alchemy).

The Bitcoin simulation steps through Ethereum's 12-second blocks; Base makes a block every 2 seconds
exactly (timestamp = 1686789347 + 2 x block number), so each Ethereum step maps to a Base block.

  oracle   The market's Morpho oracle is Chainlink BTC/USD on Base alone. Every answer of the feed
           (AnswerUpdated logs of each phase's aggregator, used only while that phase was live) ->
           data/base/btc_usd_rounds.csv. The oracle price at a block is the latest answer at or
           before it (spot-checked against the oracle's price() at a few blocks). Since 26 Aug 2026
           (phase 3) the feed is Chainlink SVR: price() shows a new answer ~6 blocks after its log,
           but the liquidation-auction winner can act on it at once, so the log block is the
           conservative choice. Matches the per-block "earliest" series in
           data/base/oracle_cbbtc_usdc_base_blocks.npz (another session's fetch_base_data.py).
  gas      eth_feeHistory for every Base block: base fee and the 50/75/90th percentile priority fee,
           reduced to the maximum over each 6 Base blocks (one 12-second step) ->
           data/base/gas_12s.npz.
  l1fee    Base also charges an L1 data fee per transaction. Receipts of up to 6 Morpho
           transactions a day on the market give the fee actually paid, and their gas used ->
           data/base/morpho_tx_sample.csv.
  l1generic  Before the market existed: one block a day, all its receipts, median L1 fee per gas
           unit of transactions using 150k-600k gas (DeFi-sized) -> data/base/l1_fee_generic.csv.
           Scaled to Morpho's ratio where both exist (the simulation does this).

--gas-out names the gas file, so an earlier range can be fetched separately and joined
(--start must then be a multiple of 6 blocks before the existing file's start).

The API key is read from simulation/.env (ALCHEMY_API_KEY) and never printed.

Usage:
    python 0_collect_data/fetch_base_chain_data.py oracle gas l1fee --start 2024-09-04 --end 2026-10-13
    python 0_collect_data/fetch_base_chain_data.py oracle --start 2024-04-17      # the feed's whole life
    python 0_collect_data/fetch_base_chain_data.py gas --start-block 11250000 --end-block 19309325 --gas-out gas_12s_2024h1.npz
    python 0_collect_data/fetch_base_chain_data.py l1generic --start 2024-01-30 --end 2024-12-31
"""

import argparse
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
import requests

ROOT = os.path.join(os.path.dirname(__file__), "..")
OUT = os.path.join(ROOT, "data", "base")
BASE_GENESIS_TS = 1686789347
FEED_PROXY = "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F"  # Chainlink BTC/USD on Base
ORACLE = "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9"      # Morpho cbBTC/USDC oracle on Base
MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"
MARKET_ID = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836"
T_ANSWER = "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f"
T_MORPHO = {"borrow": "0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43",
            "repay": "0x52acb05cebbd3cd39715469f22afbf5a17496295ef3bc9bb5944056c63ccaa09",
            "supply_collateral": "0xa3b9472a1399e17e123f3c2e6586c23e504184d504de59cdaa2b375e880c6184",
            "withdraw_collateral": "0xe80ebd7cc9223d7382aab2e0d1d6155c65651f83d53c8b9b06901d167e321142"}


def rpc_url():
    env = dict(line.strip().split("=", 1) for line in open(os.path.join(ROOT, ".env")) if "=" in line)
    return f"https://base-mainnet.g.alchemy.com/v2/{env['ALCHEMY_API_KEY']}"


_session = requests.Session()


class RpcError(Exception):
    pass


def rpc(method, params, url=None):
    url = url or rpc_url()
    body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    for attempt in range(6):
        try:
            r = _session.post(url, json=body, timeout=120).json()
        except (requests.RequestException, ValueError) as e:  # message would contain the key: keep only the type
            if attempt == 5:
                raise RpcError(f"{method}: {type(e).__name__}") from None
            time.sleep(2 ** attempt)
            continue
        if "error" in r:
            msg = str(r["error"].get("message", ""))
            if "rate" in msg.lower() or r["error"].get("code") == 429:
                time.sleep(2 ** attempt)
                continue
            raise RpcError(f"{method}: {msg[:200]}")
        return r["result"]
    raise RpcError(f"{method}: rate limited")


def block_at(ts):
    return (int(ts) - BASE_GENESIS_TS) // 2


def logs(address, topics, lo, hi, url):
    """All logs in [lo, hi], splitting the range when the provider caps the result size."""
    try:
        return rpc("eth_getLogs", [{"address": address, "topics": topics, "fromBlock": hex(lo), "toBlock": hex(hi)}], url)
    except RpcError as e:
        if hi - lo < 10:
            raise
        if "10000" in str(e) or "range" in str(e).lower() or "limit" in str(e).lower() or "exceed" in str(e).lower():
            mid = (lo + hi) // 2
            return logs(address, topics, lo, mid, url) + logs(address, topics, mid + 1, hi, url)
        raise


def eth_call(to, data, block, url):
    return rpc("eth_call", [{"to": to, "data": data}, hex(block)], url)


def fetch_oracle(lo, hi, url):
    # which phase (aggregator) the proxy served at each block: binary search on phaseId() over history
    def phase_at(b):
        return int(eth_call(FEED_PROXY, "0x58303b10", b, url), 16)

    def first_block_with(p_id, a, b):
        while a < b:
            m = (a + b) // 2
            if phase_at(m) >= p_id:
                b = m
            else:
                a = m + 1
        return a
    p_lo, p_hi = phase_at(lo), phase_at(hi)
    starts = [(lo, p_lo)] + [(first_block_with(p_id, lo, hi), p_id) for p_id in range(p_lo + 1, p_hi + 1)]
    print(f"phases live in the window (block, phase): {starts}")
    phases = []
    for k, (b0, p_id) in enumerate(starts):
        agg = "0x" + eth_call(FEED_PROXY, "0xc1597304" + hex(p_id)[2:].zfill(64), hi, url)[-40:]  # phaseAggregators(id)
        phases.append((agg, b0, starts[k + 1][0] - 1 if k + 1 < len(starts) else hi))
    rows = []
    chunk = 400_000
    for p_i, (agg, a, b) in enumerate(phases):
        ranges = [(s, min(s + chunk - 1, b)) for s in range(a, b + 1, chunk)]
        with ThreadPoolExecutor(8) as ex:
            for part in ex.map(lambda r: logs(agg, [T_ANSWER], r[0], r[1], url), ranges):
                for l in part:
                    rows.append({"block": int(l["blockNumber"], 16), "answer": int(l["topics"][1], 16) / 1e8,
                                 "round_id": int(l["topics"][2], 16), "updated_at": int(l["data"], 16), "aggregator": agg})
        print(f"  phase {p_i + 1} {agg[:10]}: blocks {a}..{b}, {sum(1 for r in rows if r['aggregator'] == agg):,} answers")
    df = pd.DataFrame(rows).sort_values(["block", "round_id"]).drop_duplicates("block", keep="last")
    # the answer in force just before the window starts
    prev = int(eth_call(FEED_PROXY, "0x50d25bcd", lo, url), 16) / 1e8  # latestAnswer()
    df = pd.concat([pd.DataFrame([{"block": lo, "answer": prev, "round_id": 0, "updated_at": BASE_GENESIS_TS + 2 * lo, "aggregator": "start"}]), df])
    os.makedirs(OUT, exist_ok=True)
    df.to_csv(os.path.join(OUT, "btc_usd_rounds.csv"), index=False)
    # spot check against the Morpho oracle itself (price() is scaled by 1e36 x 10^(6 - 8))
    blocks = np.linspace(max(lo, int(df.block.iloc[1])), hi, 12).astype(int)
    for blk in blocks:
        res = eth_call(ORACLE, "0xa035b1fe", int(blk), url)
        if res == "0x":  # oracle not deployed yet
            continue
        o = int(res, 16) / 1e34
        rec = df.answer.to_numpy()[np.searchsorted(df.block.to_numpy(), blk, side="right") - 1]
        print(f"  check block {blk}: oracle {o:,.2f} vs reconstructed {rec:,.2f}")
    print(f"oracle: {len(df):,} answers -> {OUT}/btc_usd_rounds.csv")


def fetch_gas(lo, hi, url, out_name="gas_12s.npz"):
    n = hi - lo + 1
    steps = n // 6
    base = np.zeros(steps * 6, np.float32)
    tips = np.zeros((steps * 6, 3), np.float32)

    def chunk(b0):
        cnt = min(1024, lo + steps * 6 - b0)
        r = rpc("eth_feeHistory", [hex(cnt), hex(b0 + cnt - 1), [50, 75, 90]], url)
        old = int(r["oldestBlock"], 16)
        bf = np.array([int(x, 16) / 1e9 for x in r["baseFeePerGas"][:cnt]], np.float32)
        rw = np.array([[int(x, 16) / 1e9 for x in row] for row in r["reward"]], np.float32)
        return old - lo, bf, rw

    t0 = time.time()
    starts = list(range(lo, lo + steps * 6, 1024))
    with ThreadPoolExecutor(32) as ex:
        for k, (off, bf, rw) in enumerate(ex.map(chunk, starts)):
            base[off:off + len(bf)] = bf
            tips[off:off + len(rw)] = rw
            if k % 1000 == 0:
                print(f"  {k:,}/{len(starts):,} feeHistory calls, {time.time() - t0:.0f}s", flush=True)
    os.makedirs(OUT, exist_ok=True)
    np.savez_compressed(os.path.join(OUT, out_name), start_block=lo, step_blocks=6,
                        base_fee_gwei=base.reshape(steps, 6).max(1), tips_gwei=tips.reshape(steps, 6, 3).max(1),
                        tip_percentiles=np.array([50, 75, 90]))
    print(f"gas: {steps:,} 12-second steps from Base block {lo} -> {OUT}/{out_name} ({time.time() - t0:.0f}s)")


def fetch_l1fee(lo, hi, url, per_day=6):
    days = range(lo, hi, 43_200)  # 43,200 Base blocks a day

    def day(b0):
        ev = []
        for name, topic in T_MORPHO.items():
            # one hour of the day is plenty to find a few transactions
            for l in logs(MORPHO, [topic, MARKET_ID], b0, b0 + 1_800, url)[:per_day]:
                ev.append((name, l["transactionHash"]))
        out = []
        for name, h in ev[: per_day * 2]:
            rc = rpc("eth_getTransactionReceipt", [h], url)
            out.append({"block": int(rc["blockNumber"], 16), "kind": name, "gas_used": int(rc["gasUsed"], 16),
                        "effective_gas_price_gwei": int(rc["effectiveGasPrice"], 16) / 1e9,
                        "l1_fee_eth": int(rc.get("l1Fee", "0x0"), 16) / 1e18, "logs": len(rc["logs"])})
        return out

    rows = []
    with ThreadPoolExecutor(8) as ex:
        for part in ex.map(day, days):
            rows += part
    df = pd.DataFrame(rows)
    df["time"] = pd.to_datetime(BASE_GENESIS_TS + 2 * df.block, unit="s")
    df["l2_fee_eth"] = df.gas_used * df.effective_gas_price_gwei * 1e-9
    os.makedirs(OUT, exist_ok=True)
    df.to_csv(os.path.join(OUT, "morpho_tx_sample.csv"), index=False)
    print(f"l1fee: {len(df):,} receipts -> {OUT}/morpho_tx_sample.csv")
    print(df.groupby("kind")[["gas_used", "l1_fee_eth", "l2_fee_eth"]].median().to_string())


def fetch_l1generic(lo, hi, url):
    def day(b):
        rc = rpc("eth_getBlockReceipts", [hex(b)], url)
        per_gas = [int(r.get("l1Fee", "0x0"), 16) / int(r["gasUsed"], 16) for r in rc if 150_000 <= int(r["gasUsed"], 16) <= 600_000]
        return {"block": b, "day": (BASE_GENESIS_TS + 2 * b) // 86400, "txs": len(per_gas),
                "l1_gwei_per_gas": float(np.median(per_gas)) / 1e9 if per_gas else np.nan}  # wei per gas -> gwei
    blocks = list(range(lo + 25_200, hi, 43_200))  # 14:00 UTC each day
    with ThreadPoolExecutor(8) as ex:
        rows = list(ex.map(day, blocks))
    df = pd.DataFrame(rows)
    df.to_csv(os.path.join(OUT, "l1_fee_generic.csv"), index=False)
    print(f"l1generic: {len(df)} days -> {OUT}/l1_fee_generic.csv")
    print(df.set_index(pd.to_datetime(df.day * 86400, unit="s")).l1_gwei_per_gas.resample("MS").median().to_string())


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("what", nargs="+", choices=["oracle", "gas", "l1fee", "l1generic"])
    parser.add_argument("--start", default="2024-09-04")
    parser.add_argument("--end", default="2026-10-13")
    parser.add_argument("--start-block", type=int)
    parser.add_argument("--end-block", type=int)
    parser.add_argument("--gas-out", default="gas_12s.npz")
    args = parser.parse_args()
    url = rpc_url()
    lo = args.start_block or block_at(pd.Timestamp(args.start, tz="UTC").timestamp())
    hi = args.end_block or block_at(pd.Timestamp(args.end, tz="UTC").timestamp())
    print(f"Base blocks {lo:,} -> {hi:,}")
    for w in args.what:
        if w == "gas":
            fetch_gas(lo, hi, url, args.gas_out)
        else:
            {"oracle": fetch_oracle, "l1fee": fetch_l1fee, "l1generic": fetch_l1generic}[w](lo, hi, url)


if __name__ == "__main__":
    main()
