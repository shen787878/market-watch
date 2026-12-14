#!/usr/bin/env python3
"""SMC assisted-discretionary candidate scanner (OFFLINE / NOT LIVE).
Model fixed per brief (2026-12-12): HTF bias (D1+H4 BOS + EMA20/60) -> premium/discount (H4 swing 50%)
-> liquidity sweep (PDH/PDL, Asian H/L, H1 EQH/EQL) -> CHoCH w/ displacement (body>=1*ATR14) + 3-bar FVG
-> OB/FVG overlap limit entry at PROXIMAL edge of the overlap -> stop beyond sweep extreme + 0.1*ATR
-> target = nearest untaken opposing liquidity, RR>=2 -> London/NY killzones only, +/-30 min major US data.
Non-repainting: pivots are used only after confirmation (n bars later); HTF values only from fully closed HTF bars;
a candidate is emitted at the close of the bar where all conditions first become true and is never revised.
No keys, no orders, no Telegram.
"""
import os, json, numpy as np, pandas as pd
from numba import njit
HERE = os.path.dirname(os.path.abspath(__file__)); ST = os.path.dirname(HERE)
M1, M5, M15, H1, H4 = 60_000, 300_000, 900_000, 3_600_000, 14_400_000
PIV_N = 2
GOLD_EQ, CRYPTO_EQ = 550.0, 142.0
CFG = {  # fixed parameters (not tuned on results)
    "sweep_window_bars": {"M15": 12, "M5": 24},      # CHoCH must come within 3h (M15) / 2h (M5) of the sweep
    "expiry_bars": {"M15": 8, "M5": 12},             # limit order valid 2h (M15) / 1h (M5) after signal
    "eq_tol_atr": 0.10,                              # H1 equal highs/lows tolerance = 0.1 * ATR14(H1)
    "eq_lookback_h1": 72,
    "stop_buf_atr": 0.10,
    "min_rr": 2.0,
    "touch_atr": 0.10,                               # v0.2: OB-FVG gap <= 0.1*ATR counts as touching
    "news_pad_min": 30,
    "asia_ny": (20, 24),                             # Asian range 20:00-24:00 New York
    "kz_ny": ((2, 5), (7, 10)),
    "max_hold_h": 48,
    "diag_skip": (),   # DIAGNOSTIC ONLY (charts/funnel): e.g. ("bias","pd","rr"). Must be () in any live use.
}

def ema(x, n): return pd.Series(x).ewm(span=n, adjust=False).mean().to_numpy()
def atr(df, n=14):
    pc = df.close.shift(); tr = pd.concat([df.high - df.low, (df.high - pc).abs(), (df.low - pc).abs()], axis=1).max(axis=1)
    return tr.ewm(alpha=1 / n, adjust=False).mean().to_numpy()

def resample(df, ms, offset=0):
    k = (df.ts - offset) // ms * ms + offset; g = df.groupby(k)
    out = pd.DataFrame({"ts": g.ts.first() * 0 + g.ts.first().index, "open": g.open.first(), "high": g.high.max(),
                        "low": g.low.min(), "close": g.close.last(),
                        "volume": g.volume.sum(min_count=1) if "volume" in df else 0.0}).reset_index(drop=True)
    out["ts"] = out.ts.astype("int64"); return out

def ny(ts): return pd.to_datetime(np.asarray(ts), unit="ms", utc=True).tz_convert("America/New_York")
def day_id(ts, gold):
    if gold:  # trading day rolls at 17:00 New York
        d = ny(ts) + pd.Timedelta(hours=7)
        return (d.tz_localize(None).normalize().as_unit("ms").asi8 // 86_400_000)
    return np.asarray(ts) // 86_400_000

@njit(cache=True)
def fractals(h, l, n):
    N = len(h); ph = np.zeros(N, np.bool_); pl = np.zeros(N, np.bool_)
    for j in range(n, N - n):
        a = True; b = True
        for k in range(j - n, j + n + 1):
            if k == j: continue
            if (k < j and h[k] >= h[j]) or (k > j and h[k] > h[j]): a = False
            if (k < j and l[k] <= l[j]) or (k > j and l[k] < l[j]): b = False
        ph[j] = a; pl[j] = b
    return ph, pl

@njit(cache=True)
def structure(h, l, c, ph, pl, n):
    """At close of bar t (pivots confirmed through j=t-n): last BOS dir, last swing high / low values."""
    N = len(c); d = np.zeros(N, np.int64); SH = np.full(N, np.nan); SL = np.full(N, np.nan)
    sh = np.nan; sl = np.nan; shb = True; slb = True; cur = 0
    for t in range(N):
        j = t - n
        if j >= 0:
            if ph[j]: sh = h[j]; shb = False
            if pl[j]: sl = l[j]; slb = False
        if not shb and c[t] > sh: cur = 1; shb = True
        if not slb and c[t] < sl: cur = -1; slb = True
        d[t] = cur; SH[t] = sh; SL[t] = sl
    return d, SH, SL

def htf_state(df, ms):
    ph, pl = fractals(df.high.values, df.low.values, PIV_N)
    d, SH, SL = structure(df.high.values, df.low.values, df.close.values, ph, pl, PIV_N)
    e20, e60 = ema(df.close.values, 20), ema(df.close.values, 60)
    em = np.where(e20 > e60, 1, np.where(e20 < e60, -1, 0))
    return pd.DataFrame({"end": df.ts.values + ms, "bos": d, "ema": em, "sh": SH, "sl": SL})

def asof(state, t):
    """index of last HTF bar fully closed at time t."""
    return np.searchsorted(state.end.values, t, side="right") - 1

def load_events():
    ev = []
    p1 = os.path.join(ST, "research", "results", "round17_filters", "calendar_events.csv")
    if os.path.exists(p1): ev += pd.read_csv(p1).ts_ms.astype("int64").tolist()
    p2 = os.path.join(ST, "econ_calendar_major.json")
    if os.path.exists(p2): ev += [int(e["ts_ms"]) for e in json.load(open(p2))["events"]]
    return np.array(sorted(set(ev)), dtype=np.int64)
EVENTS = load_events()

def in_kz(t):
    x = ny([t])[0]; h = x.hour + x.minute / 60
    return any(a <= h < b for a, b in CFG["kz_ny"])
def near_news(t):
    pad = CFG["news_pad_min"] * 60_000
    i = np.searchsorted(EVENTS, t - pad); return i < len(EVENTS) and EVENTS[i] <= t + pad

def h1_eq_levels(h1, gold):
    """For each H1 bar index (as of its close): list of (price, side, formed_ts) equal highs/lows, untaken."""
    ph, pl = fractals(h1.high.values, h1.low.values, PIV_N); a = atr(h1); H, L, T = h1.high.values, h1.low.values, h1.ts.values
    out = []
    for t in range(len(h1)):
        lv = []; jmax = t - PIV_N; lo = max(0, t - CFG["eq_lookback_h1"])
        if jmax > lo:
            tol = CFG["eq_tol_atr"] * a[t]
            hi_idx = [j for j in range(lo, jmax + 1) if ph[j]][-6:]; lo_idx = [j for j in range(lo, jmax + 1) if pl[j]][-6:]
            for idx, side, arr in ((hi_idx, 1, H), (lo_idx, -1, L)):
                for x in range(len(idx)):
                    for y in range(x + 1, len(idx)):
                        j1, j2 = idx[x], idx[y]
                        if abs(arr[j1] - arr[j2]) <= tol:
                            lvl = max(arr[j1], arr[j2]) if side == 1 else min(arr[j1], arr[j2])
                            seg = H[j2 + 1:t + 1] if side == 1 else L[j2 + 1:t + 1]
                            taken = len(seg) and ((seg.max() > lvl) if side == 1 else (seg.min() < lvl))
                            if not taken: lv.append((lvl, side, int(T[j2])))
        out.append(lv)
    return out, ph, pl

def build(base, symbol):
    """base: closed 1m (gold) or 15m (crypto) OHLC with ts in ms (bar open)."""
    gold = symbol == "XAUUSD"
    if "volume" not in base: base = base.assign(volume=0.0)
    base = base[["ts", "open", "high", "low", "close", "volume"]].sort_values("ts").reset_index(drop=True)
    F = {"gold": gold, "symbol": symbol, "base": base, "base_ms": M1 if gold else M15}
    F["M15"] = base if not gold else resample(base, M15)
    if gold: F["M5"] = resample(base, M5)
    F["H1"] = resample(base, H1); F["H4"] = resample(base, H4)
    did = day_id(F["H1"].ts.values, gold); g = F["H1"].groupby(did)
    D1 = pd.DataFrame({"day": g.ts.first().index, "ts": g.ts.first().values, "open": g.open.first().values, "high": g.high.max().values,
                       "low": g.low.min().values, "close": g.close.last().values, "end": g.ts.last().values + H1})
    # v0.3 (live-use fix): a day only counts as CLOSED at its nominal end, so a partial current day is never treated as a closed PDH/PDL day.
    if gold:   # day d ends 17:00 New York on date d
        nom = pd.to_datetime(D1.day.values * 86_400_000 + 17 * 3_600_000, unit="ms").tz_localize("America/New_York", ambiguous="NaT", nonexistent="shift_forward").tz_convert("UTC")
        nom = nom.as_unit("ms").asi8.astype("int64")
    else: nom = D1.day.values.astype("int64") * 86_400_000 + 86_400_000
    D1["end"] = np.maximum(D1.end.values, nom)
    F["D1"] = D1
    F["sH4"] = htf_state(F["H4"], H4)
    sd = htf_state(D1.rename(columns={}), 0); sd["end"] = D1.end.values; F["sD1"] = sd
    F["eq"], F["h1ph"], F["h1pl"] = h1_eq_levels(F["H1"], gold)
    F["h1atr"] = atr(F["H1"])
    return F

def bias_at(F, t):
    """v0.2: H4-only gate (H4 BOS dir == H4 EMA20/60 alignment). D1 is info only (label), never a gate."""
    i4 = asof(F["sH4"], t); i1 = asof(F["sD1"], t)
    if i4 < 60: return 0, None
    a = F["sH4"].iloc[i4]
    if i1 >= 60:
        b = F["sD1"].iloc[i1]; dl = f"D1(info) BOS{'+' if b.bos>0 else '-'} EMA{'+' if b.ema>0 else '-'}"
    else: dl = "D1(info) n/a"
    lab = f"H4 BOS{'+' if a.bos>0 else '-'} EMA{'+' if a.ema>0 else '-'} | {dl}"
    if a.bos == 1 and a.ema == 1: return 1, (lab, a.sh, a.sl)
    if a.bos == -1 and a.ema == -1: return -1, (lab, a.sh, a.sl)
    return 0, (lab, a.sh, a.sl)

def liquidity(F, t, side):
    """Untaken liquidity levels known at time t. side=-1 sell-side (lows), +1 buy-side (highs). -> [(price, type, from_ts)]"""
    gold = F["gold"]; D1 = F["D1"]; out = []
    di = np.searchsorted(D1.end.values, t, side="right") - 1      # last closed day
    if di >= 0:
        cur_start = D1.end.values[di]
        out.append((D1.high.values[di] if side == 1 else D1.low.values[di], "PDH" if side == 1 else "PDL", int(cur_start)))
    x = ny([t])[0]; a0, a1 = CFG["asia_ny"]
    d0 = (x - pd.Timedelta(hours=x.hour, minutes=x.minute, seconds=x.second))  # 00:00 NY today
    s_ = int((d0 - pd.Timedelta(hours=24 - a0)).value // 1_000_000); e_ = int(d0.value // 1_000_000)
    if t >= e_:
        b = F["base"]; i0, i1 = np.searchsorted(b.ts.values, [s_, e_])
        if i1 - i0 > 5:
            seg = b.iloc[i0:i1]
            out.append((seg.high.max() if side == 1 else seg.low.min(), "AsiaH" if side == 1 else "AsiaL", e_))
    hi = np.searchsorted(F["H1"].ts.values + H1, t, side="right") - 1
    if hi >= 0:
        for lvl, sd, fts in F["eq"][hi]:
            if sd == side: out.append((lvl, "H1 EQH" if side == 1 else "H1 EQL", int(F["H1"].ts.values[hi] + H1)))
    return out

def opposing_targets(F, t, side):
    """buy-side (side=+1) or sell-side liquidity for targets: PDH/L, Asia, H1 EQ, latest confirmed H1 + H4 swing."""
    L = liquidity(F, t, side)
    H1d = F["H1"]; hi = np.searchsorted(H1d.ts.values + H1, t, side="right") - 1
    arr = F["h1ph"] if side == 1 else F["h1pl"]; vals = H1d.high.values if side == 1 else H1d.low.values
    for j in range(hi - PIV_N, max(0, hi - 120), -1):
        if arr[j]: L.append((vals[j], "H1 swing"+("H" if side==1 else "L"), 0))
    i4 = asof(F["sH4"], t)
    if i4 >= 0:
        v = F["sH4"].sh.values[i4] if side == 1 else F["sH4"].sl.values[i4]
        if np.isfinite(v): L.append((v, "H4 swing"+("H" if side==1 else "L"), 0))
    return L

FUNNEL = {}
def _f(k): FUNNEL[k] = FUNNEL.get(k, 0) + 1
def scan_tf(F, tf, t_from=None, t_to=None):
    """Walk LTF bars; return candidates whose signal bar closes in [t_from, t_to]."""
    gold = F["gold"]; ms = M15 if tf == "M15" else M5; d = F[tf]
    O, Hh, Ll, C, T = d.open.values, d.high.values, d.low.values, d.close.values, d.ts.values
    VOL = d.volume.values.astype(float)
    def volx(i):   # INFO ONLY: volume / mean of prior 20 bars (same TF), bar i itself excluded
        pm = VOL[max(0, i - 20):i].mean() if i > 0 else 0.0
        return round(float(VOL[i] / pm), 2) if pm > 0 else None
    A = atr(d); ph, pl = fractals(Hh, Ll, PIV_N); W = CFG["sweep_window_bars"][tf]
    N = len(d); res = []; used_sweeps = set()
    i_start = 200 if t_from is None else max(200, np.searchsorted(T, t_from - (W + 30) * ms))
    for s in range(i_start, N):
        te = T[s] + ms                                  # sweep bar close
        # quick killzone proximity: sweep within [kz_start-1h, kz_end)
        x = ny([T[s]])[0]; hh = x.hour + x.minute / 60
        if not any(a - 1 <= hh < b for a, b in CFG["kz_ny"]): continue
        if gold and x.dayofweek >= 5: continue
        for side in (1, -1):                           # 1 = long setup (sweep sell-side lows)
            lv = liquidity(F, te - ms, -side)          # levels known before the sweep bar opened
            hit = None
            for lvl, typ, fts in lv:
                if side == 1 and Ll[s] < lvl and C[s] > lvl:
                    i0 = np.searchsorted(T, fts); seg = Ll[i0:s]
                    if len(seg) == 0 or seg.min() >= lvl: hit = (lvl, typ); break
                if side == -1 and Hh[s] > lvl and C[s] < lvl:
                    i0 = np.searchsorted(T, fts); seg = Hh[i0:s]
                    if len(seg) == 0 or seg.max() <= lvl: hit = (lvl, typ); break
            if hit is None: continue
            key = (side, s)
            if key in used_sweeps: continue
            _f("1_sweep")
            ext = Ll[s] if side == 1 else Hh[s]
            # CHoCH search
            for c in range(s + 1, min(N, s + W + 1)):
                # sweep extreme must hold
                if (side == 1 and Ll[c] < ext) or (side == -1 and Hh[c] > ext):
                    break
                jj = c - 1 - PIV_N; piv = None
                for j in range(jj, max(s - 60, 0), -1):
                    if (side == 1 and ph[j]) or (side == -1 and pl[j]): piv = j; break
                if piv is None: continue
                lvlc = Hh[piv] if side == 1 else Ll[piv]
                if not ((side == 1 and C[c] > lvlc) or (side == -1 and C[c] < lvlc)): continue
                # first close beyond -> CHoCH bar. require displacement on this bar
                _f("2_choch")
                body = (C[c] - O[c]) * side
                if body < A[c - 1]:
                    used_sweeps.add(key); break
                _f("3_displacement")
                # OB: last opposite candle in [s, c-1]
                ob = None
                for k in range(c - 1, s - 1, -1):
                    if (C[k] - O[k]) * side < 0: ob = k; break
                if ob is None: used_sweeps.add(key); break
                _f("4_ob")
                ob_lo, ob_hi = Ll[ob], Hh[ob]
                found = None
                for sig in (c, c + 1):
                    if sig >= N: break
                    if sig == c + 1 and ((side == 1 and Ll[sig] < ext) or (side == -1 and Hh[sig] > ext)): break
                    best = None
                    for k in range(ob + 1, sig):        # FVG centred on k needs bar k+1 <= sig
                        if side == 1 and Ll[k + 1] > Hh[k - 1]: f_lo, f_hi = Hh[k - 1], Ll[k + 1]
                        elif side == -1 and Hh[k + 1] < Ll[k - 1]: f_lo, f_hi = Hh[k + 1], Ll[k - 1]
                        else: continue
                        gap = max(f_lo - ob_hi, ob_lo - f_hi, 0.0)           # 0 = overlap, >0 = distance between OB and FVG edges
                        if gap > CFG["touch_atr"] * A[sig]: continue
                        o_lo, o_hi = min(ob_lo, f_lo), max(ob_hi, f_hi)      # entry zone = UNION of OB and FVG
                        if best is None or gap < best[5] or (gap == best[5] and k > best[4]): best = (o_lo, o_hi, f_lo, f_hi, k, gap)
                    if best: found = (sig, best); break
                used_sweeps.add(key)
                if not found: break
                _f("5_ob_fvg_overlap_or_touch")
                sig, (o_lo, o_hi, f_lo, f_hi, kf, gap_) = found
                tsig = T[sig] + ms
                if t_from is not None and tsig < t_from: break
                if t_to is not None and tsig > t_to: break
                if not in_kz(tsig - 1): break
                _f("6_killzone")
                if near_news(tsig): break
                _f("7_news_ok")
                if gold and ny([tsig - 1])[0].dayofweek >= 5: break
                bdir, binfo = bias_at(F, tsig)
                if bdir != side and "bias" not in CFG["diag_skip"]: break
                _f("8_h4_bias")
                entry = o_hi if side == 1 else o_lo
                stop = ext - side * CFG["stop_buf_atr"] * A[sig]
                dist = (entry - stop) * side
                if dist <= 0: break
                if binfo is None: break
                lab, h4sh, h4sl = binfo
                if not (np.isfinite(h4sh) and np.isfinite(h4sl) and h4sh > h4sl): break
                eqm = (h4sh + h4sl) / 2
                if ((side == 1 and entry >= eqm) or (side == -1 and entry <= eqm)) and "pd" not in CFG["diag_skip"]: break
                _f("9_premium_discount")
                taken = Hh[s:sig + 1].max() if side == 1 else Ll[s:sig + 1].min()
                tg = [(p, ty) for p, ty, _ in opposing_targets(F, tsig, side) if (p - taken) * side > 0]
                if not tg: break
                tp, tty = min(tg, key=lambda z: (z[0] - entry) * side)
                rr = (tp - entry) * side / dist
                _f("10_target_found")
                if rr < CFG["min_rr"] and "rr" not in CFG["diag_skip"]: break
                _f("11_rr>=2")
                cand = make_cand(F, tf, side, hit, T[s], T[c] + ms, (ob_lo, ob_hi), (f_lo, f_hi), (o_lo, o_hi), entry, stop, tp, tty, rr, tsig, lab, eqm, ms)
                # INFO ONLY (not a gate): fib retracement of entry inside impulse leg = sweep extreme -> displacement extreme (bars s..sig, all closed)
                lex = Hh[s:sig + 1].max() if side == 1 else Ll[s:sig + 1].min()
                leg = (lex - ext) * side
                fib = (lex - entry) * side / leg if leg > 0 else float("nan")
                cand["fib_level"] = round(float(fib), 3); cand["in_ote"] = bool(0.618 <= fib <= 0.79)
                cand["sweep_vol_x"] = volx(s); cand["disp_vol_x"] = volx(c); cand["vol_type"] = "tick" if gold else "real"
                cand["impulse_leg"] = [round(float(ext), 4), round(float(lex), 4)]
                res.append(cand)
                break
    return res

def make_cand(F, tf, side, hit, t_sweep, t_choch, ob, fvg, ov, entry, stop, tp, tty, rr, tsig, lab, eqm, ms):
    gold = F["gold"]; dist = abs(entry - stop)
    c = {"symbol": "XAUUSD" if gold else F["symbol"], "broker_symbol": "GOLD# (XM)" if gold else F["symbol"] + " (Bitget USDT-M)",
         "direction": "long" if side == 1 else "short", "timeframe": tf,
         "sweep_level": round(hit[0], 4), "sweep_type": hit[1], "sweep_time": int(t_sweep), "choch_time": int(t_choch),
         "signal_time": int(tsig), "htf_bias": lab, "h4_eq": round(eqm, 4),
         "ob_zone": [round(ob[0], 4), round(ob[1], 4)], "fvg_zone": [round(fvg[0], 4), round(fvg[1], 4)],
         "entry_zone": [round(ov[0], 4), round(ov[1], 4)], "entry_rule": "limit @ proximal edge of OB∪FVG (overlap or touch<=0.1ATR)",
         "entry": round(entry, 4), "stop": round(stop, 4), "target": round(tp, 4), "target_type": tty, "rr": round(rr, 2),
         "expiry_time": int(tsig + CFG["expiry_bars"][tf] * ms)}
    if gold:
        pts = dist; c["stop_points"] = round(pts, 2); c["risk_pct_at_0.01lot_550U"] = round(pts / GOLD_EQ * 100, 2)
        lots = np.floor(GOLD_EQ * 0.01 / pts) / 100   # 0.01 lot = 1 USD/pt
        c["size_1pct"] = f"{lots:.2f} lot" if lots >= 0.01 else f"不可执行: 0.01手=风险{pts/GOLD_EQ*100:.2f}%"
        c["executable_1pct"] = bool(lots >= 0.01)
    else:
        pct = dist / entry * 100; qty = CRYPTO_EQ * 0.01 / dist
        c["stop_pct"] = round(pct, 3); c["size_1pct"] = f"{qty:.6g} {F['symbol'][:-4]} (名义 {qty*entry:.1f}U, 约{qty*entry/CRYPTO_EQ:.1f}x)"
        c["executable_1pct"] = True
    return c

def find_candidates(symbol, base, only_latest=True, t_from=None, t_to=None, F=None):
    """Live entry point. base = closed candles (gold 1m, crypto 15m). Returns candidates whose signal fired on the
    latest closed bar (only_latest) or within [t_from, t_to]."""
    if F is None: F = build(base, symbol)
    tfs = ["M15", "M5"] if F["gold"] else ["M15"]
    if only_latest:
        last = int(F["base"].ts.values[-1] + F["base_ms"]); t_from = last - M15; t_to = last
    out = []
    for tf in tfs: out += scan_tf(F, tf, t_from, t_to)
    # de-duplicate: same symbol+direction+sweep time -> keep earliest signal (M15 preferred on tie)
    out.sort(key=lambda c: (c["signal_time"], c["timeframe"] != "M15")); seen = set(); ded = []
    for c in out:
        k = (c["direction"], c["sweep_time"] // M15)
        if k in seen: continue
        seen.add(k); ded.append(c)
    return ded

def load_gold(start="2021-01-01"):
    import glob
    fs = {}
    for d in [os.path.join(ST, "research", "data", "dukascopy_xau", "days"), os.path.join(HERE, "cache", "xau_days")]:
        for f in glob.glob(os.path.join(d, "*.csv.gz")): fs[os.path.basename(f)] = f
    keys = sorted(k for k in fs if k[:8] >= start.replace("-", ""))
    dfs = []
    for k in keys:
        try: x = pd.read_csv(fs[k])
        except Exception: continue
        if len(x): dfs.append(x)
    if not dfs: raise RuntimeError("没有黄金 1 分钟数据")
    df = pd.concat(dfs).drop_duplicates("ts").sort_values("ts").reset_index(drop=True)
    return df

def load_crypto(sym):
    return pd.read_csv(os.path.join(HERE, "cache", f"{sym}_15m.csv.gz"))
