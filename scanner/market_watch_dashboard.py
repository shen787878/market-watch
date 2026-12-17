#!/usr/bin/env python3
"""market_watch_dashboard.py — runs a normal market_watch scan with --no-send (NO Telegram, state/journal stay current) and exports ONE JSON snapshot for the web dashboard Page.
Output: dashboard/market_watch_dashboard.json (also printed path/size on stdout).  Usage: python3 market_watch_dashboard.py [--no-scan] [--build-seed] [--out PATH]
Alerts = live journal records (标 实时) + replay seed for the part before the first live run (标 回放)."""
import os, sys, json, time, argparse
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import market_watch as M, smc_data as D, smc_assist as S
DASH = os.path.join(HERE, "dashboard"); os.makedirs(DASH, exist_ok=True)
OUT = os.path.join(DASH, "market_watch_dashboard.json"); SEED = os.path.join(DASH, "replay_seed.json"); META = os.path.join(DASH, "meta.json")
NAMES = {"XAUUSD": "黄金 XAUUSD（XM GOLD#）", "BTCUSDT": "BTCUSDT", "ETHUSDT": "ETHUSDT", "SOLUSDT": "SOLUSDT", "BNBUSDT": "BNBUSDT", "XRPUSDT": "XRPUSDT"}
DAYS = 7; MAX_ITEMS = 150; MAX_BYTES = 2_000_000; NEWLB = M.CFG["new_lb_min"] * 60_000

def lines_for(events, t, n):
    ev = sorted(events, key=lambda e: -e["w"]); strong = [e for e in ev if e["w"] >= 1.0] or ev[:3]; out = []; seen = set(); percat = {}
    for e in strong:
        k = (e["cat"], "" if e["cat"] == "sweep" else e["type"], int(round((e.get("level") or 0) * 1000 / max(abs(e.get("level") or 1), 1e-9))) if e.get("level") else e["text"])
        if k in seen or percat.get(e["cat"], 0) >= 2: continue
        seen.add(k); percat[e["cat"]] = percat.get(e["cat"], 0) + 1
        tx = e["text"]; tx = tx if len(tx) <= 64 else tx[:63] + "…"
        out.append(tx + ("" if e["te"] >= t - NEWLB else f"（{M.myt(e['te'])}）"))
        if len(out) >= n: break
    return out

def item(src, sym, t, d, tier, score, ncat, cats, events, price, uid, nl):
    tfs = sorted({e["tf"] for e in events if e["w"] >= 1.0} or {e["tf"] for e in events}, key=lambda x: ["H4", "H1", "M15"].index(x) if x in ("H4", "H1", "M15") else 9)
    rec = {"id": uid, "t": int(t), "tm": M.myt(t), "src": src, "sym": sym, "dir": int(d), "tier": tier, "score": round(float(score), 1), "ncat": int(ncat), "cats": [M.CATN.get(c, c) for c in cats], "tfs": tfs, "price": float(price), "lines": lines_for(events, t, nl)}
    if events:
        top = max(events, key=lambda e: e.get("w") or 0)
        if top.get("te"): rec["focusT"] = int(top["te"]); rec["focusTf"] = top.get("tf") or (tfs[0] if tfs else "M15")
    return rec

def build_seed(days=10):
    src = os.path.join(HERE, "calib_mw", "alerts_final.json")
    if not os.path.exists(src):
        with open(SEED, "w", encoding="utf-8") as f:
            json.dump({"built_ms": int(time.time() * 1000), "end_ms": 0, "items": []}, f, ensure_ascii=False)
        return 0
    R = json.load(open(src)); end = max(r["t"] for r in R); out = []
    for r in R:
        if r["t"] < end - days * 86_400_000: continue
        if r["tier"] == "journal" and r["score"] < M.CFG["journal_score"]: continue
        if r["tier"] not in ("push", "journal"): continue
        out.append(item("回放", r["sym"], r["t"], r["dir"], r["tier"], r["score"], r["ncat"], r["cats"], r["events"], r["px"], f"seed-{r['sym']}-{r['t']}-{r['dir']}", 6))
    json.dump({"built_ms": int(time.time() * 1000), "end_ms": int(end), "items": out}, open(SEED, "w"), ensure_ascii=False)
    return len(out)

def export_gold_basis(last):
    """Spread subtracted from Bitget XAUUSDT so live quotes sit on the Dukascopy/XM scale.
    Scanner stores Dukascopy minus Bitget (added to Bitget). This returns the opposite sign: Bitget minus XM.
    caliber xm = history was shifted onto Dukascopy; bitget = native Bitget scale; unknown = not computed."""
    if not last: return 0, "unknown"
    cal = last.get("gold_caliber") or "unknown"
    if cal == "bitget": return 0, "bitget"
    b = last.get("gold_basis")
    if b is None: return 0, cal
    return round(-float(b), 4), cal

def nearest(x, price, atr):
    if not x: return None
    return {"price": x[0], "label": x[1], "dist": abs(x[0] - price), "atr": round(abs(x[0] - price) / atr, 1) if atr else None}

# ============================== chart slots (one per symbol) ==============================
CH_BARS = 200; CH_MAX = 500_000
MARK = {"sweep_ref", "sweep_eq", "sweep_swing", "choch", "bos", "div_reg", "div_hid", "div_reg_rsi", "div_hid_rsi", "dtb", "dtb_break", "vol_spike", "vol_climax", "macd_zero_ret", "snr_break", "snr_retest"}
def dp_for(p): a = abs(p); return 1 if a >= 10000 else 2 if a >= 100 else 3 if a >= 10 else 4 if a >= 1 else 5
def sig3(v):
    v = float(v)
    if v <= 0 or v != v: return 0
    x = float(f"{v:.3g}"); return int(x) if x >= 100 else x

def chart_tf(F, tf, now, dp, nbars, evcap):
    T = F[tf]; k = M.last_idx(T, now); s = max(k - nbars + 1, 1); R = lambda x: round(float(x), dp)
    rng = range(s, k + 1); pv = s - 1; e12 = S.ema(T.c, 12); e26 = S.ema(T.c, 26)
    o = {"t": [int(T.ts[i] // 60000) for i in rng], "o": [R(T.o[i]) for i in rng], "h": [R(T.h[i]) for i in rng], "l": [R(T.l[i]) for i in rng], "c": [R(T.c[i]) for i in rng], "v": [sig3(T.v[i]) for i in rng],
         "seed": {"e20": round(float(T.ema[20][pv]), dp + 3), "e60": round(float(T.ema[60][pv]), dp + 3), "e120": round(float(T.ema[120][pv]), dp + 3), "e200": round(float(T.ema[200][pv]), dp + 3),
                  "e12": round(float(e12[pv]), dp + 4), "e26": round(float(e26[pv]), dp + 4), "dea": round(float(T.dea[pv]), dp + 4)}, "ev": [], "fvg": []}
    ev = M.cooldown_filter(M.gen_events(F, tf, max(s - 60, 0)))
    ev = [e for e in ev if s <= e["i"] <= k and e["te"] <= now and e["type"] in MARK]
    ev = sorted(sorted(ev, key=lambda e: -e["w"])[:evcap], key=lambda e: (e["i"], -e["w"]))
    for e in ev:
        tx = e["text"][len(tf) + 1:] if e["text"].startswith(tf + " ") else e["text"]; tx = tx if len(tx) <= 56 else tx[:55] + "…"
        x = {"i": e["i"] - s, "ty": e["type"], "d": e["dir"], "lv": (R(e["level"]) if e["level"] is not None else 0), "tx": tx, "w": round(e["w"], 1), "dv": []}
        if e["type"].startswith("div"):
            up = e["sub"].endswith("U"); j2 = e["i"] - M.PIV; piv = np.flatnonzero(T.ph if up else T.pl); pr = piv[piv < j2]
            if pr.size and pr[-1] >= s: j1 = int(pr[-1]); x["dv"] = [j1 - s, R(T.h[j1] if up else T.l[j1]), j2 - s, R(T.h[j2] if up else T.l[j2])]
        o["ev"].append(x)
    h, l, a = T.h, T.l, T.atr; fv = []
    for i in range(max(s - M.ZONE_LB[tf], 2), k + 1):
        for d in (1, -1):
            if (l[i] > h[i - 2]) if d > 0 else (h[i] < l[i - 2]):
                lo, hi = (h[i - 2], l[i]) if d > 0 else (h[i], l[i - 2])
                if hi - lo < M.FVG_MIN[tf] * a[i - 1]: continue
                if i < k:
                    if d > 0:
                        mn = l[i + 1:k + 1].min()
                        if mn <= lo: continue
                        hi = min(hi, mn)
                    else:
                        mx = h[i + 1:k + 1].max()
                        if mx >= hi: continue
                        lo = max(lo, mx)
                fv.append([max(i - 1 - s, 0), d, R(lo), R(hi)])
    o["fvg"] = fv[-8:]
    return o

def chart_slot(sym, L, now, nbars=CH_BARS, evcap=60):
    F = L["F"]; dp = dp_for(float(F["M15"].c[-1])); out = {"sym": sym, "status": "休市" if L["closed"] else "正常", "dataTo": M.myt(L["last_end"]), "generated": M.myt(now), "dp": dp, "levels": [], "tfs": {}}
    if not L["closed"] and (now - L["last_end"]) / 60000 > M.CFG["stale_min"]: out["status"] = "数据过旧"
    R = lambda x: round(float(x), dp); k4 = M.last_idx(F["H4"], now); k1 = M.last_idx(F["H1"], now)
    if k4 >= 30:
        C, cnt, src = M.snr_at(F, k4); out["levels"] = [{"p": R(C[q]), "n": int(cnt[q]), "src": src[q]} for q in range(len(C))]
    ref = M.ensure_ref(F, F["H1"])
    for nm in ("PDH", "PDL", "PWH", "PWL"):
        v = ref[nm][0][k1]
        if v == v: out["levels"].append({"p": R(v), "n": 0, "src": nm})
    for tf in ("M15", "H1", "H4"): out["tfs"][tf] = chart_tf(F, tf, now, dp, nbars, evcap)
    return out

def build_charts(now, syms, out_dir):
    os.makedirs(out_dir, exist_ok=True); res = {}
    for s in syms:
        p = os.path.join(out_dir, f"chart_{s}.json"); L = M.LAST.get(s)
        try:
            if not L or "F" not in L: raise RuntimeError("本轮无数据")
            for nb, cap in ((200, 60), (200, 40), (170, 30), (140, 25), (110, 20)):
                ch = chart_slot(s, L, now, nb, cap); sz = len(json.dumps(ch, ensure_ascii=False, separators=(",", ":")).encode())
                if sz <= CH_MAX: break
        except Exception as e:
            if not os.path.exists(p): print(f"chart {s}: {type(e).__name__}: {e}", file=sys.stderr); continue
            ch = json.load(open(p)); ch["status"] = "出错（显示上次数据）"
        json.dump(ch, open(p + ".tmp", "w"), ensure_ascii=False, separators=(",", ":")); os.replace(p + ".tmp", p); res["chart_" + s] = ch
    return res

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--no-scan", action="store_true"); ap.add_argument("--build-seed", action="store_true"); ap.add_argument("--out", default=OUT); ap.add_argument("--symbols", default=",".join(M.SYMBOLS))
    a = ap.parse_args(); t0 = time.time()
    if a.build_seed or not os.path.exists(SEED): print("seed items:", build_seed())
    now = D.now_ms(); errors = []
    if not a.no_scan:
        M.WANT_CTX = True; sys.argv = ["market_watch.py", "--no-send", "--quiet", "--symbols", a.symbols]
        import io, contextlib
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf): rc = M.main()
        errors = [l[3:] if l.startswith("错误：") else l for l in buf.getvalue().splitlines() if l.strip()]
    meta = json.load(open(META)) if os.path.exists(META) else {}
    if "live_since" not in meta: meta["live_since"] = now; json.dump(meta, open(META, "w"))
    live_since = int(meta["live_since"]); lo = now - DAYS * 86_400_000
    items = []
    if os.path.exists(M.JOURNAL):
        for l in open(M.JOURNAL):
            try: r = json.loads(l)
            except Exception: continue
            if r.get("source") != "market_watch" or r["created_ms"] < lo or r["tier"] not in ("push", "journal"): continue
            items.append(item("实时", r["symbol"], r["created_ms"], r["dir"], r["tier"], r["score"], r["ncat"], r["cats"], r["events"], r["price"], r["id"], 6))
    seed = json.load(open(SEED))["items"]
    items += [x for x in seed if lo <= x["t"] < live_since]
    items.sort(key=lambda x: -x["t"])
    # per-day counts (before any capping)
    days = [pd.Timestamp(now - k * 86_400_000, unit="ms", tz="UTC").tz_convert(D.MYT).strftime("%m-%d") for k in range(DAYS - 1, -1, -1)]
    syms = [s for s in M.SYMBOLS if s in a.symbols.split(",")]
    per = {tier: {s: [0] * DAYS for s in syms} for tier in ("push", "journal")}
    for x in items:
        dkey = pd.Timestamp(x["t"], unit="ms", tz="UTC").tz_convert(D.MYT).strftime("%m-%d")
        if dkey in days and x["sym"] in per[x["tier"]]: per[x["tier"]][x["sym"]][days.index(dkey)] += 1
    # symbols
    rows = []
    for s in syms:
        L = M.LAST.get(s); n_p = sum(1 for x in items if x["sym"] == s and x["tier"] == "push"); n_j = sum(1 for x in items if x["sym"] == s and x["tier"] == "journal")
        lastit = next((x for x in items if x["sym"] == s), None)
        row = {"sym": s, "name": NAMES[s], "status": "出错", "price": None, "atr": None, "d1": None, "h4": None, "pd": None, "pdPct": None, "up": None, "down": None, "dataTo": None, "push7d": n_p, "journal7d": n_j,
               "last": (f"{lastit['tm']} {'偏多' if lastit['dir'] > 0 else '偏空'}" if lastit else None)}
        if L:
            c = L["ctx"]; pdt = c["pd"]; age = (now - L["last_end"]) / 60000
            row.update({"price": c["price"], "atr": c["atr_h1"], "d1": c["d1"], "h4": c["h4"], "up": nearest(c["up"], c["price"], c["atr_h1"]), "down": nearest(c["dn"], c["price"], c["atr_h1"]), "dataTo": M.myt(L["last_end"])})
            if pdt: row["pdPct"] = round(pdt[0]); row["pd"] = ("已涨出 H4 区间上沿" if pdt[0] > 100 else "已跌出 H4 区间下沿" if pdt[0] < 0 else f"{'溢价' if pdt[0] >= 50 else '折价'} {pdt[0]:.0f}%")
            row["status"] = "休市" if L["closed"] else ("数据过旧" if age > M.CFG["stale_min"] else "正常")
        rows.append(row)
    # SetPageData refuses a value whose key changes JSON kind (e.g. object -> null), so never emit null: "" / 0 / an empty level object instead
    EMPTY = {"price": 0, "label": "", "dist": 0, "atr": 0}
    for row in rows:
        for k_ in ("up", "down"):
            row[k_] = dict(EMPTY) if row[k_] is None else {**row[k_], "atr": row[k_]["atr"] if row[k_]["atr"] is not None else 0}
        for k_ in ("price", "atr", "pdPct"): row[k_] = 0 if row[k_] is None else row[k_]
        for k_ in ("d1", "h4", "pd", "dataTo", "last"): row[k_] = "" if row[k_] is None else row[k_]
    gb, gcal = export_gold_basis(M.LAST.get("XAUUSD"))
    for row in rows:
        if row["sym"] == "XAUUSD":
            row["goldBasis"] = gb
            row["goldCaliber"] = gcal
    sources = {}
    for s in syms:
        L = M.LAST.get(s) or {}
        sources[s] = {"source": L.get("source") or "", "errors": list(L.get("errors") or [])}
    snap = {"generated": M.myt(now), "generatedMs": now, "liveSince": M.myt(live_since), "days": days, "errors": errors[:4], "goldBasis": gb, "goldCaliber": gcal, "sources": sources, "symbols": rows, "perDay": per, "alerts": [], "capped": False}
    keep = items[:MAX_ITEMS]
    if len(items) > MAX_ITEMS: snap["capped"] = True
    def size(): return len(json.dumps(snap, ensure_ascii=False, separators=(",", ":")).encode())
    snap["alerts"] = keep
    while size() > MAX_BYTES and snap["alerts"]:
        js = [i for i, x in enumerate(snap["alerts"]) if x["tier"] == "journal"]
        snap["capped"] = True
        if js: snap["alerts"].pop(js[-1])      # drop the oldest journal-tier item first
        else: snap["alerts"].pop()
    snap["shown"] = len(snap["alerts"]); snap["total"] = len(items)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    tmp = a.out + ".tmp"; json.dump(snap, open(tmp, "w"), ensure_ascii=False, separators=(",", ":")); os.replace(tmp, a.out)
    charts = build_charts(now, syms, os.path.dirname(os.path.abspath(a.out))) if not a.no_scan else {}
    slots = {"snapshot": snap}; slots.update(charts)
    sp = os.path.join(DASH, "slots.json"); json.dump(slots, open(sp + ".tmp", "w"), ensure_ascii=False, separators=(",", ":")); os.replace(sp + ".tmp", sp)
    print("slots:", ", ".join(f"{k} {len(json.dumps(v, ensure_ascii=False, separators=(',', ':')).encode()) // 1000}KB" for k, v in slots.items()), "->", sp)
    print(f"{a.out} {size()} bytes, symbols {len(rows)}, alerts shown {snap['shown']}/{snap['total']} (live {sum(1 for x in snap['alerts'] if x['src']=='实时')}, replay {sum(1 for x in snap['alerts'] if x['src']=='回放')}), {time.time() - t0:.0f}s")
    for row in rows:
        info = sources.get(row["sym"]) or {}
        print(f"SOURCE {row['sym']} status={row['status']} price={row['price']} dataTo={row['dataTo']} via {info.get('source','')}", flush=True)
    for e in errors: print("错误：" + e, file=sys.stderr)
    return 1 if errors else 0

if __name__ == "__main__": sys.exit(main())
