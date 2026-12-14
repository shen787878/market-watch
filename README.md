# 盘面提醒

公开的盘面提醒页，样子接近行情软件：K 线、均线、支撑阻力、失衡区和事件标记。它**只提醒，不是交易信号**，页面最上方固定写着「仅提醒，非信号 — 请自行判断」。没有交易所密钥，没有 Telegram，也不会下单。

计划中的地址：[https://shen787878.github.io/market-watch/](https://shen787878.github.io/market-watch/)

## 页面上有什么

六个品种：黄金 XAUUSD，以及 BTC、ETH、SOL、BNB、XRP 的 USDT 永续。周期是 15 分钟、1 小时、4 小时。

- K 线，可开关 EMA 20 / 60 / 120 / 200
- 支撑阻力、前日与上周高低
- 未回补的 FVG 色块，事件箭头（十字线旁有中文说明）
- 成交量和 MACD
- 十字线、缩放、拖动
- 六个品种的背景表
- 可按品种、类型、推送或日志筛选的提醒列表；点一条会把图跳到那根 K 线
- 近 7 天每天的提醒次数
- 数据时间用马来西亚时间（UTC+8）。超过 45 分钟会标成可能过旧

加密货币在浏览器里会试着接未收盘的那根 K 线：先 Binance 永续的公开 WebSocket，不行再试 Binance REST，再不行用 Bitget 公开 REST。黄金只用扫描写好的 JSON。

## 数据从哪来

扫描脚本在 `scanner/`。检测项目和分数没有改，变的是读数据和写文件的方式。

- **加密货币**：Binance USDT 永续的公开 15 分钟 K 线。GitHub 的机器在美国，Binance 常常返回 HTTP 451，这时自动改用 Bitget 的公开 K 线。两边的成交量口径不一样。不需要密钥。
- **黄金**：最近几天用 Dukascopy 的 XAUUSD 买价 1 分钟线，合成 15 分钟。4 小时按纽约时间 17:00 换日，不是按 UTC 切。开市时如果这份数据落后超过 20 分钟，用 Bitget 的 XAUUSDT 把缺口补上（补上的部分没有成交量）。落后超过 45 分钟就不用这份旧数据发提醒。更早的历史在这台网络上逐日下载太慢，改用 Bitget 的 15 分钟线，并按两者重叠的价差平移到 Dukascopy；对不齐时整段用 Bitget，页面上会写明。周末和纽约 17:00–18:00 的休市时段不扫。
- 报价和 XM 的 GOLD# 会差几个点。黄金图上的成交量是 **tick 量**，不是真实成交额。

本地缓存、去重状态和日志由 Actions 的 cache 带到下一轮，这样提醒列表不会每 15 分钟从零开始。日志只留最近 30 天。这些文件不提交进 git，页面上的 JSON 也不提交，只放进当次的 Pages 产物。

## 多久更新一次

GitHub Actions 在每小时的第 2、17、32、47 分钟触发（UTC），也可以手动跑「刷新盘面并发布」。跑完用 `actions/upload-pages-artifact` 和 `actions/deploy-pages` 发布。GitHub 有时会把定时任务推迟，所以页面上用 45 分钟作为过旧警告。

第一次要下载大约一年多的黄金 1 分钟线，会比之后的轮次慢。之后只补最新的 K 线。

## 局限

回放里这些提醒**没有方向优势**：触发之后的跟随大约是 0 倍 ATR，价格落在提醒方向的大约一半。分数是按「一天大约会响多少次」调的，不是按后来涨跌调的。推送大约一天 2.5 条（分数至少 10.5），日志大约一天 14 条。

所以它只适合当盘面备忘。该不该做、怎么做，都要自己判断。

## 本地看一眼

```bash
pip install numpy pandas numba requests
python3 scanner/market_watch_dashboard.py --out site/data/market_watch_dashboard.json
python3 -m http.server 4173 --directory site
```

扫描始终不会发送消息。`--no-send` 只是保留下来的开关，程序会强制打开它。
