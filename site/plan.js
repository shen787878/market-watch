/* 做单思路：只根据日线/4H、现价、up 阻力、down 支撑和 ATR 做规则推演。
   不预测、不编关键位。离入场位超过 0.5×ATR，或盈亏比低于 1.5，就明确观望。 */
var MWPlan = (function () {
  var DP = { XAUUSD: 2, BTCUSDT: 1, ETHUSDT: 2, SOLUSDT: 2, BNBUSDT: 2, XRPUSDT: 4 };
  var MIN_RR = 1.5;
  var BAND = 0.5;

  function sideOf(raw) {
    var s = String(raw || "");
    if (s.indexOf("空") >= 0) return "short";
    if (s.indexOf("多") >= 0) return "long";
    return "flat";
  }
  function biasOf(d1, h4) {
    var a = sideOf(d1);
    var b = sideOf(h4);
    if (a === "short" && b === "short") return "short";
    if (a === "long" && b === "long") return "long";
    return "mixed";
  }
  function planLabel(label) {
    var s = String(label || "").trim();
    if (!s) return "";
    s = s.replace(/日线位\((\d+)触\)/g, "日线位 $1触");
    s = s.replace(/H4位\((\d+)触\)/g, "H4位 $1触");
    s = s.replace(/H1位\((\d+)触\)/g, "H1位 $1触");
    s = s.replace(/^前日高\s*/g, "").replace(/^前日低\s*/g, "");
    s = s.replace(/^上周高\s*/g, "").replace(/^上周低\s*/g, "");
    return s.trim();
  }
  function asLevel(lv) {
    if (!lv) return null;
    var p = Number(lv.price);
    if (!isFinite(p) || p <= 0) return null;
    return { price: p, label: planLabel(lv.label) };
  }
  function fmtPx(sym, n) {
    var dp = DP[sym] == null ? 2 : DP[sym];
    var s = Number(n).toFixed(dp);
    if (s.indexOf(".") < 0) return s;
    return s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  }
  function fmtMove(sym, delta, ref) {
    var a = Math.abs(delta);
    if (sym === "XAUUSD") {
      var digits = a >= 100 ? 0 : 1;
      return "约 " + a.toFixed(digits) + " 点";
    }
    var pct = ref > 0 ? a / ref * 100 : NaN;
    if (!isFinite(pct)) return "";
    return "约 " + pct.toFixed(pct < 1 ? 2 : 1) + "%";
  }
  function fmtR(r) {
    var digits = r < 0.1 ? 2 : 1;
    var s = r.toFixed(digits);
    if (r < MIN_RR && Number(s) >= MIN_RR) s = (Math.floor(r * 10) / 10).toFixed(1);
    return s + "R";
  }
  function dirLine(bias) {
    if (bias === "short") return "顺势偏空（日空 · 4H空）";
    if (bias === "long") return "顺势偏多（日多 · 4H多）";
    return "方向分歧 · 轻仓观察";
  }
  function dirTone(bias) {
    if (bias === "short") return "short";
    if (bias === "long") return "long";
    return "mixed";
  }
  function pack(o) {
    return {
      hint: o.hint,
      tone: o.tone,
      dir: o.dir,
      dirTone: o.dirTone,
      entry: o.entry,
      rule: o.rule || "",
      inv: o.inv,
      target: o.target,
      warn: o.warn || "",
      context: o.context || "",
      planTitle: o.planTitle || "主计划 · 观望说明",
      zone: o.zone || "—",
      triggers: o.triggers || [],
      stop: o.stop || "—",
      tp1: o.tp1 || "—",
      tp2: o.tp2 || "—",
      risk: o.risk || "—",
      b1: o.b1 || "—",
      b2: o.b2 || "—",
    };
  }
  function zonePhrase(pd, pdPct) {
    var s = String(pd || "").trim();
    if (!s && (pdPct || pdPct === 0)) {
      var n = Number(pdPct);
      if (isFinite(n)) {
        if (n > 100) s = "已涨出 H4 区间上沿";
        else if (n < 0) s = "已跌出 H4 区间下沿";
        else s = (n >= 50 ? "溢价 " : "折价 ") + Math.round(n) + "%";
      }
    }
    if (!s) return "";
    if (s.indexOf("已涨出") >= 0 || s.indexOf("已跌出") >= 0) return s;
    return "处在 H4 " + s;
  }
  function alertNote(bias, alert) {
    if (!alert || !(Number(alert.dir) > 0 || Number(alert.dir) < 0)) return "近 24 小时没有方向性提醒。";
    var bull = Number(alert.dir) > 0;
    var when = alert.tm ? String(alert.tm) + " " : "";
    if (bias === "short" && bull) return "近期短线偏多反抽，切忌提前摸顶，必须等受阻确认。";
    if (bias === "long" && !bull) return "近期短线偏空回撤，切忌提前抄底，必须等企稳确认。";
    if (bias === "short" || bias === "long") return "近端 " + when + "提醒" + (bull ? "偏多" : "偏空") + "，与日线 4H 同向。";
    return "近端 " + when + "提醒" + (bull ? "偏多" : "偏空") + "，大级别还没共振。";
  }
  function distPhrase(sym, px, res, sup) {
    var best = null;
    function consider(lv, name) {
      if (!lv) return;
      var d = Math.abs(px - lv.price);
      if (!best || d < best.d) best = { price: lv.price, name: name, d: d };
    }
    consider(res, "阻力");
    consider(sup, "支撑");
    if (!best) return "";
    var p = fmtPx(sym, best.price);
    var move = fmtMove(sym, best.d, px);
    if (/约 0(?:\.0+)?(?:%| 点)/.test(move)) return "现价就在" + best.name + " " + p;
    if (best.name === "阻力" && px > best.price) return "现价已站上阻力 " + p + " " + move;
    if (best.name === "支撑" && px < best.price) return "现价已跌破支撑 " + p + " " + move;
    return "现价距" + best.name + " " + p + " " + move;
  }
  function contextText(input, bias, px, res, sup) {
    var head = bias === "short" ? "日线与 4H 同向偏空" : bias === "long" ? "日线与 4H 同向偏多" : "日线与 4H 方向分歧";
    var parts = [head];
    var z = zonePhrase(input && input.pd, input && input.pdPct);
    if (z) parts.push(z);
    if (px > 0) {
      var d = distPhrase(input.sym, px, res, sup);
      if (d) parts.push(d);
    }
    return parts.join("，") + "。" + alertNote(bias, input && input.alert);
  }
  function zoneBand(sym, bias, entryLv, atr) {
    var w = 0.2 * atr;
    var lo = bias === "short" ? entryLv.price - w : entryLv.price;
    var hi = bias === "short" ? entryLv.price : entryLv.price + w;
    var body = fmtPx(sym, lo) + "–" + fmtPx(sym, hi);
    return entryLv.label ? body + "（" + entryLv.label + "）" : body;
  }
  function triggersOf(bias, entryPx) {
    var turn = bias === "short" ? "结构转弱" : "结构转强";
    return [
      "① 15m 或 1H 刺破 " + entryPx + " 后实体收回",
      "② 15m 出现放量反转 K 线，或" + turn,
      "③ 不挂盲单，没出确认就空仓等",
    ];
  }
  function stopLine(bias, inv) {
    var rule = bias === "short"
      ? "1H 实体站稳该位即失效，不扛单、不上移止损。"
      : "1H 实体跌破该位即失效，不扛单、不上移止损。";
    return inv + "。" + rule;
  }
  function riskLine(sym, band, entryPrice) {
    if (!(band > 0) || !(entryPrice > 0)) return "—";
    if (sym === "XAUUSD") {
      var pts = band >= 100 ? band.toFixed(0) : band.toFixed(1);
      return "风险速算：止损约 " + pts + " 点 → 每 0.01 手约亏 " + pts + "U（按单笔 2% 风险控制手数）";
    }
    var pct = band / entryPrice * 100;
    if (!(pct > 0)) return "—";
    var pctText = pct.toFixed(pct < 1 ? 2 : 1);
    var mult = 2 / pct;
    var multText = mult >= 10 ? mult.toFixed(0) : mult.toFixed(1);
    return "风险速算：止损约 " + pctText + "% → 单笔 2% 风险对应名义仓位约 " + multText + "× 本金";
  }
  function bookEnds(bias, entryPx, invPx, otherLv, otherPx) {
    if (bias === "short") {
      return {
        b1: "若 1H 站稳 " + invPx + " 上方，放弃做空；等回踩 " + entryPx + " 不破再看短多，或观望",
        b2: otherLv
          ? "不追空，等跌破 " + otherPx + " 后反抽受阻再顺势跟进"
          : "不追空。对侧没有明确支撑，破位后等反抽受阻再跟，不编价位",
      };
    }
    return {
      b1: "若 1H 跌破 " + invPx + " 下方，放弃做多；等反抽 " + entryPx + " 不破再看短空，或观望",
      b2: otherLv
        ? "不追多，等突破 " + otherPx + " 后回踩企稳再顺势跟进"
        : "不追多。对侧没有明确阻力，破位后等回踩企稳再跟，不编价位",
    };
  }
  function closedPlan(input) {
    return pack({
      hint: "休市 · 等开盘后再看",
      tone: "closed",
      dir: "暂观望",
      dirTone: "flat",
      entry: "休市 · 等开盘后再看",
      rule: "开盘后再看关键位和 K 线，不提前挂单",
      inv: "—",
      target: "—",
      context: "黄金休市。开盘前不看关键位，也不提前挂单。",
      zone: "休市 · 等开盘后再看",
      triggers: ["① 等开盘后再用 15m 或 1H 确认", "② 开盘前不挂盲单"],
      b1: "开盘后再定失效位。",
      b2: "开盘后再看有没有直接破位。",
    });
  }
  function noPricePlan(input, bias) {
    return pack({
      hint: "价格未更新 · 先观望",
      tone: "miss",
      dir: bias === "mixed" ? "暂观望" : dirLine(bias),
      dirTone: "flat",
      entry: "价格未更新 · 先观望",
      rule: "没有现价，距离和盈亏比先不算",
      inv: "—",
      target: "—",
      context: contextText(input, bias, 0, null, null),
      zone: "价格未更新 · 先观望",
      triggers: ["① 等现价出来再量距离", "② 不挂盲单"],
      b1: "没有现价，先不写失效。",
      b2: "没有现价，先不写破位跟进。",
    });
  }
  function noAtrPlan(input, bias, px, res, sup, entryLv) {
    return pack({
      hint: "缺波动参考 · 先观望",
      tone: "miss",
      dir: dirLine(bias),
      dirTone: dirTone(bias),
      entry: entryLv ? entryText(input.sym, entryLv) : "缺波动参考 · 先观望",
      rule: "缺少 ATR，近不近、盈亏比都先不算",
      inv: "—",
      target: "—",
      context: contextText(input, bias, px, res, sup) + "缺少 ATR，区间和止损先不算。",
      zone: "缺少 ATR，先不画区间",
      triggers: ["① 波动尺度回来后再写计划", "② 不挂盲单"],
      b1: "没有 ATR，先不设失效位。",
      b2: "没有 ATR，先不写破位跟进。",
    });
  }
  function missingPlan(input, bias, px, res, sup) {
    return pack({
      hint: "缺明确阻力/支撑 · 先观望",
      tone: "miss",
      dir: dirLine(bias),
      dirTone: dirTone(bias),
      entry: "缺明确阻力/支撑 · 先观望",
      rule: "这一侧没有明确关键位，先观望，不编价位",
      inv: "—",
      target: "—",
      context: contextText(input, bias, px, res, sup),
      zone: "缺明确阻力/支撑 · 先观望",
      triggers: ["① 这一侧没有明确关键位，先不进", "② 不编一个价位", "③ 不挂盲单"],
      b1: "没有入场位，先不写失效。",
      b2: "没有入场位，先不写破位跟进。",
    });
  }
  function entryText(sym, lv) {
    var px = fmtPx(sym, lv.price);
    return lv.label ? px + " 附近（" + lv.label + "）" : px + " 附近";
  }
  function levelBit(word, sym, lv) {
    if (!lv) return "";
    var px = fmtPx(sym, lv.price);
    return lv.label ? word + " " + px + "（" + lv.label + "）" : word + " " + px;
  }
  function mixedPlan(input, px, res, sup) {
    var bits = [levelBit("阻力", input.sym, res), levelBit("支撑", input.sym, sup)].filter(Boolean);
    return pack({
      hint: "方向分歧 · 等边沿关键位出结构",
      tone: "mixed",
      dir: "方向分歧 · 轻仓观察",
      dirTone: "mixed",
      entry: bits.length ? bits.join(" · ") : "缺明确阻力/支撑 · 先观望",
      rule: "等边沿关键位出结构再看，不在中间猜方向，不挂盲单",
      inv: "方向未共振，暂不设失效位",
      target: "先观望，不算盈亏比",
      context: contextText(input, "mixed", px, res, sup),
      zone: bits.length ? bits.join(" · ") : "缺明确阻力/支撑 · 先观望",
      triggers: ["① 价格到区间边沿后再看结构", "② 日线与 4H 同向之后才写顺势计划", "③ 不挂盲单，没共振就空仓"],
      stop: "方向未共振，暂不设失效位",
      tp2: "先观望，不算盈亏比",
      risk: "方向未定，先不算仓位",
      b1: "等日线与 4H 同向后，再定失效位。",
      b2: "等方向一致后，再决定跟不跟破位。",
    });
  }
  function hintFor(bias, state, entryPx, otherPx) {
    if (state.counter) {
      return bias === "short"
        ? "靠近支撑 " + otherPx + " · 别追空，看跌破回抽或企稳"
        : "靠近阻力 " + otherPx + " · 别追多，看突破回踩或受阻";
    }
    if (state.pierced && state.rrBad) {
      return bias === "short"
        ? "盈亏比不足 · 已过阻力 " + entryPx + "，先观望"
        : "盈亏比不足 · 已破支撑 " + entryPx + "，先观望";
    }
    if (state.nearEntry && state.rrBad) {
      return bias === "short"
        ? "盈亏比不足 · 临近阻力 " + entryPx + "，先观望"
        : "盈亏比不足 · 临近支撑 " + entryPx + "，先观望";
    }
    if (state.pierced) {
      return bias === "short"
        ? "已刺破阻力 " + entryPx + " · 等收回受阻再空"
        : "已跌破支撑 " + entryPx + " · 等收回企稳再多";
    }
    if (state.nearEntry) {
      return bias === "short"
        ? "关注做空 · 临近阻力 " + entryPx + "，等受阻确认"
        : "关注做多 · 临近支撑 " + entryPx + "，等企稳确认";
    }
    if (state.rrBad) return bias === "short" ? "偏空观望 · 盈亏比不足" : "偏多观望 · 盈亏比不足";
    return bias === "short"
      ? "偏空观望 · 等反抽 " + entryPx + " 附近再看"
      : "偏多观望 · 等回踩 " + entryPx + " 附近再看";
  }
  function ruleFor(bias, state, otherPx) {
    if (state.counter) {
      if (bias === "short") {
        return state.rrBad
          ? "现价靠近支撑 " + otherPx + "，别追空。盈亏比不足 1.5，建议观望，不挂盲单"
          : "现价靠近支撑 " + otherPx + "，别追空。跌破后等回抽受阻，企稳则观望，不挂盲单";
      }
      return state.rrBad
        ? "现价靠近阻力 " + otherPx + "，别追多。盈亏比不足 1.5，建议观望，不挂盲单"
        : "现价靠近阻力 " + otherPx + "，别追多。突破后等回踩企稳，受阻则观望，不挂盲单";
    }
    if (state.rrBad) {
      if (state.pierced) {
        return bias === "short"
          ? "已刺破阻力，而且空间不足 1.5R，建议观望，不挂盲单"
          : "已跌破支撑，而且空间不足 1.5R，建议观望，不挂盲单";
      }
      if (state.nearEntry) return "空间不足 1.5R，建议观望，不挂盲单";
      if (state.broken) {
        return bias === "short"
          ? "已突破阻力，且盈亏比不足 1.5，建议观望，不追空"
          : "已跌破支撑，且盈亏比不足 1.5，建议观望，不追多";
      }
      return "即便回到入场位，盈亏比仍不足 1.5，建议观望，不挂盲单";
    }
    if (state.pierced) {
      return bias === "short"
        ? "已刺破阻力，等 15m/1H 收回受阻或结构转弱再进，不挂盲单"
        : "已跌破支撑，等 15m/1H 收回企稳或结构转强再进，不挂盲单";
    }
    if (state.broken) {
      return bias === "short"
        ? "已突破阻力，等回抽到此并 15m/1H 收盘受阻再进，不追空"
        : "已跌破支撑，等收回此附近并 15m/1H 收盘企稳再进，不追多";
    }
    if (state.nearEntry) {
      return bias === "short"
        ? "等 15m/1H 收盘受阻或结构转弱再进，不挂盲单"
        : "等 15m/1H 收盘企稳或结构转强再进，不挂盲单";
    }
    return bias === "short"
      ? "等反抽到此附近，15m/1H 收盘受阻或结构转弱再进，不挂盲单"
      : "等回踩到此附近，15m/1H 收盘企稳或结构转强再进，不挂盲单";
  }
  function tradePlan(input, bias, px, atr, entryLv, otherLv) {
    var sym = input.sym;
    var band = BAND * atr;
    var dEntry = Math.abs(px - entryLv.price);
    var dOther = otherLv ? Math.abs(px - otherLv.price) : Infinity;
    var nearEntry = dEntry <= band;
    var nearOther = !!otherLv && dOther <= band;
    var reward = 0;
    if (otherLv) {
      reward = bias === "short" ? entryLv.price - otherLv.price : otherLv.price - entryLv.price;
      if (!(reward > 0)) reward = 0;
    }
    var rr = reward > 0 ? reward / band : NaN;
    var state = {
      nearEntry: nearEntry,
      counter: nearOther && (!nearEntry || dOther <= dEntry),
      pierced: nearEntry && (bias === "short" ? px > entryLv.price : px < entryLv.price),
      broken: bias === "short" ? px > entryLv.price + band : px < entryLv.price - band,
      rrBad: reward > 0 && rr < MIN_RR,
    };
    var entryPx = fmtPx(sym, entryLv.price);
    var otherPx = otherLv ? fmtPx(sym, otherLv.price) : "";
    var invPx = bias === "short" ? entryLv.price + band : entryLv.price - band;
    var riskMove = fmtMove(sym, band, entryLv.price);
    var inv = bias === "short"
      ? "站稳 " + fmtPx(sym, invPx) + " 上方失效（" + riskMove + "）"
      : "跌破 " + fmtPx(sym, invPx) + " 下方失效（" + riskMove + "）";
    var target = "对侧暂无明确关键位，按 1.5R–2R 分批";
    var warn = "";
    if (reward > 0) {
      var move = fmtMove(sym, reward, entryLv.price);
      var rText = fmtR(rr);
      target = otherLv.label
        ? "看 " + otherPx + "（" + otherLv.label + "，" + move + " · 约 " + rText + "）"
        : "看 " + otherPx + "（" + move + " · 约 " + rText + "）";
      if (state.rrBad) warn = "盈亏比不足 1.5R，空间太窄建议放弃本单";
    }
    var tp1Dist = MIN_RR * band;
    var rawTp1 = bias === "short" ? entryLv.price - tp1Dist : entryLv.price + tp1Dist;
    var capped = reward > 0 && reward < tp1Dist;
    var tp1Px = capped ? otherLv.price : rawTp1;
    var tp1Move = fmtMove(sym, capped ? reward : tp1Dist, entryLv.price);
    var tp1 = capped
      ? "TP1 " + fmtPx(sym, tp1Px) + "（对侧更近，到不了 1.5R，" + tp1Move + "）。到这里先平一半锁利润，余仓止损移至入场价 " + entryPx + " 保本。"
      : "TP1 " + fmtPx(sym, tp1Px) + "（1.5R，" + tp1Move + "）。到 TP1 先平一半锁利润，余仓止损移至入场价 " + entryPx + " 保本。";
    var tp2;
    if (reward > 0) {
      tp2 = "TP2 " + target.replace(/^看 /, "");
    } else {
      var tp2Px = bias === "short" ? entryLv.price - 2.5 * band : entryLv.price + 2.5 * band;
      tp2 = "TP2 " + fmtPx(sym, tp2Px) + "（2.5R，" + fmtMove(sym, 2.5 * band, entryLv.price) + "）。对侧暂无明确关键位，按 2.5R 分批。";
    }
    var ends = bookEnds(bias, entryPx, fmtPx(sym, invPx), reward > 0 ? otherLv : null, otherPx);
    return pack({
      hint: hintFor(bias, state, entryPx, otherPx),
      tone: state.counter || state.rrBad || state.pierced ? "caution" : state.nearEntry ? "hot" : "wait",
      dir: dirLine(bias),
      dirTone: dirTone(bias),
      entry: entryText(sym, entryLv),
      rule: ruleFor(bias, state, otherPx),
      inv: inv,
      target: target,
      warn: warn,
      context: contextText(input, bias, px, bias === "short" ? entryLv : otherLv, bias === "short" ? otherLv : entryLv),
      planTitle: state.rrBad ? "主计划 · 观望说明" : "主计划 · 顺势剧本",
      zone: zoneBand(sym, bias, entryLv, atr),
      triggers: triggersOf(bias, entryPx),
      stop: stopLine(bias, inv),
      tp1: tp1,
      tp2: tp2,
      risk: riskLine(sym, band, entryLv.price),
      b1: ends.b1,
      b2: ends.b2,
    });
  }

  function build(input) {
    input = input || {};
    var bias = biasOf(input.d1, input.h4);
    if (input.closed) return closedPlan(input);
    var px = Number(input.price);
    if (!(px > 0)) return noPricePlan(input, bias);
    var res = asLevel(input.up);
    var sup = asLevel(input.down);
    var atr = Number(input.atr);
    if (!(atr > 0)) return noAtrPlan(input, bias, px, res, sup, bias === "long" ? sup : res);
    if (bias === "mixed") return mixedPlan(input, px, res, sup);
    var entryLv = bias === "short" ? res : sup;
    var otherLv = bias === "short" ? sup : res;
    if (!entryLv) return missingPlan(input, bias, px, res, sup);
    return tradePlan(input, bias, px, atr, entryLv, otherLv);
  }

  return { build: build };
})();
