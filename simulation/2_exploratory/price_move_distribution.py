"""Distribution of the largest price move within 1 min, 10 min, 1 h and 5 h.

Two prices matter for liquidation:
  - Morpho wstETH/USDT oracle (lending leg), read at every block. Windows are
    counted in 12-second blocks: 1 block, 1 min = 5, 10 min = 50, 1 h = 300, 5 h = 1500.
  - Hyperliquid ETH mark price (perp leg). Proxy: Binance ETHUSDT perp 1m mark-price
    candles, checked against Hyperliquid's own recent 1m candles.

Windows do not overlap: each starts where the previous one ended (every W blocks
for the oracle, every W minutes for the mark price). For each window:
    max up   = highest price within the window / price at window start - 1
    max down = lowest price within the window / price at window start - 1
A short is hurt by the up move, the lending leg by the down move.

Usage:
    python 2_exploratory/price_move_distribution.py
"""

import os

import matplotlib
import numpy as np
import pandas as pd

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "output")
WINDOWS = [("1 block", 1, None), ("1 min", 5, 1), ("10 min", 50, 10), ("1 hour", 300, 60), ("5 hours", 1500, 300)]  # label, blocks, minutes
PCTS = [50, 90, 99, 99.9, 99.99]
THRESHOLDS = [0.01, 0.02, 0.05, 0.10]
UP, DOWN, INK, MUTED, GRID = "#2a78d6", "#eb6834", "#0b0b0b", "#52514e", "#e4e3df"


def forward_extremes(high, low, start, w, step=1):
    """Max of high and min of low over the w points starting at each index, relative to start.

    step > 1 keeps only every step-th start, giving non-overlapping windows when step
    equals the window's length."""
    hi = pd.Series(high[::-1]).rolling(w, min_periods=w).max().to_numpy()[::-1][::step]
    lo = pd.Series(low[::-1]).rolling(w, min_periods=w).min().to_numpy()[::-1][::step]
    st = start[::step]
    ok = ~np.isnan(hi)
    return (hi[ok] / st[ok] - 1), (lo[ok] / st[ok] - 1)


def oracle_moves():
    z = np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))
    p = z["price"]
    out = {}
    for label, blocks, _ in WINDOWS:
        # window = the start block plus the next `blocks` blocks; the next window starts at its last block
        out[label] = forward_extremes(p, p, p, blocks + 1, step=blocks)
    info = {"points": len(p), "from": pd.Timestamp(int(z["start_timestamp"]), unit="s", tz="UTC"),
            "to": pd.Timestamp(int(z["end_timestamp"]), unit="s", tz="UTC"), "changes": int((np.diff(p) != 0).sum())}
    return out, info


def mark_moves(path):
    df = pd.read_csv(path).sort_values("time")
    o, h, lo = (df[c].to_numpy(float) for c in ("open", "high", "low"))
    # 1m candles are the finest mark-price data, so there is no 1-block window here.
    out = {label: forward_extremes(h, lo, o, minutes, step=minutes) for label, _, minutes in WINDOWS if minutes}
    return out, {"points": len(df), "from": df.time.iloc[0], "to": df.time.iloc[-1]}


def summarize(moves, source):
    rows = []
    for label, (up, down) in moves.items():
        row = {"source": source, "window": label, "samples": len(up),
               "zero_move_share": float(np.mean((up == 0) & (down == 0)))}
        for q in PCTS:
            row[f"up_p{q}"] = float(np.percentile(up, q))
            row[f"down_p{q}"] = float(np.percentile(down, 100 - q))
        row["up_max"], row["down_max"] = float(up.max()), float(down.min())
        for t in THRESHOLDS:
            row[f"share_up_ge_{int(t * 100)}pct"] = float(np.mean(up >= t))
            row[f"share_down_le_-{int(t * 100)}pct"] = float(np.mean(down <= -t))
        rows.append(row)
    return rows


def plot(all_moves, path):
    sources = list(all_moves)
    fig, axes = plt.subplots(len(WINDOWS), len(sources), figsize=(6.4 * len(sources), 2.7 * len(WINDOWS)), squeeze=False)
    for r, (label, _, _) in enumerate(WINDOWS):
        have = [s for s in sources if label in all_moves[s]]
        lim = max(max(np.abs(all_moves[s][label][0]).max(), np.abs(all_moves[s][label][1]).max()) for s in have) * 100
        bins = np.linspace(-lim, lim, 121)
        for c, src in enumerate(sources):
            ax = axes[r][c]
            if label not in all_moves[src]:
                ax.set_title(f"{src} · {label}", fontsize=10, color=INK, loc="left")
                ax.text(0.5, 0.5, "No data finer than 1-minute candles", transform=ax.transAxes, ha="center", va="center", fontsize=9, color=MUTED)
                ax.set_axis_off()
                continue
            up, down = all_moves[src][label]
            ax.hist(down * 100, bins=bins, color=DOWN, label="Largest fall in window", edgecolor="white", linewidth=0.3)
            ax.hist(up * 100, bins=bins, color=UP, label="Largest rise in window", edgecolor="white", linewidth=0.3)
            ax.set_yscale("log")
            ax.axvline(0, color=MUTED, linewidth=0.8)
            p_dn, p_up = np.percentile(down, 0.1) * 100, np.percentile(up, 99.9) * 100
            ax.set_title(f"{src} · {label}", fontsize=10, color=INK, loc="left")
            ax.text(0.99, 0.95, f"99.9th pct: {p_dn:+.2f}% / {p_up:+.2f}%\nworst: {down.min() * 100:+.2f}% / {up.max() * 100:+.2f}%",
                    transform=ax.transAxes, ha="right", va="top", fontsize=8, color=MUTED)
            ax.tick_params(colors=MUTED, labelsize=8)
            ax.grid(axis="y", color=GRID, linewidth=0.6)
            ax.set_axisbelow(True)
            for s in ("top", "right"):
                ax.spines[s].set_visible(False)
            for s in ("left", "bottom"):
                ax.spines[s].set_color(GRID)
            if r == len(WINDOWS) - 1:
                ax.set_xlabel("Price move from window start (%)", fontsize=9, color=MUTED)
            if c == 0:
                ax.set_ylabel("Windows (log scale)", fontsize=9, color=MUTED)
    handles, labels = axes[0][0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="upper center", ncol=2, frameon=False, fontsize=9)
    fig.tight_layout(rect=(0, 0, 1, 0.97))
    fig.savefig(path, dpi=150)
    plt.close(fig)


def main():
    os.makedirs(OUT, exist_ok=True)
    oracle, oinfo = oracle_moves()
    mark, minfo = mark_moves(os.path.join(DATA, "binance", "ethusdt_mark_1m.csv"))
    print(f"Morpho oracle: {oinfo['points']:,} blocks {oinfo['from']} -> {oinfo['to']}, {oinfo['changes']:,} price changes")
    print(f"ETH mark (Binance proxy): {minfo['points']:,} minutes {minfo['from']} -> {minfo['to']}")

    # Proxy check against Hyperliquid's own 1m candles over the overlap.
    hl = pd.read_csv(os.path.join(DATA, "hyperliquid", "eth_candles_1m.csv"))
    bn = pd.read_csv(os.path.join(DATA, "binance", "ethusdt_mark_1m.csv"))
    both = hl.merge(bn, on="time", suffixes=("_hl", "_bn"))
    diff = (both.close_hl / both.close_bn - 1).abs() * 100
    print(f"Proxy check, {len(both):,} overlapping minutes: |HL close / Binance mark - 1| median {diff.median():.3f}%, "
          f"p99 {diff.quantile(.99):.3f}%, max {diff.max():.3f}%")
    hl_moves, _ = mark_moves(os.path.join(DATA, "hyperliquid", "eth_candles_1m.csv"))
    bn_recent = bn[bn.time.isin(hl.time)]
    bn_recent.to_csv(os.path.join(OUT, "_tmp_bn_overlap.csv"), index=False)
    bn_moves, _ = mark_moves(os.path.join(OUT, "_tmp_bn_overlap.csv"))
    os.remove(os.path.join(OUT, "_tmp_bn_overlap.csv"))
    for label, _, minutes in WINDOWS[:4]:
        if not minutes:
            continue
        print(f"  {label:7} p99 rise HL {np.percentile(hl_moves[label][0], 99) * 100:.3f}% vs Binance mark "
              f"{np.percentile(bn_moves[label][0], 99) * 100:.3f}%; p1 fall HL {np.percentile(hl_moves[label][1], 1) * 100:.3f}% "
              f"vs {np.percentile(bn_moves[label][1], 1) * 100:.3f}%")

    all_moves = {"Morpho wstETH/USDT oracle": oracle, "ETH mark price (Binance proxy for Hyperliquid)": mark}
    stats = pd.DataFrame(summarize(oracle, "morpho_oracle") + summarize(mark, "eth_mark"))
    stats.to_csv(os.path.join(OUT, "price_move_stats.csv"), index=False)
    plot(all_moves, os.path.join(OUT, "price_move_histograms.png"))

    show = stats[["source", "window", "zero_move_share", "down_p99", "down_p99.9", "down_max", "up_p99", "up_p99.9", "up_max"]].copy()
    for c in show.columns[2:]:
        show[c] = (show[c] * 100).map(lambda v: f"{v:+.2f}%" if c != "zero_move_share" else f"{v:.0f}%")
    print("\n" + show.to_string(index=False))
    print(f"\nWrote {os.path.join(OUT, 'price_move_stats.csv')} and price_move_histograms.png")


if __name__ == "__main__":
    main()
