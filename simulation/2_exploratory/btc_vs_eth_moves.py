"""Is BTC calmer than ETH where it matters for liquidation?

Same windows and method as price_move_distribution.py (rolling windows, largest rise and fall
from the window's start), over the blocks both Morpho oracles cover (31 Jan 2024 -> 12 Oct 2026):
  - lending leg: Morpho oracle per block, wstETH -> USDT vs WBTC -> USDT (falls hurt)
  - perp leg: Binance 1m mark, ETHUSDT vs BTCUSDT (rises hurt the short)
Also: realized volatility per year (from 1m mark log returns) and the worst distinct 1-hour
falls and rises of each asset.

Writes output/btc_vs_eth/{moves.csv, volatility.csv, worst_hours.csv}.

Usage:
    python 2_exploratory/btc_vs_eth_moves.py
"""

import os
import sys

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
from price_move_distribution import forward_extremes  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "output", "btc_vs_eth")
ORACLE_WINDOWS = [("1 block", 1), ("1 min", 5), ("10 min", 50), ("1 hour", 300), ("5 hours", 1500)]
MARK_WINDOWS = [("1 min", 1), ("10 min", 10), ("1 hour", 60), ("5 hours", 300)]
PCTS = [99, 99.9, 99.99]
ASSETS = {"ETH": ("oracle_wsteth_usdt_blocks.npz", "ethusdt_mark_1m.csv"),
          "BTC": ("oracle_wbtc_usdt_blocks.npz", "btcusdt_mark_1m.csv")}


def stats_row(asset, source, window, up, down):
    row = {"asset": asset, "source": source, "window": window, "samples": len(up)}
    for q in PCTS:
        row[f"fall_p{q}"] = -np.percentile(down, 100 - q) * 100
        row[f"rise_p{q}"] = np.percentile(up, q) * 100
    row["fall_max"], row["rise_max"] = -down.min() * 100, up.max() * 100
    for t in (2, 5, 10):
        row[f"fall_ge_{t}pct_share"] = float(np.mean(-down * 100 >= t)) * 100
        row[f"rise_ge_{t}pct_share"] = float(np.mean(up * 100 >= t)) * 100
    return row


def main():
    os.makedirs(OUT, exist_ok=True)
    oracles = {a: np.load(os.path.join(DATA, "morpho", f))["price"] for a, (f, _) in ASSETS.items()}
    both = ~np.isnan(oracles["ETH"]) & ~np.isnan(oracles["BTC"])
    first = int(np.argmax(both))
    rows = []
    for asset, p in oracles.items():
        p = p[first:]
        for label, blocks in ORACLE_WINDOWS:
            up, down = forward_extremes(p, p, p, blocks + 1)
            rows.append(stats_row(asset, "oracle", label, up, down))
        print(f"{asset} oracle done")

    marks, vol, worst = {}, [], []
    meta = np.load(os.path.join(DATA, "morpho", "block_meta.npz"))
    t0 = pd.Timestamp(int(meta["timestamp"][first]), unit="s", tz="UTC")
    for asset, (_, f) in ASSETS.items():
        mk = pd.read_csv(os.path.join(DATA, "binance", f))
        mk["time"] = pd.to_datetime(mk["time"], utc=True)
        mk = mk[mk.time >= t0.floor("min")].reset_index(drop=True)
        marks[asset] = mk
        o, h, lo = (mk[c].to_numpy(float) for c in ("open", "high", "low"))
        for label, minutes in MARK_WINDOWS:
            up, down = forward_extremes(h, lo, o, minutes)
            rows.append(stats_row(asset, "mark", label, up, down))
        # realized volatility, annualized, from 1-minute and 1-hour log returns of the close
        c = mk.set_index("time")["close"]
        r1 = np.log(c).diff().dropna()
        rh = np.log(c.resample("1h").last()).diff().dropna()
        rd = np.log(c.resample("1D").last()).diff().dropna()
        for y in sorted(set(r1.index.year)):
            vol.append({"asset": asset, "year": str(y), "vol_1m_ann_pct": r1[r1.index.year == y].std() * np.sqrt(525600) * 100,
                        "vol_1h_ann_pct": rh[rh.index.year == y].std() * np.sqrt(8760) * 100,
                        "vol_1d_ann_pct": rd[rd.index.year == y].std() * np.sqrt(365) * 100,
                        "worst_day_pct": rd[rd.index.year == y].min() * 100, "best_day_pct": rd[rd.index.year == y].max() * 100})
        vol.append({"asset": asset, "year": "all", "vol_1m_ann_pct": r1.std() * np.sqrt(525600) * 100,
                    "vol_1h_ann_pct": rh.std() * np.sqrt(8760) * 100, "vol_1d_ann_pct": rd.std() * np.sqrt(365) * 100,
                    "worst_day_pct": rd.min() * 100, "best_day_pct": rd.max() * 100})
        # worst distinct 1-hour moves: rolling 60-minute window from each minute, greedy pick, no overlap
        up, down = forward_extremes(h, lo, o, 60)
        for kind, vals in (("fall", -down), ("rise", up)):
            order = np.argsort(-vals)
            taken = []
            for k in order:
                if all(abs(k - j) >= 60 for j in taken):
                    taken.append(k)
                    worst.append({"asset": asset, "kind": kind, "rank": len(taken), "start": mk.time.iloc[k].strftime("%Y-%m-%d %H:%M"),
                                  "move_pct": round(vals[k] * 100, 2)})
                if len(taken) == 10:
                    break

    df = pd.DataFrame(rows)
    # how big is BTC's move relative to ETH's, same window and statistic
    for c in [c for c in df.columns if c.startswith(("fall_p", "rise_p", "fall_max", "rise_max"))]:
        eth = df[df.asset == "ETH"].set_index(["source", "window"])[c].replace(0, np.nan)
        df[f"{c}_btc_over_eth"] = df.apply(lambda r: r[c] / eth.get((r.source, r.window), np.nan) if r.asset == "BTC" else np.nan, axis=1)
    df.round(4).to_csv(os.path.join(OUT, "moves.csv"), index=False)
    pd.DataFrame(vol).round(3).to_csv(os.path.join(OUT, "volatility.csv"), index=False)
    pd.DataFrame(worst).to_csv(os.path.join(OUT, "worst_hours.csv"), index=False)

    show = df[["asset", "source", "window", "fall_p99.9", "fall_p99.99", "fall_max", "rise_p99.9", "rise_p99.99", "rise_max"]]
    print(show.round(2).to_string(index=False))
    print(pd.DataFrame(vol).round(1).to_string(index=False))
    print(pd.DataFrame(worst).pivot_table(index=["kind", "rank"], columns="asset", values=["move_pct", "start"], aggfunc="first").to_string())


if __name__ == "__main__":
    main()
