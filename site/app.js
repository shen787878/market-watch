/* 极简看盘表。实时价只走一条 Bitget 公开 WS（六个 ticker），断线后退避重连并改拉 REST。
   黄金按扫描 JSON 的 goldBasis 从 Bitget XAUUSDT 平移到 XM 口径。提醒和关键位来自同一份快照。
   第三行和展开层的做单思路只按日线/4H、现价、关键位和 ATR 推演。页面不画 K 线，也不下单。 */
(function () {
  const ORDER = [
    ["XAUUSD", "黄金"],
    ["BTCUSDT", "BTC"],
    ["ETHUSDT", "ETH"],
    ["SOLUSDT", "SOL"],
    ["BNBUSDT", "BNB"],
    ["XRPUSDT", "XRP"],
  ];
  const INST = { XAUUSD: "XAUUSDT", BTCUSDT: "BTCUSDT", ETHUSDT: "ETHUSDT", SOLUSDT: "SOLUSDT", BNBUSDT: "BNBUSDT", XRPUSDT: "XRPUSDT" };
  const SYM_OF = { XAUUSDT: "XAUUSD", BTCUSDT: "BTCUSDT", ETHUSDT: "ETHUSDT", SOLUSDT: "SOLUSDT", BNBUSDT: "BNBUSDT", XRPUSDT: "XRPUSDT" };
  const DP = { XAUUSD: 2, BTCUSDT: 1, ETHUSDT: 2, SOLUSDT: 2, BNBUSDT: 2, XRPUSDT: 4 };
  const STALE_MS = 45 * 60 * 1000;

  const state = { snap: null, open: "", q: {} };
  const live = {
    ws: null, mode: "off", attempt: 0, ping: 0, poll: 0, reconnect: 0, watchdog: 0, openTimer: 0,
    lastMsg: 0, basis: 0, basisKnown: false, caliber: "unknown", basisReady: Promise.resolve(),
    spot: null, spotTimer: 0, goldOpen: null, pollFails: 0,
  };

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function fmtPx(sym, n) {
    const x = Number(n);
    if (!Number.isFinite(x) || x <= 0) return "";
    return x.toFixed(DP[sym] == null ? 2 : DP[sym]);
  }
  function fmtSigned(n, digits) {
    const v = Number(Number(n).toFixed(digits));
    if (!Number.isFinite(v)) return "";
    const body = Math.abs(v).toFixed(digits);
    if (v > 0) return "+" + body;
    if (v < 0) return "-" + body;
    return Number(0).toFixed(digits);
  }
  function fmtChg(r) {
    if (!Number.isFinite(r)) return "";
    const pct = r * 100;
    const digits = Math.abs(pct) > 0 && Math.abs(pct) < 1 ? 2 : 1;
    return fmtSigned(pct, digits) + "%";
  }
  function chgClass(r) {
    if (!Number.isFinite(r) || r === 0) return "flat";
    return r > 0 ? "up" : "down";
  }
  function partsMYT(ms) {
    const list = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kuala_Lumpur",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const g = (t) => (list.find((p) => p.type === t) || {}).value || "";
    return g;
  }
  function todayKey() {
    const g = partsMYT(Date.now());
    return g("month") + "-" + g("day");
  }
  function clockOf(alert) {
    const tm = alert.tm || "";
    const bits = tm.split(" ");
    if (bits.length < 2) return tm;
    return bits[0] === todayKey() ? bits[1] : tm;
  }
  function rowOf(sym) {
    return ((state.snap && state.snap.symbols) || []).find((s) => s.sym === sym) || {};
  }
  function trendOf(raw, prefix) {
    const s = raw || "";
    if (s.includes("空")) return { t: prefix + "空", cls: "down" };
    if (s.includes("多")) return { t: prefix + "多", cls: "up" };
    return { t: prefix + "震", cls: "flat" };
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
  function goldMarketOpen(ms) {
    const p = nyParts(ms);
    const wd = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[p.weekday];
    const h = +p.hour;
    if (wd == null) return true;
    if (wd === 5 || (wd === 4 && h >= 17) || (wd === 6 && h < 17)) return false;
    return h !== 17;
  }
  function goldClosedNow() { return !goldMarketOpen(Date.now()); }
  function goldPx(raw) {
    if (!live.basisKnown || live.caliber === "bitget" || !live.basis) return raw;
    return raw - live.basis;
  }
  function showXm() { return live.basisKnown && live.caliber === "xm"; }
  function basisPhrase() {
    if (live.caliber === "bitget") return "Bitget 口径";
    if (!live.basisKnown || live.caliber !== "xm") return "口径未对齐";
    const sub = live.basis || 0;
    const abs = Math.abs(sub);
    const s3 = abs.toFixed(3);
    const text = /0$/.test(s3) ? abs.toFixed(2) : s3;
    if (sub > 0.004) return "≈XM 口径 -" + text;
    if (sub < -0.004) return "≈XM 口径 +" + text;
    return "≈XM 口径 ±0.00";
  }
  function spotLine() {
    const bits = [];
    if (Number.isFinite(live.spot)) bits.push("现货 " + Number(live.spot).toFixed(2));
    bits.push(basisPhrase());
    return bits.join(" · ");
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

  function cleanLine(line) {
    let s = String(line || "");
    s = s.replace(/[，,]?\s*(?:刺破|收回|位移|峰值)\s*[0-9]+(?:\.[0-9]+)?\s*×\s*ATR/g, "");
    s = s.replace(/（[^）\d]*）/g, "");
    s = s.replace(/\([^)\d]*\)/g, "");
    s = s.replace(/（[\s，,、→]*）/g, "");
    s = s.replace(/\([\s,，、→]*\)/g, "");
    s = s.replace(/（\s*[，,、]\s*/g, "（");
    s = s.replace(/[，,、]\s*）/g, "）");
    s = s.replace(/（\s*）/g, "");
    s = s.replace(/CHoCH\s*结构转(空|多)/g, "结构转折 · 转$1");
    s = s.replace(/CHoCH/g, "结构转折");
    s = s.replace(/\bBOS\b/g, "结构突破");
    s = s.replace(/前日高\s*PDH/g, "前日高");
    s = s.replace(/前日低\s*PDL/g, "前日低");
    s = s.replace(/上周高\s*PWH/g, "上周高");
    s = s.replace(/上周低\s*PWL/g, "上周低");
    s = s.replace(/PDH/g, "前日高");
    s = s.replace(/PDL/g, "前日低");
    s = s.replace(/PWH/g, "上周高");
    s = s.replace(/PWL/g, "上周低");
    s = s.replace(/订单块\s*OB\b/g, "订单块");
    s = s.replace(/\bOB\b/g, "订单块");
    s = s.replace(/未回补\s*FVG/g, "未回补失衡");
    s = s.replace(/\bFVG\b/g, "失衡");
    s = s.replace(/\s{2,}/g, " ");
    s = s.replace(/\s+([，。])/g, "$1");
    s = s.replace(/（\s+/g, "（");
    return s.trim();
  }
function cleanedLines(alert) {
  const all = [];
  for (const line of alert.lines || []) {
    const c = cleanLine(line);
    if (!c || all.some((x) => x.c === c)) continue;
    let score = 0;
    if (/结构转|结构转折|结构突破/.test(c)) score += 5;
    if (/扫/.test(c)) score += 4;
    if (/背离/.test(c)) score += 3;
    if (/跌破|突破/.test(c)) score += 2;
    if (/\d/.test(c)) score += 1;
    all.push({ c, score, i: all.length });
  }
  return all.slice().sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 2).sort((a, b) => a.i - b.i).map((x) => x.c);
}
  function alertsOf(sym) {
    return ((state.snap && state.snap.alerts) || []).filter((a) => a.sym === sym).sort((a, b) => b.t - a.t);
  }

  function levelPrice(lv) {
    const p = lv && Number(lv.price);
    return Number.isFinite(p) && p > 0 ? p : 0;
  }
  function nearestLevels(sym, livePx) {
    const row = rowOf(sym);
    const cands = [];
    for (const lv of [row.up, row.down]) {
      const p = levelPrice(lv);
      if (p && !cands.some((c) => c.price === p)) cands.push({ price: p, label: lv.label || "" });
    }
    let res = null, sup = null;
    for (const lv of cands) {
      if (lv.price >= livePx) {
        if (!res || lv.price < res.price) res = lv;
      } else if (!sup || lv.price > sup.price) sup = lv;
    }
    return { res, sup };
  }
  function isNear(sym, livePx, level) {
    if (!(livePx > 0)) return false;
    const delta = Math.abs(level - livePx);
    if (sym === "XAUUSD") return delta <= 5;
    return delta / livePx <= 0.006;
  }
  function fmtDist(sym, livePx, level) {
    if (!(livePx > 0)) return "";
    const delta = level - livePx;
    if (sym === "XAUUSD") return "(" + fmtSigned(delta, Math.abs(delta) >= 10 ? 0 : 1) + "点)";
    const pct = delta / livePx * 100;
    const digits = Math.abs(pct) > 0 && Math.abs(pct) < 1 ? 2 : 1;
    return "(" + fmtSigned(pct, digits) + "%)";
  }
  function prettyLabel(label) {
    return String(label || "")
      .replace(/H4位\((\d+)触\)/g, "H4 · $1触")
      .replace(/日线位\((\d+)触\)/g, "日线 · $1触")
      .replace(/H1位\((\d+)触\)/g, "H1 · $1触")
      .replace(/PDH/g, "前日高")
      .replace(/PDL/g, "前日低")
      .replace(/PWH/g, "上周高")
      .replace(/PWL/g, "上周低");
  }
  function prevDayLine(sym) {
    const row = rowOf(sym);
    const bits = [];
    for (const lv of [row.up, row.down]) {
      const p = levelPrice(lv);
      if (!p || !lv.label) continue;
      if (lv.label.indexOf("PDH") >= 0) bits.push("前日高 " + fmtPx(sym, p));
      else if (lv.label.indexOf("PDL") >= 0) bits.push("前日低 " + fmtPx(sym, p));
    }
    const atr = Number(row.atr);
    if (atr > 0) bits.push("ATR " + fmtPx(sym, atr));
    if (row.pd) bits.push(row.pd);
    return bits.join(" · ") || "—";
  }
  function tvURL(sym) {
    if (sym === "XAUUSD") return "https://www.tradingview.com/chart/?symbol=OANDA:XAUUSD";
    return "https://www.tradingview.com/chart/?symbol=BITGET:" + sym + ".P";
  }
  function quoteOf(sym) {
    if (sym === "XAUUSD" && goldClosedNow()) return { px: rowOf(sym).price, chg: null, closed: true };
    const q = state.q[sym];
    if (q && Number.isFinite(q.px)) return { px: q.px, chg: q.chg, closed: false };
    return { px: rowOf(sym).price, chg: null, closed: false };
  }

  function sideHTML(kind, word) {
    return `<span class="lvl" data-side="${kind}"><span class="k">${word}</span><span class="n">—</span><span class="d"></span></span>`;
  }
  function factHTML(key, title) {
    return `<div><dt>${title}</dt><dd data-fact="${key}-px">—</dd><dd class="sub" data-fact="${key}-sub"></dd></div>`;
  }
  function planItem(key, label, extra) {
    const hint = extra ? `<span class="hint">${extra}</span>` : "";
    return `<div class="plan-item"><div class="k">${label}${hint}</div><div class="v" data-plan="${key}"></div></div>`;
  }
  function planHTML() {
    return `<section class="plan" aria-label="做单思路">
      <h2>做单思路</h2>
      <div class="plan-sec">
        <h3>背景判断</h3>
        <p class="ctx" data-plan="context"></p>
      </div>
      <div class="plan-sec">
        <h3 data-plan="title">主计划</h3>
        ${planItem("zone", "关注区间")}
        <div class="plan-item"><div class="k">确认触发<span class="hint">满足其一再进</span></div><ol data-plan="triggers"></ol></div>
        ${planItem("stop", "止损与失效")}
        <div class="plan-item"><div class="k">分批止盈</div><div class="v tp" data-plan="tp1"></div><div class="v tp" data-plan="tp2"></div><span class="rr-bad" data-plan="warn" hidden></span></div>
        <p class="risk" data-plan="risk"></p>
      </div>
      <div class="plan-sec">
        <h3>备选剧本</h3>
        ${planItem("b1", "若突破失效位")}
        ${planItem("b2", "若未给反抽直接破位")}
      </div>
      <p class="plan-note">规则推演参考，需结合 K 线确认</p>
    </section>`;
  }
  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }
  function latestAlert(sym) {
    const cut = Date.now() - 24 * 60 * 60 * 1000;
    const a = alertsOf(sym).find((x) => x.t >= cut);
    if (!a || !(a.dir > 0 || a.dir < 0)) return null;
    return { dir: a.dir, tm: a.tm || clockOf(a) };
  }
  function paintTriggers(ol, items) {
    if (!ol) return;
    const next = (items || []).join("\n");
    if (ol.dataset.v === next) return;
    ol.dataset.v = next;
    ol.replaceChildren.apply(ol, (items || []).map((t) => {
      const li = document.createElement("li");
      li.textContent = t;
      return li;
    }));
  }
  function paintPlan(rowEl, sym, q) {
    if (typeof MWPlan === "undefined") return;
    const row = rowOf(sym);
    const plan = MWPlan.build({
      sym: sym, d1: row.d1, h4: row.h4, price: Number(q.px), atr: Number(row.atr),
      up: row.up, down: row.down, pd: row.pd, pdPct: row.pdPct, alert: latestAlert(sym), closed: !!q.closed,
    });
    const hint = rowEl.querySelector("[data-hint]");
    if (hint) {
      const cls = "line3 " + plan.tone;
      if (hint.className !== cls) hint.className = cls;
      setText(hint, plan.hint);
    }
    const title = rowEl.querySelector('[data-plan="title"]');
    if (title) {
      const cls = plan.planTitle.indexOf("顺势") >= 0 ? "bias-" + plan.dirTone : "";
      if (title.className !== cls) title.className = cls;
      setText(title, plan.planTitle);
    }
    setText(rowEl.querySelector('[data-plan="context"]'), plan.context);
    setText(rowEl.querySelector('[data-plan="zone"]'), plan.zone);
    paintTriggers(rowEl.querySelector('[data-plan="triggers"]'), plan.triggers);
    setText(rowEl.querySelector('[data-plan="stop"]'), plan.stop);
    setText(rowEl.querySelector('[data-plan="tp1"]'), plan.tp1);
    setText(rowEl.querySelector('[data-plan="tp2"]'), plan.tp2);
    setText(rowEl.querySelector('[data-plan="risk"]'), plan.risk);
    setText(rowEl.querySelector('[data-plan="b1"]'), plan.b1);
    setText(rowEl.querySelector('[data-plan="b2"]'), plan.b2);
    const warn = rowEl.querySelector('[data-plan="warn"]');
    if (warn) {
      warn.hidden = !plan.warn;
      setText(warn, plan.warn);
    }
  }
  function notesHTML(sym) {
    const list = alertsOf(sym).slice(0, 3);
    if (!list.length) return '<div class="notes"><p class="quiet">最近没有提醒</p></div>';
    const body = list.map((a) => {
      const bias = a.dir < 0 ? "偏空" : "偏多";
      const cls = a.dir < 0 ? "down" : "up";
      const lines = cleanedLines(a).map((l) => `<p>${esc(l)}</p>`).join("");
      return `<div class="note"><div class="note-top"><span>${esc(a.tm || clockOf(a))}</span><span class="${cls}">${bias}</span></div>${lines}</div>`;
    }).join("");
    return `<div class="notes"><h2>提醒</h2>${body}</div>`;
  }
  function renderRows() {
    const host = $("rows");
    if (!host) return;
    host.innerHTML = ORDER.map(([sym, name]) => {
      const row = rowOf(sym);
      const d1 = trendOf(row.d1, "日");
      const h4 = trendOf(row.h4, "4H");
      const open = state.open === sym;
      const xm = sym === "XAUUSD" ? `<span class="xm"${showXm() ? "" : " hidden"}>≈XM</span>` : "";
      const spot = sym === "XAUUSD" ? `<p class="spot" id="gold-spot">${esc(spotLine())}</p>` : "";
      return `<article class="row${open ? " open" : ""}" data-sym="${sym}">
        <button type="button" class="row-main" aria-expanded="${open ? "true" : "false"}" aria-controls="d-${sym}">
          <span class="line1">
            <span class="left">
              <span class="name">${name}</span>${xm}
              <span class="trend"><span class="t ${d1.cls}">${d1.t}</span><span class="sep">·</span><span class="t ${h4.cls}">${h4.t}</span></span>
              <span class="chev" aria-hidden="true"></span>
            </span>
            <span class="right"><span class="price">—</span><span class="chg flat">—</span></span>
          </span>
          <span class="line2">${sideHTML("up", "阻")}<span class="sep">·</span>${sideHTML("dn", "支")}</span>
          <span class="line3" data-hint></span>
        </button>
        <div class="drawer" id="d-${sym}" ${open ? "" : "inert"} aria-hidden="${open ? "false" : "true"}">
          <div class="drawer-in">
            ${planHTML()}
            <dl class="facts">
              ${factHTML("res", "阻力")}
              ${factHTML("sup", "支撑")}
              <div class="wide"><dt>前日 / ATR</dt><dd>${esc(prevDayLine(sym))}</dd></div>
            </dl>
            ${spot}
            ${notesHTML(sym)}
            <a class="tv" href="${tvURL(sym)}" target="_blank" rel="noopener">打开 TradingView</a>
          </div>
        </div>
      </article>`;
    }).join("");
    for (const [sym] of ORDER) paintQuote(sym, false);
  }
  function paintSide(el, sym, lv, livePx) {
    if (!el) return;
    const n = el.querySelector(".n");
    const d = el.querySelector(".d");
    if (!lv || !(livePx > 0)) {
      el.classList.remove("near");
      if (n) n.textContent = "—";
      if (d) d.textContent = "";
      return;
    }
    el.classList.toggle("near", isNear(sym, livePx, lv.price));
    if (n) n.textContent = fmtPx(sym, lv.price);
    if (d) d.textContent = fmtDist(sym, livePx, lv.price);
  }
  function paintFact(root, key, sym, lv, livePx) {
    const px = root.querySelector('[data-fact="' + key + '-px"]');
    const sub = root.querySelector('[data-fact="' + key + '-sub"]');
    if (!px) return;
    if (!lv || !(livePx > 0)) {
      px.textContent = "—";
      if (sub) sub.textContent = "";
      return;
    }
    const dist = fmtDist(sym, livePx, lv.price);
    px.textContent = fmtPx(sym, lv.price) + (dist ? " " + dist : "");
    if (sub) sub.textContent = prettyLabel(lv.label);
  }
  function paintQuote(sym, flash) {
    const rowEl = document.querySelector('#rows .row[data-sym="' + sym + '"]');
    if (!rowEl) return;
    const q = quoteOf(sym);
    const px = fmtPx(sym, q.px);
    const priceEl = rowEl.querySelector(".price");
    if (priceEl) {
      const next = px || "—";
      if (priceEl.textContent !== next) {
        priceEl.textContent = next;
        if (flash && px) {
          priceEl.classList.remove("tick");
          void priceEl.offsetWidth;
          priceEl.classList.add("tick");
        }
      }
    }
    const chgEl = rowEl.querySelector(".chg");
    if (chgEl) {
      if (q.closed) {
        chgEl.textContent = "休市";
        chgEl.className = "chg flat";
      } else {
        const t = fmtChg(q.chg);
        chgEl.textContent = t || "—";
        chgEl.className = "chg " + (t ? chgClass(q.chg) : "flat");
      }
    }
    const livePx = Number(q.px);
    const sides = livePx > 0 ? nearestLevels(sym, livePx) : { res: null, sup: null };
    paintSide(rowEl.querySelector('[data-side="up"]'), sym, sides.res, livePx);
    paintSide(rowEl.querySelector('[data-side="dn"]'), sym, sides.sup, livePx);
    paintFact(rowEl, "res", sym, sides.res, livePx);
    paintFact(rowEl, "sup", sym, sides.sup, livePx);
    paintPlan(rowEl, sym, q);
  }
  function paintGoldBits() {
    const rowEl = document.querySelector('#rows .row[data-sym="XAUUSD"]');
    if (rowEl) {
      const badge = rowEl.querySelector(".xm");
      if (badge) badge.hidden = !showXm();
    }
    const spot = $("gold-spot");
    if (spot) spot.textContent = spotLine();
    paintQuote("XAUUSD", false);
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
  async function inferBasis() {
    const row = rowOf("XAUUSD");
    const xm = Number(row.price);
    const age = state.snap && state.snap.generatedMs ? Date.now() - state.snap.generatedMs : Infinity;
    if (!(xm > 0) || age > 20 * 60 * 1000 || live.basisKnown) return;
    const bars = parseCandles(await getJSON(candlesURL("XAUUSDT", "15m", 3), 8000));
    if (!bars.length || live.basisKnown) return;
    const diff = bars[bars.length - 1].close - xm;
    if (!Number.isFinite(diff) || Math.abs(diff) > 8) return;
    live.basis = diff;
    live.basisKnown = true;
    live.caliber = "xm";
    paintGoldBits();
    refreshTickers();
  }
  function readChg(row, raw) {
    const c = Number(row && row.change24h);
    if (Number.isFinite(c)) return c;
    const o = Number(row && row.open24h);
    if (Number.isFinite(o) && o !== 0 && Number.isFinite(raw)) return (raw - o) / o;
    return null;
  }
  function applyTicker(sym, raw, ts, chg) {
    if (!sym || !Number.isFinite(raw)) return;
    if (sym === "XAUUSD") {
      if (goldClosedNow() || !live.basisKnown) return;
      raw = goldPx(raw);
    }
    const prev = state.q[sym];
    const nextChg = Number.isFinite(chg) ? chg : (prev ? prev.chg : null);
    const changed = !!(prev && prev.px !== raw);
    state.q[sym] = { px: raw, chg: nextChg, ts: ts || Date.now() };
    paintQuote(sym, changed);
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
      applyTicker(sym, px, +row.ts || Date.now(), readChg(row, px));
      n += 1;
    }
    return n > 0;
  }
  async function pullSpot() {
    const j = await getJSON("https://api.gold-api.com/price/XAU", 8000);
    if (!j || !Number.isFinite(+j.price)) return;
    live.spot = +j.price;
    const spot = $("gold-spot");
    if (spot) spot.textContent = spotLine();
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
    const ok = await refreshTickers();
    if (ok) {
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
      try { ws.send(JSON.stringify({ op: "subscribe", args: tickers })); } catch (e) {}
      live.ping = setInterval(() => { if (ws.readyState === 1) { try { ws.send("ping"); } catch (err) {} } }, 25000);
      live.watchdog = setInterval(() => {
        if (live.ws !== ws || ws.readyState !== 1) return;
        if (live.lastMsg && Date.now() - live.lastMsg > 40000) { try { ws.close(); } catch (err) {} }
      }, 10000);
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
      if (msg.arg && msg.arg.channel === "ticker") {
        const row = Array.isArray(msg.data) ? msg.data[0] : null;
        if (!row) return;
        const raw = +row.lastPr;
        applyTicker(SYM_OF[msg.arg.instId], raw, +row.ts || Date.now(), readChg(row, raw));
      }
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
    live.basisReady.then(() => { paintGoldBits(); refreshTickers(); });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      refreshTickers();
      pullSpot();
      const ws = live.ws;
      if (!ws || ws.readyState !== 1) {
        live.attempt = 0;
        if (live.reconnect) { clearTimeout(live.reconnect); live.reconnect = 0; }
        connectFeed();
      }
    });
  }
  function syncGoldSession() {
    const open = goldMarketOpen(Date.now());
    paintGoldBits();
    if (live.goldOpen === null) { live.goldOpen = open; return; }
    if (open === live.goldOpen) return;
    live.goldOpen = open;
    if (open) refreshTickers();
  }
  function renderClock() {
    const snap = state.snap;
    if (!snap || !snap.generatedMs) return;
    const stamp = snap.generated || (partsMYT(snap.generatedMs)("month") + "-" + partsMYT(snap.generatedMs)("day"));
    $("updated").textContent = "快照 " + stamp;
    $("stale").hidden = !(Date.now() - snap.generatedMs > STALE_MS);
    syncGoldSession();
  }

  async function loadSnap() {
    const v = Math.floor(Date.now() / 60000);
    const r = await fetch("data/market_watch_dashboard.json?v=" + v, { cache: "no-store" });
    if (!r.ok) throw new Error("snapshot");
    return r.json();
  }

  async function main() {
    const host = $("rows");
    host.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".row-main");
      if (!btn) return;
      const sym = btn.closest(".row").dataset.sym;
      state.open = state.open === sym ? "" : sym;
      renderRows();
      if (state.open) {
        const row = document.querySelector('#rows .row[data-sym="' + state.open + '"]');
        if (row) {
          const top = row.getBoundingClientRect().top;
          if (top < 8 || top > window.innerHeight * 0.4) row.scrollIntoView({ block: "start", behavior: "smooth" });
        }
      }
    });
    try {
      state.snap = await loadSnap();
    } catch (e) {
      $("updated").textContent = "还没有读到数据";
      return;
    }
    readBasis(state.snap);
    renderClock();
    renderRows();
    bootFeed();
    setInterval(renderClock, 30000);
    setInterval(async () => {
      try {
        const snap = await loadSnap();
        state.snap = snap;
        readBasis(snap);
        renderClock();
        renderRows();
      } catch (e) {}
    }, 180000);
  }
  main();
})();
