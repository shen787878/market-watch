/* 盘面提醒。文案从扫描 JSON 里改写成白话，不改检测结果。K 线库：lightweight-charts 4.2.3。
   实时行情只走 Bitget 公开 WS/REST（六个品种同一条连接）。黄金按扫描给出的价差平移到 Dukascopy/XM 口径。 */
(function () {
  const ORDER = [
    ["XAUUSD", "黄金"],
    ["BTCUSDT", "BTC"],
    ["ETHUSDT", "ETH"],
    ["SOLUSDT", "SOL"],
    ["BNBUSDT", "BNB"],
    ["XRPUSDT", "XRP"],
  ];
  const NAME = Object.fromEntries(ORDER);
  const TF_MS = { M15: 15 * 60 * 1000, H1: 60 * 60 * 1000, H4: 4 * 60 * 60 * 1000 };
  const BITGET_IV = { M15: "15m", H1: "1H", H4: "4H" };
  const BITGET_CH = { M15: "candle15m", H1: "candle1H", H4: "candle4H" };
  const INST = { XAUUSD: "XAUUSDT", BTCUSDT: "BTCUSDT", ETHUSDT: "ETHUSDT", SOLUSDT: "SOLUSDT", BNBUSDT: "BNBUSDT", XRPUSDT: "XRPUSDT" };
  const SYM_OF = { XAUUSDT: "XAUUSD", BTCUSDT: "BTCUSDT", ETHUSDT: "ETHUSDT", SOLUSDT: "SOLUSDT", BNBUSDT: "BNBUSDT", XRPUSDT: "XRPUSDT" };
  const EMA_COLOR = { 20: "#f5d76e", 60: "#7eb6ff", 120: "#c39bd3", 200: "#e67e22" };
  const STALE_MS = 45 * 60 * 1000;

  const state = {
    snap: null,
    charts: {},
    sym: "XAUUSD",
    tf: "H1",
    more: false,
    bars: [],
    seed: null,
    eventsByTime: new Map(),
    markers: [],
    zones: [],
    lines: [],
    levels: [],
    follow: true,
    openAlert: null,
    staticLast: 0,
    livePx: {},
  };
  const live = {
    ws: null, mode: "off", attempt: 0, ping: 0, poll: 0, reconnect: 0, watchdog: 0, openTimer: 0,
    lastMsg: 0, candleArg: null, req: 0, m15: new Map(), basis: 0, basisKnown: false, caliber: "unknown",
    basisReady: Promise.resolve(), spot: null, spotTimer: 0, goldOpen: null, pollFails: 0,
  };
  const charts = {};
  let overlay = null;
  let syncing = false;

  const $ = (id) => document.getElementById(id);

  function decimalsFor(n) {
    const a = Math.abs(Number(n));
    if (a >= 10000) return 1;
    if (a >= 100) return 2;
    if (a >= 10) return 3;
    if (a >= 1) return 4;
    return 5;
  }
  function nicePx(n, dp) {
    const x = Number(n);
    if (!Number.isFinite(x) || x === 0) return "";
    const digits = dp == null ? decimalsFor(x) : dp;
    const s = x.toFixed(digits);
    if (digits <= 1) return s.replace(/\.0$/, "");
    if (digits <= 2) return s;
    return s.replace(/0+$/, "").replace(/\.$/, "");
  }
  function pxOf(sym, n) {
    const raw = state.charts[sym];
    const dp = raw && Number.isFinite(+raw.dp) ? +raw.dp : undefined;
    return nicePx(n, dp);
  }
  function partsMYT(ms) {
    const list = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kuala_Lumpur",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const g = (t) => (list.find((p) => p.type === t) || {}).value || "";
    return g;
  }
  function hm(ms) {
    const g = partsMYT(ms);
    return g("hour") + ":" + g("minute");
  }
  function todayKey() {
    const g = partsMYT(Date.now());
    return g("month") + "-" + g("day");
  }
  function biasOf(h4) {
    const s = h4 || "";
    if (s.includes("空")) return { word: "偏空", cls: "down" };
    if (s.includes("多")) return { word: "偏多", cls: "up" };
    return { word: "震荡", cls: "flat" };
  }
  function todayCount(sym) {
    const snap = state.snap;
    if (!snap || !snap.days || !snap.days.length) return 0;
    const i = snap.days.length - 1;
    const push = (((snap.perDay || {}).push || {})[sym] || [])[i] || 0;
    const jour = (((snap.perDay || {}).journal || {})[sym] || [])[i] || 0;
    return push + jour;
  }
  function pickPrice(line) {
    if (!line) return "";
    const labeled = line.match(/(?:PDH|PDL|PWH|PWL|高点|低点|位|EMA\d+)\s*([0-9]+(?:\.[0-9]+)?)/);
    if (labeled) return nicePx(labeled[1]);
    const pierced = line.match(/([0-9]+(?:\.[0-9]+)?)\s*被刺破/);
    if (pierced) return nicePx(pierced[1]);
    const broken = line.match(/(?:破|新高|新低)\s*([0-9]+(?:\.[0-9]+)?)/);
    if (broken) return nicePx(broken[1]);
    const nums = [...line.matchAll(/([0-9]+(?:\.[0-9]+)?)/g)].map((m) => parseFloat(m[1])).filter((n) => n >= 0.01);
    if (!nums.length) return "";
    const big = nums.filter((n) => n >= 10);
    return nicePx(big.length ? big[0] : nums[0]);
  }
  function plainSentence(alert) {
    const name = NAME[alert.sym] || alert.sym;
    const lines = alert.lines || [];
    const hit = (re) => lines.find((l) => re.test(l)) || "";
    const sweepUp = hit(/扫上方|扫等高|扫前高/);
    const sweepDn = hit(/扫下方|扫等低|扫前低/);
    const topDiv = hit(/顶背离/);
    const botDiv = hit(/底背离/);
    const choch = hit(/结构转/);
    const bos = hit(/顺势/);
    const retestDn = hit(/跌破后回抽/);
    const retestUp = hit(/突破后回踩/);
    const breakDn = hit(/收盘向下跌破|向下跌破/);
    const breakUp = hit(/收盘向上突破|向上突破/);
    const zero = hit(/回到零轴/);
    const cross0 = hit(/穿零轴/);
    const dt = hit(/双顶/);
    const db = hit(/双底/);
    const fvg = hit(/FVG|订单块/);
    const ema = hit(/金叉|死叉|站上 EMA|跌破 EMA|回踩 EMA|反抽 EMA/);
    const vol = hit(/放量|高潮|均量/);
    let text = "";
    const withPx = (tpl, src) => {
      const p = pickPrice(src);
      return p ? tpl.replace("#", p) : tpl.replace(" #", "").replace("#", "");
    };
    if (sweepUp) {
      text = withPx(`${name} 刚扫掉前高 # 又跌回来，留意转弱`, sweepUp);
    } else if (sweepDn) {
      text = withPx(`${name} 刚扫掉前低 # 又涨回来，留意转强`, sweepDn);
    } else if (topDiv) {
      text = `${name} 价格创新高，动能没跟上，留意转弱`;
    } else if (botDiv) {
      text = `${name} 价格创新低，下跌动能在减弱，留意转强`;
    } else if (choch) {
      text = /转空/.test(choch) ? `${name} 这段结构刚转空，短线转弱` : `${name} 这段结构刚转多，短线转强`;
    } else if (retestDn) {
      text = withPx(`${name} 跌破 # 后又弹不上去，上方变成压力`, retestDn);
    } else if (retestUp) {
      text = withPx(`${name} 突破 # 后又踩住了，下方变成支撑`, retestUp);
    } else if (breakDn) {
      text = withPx(`${name} 收盘跌破 #，留意继续走弱`, breakDn);
    } else if (breakUp) {
      text = withPx(`${name} 收盘站上 #，留意继续走强`, breakUp);
    } else if (bos) {
      text = /向下/.test(bos) ? `${name} 顺着下跌方向又破了一档，留意走弱` : `${name} 顺着上涨方向又破了一档，留意走强`;
    } else if (zero) {
      text = /空头/.test(zero) ? `${name} 上涨动能退回到零附近，空头还在反抽` : `${name} 下跌动能退回到零附近，多头还在回踩`;
    } else if (cross0) {
      text = /上穿/.test(cross0) ? `${name} 动能从负转正，留意转强` : `${name} 动能从正转负，留意转弱`;
    } else if (dt) {
      text = `${name} 出现双顶，留意转弱`;
    } else if (db) {
      text = `${name} 出现双底，留意转强`;
    } else if (fvg) {
      text = /看跌|偏空/.test(fvg) ? `${name} 价格回到一段空档，上方可能压住` : `${name} 价格回到一段空档，下方可能托住`;
    } else if (ema) {
      text = /死叉|跌破|受阻|阻力/.test(ema) ? `${name} 碰到均线受阻，留意转弱` : `${name} 回踩均线还守住，留意转强`;
    } else if (vol) {
      text = `${name} 这一根成交明显放大，先看它收在哪个方向`;
    } else {
      text = alert.dir < 0 ? `${name} 盘面出现偏空的变化，请自己看图` : `${name} 盘面出现偏多的变化，请自己看图`;
    }
    return text.replace(/\s{2,}/g, " ").trim();
  }
  function whenOf(alert) {
    const tm = alert.tm || "";
    const bits = tm.split(" ");
    if (bits.length < 2) return tm;
    return bits[0] === todayKey() ? bits[1] : tm;
  }

  function emaStep(prev, value, n) {
    const a = 2 / (n + 1);
    return a * value + (1 - a) * prev;
  }
  function compute(bars, seed) {
    let e20 = seed.e20, e60 = seed.e60, e120 = seed.e120, e200 = seed.e200;
    let e12 = seed.e12, e26 = seed.e26, dea = seed.dea;
    const out = { e20: [], e60: [], e120: [], e200: [], dif: [], dea: [], hist: [], vol: [] };
    for (const b of bars) {
      e20 = emaStep(e20, b.close, 20);
      e60 = emaStep(e60, b.close, 60);
      e120 = emaStep(e120, b.close, 120);
      e200 = emaStep(e200, b.close, 200);
      e12 = emaStep(e12, b.close, 12);
      e26 = emaStep(e26, b.close, 26);
      const dif = e12 - e26;
      dea = emaStep(dea, dif, 9);
      const t = b.time;
      out.e20.push({ time: t, value: e20 });
      out.e60.push({ time: t, value: e60 });
      out.e120.push({ time: t, value: e120 });
      out.e200.push({ time: t, value: e200 });
      out.dif.push({ time: t, value: dif });
      out.dea.push({ time: t, value: dea });
      out.hist.push({ time: t, value: dif - dea, color: dif >= dea ? "rgba(61,214,165,0.85)" : "rgba(255,107,122,0.85)" });
      out.vol.push({ time: t, value: b.volume || 0, color: b.close >= b.open ? "rgba(61,214,165,0.8)" : "rgba(255,107,122,0.8)" });
    }
    return out;
  }

  function xy(self, time, price) {
    if (!self._chart || !self._series) return null;
    const x = self._chart.timeScale().timeToCoordinate(time);
    const y = self._series.priceToCoordinate(price);
    if (x == null || y == null) return null;
    return { x, y };
  }
  function Overlay() {
    this.zones = [];
    this.levels = [];
    this.showZones = false;
    this.showLevels = false;
    this._chart = null;
    this._series = null;
    this._req = null;
    const self = this;
    this._view = {
      zOrder: () => "bottom",
      renderer() {
        return {
          draw(target) {
            const zones = self.showZones ? self.zones : [];
            const levels = self.showLevels ? self.levels : [];
            target.useBitmapCoordinateSpace((scope) => {
              const ctx = scope.context;
              const hr = scope.horizontalPixelRatio;
              const vr = scope.verticalPixelRatio;
              const w = scope.mediaSize.width;
              for (const z of zones) {
                const a = xy(self, z.t1, z.hi);
                const b = xy(self, z.t2, z.lo);
                if (!a || !b) continue;
                const x = Math.min(a.x, b.x) * hr;
                const y = Math.min(a.y, b.y) * vr;
                ctx.fillStyle = z.d > 0 ? "rgba(61,214,165,0.16)" : "rgba(255,107,122,0.16)";
                ctx.fillRect(x, y, Math.max(Math.abs(b.x - a.x) * hr, 2), Math.max(Math.abs(b.y - a.y) * vr, 1));
              }
              ctx.font = `${15 * vr}px sans-serif`;
              ctx.textBaseline = "bottom";
              let lastY = -999;
              for (const lv of levels) {
                const y = self._series.priceToCoordinate(lv.p);
                if (y == null || Math.abs(y - lastY) < 16) continue;
                lastY = y;
                ctx.strokeStyle = lv.color;
                ctx.lineWidth = hr;
                ctx.beginPath();
                ctx.moveTo(0, y * vr);
                ctx.lineTo(w * hr, y * vr);
                ctx.stroke();
                ctx.fillStyle = lv.color;
                ctx.fillText(lv.label, 8 * hr, y * vr - 2 * vr);
              }
            });
          },
        };
      },
    };
  }
  Overlay.prototype.attached = function (p) {
    this._chart = p.chart;
    this._series = p.series;
    this._req = p.requestUpdate;
  };
  Overlay.prototype.detached = function () { this._chart = null; this._series = null; };
  Overlay.prototype.updateAllViews = function () {};
  Overlay.prototype.paneViews = function () { return [this._view]; };
  Overlay.prototype.refresh = function () { if (this._req) this._req(); };

  function chartOpts() {
    return {
      layout: {
        background: { type: "solid", color: "#1a2030" },
        textColor: "#d5dbe6",
        fontSize: 15,
        fontFamily: '"Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif',
        attributionLogo: false,
      },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderColor: "#2c3548" },
      timeScale: {
        borderColor: "#2c3548",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 4,
        barSpacing: 8,
        minBarSpacing: 4,
        tickMarkFormatter: (t) => (typeof t === "number" ? tick(t) : ""),
      },
      localization: { timeFormatter: (t) => (typeof t === "number" ? tick(t) : "") },
      handleScroll: { vertTouchDrag: false },
    };
  }
  function tick(sec) {
    const g = partsMYT(sec * 1000);
    return g("month") + "-" + g("day") + " " + g("hour") + ":" + g("minute");
  }
  function fit(chart, el) {
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (w > 20 && h > 20) chart.applyOptions({ width: w, height: h });
  }
  function initCharts() {
    const mainEl = $("chart-main");
    const volEl = $("chart-vol");
    const macdEl = $("chart-macd");
    const main = LightweightCharts.createChart(mainEl, chartOpts());
    const vol = LightweightCharts.createChart(volEl, chartOpts());
    const macd = LightweightCharts.createChart(macdEl, chartOpts());
    vol.applyOptions({ timeScale: { visible: false } });
    fit(main, mainEl);
    const candle = main.addCandlestickSeries({
      upColor: "#3dd6a5", downColor: "#ff6b7a",
      borderUpColor: "#3dd6a5", borderDownColor: "#ff6b7a",
      wickUpColor: "#3dd6a5", wickDownColor: "#ff6b7a",
    });
    const emas = {};
    for (const n of [20, 60, 120, 200]) {
      emas[n] = main.addLineSeries({
        color: EMA_COLOR[n], lineWidth: 2, priceLineVisible: false,
        lastValueVisible: false, crosshairMarkerVisible: false,
      });
    }
    const volS = vol.addHistogramSeries({ priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false });
    const histS = macd.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false });
    const difS = macd.addLineSeries({ color: "#7eb6ff", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
    const deaS = macd.addLineSeries({ color: "#f5d76e", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
    overlay = new Overlay();
    try { candle.attachPrimitive(overlay); } catch (e) { overlay = null; }
    candle.applyOptions({ autoscaleInfoProvider: () => priceScaleRange() });
    charts.main = main;
    charts.vol = vol;
    charts.macd = macd;
    charts.candle = candle;
    charts.emas = emas;
    charts.volS = volS;
    charts.histS = histS;
    charts.difS = difS;
    charts.deaS = deaS;
    for (const c of [main, vol, macd]) {
      c.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (!range || syncing) return;
        if (c === main) state.follow = range.to > state.bars.length - 2;
        syncing = true;
        for (const o of [main, vol, macd]) if (o !== c) o.timeScale().setVisibleLogicalRange(range);
        syncing = false;
      });
    }
    const ro = new ResizeObserver(() => {
      fit(main, mainEl);
      if (state.more) { fit(vol, volEl); fit(macd, macdEl); }
    });
    ro.observe(mainEl);
  }

  function barsFrom(raw) {
    const map = new Map();
    for (let i = 0; i < raw.t.length; i++) {
      map.set(raw.t[i] * 60, {
        time: raw.t[i] * 60, open: raw.o[i], high: raw.h[i], low: raw.l[i], close: raw.c[i], volume: raw.v[i] || 0,
      });
    }
    return [...map.values()].sort((a, b) => a.time - b.time);
  }
  function indexRaw(raw, bars) {
    const byTime = new Map();
    for (const e of raw.ev || []) {
      if (e.i < 0 || e.i >= bars.length) continue;
      const time = bars[e.i].time;
      if (!byTime.has(time)) byTime.set(time, []);
      byTime.get(time).push(e);
    }
    const markers = [];
    for (const [time, evs] of byTime) {
      const top = evs.slice().sort((a, b) => (b.w || 0) - (a.w || 0))[0];
      markers.push({
        time,
        position: top.d > 0 ? "belowBar" : "aboveBar",
        color: top.d > 0 ? "#3dd6a5" : "#ff6b7a",
        shape: top.d > 0 ? "arrowUp" : "arrowDown",
      });
    }
    markers.sort((a, b) => a.time - b.time);
    const zones = (raw.fvg || []).map(([i, d, lo, hi]) => ({
      t1: bars[Math.max(0, Math.min(i, bars.length - 1))].time,
      t2: bars[bars.length - 1].time,
      lo, hi, d,
    }));
    return { byTime, markers, zones };
  }
  function nearbyLevels(levels, bars) {
    if (!bars.length || !levels) return [];
    let lo = Infinity, hi = -Infinity;
    for (const b of bars) { lo = Math.min(lo, b.low); hi = Math.max(hi, b.high); }
    const pad = Math.max((hi - lo) * 0.6, Math.abs(bars[bars.length - 1].close) * 0.003);
    return levels.filter((lv) => lv.p >= lo - pad && lv.p <= hi + pad).slice(0, 6).map((lv) => {
      const support = lv.p < bars[bars.length - 1].close;
      return { p: lv.p, label: (support ? "支撑 " : "压力 ") + pxOf(state.sym, lv.p), color: support ? "#7dcea0" : "#f5b7b1" };
    });
  }
  function priceScaleRange() {
    if (!state.bars.length) return null;
    let lo = Infinity;
    let hi = -Infinity;
    const ind = state.ind;
    const n = state.bars.length;
    const from = Math.max(0, n - (window.innerWidth < 700 ? 60 : 90));
    for (let i = from; i < n; i++) {
      const b = state.bars[i];
      lo = Math.min(lo, b.low);
      hi = Math.max(hi, b.high);
      if (ind) {
        for (const k of (state.more ? ["e20", "e60", "e120", "e200"] : ["e20", "e60"])) {
          const v = ind[k][i] && ind[k][i].value;
          if (v) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
        }
      }
    }
    if (state.more) for (const lv of state.levels) { lo = Math.min(lo, lv.p); hi = Math.max(hi, lv.p); }
    if (!(hi > lo)) hi = lo + 1;
    const pad = (hi - lo) * 0.08;
    return { priceRange: { minValue: lo - pad, maxValue: hi + pad } };
  }
  function applyMore() {
    const on = state.more;
    for (const n of [120, 200]) charts.emas[n].applyOptions({ visible: on });
    for (const n of [20, 60]) charts.emas[n].applyOptions({ visible: true });
    $("extra").hidden = !on;
    $("more-ind").setAttribute("aria-pressed", on ? "true" : "false");
    $("more-ind").textContent = on ? "收起指标" : "更多指标";
    if (charts.candle) charts.candle.applyOptions({ autoscaleInfoProvider: () => priceScaleRange() });
    if (overlay) {
      overlay.showZones = on;
      overlay.showLevels = on;
      overlay.refresh();
    }
    if (on) {
      fit(charts.vol, $("chart-vol"));
      fit(charts.macd, $("chart-macd"));
      const range = charts.main.timeScale().getVisibleLogicalRange();
      if (range) {
        charts.vol.timeScale().setVisibleLogicalRange(range);
        charts.macd.timeScale().setVisibleLogicalRange(range);
      }
    }
  }
  function paint(mode) {
    if (!state.bars.length) return;
    const ind = compute(state.bars, state.seed);
    state.ind = ind;
    const last = state.bars.length - 1;
    if (mode === "update" || mode === "append") {
      const b = state.bars[last];
      charts.candle.update(b);
      charts.volS.update(ind.vol[last]);
      for (const n of [20, 60, 120, 200]) charts.emas[n].update(ind["e" + n][last]);
      charts.difS.update(ind.dif[last]);
      charts.deaS.update(ind.dea[last]);
      charts.histS.update(ind.hist[last]);
      if (state.follow && mode === "append") charts.main.timeScale().scrollToRealTime();
      showPx();
      return;
    }
    charts.candle.setData(state.bars);
    charts.volS.setData(ind.vol);
    for (const n of [20, 60, 120, 200]) charts.emas[n].setData(ind["e" + n]);
    charts.difS.setData(ind.dif);
    charts.deaS.setData(ind.dea);
    charts.histS.setData(ind.hist);
    charts.candle.setMarkers(state.more ? state.markers : []);
    if (overlay) {
      overlay.zones = state.zones;
      overlay.levels = state.levels;
      overlay.showZones = state.more;
      overlay.showLevels = state.more;
      overlay.refresh();
    }
    applyMore();
    const n = state.bars.length;
    const win = window.innerWidth < 700 ? 48 : 70;
    charts.main.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - win), to: n + 3 });
    state.follow = true;
    showPx();
  }
  function showPx() {
    const b = state.bars[state.bars.length - 1];
    $("chart-name").textContent = NAME[state.sym] || state.sym;
    $("chart-px").textContent = b ? pxOf(state.sym, b.close) : "";
    const note = $("gold-note");
    if (note) {
      if (state.sym === "XAUUSD") { note.hidden = false; note.textContent = goldCaption(true); }
      else note.hidden = true;
    }
    if (state.sym) paintCardPx(state.sym);
  }
  function showSymbol(opts) {
    opts = opts || {};
    const raw = state.charts[state.sym];
    const pack = raw && raw.tfs && raw.tfs[state.tf];
    document.querySelectorAll(".card").forEach((b) => b.setAttribute("aria-pressed", b.dataset.sym === state.sym ? "true" : "false"));
    document.querySelectorAll("#tfs button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.tf === state.tf ? "true" : "false"));
    $("chart-name").textContent = NAME[state.sym] || state.sym;
    if (!pack) {
      state.bars = [];
      state.staticLast = 0;
      $("chart-px").textContent = "这张图暂时没有数据";
      const note = $("gold-note");
      if (note) {
        note.hidden = state.sym !== "XAUUSD";
        if (state.sym === "XAUUSD") note.textContent = goldCaption(true);
      }
      watchChart();
      return;
    }
    const dp = raw.dp || 2;
    charts.candle.applyOptions({ priceFormat: { type: "price", precision: dp, minMove: Math.pow(10, -dp) } });
    state.seed = pack.seed;
    state.bars = barsFrom(pack);
    const idx = indexRaw(pack, state.bars);
    state.eventsByTime = idx.byTime;
    state.markers = idx.markers;
    state.zones = idx.zones;
    state.levels = nearbyLevels(raw.levels, state.bars);
    state.staticLast = state.bars.length ? state.bars[state.bars.length - 1].time : 0;
    live.m15 = new Map();
    paint("reset");
    if (opts.jump) scrollToAlert(opts.jump);
    watchChart();
  }
  function findBar(bars, endMs) {
    const endSec = endMs / 1000;
    let best = -1;
    for (let i = 0; i < bars.length; i++) {
      if (bars[i].time < endSec) best = i;
      else break;
    }
    return best;
  }
  function chooseTf(alert) {
    const raw = state.charts[alert.sym];
    const prefer = [];
    if (alert.focusTf) prefer.push(alert.focusTf);
    for (const t of alert.tfs || []) if (!prefer.includes(t)) prefer.push(t);
    for (const t of ["H1", "H4", "M15"]) if (!prefer.includes(t)) prefer.push(t);
    const endMs = alert.focusT || alert.t;
    if (!raw) return "H1";
    for (const tf of prefer) {
      const pack = raw.tfs && raw.tfs[tf];
      if (!pack || !pack.t) continue;
      const bars = pack.t.map((t) => ({ time: t * 60 }));
      const i = findBar(bars, endMs);
      if (i < 0) continue;
      const openMs = bars[i].time * 1000;
      const span = TF_MS[tf];
      if (endMs >= openMs && endMs <= openMs + span * 2) return tf;
    }
    return "H1";
  }
  function scrollToAlert(alert) {
    const idx = findBar(state.bars, alert.focusT || alert.t);
    const note = $("jump-note");
    if (idx < 0) {
      note.hidden = false;
      note.textContent = "这则提醒早于图上的 K 线";
      return;
    }
    state.follow = false;
    charts.main.timeScale().setVisibleLogicalRange({ from: Math.max(0, idx - 24), to: Math.min(state.bars.length + 4, idx + 12) });
    note.hidden = false;
    note.textContent = "已把图移到这则提醒附近";
  }
  function openSymbol(sym, jump) {
    state.sym = sym;
    if (!jump) state.tf = "H1";
    else state.tf = chooseTf(jump);
    showSymbol({ jump });
    $("chart").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function nyParts(ms) {
    const list = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short", hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const g = (t) => (list.find((p) => p.type === t) || {}).value || "";
    let hour = g("hour");
    if (hour === "24") hour = "00";
    return { year: g("year"), month: g("month"), day: g("day"), hour, minute: g("minute"), second: g("second"), weekday: g("weekday") };
  }
  function nyOffsetMs(ms) {
    const p = nyParts(ms);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
  }
  function goldH4OpenMs(ms) {
    const off = nyOffsetMs(ms);
    const H4 = 4 * 3600 * 1000;
    const shift = 7 * 3600 * 1000;
    const key = Math.floor((ms + off + shift) / H4);
    return key * H4 - shift - off;
  }
  function goldMarketOpen(ms) {
    const p = nyParts(ms);
    const wd = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[p.weekday];
    const h = +p.hour;
    if (wd == null) return true;
    if (wd === 5 || (wd === 4 && h >= 17) || (wd === 6 && h < 17)) return false;
    return h !== 17;
  }
  function goldClosedNow() { return !goldMarketOpen(Date.now()); }
  function caliberText() {
    if (live.caliber === "bitget") return "Bitget 口径";
    if (!live.basisKnown) return "≈XM 口径";
    const sub = live.basis;
    const abs = Math.abs(sub).toFixed(2);
    if (sub > 0.004) return "≈XM 口径 -" + abs;
    if (sub < -0.004) return "≈XM 口径 +" + abs;
    return "≈XM 口径 ±0.00";
  }
  function goldCaption(withSpot) {
    const bits = [];
    if (goldClosedNow()) bits.push("休市");
    bits.push(caliberText());
    if (withSpot && Number.isFinite(live.spot)) bits.push("现货 " + nicePx(live.spot, 2));
    return bits.join(" · ");
  }
  function goldPx(raw) {
    if (!live.basisKnown || live.caliber === "bitget" || !live.basis) return raw;
    return raw - live.basis;
  }
  function shiftGold(bars) {
    if (!live.basisKnown || live.caliber === "bitget" || !live.basis) return bars;
    const b = live.basis;
    return bars.map((x) => ({ time: x.time, open: x.open - b, high: x.high - b, low: x.low - b, close: x.close - b, volume: x.volume || 0 }));
  }
  function readBasis(snap) {
    const row = ((snap && snap.symbols) || []).find((s) => s.sym === "XAUUSD") || {};
    const cal = row.goldCaliber || snap.goldCaliber || "";
    const raw = row.goldBasis != null ? row.goldBasis : snap.goldBasis;
    if (cal === "bitget") {
      live.basis = 0; live.basisKnown = true; live.caliber = "bitget";
      live.basisReady = Promise.resolve();
      return;
    }
    if (cal === "xm" && Number.isFinite(+raw)) {
      live.basis = +raw; live.basisKnown = true; live.caliber = "xm";
      live.basisReady = Promise.resolve();
      return;
    }
    if (live.basisKnown) return;
    live.basisKnown = false;
    live.caliber = "unknown";
    live.basisReady = inferBasis();
  }
  async function inferBasis() {
    const raw = state.charts.XAUUSD;
    const pack = raw && raw.tfs && raw.tfs.M15;
    if (!pack || !pack.t || !pack.t.length) return;
    const bars = parseCandles(await getJSON(candlesURL("XAUUSDT", "15m", 300), 8000));
    if (!bars.length) return;
    const idx = new Map();
    for (let i = 0; i < pack.t.length; i++) idx.set(pack.t[i] * 60, pack.c[i]);
    const diffs = [];
    for (const b of bars) {
      const c = idx.get(b.time);
      if (c == null) continue;
      diffs.push(b.close - c);
    }
    const sample = diffs.slice(-40);
    if (sample.length < 5) return;
    sample.sort((a, b) => a - b);
    live.basis = sample[sample.length >> 1];
    live.basisKnown = true;
    live.caliber = "xm";
    paintGoldBits();
  }
  function paintFrom(index, prevLastTime) {
    if (!state.bars.length || !state.seed) return;
    const ind = compute(state.bars, state.seed);
    state.ind = ind;
    const last = state.bars.length - 1;
    const onlyTail = index >= 0 && state.bars[index] && state.bars[index].time >= prevLastTime;
    const drawPoint = (i) => {
      const b = state.bars[i];
      charts.candle.update(b);
      charts.volS.update(ind.vol[i]);
      for (const n of [20, 60, 120, 200]) charts.emas[n].update(ind["e" + n][i]);
      charts.difS.update(ind.dif[i]);
      charts.deaS.update(ind.dea[i]);
      charts.histS.update(ind.hist[i]);
    };
    try {
      if (onlyTail && index > last - 40) {
        for (let i = index; i <= last; i++) drawPoint(i);
        if (state.follow && state.bars[last].time > prevLastTime) charts.main.timeScale().scrollToRealTime();
      } else {
        const range = state.follow ? null : charts.main.timeScale().getVisibleLogicalRange();
        charts.candle.setData(state.bars);
        charts.volS.setData(ind.vol);
        for (const n of [20, 60, 120, 200]) charts.emas[n].setData(ind["e" + n]);
        charts.difS.setData(ind.dif);
        charts.deaS.setData(ind.dea);
        charts.histS.setData(ind.hist);
        charts.candle.setMarkers(state.more ? state.markers : []);
        if (state.follow) charts.main.timeScale().scrollToRealTime();
        else if (range) charts.main.timeScale().setVisibleLogicalRange(range);
      }
    } catch (e) {
      paint("reset");
      return;
    }
    showPx();
  }
  function applyLiveBars(incoming) {
    if (!state.bars.length || !incoming || !incoming.length) return false;
    const floor = state.staticLast || 0;
    const prev = state.bars;
    const map = new Map(prev.map((b) => [b.time, b]));
    let minTime = Infinity;
    for (const b of incoming) {
      if (!b || !(b.time > floor)) continue;
      const bar = { time: Math.floor(b.time), open: +b.open, high: +b.high, low: +b.low, close: +b.close, volume: +b.volume || 0 };
      if (![bar.open, bar.high, bar.low, bar.close].every(Number.isFinite)) continue;
      const old = map.get(bar.time);
      if (old && old.open === bar.open && old.high === bar.high && old.low === bar.low && old.close === bar.close && old.volume === bar.volume) continue;
      map.set(bar.time, bar);
      if (bar.time < minTime) minTime = bar.time;
    }
    if (!Number.isFinite(minTime)) return true;
    const merged = [...map.values()].sort((a, b) => a.time - b.time);
    state.bars = merged;
    paintFrom(merged.findIndex((b) => b.time >= minTime), prev[prev.length - 1].time);
    return true;
  }
  function barOpenSec(sym, tf, ms) {
    const openMs = sym === "XAUUSD" && tf === "H4" ? goldH4OpenMs(ms) : Math.floor(ms / TF_MS[tf]) * TF_MS[tf];
    return Math.floor(openMs / 1000);
  }
  function applyTickToForming(px, ts) {
    if (!state.bars.length) return;
    if (state.sym === "XAUUSD" && (goldClosedNow() || !live.basisKnown)) return;
    const t = barOpenSec(state.sym, state.tf, ts);
    if (!(t > state.staticLast)) return;
    const last = state.bars[state.bars.length - 1];
    if (t === last.time) {
      applyLiveBars([{ time: t, open: last.open, high: Math.max(last.high, px), low: Math.min(last.low, px), close: px, volume: last.volume }]);
    } else if (t > last.time) {
      applyLiveBars([{ time: t, open: px, high: px, low: px, close: px, volume: 0 }]);
    }
  }
  function applyTicker(sym, raw, ts) {
    if (!Number.isFinite(raw)) return;
    if (sym === "XAUUSD") {
      if (goldClosedNow() || !live.basisKnown) return;
      raw = goldPx(raw);
    }
    state.livePx[sym] = raw;
    if (sym === state.sym && state.bars.length) applyTickToForming(raw, ts || Date.now());
    else paintCardPx(sym);
  }
  function displayPrice(sym) {
    if (sym === state.sym && state.bars.length) return state.bars[state.bars.length - 1].close;
    if (sym === "XAUUSD" && goldClosedNow()) {
      const raw = state.charts.XAUUSD;
      const pack = raw && raw.tfs && (raw.tfs.M15 || raw.tfs.H1 || raw.tfs.H4);
      if (pack && pack.c && pack.c.length) return pack.c[pack.c.length - 1];
    }
    if (state.livePx[sym] != null) return state.livePx[sym];
    const row = ((state.snap && state.snap.symbols) || []).find((s) => s.sym === sym) || {};
    return row.price;
  }
  function paintCardPx(sym) {
    const btn = document.querySelector('#cards .card[data-sym="' + sym + '"]');
    if (!btn) return;
    const px = pxOf(sym, displayPrice(sym));
    const el = btn.querySelector(".price");
    if (el && px && el.textContent !== px) el.textContent = px;
  }
  function paintGoldBits() {
    const note = $("gold-note");
    if (note) {
      if (state.sym === "XAUUSD") { note.hidden = false; note.textContent = goldCaption(true); }
      else note.hidden = true;
    }
    const btn = document.querySelector('#cards .card[data-sym="XAUUSD"]');
    if (!btn) return;
    const cal = btn.querySelector(".caliber");
    if (cal) cal.textContent = caliberText();
    const count = btn.querySelector(".count");
    if (count) count.textContent = "今日 " + todayCount("XAUUSD") + " 条" + (goldClosedNow() ? " · 休市" : "");
    paintCardPx("XAUUSD");
  }
  function syncGoldSession() {
    const open = goldMarketOpen(Date.now());
    paintGoldBits();
    if (live.goldOpen === null) { live.goldOpen = open; return; }
    if (open === live.goldOpen) return;
    live.goldOpen = open;
    if (state.sym === "XAUUSD") watchChart();
    else if (open) refreshTickers();
  }
  async function getJSON(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms || 8000);
    try {
      const r = await fetch(url, { cache: "no-store", signal: ctrl.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch (e) {
      return null;
    } finally { clearTimeout(timer); }
  }
  function candlesURL(inst, gran, limit) {
    const q = new URLSearchParams({ symbol: inst, productType: "USDT-FUTURES", granularity: gran, limit: String(limit) });
    return "https://api.bitget.com/api/v2/mix/market/candles?" + q.toString();
  }
  function parseCandles(j) {
    if (!j || j.code !== "00000" || !Array.isArray(j.data)) return [];
    return j.data.map((k) => ({
      time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] || 0,
    })).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close)).sort((a, b) => a.time - b.time);
  }
  function foldGoldH4(m15bars) {
    const buckets = new Map();
    const sorted = m15bars.slice().sort((a, b) => a.time - b.time);
    for (const b of sorted) {
      const t = Math.floor(goldH4OpenMs(b.time * 1000) / 1000);
      const g = buckets.get(t);
      if (!g) buckets.set(t, { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 });
      else {
        g.high = Math.max(g.high, b.high);
        g.low = Math.min(g.low, b.low);
        g.close = b.close;
        g.volume += b.volume || 0;
      }
    }
    return [...buckets.values()].sort((a, b) => a.time - b.time);
  }
  function seedM15(bars) {
    live.m15 = new Map();
    for (const b of bars) live.m15.set(b.time, b);
    if (live.m15.size < 80) return;
    const keys = [...live.m15.keys()].sort((a, b) => a - b);
    for (const k of keys.slice(0, keys.length - 48)) live.m15.delete(k);
  }
  function onGoldM15(bar) {
    live.m15.set(bar.time, bar);
    if (live.m15.size > 80) {
      const keys = [...live.m15.keys()].sort((a, b) => a - b);
      for (const k of keys.slice(0, keys.length - 48)) live.m15.delete(k);
    }
    const openMs = goldH4OpenMs(bar.time * 1000);
    const parts = [...live.m15.values()].filter((x) => goldH4OpenMs(x.time * 1000) === openMs).sort((a, b) => a.time - b.time);
    const h4 = foldGoldH4(parts)[0];
    if (h4) applyLiveBars([h4]);
  }
  function backfillLimit() {
    if (!state.bars.length) return 50;
    const lastMs = state.bars[state.bars.length - 1].time * 1000;
    const span = state.sym === "XAUUSD" && state.tf === "H4" ? 15 * 60 * 1000 : TF_MS[state.tf];
    return Math.max(5, Math.min(1000, Math.ceil((Date.now() - lastMs) / span) + 3));
  }
  async function backfillActive() {
    const req = ++live.req;
    const sym = state.sym;
    const tf = state.tf;
    if (!state.bars.length) return false;
    if (sym === "XAUUSD") {
      try { await live.basisReady; } catch (e) {}
      if (req !== live.req || sym !== state.sym || tf !== state.tf) return false;
      if (goldClosedNow()) return false;
    }
    const goldH4 = sym === "XAUUSD" && tf === "H4";
    const gran = goldH4 ? "15m" : BITGET_IV[tf];
    const bars = parseCandles(await getJSON(candlesURL(INST[sym], gran, backfillLimit()), 8000));
    if (req !== live.req || sym !== state.sym || tf !== state.tf) return false;
    if (!bars.length) return false;
    const shifted = sym === "XAUUSD" ? shiftGold(bars) : bars;
    if (goldH4) {
      seedM15(shifted);
      return applyLiveBars(foldGoldH4(shifted));
    }
    return applyLiveBars(shifted);
  }
  async function refreshTickers() {
    const j = await getJSON("https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES", 8000);
    if (!j || j.code !== "00000" || !Array.isArray(j.data)) return false;
    const want = new Set(Object.values(INST));
    let n = 0;
    for (const row of j.data) {
      if (!want.has(row.symbol)) continue;
      const sym = SYM_OF[row.symbol];
      const px = +row.lastPr;
      if (!sym || !Number.isFinite(px)) continue;
      applyTicker(sym, px, +row.ts || Date.now());
      n += 1;
    }
    return n > 0;
  }
  async function pullSpot() {
    const j = await getJSON("https://api.gold-api.com/price/XAU", 8000);
    if (!j || !Number.isFinite(+j.price)) return;
    live.spot = +j.price;
    if (state.sym === "XAUUSD") {
      const note = $("gold-note");
      if (note && !note.hidden) note.textContent = goldCaption(true);
    }
  }
  function candleArgFor(sym, tf) {
    // 黄金 4 小时按纽约 17:00 对齐，和 Bitget 的 UTC 4 小时桶不是同一根，所以用 15 分钟线在本地合成。
    const channel = sym === "XAUUSD" && tf === "H4" ? "candle15m" : BITGET_CH[tf];
    return { instType: "USDT-FUTURES", channel, instId: INST[sym] };
  }
  function setCandleSub() {
    const next = candleArgFor(state.sym, state.tf);
    const prev = live.candleArg;
    live.candleArg = next;
    const ws = live.ws;
    if (!ws || ws.readyState !== 1) return;
    if (prev && (prev.channel !== next.channel || prev.instId !== next.instId)) {
      try { ws.send(JSON.stringify({ op: "unsubscribe", args: [prev] })); } catch (e) {}
    }
    try { ws.send(JSON.stringify({ op: "subscribe", args: [next] })); } catch (e) {}
  }
  function watchChart() {
    setCandleSub();
    backfillActive();
  }
  function onCandleMsg(arg, data) {
    if (!live.candleArg || !arg) return;
    if (arg.instId !== live.candleArg.instId || arg.channel !== live.candleArg.channel) return;
    if (state.sym === "XAUUSD" && (!live.basisKnown || goldClosedNow())) return;
    const bars = parseCandles({ code: "00000", data: data || [] });
    if (!bars.length) return;
    const shifted = state.sym === "XAUUSD" ? shiftGold(bars) : bars;
    if (state.sym === "XAUUSD" && state.tf === "H4") {
      for (const b of shifted) onGoldM15(b);
      return;
    }
    applyLiveBars(shifted);
  }
  function setMode(mode) {
    live.mode = mode;
    const el = $("live-status");
    if (!el) return;
    if (mode === "live") { el.className = "live-status live"; el.textContent = "● 实时"; }
    else if (mode === "poll") { el.className = "live-status delayed"; el.textContent = "○ 延迟"; }
    else if (mode === "down") { el.className = "live-status down"; el.textContent = "○ 离线"; }
    else { el.className = "live-status"; el.textContent = "○ 连接中"; }
  }
  async function pollOnce() {
    const okT = await refreshTickers();
    const okC = state.bars.length ? await backfillActive() : false;
    if (okT || okC) {
      live.pollFails = 0;
      if (live.mode !== "live") setMode("poll");
    } else if (live.mode !== "live") {
      live.pollFails += 1;
      if (live.pollFails >= 2) setMode("down");
    }
  }
  function startPoll() {
    if (live.poll) return;
    if (live.mode !== "live") setMode("poll");
    pollOnce();
    live.poll = setInterval(pollOnce, 6000);
  }
  function stopPoll() {
    if (live.poll) { clearInterval(live.poll); live.poll = 0; }
  }
  function scheduleReconnect() {
    if (live.reconnect) return;
    const wait = Math.min(30000, 1000 * Math.pow(2, live.attempt));
    live.attempt += 1;
    live.reconnect = setTimeout(() => { live.reconnect = 0; connectFeed(); }, wait);
  }
  function connectFeed() {
    if (live.reconnect) { clearTimeout(live.reconnect); live.reconnect = 0; }
    const prev = live.ws;
    live.ws = null;
    if (prev) { try { prev.onclose = null; prev.close(); } catch (e) {} }
    if (live.ping) { clearInterval(live.ping); live.ping = 0; }
    if (live.watchdog) { clearInterval(live.watchdog); live.watchdog = 0; }
    setMode(live.mode === "poll" ? "poll" : "connecting");
    let ws;
    try { ws = new WebSocket("wss://ws.bitget.com/v2/ws/public"); }
    catch (e) { startPoll(); scheduleReconnect(); return; }
    live.ws = ws;
    if (live.openTimer) clearTimeout(live.openTimer);
    live.openTimer = setTimeout(() => { if (live.ws === ws && ws.readyState !== 1) startPoll(); }, 3000);
    ws.onopen = () => {
      if (live.ws !== ws) return;
      clearTimeout(live.openTimer);
      live.attempt = 0;
      live.lastMsg = Date.now();
      stopPoll();
      setMode("live");
      const tickers = ORDER.map(([sym]) => ({ instType: "USDT-FUTURES", channel: "ticker", instId: INST[sym] }));
      try {
        ws.send(JSON.stringify({ op: "subscribe", args: tickers }));
        if (live.candleArg) ws.send(JSON.stringify({ op: "subscribe", args: [live.candleArg] }));
      } catch (e) {}
      live.ping = setInterval(() => { if (ws.readyState === 1) { try { ws.send("ping"); } catch (err) {} } }, 25000);
      live.watchdog = setInterval(() => {
        if (live.ws !== ws || ws.readyState !== 1) return;
        if (live.lastMsg && Date.now() - live.lastMsg > 40000) { try { ws.close(); } catch (err) {} }
      }, 10000);
      backfillActive();
      refreshTickers();
    };
    ws.onmessage = (ev) => {
      if (live.ws !== ws) return;
      live.lastMsg = Date.now();
      const text = typeof ev.data === "string" ? ev.data : "";
      if (text === "pong") return;
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (!msg || msg.event === "subscribe" || msg.event === "unsubscribe" || msg.op === "pong") return;
      if (msg.event === "error") { startPoll(); return; }
      const ch = msg.arg && msg.arg.channel;
      if (ch === "ticker") {
        const row = Array.isArray(msg.data) ? msg.data[0] : null;
        if (row) applyTicker(SYM_OF[msg.arg.instId], +row.lastPr, +row.ts || Date.now());
        return;
      }
      if (ch && ch.indexOf("candle") === 0) onCandleMsg(msg.arg, msg.data);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (live.ws !== ws) return;
      live.ws = null;
      if (live.ping) { clearInterval(live.ping); live.ping = 0; }
      if (live.watchdog) { clearInterval(live.watchdog); live.watchdog = 0; }
      startPoll();
      scheduleReconnect();
    };
  }
  function bootFeed() {
    setMode("connecting");
    connectFeed();
    refreshTickers();
    pullSpot();
    if (live.spotTimer) clearInterval(live.spotTimer);
    live.spotTimer = setInterval(pullSpot, 60000);
    live.basisReady.then(() => { paintGoldBits(); refreshTickers(); backfillActive(); });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      backfillActive();
      refreshTickers();
      const ws = live.ws;
      if (!ws || ws.readyState !== 1) {
        live.attempt = 0;
        if (live.reconnect) { clearTimeout(live.reconnect); live.reconnect = 0; }
        connectFeed();
      }
    });
  }

  function renderCards() {
    const host = $("cards");
    host.innerHTML = ORDER.map(([sym, name]) => {
      const row = (state.snap.symbols || []).find((s) => s.sym === sym) || {};
      const bias = biasOf(row.h4);
      const down = pxOf(sym, row.down && row.down.price);
      const up = pxOf(sym, row.up && row.up.price);
      const n = todayCount(sym);
      const closed = sym === "XAUUSD" ? (goldClosedNow() ? " · 休市" : "") : (row.status === "休市" ? " · 休市" : "");
      const caliber = sym === "XAUUSD" ? `<span class="caliber">${esc(caliberText())}</span>` : "";
      return `<button type="button" class="card" data-sym="${sym}" aria-pressed="${sym === state.sym ? "true" : "false"}">
        <span class="card-top"><span class="card-name">${name}</span><span class="bias ${bias.cls}">${bias.word}</span></span>
        <span class="price">${pxOf(sym, displayPrice(sym)) || "—"}</span>
        ${caliber}
        <span class="lv">${down ? "下方支撑 " + down : "下方支撑 —"}</span>
        <span class="lv">${up ? "上方压力 " + up : "上方压力 —"}</span>
        <span class="count">今日 ${n} 条${closed}</span>
      </button>`;
    }).join("");
    host.querySelectorAll(".card").forEach((btn) => {
      btn.addEventListener("click", () => openSymbol(btn.dataset.sym));
    });
  }
  function renderFeed() {
    const list = ((state.snap && state.snap.alerts) || []).slice(0, 10);
    const host = $("feed");
    if (!list.length) {
      host.innerHTML = '<p class="empty">最近还没有新提醒。大约每 15 分钟看一次盘。</p>';
      return;
    }
    host.innerHTML = list.map((a, i) => {
      const open = state.openAlert === a.id;
      const lines = (a.lines || []).map((l) => `<li>${esc(l)}</li>`).join("");
      return `<article class="alert">
        <button type="button" class="alert-main" data-i="${i}">
          <span class="alert-meta"><span class="tag">${NAME[a.sym] || a.sym}</span><span class="when">${esc(whenOf(a))}</span></span>
          <span class="say">${esc(plainSentence(a))}</span>
        </button>
        <div class="tech" ${open ? "" : "hidden"}>
          <p>原来的技术说明</p>
          <ul>${lines}</ul>
        </div>
      </article>`;
    }).join("");
    host.querySelectorAll(".alert-main").forEach((btn) => {
      btn.addEventListener("click", () => {
        const alert = list[Number(btn.dataset.i)];
        state.openAlert = state.openAlert === alert.id ? null : alert.id;
        renderFeed();
        openSymbol(alert.sym, alert);
      });
    });
  }
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function renderDays() {
    const snap = state.snap;
    const days = snap.days || [];
    const totals = days.map((_, i) => ORDER.reduce((sum, [sym]) => {
      const p = (((snap.perDay || {}).push || {})[sym] || [])[i] || 0;
      const j = (((snap.perDay || {}).journal || {})[sym] || [])[i] || 0;
      return sum + p + j;
    }, 0));
    const max = Math.max(1, ...totals);
    $("days").innerHTML = days.map((d, i) => `<div class="day"><span>${esc(d)}</span><span class="bar"><span style="width:${Math.round(totals[i] / max * 100)}%"></span></span><span>共 ${totals[i]} 条</span></div>`).join("");
  }
  function renderCtx() {
    $("ctx").innerHTML = ORDER.map(([sym, name]) => {
      const r = (state.snap.symbols || []).find((s) => s.sym === sym) || {};
      const bias = biasOf(r.h4);
      const up = pxOf(sym, r.up && r.up.price);
      const down = pxOf(sym, r.down && r.down.price);
      return `<div class="ctx-item"><strong>${name} ${pxOf(sym, r.price) || "—"} · ${bias.word}</strong>
        <p>4 小时 ${esc(r.h4 || "—")}，日线 ${esc(r.d1 || "—")}</p>
        <p>上方压力 ${up || "—"}，下方支撑 ${down || "—"}</p>
        <p>${esc(r.pd || "区间未知")} · ${esc(r.status || "")}${r.dataTo ? " · 数据至 " + esc(r.dataTo) : ""}</p>
      </div>`;
    }).join("");
  }
  function renderSources() {
    const src = (state.snap && state.snap.sources) || {};
    const bits = ORDER.map(([sym, name]) => {
      const s = (src[sym] && src[sym].source) || "";
      if (!s) return "";
      const short = s.length > 42 ? s.slice(0, 42) + "…" : s;
      return name + "：" + short;
    }).filter(Boolean);
    $("sources").textContent = bits.join(" ");
    const errs = (state.snap.errors || []).filter(Boolean);
    const box = $("errs");
    box.hidden = !errs.length;
    box.textContent = errs.length ? "扫描有问题：" + errs.join("；") : "";
  }
  function renderClock() {
    const snap = state.snap;
    if (!snap || !snap.generatedMs) return;
    $("updated").textContent = "更新于 " + hm(snap.generatedMs) + "（马来西亚时间）";
    const stale = Date.now() - snap.generatedMs > STALE_MS;
    $("stale").hidden = !stale;
    syncGoldSession();
  }
  function renderAll() {
    renderClock();
    renderCards();
    renderFeed();
    renderDays();
    renderCtx();
    renderSources();
  }

  async function loadData() {
    const v = Math.floor(Date.now() / 60000);
    const get = async (url) => {
      const r = await fetch(url + "?v=" + v, { cache: "no-store" });
      if (!r.ok) throw new Error(url);
      return r.json();
    };
    const snap = await get("data/market_watch_dashboard.json");
    const charts = {};
    await Promise.all(ORDER.map(async ([s]) => {
      try { charts[s] = await get("data/chart_" + s + ".json"); }
      catch (e) { charts[s] = null; }
    }));
    return { snap, charts };
  }

  async function main() {
    if (!window.LightweightCharts) {
      $("updated").textContent = "K 线库没有加载";
      return;
    }
    initCharts();
    $("tfs").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      state.tf = btn.dataset.tf;
      showSymbol();
    });
    $("more-ind").addEventListener("click", () => {
      state.more = !state.more;
      if (state.bars.length) {
        charts.candle.setMarkers(state.more ? state.markers : []);
        applyMore();
      }
    });
    try {
      const data = await loadData();
      state.snap = data.snap;
      state.charts = data.charts;
    } catch (e) {
      $("updated").textContent = "还没有读到数据";
      return;
    }
    readBasis(state.snap);
    renderAll();
    showSymbol();
    bootFeed();
    setInterval(renderClock, 30000);
    setInterval(async () => {
      try {
        const data = await loadData();
        const prev = state.snap.generatedMs;
        state.snap = data.snap;
        state.charts = data.charts;
        readBasis(state.snap);
        renderAll();
        if (data.snap.generatedMs !== prev) showSymbol();
        else paintGoldBits();
      } catch (e) {}
    }, 180000);
  }
  main();
})();
