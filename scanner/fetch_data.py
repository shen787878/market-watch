"""Fetch public candles (no keys) for offline SMC calibration.
Gold: Dukascopy XAUUSD BID 1m days -> cache/xau_days (re-uses the read-only research cache for older days).
Crypto: Binance USDT-M public klines 15m (and Bitget fallback) -> cache/{SYM}_15m.csv.gz
"""
import os, sys, lzma, struct, time, datetime as dt, requests, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); ST = os.path.dirname(HERE)
RCACHE = os.path.join(ST, "research", "data", "dukascopy_xau", "days")
OUT = os.path.join(HERE, "cache"); UA = {"User-Agent": "Mozilla/5.0"}
COLS = ["ts","open","high","low","close","volume"]

def xau_day(d):
    p = os.path.join(OUT, "xau_days", f"{d:%Y%m%d}.csv.gz")
    if os.path.exists(p): return "c"
    url = f"https://datafeed.dukascopy.com/datafeed/XAUUSD/{d.year}/{d.month-1:02d}/{d.day:02d}/BID_candles_min_1.bi5"
    for i in range(3):
        try:
            r = requests.get(url, headers=UA, timeout=20)
            if r.status_code == 429: time.sleep(2 + 2*i); continue
            if r.status_code == 404 or len(r.content) == 0: return "e"
            b = lzma.decompress(r.content, format=lzma.FORMAT_ALONE)
            rows = [struct.unpack(">iiiiif", b[k:k+24]) for k in range(0, len(b), 24)]
            base = int(dt.datetime(d.year, d.month, d.day, tzinfo=dt.timezone.utc).timestamp()) * 1000
            df = pd.DataFrame(rows, columns=["t","open","close","low","high","volume"])
            df["ts"] = base + df.t * 1000
            for c in ["open","high","low","close"]: df[c] = df[c] / 1000.0
            df = df[df.volume > 0][COLS]
            if len(df) == 0: return "e"
            df.to_csv(p, index=False, compression="gzip"); return "ok"
        except Exception:
            time.sleep(1 + i)
    return "fail"

def crypto(sym):
    p = os.path.join(OUT, f"{sym}_15m.csv.gz")
    base = pd.read_csv(os.path.join(ST, "research", "data", f"binance_{sym}_15m.csv.gz"))
    base = base.rename(columns={"open_time": "ts"})[COLS]
    start = int(base.ts.iloc[-1]) + 900_000; rows = []
    while True:
        r = requests.get("https://fapi.binance.com/fapi/v1/klines", params={"symbol": sym, "interval": "15m", "startTime": start, "limit": 1500}, headers=UA, timeout=20)
        r.raise_for_status(); d = r.json()
        if not d: break
        rows += [x[:6] for x in d]; start = int(d[-1][0]) + 900_000
        if len(d) < 1500: break
        time.sleep(0.3)
    new = pd.DataFrame(rows, columns=COLS).astype(float); new["ts"] = new.ts.astype("int64")
    df = pd.concat([base, new]).drop_duplicates("ts").sort_values("ts")
    now = int(time.time()*1000); df = df[df.ts + 900_000 <= now]   # closed bars only
    df.to_csv(p, index=False); return len(df), pd.to_datetime(df.ts.iloc[-1], unit="ms")

if __name__ == "__main__":
    from concurrent.futures import ThreadPoolExecutor
    s = dt.date(2026, 10, 25); e = dt.date.today() - dt.timedelta(1)
    days = [s + dt.timedelta(k) for k in range((e - s).days + 1) if (s + dt.timedelta(k)).weekday() != 5]
    with ThreadPoolExecutor(3) as ex: res = list(ex.map(xau_day, days))
    from collections import Counter; print("xau", Counter(res), flush=True)
    for sym in ["BTCUSDT", "ETHUSDT"]:
        try: print(sym, crypto(sym), flush=True)
        except Exception as ex: print(sym, "binance fail", type(ex).__name__, ex)
