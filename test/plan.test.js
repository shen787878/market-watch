const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, "../site/plan.js"), "utf8"), sandbox, { filename: "plan.js" });
const build = sandbox.MWPlan.build;

function lv(price, label) { return { price: price, label: label }; }

function snap(sym, price, atr, up, down, extra) {
  return Object.assign({
    sym: sym, d1: "空头排列", h4: "空头排列", price: price, atr: atr, up: up, down: down, closed: false,
  }, extra || {});
}

const xau = build(snap("XAUUSD", 3676.975, 15.2115, lv(3684.3366666666666, "日线位(6触)"), lv(3652.807, "PDL")));
assert.strictEqual(xau.tone, "hot");
assert.strictEqual(xau.hint, "关注做空 · 临近阻力 3684.34，等受阻确认");
assert.strictEqual(xau.dir, "顺势偏空（日空 · 4H空）");
assert.strictEqual(xau.dirTone, "short");
assert.strictEqual(xau.entry, "3684.34 附近（日线位 6触）");
assert.strictEqual(xau.rule, "等 15m/1H 收盘受阻或结构转弱再进，不挂盲单");
assert.strictEqual(xau.inv, "站稳 3691.94 上方失效（约 7.6 点）");
assert.strictEqual(xau.target, "看 3652.81（PDL，约 31.5 点 · 约 4.1R）");
assert.strictEqual(xau.warn, "");

const btc = build(snap("BTCUSDT", 44583.1, 557.8033, lv(45625, "PWL"), lv(43844.7, "PDL")));
assert.strictEqual(btc.tone, "wait");
assert.strictEqual(btc.hint, "偏空观望 · 等反抽 45625 附近再看");
assert.strictEqual(btc.entry, "45625 附近（PWL）");
assert.strictEqual(btc.rule, "等反抽到此附近，15m/1H 收盘受阻或结构转弱再进，不挂盲单");
assert.strictEqual(btc.inv, "站稳 45903.9 上方失效（约 0.61%）");
assert.strictEqual(btc.target, "看 43844.7（PDL，约 3.9% · 约 6.4R）");
assert.strictEqual(btc.warn, "");

const xrp = build(snap("XRPUSDT", 0.7603, 0.0093, lv(0.7609, "H4位(2触)"), lv(0.7599, "PWL")));
assert.strictEqual(xrp.tone, "caution");
assert.strictEqual(xrp.hint, "靠近支撑 0.7599 · 别追空，看跌破回抽或企稳");
assert.strictEqual(xrp.entry, "0.7609 附近（H4位 2触）");
assert.strictEqual(xrp.rule, "现价靠近支撑 0.7599，别追空。盈亏比不足 1.5，建议观望，不挂盲单");
assert.ok(xrp.target.indexOf("约 0.2R") >= 0, xrp.target);
assert.strictEqual(xrp.warn, "盈亏比 0.2R < 1.5，空间不足建议观望");
assert.ok(xrp.hint.indexOf("关注") < 0);

const bnb = build(snap("BNBUSDT", 431.8, 4.1327, lv(432.76, "PWL"), lv(428.62, "PDL")));
assert.strictEqual(bnb.tone, "hot");
assert.strictEqual(bnb.hint, "关注做空 · 临近阻力 432.76，等受阻确认");
assert.strictEqual(bnb.warn, "");
assert.ok(bnb.target.indexOf("约 2.0R") >= 0, bnb.target);

const eth = build(snap("ETHUSDT", 1425.07, 19.3618, lv(1472.7459999999999, "H4位(5触)"), lv(1411.5533333333333, "H4位(3触)")));
assert.strictEqual(eth.tone, "wait");
assert.strictEqual(eth.hint, "偏空观望 · 等反抽 1472.75 附近再看");
assert.ok(eth.hint.indexOf("靠近支撑") < 0);

const sol = build(snap("SOLUSDT", 55.482, 0.6873, lv(55.938, "PWL"), lv(53.992, "PDL")));
assert.strictEqual(sol.tone, "wait");
assert.strictEqual(sol.hint, "偏空观望 · 等反抽 55.94 附近再看");

const long = build(snap("ETHUSDT", 100.4, 2, lv(110, "PDH"), lv(100.2, "H4位(4触)"), { d1: "多头排列", h4: "偏多(20>60>120)" }));
assert.strictEqual(long.tone, "hot");
assert.strictEqual(long.dir, "顺势偏多（日多 · 4H多）");
assert.strictEqual(long.hint, "关注做多 · 临近支撑 100.2，等企稳确认");
assert.strictEqual(long.rule, "等 15m/1H 收盘企稳或结构转强再进，不挂盲单");
assert.ok(long.inv.indexOf("跌破 ") === 0, long.inv);
assert.ok(long.target.indexOf("看 110（PDH") === 0, long.target);
assert.strictEqual(long.warn, "");

const chase = build(snap("ETHUSDT", 109.8, 2, lv(110.2, "PDH"), lv(100, "PDL"), { d1: "多头排列", h4: "多头排列" }));
assert.strictEqual(chase.hint, "靠近阻力 110.2 · 别追多，看突破回踩或受阻");
assert.strictEqual(chase.tone, "caution");
assert.ok(chase.rule.indexOf("别追多") >= 0);
assert.strictEqual(chase.warn, "");

const tight = build(snap("BTCUSDT", 100.2, 2, lv(100.4, "PDH"), lv(99.6, "PDL")));
assert.strictEqual(tight.tone, "caution");
assert.strictEqual(tight.hint, "盈亏比不足 · 临近阻力 100.4，先观望");
assert.ok(tight.hint.indexOf("关注") < 0);
assert.strictEqual(tight.rule, "空间不足 1.5R，建议观望，不挂盲单");
assert.strictEqual(tight.warn, "盈亏比 0.8R < 1.5，空间不足建议观望");

const throughBad = build(snap("BTCUSDT", 100.5, 2, lv(100.4, "PDH"), lv(99.6, "PDL")));
assert.strictEqual(throughBad.hint, "盈亏比不足 · 已过阻力 100.4，先观望");
assert.strictEqual(throughBad.rule, "已刺破阻力，而且空间不足 1.5R，建议观望，不挂盲单");
assert.strictEqual(throughBad.warn, "盈亏比 0.8R < 1.5，空间不足建议观望");
assert.ok(throughBad.hint.indexOf("临近") < 0 && throughBad.hint.indexOf("关注") < 0);

const farBad = build(snap("BTCUSDT", 90, 2, lv(100, "PDH"), lv(99, "PDL")));
assert.strictEqual(farBad.hint, "偏空观望 · 盈亏比不足");
assert.strictEqual(farBad.tone, "caution");
assert.ok(farBad.warn.indexOf("< 1.5") >= 0);

const pierced = build(snap("XAUUSD", 3686, 15.2115, lv(3684.3366666666666, "日线位(6触)"), lv(3652.807, "PDL")));
assert.strictEqual(pierced.tone, "caution");
assert.strictEqual(pierced.hint, "已刺破阻力 3684.34 · 等收回受阻再空");
assert.strictEqual(pierced.rule, "已刺破阻力，等 15m/1H 收回受阻或结构转弱再进，不挂盲单");
assert.ok(pierced.hint.indexOf("关注") < 0);

const bnbLive = build(snap("BNBUSDT", 433.04, 4.1327, lv(432.76, "PWL"), lv(428.62, "PDL")));
assert.strictEqual(bnbLive.tone, "caution");
assert.strictEqual(bnbLive.hint, "已刺破阻力 432.76 · 等收回受阻再空");

const dipped = build(snap("ETHUSDT", 99.5, 2, lv(110, "PDH"), lv(100, "PDL"), { d1: "多头排列", h4: "多头排列" }));
assert.strictEqual(dipped.hint, "已跌破支撑 100 · 等收回企稳再多");
assert.strictEqual(dipped.tone, "caution");

const broken = build(snap("XAUUSD", 3700, 15.2115, lv(3684.3366666666666, "日线位(6触)"), lv(3652.807, "PDL")));
assert.strictEqual(broken.hint, "偏空观望 · 等反抽 3684.34 附近再看");
assert.strictEqual(broken.rule, "已突破阻力，等回抽到此并 15m/1H 收盘受阻再进，不追空");

const mixed = build(snap("XAUUSD", 3676.975, 15.2115, lv(3684.34, "日线位(6触)"), lv(3652.81, "PDL"), { h4: "混合/纠缠" }));
assert.strictEqual(mixed.hint, "方向分歧 · 等边沿关键位出结构");
assert.strictEqual(mixed.dir, "方向分歧 · 轻仓观察");
assert.strictEqual(mixed.tone, "mixed");
assert.strictEqual(mixed.target, "先观望，不算盈亏比");
assert.strictEqual(mixed.warn, "");
assert.ok(mixed.entry.indexOf("3684.34") >= 0 && mixed.entry.indexOf("3652.81") >= 0);

const noRes = build(snap("BTCUSDT", 100, 2, null, lv(90, "PDL")));
assert.strictEqual(noRes.hint, "缺明确阻力/支撑 · 先观望");
assert.strictEqual(noRes.entry, "缺明确阻力/支撑 · 先观望");
assert.ok(noRes.entry.indexOf("90") < 0 && noRes.target.indexOf("90") < 0 && noRes.inv.indexOf("90") < 0);

const emptyLevel = build(snap("BTCUSDT", 100, 2, { price: 0, label: "" }, lv(90, "PDL")));
assert.strictEqual(emptyLevel.hint, "缺明确阻力/支撑 · 先观望");

const noSup = build(snap("BTCUSDT", 100.2, 2, lv(100.4, "H4位(2触)"), null));
assert.strictEqual(noSup.tone, "hot");
assert.strictEqual(noSup.hint, "关注做空 · 临近阻力 100.4，等受阻确认");
assert.strictEqual(noSup.target, "对侧暂无明确关键位，按 1.5R–2R 分批");
assert.strictEqual(noSup.warn, "");
assert.ok(noSup.inv.indexOf("站稳 ") === 0);

const closed = build(snap("XAUUSD", 3676.975, 15.2115, lv(3684.34, "日线位(6触)"), lv(3652.81, "PDL"), { closed: true }));
assert.strictEqual(closed.hint, "休市 · 等开盘后再看");
assert.strictEqual(closed.dir, "暂观望");
assert.strictEqual(closed.entry, "休市 · 等开盘后再看");
assert.strictEqual(closed.tone, "closed");
assert.ok(closed.entry.indexOf("3684") < 0);

const noAtr = build(snap("XAUUSD", 3676.975, 0, lv(3684.34, "日线位(6触)"), lv(3652.81, "PDL")));
assert.strictEqual(noAtr.hint, "缺波动参考 · 先观望");
assert.strictEqual(noAtr.inv, "—");
assert.strictEqual(noAtr.target, "—");

const noPx = build(snap("BTCUSDT", 0, 2, lv(100, "PDH"), lv(90, "PDL")));
assert.strictEqual(noPx.hint, "价格未更新 · 先观望");
assert.ok(noPx.target.indexOf("90") < 0 && noPx.entry.indexOf("100") < 0);

const soft = build(snap("ETHUSDT", 100, 2, lv(110, "PDH"), lv(100.2, "PDL"), { d1: "偏空(20<60<120)", h4: "空头排列" }));
assert.strictEqual(soft.dir, "顺势偏空（日空 · 4H空）");

console.log("plan.test.js ok");
