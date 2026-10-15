"""Export golden windows of the rebalancing simulation for the TypeScript replay (test/replay.test.ts).

Each window runs simulate() from a fresh open at the targets on the window's first step, on one of two markets:
rebalance_sim_btc.py's Morpho cbBTC -> USDC on Base against the BTC perp (hedge ratio 1), or rebalance_sim.py's own
Morpho wstETH -> USDT on Ethereum against the ETH perp (hedge ratio stETH per wstETH, ~1.2, so the replay checks
every ratio term). It writes test/fixtures/golden/<name>.json.gz with:
  - setup: distances, capital, reaction delay, bridge timing and fees, and the engine's constants
  - inputs per 12-second step, run-length encoded: Morpho oracle, mark close and minute high, hedge ratio, gas
    price (base fee + tip, gwei, normal and urgent), funding rate, hour index, borrow rate per step. Gas and the
    hedge ratio are held at each hour's first value, before the run (the simulation sees the same inputs as the
    replay): both change every step and would make up most of a fixture, while an hour moves gas by cents at $1M
    and the ratio by ~3e-6 (staking accrues ~3% a year)
  - the simulation's event log and final state (traj's last row, stats)

Usage (the simulation's venv; data from simulation/data, or --data when it lives elsewhere, e.g. in a worktree;
NUMBA_CACHE_DIR and PYTHONDONTWRITEBYTECODE=1 keep caches out of simulation/):
    simulation/venv/bin/python implementation/scripts/export-golden.py [--data <simulation/data>]
"""

import argparse
import gzip
import json
import os
import sys

import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
SIM = os.path.join(HERE, "..", "..", "simulation", "4_simulate")
OUT = os.path.join(HERE, "..", "test", "fixtures", "golden")

# Each market's default setting (config/default.json), emergencies at trigger / 2, relever 10%; $1M, 1-step reaction
# delay, CCTP standard timing (20 min). Base: lending 10 -> 13%, perp 8 -> 11%, as in base_best.csv. Ethereum:
# lending 20 -> 25%, perp 12 -> 16%.
COMMON = dict(relever=0.10, e0=1e6, lat=1, bridge_min=20)
SETTINGS = {
    "cbbtc_usdc_base": dict(COMMON, trig_l=0.10, tgt_l=0.13, em_l=0.05, trig_p=0.08, tgt_p=0.11, em_p=0.04),
    "wsteth_usdt_ethereum": dict(COMMON, trig_l=0.20, tgt_l=0.25, em_l=0.10, trig_p=0.12, tgt_p=0.16, em_p=0.06),
}
WINDOWS = [
    # name, market, first step (UTC), end (exclusive), setting overrides
    ("calm-week", "cbbtc_usdc_base", "2025-03-17", "2025-03-24", {}),
    ("crash-2025-02-03", "cbbtc_usdc_base", "2025-02-03", "2025-02-04", {}),
    # perp emergency with a transfer in flight, re-centres both ways around it
    ("emergency-2025-01-20", "cbbtc_usdc_base", "2025-01-19 12:00", "2025-01-21", {}),
    # the 10 Oct 2025 crash: a lending emergency and a relever
    ("crash-2025-10-10", "cbbtc_usdc_base", "2025-10-10 12:00", "2025-10-11 12:00", {}),
    # a tight setting (lending 4 -> 5%, perp 3 -> 4%) reacting in 5 steps (1 min): perp emergencies and a lending
    # liquidation. (A perp liquidation is not exported: simulate() re-opens the short with the margin left, often
    # none, so it is liquidated again at once, and a perp emergency on negative margin sizes both legs below zero.)
    ("stress-2024-12-05", "cbbtc_usdc_base", "2024-12-05", "2024-12-06", dict(trig_l=0.04, tgt_l=0.05, em_l=0.02, trig_p=0.03, tgt_p=0.04, em_p=0.015, lat=5)),
    # wstETH: the hedge ratio is not 1. The 3 Feb 2025 crash (and stETH discount in the oracle), and a calm week.
    ("wsteth-crash-2025-02-03", "wsteth_usdt_ethereum", "2025-02-02 12:00", "2025-02-04", {}),
    ("wsteth-calm-week", "wsteth_usdt_ethereum", "2025-03-17", "2025-03-24", {}),
]
PER_STEP = ("po", "mkc", "mkh", "r", "fund", "hour_idx", "borrow_pb")


def rle(a):
    """Run-length encoding [values, counts] of a 1-D array (exact float64 values: JSON keeps Python's repr)."""
    a = np.asarray(a)
    if len(a) == 0:
        return [[], []]
    starts = np.r_[0, np.flatnonzero(a[1:] != a[:-1]) + 1]
    counts = np.diff(np.r_[starts, len(a)])
    return [a[starts].tolist(), counts.tolist()]


def window(inp, start, end):
    ts = inp["ts"]
    keep = (ts >= pd.Timestamp(start, tz="UTC").timestamp()) & (ts < pd.Timestamp(end, tz="UTC").timestamp())
    out = {**inp, **{k: inp[k][keep] for k in (*PER_STEP, "po_mkt", "basefee", "tip75", "tip90", "ts")}}
    day = (out["ts"] - out["ts"][0]) // 86400
    out["day_idx"], out["n_days"] = day.astype(np.int64), int(day[-1]) + 1
    for k in ("basefee", "tip75", "tip90", "r"):
        out[k] = pd.Series(out[k]).groupby(out["hour_idx"]).transform("first").to_numpy()
    out["po_mkt"] = out["mkc"] * out["r"]  # the collateral's market price, as both engines build it
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", help="simulation/data directory (default: the simulation's own)")
    args = parser.parse_args()
    sys.path.insert(0, SIM)
    import rebalance_sim as R
    if args.data:
        R.DATA = os.path.abspath(args.data)  # read by rebalance_sim_btc at import, by rebalance_sim when loading
    import rebalance_sim_btc as B

    # Per market: its engine (the module whose run and constants apply), inputs and swap curve.
    engines = {
        "cbbtc_usdc_base": (B, B.load_inputs("cbbtc_usdc_base", start="2024-09-05")),
        "wsteth_usdt_ethereum": (R, {**R.load_inputs(), "swap_bps": R.SWAP_BPS}),
    }
    os.makedirs(OUT, exist_ok=True)
    for name, market, start, end, over in WINDOWS:
        E, inp = engines[market]
        w = window(inp, start, end)
        kw = {**SETTINGS[market], **over}
        res = E.run(w, **kw)
        bridge_blocks = max(1, round(kw["bridge_min"] * 60 / R.BLOCK_SECONDS))  # as rebalance_sim.run
        ev = res["_events"]
        last = res["_traj"][-1]
        golden = {
            "name": name,
            "market": market,
            "from": str(pd.to_datetime(w["ts"][0], unit="s", utc=True)),
            "to": str(pd.to_datetime(w["ts"][-1], unit="s", utc=True)),
            "setup": {
                **{k: kw[k] for k in ("trig_l", "tgt_l", "em_l", "trig_p", "tgt_p", "em_p", "relever", "e0", "lat")},
                "bridge_blocks": bridge_blocks,
                "bridge_flat": kw.get("bridge_flat", R.BRIDGE_FEE_USD),
                "bridge_bps": kw.get("bridge_bps", 0.0),
                "swap_mult": kw.get("swap_mult", 1.0),
                "gas_mult": kw.get("gas_mult", 1.0),
                "swap_sizes": R.SWAP_SIZES.tolist(),
                "swap_bps": w["swap_bps"].tolist(),
                "lltv": E.LLTV,
                "lif": E.LIF,
                "maint_margin": E.MAINT_MARGIN,
                "taker_fee": R.TAKER_FEE,
                "hl_withdraw_fee": R.HL_WITHDRAW_FEE_USD,
                "gas": {"resize": R.GAS_RESIZE, "borrow": R.GAS_BORROW, "repay": R.GAS_REPAY, "bridge": R.GAS_BRIDGE, "mint": R.GAS_MINT},
            },
            "steps": len(w["po"]),
            "inputs": {
                **{k: rle(w[k]) for k in PER_STEP},
                # gas price in gwei per gas unit, as the engine adds it: base fee + tip (75th / 90th percentile)
                "gas75": rle(w["basefee"] + w["tip75"]),
                "gas90": rle(w["basefee"] + w["tip90"]),
            },
            "events": [{c: (int(v) if c in ("block_idx", "type") else float(v)) for c, v in row.items()} for row in ev.to_dict("records")],
            "final": {
                "collateral_usd": float(last[0]), "debt": float(last[1]), "margin": float(last[2]), "short_usd": float(last[3]),
                **{k: float(res[k]) for k in R.STAT_NAMES if k not in ("alert_frac", "derisks", "staking", "avg_leverage", "min_leverage", "max_leverage")},
            },
        }
        path = os.path.join(OUT, f"{name}.json.gz")
        with gzip.GzipFile(path, "wb", compresslevel=9, mtime=0) as f:  # no timestamp: the same data, the same file
            f.write(json.dumps(golden, separators=(",", ":")).encode())
        kinds = "".join(str(int(t)) for t in ev["type"])
        print(f"{name}: {len(w['po']):,} steps {golden['from']} -> {golden['to']}, events {kinds or '-'}, "
              f"final equity {res['final_equity']:,.2f}, {os.path.getsize(path) / 1024:.0f} KiB")


if __name__ == "__main__":
    main()
