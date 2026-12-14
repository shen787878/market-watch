/* 盘面提醒。文案从扫描 JSON 里改写成白话，不改检测结果。K 线库：lightweight-charts 4.2.3。 */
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
  const BINANCE_IV = { M15: "15m", H1: "1h", H4: "4h" };
  const BITGET_IV = { M15: "15m", H1: "1H", H4: "4H" };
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
    gen: 0,
  };
  const live = { ws: null, timer: 0 };
  const charts = {};
  let overlay = null;
  let syncing = false;

  const $ = (id) => document.getElementById(id);

  function nicePx(n) {
    const x = Number(n);
    if (!Number.isFinite(x) || x === 0) return "";
    const a = Math.abs(x);
    if (a >= 100) return String(Math.round(x));
    if (a >= 1) return x.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
    return x.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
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
      return { p: lv.p, label: (support ? "支撑 " : "压力 ") + nicePx(lv.p), color: support ? "#7dcea0" : "#f5b7b1" };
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
    $("chart-px").textContent = b ? nicePx(b.close) : "";
  }
  function showSymbol(opts) {
    opts = opts || {};
    const raw = state.charts[state.sym];
    const pack = raw && raw.tfs && raw.tfs[state.tf];
    document.querySelectorAll(".card").forEach((b) => b.setAttribute("aria-pressed", b.dataset.sym === state.sym ? "true" : "false"));
    document.querySelectorAll("#tfs button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.tf === state.tf ? "true" : "false"));
    $("chart-name").textContent = NAME[state.sym] || state.sym;
    if (!pack) {
      $("chart-px").textContent = "这张图暂时没有数据";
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
    paint("reset");
    if (opts.jump) scrollToAlert(opts.jump);
    startLive();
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

  function stopLive() {
    const ws = live.ws;
    live.ws = null;
    if (live.timer) { clearInterval(live.timer); live.timer = 0; }
    state.gen += 1;
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) {} }
  }
  function applyLiveBars(incoming) {
    if (!state.bars.length || !incoming) return false;
    const first = state.bars[0].time;
    const map = new Map(state.bars.map((b) => [b.time, b]));
    let added = 0;
    for (const b of incoming) {
      if (!b || b.time < first) continue;
      if (!map.has(b.time)) added += 1;
      map.set(b.time, { time: b.time, open: +b.open, high: +b.high, low: +b.low, close: +b.close, volume: +b.volume || 0 });
    }
    const merged = [...map.values()].sort((a, b) => a.time - b.time);
    const prev = state.bars;
    if (merged.length === prev.length && merged[merged.length - 1].close === prev[prev.length - 1].close && merged[merged.length - 1].high === prev[prev.length - 1].high) return true;
    state.bars = merged;
    paint(added === 0 && merged.length === prev.length ? "update" : "append");
    return true;
  }
  function tryWs(sym, tf, gen) {
    return new Promise((resolve) => {
      let settled = false;
      let ws;
      const finish = (ok) => { if (settled) return; settled = true; if (!ok && ws) { try { ws.close(); } catch (e) {} } resolve(ok); };
      try { ws = new WebSocket(`wss://fstream.binance.com/ws/${sym.toLowerCase()}@kline_${BINANCE_IV[tf]}`); }
      catch (e) { finish(false); return; }
      const timer = setTimeout(() => finish(false), 4000);
      ws.onmessage = (ev) => {
        if (gen !== state.gen) { try { ws.close(); } catch (e) {} return; }
        let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        const k = msg && msg.k;
        if (!k) return;
        applyLiveBars([{ time: Math.floor(k.t / 1000), open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v }]);
        if (!settled) { clearTimeout(timer); live.ws = ws; finish(true); }
      };
      ws.onerror = () => finish(false);
      ws.onclose = () => { if (!settled) finish(false); };
    });
  }
  async function tryRest(which, sym, tf, gen) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      let bars = [];
      if (which === "binance") {
        const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${BINANCE_IV[tf]}&limit=5`, { cache: "no-store", signal: ctrl.signal });
        if (!r.ok) return false;
        const data = await r.json();
        if (!Array.isArray(data)) return false;
        bars = data.map((k) => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
      } else {
        const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=${BITGET_IV[tf]}&limit=5`, { cache: "no-store", signal: ctrl.signal });
        if (!r.ok) return false;
        const j = await r.json();
        if (!j || j.code !== "00000" || !Array.isArray(j.data)) return false;
        bars = j.data.map((k) => ({ time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
      }
      if (gen !== state.gen) return false;
      return applyLiveBars(bars);
    } catch (e) {
      return false;
    } finally { clearTimeout(timer); }
  }
  async function startLive() {
    stopLive();
    const gen = state.gen;
    const sym = state.sym;
    const tf = state.tf;
    if (sym === "XAUUSD") return;
    if (await tryWs(sym, tf, gen)) return;
    if (gen !== state.gen) return;
    if (await tryRest("binance", sym, tf, gen)) {
      live.timer = setInterval(() => { if (gen === state.gen) tryRest("binance", sym, tf, gen); }, 8000);
      return;
    }
    if (gen !== state.gen) return;
    if (await tryRest("bitget", sym, tf, gen)) {
      live.timer = setInterval(() => { if (gen === state.gen) tryRest("bitget", sym, tf, gen); }, 8000);
    }
  }

  function renderCards() {
    const host = $("cards");
    host.innerHTML = ORDER.map(([sym, name]) => {
      const row = (state.snap.symbols || []).find((s) => s.sym === sym) || {};
      const bias = biasOf(row.h4);
      const down = nicePx(row.down && row.down.price);
      const up = nicePx(row.up && row.up.price);
      const n = todayCount(sym);
      const closed = row.status === "休市" ? " · 休市" : "";
      return `<button type="button" class="card" data-sym="${sym}" aria-pressed="${sym === state.sym ? "true" : "false"}">
        <span class="card-top"><span class="card-name">${name}</span><span class="bias ${bias.cls}">${bias.word}</span></span>
        <span class="price">${nicePx(row.price) || "—"}</span>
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
      const up = nicePx(r.up && r.up.price);
      const down = nicePx(r.down && r.down.price);
      return `<div class="ctx-item"><strong>${name} ${nicePx(r.price) || "—"} · ${bias.word}</strong>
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
    renderAll();
    showSymbol();
    setInterval(renderClock, 30000);
    setInterval(async () => {
      try {
        const data = await loadData();
        const prev = state.snap.generatedMs;
        state.snap = data.snap;
        state.charts = data.charts;
        renderAll();
        if (data.snap.generatedMs !== prev) showSymbol();
      } catch (e) {}
    }, 180000);
  }
  main();
})();
