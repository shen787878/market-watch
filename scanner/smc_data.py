#!/usr/bin/env python3
"""Data + simulation helpers for smc_review.py / smc_journal.py. Public data only, NO keys, offline tooling (no orders, no Telegram).
Gold : Dukascopy XAUUSD BID 1m day files (public). Today/yesterday are re-fetched every run. If the market is open and Dukascopy is
       stale (>20 min), the gap is bridged with Bitget XAUUSDT 1m (basis-shifted, volume = NaN) and flagged.
Crypto: Bitget public 15m candles (latest 1000) merged into a local cache; older/gap data from Binance public klines."""
import os, sys, time, glob, datetime as dt, requests, numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); ST = os.path.dirname(HERE)
sys.path.insert(0, ST); sys.path.insert(0, HERE)
import fetch_data as FD, smc_assist as S
CACHE = os.path.join(HERE, "cache"); os.makedirs(os.path.join(CACHE, "xau_days"), exist_ok=True)
JOURNAL = os.path.join(HERE, "smc_journal.jsonl")
UA = {"User-Agent": "Mozilla/5.0"}
GOLD_EQ, CRYPTO_EQ = 550.0, 142.0
COST = {"gold_pts": 0.35 + 0.10, "maker": 0.0002, "taker": 0.0006, "slip": 0.0002}
EXPIRE_H, TIMEOUT_H = 48, 72
MYT = "Asia/Kuala_Lumpur"

def now_ms(): return int(time.time() * 1000)
def fmt(ms, z=MYT):
    return pd.to_datetime(ms, unit="ms", utc=True).tz_convert(z).strftime("%m-%d %H:%M")
def gold_open(ms):
    x = pd.to_datetime(ms, unit="ms", utc=True).tz_convert("America/New_York"); wd, h = x.dayofweek, x.hour
    if wd == 5 or (wd == 4 and h >= 17) or (wd == 6 and h < 17): return False
    return h != 17   # daily 17:00-18:00 NY break

# ---------------- gold ----------------
def _refresh_day(d):
    p = os.path.join(FD.OUT, "xau_days", f"{d:%Y%m%d}.csv.gz"); bak = None
    if os.path.exists(p): bak = p + ".bak"; os.replace(p, bak)
    r = FD.xau_day(d)
    if r != "ok" and bak: os.replace(bak, p)
    elif bak and os.path.exists(bak): os.remove(bak)
    return r

def bitget_1m(sym="XAUUSDT", limit=1000):
    r = requests.get("https://api.bitget.com/api/v2/mix/market/candles", params={"symbol": sym, "productType": "USDT-FUTURES", "granularity": "1m", "limit": limit}, headers=UA, timeout=15).json()
    if r.get("code") != "00000": raise RuntimeError(str(r)[:120])
    df = pd.DataFrame([x[:6] for x in r["data"]], columns=FD.COLS).astype(float); df["ts"] = df.ts.astype("int64")
    df = df.sort_values("ts").drop_duplicates("ts"); return df[df.ts + 60_000 <= now_ms()].reset_index(drop=True)

def gold_1m(days=150):
    """-> (df 1m closed bars [ts,open,high,low,close,volume], note dict)"""
    from concurrent.futures import ThreadPoolExecutor
    today = dt.datetime.now(dt.timezone.utc).date(); start = today - dt.timedelta(days)
    have = {os.path.basename(f) for d in (os.path.join(ST, "research", "data", "dukascopy_xau", "days"), os.path.join(CACHE, "xau_days")) for f in glob.glob(os.path.join(d, "*.csv.gz"))}
    ep = os.path.join(CACHE, "xau_empty.txt"); empty = set(open(ep).read().split()) if os.path.exists(ep) else set()
    todo = []
    for k in range(days + 1):
        d = start + dt.timedelta(k)
        if d.weekday() == 5: continue
        recent = (today - d).days <= 1; key = f"{d:%Y%m%d}"
        if recent or (key + ".csv.gz" not in have and key not in empty): todo.append((d, recent))
    errs = []
    def one(t):
        d, recent = t
        try: return d, recent, (_refresh_day(d) if recent else FD.xau_day(d))
        except Exception: return d, recent, "err"
    if todo:
        print(f"Dukascopy 待获取 {len(todo)} 天", flush=True)
        done = {"n": 0}
        def one_p(t):
            r = one(t); done["n"] += 1
            if done["n"] % 40 == 0 or done["n"] == len(todo): print(f"Dukascopy {done['n']}/{len(todo)}", flush=True)
            return r
        with ThreadPoolExecutor(4) as ex: res = list(ex.map(one_p, todo))
        new_empty = [f"{d:%Y%m%d}" for d, recent, r in res if r == "e" and not recent]
        if new_empty: open(ep, "w").write("\n".join(sorted(empty | set(new_empty))))
        errs = [f"{d:%m-%d}:{r}" for d, recent, r in res if r in ("fail", "err")]
    df = S.load_gold(f"{start:%Y-%m-%d}")
    note = {"source": "Dukascopy XAUUSD BID 1m（公开，非 XM 报价，与 XM GOLD# 约差几毫点~几点）", "fallback_from": None, "vol_type": "tick", "fetch_errors": errs}
    last_end = int(df.ts.iloc[-1]) + 60_000; now = now_ms(); note["last_bar_end"] = last_end
    note["stale_min"] = round((now - last_end) / 60000, 1); note["market_open"] = gold_open(now)
    if note["market_open"] and now - last_end > 20 * 60_000:
        try:
            b = bitget_1m(); ov = b[b.ts.isin(df.ts.iloc[-300:])]
            if len(ov) >= 30:
                m = df.set_index("ts").close.reindex(ov.ts).values; basis = float(np.median(m - ov.close.values))
                nb = b[b.ts + 60_000 > last_end].copy()
                for c in ("open", "high", "low", "close"): nb[c] = nb[c] + basis
                nb["volume"] = np.nan
                if len(nb):
                    df = pd.concat([df, nb[FD.COLS]]).drop_duplicates("ts").reset_index(drop=True)
                    note.update({"fallback_from": int(nb.ts.iloc[0]), "basis": round(basis, 3), "source": note["source"] + " + Bitget XAUUSDT 1m 补最新 %d 根（已按价差 %+.2f 平移，量能不可用）" % (len(nb), basis)})
        except Exception as e: note["fallback_err"] = str(e)[:100]
    elif not note["market_open"]:
        try: b = bitget_1m(limit=5); note["bitget_ref"] = (float(b.close.iloc[-1]), int(b.ts.iloc[-1]) + 60_000)
        except Exception: pass
    note["last_bar_end"] = int(df.ts.iloc[-1]) + 60_000
    return df, note

# ---------------- crypto ----------------
def _binance(sym, start):
    rows = []
    while True:
        r = requests.get("https://fapi.binance.com/fapi/v1/klines", params={"symbol": sym, "interval": "15m", "startTime": start, "limit": 1500}, headers=UA, timeout=20); r.raise_for_status(); d = r.json()
        if not d: break
        rows += [x[:6] for x in d]; start = int(d[-1][0]) + 900_000
        if len(d) < 1500: break
    df = pd.DataFrame(rows, columns=FD.COLS).astype(float); df["ts"] = df.ts.astype("int64"); return df

def crypto_15m(sym, days=150):
    p = os.path.join(CACHE, f"live_{sym}_15m.csv.gz"); p0 = os.path.join(CACHE, f"{sym}_15m.csv.gz")
    if os.path.exists(p): c = pd.read_csv(p)
    elif os.path.exists(p0): c = pd.read_csv(p0)
    else: c = pd.DataFrame(columns=FD.COLS)
    note = {"source": "", "vol_type": "real", "fetch_errors": []}
    fresh = None
    try:
        r = requests.get("https://api.bitget.com/api/v2/mix/market/candles", params={"symbol": sym, "productType": "USDT-FUTURES", "granularity": "15m", "limit": 1000}, headers=UA, timeout=15).json()
        if r.get("code") != "00000": raise RuntimeError(str(r)[:120])
        fresh = pd.DataFrame([x[:6] for x in r["data"]], columns=FD.COLS).astype(float); fresh["ts"] = fresh.ts.astype("int64")
        fresh = fresh.sort_values("ts").drop_duplicates("ts"); fresh = fresh[fresh.ts + 900_000 <= now_ms()].reset_index(drop=True)
        note["source"] = "Bitget 公开 K 线（USDT 永续）"
    except Exception as e:
        note["fetch_errors"].append("bitget:" + str(e)[:80])
        try: fresh = _binance(sym, int(c.ts.iloc[-1]) + 900_000 if len(c) else 0); note["source"] = "Binance 合约公开 K 线（Bitget 失败后的备用）"
        except Exception as e2: note["fetch_errors"].append("binance:" + str(e2)[:80])
    if fresh is not None and len(fresh):
        fresh = fresh[["ts", "open", "high", "low", "close", "volume"]]
        if len(c) and int(c.ts.iloc[-1]) + 900_000 < int(fresh.ts.iloc[0]):
            try: gap = _binance(sym, int(c.ts.iloc[-1]) + 900_000); c = pd.concat([c, gap]); note["source"] += "；更早缺口用 Binance 补"
            except Exception as e: note["fetch_errors"].append("gapfill:" + str(e)[:80])
        c = pd.concat([c, fresh])
    else: note["source"] = (note["source"] or "仅本地缓存（联网失败）")
    c = c.drop_duplicates("ts", keep="last").sort_values("ts"); c = c[c.ts + 900_000 <= now_ms()].reset_index(drop=True)
    c.to_csv(p, index=False)
    note["last_bar_end"] = int(c.ts.iloc[-1]) + 900_000; note["stale_min"] = round((now_ms() - note["last_bar_end"]) / 60000, 1)
    return c[c.ts >= now_ms() - days * 86_400_000].reset_index(drop=True), note

import functools
@functools.lru_cache(maxsize=8)
def contract_info(sym):
    dflt = {"BTCUSDT": (0.0001, 0.0001, 5.0, 150), "ETHUSDT": (0.01, 0.01, 5.0, 150)}.get(sym, (0.01, 0.01, 5.0, 100))
    try:
        d = requests.get("https://api.bitget.com/api/v2/mix/market/contracts", params={"productType": "USDT-FUTURES", "symbol": sym}, headers=UA, timeout=10).json()["data"][0]
        return {"min_qty": float(d["minTradeNum"]), "step": float(d["sizeMultiplier"]), "min_usdt": float(d["minTradeUSDT"]), "max_lev": int(d["maxLever"]), "src": "Bitget contracts API"}
    except Exception:
        return {"min_qty": dflt[0], "step": dflt[1], "min_usdt": dflt[2], "max_lev": dflt[3], "src": "默认值（API 失败）"}

def load_base(symbol, days=150):
    return gold_1m(days) if symbol == "XAUUSD" else crypto_15m(symbol, days)

# ---------------- costs / sim ----------------
def cost_R(symbol, entry, exit_, dist):
    if symbol == "XAUUSD": return COST["gold_pts"] / dist
    return (entry * COST["maker"] + exit_ * (COST["taker"] + COST["slip"])) / dist

def simulate(rec, df, base_ms):
    """Mechanical result of the planned limit order, created at rec['created_ms']. Same-bar stop+target -> stop. Returns dict of mech_* fields."""
    d = 1 if rec["direction"] == "long" else -1; e, s, tp = rec["entry"], rec["stop"], rec["target"]; dist = abs(e - s)
    T, O, H, L, C = (df[c].values for c in ("ts", "open", "high", "low", "close")); n = len(T)
    cre = rec["created_ms"]; i0 = int(np.searchsorted(T, cre, side="left")); exp = cre + EXPIRE_H * 3_600_000
    out = {"mech_status": "pending", "mech_fill_price": None, "mech_fill_time": None, "mech_exit_price": None, "mech_exit_time": None,
           "mech_exit_reason": None, "mech_R_gross": None, "mech_R_net": None, "mech_cost_R": None, "mech_data_to": int(T[-1] + base_ms) if n else None}
    fill = -1
    for j in range(i0, n):
        if T[j] >= exp: out["mech_status"] = "expired"; return out
        if (d == 1 and L[j] <= e) or (d == -1 and H[j] >= e): fill = j; break
        if (d == 1 and H[j] >= tp) or (d == -1 and L[j] <= tp): out["mech_status"] = "cancelled"; out["mech_exit_reason"] = "target_before_fill"; out["mech_exit_time"] = int(T[j]); return out
    if fill < 0:
        if n and T[-1] + base_ms >= exp: out["mech_status"] = "expired"
        return out
    ent = O[fill] if ((d == 1 and O[fill] < e) or (d == -1 and O[fill] > e)) else e
    out.update({"mech_status": "open", "mech_fill_price": float(ent), "mech_fill_time": int(T[fill])})
    iend = int(np.searchsorted(T, T[fill] + TIMEOUT_H * 3_600_000)); ex = why = None; j = fill
    for j in range(fill, min(iend, n)):
        if (d == 1 and L[j] <= s) or (d == -1 and H[j] >= s): ex, why = s, "stop"; break
        if j > fill and ((d == 1 and H[j] >= tp) or (d == -1 and L[j] <= tp)): ex, why = tp, "target"; break
    if ex is None:
        if iend < n: ex, why, j = C[iend - 1], "timeout72h", iend - 1
        else: return out
    g = (ex - ent) * d / dist; c = cost_R(rec["symbol"], ent, ex, dist)
    out.update({"mech_status": "closed", "mech_exit_price": float(ex), "mech_exit_time": int(T[j]), "mech_exit_reason": why,
                "mech_R_gross": round(float(g), 3), "mech_cost_R": round(float(c), 3), "mech_R_net": round(float(g - c), 3)})
    return out

def bars_for(symbol, since_ms):
    days = int((now_ms() - since_ms) / 86_400_000) + 4
    df, note = load_base(symbol, max(days, 5))
    return df[df.ts >= since_ms - 3_600_000].reset_index(drop=True), (60_000 if symbol == "XAUUSD" else 900_000), note

# ---------------- journal io ----------------
import json, tempfile
def jload():
    if not os.path.exists(JOURNAL): return []
    return [json.loads(l) for l in open(JOURNAL) if l.strip()]
def jsave(recs):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(JOURNAL)), suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        for r in recs: f.write(json.dumps(r, ensure_ascii=False, default=lambda o: o.item() if hasattr(o, "item") else str(o)) + "\n")
    os.replace(tmp, JOURNAL)
def jappend(rec):
    with open(JOURNAL, "a") as f: f.write(json.dumps(rec, ensure_ascii=False, default=lambda o: o.item() if hasattr(o, "item") else str(o)) + "\n")
