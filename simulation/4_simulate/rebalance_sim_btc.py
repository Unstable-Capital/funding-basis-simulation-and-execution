"""Bitcoin version of the block-by-block rebalancing simulation: WBTC (or cbBTC) long on Morpho,
BTC perp short on Hyperliquid.

It runs the same engine as rebalance_sim.py (imported, not copied), with the Bitcoin inputs:
  - lending market: Morpho WBTC -> USDT on Ethereum by default (created in the same block as the
    wstETH -> USDT market, so both run over the same blocks); also cbBTC -> USDC and WBTC -> USDC
  - Morpho oracle read at every block (Chainlink BTC/USD, x WBTC/BTC and / USDT/USD or USDC/USD
    depending on the market; cbBTC -> USDC uses BTC/USD alone)
  - no staking: the collateral earns nothing, so the Lido rate is a constant 1
  - Hyperliquid BTC allows 40x, so the maintenance margin is 1.25% (ETH: 25x, 2%)
  - swap cost per size from KyberSwap round-trip quotes for the market's own tokens (15 Oct 2026)
  - perp and trade price: Binance BTCUSDT perp 1m mark; funding: Hyperliquid BTC hourly
Gas, tips, bridge and policy rules are identical to the ETH simulation.

The engine reads its constants (LLTV, maintenance margin) as globals; this module recompiles it
with the Bitcoin values instead of editing it, so the ETH simulation is untouched and both pick
up any later change to the engine.

Usage:
    python 4_simulate/rebalance_sim_btc.py                       # grid at $1M, WBTC -> USDT
    python 4_simulate/rebalance_sim_btc.py --market cbbtc_usdc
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
# One-way cost = half the KyberSwap stable -> BTC token -> stable round-trip loss, 15 Oct 2026 04:55 UTC
# (same method as the wstETH curve; wstETH re-quoted at the same time: 0.7 / 1.8 / 6.3 / 8.2 / 12.4 / 24.0 bps).
_QUOTES = {"wbtc_usdt": [1.9, 4.5, 8.1, 12.0, 22.5, 46.3], "wbtc_usdc": [2.9, 4.8, 7.6, 12.8, 22.5, 40.6],
           "cbbtc_usdc": [2.1, 5.2, 9.1, 14.7, 27.2, 57.9]}


def swap_bps(q):
    """Curve over SWAP_SIZES: flat below $10k, linear extrapolation from the last two sizes up to $10M."""
    return np.array([q[0]] + q + [q[-1] + (q[-1] - q[-2]) / 1.5e6 * 7.5e6])


MARKETS = {
    "wbtc_usdt": dict(label="Morpho WBTC -> USDT, Ethereum", market_id="0xa921...df99", oracle="0x008b...E1ef",
                      oracle_feeds="Chainlink WBTC/BTC x BTC/USD / USDT/USD", hourly="wbtc_usdt_ethereum_hourly.csv"),
    "cbbtc_usdc": dict(label="Morpho cbBTC -> USDC, Ethereum", market_id="0x64d6...fc64", oracle="0xA6D6...182a",
                       oracle_feeds="Chainlink BTC/USD only", hourly="cbbtc_usdc_ethereum_hourly.csv"),
    "wbtc_usdc": dict(label="Morpho WBTC -> USDC, Ethereum", market_id="0x3a85...ee49", oracle="0xDddd...6b83",
                      oracle_feeds="Chainlink WBTC/BTC x BTC/USD / USDC/USD", hourly="wbtc_usdc_ethereum_hourly.csv"),
}
for _k, _m in MARKETS.items():
    _m["swap_bps"] = swap_bps(_QUOTES[_k])


def _rebind(fn, **overrides):
    """Copy of a function whose global names in `overrides` point at new values."""
    return types.FunctionType(fn.__code__, {**fn.__globals__, **overrides}, fn.__name__, fn.__defaults__, fn.__closure__)


# No cache: numba's cache is keyed by source location, which this copy shares with the ETH engine.
simulate = njit(_rebind(R.simulate.py_func, LLTV=LLTV, LIF=LIF, MAINT_MARGIN=MAINT_MARGIN))


def run(inp, **kw):
    """rebalance_sim.run with the Bitcoin engine and the market's swap curve."""
    return _rebind(R.run, simulate=simulate, SWAP_BPS=inp["swap_bps"])(inp, **kw)


def load_inputs(market="wbtc_usdt", like_eth=True, start=None):
    """Per-block inputs for a Bitcoin market. like_eth keeps only blocks the ETH simulation also
    covers (same window); start (YYYY-MM-DD) drops earlier blocks."""
    m = MARKETS[market]
    z = np.load(os.path.join(DATA, "morpho", f"oracle_{market}_blocks.npz"))
    meta = np.load(os.path.join(DATA, "morpho", "block_meta.npz"))
    tips = np.load(os.path.join(DATA, "morpho", "block_tips.npz"))
    assert int(z["start_block"]) == int(meta["start_block"]) == int(tips["start_block"]), "block ranges differ"
    po = z["price"].astype(np.float64)
    ts = meta["timestamp"]
    basefee = meta["base_fee_gwei"].astype(np.float64)

    mk = pd.read_csv(os.path.join(DATA, "binance", "btcusdt_mark_1m.csv"))
    mk_t = ((pd.to_datetime(mk["time"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds()).to_numpy().astype(np.int64)
    keep = (ts >= mk_t[0]) & (ts < mk_t[-1] + 60) & ~np.isnan(po)
    if like_eth:
        keep &= ~np.isnan(np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))["price"])
    if start:
        keep &= ts >= pd.Timestamp(start, tz="UTC").timestamp()
    pct = list(tips["percentiles"])

    def recent(col):
        raw = pd.Series(tips["tips_gwei"][:, pct.index(col)].astype(np.float64))
        return raw.rolling(25, min_periods=1).median().to_numpy()[keep]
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

    b = pd.read_csv(os.path.join(DATA, "morpho", m["hourly"]))
    apy = pd.Series(b["borrowApy"].to_numpy(), index=(b["time_s"] // 3600).to_numpy())
    apy = apy[~apy.index.duplicated()].sort_index()
    apy_b = apy.reindex(hour_idx, method="ffill").bfill().to_numpy()
    borrow_pb = (1 + apy_b) ** (R.BLOCK_SECONDS / R.YEAR_SECONDS) - 1
    liq = pd.Series(b["liquidityAssetsUsd"].to_numpy(), index=(b["time_s"] // 3600).to_numpy())
    liq = liq[~liq.index.duplicated()].sort_index()

    day = (ts - ts[0]) // 86400
    mk_bars = (mk_t, mk["high"].to_numpy(float), mk["low"].to_numpy(float))  # for rebalance_sim.alert_signal
    return dict(po=po, po_mkt=po_mkt, mkc=mkc, mkh=mkh, r=r, mk_bars=mk_bars, basefee=basefee, tip75=tip75, tip90=tip90, fund=fund,
                hour_idx=hour_idx, congest_gwei=congest_gwei, borrow_pb=borrow_pb, day_idx=day.astype(np.int64),
                n_days=int(day[-1]) + 1, ts=ts, swap_bps=m["swap_bps"], market=market, available_usd=liq, eth_px=eth)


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
