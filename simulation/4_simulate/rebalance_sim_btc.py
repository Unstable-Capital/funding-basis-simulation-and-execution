"""Bitcoin version of the block-by-block rebalancing simulation: WBTC (or cbBTC) long on Morpho,
BTC perp short on Hyperliquid.

It runs the same engine as rebalance_sim.py (imported, not copied), with the Bitcoin inputs:
  - lending market: Morpho WBTC -> USDT on Ethereum by default (created in the same block as the
    wstETH -> USDT market, so both run over the same blocks); also cbBTC -> USDC and WBTC -> USDC
    on Ethereum, and cbBTC -> USDC on Base (from September 2024)
  - Morpho oracle per block (Chainlink BTC/USD, x WBTC/BTC and / USDT/USD or USDC/USD depending on
    the market; the cbBTC -> USDC markets use BTC/USD alone). On Base, the oracle is rebuilt from
    every answer of Chainlink's BTC/USD feed on Base, taken at each 12-second step
  - no staking: the collateral earns nothing, so the Lido rate is a constant 1
  - Hyperliquid BTC allows 40x, so the maintenance margin is 1.25% (ETH: 25x, 2%)
  - swap cost per size: average of the KyberSwap round-trip snapshots in data/swaps/quotes.csv
    for the market's own chain and tokens (fallback: one snapshot, 15 Oct 2026)
  - perp and trade price: Binance BTCUSDT perp 1m mark; funding: Hyperliquid BTC hourly
  - gas on Ethereum: as in the ETH simulation. On Base: Base's base fee and priority fee for the
    block (max over each 12-second step), plus the L1 data fee per transaction measured on real
    Morpho transactions that day, spread over the transaction's gas
The time step stays one Ethereum block (12 s) for every market, so a "1 block" reaction delay is
12 seconds on Base too (Base makes a block every 2 s). Policy rules are identical.

The engine reads its constants (LLTV, maintenance margin) as globals; this module recompiles it
with the Bitcoin values instead of editing it, so the ETH simulation is untouched and both pick
up any later change to the engine.

Usage:
    python 4_simulate/rebalance_sim_btc.py                       # grid at $1M, WBTC -> USDT
    python 4_simulate/rebalance_sim_btc.py --market cbbtc_usdc_base
"""

import argparse
import itertools
import os
import sys
import time
import types

import numpy as np
import pandas as pd
from numba import njit

sys.path.insert(0, os.path.dirname(__file__))
import rebalance_sim as R  # noqa: E402

DATA, OUT = R.DATA, os.path.join(R.ROOT, "output", "rebalance_btc")
LLTV = 0.86
LIF = 1 / (0.3 * LLTV + 0.7)
MAINT_MARGIN = 0.0125          # Hyperliquid BTC: 40x max leverage (below $150M notional) -> 1.25%
SWAP_SIZES = R.SWAP_SIZES      # 0, 10k, 100k, 250k, 500k, 1M, 2.5M, 10M
# Fallback one-way cost (half the KyberSwap stable -> BTC token -> stable round-trip loss), one snapshot
# on 15 Oct 2026 04:55 UTC, for markets without averaged quotes in data/swaps/quotes.csv.
_QUOTES = {"wbtc_usdt": [1.9, 4.5, 8.1, 12.0, 22.5, 46.3], "wbtc_usdc": [2.9, 4.8, 7.6, 12.8, 22.5, 40.6],
           "cbbtc_usdc": [2.1, 5.2, 9.1, 14.7, 27.2, 57.9]}
QUOTE_SIZES = [10_000, 100_000, 250_000, 500_000, 1_000_000, 2_500_000]


def swap_bps(q):
    """Curve over SWAP_SIZES: flat below $10k, linear extrapolation from the last two sizes up to $10M."""
    return np.array([q[0]] + q + [q[-1] + (q[-1] - q[-2]) / 1.5e6 * 7.5e6])


MARKETS = {
    "wbtc_usdt": dict(label="Morpho WBTC -> USDT, Ethereum", chain="ethereum", pair="USDT/WBTC", market_id="0xa921...df99",
                      oracle="0x008b...E1ef", oracle_feeds="Chainlink WBTC/BTC x BTC/USD / USDT/USD", hourly="wbtc_usdt_ethereum_hourly.csv"),
    "cbbtc_usdc": dict(label="Morpho cbBTC -> USDC, Ethereum", chain="ethereum", pair="USDC/cbBTC", market_id="0x64d6...fc64",
                       oracle="0xA6D6...182a", oracle_feeds="Chainlink BTC/USD only", hourly="cbbtc_usdc_ethereum_hourly.csv"),
    "wbtc_usdc": dict(label="Morpho WBTC -> USDC, Ethereum", chain="ethereum", pair="USDC/WBTC", market_id="0x3a85...ee49",
                      oracle="0xDddd...6b83", oracle_feeds="Chainlink WBTC/BTC x BTC/USD / USDC/USD", hourly="wbtc_usdc_ethereum_hourly.csv"),
    "cbbtc_usdc_base": dict(label="Morpho cbBTC -> USDC, Base", chain="base", pair="USDC/cbBTC", market_id="0x9103...1836",
                            oracle="0x663B...39B9", oracle_feeds="Chainlink BTC/USD on Base only", hourly="cbbtc_usdc_base_hourly.csv",
                            fallback="cbbtc_usdc", borrow_stand_in="wbtc_usdc_ethereum_hourly.csv"),
}


def market_swap_curve(market):
    """One-way bps over SWAP_SIZES: mean of the snapshots in data/swaps/quotes.csv for the market's
    chain and pair, else the single fallback snapshot. Returns (curve, number of snapshots)."""
    m = MARKETS[market]
    path = os.path.join(DATA, "swaps", "quotes.csv")
    if os.path.exists(path):
        q = pd.read_csv(path)
        q = q[(q.chain == m["chain"]) & (q.pair == m["pair"])].dropna(subset=["one_way_bps"])
        if len(q) and set(QUOTE_SIZES) <= set(q.size_usd):
            mean = q.groupby("size_usd").one_way_bps.mean()
            # a small trade can quote slightly better than the reference price: never count a swap as a gain
            return swap_bps([max(0.0, float(mean[s])) for s in QUOTE_SIZES]), int(q["at"].nunique())
    return swap_bps(_QUOTES[m.get("fallback", market)]), 1


def _rebind(fn, **overrides):
    """Copy of a function whose global names in `overrides` point at new values."""
    return types.FunctionType(fn.__code__, {**fn.__globals__, **overrides}, fn.__name__, fn.__defaults__, fn.__closure__)


# No cache: numba's cache is keyed by source location, which this copy shares with the ETH engine.
simulate = njit(_rebind(R.simulate.py_func, LLTV=LLTV, LIF=LIF, MAINT_MARGIN=MAINT_MARGIN))


def run(inp, **kw):
    """rebalance_sim.run with the Bitcoin engine and the market's swap curve."""
    return _rebind(R.run, simulate=simulate, SWAP_BPS=inp["swap_bps"])(inp, **kw)


def load_inputs(market="wbtc_usdt", like_eth=True, start=None, stand_ins=False):
    """Per-block inputs for a Bitcoin market. like_eth keeps only blocks the ETH simulation also
    covers (same window); start (YYYY-MM-DD) drops earlier blocks.

    A Base market starts when it opened (its borrow rate exists from then). stand_ins=True runs it
    from the ETH window's start instead, filling what did not exist yet: the oracle before
    Chainlink's BTC/USD feed on Base went live (17 Apr 2024) comes from Ethereum's WBTC -> USDC Morpho
    oracle, the borrow rate before the market opened from Ethereum WBTC -> USDC, and the L1 data fee
    before the Morpho sample from typical Base transactions scaled to Morpho's ratio. Gas is real
    Base gas throughout."""
    m = MARKETS[market]
    meta = np.load(os.path.join(DATA, "morpho", "block_meta.npz"))
    tips = np.load(os.path.join(DATA, "morpho", "block_tips.npz"))
    ts = meta["timestamp"]
    if m["chain"] == "base":
        po, basefee, base_tip75, base_tip90, base_l1 = base_chain_inputs(ts, stand_ins)
        if stand_ins:
            eth_oracle = np.load(os.path.join(DATA, "morpho", "oracle_wbtc_usdc_blocks.npz"))
            assert int(eth_oracle["start_block"]) == int(meta["start_block"]), "block ranges differ"
            po = np.where(np.isnan(po) & ~np.isnan(basefee), eth_oracle["price"].astype(np.float64), po)
    else:
        z = np.load(os.path.join(DATA, "morpho", f"oracle_{market}_blocks.npz"))
        assert int(z["start_block"]) == int(meta["start_block"]) == int(tips["start_block"]), "block ranges differ"
        po = z["price"].astype(np.float64)
        basefee = meta["base_fee_gwei"].astype(np.float64)

    mk = pd.read_csv(os.path.join(DATA, "binance", "btcusdt_mark_1m.csv"))
    mk_t = ((pd.to_datetime(mk["time"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds()).to_numpy().astype(np.int64)
    keep = (ts >= mk_t[0]) & (ts < mk_t[-1] + 60) & ~np.isnan(po)
    if like_eth:
        keep &= ~np.isnan(np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))["price"])
    if start:
        keep &= ts >= pd.Timestamp(start, tz="UTC").timestamp()
    b = pd.read_csv(os.path.join(DATA, "morpho", m["hourly"]))
    if m["chain"] == "base" and not stand_ins:
        keep &= ts >= int(b["time_s"].min())  # from the market's opening
    pct = list(tips["percentiles"])

    def recent(col):
        raw = pd.Series(tips["tips_gwei"][:, pct.index(col)].astype(np.float64))
        return raw.rolling(25, min_periods=1).median().to_numpy()[keep]
    if m["chain"] == "base":
        # the L1 data fee is paid per transaction; it is carried here as gwei per gas unit
        tip75, tip90 = (base_tip75 + base_l1)[keep], (base_tip90 + base_l1)[keep]
        congest_gwei = float(np.nanpercentile(basefee[keep], 99))  # top 1% of Base base fees
    else:
        tip75, tip90 = recent(75), recent(90)
        congest_gwei = float(np.percentile(basefee[~np.isnan(np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))["price"])], 99))
    po, ts, basefee = po[keep], ts[keep], basefee[keep]
    mi = np.clip(np.searchsorted(mk_t, ts, side="right") - 1, 0, len(mk_t) - 1)
    mkc = mk["close"].to_numpy(float)[np.clip(mi - 1, 0, None)]
    mkh = np.maximum(mk["high"].to_numpy(float)[mi], mkc)
    r = np.ones(len(ts))   # no staking
    po_mkt = mkc.copy()     # WBTC / cbBTC trade at the BTC price
    # Gas is paid in ETH, but the engine converts gas to USD with the perp asset's price (here BTC).
    # Fold the ETH/BTC price ratio into the tips so that (base fee + tip) x BTC price = (base fee + tip)
    # x ETH price; the base fee itself stays true for the congestion test.
    ek = pd.read_csv(os.path.join(DATA, "binance", "ethusdt_mark_1m.csv"), usecols=["time", "close"])
    ek_t = ((pd.to_datetime(ek["time"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds()).to_numpy().astype(np.int64)
    eth = ek["close"].to_numpy(float)[np.clip(np.searchsorted(ek_t, ts, side="right") - 2, 0, None)]
    ratio = eth / mkc
    tip75 = (basefee + tip75) * ratio - basefee
    tip90 = (basefee + tip90) * ratio - basefee

    f = pd.read_csv(os.path.join(DATA, "hyperliquid", "btc_funding.csv"))
    hour_idx = ts // 3600
    fund_map = pd.Series(f["funding_rate"].to_numpy(), index=(f["time_ms"] // 3_600_000).to_numpy()).groupby(level=0).sum()
    fund = fund_map.reindex(hour_idx).fillna(0.0).to_numpy()

    apy = pd.Series(b["borrowApy"].to_numpy(), index=(b["time_s"] // 3600).to_numpy())
    apy = apy[~apy.index.duplicated()].sort_index()
    if stand_ins and m.get("borrow_stand_in"):
        s_in = pd.read_csv(os.path.join(DATA, "morpho", m["borrow_stand_in"]))
        s_apy = pd.Series(s_in["borrowApy"].to_numpy(), index=(s_in["time_s"] // 3600).to_numpy())
        s_apy = s_apy[~s_apy.index.duplicated()].sort_index()
        apy = pd.concat([s_apy[s_apy.index < apy.index.min()], apy])
    apy_b = apy.reindex(hour_idx, method="ffill").bfill().to_numpy()
    borrow_pb = (1 + apy_b) ** (R.BLOCK_SECONDS / R.YEAR_SECONDS) - 1
    liq = pd.Series(b["liquidityAssetsUsd"].to_numpy(), index=(b["time_s"] // 3600).to_numpy())
    liq = liq[~liq.index.duplicated()].sort_index()

    day = (ts - ts[0]) // 86400
    mk_bars = (mk_t, mk["high"].to_numpy(float), mk["low"].to_numpy(float))  # for rebalance_sim.alert_signal
    curve, n_snap = market_swap_curve(market)
    return dict(po=po, po_mkt=po_mkt, mkc=mkc, mkh=mkh, r=r, mk_bars=mk_bars, basefee=basefee, tip75=tip75, tip90=tip90, fund=fund,
                hour_idx=hour_idx, congest_gwei=congest_gwei, borrow_pb=borrow_pb, day_idx=day.astype(np.int64),
                n_days=int(day[-1]) + 1, ts=ts, swap_bps=curve, swap_snapshots=n_snap, market=market, available_usd=liq, eth_px=eth)


BASE_GENESIS_TS = 1686789347  # Base block n has timestamp 1686789347 + 2n


def base_gas_steps():
    """Base gas per 12-second step: data/base/gas_12s.npz, preceded by gas_12s_early.npz when present."""
    g = np.load(os.path.join(DATA, "base", "gas_12s.npz"))
    start, base, tips = int(g["start_block"]), g["base_fee_gwei"], g["tips_gwei"]
    early = os.path.join(DATA, "base", "gas_12s_early.npz")
    if os.path.exists(early):
        e = np.load(early)
        if int(e["start_block"]) + 6 * len(e["base_fee_gwei"]) == start:
            start, base, tips = int(e["start_block"]), np.concatenate([e["base_fee_gwei"], base]), np.concatenate([e["tips_gwei"], tips])
    return start, int(g["step_blocks"]), base, tips, list(g["tip_percentiles"])


def base_chain_inputs(ts, stand_ins=False):
    """Base oracle, base fee and tips (gwei) and the L1 data fee (gwei per gas unit) at each timestamp.
    NaN oracle price where the Base data does not reach."""
    blk = (ts - BASE_GENESIS_TS) // 2
    rounds = pd.read_csv(os.path.join(DATA, "base", "btc_usd_rounds.csv"))
    rounds = rounds[rounds.answer > 0]  # the feed answered 0 for a while after its deployment
    rb, ra = rounds.block.to_numpy(), rounds.answer.to_numpy(float)
    k = np.searchsorted(rb, blk, side="right") - 1
    po = np.where(k >= 0, ra[np.clip(k, 0, None)], np.nan)
    start, step_blocks, base, tips, pct = base_gas_steps()
    step = (blk - start) // step_blocks
    inside = (step >= 0) & (step < len(base))
    po[~inside] = np.nan
    si = np.clip(step, 0, len(base) - 1)
    basefee = np.where(inside, base.astype(np.float64)[si], np.nan)
    # tip priced from the recent past, as on Ethereum: median of the last 25 steps (5 minutes)
    t75 = pd.Series(tips[:, pct.index(75)].astype(np.float64)).rolling(25, min_periods=1).median().to_numpy()[si]
    t90 = pd.Series(tips[:, pct.index(90)].astype(np.float64)).rolling(25, min_periods=1).median().to_numpy()[si]
    tx = pd.read_csv(os.path.join(DATA, "base", "morpho_tx_sample.csv"))
    tx["day"] = (BASE_GENESIS_TS + 2 * tx.block) // 86400
    l1 = (tx.l1_fee_eth / tx.gas_used * 1e9).groupby(tx.day).median()
    generic = os.path.join(DATA, "base", "l1_fee_generic.csv")
    if stand_ins and os.path.exists(generic):
        gen = pd.read_csv(generic).dropna().set_index("day").l1_gwei_per_gas
        both = l1.index.intersection(gen.index)
        scale = float((l1[both] / gen[both]).median()) if len(both) else 1.0  # Morpho calldata per gas vs typical
        l1 = pd.concat([gen[gen.index < l1.index.min()] * scale, l1])
    l1_gwei = l1.reindex(np.arange(l1.index.min(), l1.index.max() + 1)).ffill()
    l1_at = l1_gwei.reindex(ts // 86400).ffill().bfill().to_numpy()
    return po, basefee, t75, t90, l1_at


PER_BLOCK = ("po", "po_mkt", "mkc", "mkh", "r", "basefee", "tip75", "tip90", "fund", "hour_idx", "borrow_pb", "ts", "eth_px")


def slice_inputs(inp, start):
    """Same inputs from `start` (YYYY-MM-DD) on; works for ETH (rebalance_sim.load_inputs) and BTC inputs."""
    keep = inp["ts"] >= pd.Timestamp(start, tz="UTC").timestamp()
    out = {**inp, **{k: inp[k][keep] for k in PER_BLOCK if k in inp}}
    day = (out["ts"] - out["ts"][0]) // 86400
    out["day_idx"], out["n_days"] = day.astype(np.int64), int(day[-1]) + 1
    return out


def scenarios(quick=False):
    """The ETH grid plus tighter triggers (BTC may move less), and the ETH baselines."""
    rows = []
    base = dict(trig_l=0.173, tgt_l=0.237, em_l=0.081, trig_p=0.157, tgt_p=0.228, em_p=0.076)
    rows.append({**base, "name": "B1 no rebalancing", "mode": R.MODE_NONE})
    rows.append({**base, "name": "B2 single threshold", "tgt_l": 0.12, "tgt_p": 0.08})
    rows.append({**base, "name": "B3 shrink only", "mode": R.MODE_SHRINK_ONLY})
    trig_l = [0.173] if quick else [0.153, 0.173, 0.193]
    gap_l = [0.064] if quick else [0.044, 0.064, 0.084]
    trig_p = [0.157] if quick else [0.137, 0.157, 0.177]
    gap_p = [0.071] if quick else [0.051, 0.071, 0.091]
    for tl, gl, tp, gp in itertools.product(trig_l, gap_l, trig_p, gap_p):
        rows.append(dict(name="grid", trig_l=tl, tgt_l=round(tl + gl, 4), em_l=tl / 2, trig_p=tp, tgt_p=round(tp + gp, 4), em_p=tp / 2))
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--market", choices=list(MARKETS), default="wbtc_usdt")
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    inp = load_inputs(args.market)
    print(f"inputs: {len(inp['po']):,} blocks loaded in {time.time() - t0:.0f}s ({MARKETS[args.market]['label']})")
    results = [run(inp, **sc) for sc in scenarios(args.quick)]
    df = pd.DataFrame([{k: v for k, v in r.items() if not k.startswith("_")} for r in results])
    path = os.path.join(OUT, f"grid_results_{args.market}.csv")
    df.to_csv(path, index=False)
    cols = ["name", "trig_l", "tgt_l", "trig_p", "tgt_p", "rebalances_per_month", "emergencies", "liq_lending", "liq_perp",
            "cost_pct_per_year", "min_dist_lending", "min_dist_perp", "avg_leverage", "return_ann", "max_drawdown"]
    with pd.option_context("display.width", 250, "display.max_rows", 500, "display.float_format", lambda v: f"{v:,.4g}"):
        print(df[cols].to_string(index=False))
    print(f"\nWrote {path} ({len(df)} scenarios, {time.time() - t0:.0f}s)")


if __name__ == "__main__":
    main()
