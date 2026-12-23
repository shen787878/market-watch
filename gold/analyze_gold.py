#!/usr/bin/env python3
"""Fetch real gold data and compute the multi-timeframe condition checklist."""
import json
import time
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path
import numpy as np
import pandas as pd

MYT = timezone(timedelta(hours=8))
OUT_DIR = Path(__file__).resolve().parent.parent / "site" / "gold"

TF_META = {
    "5m":  {"label": "M5",  "group": "intraday", "window": 3, "bar_ms": 5 * 60_000,   "win_desc": "近3根收盘K（15分钟）"},
    "15m": {"label": "M15", "group": "intraday", "window": 3, "bar_ms": 15 * 60_000,  "win_desc": "近3根收盘K（45分钟）"},
    "30m": {"label": "M30", "group": "intraday", "window": 3, "bar_ms": 30 * 60_000,  "win_desc": "近3根收盘K（1.5小时）"},
    "1H":  {"label": "H1",  "group": "intraday", "window": 3, "bar_ms": 60 * 60_000,  "win_desc": "近3根收盘K（3小时）"},
    "2H":  {"label": "H2",  "group": "swing",    "window": 4, "bar_ms": 120 * 60_000, "win_desc": "近4根收盘K（8小时）"},
    "4H":  {"label": "H4",  "group": "swing",    "window": 3, "bar_ms": 240 * 60_000, "win_desc": "近3根收盘K（12小时）"},
    "1D":  {"label": "D1",  "group": "swing",    "window": 2, "bar_ms": 1440 * 60_000,"win_desc": "近2根收盘K（2个交易日）"},
}

CONDITIONS = [
    {"id": "sweep_up",      "name": "扫上方流动性",     "cat": "流动性"},
    {"id": "sweep_down",    "name": "扫下方流动性",     "cat": "流动性"},
    {"id": "macd_bear_div", "name": "MACD 顶背离",      "cat": "MACD"},
    {"id": "macd_bull_div", "name": "MACD 底背离",      "cat": "MACD"},
    {"id": "mom_up_weak",   "name": "上涨动能减弱",     "cat": "MACD"},
    {"id": "mom_down_weak", "name": "下跌动能减弱",     "cat": "MACD"},
    {"id": "macd_zero",     "name": "MACD 回到零轴",    "cat": "MACD"},
    {"id": "macd_golden",   "name": "MACD 金叉",        "cat": "MACD"},
    {"id": "macd_death",    "name": "MACD 死叉",        "cat": "MACD"},
    {"id": "choch",         "name": "结构 CHoCH",       "cat": "结构"},
    {"id": "bos",           "name": "结构 BOS",         "cat": "结构"},
    {"id": "ob_fvg",        "name": "回踩 OB / FVG",    "cat": "SMC"},
    {"id": "sr_touch",      "name": "触及关键支撑/阻力", "cat": "位置"},
    {"id": "ema_touch",     "name": "触及均线 EMA",     "cat": "位置"},
    {"id": "fib_retrace",   "name": "斐波那契回撤",     "cat": "斐波那契"},
    {"id": "vol_spike",     "name": "放量 (≥1.8x)",     "cat": "量能"},
]


def fetch_json(url, timeout=15):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_swissquote_spot():
    url = "https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD"
    data = fetch_json(url)
    for item in data:
        prices = item.get("spreadProfilePrices") or []
        if prices:
            p = prices[0]
            bid, ask = float(p["bid"]), float(p["ask"])
            return {
                "bid": round(bid, 2),
                "ask": round(ask, 2),
                "mid": round((bid + ask) / 2.0, 2),
                "ts_ms": int(item.get("ts") or time.time() * 1000),
            }
    raise RuntimeError("No Swissquote XAU/USD quote")


def fetch_bitget_candles(granularity, need_bars=260):
    base = "https://api.bitget.com/api/v2/mix/market/candles"
    hist = "https://api.bitget.com/api/v2/mix/market/history-candles"
    j = fetch_json(f"{base}?symbol=XAUUSDT&productType=USDT-FUTURES&granularity={granularity}&limit=200")
    rows = j.get("data") or []
    all_rows = {int(r[0]): r for r in rows}
    if len(all_rows) < need_bars and rows:
        oldest_ts = min(all_rows.keys())
        try:
            j2 = fetch_json(f"{hist}?symbol=XAUUSDT&productType=USDT-FUTURES&granularity={granularity}&endTime={oldest_ts}&limit=200")
            for r in (j2.get("data") or []):
                all_rows[int(r[0])] = r
        except Exception:
            pass
    ordered = [all_rows[k] for k in sorted(all_rows.keys())]
    df = pd.DataFrame(ordered, columns=["ts", "open", "high", "low", "close", "vol", "quote_vol"])
    for c in ["open", "high", "low", "close", "vol", "quote_vol"]:
        df[c] = df[c].astype(float)
    df["ts"] = df["ts"].astype(np.int64)
    return df


def fmt_time(ts_ms, tf):
    dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=MYT)
    if tf in ("5m", "15m", "30m", "1H"):
        return dt.strftime("%H:%M")
    if tf in ("2H", "4H"):
        return dt.strftime("%m-%d %H:%M")
    return dt.strftime("%m-%d")


def calc_indicators(df):
    close = df["close"]
    high = df["high"]
    low = df["low"]
    prev_close = close.shift(1)
    tr = pd.concat([
        (high - low),
        (high - prev_close).abs(),
        (low - prev_close).abs(),
    ], axis=1).max(axis=1)
    df["atr14"] = tr.rolling(14).mean()
    ema12 = close.ewm(span=12, adjust=False).mean()
    ema26 = close.ewm(span=26, adjust=False).mean()
    df["dif"] = ema12 - ema26
    df["dea"] = df["dif"].ewm(span=9, adjust=False).mean()
    df["hist"] = df["dif"] - df["dea"]
    for n in (20, 60, 120, 200):
        if len(df) >= n:
            df[f"ema{n}"] = close.ewm(span=n, adjust=False).mean()
        else:
            df[f"ema{n}"] = np.nan
    df["vol_sma20"] = df["vol"].shift(1).rolling(20).mean()
    return df


def fractal_pivots(df, left=2, right=2):
    highs = df["high"].values
    lows = df["low"].values
    n = len(df)
    ph, pl = [], []
    for i in range(left, n - right):
        h = highs[i]
        l = lows[i]
        if h > highs[i - left:i].max() and h >= highs[i + 1:i + right + 1].max():
            ph.append(i)
        if l < lows[i - left:i].min() and l <= lows[i + 1:i + right + 1].min():
            pl.append(i)
    return ph, pl


def evaluate_tf(df_closed, tf, ref_levels):
    """Evaluate all 16 conditions on closed candles within the TF's recency window."""
    df = calc_indicators(df_closed.copy().reset_index(drop=True))
    n = len(df)
    win = TF_META[tf]["window"]
    win_start = max(0, n - win)
    res = {c["id"]: None for c in CONDITIONS}

    def hit(ts_ms, price, tag=""):
        return {
            "time": fmt_time(ts_ms, tf),
            "price": round(float(price), 1),
            "tag": tag,
        }

    # Precompute pivots (2-bar for liquidity/MACD, 3-bar for structure)
    ph2, pl2 = fractal_pivots(df, left=2, right=2)
    ph3, pl3 = fractal_pivots(df, left=3, right=3)

    # 1 & 2. Liquidity sweeps (prior swing high/low, PDH/PDL, PWH/PWL)
    # Check most recent bar in window first so we show the freshest hit
    for i in range(n - 1, win_start - 1, -1):
        bar = df.iloc[i]
        ts_ms = int(bar["ts"])
        # Candidate high levels: prior unswept swing highs (from i-80 to i-4) + PDH/PWH
        if res["sweep_up"] is None:
            cand_highs = []
            for p in ph2:
                if i - 80 <= p <= i - 4:
                    lvl = float(df["high"].iloc[p])
                    # ensure not already swept between p+1 and i-1
                    if df["high"].iloc[p + 1:i].max() < lvl:
                        cand_highs.append((lvl, "前高"))
            if tf != "1D":
                if ref_levels.get("pdh"):
                    cand_highs.append((ref_levels["pdh"], "前日高"))
                if ref_levels.get("pwh"):
                    cand_highs.append((ref_levels["pwh"], "上周高"))
            for lvl, lbl in sorted(cand_highs, key=lambda x: -x[0]):
                if bar["high"] > lvl and bar["close"] < lvl:
                    res["sweep_up"] = hit(ts_ms, lvl, lbl)
                    break

        if res["sweep_down"] is None:
            cand_lows = []
            for p in pl2:
                if i - 80 <= p <= i - 4:
                    lvl = float(df["low"].iloc[p])
                    if df["low"].iloc[p + 1:i].min() > lvl:
                        cand_lows.append((lvl, "前低"))
            if tf != "1D":
                if ref_levels.get("pdl"):
                    cand_lows.append((ref_levels["pdl"], "前日低"))
                if ref_levels.get("pwl"):
                    cand_lows.append((ref_levels["pwl"], "上周低"))
            for lvl, lbl in sorted(cand_lows, key=lambda x: x[0]):
                if bar["low"] < lvl and bar["close"] > lvl:
                    res["sweep_down"] = hit(ts_ms, lvl, lbl)
                    break

    # 3, 4, 5, 6. MACD divergence & momentum weakening
    # A 2-bar pivot at index p is confirmed at bar p+2.
    # It falls in the window if confirmation bar (p+2) is in [win_start, n-1].
    # Bearish div / 上涨动能减弱 from last two pivot highs
    if len(ph2) >= 2:
        p2 = ph2[-1]
        if p2 + 2 >= win_start:
            # Find prior pivot high at least 4 bars earlier and within 60 bars
            priors = [p for p in ph2[:-1] if 4 <= p2 - p <= 60]
            if priors:
                p1 = priors[-1]
                h1, h2 = float(df["high"].iloc[p1]), float(df["high"].iloc[p2])
                # Local MACD DIF peak within +-1 bar of pivot
                m1 = float(df["dif"].iloc[max(0, p1 - 1):p1 + 2].max())
                m2 = float(df["dif"].iloc[max(0, p2 - 1):p2 + 2].max())
                ts_ms = int(df["ts"].iloc[p2])
                if h2 > h1 and m2 < m1 and m1 > 0:
                    res["macd_bear_div"] = hit(ts_ms, h2, "价新高/MACD低")
                elif h2 < h1 and m2 < m1 and m1 > 0:
                    res["mom_up_weak"] = hit(ts_ms, h2, "双低点衰减")

    # Bullish div / 下跌动能减弱 from last two pivot lows
    if len(pl2) >= 2:
        p2 = pl2[-1]
        if p2 + 2 >= win_start:
            priors = [p for p in pl2[:-1] if 4 <= p2 - p <= 60]
            if priors:
                p1 = priors[-1]
                l1, l2 = float(df["low"].iloc[p1]), float(df["low"].iloc[p2])
                m1 = float(df["dif"].iloc[max(0, p1 - 1):p1 + 2].min())
                m2 = float(df["dif"].iloc[max(0, p2 - 1):p2 + 2].min())
                ts_ms = int(df["ts"].iloc[p2])
                if l2 < l1 and m2 > m1 and m1 < 0:
                    res["macd_bull_div"] = hit(ts_ms, l2, "价新低/MACD高")
                elif l2 > l1 and m2 > m1 and m1 < 0:
                    res["mom_down_weak"] = hit(ts_ms, l2, "双抬高·非背离")

    # 7, 8, 9. MACD zero-axis return, golden cross, death cross
    for i in range(n - 1, max(1, win_start) - 1, -1):
        d_now, d_prev = float(df["dif"].iloc[i]), float(df["dif"].iloc[i - 1])
        e_now, e_prev = float(df["dea"].iloc[i]), float(df["dea"].iloc[i - 1])
        atr = float(df["atr14"].iloc[i]) if not np.isnan(df["atr14"].iloc[i]) else 1.0
        ts_ms = int(df["ts"].iloc[i])
        px = float(df["close"].iloc[i])

        if res["macd_zero"] is None:
            prior_far = df["dif"].iloc[max(0, i - 15):i].abs().max()
            crossed_zero = (d_prev <= 0 < d_now) or (d_prev >= 0 > d_now)
            near_zero = abs(d_now) <= 0.08 * atr and abs(d_prev) > 0.08 * atr
            if (crossed_zero or near_zero) and prior_far > 0.25 * atr:
                res["macd_zero"] = hit(ts_ms, px, "上穿0轴" if d_now >= 0 else "下穿0轴" if crossed_zero else "贴近0轴")

        if res["macd_golden"] is None and d_prev <= e_prev and d_now > e_now:
            res["macd_golden"] = hit(ts_ms, px, "0轴上" if d_now > 0 else "0轴下")

        if res["macd_death"] is None and d_prev >= e_prev and d_now < e_now:
            res["macd_death"] = hit(ts_ms, px, "0轴上" if d_now > 0 else "0轴下")

    # 10 & 11. Market Structure: CHoCH and BOS (based on 3-bar swing pivots)
    # Track evolving structural trend across the chart
    trend = 0  # +1 bull, -1 bear
    last_sh = None
    last_sl = None
    ph3_set = set(ph3)
    pl3_set = set(pl3)
    for i in range(6, n):
        # Confirm pivot 3 bars back
        if (i - 3) in ph3_set:
            last_sh = float(df["high"].iloc[i - 3])
        if (i - 3) in pl3_set:
            last_sl = float(df["low"].iloc[i - 3])
        c = float(df["close"].iloc[i])
        ts_ms = int(df["ts"].iloc[i])
        if last_sh is not None and c > last_sh:
            ev = "choch" if trend == -1 else "bos"
            if i >= win_start:
                res[ev] = hit(ts_ms, last_sh, f"{'CHoCH' if ev=='choch' else 'BOS'}多")
            trend = 1
            last_sh = None  # consumed until next swing high forms
        elif last_sl is not None and c < last_sl:
            ev = "choch" if trend == 1 else "bos"
            if i >= win_start:
                res[ev] = hit(ts_ms, last_sl, f"{'CHoCH' if ev=='choch' else 'BOS'}空")
            trend = -1
            last_sl = None

    # 12. Retest of unmitigated Order Block (OB) or unfilled FVG
    # Collect unfilled FVGs and unmitigated OBs formed from n-60 to win_start-1
    zones = []
    scan_lo = max(2, n - 60)
    for j in range(scan_lo, max(scan_lo, win_start)):
        # Bullish FVG: bar[j-2].high < bar[j].low
        if df["high"].iloc[j - 2] < df["low"].iloc[j]:
            z_lo, z_hi = float(df["high"].iloc[j - 2]), float(df["low"].iloc[j])
            atr = float(df["atr14"].iloc[j]) if not np.isnan(df["atr14"].iloc[j]) else 1.0
            if z_hi - z_lo >= 0.15 * atr:
                # Unfilled before win_start: no bar in [j+1, win_start-1] closed below z_lo or deeply filled
                if j + 1 >= win_start or df["low"].iloc[j + 1:win_start].min() > z_hi:
                    zones.append(("FVG多", z_lo, z_hi))
        # Bearish FVG: bar[j-2].low > bar[j].high
        if df["low"].iloc[j - 2] > df["high"].iloc[j]:
            z_lo, z_hi = float(df["high"].iloc[j]), float(df["low"].iloc[j - 2])
            atr = float(df["atr14"].iloc[j]) if not np.isnan(df["atr14"].iloc[j]) else 1.0
            if z_hi - z_lo >= 0.15 * atr:
                if j + 1 >= win_start or df["high"].iloc[j + 1:win_start].max() < z_lo:
                    zones.append(("FVG空", z_lo, z_hi))
        # Order block: strong displacement candle at j (body > 1.5*ATR) preceded by opposite candle at j-1
        atr = float(df["atr14"].iloc[j]) if not np.isnan(df["atr14"].iloc[j]) else 1.0
        body = float(df["close"].iloc[j] - df["open"].iloc[j])
        prev_body = float(df["close"].iloc[j - 1] - df["open"].iloc[j - 1])
        if body > 1.5 * atr and prev_body < 0:
            z_lo, z_hi = float(df["low"].iloc[j - 1]), float(df["open"].iloc[j - 1])
            if j + 1 >= win_start or df["low"].iloc[j + 1:win_start].min() > z_hi:
                zones.append(("OB多", z_lo, z_hi))
        elif body < -1.5 * atr and prev_body > 0:
            z_lo, z_hi = float(df["open"].iloc[j - 1]), float(df["high"].iloc[j - 1])
            if j + 1 >= win_start or df["high"].iloc[j + 1:win_start].max() < z_lo:
                zones.append(("OB空", z_lo, z_hi))

    for i in range(n - 1, win_start - 1, -1):
        lo_i, hi_i = float(df["low"].iloc[i]), float(df["high"].iloc[i])
        ts_ms = int(df["ts"].iloc[i])
        for lbl, z_lo, z_hi in reversed(zones):
            if lo_i <= z_hi and hi_i >= z_lo:
                res["ob_fvg"] = hit(ts_ms, (z_lo + z_hi) / 2.0, lbl)
                break
        if res["ob_fvg"] is not None:
            break

    # 13. Touch of key Support / Resistance (clustered multi-touch pivots + PDH/PDL/PWH/PWL)
    atr_last = float(df["atr14"].iloc[-1]) if not np.isnan(df["atr14"].iloc[-1]) else 2.0
    sr_levels = []
    # Cluster swing highs and lows from last 150 bars (before win_start)
    piv_vals = [float(df["high"].iloc[p]) for p in ph2 if max(0, n - 150) <= p < win_start]
    piv_vals += [float(df["low"].iloc[p]) for p in pl2 if max(0, n - 150) <= p < win_start]
    piv_vals.sort()
    clusters = []
    for v in piv_vals:
        if clusters and abs(v - clusters[-1][-1]) <= 0.35 * atr_last:
            clusters[-1].append(v)
        else:
            clusters.append([v])
    for cl in clusters:
        if len(cl) >= 2:
            sr_levels.append((float(np.mean(cl)), f"关键位({len(cl)}触)"))
    if tf != "1D":
        for k, lbl in [("pdh", "前日高"), ("pdl", "前日低"), ("pwh", "上周高"), ("pwl", "上周低")]:
            if ref_levels.get(k):
                sr_levels.append((ref_levels[k], lbl))

    tol_sr = 0.20 * atr_last
    for i in range(n - 1, win_start - 1, -1):
        lo_i, hi_i, cl_i = float(df["low"].iloc[i]), float(df["high"].iloc[i]), float(df["close"].iloc[i])
        ts_ms = int(df["ts"].iloc[i])
        for lvl, lbl in sr_levels:
            if (lo_i - tol_sr) <= lvl <= (hi_i + tol_sr):
                side = "支撑" if cl_i >= lvl else "阻力"
                tag = lbl if lbl.startswith(("前日", "上周")) else side
                res["sr_touch"] = hit(ts_ms, lvl, tag)
                break
        if res["sr_touch"] is not None:
            break

    # 14. Touch of EMA20 / EMA60 / EMA120 / EMA200
    for i in range(n - 1, win_start - 1, -1):
        lo_i, hi_i = float(df["low"].iloc[i]), float(df["high"].iloc[i])
        atr = float(df["atr14"].iloc[i]) if not np.isnan(df["atr14"].iloc[i]) else atr_last
        tol = 0.10 * atr
        ts_ms = int(df["ts"].iloc[i])
        touched = []
        for ema_n in (200, 120, 60, 20):
            val = df[f"ema{ema_n}"].iloc[i]
            if not np.isnan(val) and (lo_i - tol) <= val <= (hi_i + tol):
                touched.append((ema_n, float(val)))
        if touched:
            # Show the highest-period EMA touched (and note if multiple)
            top_n, top_val = touched[0]
            tag = f"EMA{top_n}" if len(touched) == 1 else f"EMA{top_n}+"
            res["ema_touch"] = hit(ts_ms, top_val, tag)
            break

    # 15. Volume spike (>= 1.8x SMA20 volume)
    for i in range(n - 1, win_start - 1, -1):
        v = float(df["vol"].iloc[i])
        v_avg = df["vol_sma20"].iloc[i]
        if not np.isnan(v_avg) and v_avg > 0 and v >= 1.8 * v_avg:
            ratio = v / v_avg
            res["vol_spike"] = hit(int(df["ts"].iloc[i]), float(df["close"].iloc[i]), f"{ratio:.1f}x")
            break

    return res


def build_observation(group, rows, tfs_order):
    """Build one neutral, factual observation sentence for the active tab (never a trade call)."""
    hits = []
    res_names = []
    for r in rows:
        tfs_hit = [TF_META[tf]["label"] for tf in tfs_order if r["cells"].get(tf)]
        if tfs_hit:
            hits.append((r["id"], r["name"], tfs_hit))
            if r["resonance"]:
                res_names.append(r["name"])
                res_names.append(r["name"])

    scope = "日内（M5–H1）" if group == "intraday" else "波段（H2–D1）"
    if not hits:
        return f"{scope}当前有效窗口内暂无条件触发，盘面处于观察状态。"

    hit_ids = {h[0] for h in hits}
    has_sweep = bool(hit_ids & {"sweep_up", "sweep_down"})
    has_struct = bool(hit_ids & {"choch", "bos"})
    has_div = bool(hit_ids & {"macd_bear_div", "macd_bull_div"})

    parts = []
    top_summary = "、".join(f"{name}({'/'.join(tfs)})" for _, name, tfs in hits[:3])
    parts.append(f"{scope}已触发 {len(hits)} 项条件，包括 {top_summary}")
    if has_sweep and not has_struct:
        parts.append("已见流动性扫荡，但尚未出现 CHoCH/BOS 结构确认")
    elif not has_sweep and has_struct:
        parts.append("已有结构变化，但未伴随近期流动性扫荡")
    elif not has_sweep and not has_struct:
        parts.append("暂未见流动性扫荡与结构确认")
    if res_names:
        parts.append(f"其中「{'、'.join(res_names[:2])}」出现跨周期共振")
    return "；".join(parts) + "。以上仅为客观条件记录，不构成进场指令。"


def main():
    now_ms = int(time.time() * 1000)
    now_myt = datetime.fromtimestamp(now_ms / 1000.0, tz=MYT)

    spot = fetch_swissquote_spot()
    tfs = ["5m", "15m", "30m", "1H", "2H", "4H", "1D"]
    raw_dfs = {tf: fetch_bitget_candles(tf, need_bars=260) for tf in tfs}

    bg_last = float(raw_dfs["5m"]["close"].iloc[-1])
    basis = round(bg_last - spot["mid"], 2)

    # Align OHLC to Swissquote spot reference by subtracting basis, drop unclosed last bar
    closed_dfs = {}
    for tf, df in raw_dfs.items():
        aligned = df.iloc[:-1].copy().reset_index(drop=True)
        for col in ("open", "high", "low", "close"):
            aligned[col] = aligned[col] - basis
        closed_dfs[tf] = aligned

    # Compute PDH, PDL, PWH, PWL from completed 1D bars
    d1 = closed_dfs["1D"]
    ref_levels = {}
    if len(d1) >= 2:
        ref_levels["pdh"] = round(float(d1["high"].iloc[-1]), 2)
        ref_levels["pdl"] = round(float(d1["low"].iloc[-1]), 2)
    if len(d1) >= 7:
        # Prior 5 trading days as previous week range
        prev_wk = d1.iloc[-7:-2]
        ref_levels["pwh"] = round(float(prev_wk["high"].max()), 2)
        ref_levels["pwl"] = round(float(prev_wk["low"].min()), 2)

    # Evaluate each TF
    tf_results = {tf: evaluate_tf(closed_dfs[tf], tf, ref_levels) for tf in tfs}
    tf_adds = {tf: compute_additions(closed_dfs[tf], tf, spot["mid"]) for tf in tfs}
    for tf in tfs:
        tf_results[tf]["fib_retrace"] = tf_adds[tf]["fib"]

    # Build rows with cross-timeframe resonance check
    rows = []
    for cond in CONDITIONS:
        cid = cond["id"]
        cells = {tf: tf_results[tf][cid] for tf in tfs}
        hit_tfs = [tf for tf in tfs if cells[tf] is not None]
        # Resonance: condition triggered on >= 2 distinct timeframes (higher + lower)
        resonance = len(hit_tfs) >= 2
        res_tfs = [TF_META[tf]["label"] for tf in hit_tfs] if resonance else []
        rows.append({
            "id": cid,
            "name": cond["name"],
            "cat": cond["cat"],
            "cells": cells,
            "resonance": resonance,
            "resonance_tfs": res_tfs,
        })

    # Compute today's change from today's open (spot-aligned)
    today_open = float(raw_dfs["1D"]["open"].iloc[-1]) - basis
    chg_pts = round(spot["mid"] - today_open, 2)
    chg_pct = round((chg_pts / today_open) * 100.0, 2) if today_open else 0.0

    age_sec = max(0, int((now_ms - spot["ts_ms"]) / 1000))
    fresh = age_sec <= 300

    out = {
        "updated_myt": now_myt.strftime("%Y-%m-%d %H:%M:%S MYT"),
        "updated_short": now_myt.strftime("%m-%d %H:%M MYT"),
        "updated_ms": now_ms,
        "fresh": fresh,
        "age_sec": age_sec,
        "price": {
            "display": spot["mid"],
            "bid": spot["bid"],
            "ask": spot["ask"],
            "chg_pts": chg_pts,
            "chg_pct": chg_pct,
            "bitget_raw": round(bg_last, 2),
            "basis": basis,
            "caliber_badge": "Swissquote 现货",
            "source_note": f"现货参考 Swissquote XAU/USD（{spot['mid']:.2f}）；K 线取 Bitget XAUUSDT 永续减实时基差 {basis:+.2f} 对齐现货；非 XM 直接报价，与 XM GOLD# 可能差几个点",
        },
        "ref_levels": ref_levels,
        "bars_count": {tf: len(closed_dfs[tf]) for tf in tfs},
        "uncomputed": [
            "D1 周期 EMA200 未计算（Bitget XAUUSDT 日线历史仅 180 根，不足 200 根；D1 的 EMA20/60/120 及 M5–H4 全部四条均线均已正常计算）"
        ],
        "windows": {
            "intraday": "日内有效窗：各周期最近 3 根已收盘 K 线（M5=15m / M15=45m / M30=1.5h / H1=3h），过期自动清空",
            "swing": "波段有效窗：H2 近 4 根（8h）· H4 近 3 根（12h）· D1 近 2 根已收盘 K 线",
        },
        "states": {
            "structure": {tf: tf_adds[tf]["structure"] for tf in tfs},
            "ema_align": {tf: tf_adds[tf]["ema_align"] for tf in tfs},
            "equal": {tf: tf_adds[tf]["equal"] for tf in tfs},
        },
        "fib_info": {tf: tf_adds[tf]["fib_info"] for tf in tfs},
        "observations": {
            "intraday": build_observation("intraday", rows, ["5m", "15m", "30m", "1H"]),
            "swing": build_observation("swing", rows, ["2H", "4H", "1D"]),
        },
        "rows": rows,
    }

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    (OUT_DIR / "data.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"Saved {OUT_DIR / 'data.json'} at {out['updated_myt']}")
    print(f"Price: {spot['mid']:.2f} (chg {chg_pts:+.2f} / {chg_pct:+.2f}%), Bitget={bg_last:.2f}, basis={basis:+.2f}")
    print(f"Ref levels: {ref_levels}")
    print("True checks:")
    for r in rows:
        hits = {TF_META[tf]["label"]: v for tf, v in r["cells"].items() if v is not None}
        if hits:
            res_flag = f" [共振: {'+'.join(r['resonance_tfs'])}]" if r["resonance"] else ""
            print(f"  - {r['name']}{res_flag}: " + ", ".join(f"{k}={v['time']}@{v['price']}({v['tag']})" for k, v in hits.items()))
    print("Intraday obs:", out["observations"]["intraday"])
    print("Swing obs:", out["observations"]["swing"])



def alternating_pivots(df, ph, pl):
    """Merge 3-bar fractal pivots into an alternating high/low sequence: [(idx, 'H'|'L', price)]."""
    pts = [(p, "H", float(df["high"].iloc[p])) for p in ph] + [(p, "L", float(df["low"].iloc[p])) for p in pl]
    pts.sort(key=lambda x: (x[0], 0 if x[1] == "H" else 1))
    seq = []
    for p in pts:
        if seq and seq[-1][0] == p[0]:
            continue  # outside bar that is both; skip ambiguous
        if seq and seq[-1][1] == p[1]:
            if (p[1] == "H" and p[2] >= seq[-1][2]) or (p[1] == "L" and p[2] <= seq[-1][2]):
                seq[-1] = p
            continue
        seq.append(p)
    return seq


def compute_additions(df_closed, tf, price_now):
    """Four agreed additions: structure direction, EMA alignment, Fibonacci retracement, equal highs/lows."""
    df = calc_indicators(df_closed.copy().reset_index(drop=True))
    n = len(df)
    win = TF_META[tf]["window"]
    win_start = max(0, n - win)
    atr = float(df["atr14"].iloc[-1]) if not np.isnan(df["atr14"].iloc[-1]) else 2.0
    ph3, pl3 = fractal_pivots(df, left=3, right=3)
    seq = alternating_pivots(df, ph3, pl3)

    # --- 3. Structure direction (persistent state) ---
    hs = [p for p in seq if p[1] == "H"]
    ls = [p for p in seq if p[1] == "L"]
    structure = {"dir": "unknown", "label": "数据不足", "detail": ""}
    if len(hs) >= 2 and len(ls) >= 2:
        hh = hs[-1][2] > hs[-2][2]
        hl = ls[-1][2] > ls[-2][2]
        if hh and hl:
            structure = {"dir": "bull", "label": "偏多", "detail": "HH·HL"}
        elif (not hh) and (not hl):
            structure = {"dir": "bear", "label": "偏空", "detail": "LH·LL"}
        else:
            structure = {"dir": "range", "label": "震荡", "detail": ("HH" if hh else "LH") + "·" + ("HL" if hl else "LL")}
        structure["last_high"] = round(hs[-1][2], 1)
        structure["last_low"] = round(ls[-1][2], 1)

    # --- 2. EMA20/60/120 alignment (persistent state) ---
    e20, e60, e120 = (df[f"ema{k}"].iloc[-1] for k in (20, 60, 120))
    if any(np.isnan(v) for v in (e20, e60, e120)):
        ema_align = {"dir": "unknown", "label": "未计算"}
    elif e20 > e60 > e120:
        ema_align = {"dir": "bull", "label": "多头排列"}
    elif e20 < e60 < e120:
        ema_align = {"dir": "bear", "label": "空头排列"}
    else:
        ema_align = {"dir": "mixed", "label": "交错"}
    if ema_align["dir"] != "unknown":
        ema_align.update({"ema20": round(float(e20), 1), "ema60": round(float(e60), 1), "ema120": round(float(e120), 1)})

    # --- 1. Fibonacci retracement of latest confirmed swing (event within window) ---
    fib = None
    fib_info = None
    if len(seq) >= 2:
        a, b = seq[-2], seq[-1]
        if a[1] == "L" and b[1] == "H":
            leg = "up"
            lo, hi = a[2], b[2]
        elif a[1] == "H" and b[1] == "L":
            leg = "down"
            hi, lo = a[2], b[2]
        else:
            leg = None
        if leg and hi > lo:
            rng = hi - lo
            levels = {}
            for r in (0.382, 0.5, 0.618, 0.786):
                levels[r] = hi - r * rng if leg == "up" else lo + r * rng
            ote_a = hi - 0.618 * rng if leg == "up" else lo + 0.618 * rng
            ote_b = hi - 0.786 * rng if leg == "up" else lo + 0.786 * rng
            ote_lo, ote_hi = min(ote_a, ote_b), max(ote_a, ote_b)
            fib_info = {
                "leg": leg,
                "swing_low": round(lo, 1),
                "swing_high": round(hi, 1),
                "levels": {str(r): round(v, 1) for r, v in levels.items()},
                "ote": [round(ote_lo, 1), round(ote_hi, 1)],
            }
            tol = 0.10 * atr
            for i in range(n - 1, win_start - 1, -1):
                lo_i, hi_i, cl_i = float(df["low"].iloc[i]), float(df["high"].iloc[i]), float(df["close"].iloc[i])
                touched = [(r, v) for r, v in levels.items() if (lo_i - tol) <= v <= (hi_i + tol)]
                if not touched:
                    continue
                r, v = min(touched, key=lambda x: abs(x[1] - cl_i))
                in_ote = r in (0.618, 0.786) or (ote_lo - tol <= cl_i <= ote_hi + tol)
                tag = ("0.5" if r == 0.5 else f"{r:.3f}") + (" OTE" if in_ote else "")
                fib = {
                    "time": fmt_time(int(df["ts"].iloc[i]), tf),
                    "price": round(float(v), 1),
                    "tag": tag,
                    "ratio": r,
                    "ote": bool(in_ote or r in (0.618, 0.786)),
                    "leg": leg,
                }
                break

    # --- 4. Equal highs / equal lows, only while unswept (persistent state) ---
    eq_tol = 0.12 * atr
    lookback = 120
    eq_items = []

    def unswept_equal(piv_idx, col, is_high):
        piv = [p for p in piv_idx if p >= n - lookback]
        best = None
        for x in range(len(piv)):
            for y in range(x + 1, len(piv)):
                p1, p2 = piv[x], piv[y]
                if p2 - p1 < 3:
                    continue
                v1, v2 = float(df[col].iloc[p1]), float(df[col].iloc[p2])
                if abs(v1 - v2) > eq_tol:
                    continue
                lvl = max(v1, v2) if is_high else min(v1, v2)
                after = df[col].iloc[p2 + 1:]
                if len(after):
                    if is_high and float(after.max()) > lvl:
                        continue
                    if (not is_high) and float(after.min()) < lvl:
                        continue
                if best is None or p2 > best[0]:
                    best = (p2, lvl, p1)
        return best

    eh = unswept_equal(ph3, "high", True)
    el = unswept_equal(pl3, "low", False)
    if eh:
        eq_items.append({"kind": "等高", "price": round(eh[1], 1), "time": fmt_time(int(df["ts"].iloc[eh[0]]), tf)})
    if el:
        eq_items.append({"kind": "等低", "price": round(el[1], 1), "time": fmt_time(int(df["ts"].iloc[el[0]]), tf)})

    return {
        "structure": structure,
        "ema_align": ema_align,
        "fib": fib,
        "fib_info": fib_info,
        "equal": eq_items,
    }

if __name__ == "__main__":
    main()
