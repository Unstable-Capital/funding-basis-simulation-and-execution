"""Base chain data for the Morpho cbBTC -> USDC market (Base, LLTV 86%), from market creation.

Parts (run all, or name some):
  oracle  Morpho oracle price at every block for cbBTC -> USDC and WETH -> USDC on Base. The
          oracles read Chainlink feeds only (BTC/USD; ETH/USD / USDC/USD), so the price is a
          step function of them. Rebuilt from each feed aggregator's AnswerUpdated logs, with
          the aggregator switch blocks found by binary search on the proxy's phaseId(), then
          checked against the oracle's own price() at sample blocks. Chainlink SVR aggregators
          (since Aug 2026) show a new round only some blocks after it is transmitted, unless an
          auctioned liquidator uses it first: price = what price() returns, price_earliest =
          from the transmission block (conservative for liquidation).
          -> data/base/oracle_rounds_<market>.csv, oracle_<market>_blocks.npz
  gas     base fee and 50/75/90th percentile priority fee of every block (eth_feeHistory)
          -> data/base/block_gas.npz, block_gas_hourly.csv
  txs     every Morpho event in the market (eth_getLogs), receipts for a sample of
          transactions (gas used, gas price, L1 data fee) and all liquidations
          -> data/base/morpho_events.csv, morpho_tx_costs.csv, liquidations.csv
  quotes  KyberSwap USDC -> token -> USDC round trips on Base by size (cbBTC, WETH, wstETH);
          one-way cost = half the round-trip loss (same method as the Ethereum curves)
          -> data/base/swap_quotes.csv (appended, one snapshot per run)

Base makes a block exactly every 2 s, so block = genesis + (timestamp - genesis time) / 2.
Needs a Base RPC that serves eth_getLogs and historical state (BASE_RPC_URL, e.g. Alchemy;
public endpoints refuse log queries).

Usage:
    python 0_collect_data/fetch_base_data.py                 # all parts
    python 0_collect_data/fetch_base_data.py oracle gas
"""

import argparse
import http.client
import json
import os
import random
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd

RPC = os.environ.get("BASE_RPC_URL", "https://mainnet.base.org")
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "base")
HEADERS = {"content-type": "application/json", "user-agent": "Mozilla/5.0"}
THREADS = 8
GAS_THREADS = 32                # eth_feeHistory over 1024 blocks is slow per call but scales with parallel calls

MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"
MARKET_ID = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836"
MARKET_START_BLOCK = 19_326_981      # market created 2024-09-04 09:48 UTC
# Morpho markets whose oracle is rebuilt (MorphoChainlinkOracleV2: SCALE_FACTOR x base feeds / quote feeds)
ORACLE_MARKETS = {
    "cbbtc_usdc_base": dict(oracle="0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9", start_block=MARKET_START_BLOCK, coll_dec=8, loan_dec=6),
    "weth_usdc_base": dict(oracle="0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4", start_block=15_504_029, coll_dec=18, loan_dec=6),
}
ORACLE_GETTERS = {"BASE_FEED_1": "0xf50a4718", "BASE_FEED_2": "0xdc53858c", "QUOTE_FEED_1": "0x56095e11",
                  "QUOTE_FEED_2": "0xacfbd39e", "BASE_VAULT": "0xeaa2d7b4", "QUOTE_VAULT": "0x2e6f20a6"}
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"
WETH = "0x4200000000000000000000000000000000000006"
WSTETH = "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452"
QUOTE_TOKENS = {"cbBTC": (CBBTC, 8), "WETH": (WETH, 18), "wstETH": (WSTETH, 18)}

SEL = {"price": "0xa035b1fe", "phaseId": "0x58303b10", "phaseAggregators": "0xc1597304", "SCALE_FACTOR": "0xce4b5bbe",
       "description": "0x7284e416", "latestRoundData": "0xfeaf968c"}
LAG_SAMPLE, LAG_MAX = 12, 10   # rounds sampled per aggregator to measure the visibility delay; blocks searched
TOPIC_ANSWER_UPDATED = "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f"
MORPHO_EVENTS = {
    "0xa3b9472a1399e17e123f3c2e6586c23e504184d504de59cdaa2b375e880c6184": "SupplyCollateral",
    "0xe80ebd7cc9223d7382aab2e0d1d6155c65651f83d53c8b9b06901d167e321142": "WithdrawCollateral",
    "0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43": "Borrow",
    "0x52acb05cebbd3cd39715469f22afbf5a17496295ef3bc9bb5944056c63ccaa09": "Repay",
    "0xedf8870433c83823eb071d3df1caa8d008f12f6440918c20d75a3602cda30fe0": "Supply",
    "0xa56fc0ad5702ec05ce63666221f796fb62437c32db1aa1aa075fc6484cf58fbf": "Withdraw",
    "0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41": "Liquidate",
    "0x9d9bd501d0657d7dfe415f779a620a62b78bc508ddc0891fbbd8b7ac0f8fce87": "AccrueInterest",
}
TIP_PERCENTILES = [50, 75, 90]
RECEIPTS_PER_MONTH_TYPE = 40
KYBER = "https://aggregator-api.kyberswap.com/base/api/v1/routes"
QUOTE_SIZES = [1e4, 1e5, 2.5e5, 5e5, 1e6, 2.5e6]


def rpc(method, params, retries=8):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    for attempt in range(retries):
        try:
            out = json.load(urllib.request.urlopen(urllib.request.Request(RPC, body, HEADERS), timeout=120))
            if "error" in out:
                raise RuntimeError(out["error"].get("message", str(out["error"]))[:200])
            return out["result"]
        except urllib.error.HTTPError as e:
            msg = e.read()[:300].decode(errors="ignore")
            if e.code == 400 and "Log response size exceeded" in msg:
                raise RuntimeError("too many logs")
            if attempt == retries - 1:
                raise RuntimeError(f"HTTP {e.code}: {msg[:120]}")
        except (urllib.error.URLError, http.client.HTTPException, OSError):
            # includes responses cut off mid-transfer (IncompleteRead), common with large log responses
            if attempt == retries - 1:
                raise
        time.sleep(min(2 ** attempt, 30) + random.random())


def call(to, data, block="latest"):
    return rpc("eth_call", [{"to": to, "data": data}, block if isinstance(block, str) else hex(block)])


def head_block():
    return int(rpc("eth_blockNumber", []), 16)


def block_time(n):
    return int(rpc("eth_getBlockByNumber", [hex(n), False])["timestamp"], 16)


def logs(address, topics, start, end, span=200_000, max_span=2_000_000):
    """All logs in [start, end]. The block span halves whenever a request fails (too many logs, or a
    large response cut off in transit) and grows again after successes."""
    out, b = [], start
    while b <= end:
        e = min(b + span - 1, end)
        try:
            out += rpc("eth_getLogs", [{"address": address, "fromBlock": hex(b), "toBlock": hex(e), "topics": topics}], retries=3)
            b = e + 1
            span = min(span * 2, max_span)
        except Exception:
            if span <= 50:
                raise
            span //= 2
    return out


def logs_parallel(address, topics, start, end, chunk=2_000_000, span=200_000, max_span=2_000_000):
    parts = [(b, min(b + chunk - 1, end)) for b in range(start, end + 1, chunk)]
    with ThreadPoolExecutor(THREADS) as ex:
        res = list(ex.map(lambda p: logs(address, topics, p[0], p[1], span, max_span), parts))
    return [x for part in res for x in part]


# ---------------------------------------------------------------- oracle

def phase_at(proxy, block):
    return int(call(proxy, SEL["phaseId"], block), 16)


def visibility_lag(proxy, rounds):
    """Blocks between a round's AnswerUpdated and the proxy returning it from latestRoundData().

    Chainlink SVR aggregators (on Base since Aug 2026) hold a new round back for a few blocks so an
    auctioned liquidator can use it first; older aggregators show it in the same block."""
    sample = rounds.drop_duplicates("block", keep="last")
    sample = sample[sample.block > sample.active_from + LAG_MAX].sample(min(LAG_SAMPLE, len(sample)), random_state=1)

    def lag(row):
        for d in range(LAG_MAX + 1):
            ans = int(call(proxy, SEL["latestRoundData"], int(row.block) + d)[2 + 64: 2 + 128], 16)
            if ans == row.answer:
                return d
        return LAG_MAX + 1
    with ThreadPoolExecutor(THREADS) as ex:
        lags = list(ex.map(lag, [r for _, r in sample.iterrows()]))
    return int(np.median(lags)), lags


def feed_answers(proxy, start, end):
    """Raw answer of a Chainlink proxy at every block in [start, end] and its rounds.

    The proxy reads one aggregator per phase; the switch blocks are found by binary search on the
    proxy's phaseId() in historical state (the proxies here emit no AggregatorConfirmed logs).
    Within each phase, the answer at a block is the latest AnswerUpdated of that phase's aggregator:
      earliest: from the block of the AnswerUpdated (what an SVR auction winner can act on)
      public:   from that block + the aggregator's measured visibility delay (what price() returns)"""
    p0, p1 = phase_at(proxy, start), phase_at(proxy, end)
    windows = [(start, p0)]
    for p in range(p0 + 1, p1 + 1):
        lo, hi = windows[-1][0], end           # first block with phaseId >= p
        while lo < hi:
            mid = (lo + hi) // 2
            if phase_at(proxy, mid) >= p:
                hi = mid
            else:
                lo = mid + 1
        windows.append((lo, p))
    out = np.full(end - start + 1, np.nan)
    pub = np.full(end - start + 1, np.nan)
    rounds = []
    for k, (w0, p) in enumerate(windows):
        w1 = windows[k + 1][0] - 1 if k + 1 < len(windows) else end
        agg = "0x" + call(proxy, SEL["phaseAggregators"] + hex(p)[2:].rjust(64, "0"))[-40:]
        # reach back far enough to have the answer standing at w0 (some feeds update once a day)
        back = 3 * 43_200
        while True:
            lg = logs_parallel(agg, [TOPIC_ANSWER_UPDATED], max(w0 - back, 0), w1)
            if any(int(l["blockNumber"], 16) <= w0 for l in lg) or w0 - back <= 0:
                break
            back *= 3
        r = pd.DataFrame({"block": [int(l["blockNumber"], 16) for l in lg], "log_index": [int(l["logIndex"], 16) for l in lg],
                          "round_id": [int(l["topics"][2], 16) for l in lg], "answer": [int(l["topics"][1], 16) for l in lg],
                          "updated_at": [int(l["data"], 16) for l in lg]}).sort_values(["block", "log_index"])
        r.insert(0, "phase", p)
        r.insert(1, "aggregator", agg.lower())
        r.insert(2, "active_from", w0)
        lag, lags = visibility_lag(proxy, r)
        r["visible_block"] = r.block + lag
        rounds.append(r)
        idx = np.arange(w0, w1 + 1)
        for arr, col in ((out, "block"), (pub, "visible_block")):
            last = r.drop_duplicates(col, keep="last")
            j = np.searchsorted(last[col].to_numpy(), idx, side="right") - 1
            arr[w0 - start: w1 - start + 1] = np.where(j >= 0, last.answer.to_numpy(float)[np.clip(j, 0, None)], np.nan)
        print(f"    phase {p} aggregator {agg} from block {w0:,}: {len(r):,} rounds, visibility delay {lag} blocks (sample {lags})")
    return out, pub, pd.concat(rounds, ignore_index=True)


def fetch_oracle(head, markets=None):
    for name, m in ORACLE_MARKETS.items():
        if markets and name not in markets:
            continue
        print(f"  {name}: oracle {m['oracle']}")
        feeds = {k: "0x" + call(m["oracle"], sel)[-40:] for k, sel in ORACLE_GETTERS.items()}
        assert int(feeds["BASE_VAULT"], 16) == 0 and int(feeds["QUOTE_VAULT"], 16) == 0, "vault conversion not handled"
        scale = int(call(m["oracle"], SEL["SCALE_FACTOR"]), 16)
        start = m["start_block"]
        price = np.full(head - start + 1, float(scale))
        price_pub = price.copy()
        all_rounds = []
        for k in ("BASE_FEED_1", "BASE_FEED_2", "QUOTE_FEED_1", "QUOTE_FEED_2"):
            if int(feeds[k], 16) == 0:
                continue
            desc = call(feeds[k], SEL["description"])
            desc = bytes.fromhex(desc[130:130 + 2 * int(desc[66:130], 16)]).decode()
            print(f"   {k} {feeds[k]} ({desc})")
            ans, ans_pub, rnd = feed_answers(feeds[k], start, head)
            rnd.insert(0, "feed", f"{k} {desc}")
            all_rounds.append(rnd)
            if k.startswith("BASE"):
                price, price_pub = price * ans, price_pub * ans_pub
            else:
                price, price_pub = price / ans, price_pub / ans_pub
        # USD (loan token) per collateral token
        price *= 10.0 ** (m["coll_dec"] - m["loan_dec"]) / 1e36
        price_pub *= 10.0 ** (m["coll_dec"] - m["loan_dec"]) / 1e36
        pd.concat(all_rounds, ignore_index=True).to_csv(os.path.join(OUT, f"oracle_rounds_{name}.csv"), index=False)

        # check against the oracle's own price() at random blocks, at and just before price changes,
        # and around every phase switch
        rng = np.random.default_rng(0)
        rounds = pd.concat(all_rounds)
        chg = rounds.block.to_numpy()
        chg = chg[chg > start]
        vis = rounds.visible_block.to_numpy()
        vis = vis[vis > start]
        chk = list(rng.integers(start, head, 300)) + list(rng.choice(chg, 100)) + [c - 1 for c in rng.choice(chg, 100)]
        chk += list(rng.choice(vis, 100)) + [v - 1 for v in rng.choice(vis, 100)]
        chk += [b + d for b in rounds.active_from.unique() if b > start for d in (-1, 0, 1)]
        with ThreadPoolExecutor(THREADS) as ex:
            real = np.array(list(ex.map(lambda b: int(call(m["oracle"], SEL["price"], int(b)), 16), chk)), dtype=float)
        real *= 10.0 ** (m["coll_dec"] - m["loan_dec"]) / 1e36
        diff = np.abs(np.array([price_pub[b - start] for b in chk]) / real - 1)
        print(f"   check public series vs oracle price() at {len(chk)} blocks: max relative diff {diff.max():.2e}, "
              f"mismatches {(diff > 1e-9).sum()}")
        if (diff > 1e-9).any():
            bad = [(int(b), price_pub[b - start], r) for b, r, d in zip(chk, real, diff) if d > 1e-9][:10]
            print("   first mismatches (block, rebuilt, oracle):", bad)
        # price: what Morpho's price() returns (public); price_earliest: the same rounds from the block they were
        # transmitted, which an SVR auction winner can already liquidate on (use it for liquidation checks)
        np.savez_compressed(os.path.join(OUT, f"oracle_{name}_blocks.npz"), start_block=start,
                            start_timestamp=block_time(start), block_seconds=2, price=price_pub, price_earliest=price)
        print(f"   wrote {len(price):,} block prices ({int((np.diff(price) != 0).sum()):,} changes, {int(np.isnan(price).sum())} missing)")


# ---------------------------------------------------------------- gas

def fetch_gas(head):
    n = head - MARKET_START_BLOCK + 1
    base = np.full(n, np.nan, dtype=np.float32)
    tips = np.full((n, len(TIP_PERCENTILES)), np.nan, dtype=np.float32)

    def chunk(b0):
        cnt = min(1024, head - b0 + 1)
        r = rpc("eth_feeHistory", [hex(cnt), hex(b0 + cnt - 1), TIP_PERCENTILES])
        old = int(r["oldestBlock"], 16)
        bf = np.array([int(x, 16) / 1e9 for x in r["baseFeePerGas"][:cnt]], dtype=np.float32)
        tp = np.array([[int(x, 16) / 1e9 for x in row] for row in r["reward"]], dtype=np.float32)
        return old, bf, tp

    t0 = time.time()
    starts = list(range(MARKET_START_BLOCK, head + 1, 1024))
    with ThreadPoolExecutor(GAS_THREADS) as ex:
        for k, (old, bf, tp) in enumerate(ex.map(chunk, starts)):
            i = old - MARKET_START_BLOCK
            base[i: i + len(bf)] = bf
            tips[i: i + len(tp)] = tp
            if k % 2000 == 0:
                print(f"  gas {k * 1024:>11,} / {n:,} blocks, {time.time() - t0:.0f}s", flush=True)
    t_start = block_time(MARKET_START_BLOCK)
    np.savez_compressed(os.path.join(OUT, "block_gas.npz"), start_block=MARKET_START_BLOCK, start_timestamp=t_start,
                        block_seconds=2, base_fee_gwei=base, percentiles=np.array(TIP_PERCENTILES), tips_gwei=tips)
    hour = (t_start + 2 * np.arange(n)) // 3600
    df = pd.DataFrame({"hour": hour, "base": base, **{f"tip{p}": tips[:, k] for k, p in enumerate(TIP_PERCENTILES)}})
    hourly = df.groupby("hour").agg(base_med=("base", "median"), base_max=("base", "max"), tip50_med=("tip50", "median"),
                                    tip75_med=("tip75", "median"), tip90_med=("tip90", "median"), tip90_max=("tip90", "max"))
    hourly.index = pd.to_datetime(hourly.index * 3600, unit="s", utc=True)
    hourly.round(6).to_csv(os.path.join(OUT, "block_gas_hourly.csv"), index_label="hour")
    print(f"wrote gas for {n:,} blocks ({int(np.isnan(base).sum())} missing) in {time.time() - t0:.0f}s")


# ---------------------------------------------------------------- Morpho transactions

def fetch_txs(head):
    t0 = time.time()
    lg = logs_parallel(MORPHO, [None, MARKET_ID], MARKET_START_BLOCK, head, chunk=500_000, span=10_000, max_span=40_000)
    ev = pd.DataFrame({"block": [int(l["blockNumber"], 16) for l in lg], "tx": [l["transactionHash"] for l in lg],
                       "log_index": [int(l["logIndex"], 16) for l in lg],
                       "event": [MORPHO_EVENTS.get(l["topics"][0], l["topics"][0]) for l in lg],
                       "data": [l["data"] for l in lg], "topics": [",".join(l["topics"][1:]) for l in lg]})
    ev = ev.sort_values(["block", "log_index"]).reset_index(drop=True)
    t_start = block_time(MARKET_START_BLOCK)
    ev["time"] = pd.to_datetime(t_start + 2 * (ev.block - MARKET_START_BLOCK), unit="s", utc=True)
    ev.drop(columns=["data", "topics"]).to_csv(os.path.join(OUT, "morpho_events.csv"), index=False)
    print(f"  {len(ev):,} Morpho events in the market ({time.time() - t0:.0f}s):", ev.event.value_counts().to_dict())

    # liquidations: repaid USDC, seized cbBTC, bad debt
    lq = ev[ev.event == "Liquidate"].copy()
    w = lambda h, k: int(h[2 + 64 * k: 2 + 64 * (k + 1)], 16)
    lq["borrower"] = ["0x" + t.split(",")[2][-40:] for t in lq.topics]
    lq["repaid_usdc"] = [w(d, 0) / 1e6 for d in lq.data]
    lq["seized_cbbtc"] = [w(d, 2) / 1e8 for d in lq.data]
    lq["bad_debt_usdc"] = [w(d, 3) / 1e6 for d in lq.data]
    lq.drop(columns=["data", "topics", "event"]).to_csv(os.path.join(OUT, "liquidations.csv"), index=False)
    print(f"  {len(lq):,} liquidations, ${lq.repaid_usdc.sum():,.0f} repaid, ${lq.bad_debt_usdc.sum():,.0f} bad debt")

    # transaction shape = the set of market events in it; sample receipts per month and shape
    shapes = ev[ev.event != "AccrueInterest"].groupby("tx").agg(block=("block", "first"), time=("time", "first"),
                                                                 shape=("event", lambda s: "+".join(sorted(set(s)))))
    shapes["month"] = shapes.time.dt.strftime("%Y-%m")
    sample = shapes.groupby(["month", "shape"], group_keys=False).apply(
        lambda g: g.sample(min(len(g), RECEIPTS_PER_MONTH_TYPE), random_state=0))

    def receipt(tx):
        r = rpc("eth_getTransactionReceipt", [tx])
        h = lambda k: int(r[k], 16) if r.get(k) else 0
        return dict(tx=tx, gas_used=h("gasUsed"), gas_price_gwei=h("effectiveGasPrice") / 1e9, l1_fee_eth=h("l1Fee") / 1e18,
                    l2_fee_eth=h("gasUsed") * h("effectiveGasPrice") / 1e18, status=h("status"), to=r.get("to"))
    with ThreadPoolExecutor(THREADS) as ex:
        rec = pd.DataFrame(list(ex.map(receipt, sample.index)))
    costs = sample.reset_index().merge(rec, on="tx")
    costs.to_csv(os.path.join(OUT, "morpho_tx_costs.csv"), index=False)
    print(f"  {len(costs):,} receipts; median gas used by shape:")
    print(costs.groupby("shape").agg(n=("tx", "size"), gas_used_med=("gas_used", "median"),
                                     l1_fee_eth_med=("l1_fee_eth", "median"), l2_fee_eth_med=("l2_fee_eth", "median"))
          .sort_values("n", ascending=False).head(12).to_string())


# ---------------------------------------------------------------- swap quotes

def kyber(token_in, token_out, amount):
    url = f"{KYBER}?tokenIn={token_in}&tokenOut={token_out}&amountIn={int(amount)}"
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, headers={"user-agent": "Mozilla/5.0", "x-client-id": "lfa-sim"})
            d = json.load(urllib.request.urlopen(req, timeout=60))["data"]["routeSummary"]
            return int(d["amountOut"]), float(d.get("amountInUsd", 0)), float(d.get("amountOutUsd", 0))
        except Exception:
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)


def fetch_quotes():
    rows = []
    for token, (addr, dec) in QUOTE_TOKENS.items():
        for usd in QUOTE_SIZES:
            out, _, _ = kyber(USDC, addr, usd * 1e6)
            back, _, _ = kyber(addr, USDC, out)
            rt = 1 - back / 1e6 / usd
            rows.append(dict(time=pd.Timestamp.now(tz="UTC").strftime("%Y-%m-%d %H:%M"), token=token, size_usd=usd,
                             token_out=out / 10 ** dec, usdc_back=back / 1e6, round_trip_bps=rt * 1e4, one_way_bps=rt * 1e4 / 2))
            time.sleep(1)
    df = pd.DataFrame(rows)
    path = os.path.join(OUT, "swap_quotes.csv")
    df.round(4).to_csv(path, mode="a", header=not os.path.exists(path), index=False)
    print(df.pivot(index="size_usd", columns="token", values="one_way_bps").round(2).to_string())


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("parts", nargs="*", default=["quotes", "txs", "oracle", "gas"])
    args = parser.parse_args()
    os.makedirs(OUT, exist_ok=True)
    head = head_block()
    print(f"Base head {head:,}; market from block {MARKET_START_BLOCK:,} ({head - MARKET_START_BLOCK + 1:,} blocks)")
    for part in args.parts:
        t0 = time.time()
        print(f"== {part}", flush=True)
        {"oracle": fetch_oracle, "gas": fetch_gas, "txs": fetch_txs, "quotes": lambda h: fetch_quotes()}[part](head)
        print(f"== {part} done in {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    main()
