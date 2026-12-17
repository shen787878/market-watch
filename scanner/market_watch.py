#!/usr/bin/env python3
"""market_watch.py — 盘面提醒（仅提醒，非信号）: broad discretionary-assist scanner. Alert-only: never places orders, never uses exchange keys, never sends Telegram.
Detects (closed candles only): liquidity sweeps, CHoCH/BOS, FVG/OB return, SNR test/break/retest, MACD(+RSI) divergence & H4 zero-axis, volume spikes,
EMA 20/60/120/200 tests/crosses, double top/bottom. Merges events of one zone into one message per symbol; push tier vs journal tier.
Usage: python3 market_watch.py [--dry-run|--no-send] [--quiet] [--asof 'YYYY-MM-DD HH:MM' (MYT)] [--symbols XAUUSD,BTCUSDT]   (details: README_market_watch.md)"""
import os, sys, json, math, argparse, tempfile, time
import numpy as np, pandas as pd
from numba import njit
HERE = os.path.dirname(os.path.abspath(__file__)); ST = os.path.dirname(HERE)
sys.path.insert(0, HERE); sys.path.insert(0, ST)
import smc_assist as S, smc_data as D

M15, H1, H4, DAY = 900_000, 3_600_000, 14_400_000, 86_400_000
TFMS = {"M15": M15, "H1": H1, "H4": H4}
TFM = {"M15": 0.5, "H1": 1.0, "H4": 1.8}               # timeframe weight multiplier
SYMBOLS = ["XAUUSD", "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT"]
PIV = 3                                                 # fractal half-width (pivot confirmed PIV bars later)
VALID = {"M15": 2 * H1, "H1": 6 * H1, "H4": 16 * H1}   # how long an event stays usable as confluence context
GEN_WIN = {"M15": 7 * H1, "H1": 16 * H1, "H4": 40 * H1}  # live: regenerate events only this far back
COOL = {"M15": 2 * H1, "H1": 4 * H1, "H4": 8 * H1}     # per (tf,type,dir,sub) repeat suppression
TRIG = {"sweep_ref", "sweep_eq", "choch", "div_reg", "div_hid", "macd_zero_ret", "dtb_break"}   # event types that may trigger a push (M15: only choch / div_reg)
M15_TRIG = {"choch", "div_reg"}
CFG = {"push_score": 10.5, "push_min_cats": 2, "new_w_min": 1.0, "journal_score": 6.0, "cluster_atr": 1.5, "push_cooldown_min": 180, "new_lb_min": 45,
       "disp_atr": 1.0, "vol_x": {"M15": 3.0, "H1": 2.5, "H4": 2.0}, "stale_min": 45}
CACHE = os.path.join(HERE, "mw_cache"); os.makedirs(CACHE, exist_ok=True)
STATE = os.path.join(HERE, "market_watch_state.json"); JOURNAL = os.path.join(HERE, "market_watch_journal.jsonl")
UA = {"User-Agent": "Mozilla/5.0"}
LAST = {}; ERRORS = []; WANT_CTX = False      # dashboard exporter hooks: per-symbol context of the last scan (filled only when it asks)
MIN_PEN = 0.05
FVG_MIN = {"M15": 0.7, "H1": 0.5, "H4": 0.5}; ZONE_LB = {"M15": 96, "H1": 72, "H4": 30}; SW_LB = {"M15": 96, "H1": 72, "H4": 48}

def P(x):
    if x is None or x != x: return "n/a"
    a = abs(x)
    return f"{x:.1f}" if a >= 10000 else f"{x:.2f}" if a >= 100 else f"{x:.3f}" if a >= 10 else f"{x:.4f}" if a >= 1 else f"{x:.5f}"
def myt(ms): return pd.to_datetime(ms, unit="ms", utc=True).tz_convert(D.MYT).strftime("%m-%d %H:%M")

# ============================== data ==============================
def agg(df, key, start):
    g = pd.DataFrame({"k": key, "s": start, "o": df.open.values, "h": df.high.values, "l": df.low.values, "c": df.close.values, "v": df.volume.values}).groupby("k", sort=True)
    out = pd.DataFrame({"ts": g.s.first(), "open": g.o.first(), "high": g.h.max(), "low": g.l.min(), "close": g.c.last(), "volume": g.v.sum(min_count=1)}).reset_index(drop=True)
    out["ts"] = out.ts.astype("int64"); return out

def ny_off_ms(ts):
    idx = pd.to_datetime(ts, unit="ms", utc=True).tz_convert("America/New_York")
    return idx.tz_localize(None).as_unit("ms").asi8 - np.asarray(ts, dtype=np.int64)

def m15_from_1m(df):
    ts = df.ts.values.astype(np.int64); k = ts // M15
    return agg(df, k, k * M15)

HIST_DAYS = 280   # enough closed 15m history for D1 EMA200 warmup when no local seed exists
OHLC = ["ts", "open", "high", "low", "close", "volume"]
SRC_FILE = os.path.join(CACHE, "sources.json")
BINANCE_SRC = "Binance USDT-M 合约公开 K 线"
BITGET_SRC = "Bitget 公开 K 线（Binance 失败后的备用，成交量口径与 Binance 不同）"

def _srcmap():
    try: return json.load(open(SRC_FILE, encoding="utf-8"))
    except Exception: return {}
def _remember_source(sym, source):
    d = _srcmap(); d[sym] = source
    fd, tmp = tempfile.mkstemp(dir=CACHE, suffix=".tmp"); os.close(fd)
    with open(tmp, "w", encoding="utf-8") as f: json.dump(d, f, ensure_ascii=False)
    os.replace(tmp, SRC_FILE)

def _binance(sym, start, now):
    import requests
    rows = []
    while True:
        r = requests.get("https://fapi.binance.com/fapi/v1/klines", params={"symbol": sym, "interval": "15m", "startTime": start, "limit": 1500}, headers=UA, timeout=20); r.raise_for_status(); d = r.json()
        if not d: break
        rows += [x[:6] for x in d]; start = int(d[-1][0]) + M15
        if len(d) < 1500 or start > now: break
    df = pd.DataFrame(rows, columns=OHLC).astype(float); df["ts"] = df.ts.astype("int64"); return df

def _bitget(sym):
    import requests
    r = requests.get("https://api.bitget.com/api/v2/mix/market/candles", params={"symbol": sym, "productType": "USDT-FUTURES", "granularity": "15m", "limit": 1000}, headers=UA, timeout=15).json()
    if r.get("code") != "00000": raise RuntimeError(str(r)[:100])
    df = pd.DataFrame([x[:6] for x in r["data"]], columns=OHLC).astype(float); df["ts"] = df.ts.astype("int64"); return df

def _bitget_history(sym, start, now, granularity="15m"):
    """Public history, newest page first walking backward. No API key. Limit 200 per page."""
    import requests
    rows = []; end = int(now); prev_oldest = None; pages = 0; hit429 = 0
    while pages < 250:
        pages += 1
        r = requests.get("https://api.bitget.com/api/v2/mix/market/history-candles", params={"symbol": sym, "productType": "USDT-FUTURES", "granularity": granularity, "endTime": str(int(end)), "limit": "200"}, headers=UA, timeout=20)
        if r.status_code == 429:
            hit429 += 1
            if hit429 > 8: r.raise_for_status()
            time.sleep(1.5); pages -= 1; continue
        hit429 = 0; r.raise_for_status(); j = r.json()
        if str(j.get("code")) != "00000": raise RuntimeError(str(j)[:140])
        data = j.get("data") or []
        if not data: break
        batch = []
        for x in data:
            ts = int(float(x[0])); batch.append(ts)
            if ts + M15 <= now: rows.append((ts, float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[5])))
        oldest = min(batch)
        if pages % 20 == 0: print(f"  {sym} Bitget 历史第 {pages} 页，最早 {myt(oldest)}", flush=True)
        if oldest <= start or len(data) < 200: break
        if prev_oldest is not None and oldest >= prev_oldest: break
        prev_oldest = oldest; end = oldest - 1; time.sleep(0.06)
    if not rows: return pd.DataFrame(columns=OHLC)
    df = pd.DataFrame(rows, columns=OHLC); df["ts"] = df.ts.astype("int64")
    return df.drop_duplicates("ts").sort_values("ts").reset_index(drop=True)

def _bitget_closed(sym, start, now):
    hist = _bitget_history(sym, start, now)
    try:
        recent = _bitget(sym); recent = recent[recent.ts + M15 <= now]
        hist = pd.concat([hist, recent], ignore_index=True).drop_duplicates("ts", keep="last").sort_values("ts").reset_index(drop=True)
    except Exception as e:
        print(f"  {sym} Bitget 最新 K 线合并失败：{e}", flush=True)
    if len(hist): hist = hist[hist.ts >= start - M15].reset_index(drop=True)
    return hist

def _read_cache(p):
    c = pd.read_csv(p, on_bad_lines="skip").dropna(subset=["ts", "open", "high", "low", "close"])
    c["ts"] = c.ts.astype("int64"); c["volume"] = pd.to_numeric(c["volume"], errors="coerce").fillna(0.0)
    return c.drop_duplicates("ts").sort_values("ts").reset_index(drop=True)
def _append_cache(p, df): df[OHLC].to_csv(p, mode="a", header=False, index=False)
def _write_full(p, df):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(p)), suffix=".tmp"); os.close(fd)
    df[OHLC].to_csv(tmp, index=False); os.replace(tmp, p)

def load_crypto(sym, now, topup=True):
    """15m closed bars. Cache mw_cache/<sym>_15m.csv. Binance USDT-M public klines, Bitget public history when Binance fails (HTTP 451 on US runners)."""
    p = os.path.join(CACHE, f"{sym}_15m.csv"); saved = _srcmap().get(sym)
    note = {"source": saved or BINANCE_SRC, "errors": [], "vol_type": "real"}
    c = _read_cache(p) if os.path.exists(p) and os.path.getsize(p) > 0 else pd.DataFrame(columns=OHLC)
    start = (int(c.ts.iloc[-1]) + M15) if len(c) else int(now - HIST_DAYS * DAY)
    if topup and (len(c) == 0 or start < now - M15):
        fresh = None; print(f"加载 {sym}（从 {myt(start)} 补 K 线）", flush=True)
        try:
            fresh = _binance(sym, start, now); note["source"] = BINANCE_SRC
        except Exception as e:
            note["errors"].append("binance:" + str(e)[:80]); print(f"{sym} Binance 不可用，改用 Bitget（{str(e)[:80]}）", flush=True)
            try:
                fresh = _bitget_closed(sym, start, now); note["source"] = BITGET_SRC
            except Exception as e2: note["errors"].append("bitget:" + str(e2)[:80])
        if fresh is not None and len(fresh):
            fresh = fresh[fresh.ts + M15 <= int(time.time() * 1000)].sort_values("ts").drop_duplicates("ts")
            if len(c): fresh = fresh[fresh.ts > int(c.ts.iloc[-1])]
            if len(fresh):
                if len(c): _append_cache(p, fresh); c = pd.concat([c, fresh], ignore_index=True)
                else: c = fresh.reset_index(drop=True); _write_full(p, c)
            _remember_source(sym, note["source"])
    c = c[c.ts + M15 <= now].reset_index(drop=True) if len(c) else c
    if len(c) == 0: raise RuntimeError(f"{sym} 没有 K 线（{'；'.join(note['errors'])[:160]}）")
    note["last_end"] = int(c.ts.iloc[-1]) + M15
    print(f"{sym} {len(c)} 根 M15 至 {myt(note['last_end'])}｜{note['source'][:48]}", flush=True)
    return c, note

GOLD_CACHE = os.path.join(CACHE, "XAUUSD_15m.csv"); GOLD_VOL = "tick"
GOLD_BASIS = os.path.join(CACHE, "gold_basis.txt")
def _duka_recent(days):
    df1, n1 = D.gold_1m(days); rec = m15_from_1m(df1); rec = rec[rec.ts + M15 <= n1["last_bar_end"]].reset_index(drop=True)
    return rec, n1
def _basis_vs_bitget(bitget_df, duka_df):
    """Median Dukascopy close minus Bitget close on shared 15m opens. None if the overlap is too small."""
    if bitget_df is None or duka_df is None or not len(bitget_df) or not len(duka_df): return None
    a = bitget_df.drop_duplicates("ts").set_index("ts"); b = duka_df.drop_duplicates("ts").set_index("ts")
    common = a.index.intersection(b.index)
    if len(common) < 20: return None
    return float(np.median(b.loc[common, "close"].to_numpy(dtype=float) - a.loc[common, "close"].to_numpy(dtype=float)))
def _shift_ohlc(df, basis):
    if df is None or not len(df) or basis is None: return df
    out = df.copy()
    for c in ("open", "high", "low", "close"): out[c] = out[c] + basis
    return out
def _read_basis():
    try: return open(GOLD_BASIS, encoding="utf-8").read().strip()
    except Exception: return ""
def _write_basis(text):
    fd, tmp = tempfile.mkstemp(dir=CACHE, suffix=".tmp"); os.close(fd)
    with open(tmp, "w", encoding="utf-8") as f: f.write(str(text))
    os.replace(tmp, GOLD_BASIS)
def _remember_gold_basis(note, basis, caliber):
    """basis is added to raw Bitget so it sits on the chart scale (Dukascopy/XM close minus Bitget). caliber is xm or bitget."""
    note["gold_caliber"] = caliber
    note["gold_basis"] = 0.0 if basis is None else float(basis)
def _saved_basis_num(saved):
    if saved in ("", "native"): return None
    try: return float(saved)
    except Exception: return None
def _cover_gold_gap(m, now, note):
    """Dukascopy's 1m bridge only sees ~16h of Bitget, so a weekend gap stays stale and the scan refuses to alert.
    When gold is open and the last 15m is older than 20 minutes, append Bitget 15m after that bar, shifted onto the same price scale."""
    if m is None or not len(m): return m
    last_end = int(m.ts.iloc[-1]) + M15
    if now - last_end <= 20 * 60_000 or not D.gold_open(now - 60_000): return m
    try: bg = _bitget_closed("XAUUSDT", max(int(m.ts.iloc[-1]) - 3 * DAY, 0), now)
    except Exception as e:
        note.setdefault("errors", []).append("bitget_tail:" + str(e)[:80]); return m
    basis = _basis_vs_bitget(bg, m.tail(500))
    if basis is None:
        saved = _read_basis()
        try: basis = float(saved)
        except Exception: basis = None
    if basis is not None:
        bg = _shift_ohlc(bg, basis)
        if not (note.get("gold_caliber") == "bitget" and abs(float(basis)) < 0.05):
            _remember_gold_basis(note, basis, "xm")
    tail = bg[bg.ts > int(m.ts.iloc[-1])]
    if not len(tail): return m
    out = pd.concat([m, tail[OHLC]], ignore_index=True).drop_duplicates("ts", keep="last").sort_values("ts").reset_index(drop=True)
    note["source"] = (note.get("source") or "") + ("；Dukascopy 停在 %s，之后 %d 根用 Bitget XAUUSDT 15m 补上%s" % (myt(last_end), len(tail), ("（价差 %+.2f）" % basis) if basis is not None else "（未能对齐价差）"))
    note["fallback"] = int(tail.ts.iloc[0])
    print(f"XAUUSD 用 Bitget 补上 {len(tail)} 根，至 {myt(int(out.ts.iloc[-1]) + M15)}", flush=True)
    return out
def load_gold(now, topup=True, build_days=560):
    """Gold 15m. Recent bars: Dukascopy 1m (Bitget 1m bridges a stale feed). Long history: Bitget XAUUSDT 15m, shifted onto Dukascopy when the two overlap.
    Dukascopy day files are too slow and flaky from US runners to rebuild a year of 1m data every cold start."""
    print("加载 XAUUSD …", flush=True)
    note = {"source": "Dukascopy XAUUSD BID（公开，非 XM 报价，与 XM GOLD# 约差几个点）", "errors": [], "vol_type": "tick", "gold_basis": None, "gold_caliber": "unknown"}
    cache = _read_cache(GOLD_CACHE) if os.path.exists(GOLD_CACHE) and os.path.getsize(GOLD_CACHE) > 0 else None
    flag = os.path.join(CACHE, "gold_hist_ok.txt"); fresh_m = None
    if cache is None or (len(cache) < 20000 and not os.path.exists(flag)):
        start = int(now - 360 * DAY)
        print("XAUUSD 历史用 Bitget XAUUSDT 15m（Dukascopy 逐日文件在这台网络上过慢；最近几天仍优先 Dukascopy）", flush=True)
        bg = _bitget_closed("XAUUSDT", start, now)
        if len(bg) < 1000: raise RuntimeError("Bitget 黄金历史不足（%d 根）" % len(bg))
        rec = n1 = None
        try: rec, n1 = _duka_recent(5)
        except Exception as e:
            note["errors"].append("dukascopy:" + str(e)[:80]); print(f"XAUUSD Dukascopy 最近 5 天失败：{e}", flush=True)
        basis = _basis_vs_bitget(bg, rec) if rec is not None and len(rec) else None
        if basis is not None:
            bg = _shift_ohlc(bg, basis); _write_basis(f"{basis:.6f}"); _remember_gold_basis(note, basis, "xm")
            tail = bg[bg.ts > int(rec.ts.max())]
            fresh_m = pd.concat([bg[bg.ts < int(rec.ts.min())], rec, tail], ignore_index=True)
            note["source"] = n1["source"] + ("；更早的 K 线是 Bitget XAUUSDT 15m，已按价差 %+.2f 平移到 Dukascopy" % basis)
            note["errors"] += list(n1.get("fetch_errors") or []); note["fallback"] = n1.get("fallback_from"); note["vol_type"] = "tick"
            if n1.get("fallback_err"): note["errors"].append("bridge:" + str(n1["fallback_err"])[:80])
        else:
            fresh_m = bg; _write_basis("native"); _remember_gold_basis(note, 0.0, "bitget"); note["vol_type"] = "real"
            note["source"] = "Bitget XAUUSDT 15m（Dukascopy 最近几天没对齐上，公开永续报价，不是 tick 量）"
        fresh_m = fresh_m.drop_duplicates("ts", keep="last").sort_values("ts").reset_index(drop=True)
        cut = int(time.time() * 1000) - 3 * DAY; built = fresh_m[fresh_m.ts + M15 <= cut].reset_index(drop=True)
        if len(built) == 0: built = fresh_m.iloc[:-1].reset_index(drop=True) if len(fresh_m) > 1 else fresh_m
        if len(built): _write_full(GOLD_CACHE, built)
        cache = built; print(f"XAUUSD 历史缓存 {len(cache)} 根 M15", flush=True)
        if len(cache) >= 6000:
            with open(flag, "w", encoding="utf-8") as f: f.write(str(len(cache)))
    if fresh_m is not None:
        m = fresh_m
    elif topup:
        saved = _read_basis()
        try:
            rec, n1 = _duka_recent(5)
            if len(rec) == 0: raise RuntimeError("黄金最近 5 天没有已收盘 K 线")
            if saved == "native":
                basis = _basis_vs_bitget(cache, rec)
                if basis is not None: rec = _shift_ohlc(rec, -basis)   # keep the cached Bitget price scale
                _remember_gold_basis(note, 0.0, "bitget")
            else:
                b = _saved_basis_num(saved)
                if b is None and rec is not None and len(rec):
                    try:
                        bg = _bitget("XAUUSDT"); b = _basis_vs_bitget(bg, rec)
                        if b is not None: _write_basis(f"{b:.6f}")
                    except Exception as e: note["errors"].append("basis:" + str(e)[:80])
                if b is not None: _remember_gold_basis(note, b, "xm")
            note["source"] = n1["source"] if saved != "native" else (n1["source"] + "；历史为 Bitget，最近几天已平移到同一报价")
            note["errors"] += list(n1.get("fetch_errors") or []); note["fallback"] = n1.get("fallback_from"); note["vol_type"] = "tick"
            if n1.get("fallback_err"): note["errors"].append("bridge:" + str(n1["fallback_err"])[:80])
            if cache is not None and len(cache):
                m = pd.concat([cache[cache.ts < int(rec.ts.min())], rec], ignore_index=True)
                cut = int(time.time() * 1000) - 3 * DAY; nc = m[(m.ts + M15 <= cut) & (m.ts > int(cache.ts.iloc[-1]))]
                if len(nc): _append_cache(GOLD_CACHE, nc[OHLC])
            else: m = rec
            m = m.drop_duplicates("ts", keep="last").sort_values("ts").reset_index(drop=True); note["last_end_feed"] = n1["last_bar_end"]
        except Exception as e:
            note["errors"].append("dukascopy:" + str(e)[:80]); print(f"XAUUSD Dukascopy 补数据失败，改用 Bitget 15m：{e}", flush=True)
            start = int(cache.ts.iloc[-1]) + M15 if cache is not None and len(cache) else int(now - 10 * DAY)
            fresh = _bitget_closed("XAUUSDT", max(start - M15, 0), now)
            if saved not in ("", "native"):
                try:
                    b = float(saved); fresh = _shift_ohlc(fresh, b); _remember_gold_basis(note, b, "xm")
                except Exception: _remember_gold_basis(note, 0.0, "bitget")
            elif saved == "native": _remember_gold_basis(note, 0.0, "bitget")
            note["source"] = "Bitget XAUUSDT 15m（Dukascopy 失败后的备用）"; note["vol_type"] = "tick" if saved not in ("", "native") else "real"
            if cache is not None and len(cache) and len(fresh):
                fresh = fresh[fresh.ts > int(cache.ts.iloc[-1])]
                if len(fresh): _append_cache(GOLD_CACHE, fresh[OHLC]); m = pd.concat([cache, fresh], ignore_index=True)
                else: m = cache
            else: m = fresh if len(fresh) else (cache if cache is not None else pd.DataFrame(columns=OHLC))
            m = m.drop_duplicates("ts", keep="last").sort_values("ts").reset_index(drop=True)
    else:
        m = cache if cache is not None else pd.DataFrame(columns=OHLC)
        saved = _read_basis()
        if saved == "native": _remember_gold_basis(note, 0.0, "bitget")
        else:
            b = _saved_basis_num(saved)
            if b is not None: _remember_gold_basis(note, b, "xm")
    m = _cover_gold_gap(m, now, note)
    m = m[m.ts + M15 <= now].reset_index(drop=True)
    if len(m) == 0: raise RuntimeError("黄金没有可用 K 线")
    note["last_end"] = int(m.ts.iloc[-1]) + M15
    global GOLD_VOL; GOLD_VOL = note.get("vol_type") or "tick"
    print(f"XAUUSD {len(m)} 根 M15 至 {myt(note['last_end'])}｜{str(note['source'])[:80]}", flush=True)
    return m, note

def load_base(sym, now, topup=True): return load_gold(now, topup) if sym == "XAUUSD" else load_crypto(sym, now, topup)

# ============================== indicators / frames ==============================
@njit(cache=True)
def next_break(h, l):
    N = len(h); nh = np.full(N, N, np.int64); nl = np.full(N, N, np.int64); st = np.empty(N, np.int64); sp = 0
    for k in range(N):
        while sp > 0 and h[st[sp - 1]] < h[k]:
            nh[st[sp - 1]] = k; sp -= 1
        st[sp] = k; sp += 1
    sp = 0
    for k in range(N):
        while sp > 0 and l[st[sp - 1]] > l[k]:
            nl[st[sp - 1]] = k; sp -= 1
        st[sp] = k; sp += 1
    return nh, nl

@njit(cache=True)
def struct_ev(h, l, c, ph, pl, n):
    N = len(c); brk = np.zeros(N, np.int64); kind = np.zeros(N, np.int64); blv = np.full(N, np.nan); SH = np.full(N, np.nan); SL = np.full(N, np.nan)
    sh = np.nan; sl = np.nan; shb = True; slb = True; cur = 0
    for t in range(N):
        j = t - n
        if j >= 0:
            if ph[j]: sh = h[j]; shb = False
            if pl[j]: sl = l[j]; slb = False
        if (not shb) and c[t] > sh:
            brk[t] = 1; kind[t] = 2 if cur == -1 else 1; blv[t] = sh; cur = 1; shb = True
        if (not slb) and c[t] < sl:
            brk[t] = -1; kind[t] = 2 if cur == 1 else 1; blv[t] = sl; cur = -1; slb = True
        SH[t] = sh; SL[t] = sl
    return brk, kind, blv, SH, SL

class TF:
    def __init__(s, name, df, ms, end=None):
        s.name = name; s.ms = ms; s.n = len(df); s.ts = df.ts.values.astype(np.int64)
        for k, c in (("o", "open"), ("h", "high"), ("l", "low"), ("c", "close"), ("v", "volume")): setattr(s, k, df[c].values.astype(np.float64))
        s.end = (s.ts + ms) if end is None else np.asarray(end, dtype=np.int64)
        s.atr = S.atr(df); s.ema = {n: S.ema(s.c, n) for n in (20, 60, 120, 200)}
        s.dif = S.ema(s.c, 12) - S.ema(s.c, 26); s.dea = S.ema(s.dif, 9)
        d = np.diff(s.c, prepend=s.c[0]); up = pd.Series(np.clip(d, 0, None)).ewm(alpha=1 / 14, adjust=False).mean().values; dn = pd.Series(np.clip(-d, 0, None)).ewm(alpha=1 / 14, adjust=False).mean().values
        s.rsi = 100 - 100 / (1 + up / np.where(dn == 0, 1e-12, dn))
        s.vma = pd.Series(s.v).shift(1).rolling(20, min_periods=10).mean().values
        s.ph, s.pl = S.fractals(s.h, s.l, PIV); s.nh, s.nl = next_break(s.h, s.l)
        s.brk, s.kind, s.blv, s.SH, s.SL = struct_ev(s.h, s.l, s.c, s.ph, s.pl, PIV)
        s.ref = None

def make_d1(h1, gold):
    did = S.day_id(h1.ts.values, gold); g = h1.groupby(did)
    d1 = pd.DataFrame({"day": g.ts.first().index.values, "ts": g.ts.first().values, "open": g.open.first().values, "high": g.high.max().values, "low": g.low.min().values, "close": g.close.last().values, "volume": 0.0, "end": g.ts.last().values + H1})
    if gold:
        nom = pd.to_datetime(d1.day.values * DAY + 17 * 3_600_000, unit="ms").tz_localize("America/New_York", ambiguous="NaT", nonexistent="shift_forward").tz_convert("UTC").as_unit("ms").asi8.astype("int64")
    else: nom = d1.day.values.astype("int64") * DAY + DAY
    d1["end"] = np.maximum(d1.end.values, nom); return d1

def make_frames(m15, sym):
    print(f"{sym} 计算指标 …", flush=True)
    gold = sym == "XAUUSD"; m15 = m15.reset_index(drop=True); ts = m15.ts.values.astype(np.int64)
    h1 = agg(m15, ts // H1, (ts // H1) * H1)
    if gold:
        off = ny_off_ms(ts); key = (ts + off + 7 * 3_600_000) // H4; h4 = agg(m15, key, key * H4 - 7 * 3_600_000 - off)
    else: h4 = agg(m15, ts // H4, (ts // H4) * H4)
    d1 = make_d1(h1, gold)
    return {"sym": sym, "gold": gold, "M15": TF("M15", m15, M15), "H1": TF("H1", h1, H1), "H4": TF("H4", h4, H4), "D1": TF("D1", d1, DAY, end=d1.end.values), "d1df": d1, "snr_memo": {}, "m15df": m15}

def ensure_ref(F, T):
    """Reference levels per bar of T: PDH/PDL/PWH/PWL/AsiaH/AsiaL + 'already pierced earlier in the same day/week' flags (no lookahead)."""
    if T.ref is not None: return T.ref
    D1 = F["D1"]; d1 = F["d1df"]; n = T.n; bs = T.ts; ref = {}
    di = np.searchsorted(D1.end, bs, side="right") - 1; ok = di >= 0; ds = np.maximum(di, 0)
    def prior(arr, grp, fn):
        cm = getattr(pd.Series(arr).groupby(grp), fn)().values; pr = np.r_[np.nan, cm[:-1]]; first = np.r_[True, grp[1:] != grp[:-1]]; pr[first] = np.nan; return pr
    hp = prior(T.h, di, "cummax"); lp = prior(T.l, di, "cummin")
    pdh = np.where(ok, D1.h[ds], np.nan); pdl = np.where(ok, D1.l[ds], np.nan)
    ref["PDH"] = (pdh, np.nan_to_num(hp, nan=-np.inf) > pdh); ref["PDL"] = (pdl, np.nan_to_num(lp, nan=np.inf) < pdl)
    wk = (d1.day.values + 3) // 7; wdf = pd.DataFrame({"wk": wk, "h": d1.high.values, "l": d1.low.values}).groupby("wk").agg(h=("h", "max"), l=("l", "min"))
    cur = np.minimum(di + 1, len(d1) - 1); wcur = wk[cur]; pw = wcur - 1
    pwh = wdf.h.reindex(pw).values; pwl = wdf.l.reindex(pw).values
    hp = prior(T.h, wcur, "cummax"); lp = prior(T.l, wcur, "cummin")
    ref["PWH"] = (pwh, np.nan_to_num(hp, nan=-np.inf) > pwh); ref["PWL"] = (pwl, np.nan_to_num(lp, nan=np.inf) < pwl)
    m = F["m15df"]; mt = m.ts.values.astype(np.int64); moff = ny_off_ms(mt); loc = mt + moff; hr = (loc % DAY) // 3_600_000
    am = hr >= 20; akey = (loc[am] + 4 * 3_600_000) // DAY
    adf = pd.DataFrame({"k": akey, "h": m.high.values[am], "l": m.low.values[am]}).groupby("k").agg(h=("h", "max"), l=("l", "min"), n=("h", "size")); adf = adf[adf.n >= 6]
    toff = ny_off_ms(bs); tloc = bs + toff; tk = tloc // DAY; thr = (tloc % DAY) // 3_600_000
    asih = adf.h.reindex(tk).values; asil = adf.l.reindex(tk).values; bad = thr >= 20; asih = np.where(bad, np.nan, asih); asil = np.where(bad, np.nan, asil)
    hp = prior(T.h, tk, "cummax"); lp = prior(T.l, tk, "cummin")
    ref["AsiaH"] = (asih, np.nan_to_num(hp, nan=-np.inf) > asih); ref["AsiaL"] = (asil, np.nan_to_num(lp, nan=np.inf) < asil)
    T.ref = ref; return ref

def cluster_levels(pr, src, tol, wmax):
    o = np.argsort(pr); pr = pr[o]; src = src[o]; out = []; s = 0
    for e in range(1, len(pr) + 1):
        if e == len(pr) or pr[e] - pr[e - 1] > tol or pr[e] - pr[s] > wmax:
            seg = pr[s:e]; out.append((float(seg.mean()), e - s, "D1" if (src[s:e] == "D1").any() else "H4")); s = e
    return [x for x in out if x[1] >= 2 or x[2] == "D1"]

def snr_at(F, k):
    """SNR clusters from confirmed H4 (+D1) swing pivots known at the close of H4 bar k -> (centers, counts, srcs)."""
    memo = F["snr_memo"]
    if k in memo: return memo[k]
    H = F["H4"]; D1 = F["D1"]; res = (np.array([]), np.array([]), [])
    if k >= 30:
        lim = k - PIV + 1; jh = np.flatnonzero(H.ph[:lim]); jl = np.flatnonzero(H.pl[:lim])
        idx = np.r_[jh, jl]; pr = np.r_[H.h[jh], H.l[jl]]; o = np.argsort(idx)[-100:]; pr = pr[o]; src = np.array(["H4"] * len(pr))
        m = int(np.searchsorted(D1.end, H.end[k], side="right")) - 1
        if m >= 10:
            lim = m - PIV + 1; dh = np.flatnonzero(D1.ph[:lim]); dl = np.flatnonzero(D1.pl[:lim]); di = np.r_[dh, dl]; dp = np.r_[D1.h[dh], D1.l[dl]]; oo = np.argsort(di)[-25:]
            pr = np.r_[pr, dp[oo]]; src = np.r_[src, np.array(["D1"] * len(oo))]
        if len(pr):
            cl = cluster_levels(pr, src, 0.4 * H.atr[k], 1.0 * H.atr[k])
            if cl: res = (np.array([x[0] for x in cl]), np.array([x[1] for x in cl]), [x[2] for x in cl])
    memo[k] = res; return res

# ============================== events ==============================
def gen_events(F, tfn, i0):
    T = F[tfn]; N = T.n; i0 = max(int(i0), 0); out = []; sym = F["sym"]; H4F = F["H4"]
    if N < 60 or i0 >= N: return out
    h, l, c, o, a = T.h, T.l, T.c, T.o, T.atr
    def mk(i, typ, cat, d, level, w, text, high=False, sub=""):
        return {"sym": sym, "tf": tfn, "i": int(i), "te": int(T.end[i]), "type": typ, "cat": cat, "dir": int(d), "level": (None if level is None or level != level else float(level)), "px": float(c[i]),
                "w": round(w * TFM[tfn], 3), "high": bool(high and tfn == "H4"), "text": f"{tfn} {text}", "sub": sub, "atr": float(a[i])}
    side = lambda d: "偏多" if d > 0 else "偏空"
    # --- 1. liquidity sweeps (reference levels) ---
    ref = ensure_ref(F, T); NAMES = {"PDH": "前日高 PDH", "PDL": "前日低 PDL", "PWH": "上周高 PWH", "PWL": "上周低 PWL", "AsiaH": "亚盘高点", "AsiaL": "亚盘低点"}
    for kind, (lvl, prc) in ref.items():
        up = kind.endswith("H")
        with np.errstate(invalid="ignore"):
            cond = ((h > lvl) & (c < lvl) if up else (l < lvl) & (c > lvl)) & ~prc & np.isfinite(lvl)
        for i in np.flatnonzero(cond[i0:]) + i0:
            pen = ((h[i] - lvl[i]) if up else (lvl[i] - l[i])) / a[i]
            if pen < MIN_PEN: continue
            back = ((lvl[i] - c[i]) if up else (c[i] - lvl[i])) / a[i]; q = pen >= 0.15 and back >= 0.25
            out.append(mk(i, "sweep_ref", "sweep", -1 if up else 1, lvl[i], 2.2 if kind.startswith("PW") else 2.0 if kind.startswith("PD") else 1.5,
                          f"扫{'上方' if up else '下方'}流动性：{NAMES[kind]} {P(lvl[i])} 被刺破后收回（刺破 {pen:.1f}×ATR，收回 {back:.1f}×ATR）", high=kind.startswith("PW") and q, sub=kind + ("q" if q else "")))
    # --- 1b. swing / equal-high-low sweeps ---
    for up in (True, False):
        piv = np.flatnonzero(T.ph if up else T.pl); nb = T.nh if up else T.nl; best = {}
        for j in piv:
            i = int(nb[j])
            if i >= N or i < i0 or i - j > SW_LB[tfn] or i - j < PIV + 2: continue
            lv = h[j] if up else l[j]
            if (c[i] < lv) if up else (c[i] > lv):
                eq = False; lvl2 = lv; tol = 0.1 * a[i - 1]
                prev = piv[(piv < j) & (piv >= i - SW_LB[tfn])]
                for x in prev:
                    xv = h[x] if up else l[x]
                    if nb[x] >= i and abs(xv - lv) <= tol and ((xv >= lv) if up else (xv <= lv)):
                        if (h[i] > xv) if up else (l[i] < xv): eq = True; lvl2 = xv; break
                key = i
                if key not in best or ((lvl2 > best[key][0]) if up else (lvl2 < best[key][0])): best[key] = (lvl2, eq)
        for i, (lv, eq) in best.items():
            pen = ((h[i] - lv) if up else (lv - l[i])) / a[i]
            if pen < MIN_PEN: continue
            out.append(mk(i, "sweep_eq" if eq else "sweep_swing", "sweep", -1 if up else 1, lv, 1.5 if eq else 1.0, f"扫{'等高点' if (eq and up) else '等低点' if eq else '前高' if up else '前低'} {P(lv)} 后收回（刺破 {pen:.1f}×ATR）", sub="eq" if eq else "swing"))
    # --- 2. structure + zones ---
    zones = []
    for i in np.flatnonzero(T.brk[max(i0 - ZONE_LB[tfn], 1):]) + max(i0 - ZONE_LB[tfn], 1):
        d = int(T.brk[i]); body = (c[i] - o[i]) * d; disp = body >= CFG["disp_atr"] * a[i - 1]
        if not disp: continue
        ob = None
        for k in range(i - 1, max(i - 13, 0), -1):
            if (c[k] - o[k]) * d < 0: ob = k; break
        if ob is not None: zones.append(("OB", d, float(l[ob]), float(h[ob]), i))
        if i < i0: continue
        choch = T.kind[i] == 2
        out.append(mk(i, "choch" if choch else "bos", "structure", d, T.blv[i], 2.0 if choch else 1.0,
                      f"{'CHoCH 结构转' + ('多' if d > 0 else '空') if choch else 'BOS 顺势' + ('向上' if d > 0 else '向下') + '突破'}（收盘破 {P(T.blv[i])}，位移 {body / a[i - 1]:.1f}×ATR）", sub="choch" if choch else "bos"))
    # FVG
    z0 = max(i0 - ZONE_LB[tfn], 2)
    for d in (1, -1):
        idx = np.flatnonzero((l[2:] > h[:-2]) if d > 0 else (h[2:] < l[:-2])) + 2; idx = idx[idx >= z0]
        for i in idx:
            lo, hi = (h[i - 2], l[i]) if d > 0 else (h[i], l[i - 2]); size = hi - lo
            if size < FVG_MIN[tfn] * a[i - 1]: continue
            zones.append(("FVG", d, float(lo), float(hi), int(i)))
            if i >= i0 and tfn != "M15": out.append(mk(i, "fvg_new", "zone", d, (lo + hi) / 2, 0.4, f"新形成{'看涨' if d > 0 else '看跌'} FVG {P(lo)}–{P(hi)}（{size / a[i - 1]:.1f}×ATR）", sub="new"))
    for kd, d, lo, hi, f in zones:
        seg = (l if d > 0 else h)[f + 1:f + 1 + ZONE_LB[tfn]]
        if not len(seg): continue
        hit = np.flatnonzero(seg <= hi) if d > 0 else np.flatnonzero(seg >= lo)
        if not hit.size: continue
        j = f + 1 + int(hit[0])
        if j < i0 or j >= N: continue
        if (c[j] < lo) if d > 0 else (c[j] > hi): continue                 # closed through the zone = broken, not a reaction
        out.append(mk(j, "fvg_ret" if kd == "FVG" else "ob_ret", "zone", d, (lo + hi) / 2, 1.0 if kd == "FVG" else 1.2,
                      f"首次回踩{'未回补 FVG' if kd == 'FVG' else '订单块 OB'} {P(lo)}–{P(hi)}（{'看涨，守住偏多' if d > 0 else '看跌，受阻偏空'}）", sub=kd))
    # --- 3. SNR test / break / retest ---
    kmap = np.searchsorted(H4F.end, T.end, side="right") - 1; K = {"M15": 12, "H1": 12, "H4": 8}[tfn]
    for i in range(max(i0, 2), N):
        k = int(kmap[i])
        if k < 30: continue
        C, cnt, src = snr_at(F, k)
        if not len(C): continue
        near = np.flatnonzero(np.abs(C - c[i]) <= 3 * a[i])
        tol = 0.1 * a[i]
        for q in near:
            L = float(C[q]); n_ = int(cnt[q]); lab = f"{'日线' if src[q] == 'D1' else 'H4'}位 {P(L)}（{n_} 次触及）"; bonus = 0.3 if n_ >= 3 else 0.0
            if h[i] >= L - tol and c[i] < L and c[i - 1] < L: out.append(mk(i, "snr_test", "snr", -1, L, 0.6 + bonus, f"测试阻力 {lab} 未能收上", sub="r"))
            elif l[i] <= L + tol and c[i] > L and c[i - 1] > L: out.append(mk(i, "snr_test", "snr", 1, L, 0.6 + bonus, f"测试支撑 {lab} 守住", sub="s"))
            if c[i] > L + tol and c[i - 1] <= L and (c[i] - o[i]) >= 0.5 * a[i]: out.append(mk(i, "snr_break", "snr", 1, L, 1.2 + bonus, f"收盘向上突破 {lab}", sub="bu"))
            elif c[i] < L - tol and c[i - 1] >= L and (o[i] - c[i]) >= 0.5 * a[i]: out.append(mk(i, "snr_break", "snr", -1, L, 1.2 + bonus, f"收盘向下跌破 {lab}", sub="bd"))
            if i > K:
                seg = c[i - K:i]; below = np.flatnonzero(seg < L); above = np.flatnonzero(seg > L)
                if below.size and below[-1] < K - 1 and seg[below[-1] + 1:].min() > L and l[i] <= L + tol and c[i] > L:      # broke up, now retest from above
                    b0 = i - K + below[-1] + 1
                    if b0 < i and l[b0 + 1:i].min() > L + tol if b0 + 1 < i else True: out.append(mk(i, "snr_retest", "snr", 1, L, 1.5 + bonus, f"突破后回踩 {lab}，守住（原阻力转支撑）", sub="ru"))
                elif above.size and above[-1] < K - 1 and seg[above[-1] + 1:].max() < L and h[i] >= L - tol and c[i] < L:
                    b0 = i - K + above[-1] + 1
                    if b0 < i and h[b0 + 1:i].max() < L - tol if b0 + 1 < i else True: out.append(mk(i, "snr_retest", "snr", -1, L, 1.5 + bonus, f"跌破后回抽 {lab}，受阻（原支撑转阻力）", sub="rd"))
    # --- 4. divergences (MACD regular+hidden, RSI) ---
    for ind, nm, thr_f, wb in ((T.dif, "MACD", 0.05, 1.0), (T.rsi, "RSI", None, 0.7)):
        for up in (True, False):
            piv = np.flatnonzero(T.ph if up else T.pl)
            for q in range(1, len(piv)):
                j1, j2 = int(piv[q - 1]), int(piv[q]); i = j2 + PIV
                if i >= N or i < i0 or not (5 <= j2 - j1 <= 70): continue
                p1, p2 = (h[j1], h[j2]) if up else (l[j1], l[j2]); fn = np.max if up else np.min
                v1 = fn(ind[max(j1 - 2, 0):j1 + 3]); v2 = fn(ind[j2 - 2:j2 + 3]); pt = 0.1 * a[i]; vt = (thr_f * a[i]) if thr_f else 3.0
                if up:
                    if p2 > p1 + pt and v2 < v1 - vt: typ, d, w, tx = "div_reg", -1, 2.0, f"{nm} 顶背离（价格创新高 {P(p2)}，{nm} 未创新高）"
                    elif p2 < p1 - pt and v2 > v1 + vt: typ, d, w, tx = "div_hid", -1, 1.5, f"{nm} 隐藏顶背离（价格更低的高点，{nm} 更高→顺势偏空）"
                    else: continue
                else:
                    if p2 < p1 - pt and v2 > v1 + vt: typ, d, w, tx = "div_reg", 1, 2.0, f"{nm} 底背离（价格创新低 {P(p2)}，{nm} 未创新低）"
                    elif p2 > p1 + pt and v2 < v1 - vt: typ, d, w, tx = "div_hid", 1, 1.5, f"{nm} 隐藏底背离（价格更高的低点，{nm} 更低→顺势偏多）"
                    else: continue
                out.append(mk(i, typ + ("" if nm == "MACD" else "_rsi"), "div", d, p2, w * wb, tx, high=(nm == "MACD" and typ == "div_reg"), sub=nm + ("U" if up else "D")))
    # --- 4b. MACD zero axis (H4 favourite trigger; H1 lower weight) ---
    if tfn in ("H4", "H1"):
        dif = T.dif; sg = np.sign(dif)
        for i in range(max(i0, 40), N):
            if sg[i] == 0: continue
            if sg[i] != sg[i - 1]:
                out.append(mk(i, "macd_cross0", "macd", int(sg[i]), c[i], 0.5, f"MACD 上穿零轴" if sg[i] > 0 else "MACD 下穿零轴", sub="x")); continue
            cr = np.flatnonzero(sg[i - 60:i + 1] != sg[i]); st = (cr[-1] + 1) if cr.size else 0; run = np.abs(dif[i - 60 + st:i + 1])
            if len(run) < 6: continue
            pk = run.max()
            if pk >= 0.5 * a[i] and abs(dif[i]) <= 0.2 * pk and abs(dif[i - 1]) > 0.2 * pk:
                d = int(sg[i]); al = (tfn == "H4") and ((d > 0 and T.ema[20][i] > T.ema[60][i] > T.ema[120][i]) or (d < 0 and T.ema[20][i] < T.ema[60][i] < T.ema[120][i]))
                out.append(mk(i, "macd_zero_ret", "macd", d, c[i], 2.0, f"MACD 回到零轴附近（零轴{'上' if d > 0 else '下'}方回抽，峰值 {pk / a[i]:.1f}×ATR→{'多头回踩' if d > 0 else '空头反抽'}" + ("，与 H4 均线排列同向" if al else "") + "）", high=al, sub="zr" + ("a" if al else "")))
    # --- 5. volume ---
    vx = np.full(N, np.nan); ok = np.isfinite(T.vma) & (T.vma > 0); vx[ok] = T.v[ok] / T.vma[ok]; rng = h - l
    for i in np.flatnonzero((vx >= CFG["vol_x"][tfn]) & (rng >= 0.8 * a))[:]:
        if i < i0: continue
        d = 1 if c[i] >= o[i] else -1; lw = (min(o[i], c[i]) - l[i]) / max(rng[i], 1e-12); uw = (h[i] - max(o[i], c[i])) / max(rng[i], 1e-12)
        climax = rng[i] >= 1.5 * a[i]; vt = "tick量" if F["gold"] else "成交量"
        if lw >= 0.55 and d > 0: d, tx = 1, "放量长下影（下方吸收）"
        elif uw >= 0.55 and d < 0: d, tx = -1, "放量长上影（上方派发）"
        else: tx = "放量" + ("阳线" if d > 0 else "阴线") + ("（高潮/大振幅）" if climax else "")
        out.append(mk(i, "vol_climax" if climax else "vol_spike", "vol", d, c[i], 0.9 if climax else 0.5, f"{tx}：{vt} {vx[i]:.1f}× 20 均量", sub="v"))
    # --- 6. EMA test / cross ---
    EW = {20: 0.25, 60: 0.4, 120: 0.7, 200: 0.9}
    for per in (20, 60, 120, 200):
        if tfn == "M15" and per == 20: continue
        e = T.ema[per]; tol = 0.1 * a
        okb = np.arange(N) >= per + 5
        bull = okb & (l <= e + tol) & (c > e) & (np.r_[False, c[:-1] > e[:-1]]) & (l >= e - 1.5 * a); bear = okb & (h >= e - tol) & (c < e) & (np.r_[False, c[:-1] < e[:-1]]) & (h <= e + 1.5 * a)
        for i in np.flatnonzero(bull[i0:]) + i0: out.append(mk(i, "ema_test", "ema", 1, e[i], EW[per], f"回踩 EMA{per}（{P(e[i])}）收回，视为支撑", sub=f"e{per}"))
        for i in np.flatnonzero(bear[i0:]) + i0: out.append(mk(i, "ema_test", "ema", -1, e[i], EW[per], f"反抽 EMA{per}（{P(e[i])}）受阻，视为阻力", sub=f"e{per}"))
    if tfn in ("H1", "H4"):
        for (pa, pb, w) in ((20, 60, 0.8), (60, 120, 1.0)):
            if pb == 120 and tfn != "H4": continue
            up = (T.ema[pa] > T.ema[pb]) & np.r_[False, T.ema[pa][:-1] <= T.ema[pb][:-1]]; dn = (T.ema[pa] < T.ema[pb]) & np.r_[False, T.ema[pa][:-1] >= T.ema[pb][:-1]]
            for m_, d in ((up, 1), (dn, -1)):
                for i in np.flatnonzero(m_[i0:]) + i0:
                    if i > pb + 5: out.append(mk(i, "ema_cross", "ema", d, c[i], w, f"EMA{pa} {'上穿' if d > 0 else '下穿'} EMA{pb}（{'金叉' if d > 0 else '死叉'}）", sub=f"x{pa}{pb}"))
        for per in ((200,) if tfn == "H1" else (120, 200)):
            e = T.ema[per]; up = (c > e) & np.r_[False, c[:-1] <= e[:-1]]; dn = (c < e) & np.r_[False, c[:-1] >= e[:-1]]
            for m_, d in ((up, 1), (dn, -1)):
                for i in np.flatnonzero(m_[i0:]) + i0:
                    if i > per + 5: out.append(mk(i, "ema_px_cross", "ema", d, e[i], 1.0 if per == 200 else 0.8, f"收盘{'站上' if d > 0 else '跌破'} EMA{per}（{P(e[i])}）", sub=f"p{per}"))
    # --- 7. double top / bottom (H1, H4) ---
    if tfn in ("H1", "H4"):
        for up in (True, False):
            piv = np.flatnonzero(T.ph if up else T.pl)
            for q in range(1, len(piv)):
                j1, j2 = int(piv[q - 1]), int(piv[q]); i = j2 + PIV
                if i >= N or not (8 <= j2 - j1 <= 80): continue
                v1, v2 = (h[j1], h[j2]) if up else (l[j1], l[j2]); top = max(v1, v2) if up else min(v1, v2)
                if abs(v1 - v2) > 0.3 * a[i]: continue
                neck = l[j1:j2 + 1].min() if up else h[j1:j2 + 1].max()
                if abs(top - neck) < 1.5 * a[i]: continue
                if (h[j1:i + 1].max() > top + 0.3 * a[i]) if up else (l[j1:i + 1].min() < top - 0.3 * a[i]): continue
                nm = "双顶" if up else "双底"
                if i >= i0: out.append(mk(i, "dtb", "pattern", -1 if up else 1, top, 0.8, f"疑似{nm}（{P(v1)} / {P(v2)}，颈线 {P(neck)}，尚未确认）", sub="dtb"))
                seg = c[i + 1:i + 61]; br = np.flatnonzero(seg < neck) if up else np.flatnonzero(seg > neck)
                if br.size:
                    k = i + 1 + int(br[0])
                    if k >= i0 and k < N and not ((h[i + 1:k].max() > top + 0.3 * a[k]) if up and k > i + 1 else (l[i + 1:k].min() < top - 0.3 * a[k]) if (not up) and k > i + 1 else False):
                        out.append(mk(k, "dtb_break", "pattern", -1 if up else 1, neck, 1.8, f"{nm}颈线 {P(neck)} 被收盘{'跌破' if up else '突破'}（{nm}确认）", high=True, sub="dtbb"))
    return out

def cooldown_filter(events):
    last = {}; keep = []
    for e in sorted(events, key=lambda e: (e["te"], e["tf"], e["type"])):
        if e["type"].startswith(("div", "dtb", "choch", "bos", "sweep")): keep.append(e); continue
        k = (e["tf"], e["type"], e["dir"], e["sub"]); p = last.get(k)
        if p and e["te"] - p["te"] < COOL[e["tf"]] and (e["level"] is None or p["level"] is None or abs(e["level"] - p["level"]) <= 0.5 * e["atr"]): continue
        last[k] = e; keep.append(e)
    return keep

def all_events(F, t_start=None, t_end=None, live_t=None):
    """Replay (t_start given): events for all bars with close time in [t_start, t_end]. Live (live_t): only a recent window per timeframe."""
    ev = []
    for tf in ("M15", "H1", "H4"):
        T = F[tf]
        if live_t is not None: i0 = int(np.searchsorted(T.end, live_t - GEN_WIN[tf], side="left"))
        else: i0 = int(np.searchsorted(T.end, t_start - GEN_WIN[tf], side="left"))
        ev += gen_events(F, tf, i0)
    ev = cooldown_filter(ev)
    if t_end is not None: ev = [e for e in ev if e["te"] <= t_end]
    return ev

# ============================== clustering / tiers ==============================
def ekey(e): return f"{e['sym']}|{e['tf']}|{e['type']}|{e['dir']}|{e['te']}|{e['sub']}"
def last_idx(T, t): return int(np.searchsorted(T.end, t, side="right")) - 1

def make_clusters(sym, events, t, seen, F):
    """events: all events (sorted by te) with te <= t. -> clusters (dicts) for each direction that has a NEW event. 'seen' = set of keys already consumed."""
    k1 = last_idx(F["H1"], t); atr1 = float(F["H1"].atr[k1]) if k1 >= 0 else 0.0
    new_lb = CFG["new_lb_min"] * 60_000; res = []
    pool_all = [e for e in events if e["te"] > t - VALID[e["tf"]]]
    for d in (1, -1):
        pool = [e for e in pool_all if e["dir"] == d]; new = [e for e in pool if e["te"] > t - new_lb and ekey(e) not in seen]
        if not new: continue
        anchor = max(new, key=lambda e: e["w"])["px"]; R = CFG["cluster_atr"] * atr1
        cl = [e for e in pool if abs(e["px"] - anchor) <= R]; nin = [e for e in cl if e in new]
        if not nin: continue
        best = {}
        for e in cl:            # one vote per category (strongest event of that category): redundant events of the same family do not stack
            best[e["cat"]] = max(best.get(e["cat"], 0.0), e["w"])
        score = sum(best.values()); cats = {e["cat"] for e in cl if e["w"] >= 1.0}   # confluence counts only meaningful (w>=1.0) categories
        neww = sum(e["w"] for e in nin); hv = any(e["high"] for e in nin)
        trig = any(e["type"] in TRIG and (e["tf"] != "M15" or e["type"] in M15_TRIG) for e in nin); htf = any(e["tf"] != "M15" for e in cl)
        push = (trig and htf and score >= CFG["push_score"] and len(cats) >= CFG["push_min_cats"]) or hv
        tier = "push" if push else ("journal" if (trig and score >= CFG["journal_score"]) else "none")
        res.append({"sym": sym, "dir": d, "te": t, "score": round(score, 2), "cats": sorted(cats), "ncat": len(cats), "n_weak": sum(1 for e in cl if e["w"] < 1.0), "events": sorted(cl, key=lambda e: -e["w"]), "new_keys": [ekey(e) for e in nin], "new_w": round(neww, 2), "hv": hv, "tier": tier, "atr_h1": atr1,
                    "all_new_keys": [ekey(e) for e in new]})
    return res

def apply_cooldown(cl, state):
    lp = state.setdefault("last_push", {}).get(cl["sym"])
    if cl["tier"] == "push" and lp and cl["te"] - lp["te"] < CFG["push_cooldown_min"] * 60_000 and lp["dir"] == cl["dir"] and not cl["hv"] and cl["score"] < lp["score"] + 2:
        cl["tier"] = "journal"; cl["note"] = "冷却中降级"
    return cl

# ============================== context + message ==============================
def stack_state(T, k):
    if k < 120: return "数据不足"
    e20, e60, e120 = T.ema[20][k], T.ema[60][k], T.ema[120][k]; e200 = T.ema[200][k] if k >= 200 else None
    if e20 > e60 > e120: return "多头排列" if (e200 is None or e120 > e200) else "偏多(20>60>120)"
    if e20 < e60 < e120: return "空头排列" if (e200 is None or e120 < e200) else "偏空(20<60<120)"
    return "混合/纠缠"

def context(F, t):
    k4 = last_idx(F["H4"], t); kd = last_idx(F["D1"], t); k1 = last_idx(F["H1"], t); km = last_idx(F["M15"], t); H4T = F["H4"]; px = float(F["M15"].c[km]); a1 = float(F["H1"].atr[k1])
    ctx = {"price": px, "atr_h1": a1, "d1": stack_state(F["D1"], kd), "h4": stack_state(H4T, k4), "pd": None, "up": None, "dn": None}
    sh, sl = H4T.SH[k4], H4T.SL[k4]
    if sh == sh and sl == sl and sh > sl:
        pos = (px - sl) / (sh - sl) * 100; ctx["pd"] = (pos, sl, sh)
    lv = []
    if k4 >= 30:
        C, cnt, src = snr_at(F, k4)
        lv += [(float(C[q]), f"{'日线' if src[q] == 'D1' else 'H4'}位({int(cnt[q])}触)") for q in range(len(C))]
    ref = ensure_ref(F, F["H1"])
    for kd_, nm in (("PDH", "PDH"), ("PDL", "PDL"), ("PWH", "PWH"), ("PWL", "PWL")):
        v = ref[kd_][0][k1]
        if v == v: lv.append((float(v), nm))
    ab = sorted([x for x in lv if x[0] > px], key=lambda x: x[0]); be = sorted([x for x in lv if x[0] < px], key=lambda x: -x[0])
    ctx["up"] = ab[0] if ab else None; ctx["dn"] = be[0] if be else None; return ctx

def collapse(evs):
    seen = {}; out = []
    for e in evs:   # evs sorted by weight desc: keep the strongest of identical-level sweeps / same-type-same-level events
        k = (e["cat"], "" if e["cat"] == "sweep" else e["type"], int(round((e["level"] or e["px"]) / (0.3 * max(e["atr"], 1e-12))))) if e["cat"] in ("sweep", "snr", "ema") else (id(e),)
        if k in seen:
            if e["tf"] != seen[k]["tf"]: seen[k]["also"] = seen[k].get("also", []) + [e["tf"]]
            continue
        seen[k] = e; out.append(e)
    return out

def fmt_cluster(cl, ctx):
    d = cl["dir"]; ic = "🟢" if d > 0 else "🔴"; L = [f"{ic} {cl['sym'] if cl['sym'] != 'XAUUSD' else 'XAUUSD（XM GOLD#）'} {'偏多' if d > 0 else '偏空'}｜共振 ×{cl['ncat']}（{'、'.join(CATN[c] for c in cl['cats'])}）｜得分 {cl['score']:.1f}"]
    evs = collapse([e for e in cl["events"] if e["w"] >= 1.0] or cl["events"][:3]); nweak = len(cl["events"]) - sum(1 for e in cl["events"] if e["w"] >= 1.0)
    percat = {}; shown = []
    for e in evs:                       # at most 2 lines per category, 5 lines in total (strongest first)
        if percat.get(e["cat"], 0) >= 2 or len(shown) >= 5: continue
        percat[e["cat"]] = percat.get(e["cat"], 0) + 1; shown.append(e)
    for e in shown: L.append(f"· {e['text']}" + ("" if e["te"] >= cl["te"] - 45 * 60_000 else f"（{myt(e['te'])}）") + (f"（{'/'.join(sorted(set(e['also'])))} 也出现）" if e.get("also") else ""))
    if len(evs) > len(shown) or (nweak > 0 and any(e["w"] >= 1.0 for e in cl["events"])): L.append(f"· 另有 {len(evs) - len(shown) + nweak} 项较弱辅助信号（量能/均线/小周期等，见日志）")
    return "\n".join(L)

CATN = {"sweep": "扫流动性", "structure": "结构", "zone": "FVG或OB", "snr": "支撑阻力", "div": "背离", "macd": "MACD零轴", "vol": "量能", "ema": "均线", "pattern": "形态"}

def fmt_message(sym, cls, ctx, t, test=False):
    L = []
    if test: L.append("【测试消息，请忽略】以下是格式预览，不是真实提醒。")
    L += ["盘面提醒（仅提醒，非信号，自己判断）", f"{myt(t)} MYT｜现价 {P(ctx['price'])}", ""]
    for n, cl in enumerate(cls):
        if n: L.append("")
        L.append(fmt_cluster(cl, ctx) if n == 0 else "↔ 同时出现反向：\n" + fmt_cluster(cl, ctx))
    L.append("")
    pdt = ctx["pd"]; pds = "n/a" if not pdt else (f"已涨出 H4 区间上沿 {P(pdt[2])}（溢价区）" if pdt[0] > 100 else f"已跌出 H4 区间下沿 {P(pdt[1])}（折价区）" if pdt[0] < 0 else f"{'溢价' if pdt[0] >= 50 else '折价'} {pdt[0]:.0f}%（{P(pdt[1])}–{P(pdt[2])}）")
    L.append(f"背景：D1 {ctx['d1']}｜H4 {ctx['h4']}"); L.append(f"H4 区间：{pds}")
    def lv(x, s): return "—" if not x else f"{P(x[0])}（{x[1]}，{s}{abs(x[0] - ctx['price']):.{2 if ctx['price'] > 100 else 4}f}≈{abs(x[0] - ctx['price']) / ctx['atr_h1']:.1f}ATR）"
    L.append(f"上方：{lv(ctx['up'], '+')}")
    L.append(f"下方：{lv(ctx['dn'], '-')}")
    foot = f"ATR(H1) {P(ctx['atr_h1'])}"
    if sym == "XAUUSD": foot += ("｜量能为 tick 量｜Dukascopy 报价，与 XM 差几个点" if GOLD_VOL == "tick" else "｜量能为交易所成交量（Bitget XAUUSDT）｜报价与 XM 有差异")
    L.append(foot); return "\n".join(L)

# ============================== state / journal ==============================
def load_state(p):
    try: return json.load(open(p))
    except Exception: return {"seen": {}, "last_push": {}}
def save_state(p, st, now):
    cut = now - 7 * DAY; st["seen"] = {k: v for k, v in st["seen"].items() if v >= cut}
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(p)), suffix=".tmp")
    with os.fdopen(fd, "w") as f: json.dump(st, f)
    os.replace(tmp, p)
def trim_journal(p, now, days=30):
    """Keep the on-disk journal to the last `days` so Actions cache stays bounded. Detector scores are untouched."""
    if not p or not os.path.exists(p): return 0
    cut = now - days * DAY; kept = []
    for l in open(p, encoding="utf-8"):
        if not l.strip(): continue
        try: r = json.loads(l)
        except Exception: continue
        if int(r.get("created_ms") or 0) >= cut: kept.append(l if l.endswith("\n") else l + "\n")
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(p)) or ".", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f: f.writelines(kept)
    os.replace(tmp, p); return len(kept)
def _pack_last(ctx, note, closed, F):
    pack = {"ctx": ctx, "last_end": note["last_end"], "closed": closed, "source": note.get("source") or "", "errors": note.get("errors") or [], "F": F}
    if note.get("gold_caliber"):
        pack["gold_basis"] = note.get("gold_basis")
        pack["gold_caliber"] = note.get("gold_caliber")
    return pack
def jrec(cl, ctx, sent, note):
    return {"id": f"mw-{pd.to_datetime(cl['te'], unit='ms', utc=True).tz_convert(D.MYT):%Y%m%d-%H%M}-{cl['sym']}-{'L' if cl['dir'] > 0 else 'S'}", "source": "market_watch", "created_ms": cl["te"], "created_myt": myt(cl["te"]), "logged_at": D.now_ms(),
            "symbol": cl["sym"], "dir": cl["dir"], "tier": cl["tier"], "score": cl["score"], "ncat": cl["ncat"], "cats": cl["cats"], "price": ctx["price"], "atr_h1": ctx["atr_h1"], "d1": ctx["d1"], "h4": ctx["h4"],
            "events": [{k: e[k] for k in ("tf", "type", "cat", "dir", "level", "w", "te", "text", "high")} for e in cl["events"]], "sent": sent, "note": note}

# ============================== live run ==============================
def scan_symbol(sym, now, state, a, out):
    if sym == "XAUUSD" and not D.gold_open(now - 60_000):
        out("XAUUSD：黄金休市，跳过")
        if WANT_CTX:
            base, note = load_base(sym, now, topup=(not a.asof) or (a.asof_topup)); F = make_frames(base, sym); F["note"] = note
            LAST[sym] = _pack_last(context(F, now), note, True, F)
        return [], None
    base, note = load_base(sym, now, topup=(not a.asof) or (a.asof_topup))
    if len(base) < 6000: raise RuntimeError("数据不足（%d 根 M15）" % len(base))
    age = (now - note["last_end"]) / 60000
    if age > CFG["stale_min"] and not a.asof: raise RuntimeError(f"数据过旧：最新已收盘 M15 距现在 {age:.0f} 分钟（{note['source'][:40]}；{'；'.join(note['errors'])[:120]}）")
    F = make_frames(base, sym); F["note"] = note
    ev = all_events(F, live_t=now, t_end=now); seen = set(state["seen"].keys())
    cls = [apply_cooldown(c, state) for c in make_clusters(sym, ev, now, seen, F)]
    consumed = set()
    for c in cls: consumed.update(c["all_new_keys"])
    return cls, (F, ev, consumed)

def main():
    ap = argparse.ArgumentParser(description="盘面提醒扫描（仅提醒，非信号）")
    ap.add_argument("--dry-run", action="store_true", help="只打印：不写日志、不写状态"); ap.add_argument("--no-send", action="store_true", help="写日志/状态。Telegram 已移除，此开关始终生效")
    ap.add_argument("--quiet", action="store_true", help="没有提醒时不输出任何东西"); ap.add_argument("--asof", default=None, help="MYT 'YYYY-MM-DD HH:MM'：按那个时刻回放（数据截到该时刻）")
    ap.add_argument("--asof-topup", action="store_true", help="--asof 时也联网补数据"); ap.add_argument("--symbols", default=",".join(SYMBOLS)); ap.add_argument("--state-file", default=STATE); ap.add_argument("--journal-file", default=JOURNAL)
    ap.add_argument("--test-message", action="store_true", help="消息加「测试消息，请忽略」前缀（用于验证送达格式）"); ap.add_argument("--show-events", action="store_true", help="打印近期所有原始事件（调试）")
    ap.add_argument("--build-cache", action="store_true", help="只建立/更新本地 K 线缓存")
    a = ap.parse_args(); a.no_send = True   # Telegram sender removed; never send, never read keys
    t0 = time.time()
    now = D.now_ms() if not a.asof else int(pd.Timestamp(a.asof).tz_localize(D.MYT).value // 10**6)
    out = (lambda *x: None) if a.quiet else print; errors = []
    if a.build_cache:
        for s in a.symbols.split(","):
            b, n = load_base(s, D.now_ms()); print(s, len(b), myt(n["last_end"]))
        return 0
    state = load_state(a.state_file); nsent = 0; nj = 0; npush_dry = 0
    for sym in a.symbols.split(","):
        try:
            cls, pack = scan_symbol(sym, now, state, a, out)
            if pack is None: continue
            F, ev, consumed = pack
            if a.show_events:
                for e in ev:
                    if e["te"] > now - 3 * H1: print("  EV", myt(e["te"]), e["tf"], e["type"], e["dir"], e["w"], e["text"])
            pushes = sorted([c for c in cls if c["tier"] == "push"], key=lambda c: -c["score"]); jours = [c for c in cls if c["tier"] == "journal"]
            ctx = context(F, now); ok = True
            if WANT_CTX: LAST[sym] = _pack_last(ctx, F["note"], False, F)
            npush_dry += len(pushes[:2])
            if pushes:
                msg = fmt_message(sym, pushes[:2], ctx, now, test=a.test_message)
                print("\n" + "=" * 50 + "\n" + msg + "\n" + "=" * 50)
            out(f"{sym}：扫描完成（数据到 {myt(F['note']['last_end'])} MYT）事件 {sum(1 for e in ev if e['te'] > now - 45 * 60_000)}（近45分钟），推送 {len(pushes)}，日志 {len(jours)}")
            if a.dry_run or not ok: continue
            for c in pushes[:2]: print(f"盘面提醒已{'记录（未发送）' if a.no_send else '推送'}：{sym} {'偏多' if c['dir'] > 0 else '偏空'} 共振×{c['ncat']}（{'、'.join(CATN[x] for x in c['cats'])}）得分 {c['score']:.1f}｜{myt(now)} MYT")
            for c in pushes[:2]:
                D_ = jrec(c, ctx, not a.no_send, None); open(a.journal_file, "a").write(json.dumps(D_, ensure_ascii=False) + "\n"); nsent += 1
                state["last_push"][sym] = {"te": c["te"], "dir": c["dir"], "score": c["score"]}
            for c in pushes[2:] + jours: open(a.journal_file, "a").write(json.dumps(jrec(c, ctx, False, c.get("note")), ensure_ascii=False) + "\n"); nj += 1
            for k in consumed: state["seen"][k] = now
        except Exception as e:
            import traceback; errors.append(f"{sym}: {type(e).__name__}: {e}"); 
            if os.environ.get("MW_DEBUG"): traceback.print_exc()
    ERRORS[:] = errors
    if not a.dry_run:
        if not os.path.exists(a.journal_file): open(a.journal_file, "a").close()
        save_state(a.state_file, state, now); nkeep = trim_journal(a.journal_file, now, 30)
        if not a.quiet: print(f"日志保留 {nkeep} 条（最近 30 天）")
    if not a.quiet: print(f"\n完成：{'将推送' if a.dry_run else '推送'} {nsent if not a.dry_run else npush_dry}，仅日志 {nj}，用时 {time.time() - t0:.0f}s")
    for e in errors: print("错误：" + e, file=sys.stderr)
    return 1 if errors else 0

if __name__ == "__main__": sys.exit(main())
