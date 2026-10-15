"""Were the largest drops preceded by a large price move? Tests simple volatility alerts.

An alert fires at a completed minute when ETH's move within the trailing lookback window,
    highest 1m high / lowest 1m low - 1      (Binance ETHUSDT perp mark price)
reaches a threshold. Lookbacks: 5, 10, 15, 30, 60, 240 min; thresholds 1-5%. The alert
stays active for a hold period (24 h) after the last firing. Only completed minutes count,
so an alert is known at time t only if its minute closed before t.

The drops are the largest falls of the Morpho wstETH/USDT oracle (the price the lending
leg is liquidated on): the worst 1-hour window starting at each block, one episode per
day. For each drop, the market (Binance) fall usually starts earlier than the oracle's,
so both start times are tested:
  - oracle start: first block of the worst 1-hour oracle window
  - market start: first minute of the worst 1-hour market window within 6 h of it

Per setting:
  - alerts over the whole period (firings more than 1 h apart count separately) and
    distinct episodes with the 24 h hold, share of time in alert
  - for each top drop: warned before the market / oracle start? how long before?
    If not, how late the first alert came and how much of the oracle fall was done by then
  - worst oracle fall that happens before an alert fires: from any block with no alert
    active, the lowest oracle price until the alert fires or 1 hour passes. This is
    what tighter "calm" buffers would have to absorb before the position can de-risk
  - the largest move in each lookback during the 24 h before each top drop

Usage:
    python 2_exploratory/crash_prewarning.py
"""

import os

import numpy as np
import pandas as pd

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "output", "crash_prewarning")
LOOKBACKS = [5, 10, 15, 30, 60, 240]          # minutes
THRESHOLDS = [0.01, 0.02, 0.03, 0.04, 0.05]
HOLD_MIN = 24 * 60
DROP_BLOCKS = 300                              # 1 hour of 12 s blocks
DROP_BLOCKS_10M = 50
N_DROPS = 10
EPISODE_GAP_BLOCKS = 7200                      # one drop per day
MARKET_SEARCH_S = 6 * 3600


def forward_min(x, w):
    """Lowest value over the w points starting at each index (NaN where the window runs off the end)."""
    return pd.Series(x[::-1]).rolling(w, min_periods=w).min().to_numpy()[::-1]


def load():
    z = np.load(os.path.join(DATA, "morpho", "oracle_wsteth_usdt_blocks.npz"))
    meta = np.load(os.path.join(DATA, "morpho", "block_meta.npz"))
    po, ts = z["price"].astype(np.float64), meta["timestamp"].astype(np.int64)
    mk = pd.read_csv(os.path.join(DATA, "binance", "ethusdt_mark_1m.csv"))
    mk.index = pd.to_datetime(mk["time"], utc=True)
    mk_t = ((mk.index - pd.Timestamp(0, tz="UTC")).total_seconds()).to_numpy().astype(np.int64)
    ok = ~np.isnan(po) & (ts >= mk_t[0]) & (ts < mk_t[-1] + 60)
    return po[ok], ts[ok], mk, mk_t


def top_drops(po, ts, mk, mk_t):
    """Largest 1-hour oracle falls, one per day, with the matching market fall."""
    fall_1h = forward_min(po, DROP_BLOCKS) / po - 1
    fall_10m = forward_min(po, DROP_BLOCKS_10M) / po - 1
    # market: worst 1-hour fall starting at each minute (close at the start, lowest low in the next hour)
    lo_fwd = forward_min(mk["low"].to_numpy(float), 60)
    mk_fall = lo_fwd / mk["close"].to_numpy(float) - 1
    order = np.argsort(np.nan_to_num(fall_1h, nan=0.0))
    picked = []
    for i in order:
        if len(picked) == N_DROPS:
            break
        if all(abs(i - j) > EPISODE_GAP_BLOCKS for j in picked):
            picked.append(i)
    rows = []
    for rank, i in enumerate(picked, 1):
        k = i + int(np.argmin(po[i:i + DROP_BLOCKS]))
        # worst 10-minute oracle fall inside the episode (6 h either side)
        lo, hi = i - 1800, i + 1800
        j10 = lo + int(np.nanargmin(fall_10m[lo:hi]))
        sel = (mk_t >= ts[i] - MARKET_SEARCH_S) & (mk_t <= ts[i] + MARKET_SEARCH_S)
        jm = np.flatnonzero(sel)[int(np.nanargmin(mk_fall[sel]))]
        rows.append(dict(rank=rank, oracle_start=ts[i], oracle_start_utc=pd.Timestamp(ts[i], unit="s"),
                         oracle_fall_1h=fall_1h[i], oracle_trough_utc=pd.Timestamp(ts[k], unit="s"),
                         oracle_fall_10m=fall_10m[j10], oracle_10m_start_utc=pd.Timestamp(ts[j10], unit="s"),
                         market_start=mk_t[jm], market_start_utc=pd.Timestamp(mk_t[jm], unit="s"),
                         market_fall_1h=mk_fall[jm], block_idx=i))
    return pd.DataFrame(rows)


def triggers(mk, lookback, thr):
    """Close times (s) of the minutes where the trailing-window move reaches thr."""
    w = f"{lookback}min"
    move = mk["high"].rolling(w).max() / mk["low"].rolling(w).min() - 1
    t_open = ((mk.index - pd.Timestamp(0, tz="UTC")).total_seconds()).to_numpy().astype(np.int64)
    return t_open[move.to_numpy() >= thr] + 60, move


def alert_active(trig_close, t, hold_s):
    """For each time t: was an alert fired (minute closed at or before t) within the last hold_s?"""
    k = np.searchsorted(trig_close, t, side="right") - 1
    last = np.where(k >= 0, trig_close[np.clip(k, 0, None)], -10**12)
    return (t - last) <= hold_s, last


def hold_sensitivity(po, ts, mk, drops, settings=((60, 0.05), (60, 0.04), (30, 0.04), (15, 0.03), (10, 0.03)),
                     holds_h=(6, 12, 24, 48, 72)):
    rows = []
    for lb, thr in settings:
        tc, _ = triggers(mk, lb, thr)
        for h in holds_h:
            act, _ = alert_active(tc, ts, h * 3600)
            fall_pre = forward_min(np.where(act, np.inf, po), DROP_BLOCKS) / po - 1
            fall_pre[act] = np.nan
            warned = [bool(alert_active(tc, np.array([t]), h * 3600)[0][0]) for t in drops.market_start]
            rows.append(dict(lookback_min=lb, threshold=thr, hold_h=h, pct_time_alert=act.mean(),
                             episodes=int(1 + (np.diff(tc) > h * 3600).sum()), warned_of10=sum(warned),
                             warned_top3="".join("W" if w else "-" for w in warned[:3]),
                             worst_fall_before_alert=np.nanmin(fall_pre)))
    return pd.DataFrame(rows).round(4)


def preceding_moves(mk, drops):
    """Largest trailing-window move (high/low - 1) in the 24 h, 6 h and 1 h before each drop's market start."""
    t_close = ((mk.index - pd.Timestamp(0, tz="UTC")).total_seconds()).to_numpy().astype(np.int64) + 60
    rows = []
    for lb in LOOKBACKS:
        w = f"{lb}min"
        move = (mk["high"].rolling(w).max() / mk["low"].rolling(w).min() - 1).to_numpy()
        for d in drops.itertuples():
            row = dict(drop_rank=d.rank, lookback_min=lb)
            for span_h in (24, 6, 1):
                sel = np.flatnonzero((t_close <= d.market_start) & (t_close > d.market_start - span_h * 3600))
                k = sel[np.nanargmax(move[sel])]
                row[f"max_{span_h}h"] = move[k]
                if span_h == 24:
                    row["max_24h_h_before"] = (d.market_start - t_close[k]) / 3600
            rows.append(row)
    out = pd.DataFrame(rows).sort_values(["drop_rank", "lookback_min"])
    return out.round(4)


def main():
    os.makedirs(OUT, exist_ok=True)
    po, ts, mk, mk_t = load()
    span_s = ts[-1] - ts[0]
    drops = top_drops(po, ts, mk, mk_t)
    print("Largest 1-hour Morpho oracle falls (one per day):")
    with pd.option_context("display.width", 250, "display.float_format", lambda v: f"{v:.4f}"):
        print(drops.drop(columns=["oracle_start", "market_start", "block_idx"]).to_string(index=False))
    drops.to_csv(os.path.join(OUT, "top_drops.csv"), index=False)

    fall_1h = forward_min(po, DROP_BLOCKS) / po - 1
    hold_s = HOLD_MIN * 60
    rows, per_drop = [], []
    for lb in LOOKBACKS:
        for thr in THRESHOLDS:
            tc, _ = triggers(mk, lb, thr)
            # distinct alerts: firings more than 1 h apart; episodes: more than the hold apart
            n_alerts = int(1 + (np.diff(tc) > 3600).sum()) if len(tc) else 0
            n_episodes = int(1 + (np.diff(tc) > hold_s).sum()) if len(tc) else 0
            act_blk, _ = alert_active(tc, ts, hold_s)
            # Blocks inside an alert are excluded from the window (alerts last >= the hold, far longer than
            # 1 h, so a window cannot skip over one into the next calm stretch).
            fall_pre = forward_min(np.where(act_blk, np.inf, po), DROP_BLOCKS) / po - 1
            fall_pre[act_blk] = np.nan
            j = np.flatnonzero(~np.isnan(fall_pre))
            worst_pre = fall_pre[j].min() if len(j) else np.nan
            worst_pre_at = pd.Timestamp(ts[j[np.argmin(fall_pre[j])]], unit="s") if len(j) else None
            row = dict(lookback_min=lb, threshold=thr, alerts=n_alerts, episodes_24h=n_episodes,
                       pct_time_alert=act_blk.mean(), worst_fall_before_alert=worst_pre, worst_fall_before_alert_at=worst_pre_at)
            for d in drops.itertuples():
                for label, t0 in (("market", d.market_start), ("oracle", d.oracle_start)):
                    on, last = alert_active(tc, np.array([t0]), hold_s)
                    lead_h = (t0 - last[0]) / 3600 if on[0] else np.nan
                    # first firing within the hold before t0: how long the alert had been building
                    first = tc[(tc <= t0) & (tc >= t0 - hold_s)]
                    first_h = (t0 - first[0]) / 3600 if len(first) else np.nan
                    late_min, done = np.nan, np.nan
                    if not on[0]:
                        after = tc[tc > t0]
                        if len(after):
                            late_min = (after[0] - t0) / 60
                            # share of the 1-hour oracle fall already done when the alert came
                            b = np.searchsorted(ts, after[0])
                            i0 = d.block_idx
                            seg_min = np.nanmin(po[i0:i0 + DROP_BLOCKS])
                            done = min(1.0, (po[i0] - np.nanmin(po[i0:max(b, i0 + 1)])) / (po[i0] - seg_min))
                    per_drop.append(dict(lookback_min=lb, threshold=thr, drop_rank=d.rank, start=label,
                                         warned=bool(on[0]), last_alert_h_before=lead_h, first_alert_h_before=first_h,
                                         first_alert_min_after=late_min, share_of_fall_done=done))
                row[f"d{d.rank}_mkt"] = bool(alert_active(tc, np.array([d.market_start]), hold_s)[0][0])
                row[f"d{d.rank}_orc"] = bool(alert_active(tc, np.array([d.oracle_start]), hold_s)[0][0])
            rows.append(row)
    res = pd.DataFrame(rows)
    pdrop = pd.DataFrame(per_drop)
    res.to_csv(os.path.join(OUT, "settings.csv"), index=False)
    pdrop.to_csv(os.path.join(OUT, "per_drop.csv"), index=False)

    res["warned_mkt_of10"] = res[[f"d{k}_mkt" for k in range(1, N_DROPS + 1)]].sum(axis=1)
    res["warned_orc_of10"] = res[[f"d{k}_orc" for k in range(1, N_DROPS + 1)]].sum(axis=1)
    cols = ["lookback_min", "threshold", "alerts", "episodes_24h", "pct_time_alert", "d1_mkt", "d1_orc", "d2_mkt", "d2_orc",
            "warned_mkt_of10", "warned_orc_of10", "worst_fall_before_alert", "worst_fall_before_alert_at"]
    print(f"\nAlert settings ({span_s / 86400:.0f} days; hold {HOLD_MIN // 60} h). dN_mkt/orc = alert active when drop N's "
          "market / oracle fall started")
    with pd.option_context("display.width", 250, "display.max_rows", 100, "display.float_format", lambda v: f"{v:.4f}"):
        print(res[cols].to_string(index=False))
        for r in (1, 2):
            print(f"\nDrop {r} detail:")
            print(pdrop[pdrop.drop_rank == r].drop(columns=["drop_rank"]).to_string(index=False))
        # compact view: every top drop under each setting, relative to the market fall's start.
        # "W 2.5h" = alert active, last firing 2.5 h before; "L 38m 29%" = first alert 38 min after the
        # start, by which time 29% of the 1-hour oracle fall had happened
        m = pdrop[pdrop.start == "market"].copy()
        late = m.first_alert_min_after <= 60
        m["cell"] = np.where(m.warned, "W " + m.last_alert_h_before.round(1).astype(str) + "h",
                             np.where(late, "L " + m.first_alert_min_after.round(0).astype("Int64").astype(str) + "m "
                                      + (m.share_of_fall_done * 100).round(0).astype("Int64").astype(str) + "%", "miss"))
        grid = m.pivot_table(index=["lookback_min", "threshold"], columns="drop_rank", values="cell", aggfunc="first")
        print("\nEach top drop, market start (W = warned, last firing h before; L = late, min after start, % of oracle fall done):")
        print(grid.to_string())
        grid.to_csv(os.path.join(OUT, "drop_grid.csv"))
        print("\nHold length (how long an alert stays active after the last firing):")
        hs = hold_sensitivity(po, ts, mk, drops)
        print(hs.to_string(index=False))
        hs.to_csv(os.path.join(OUT, "hold_sensitivity.csv"), index=False)
        print("\nLargest move in each lookback during the 24 h before each top drop's market start:")
        pre = preceding_moves(mk, drops)
        print(pre.to_string(index=False))
        pre.to_csv(os.path.join(OUT, "preceding_moves.csv"), index=False)
    print(f"\nWrote {OUT}/top_drops.csv, settings.csv, per_drop.csv, drop_grid.csv, preceding_moves.csv")


if __name__ == "__main__":
    main()
