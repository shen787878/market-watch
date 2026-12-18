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
    };
  }
  function closedPlan() {
    return pack({
      hint: "休市 · 等开盘后再看",
      tone: "closed",
      dir: "暂观望",
      dirTone: "flat",
      entry: "休市 · 等开盘后再看",
      rule: "开盘后再看关键位和 K 线，不提前挂单",
      inv: "—",
      target: "—",
    });
  }
  function noPricePlan(bias) {
    return pack({
      hint: "价格未更新 · 先观望",
      tone: "miss",
      dir: bias === "mixed" ? "暂观望" : dirLine(bias),
      dirTone: "flat",
      entry: "价格未更新 · 先观望",
      rule: "没有现价，距离和盈亏比先不算",
      inv: "—",
      target: "—",
    });
  }
  function noAtrPlan(sym, bias, entryLv) {
    return pack({
      hint: "缺波动参考 · 先观望",
      tone: "miss",
      dir: dirLine(bias),
      dirTone: dirTone(bias),
      entry: entryLv ? entryText(sym, entryLv) : "缺波动参考 · 先观望",
      rule: "缺少 ATR，近不近、盈亏比都先不算",
      inv: "—",
      target: "—",
    });
  }
  function missingPlan(bias) {
    return pack({
      hint: "缺明确阻力/支撑 · 先观望",
      tone: "miss",
      dir: dirLine(bias),
      dirTone: dirTone(bias),
      entry: "缺明确阻力/支撑 · 先观望",
      rule: "这一侧没有明确关键位，先观望，不编价位",
      inv: "—",
      target: "—",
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
  function mixedPlan(sym, res, sup) {
    var bits = [levelBit("阻力", sym, res), levelBit("支撑", sym, sup)].filter(Boolean);
    return pack({
      hint: "方向分歧 · 等边沿关键位出结构",
      tone: "mixed",
      dir: "方向分歧 · 轻仓观察",
      dirTone: "mixed",
      entry: bits.length ? bits.join(" · ") : "缺明确阻力/支撑 · 先观望",
      rule: "等边沿关键位出结构再看，不在中间猜方向，不挂盲单",
      inv: "方向未共振，暂不设失效位",
      target: "先观望，不算盈亏比",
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
  function tradePlan(sym, bias, px, atr, entryLv, otherLv) {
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
      if (state.rrBad) warn = "盈亏比 " + rText + " < 1.5，空间不足建议观望";
    }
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
    });
  }

  function build(input) {
    input = input || {};
    var bias = biasOf(input.d1, input.h4);
    if (input.closed) return closedPlan();
    var px = Number(input.price);
    if (!(px > 0)) return noPricePlan(bias);
    var res = asLevel(input.up);
    var sup = asLevel(input.down);
    var atr = Number(input.atr);
    if (!(atr > 0)) return noAtrPlan(input.sym, bias, bias === "long" ? sup : res);
    if (bias === "mixed") return mixedPlan(input.sym, res, sup);
    var entryLv = bias === "short" ? res : sup;
    var otherLv = bias === "short" ? sup : res;
    if (!entryLv) return missingPlan(bias);
    return tradePlan(input.sym, bias, px, atr, entryLv, otherLv);
  }

  return { build: build };
})();
