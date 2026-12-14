/* 盘面提醒前端。K 线库：TradingView lightweight-charts 4.2.3。只读公开行情，不下单。 */
(function () {
  const SYMBOLS = [
    ["XAUUSD", "黄金"],
    ["BTCUSDT", "BTC"],
    ["ETHUSDT", "ETH"],
    ["SOLUSDT", "SOL"],
    ["BNBUSDT", "BNB"],
    ["XRPUSDT", "XRP"],
  ];
  const TFS = [["M15", "15 分"], ["H1", "1 小时"], ["H4", "4 小时"]];
  const TF_MS = { M15: 15 * 60 * 1000, H1: 60 * 60 * 1000, H4: 4 * 60 * 60 * 1000 };
  const BINANCE_IV = { M15: "15m", H1: "1h", H4: "4h" };
  const BITGET_IV = { M15: "15m", H1: "1H", H4: "4H" };
  const EMA_COLOR = { 20: "#f5d76e", 60: "#5dade2", 120: "#c39bd3", 200: "#e67e22" };
  const SYM_COLOR = {
    XAUUSD: "#f5c451", BTCUSDT: "#f7931a", ETHUSDT: "#8aa4ff",
    SOLUSDT: "#3dd6c6", BNBUSDT: "#f3ba2f", XRPUSDT: "#6cb6ff",
  };
  const MARK_COLOR = {
    sweep_ref: "#ffb74d", sweep_eq: "#ffb74d", sweep_swing: "#ffb74d",
    choch: "#64b5f6", bos: "#90caf9",
    div_reg: "#ce93d8", div_hid: "#ce93d8", div_reg_rsi: "#ce93d8", div_hid_rsi: "#ba68c8",
    dtb: "#ff8a65", dtb_break: "#ff8a65",
    vol_spike: "#aed581", vol_climax: "#c5e1a5",
    macd_zero_ret: "#4dd0e1", snr_break: "#81d4fa", snr_retest: "#81d4fa",
  };
  const STALE_MS = 45 * 60 * 1000;
  const NAMED = new Set(["PDH", "PDL", "PWH", "PWL"]);

  const state = {
    snap: null,
    charts: {},
    sym: "BTCUSDT",
    tf: "M15",
    bars: [],
    seed: null,
    eventsByTime: new Map(),
    markers: [],
    zones: [],
    lines: [],
    levels: [],
    follow: true,
    filterSym: "",
    filterTier: "",
    filterType: "",
    filterDay: "",
    selectedId: null,
    gen: 0,
    showSR: true,
    showFvg: true,
  };
  const live = { ws: null, timer: 0 };

  const $ = (id) => document.getElementById(id);
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function fmtPx(x) {
    const n = Number(x);
    if (!Number.isFinite(n) || n === 0) return "—";
    const a = Math.abs(n);
    const d = a >= 10000 ? 1 : a >= 100 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 5;
    return n.toFixed(d);
  }
  function fmtNum(x, d) {
    const n = Number(x);
    if (!Number.isFinite(n) || n === 0) return "—";
    return n.toFixed(d == null ? 2 : d);
  }
  function partsMYT(ms) {
    const list = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kuala_Lumpur",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const g = (t) => (list.find((p) => p.type === t) || {}).value || "";
    return g;
  }
  function fmtMYT(ms) {
    const g = partsMYT(ms);
    return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`;
  }
  function tickMYT(sec) {
    const g = partsMYT(sec * 1000);
    return `${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`;
  }
  function statusClass(s) {
    if (s === "正常") return "ok";
    if (s === "休市") return "closed";
    if (s === "数据过旧") return "stale";
    return "bad";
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
      out.hist.push({ time: t, value: dif - dea, color: dif >= dea ? "rgba(38,166,154,0.85)" : "rgba(239,83,80,0.85)" });
      out.vol.push({ time: t, value: b.volume || 0, color: b.close >= b.open ? "rgba(38,166,154,0.75)" : "rgba(239,83,80,0.75)" });
    }
    return out;
  }

  function Overlay() {
    this.zones = [];
    this.levels = [];
    this.lines = [];
    this.showZones = true;
    this.showLevels = true;
    this._chart = null;
    this._series = null;
    this._req = null;
    const self = this;
    this._zoneView = {
      zOrder: () => "bottom",
      update() { this.box = mapZones(self); },
      renderer() { return { draw: (target) => drawZones(target, this.box || []) }; },
    };
    this._lineView = {
      zOrder: () => "top",
      update() { this.box = mapLines(self); },
      renderer() { return { draw: (target) => drawLines(target, this.box || []) }; },
    };
  }
  Overlay.prototype.attached = function (p) {
    this._chart = p.chart; this._series = p.series; this._req = p.requestUpdate;
  };
  Overlay.prototype.detached = function () { this._chart = null; this._series = null; this._req = null; };
  Overlay.prototype.updateAllViews = function () { this._zoneView.update(); this._lineView.update(); };
  Overlay.prototype.paneViews = function () { return [this._zoneView, this._lineView]; };
  Overlay.prototype.refresh = function () { if (this._req) this._req(); };
  function xy(self, time, price) {
    if (!self._chart || !self._series) return null;
    const x = self._chart.timeScale().timeToCoordinate(time);
    const y = self._series.priceToCoordinate(price);
    if (x == null || y == null) return null;
    return { x, y };
  }
  function mapZones(self) {
    if (!self.showZones) return [];
    const out = [];
    for (const z of self.zones) {
      const a = xy(self, z.t1, z.hi), b = xy(self, z.t2, z.lo);
      if (!a || !b) continue;
      out.push({ x1: a.x, x2: b.x, y1: a.y, y2: b.y, color: z.d > 0 ? "rgba(38,166,154,0.16)" : "rgba(239,83,80,0.16)" });
    }
    return out;
  }
  function mapLines(self) {
    const out = { levels: [], divs: [] };
    if (self.showLevels) {
      for (const lv of self.levels) {
        const y = self._series && self._series.priceToCoordinate(lv.p);
        if (y == null) continue;
        out.levels.push({ y, label: lv.label, color: lv.color });
      }
    }
    for (const ln of self.lines) {
      const a = xy(self, ln.t1, ln.p1), b = xy(self, ln.t2, ln.p2);
      if (!a || !b) continue;
      out.divs.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
    return out;
  }
  function drawZones(target, boxes) {
    target.useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context, hr = scope.horizontalPixelRatio, vr = scope.verticalPixelRatio;
      for (const b of boxes) {
        const x = Math.min(b.x1, b.x2) * hr, y = Math.min(b.y1, b.y2) * vr;
        const w = Math.max(Math.abs(b.x2 - b.x1) * hr, 2), h = Math.max(Math.abs(b.y2 - b.y1) * vr, 1);
        ctx.fillStyle = b.color;
        ctx.fillRect(x, y, w, h);
      }
    });
  }
  function drawLines(target, box) {
    target.useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context, hr = scope.horizontalPixelRatio, vr = scope.verticalPixelRatio, w = scope.mediaSize.width;
      ctx.save();
      ctx.font = `${11 * vr}px sans-serif`;
      ctx.textBaseline = "middle";
      let lastY = -999;
      const levels = box.levels.slice().sort((a, b) => a.y - b.y);
      for (const lv of levels) {
        const y = lv.y * vr;
        if (Math.abs(lv.y - lastY) < 12) continue;
        lastY = lv.y;
        ctx.strokeStyle = lv.color;
        ctx.globalAlpha = 0.85;
        ctx.setLineDash([5 * hr, 4 * hr]);
        ctx.lineWidth = hr;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w * hr, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        ctx.fillStyle = lv.color;
        ctx.fillText(lv.label, 8 * hr, y - 7 * vr);
      }
      ctx.strokeStyle = "rgba(206,147,216,0.9)";
      ctx.lineWidth = 1.4 * hr;
      ctx.setLineDash([]);
      for (const d of box.divs) {
        ctx.beginPath();
        ctx.moveTo(d.x1 * hr, d.y1 * vr);
        ctx.lineTo(d.x2 * hr, d.y2 * vr);
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  const charts = {};
  let overlay = null;
  let syncing = false;

  function chartOpts(timeVisible) {
    return {
      layout: {
        background: { type: "solid", color: "#131722" },
        textColor: "#c5cedd",
        fontFamily: '"Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif',
      },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#2a3142" },
      timeScale: {
        borderColor: "#2a3142",
        visible: timeVisible,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 5,
        barSpacing: 7,
        minBarSpacing: 3,
        tickMarkFormatter: (t) => (typeof t === "number" ? tickMYT(t) : ""),
      },
      localization: { locale: "zh-CN", timeFormatter: (t) => (typeof t === "number" ? tickMYT(t) : "") },
      handleScroll: { vertTouchDrag: false },
    };
  }
  function fit(chart, el) {
    const w = el.clientWidth, h = el.clientHeight;
    if (w > 10 && h > 10) chart.applyOptions({ width: w, height: h });
  }
  function initCharts() {
    const mainEl = $("chart-main"), volEl = $("chart-vol"), macdEl = $("chart-macd");
    const main = LightweightCharts.createChart(mainEl, chartOpts(false));
    const vol = LightweightCharts.createChart(volEl, chartOpts(false));
    const macd = LightweightCharts.createChart(macdEl, chartOpts(true));
    fit(main, mainEl); fit(vol, volEl); fit(macd, macdEl);
    const candle = main.addCandlestickSeries({
      upColor: "#26a69a", downColor: "#ef5350", borderUpColor: "#26a69a", borderDownColor: "#ef5350",
      wickUpColor: "#26a69a", wickDownColor: "#ef5350",
    });
    const emas = {};
    for (const n of [20, 60, 120, 200]) {
      emas[n] = main.addLineSeries({
        color: EMA_COLOR[n], lineWidth: n === 200 ? 2 : 1, priceLineVisible: false,
        lastValueVisible: false, crosshairMarkerVisible: false, title: "EMA" + n,
      });
    }
    const volS = vol.addHistogramSeries({ priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false });
    const histS = macd.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false });
    const difS = macd.addLineSeries({ color: "#5dade2", lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: "DIF" });
    const deaS = macd.addLineSeries({ color: "#ffb74d", lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: "DEA" });
    histS.createPriceLine({ price: 0, color: "rgba(255,255,255,0.28)", lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: false, title: "" });
    overlay = new Overlay();
    try { candle.attachPrimitive(overlay); } catch (e) { overlay = null; }
    charts.main = main; charts.vol = vol; charts.macd = macd;
    charts.candle = candle; charts.emas = emas; charts.volS = volS; charts.histS = histS; charts.difS = difS; charts.deaS = deaS;
    for (const c of [main, vol, macd]) {
      c.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (!range || syncing) return;
        if (c === main) state.follow = range.to > state.bars.length - 2;
        syncing = true;
        for (const o of [main, vol, macd]) if (o !== c) o.timeScale().setVisibleLogicalRange(range);
        syncing = false;
      });
      c.subscribeCrosshairMove((param) => onCross(c, param));
    }
    const ro = new ResizeObserver(() => { fit(main, mainEl); fit(vol, volEl); fit(macd, macdEl); });
    ro.observe(mainEl); ro.observe(volEl); ro.observe(macdEl);
    candle.applyOptions({
      autoscaleInfoProvider: () => {
        if (!state.bars.length) return null;
        let lo = Infinity, hi = -Infinity;
        for (const b of state.bars) { lo = Math.min(lo, b.low); hi = Math.max(hi, b.high); }
        if (state.showSR) for (const lv of state.levels) { lo = Math.min(lo, lv.p); hi = Math.max(hi, lv.p); }
        if (!(hi > lo)) hi = lo + 1;
        return { priceRange: { minValue: lo, maxValue: hi } };
      },
    });
  }
  function onCross(from, param) {
    if (syncing) return;
    const time = param && param.time;
    if (typeof time !== "number") {
      syncing = true;
      for (const c of [charts.main, charts.vol, charts.macd]) if (c !== from) c.clearCrosshairPosition();
      syncing = false;
      renderLegend(state.bars[state.bars.length - 1] || null);
      return;
    }
    const bar = state.bars.find((b) => b.time === time);
    if (!bar) return;
    const ind = state.ind;
    const i = state.bars.indexOf(bar);
    syncing = true;
    try {
      if (from !== charts.main) charts.main.setCrosshairPosition(bar.close, time, charts.candle);
      if (from !== charts.vol) charts.vol.setCrosshairPosition(bar.volume || 0, time, charts.volS);
      if (from !== charts.macd && ind && ind.hist[i]) charts.macd.setCrosshairPosition(ind.hist[i].value, time, charts.histS);
    } finally { syncing = false; }
    renderLegend(bar);
  }
  function renderLegend(bar) {
    const el = $("legend");
    if (!bar) { el.textContent = "没有 K 线"; return; }
    const evs = state.eventsByTime.get(bar.time) || [];
    const dir = bar.close >= bar.open ? "lg-up" : "lg-dn";
    const emas = state.ind;
    const i = state.bars.indexOf(bar);
    let emaTxt = "";
    if (emas && i >= 0) {
      emaTxt = [20, 60, 120, 200].filter((n) => $("ema" + n).checked).map((n) => {
        const v = emas["e" + n][i];
        return `EMA${n} ${v ? fmtPx(v.value) : "—"}`;
      }).join("  ");
    }
    const evHtml = evs.map((e) => `<div class="lg-ev">${esc(e.tx)}</div>`).join("");
    const row = (state.snap && state.snap.symbols || []).find((s) => s.sym === state.sym);
    el.innerHTML = `<div><b>${esc(state.sym)}</b> ${esc(state.tf)} · ${esc(tickMYT(bar.time))} 马来西亚时间${row ? " · " + esc(row.status || "") : ""}</div>
      <div class="${dir}">开 ${fmtPx(bar.open)}　高 ${fmtPx(bar.high)}　低 ${fmtPx(bar.low)}　收 ${fmtPx(bar.close)}　量 ${esc(bar.volume)}</div>
      <div>${emaTxt}</div>${evHtml}`;
  }
  function nearbyLevels(levels, bars) {
    if (!bars.length) return [];
    let lo = Infinity, hi = -Infinity;
    for (const b of bars) { lo = Math.min(lo, b.low); hi = Math.max(hi, b.high); }
    const pad = Math.max((hi - lo) * 0.85, Math.abs(bars[bars.length - 1].close) * 0.004);
    return levels.filter((lv) => lv.p >= lo - pad && lv.p <= hi + pad);
  }
  function levelStyle(lv) {
    if (lv.src === "PDH" || lv.src === "PWH") return "#ef9a9a";
    if (lv.src === "PDL" || lv.src === "PWL") return "#80cbc4";
    if (lv.src === "D1") return "#ffcc80";
    return "#90caf9";
  }
  function levelLabel(lv) {
    if (lv.n > 0) return `${lv.src} ${lv.n}触 ${fmtPx(lv.p)}`;
    return `${lv.src} ${fmtPx(lv.p)}`;
  }
  function indexRaw(rawTf, bars) {
    const byTime = new Map();
    const lines = [];
    for (const e of rawTf.ev || []) {
      if (e.i < 0 || e.i >= bars.length) continue;
      const time = bars[e.i].time;
      if (!byTime.has(time)) byTime.set(time, []);
      byTime.get(time).push(e);
      if (e.dv && e.dv.length === 4) {
        const i1 = e.dv[0], i2 = e.dv[2];
        if (bars[i1] && bars[i2]) lines.push({ t1: bars[i1].time, p1: e.dv[1], t2: bars[i2].time, p2: e.dv[3] });
      }
    }
    const markers = [];
    for (const [time, evs] of byTime) {
      const top = evs.slice().sort((a, b) => (b.w || 0) - (a.w || 0))[0];
      markers.push({
        time,
        position: top.d > 0 ? "belowBar" : "aboveBar",
        color: MARK_COLOR[top.ty] || "#90a4ae",
        shape: top.d > 0 ? "arrowUp" : "arrowDown",
      });
    }
    markers.sort((a, b) => a.time - b.time);
    const zones = (rawTf.fvg || []).map(([i, d, lo, hi]) => ({
      t1: bars[Math.max(0, Math.min(i, bars.length - 1))].time,
      t2: bars[bars.length - 1].time,
      lo, hi, d,
    }));
    return { byTime, markers, lines, zones };
  }
  function barsFrom(rawTf) {
    const map = new Map();
    for (let i = 0; i < rawTf.t.length; i++) {
      map.set(rawTf.t[i] * 60, {
        time: rawTf.t[i] * 60,
        open: rawTf.o[i], high: rawTf.h[i], low: rawTf.l[i], close: rawTf.c[i], volume: rawTf.v[i] || 0,
      });
    }
    return [...map.values()].sort((a, b) => a.time - b.time);
  }
  function paint(mode) {
    const ind = compute(state.bars, state.seed);
    state.ind = ind;
    const last = state.bars.length - 1;
    const emasOn = (n) => $("ema" + n).checked;
    if (mode === "update" || mode === "append") {
      const b = state.bars[last];
      charts.candle.update(b);
      charts.volS.update(ind.vol[last]);
      for (const n of [20, 60, 120, 200]) charts.emas[n].update(ind["e" + n][last]);
      charts.difS.update(ind.dif[last]);
      charts.deaS.update(ind.dea[last]);
      charts.histS.update(ind.hist[last]);
      if (overlay) {
        if (state.zones.length) state.zones.forEach((z) => { z.t2 = b.time; });
        overlay.zones = state.showFvg ? state.zones : [];
        overlay.refresh();
      }
      if (mode === "append" && state.follow) charts.main.timeScale().scrollToRealTime();
      if (state.follow) renderLegend(b);
      return;
    }
    const range = mode === "reset" ? null : charts.main.timeScale().getVisibleLogicalRange();
    charts.candle.setData(state.bars);
    charts.volS.setData(ind.vol);
    for (const n of [20, 60, 120, 200]) {
      charts.emas[n].setData(ind["e" + n]);
      charts.emas[n].applyOptions({ visible: emasOn(n) });
    }
    charts.difS.setData(ind.dif);
    charts.deaS.setData(ind.dea);
    charts.histS.setData(ind.hist);
    charts.candle.setMarkers(state.markers);
    if (overlay) {
      overlay.zones = state.showFvg ? state.zones : [];
      overlay.levels = state.showSR ? state.levels : [];
      overlay.lines = state.lines;
      overlay.showZones = state.showFvg;
      overlay.showLevels = state.showSR;
      overlay.refresh();
    }
    if (mode === "reset") {
      const n = state.bars.length;
      const win = window.innerWidth < 720 ? 48 : 90;
      charts.main.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - win), to: n + 4 });
      state.follow = true;
    } else if (state.follow) {
      charts.main.timeScale().scrollToRealTime();
    } else if (range) {
      charts.main.timeScale().setVisibleLogicalRange(range);
    }
    renderLegend(state.bars[last]);
  }
  function showSymbol(opts) {
    opts = opts || {};
    const raw = state.charts[state.sym];
    const note = $("jump-note");
    if (!raw || !raw.tfs || !raw.tfs[state.tf]) {
      state.bars = [];
      $("legend").textContent = "这个品种暂时没有图表数据";
      if (note) { note.hidden = false; note.textContent = "图表文件缺失。"; }
      return;
    }
    const rawTf = raw.tfs[state.tf];
    state.seed = rawTf.seed || { e20: rawTf.c[0], e60: rawTf.c[0], e120: rawTf.c[0], e200: rawTf.c[0], e12: rawTf.c[0], e26: rawTf.c[0], dea: 0 };
    state.bars = barsFrom(rawTf);
    const idx = indexRaw(rawTf, state.bars);
    state.eventsByTime = idx.byTime;
    state.markers = idx.markers;
    state.zones = idx.zones;
    state.lines = idx.lines;
    const dp = raw.dp || 2;
    const minMove = Math.pow(10, -dp);
    charts.candle.applyOptions({ priceFormat: { type: "price", precision: dp, minMove } });
    for (const n of [20, 60, 120, 200]) charts.emas[n].applyOptions({ priceFormat: { type: "price", precision: Math.min(6, dp + 2), minMove: minMove / 100 } });
    const md = Math.min(6, dp + 2);
    for (const s of [charts.difS, charts.deaS, charts.histS]) s.applyOptions({ priceFormat: { type: "price", precision: md, minMove: Math.pow(10, -md) } });
    state.levels = nearbyLevels(raw.levels || [], state.bars).map((lv) => ({
      p: lv.p, label: levelLabel(lv), color: levelStyle(lv), src: lv.src,
    }));
    document.querySelectorAll("#syms button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.sym === state.sym ? "true" : "false"));
    document.querySelectorAll("#tfs button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.tf === state.tf ? "true" : "false"));
    paint(opts.keep ? "keep" : "reset");
    const row = (state.snap.symbols || []).find((s) => s.sym === state.sym);
    const src = state.snap.sources && state.snap.sources[state.sym];
    const bits = [];
    if (row) bits.push(`${row.name || state.sym} · ${row.status || ""} · 数据至 ${row.dataTo || "—"} 马来西亚时间`);
    if (src && src.source) bits.push("扫描来源：" + src.source);
    if (state.sym === "XAUUSD") bits.push("黄金成交量是 tick 量。图上不接实时行情。");
    $("fine").dataset.scan = bits.join(" · ");
    $("fine").textContent = $("fine").dataset.scan;
    if (opts.jump) scrollToAlert(opts.jump);
    else if (note && !opts.keep) { note.hidden = true; note.textContent = ""; }
    startLive();
    renderTable();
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
    for (const t of ["H4", "H1", "M15"]) if (!prefer.includes(t)) prefer.push(t);
    const endMs = alert.focusT || alert.t;
    if (!raw) return prefer[0] || "H4";
    for (const tf of prefer) {
      const pack = raw.tfs && raw.tfs[tf];
      if (!pack || !pack.t || !pack.t.length) continue;
      const bars = pack.t.map((t) => ({ time: t * 60 }));
      const idx = findBar(bars, endMs);
      if (idx < 0) continue;
      const openMs = bars[idx].time * 1000;
      const span = TF_MS[tf] || TF_MS.H1;
      if (endMs >= openMs && endMs <= openMs + span * 2) return tf;
    }
    return prefer[0] || "H4";
  }
  function scrollToAlert(alert) {
    const note = $("jump-note");
    const endMs = alert.focusT || alert.t;
    const idx = findBar(state.bars, endMs);
    if (idx < 0) {
      note.hidden = false;
      note.textContent = "这则提醒早于当前图上的 K 线。图只保留最近一段。";
      return;
    }
    const from = Math.max(0, idx - 36);
    const to = Math.min(state.bars.length + 5, idx + 16);
    state.follow = false;
    charts.main.timeScale().setVisibleLogicalRange({ from, to });
    const bar = state.bars[idx];
    charts.main.setCrosshairPosition(bar.close, bar.time, charts.candle);
    renderLegend(bar);
    note.hidden = false;
    note.textContent = `已定位到 ${tickMYT(bar.time)} 附近的 K 线（马来西亚时间）`;
  }
  function jumpAlert(alert) {
    state.selectedId = alert.id;
    const tf = chooseTf(alert);
    const same = state.sym === alert.sym && state.tf === tf;
    state.sym = alert.sym;
    state.tf = tf;
    if (same) scrollToAlert(alert);
    else showSymbol({ jump: alert });
    renderFeed();
  }

  function stopLive() {
    const ws = live.ws;
    live.ws = null;
    if (live.timer) { clearInterval(live.timer); live.timer = 0; }
    state.gen += 1;
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) {} }
  }
  function setLive(text) {
    const base = $("fine").dataset.scan || "";
    $("fine").textContent = text ? base + " · " + text : base;
  }
  function applyLiveBars(incoming) {
    if (!state.bars.length || !incoming || !incoming.length) return false;
    const first = state.bars[0].time;
    const map = new Map(state.bars.map((b) => [b.time, b]));
    let added = 0;
    for (const b of incoming) {
      if (!b || !Number.isFinite(b.time) || b.time < first) continue;
      if (!map.has(b.time)) added += 1;
      map.set(b.time, {
        time: b.time, open: +b.open, high: +b.high, low: +b.low, close: +b.close, volume: +b.volume || 0,
      });
    }
    const merged = [...map.values()].sort((a, b) => a.time - b.time);
    const prev = state.bars;
    if (merged.length === prev.length && merged.every((b, i) => b.time === prev[i].time && b.open === prev[i].open && b.high === prev[i].high && b.low === prev[i].low && b.close === prev[i].close && b.volume === prev[i].volume)) return true;
    state.bars = merged;
    if (added === 0 && merged.length === prev.length) paint("update");
    else if (merged.length === prev.length + 1) paint("append");
    else paint("keep");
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
      ws.onclose = () => {
        if (!settled) finish(false);
        else if (live.ws === ws && gen === state.gen) {
          live.ws = null;
          setTimeout(() => { if (gen === state.gen) startLive(); }, 4000);
        }
      };
    });
  }
  async function tryRest(which, sym, tf, gen) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      let bars = [];
      if (which === "binance") {
        const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${BINANCE_IV[tf]}&limit=20`, { cache: "no-store", signal: ctrl.signal });
        if (!r.ok) return false;
        const data = await r.json();
        if (!Array.isArray(data)) return false;
        bars = data.map((k) => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
      } else {
        const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=${BITGET_IV[tf]}&limit=20`, { cache: "no-store", signal: ctrl.signal });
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
    const sym = state.sym, tf = state.tf;
    if (sym === "XAUUSD") { setLive("黄金只用扫描快照"); return; }
    setLive("正在连接 Binance…");
    if (await tryWs(sym, tf, gen) && gen === state.gen) { setLive("实时 K 线：Binance"); return; }
    if (gen !== state.gen) return;
    if (await tryRest("binance", sym, tf, gen) && gen === state.gen) {
      setLive("实时 K 线：Binance");
      live.timer = setInterval(() => { if (gen === state.gen) tryRest("binance", sym, tf, gen); }, 5000);
      return;
    }
    if (gen !== state.gen) return;
    if (await tryRest("bitget", sym, tf, gen) && gen === state.gen) {
      setLive("实时 K 线：Bitget");
      live.timer = setInterval(() => { if (gen === state.gen) tryRest("bitget", sym, tf, gen); }, 5000);
      return;
    }
    if (gen === state.gen) setLive("实时行情不可用，显示扫描快照");
  }

  function filteredAlerts() {
    const list = (state.snap && state.snap.alerts) || [];
    return list.filter((a) => {
      if (state.filterSym && a.sym !== state.filterSym) return false;
      if (state.filterTier && a.tier !== state.filterTier) return false;
      if (state.filterType && !(a.cats || []).includes(state.filterType)) return false;
      if (state.filterDay && String(a.tm || "").slice(0, 5) !== state.filterDay) return false;
      return true;
    });
  }
  function renderFeed() {
    const feed = $("feed");
    const rows = filteredAlerts();
    if (!rows.length) {
      feed.innerHTML = '<div class="empty">这个筛选下还没有提醒。扫描大约每 15 分钟一次，新的提醒会写在这里。</div>';
      return;
    }
    feed.innerHTML = rows.map((a) => {
      const dir = a.dir > 0 ? "偏多" : "偏空";
      const tier = a.tier === "push" ? "推送" : "日志";
      const lines = (a.lines || []).map((l) => `<li>${esc(l)}</li>`).join("");
      return `<button type="button" class="card ${a.dir > 0 ? "long" : "short"} ${a.id === state.selectedId ? "active" : ""}" data-id="${esc(a.id)}">
        <div class="card-top">
          <span class="badge ${esc(a.tier)}">${tier}</span>
          <b>${esc(a.sym)}</b>
          <span class="${a.dir > 0 ? "lg-up" : "lg-dn"}">${dir}</span>
          <span class="score">得分 ${esc(a.score)}</span>
          <span>共振 ×${esc(a.ncat || 0)}</span>
          <span>${esc(a.tm)} 马来西亚时间</span>
        </div>
        <ul>${lines}</ul>
        <div class="meta"><span>${esc((a.cats || []).join("、") || "—")}</span><span>${esc((a.tfs || []).join(" / "))}</span><span>${esc(a.src || "")}</span><span>价 ${fmtPx(a.price)}</span></div>
      </button>`;
    }).join("");
    feed.querySelectorAll(".card").forEach((btn) => {
      btn.addEventListener("click", () => {
        const alert = (state.snap.alerts || []).find((x) => x.id === btn.dataset.id);
        if (alert) jumpAlert(alert);
      });
    });
  }
  function renderDays() {
    const snap = state.snap;
    const host = $("days");
    const days = snap.days || [];
    const syms = state.filterSym ? [state.filterSym] : SYMBOLS.map((s) => s[0]);
    const push = days.map((_, i) => syms.reduce((a, s) => a + (((snap.perDay || {}).push || {})[s] || [])[i] || 0, 0));
    const jour = days.map((_, i) => syms.reduce((a, s) => a + (((snap.perDay || {}).journal || {})[s] || [])[i] || 0, 0));
    const max = Math.max(1, ...push, ...jour);
    const stack = (i, tier) => {
      const total = tier === "push" ? push[i] : jour[i];
      if (!total) return '<div class="segm" style="height:2px;background:#2a3142"></div>';
      return syms.map((s) => {
        const n = (((snap.perDay || {})[tier] || {})[s] || [])[i] || 0;
        if (!n) return "";
        const h = (n / total) * 100;
        return `<div class="segm" style="height:${h}%;background:${SYM_COLOR[s] || "#888"}" title="${s} ${tier === "push" ? "推送" : "日志"} ${n}"></div>`;
      }).join("");
    };
    host.innerHTML = days.map((d, i) => {
      const ph = Math.max(2, (push[i] / max) * 100);
      const jh = Math.max(2, (jour[i] / max) * 100);
      return `<button type="button" class="day" data-day="${esc(d)}" aria-pressed="${state.filterDay === d ? "true" : "false"}">
        <span class="cols">
          <span class="col" style="height:${jh}%" title="日志 ${jour[i]}">${stack(i, "journal")}</span>
          <span class="col" style="height:${ph}%" title="推送 ${push[i]}">${stack(i, "push")}</span>
        </span>
        <span class="cap">${esc(d)}<br>${jour[i]}/${push[i]}</span>
      </button>`;
    }).join("");
    host.querySelectorAll(".day").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterDay = state.filterDay === btn.dataset.day ? "" : btn.dataset.day;
        renderDays();
        renderFeed();
      });
    });
    $("day-legend").innerHTML = SYMBOLS.map(([s, name]) => `<span><i class="swatch" style="background:${SYM_COLOR[s]}"></i>${esc(name)}</span>`).join("")
      + '<span>每格左柱日志、右柱推送</span>';
  }
  function fmtLv(x) {
    if (!x || !Number(x.price)) return "—";
    const atr = x.atr ? ` · ${x.atr}×ATR` : "";
    return `${fmtPx(x.price)} ${x.label || ""}${atr}`;
  }
  function renderTable() {
    const body = document.querySelector("#ctx tbody");
    const rows = (state.snap && state.snap.symbols) || [];
    body.innerHTML = rows.map((r) => `<tr data-sym="${esc(r.sym)}" class="${r.sym === state.sym ? "active" : ""}">
      <td>${esc(r.name || r.sym)}</td>
      <td><span class="pill ${statusClass(r.status)}">${esc(r.status || "—")}</span></td>
      <td>${fmtPx(r.price)}</td>
      <td>${fmtNum(r.atr, 2)}</td>
      <td>${esc(r.d1 || "—")}</td>
      <td>${esc(r.h4 || "—")}</td>
      <td>${esc(r.pd || "—")}</td>
      <td>${esc(fmtLv(r.up))}</td>
      <td>${esc(fmtLv(r.down))}</td>
      <td>${esc(r.dataTo || "—")}</td>
      <td>${esc(r.push7d ?? 0)}</td>
      <td>${esc(r.journal7d ?? 0)}</td>
      <td>${esc(r.last || "—")}</td>
    </tr>`).join("");
    body.querySelectorAll("tr").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.sym = tr.dataset.sym;
        showSymbol();
      });
    });
  }
  function fillFilters() {
    const symSel = $("f-sym");
    const cur = state.filterSym;
    symSel.innerHTML = '<option value="">全部</option>' + SYMBOLS.map(([s, n]) => `<option value="${s}">${esc(n)}</option>`).join("");
    symSel.value = cur;
    const types = new Set();
    for (const a of (state.snap.alerts || [])) for (const c of a.cats || []) types.add(c);
    const typeSel = $("f-type");
    const tcur = state.filterType;
    typeSel.innerHTML = '<option value="">全部</option>' + [...types].sort().map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    typeSel.value = types.has(tcur) ? tcur : "";
    state.filterType = typeSel.value;
  }
  function refreshStale() {
    const snap = state.snap;
    const box = $("stale");
    if (!snap || !snap.generatedMs) { box.hidden = true; return; }
    const age = Date.now() - snap.generatedMs;
    const ageMin = Math.max(0, Math.round(age / 60000));
    const staleSym = (snap.symbols || []).filter((s) => s.status === "数据过旧").map((s) => s.sym);
    const stale = age > STALE_MS || staleSym.length > 0;
    $("updated").innerHTML = `<strong>${esc(fmtMYT(snap.generatedMs))}</strong><br>马来西亚时间（UTC+8）· 已过去 ${ageMin} 分钟`;
    if (!stale) { box.hidden = true; box.textContent = ""; return; }
    box.hidden = false;
    const why = age > STALE_MS ? `整份数据已超过 45 分钟（${ageMin} 分钟）` : `${staleSym.join("、")} 的 K 线已超过 45 分钟`;
    box.textContent = `数据可能过旧：${why}。定时任务有时会推迟，请自行判断，不要把旧盘面当成刚刚发生的事。`;
  }
  function renderErrors() {
    const box = $("errors");
    const errs = (state.snap && state.snap.errors) || [];
    if (!errs.length) { box.hidden = true; box.textContent = ""; return; }
    box.hidden = false;
    box.textContent = "扫描提示：" + errs.join("；");
  }
  function renderAll() {
    refreshStale();
    renderErrors();
    renderDays();
    fillFilters();
    renderTable();
    renderFeed();
  }

  async function fetchJson(url) {
    const v = Math.floor(Date.now() / 60000);
    const r = await fetch(url + (url.includes("?") ? "&" : "?") + "v=" + v, { cache: "no-store" });
    if (!r.ok) throw new Error(url + " " + r.status);
    return r.json();
  }
  async function loadData() {
    const snap = await fetchJson("data/market_watch_dashboard.json");
    const charts = {};
    await Promise.all(SYMBOLS.map(async ([s]) => {
      try { charts[s] = await fetchJson(`data/chart_${s}.json`); }
      catch (e) { charts[s] = null; }
    }));
    return { snap, charts };
  }

  function bootControls() {
    $("syms").innerHTML = SYMBOLS.map(([s, n]) => `<button type="button" class="seg" data-sym="${s}">${esc(n)}</button>`).join("");
    $("tfs").innerHTML = TFS.map(([s, n]) => `<button type="button" class="seg" data-tf="${s}">${esc(n)}</button>`).join("");
    $("emas").innerHTML = [20, 60, 120, 200].map((n) => `<label style="color:${EMA_COLOR[n]}"><input type="checkbox" id="ema${n}" checked> EMA${n}</label>`).join("")
      + '<label><input type="checkbox" id="tog-sr" checked> 支撑阻力</label>'
      + '<label><input type="checkbox" id="tog-fvg" checked> FVG</label>';
    $("syms").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      state.sym = btn.dataset.sym;
      showSymbol();
    });
    $("tfs").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      state.tf = btn.dataset.tf;
      showSymbol();
    });
    for (const n of [20, 60, 120, 200]) {
      $("ema" + n).addEventListener("change", () => {
        charts.emas[n].applyOptions({ visible: $("ema" + n).checked });
        renderLegend(state.bars[state.bars.length - 1] || null);
      });
    }
    $("tog-sr").addEventListener("change", () => {
      state.showSR = $("tog-sr").checked;
      if (overlay) { overlay.showLevels = state.showSR; overlay.levels = state.showSR ? state.levels : []; overlay.refresh(); }
      charts.candle.applyOptions({});
    });
    $("tog-fvg").addEventListener("change", () => {
      state.showFvg = $("tog-fvg").checked;
      if (overlay) { overlay.showZones = state.showFvg; overlay.zones = state.showFvg ? state.zones : []; overlay.refresh(); }
    });
    $("btn-now").addEventListener("click", () => {
      state.follow = true;
      charts.main.timeScale().scrollToRealTime();
    });
    $("f-sym").addEventListener("change", () => { state.filterSym = $("f-sym").value; renderDays(); renderFeed(); });
    $("f-tier").addEventListener("change", () => { state.filterTier = $("f-tier").value; renderFeed(); });
    $("f-type").addEventListener("change", () => { state.filterType = $("f-type").value; renderFeed(); });
    $("f-clear").addEventListener("click", () => {
      state.filterSym = ""; state.filterTier = ""; state.filterType = ""; state.filterDay = "";
      $("f-sym").value = ""; $("f-tier").value = ""; $("f-type").value = "";
      renderDays(); renderFeed();
    });
  }

  async function main() {
    if (!window.LightweightCharts) {
      $("legend").textContent = "K 线库没有加载。";
      return;
    }
    window.addEventListener("error", (ev) => {
      const el = $("legend");
      if (el) el.textContent = "脚本错误：" + (ev.message || ev.error || "未知");
    });
    try { bootControls(); initCharts(); }
    catch (err) {
      $("legend").textContent = "图表初始化失败：" + (err && err.stack ? err.stack : err);
      return;
    }
    try {
      const data = await loadData();
      state.snap = data.snap;
      state.charts = data.charts;
    } catch (e) {
      $("legend").textContent = "还没有扫描数据。页面要等 GitHub Actions 跑完第一次才会有 K 线和提醒。";
      $("updated").textContent = "数据文件不存在";
      return;
    }
    const have = SYMBOLS.map(([s]) => s).find((s) => state.charts[s]);
    state.sym = state.charts.BTCUSDT ? "BTCUSDT" : (have || "BTCUSDT");
    renderAll();
    showSymbol();
    setInterval(refreshStale, 30000);
    setInterval(async () => {
      try {
        const data = await loadData();
        const prev = state.snap && state.snap.generatedMs;
        state.snap = data.snap;
        state.charts = data.charts;
        renderAll();
        if (data.snap.generatedMs !== prev) showSymbol({ keep: true });
      } catch (e) { setLive("刷新失败，仍显示上一份数据"); }
    }, 180000);
  }
  main();
})();
