const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const live = require('../strategy-live.js');

function makeHistory() {
  const start = Date.parse('2026-09-01T00:00:00Z');
  return Array.from({length: 40}, (_, i) => ({
    date: new Date(start + (i + 1) * 86400000).toISOString().slice(0, 10),
    open: 10,
    high: 10.3,
    low: 9.9,
    close: 10,
    volume: 100,
    amount: 2e8,
    change: 0,
    limit: 0
  }));
}

// 1. maPullback matches exact cent thresholds from strategy_screen.py
{
  const bars = makeHistory().slice(-20);
  for (let i = 15; i < 19; i++) bars[i].close = 11.5;
  bars[17].limit = 1;
  bars[18].limit = 1;
  bars[19].close = 10.6;
  const item = live.evaluate(bars).maPullback;
  assert.equal(item.stopPrice, 10.33);
  assert.equal(item.firstTarget, 11.32);
  assert.deepEqual(item.entryRange, [10.34, 10.66]);
  assert.equal(item.limitCount20, 2);

  bars[19].close = 10.67;
  assert.equal(live.evaluate(bars).maPullback, undefined);
}

// 2. pullback reclaim rule matches Python logic
{
  const bars = makeHistory();
  bars.forEach((b, idx) => {
    const base = 8 + (idx + 1) * 0.1;
    Object.assign(b, {close: base, open: base, high: base + 0.2, low: base - 0.1});
  });
  bars[20].limit = 1;
  bars[21].limit = 1;
  Object.assign(bars[37], {open: 11.3, low: 11, high: 11.5, close: 11.4});
  Object.assign(bars[38], {open: 11.5, low: 11.45, high: 11.8, close: 11.7});
  Object.assign(bars[39], {open: 11.8, low: 11.7, high: 12.1, close: 12, change: 2.56});
  const item = live.evaluate(bars).pullback;
  assert.ok(item);
  assert.equal(item.limitCount20, 2);
  assert.equal(item.ruleVersion, live.PULLBACK_RULE_VERSION);
  assert.equal(live.pullbackSecurityAllowed('600000', '浦发银行'), true);
  assert.equal(live.pullbackSecurityAllowed('300001', '特锐德'), false);
  assert.equal(live.pullbackSecurityAllowed('600000', '*ST测试'), false);
}

// 3. second (two-board pullback) matches Python logic
{
  const bars = makeHistory();
  bars[31].limit = 1; bars[31].low = 9.8;
  bars[32].limit = 1; bars[32].low = 9.8;
  bars[33].volume = 300;
  Object.assign(bars[39], {low: 9.99, open: 10, close: 10.01, change: 0.1, volume: 100});
  assert.ok(live.evaluate(bars).second);
  bars[39].volume = 151;
  assert.equal(live.evaluate(bars).second, undefined);
}

// 4. Freshness checks: skip update when already latest, refresh when stale or provisional
{
  const closedAt = Date.parse('2026-12-14T18:55:00+08:00');
  const intradayAt = Date.parse('2026-12-14T14:20:00+08:00');

  assert.equal(live.classifyPhase('2026-12-14', '15:00:03', closedAt), 'close');
  assert.equal(live.classifyPhase('2026-12-14', '14:19:50', intradayAt), 'intraday');
  assert.equal(live.classifyPhase('2026-12-11', '15:00:03', Date.parse('2026-12-12T10:00:00+08:00')), 'close');

  const makeReport = (date, mode, generatedAt) => ({
    version: 1,
    asOf: date,
    generatedAt,
    mode,
    ruleVersions: {pullback: live.PULLBACK_RULE_VERSION, bflPullback: live.BFL_RULE_VERSION, mechLow: live.MECH_LOW_RULE_VERSION, ma20Break: live.MA20_BREAK_RULE_VERSION},
    groups: {pullback: [], maPullback: [], bflPullback: [], mechLow: [], ma20Break: [], second: [], triple: []},
    groupAsOf: {pullback: date, maPullback: date, bflPullback: date, mechLow: date, ma20Break: date, second: date, triple: date},
    groupGeneratedAt: {pullback: generatedAt, maPullback: generatedAt, bflPullback: generatedAt, mechLow: generatedAt, ma20Break: generatedAt, second: generatedAt, triple: generatedAt},
    groupStats: {
      pullback: {mode}, maPullback: {mode}, bflPullback: {mode}, mechLow: {mode}, ma20Break: {mode}, second: {mode}, triple: {mode}
    }
  });

  const staleFri = makeReport('2026-12-11', 'auction', '2026-12-12T07:48:39+08:00');
  const monAuction = makeReport('2026-12-14', 'auction', '2026-12-14T09:20:00+08:00');
  const monIntradayFresh = makeReport('2026-12-14', 'intraday', '2026-12-14T14:18:00+08:00');
  const monIntradayOld = makeReport('2026-12-14', 'intraday', '2026-12-14T14:10:00+08:00');
  const monClose = makeReport('2026-12-14', 'close', '2026-12-14T15:30:00+08:00');

  const closeClock = {session: '2026-12-14', phase: 'close'};
  const intradayClock = {session: '2026-12-14', phase: 'intraday'};

  assert.equal(live.isFresh(staleFri, closeClock, closedAt), false);
  assert.equal(live.isFresh(monAuction, closeClock, closedAt), false);
  assert.equal(live.isFresh(monIntradayFresh, closeClock, closedAt), false);
  assert.equal(live.isFresh(monClose, closeClock, closedAt), true);
  assert.equal(live.isAlreadyClosedToday(monClose, closedAt), true);
  assert.equal(live.isAlreadyClosedToday(staleFri, closedAt), false);

  assert.equal(live.isFresh(monIntradayFresh, intradayClock, intradayAt), true);
  assert.equal(live.isFresh(monIntradayOld, intradayClock, intradayAt), false);

  // Merge prefers newer date or stronger mode per group
  const merged = live.mergeReports(staleFri, monClose);
  assert.equal(merged.groupAsOf.pullback, '2026-12-14');
  assert.equal(merged.groupStats.pullback.mode, 'close');
}

// 5. bflPullback (84宝丰隆: >=3 limits, green pullback, avgAmount5>=10e8, MA5/10/20 pullback, <=5% stop, THS popularity CSP) matches Python logic
{
  const bars = makeHistory();
  bars.forEach((b, idx) => {
    const px = Number((10.0 + (idx + 1) * 0.08).toFixed(2));
    Object.assign(b, {open: px - 0.05, high: px + 0.15, low: px - 0.12, close: px, change: 0.8, limit: 0, amount: 12e8});
  });
  Object.assign(bars[34], {limit: 1, close: 12.4, high: 12.4, open: 11.4, low: 11.4, change: 10.0, amount: 13.5e8});
  Object.assign(bars[35], {limit: 1, close: 13.5, high: 13.5, open: 12.4, low: 12.4, change: 10.0, amount: 13.5e8});
  Object.assign(bars[36], {limit: 1, close: 14.85, high: 14.85, open: 13.6, low: 13.5, change: 10.0, amount: 13.5e8});
  Object.assign(bars[37], {open: 14.6, high: 14.7, low: 13.3, close: 13.5, change: -9.09, limit: 0, amount: 12e8});
  Object.assign(bars[38], {open: 13.6, high: 13.7, low: 13.3, close: 13.35, change: -1.1, limit: 0, amount: 12e8});
  Object.assign(bars[39], {open: 13.55, high: 14.1, low: 13.45, close: 14.0, change: -1.5, limit: 0, amount: 12e8});
  const item = live.evaluate(bars).bflPullback;
  assert.ok(item);
  assert.equal(item.limitCount20, 3);
  assert.equal(item.turnoverLimitCount20, 3);
  assert.equal(item.pullDays, 3);
  assert.equal(item.avgAmount5, 12.6);
  assert.ok(item.models.includes('模型B·破M5重站企稳阳'));
  assert.ok(item.m10 > 0);
  assert.equal(item.stopPrice, 13.45);
  assert.ok(item.riskPct <= 5.0);
  assert.ok(item.rewardRisk >= 2.0);
  assert.equal(item.ruleVersion, live.BFL_RULE_VERSION);

  // Allow red stabilizing small bullish candle (+2.5%), reject non-stabilizing bearish break
  const redSmall = bars.map(b => ({...b}));
  Object.assign(redSmall[39], {open: 13.7, high: 14.1, low: 13.65, close: 14.0, change: 2.5});
  const redItem = live.bflPullbackMatch(redSmall);
  assert.ok(redItem);
  assert.ok(redItem.stabilizePatterns.includes('企稳小阳线'));
  const bearDrop = bars.map(b => ({...b}));
  Object.assign(bearDrop[39], {open: 14.2, high: 14.25, low: 13.2, close: 13.22, change: -4.5});
  assert.equal(live.bflPullbackMatch(bearDrop), null);

  // Reject pure one-word boards (< 2 turnover limit-ups)
  const oneWord = bars.map(b => ({...b}));
  for (const idx of [34, 35]) {
    const px = oneWord[idx].close;
    Object.assign(oneWord[idx], {open: px, high: px, low: px});
  }
  assert.equal(live.bflPullbackMatch(oneWord), null);

  // Reject if any pullback bar closed below MA20; allow intraday wick below MA20 that closes >= MA20
  const brokeM20 = bars.map(b => ({...b}));
  Object.assign(brokeM20[38], {open: 12.6, low: 12.0, close: 12.1});
  assert.equal(live.bflPullbackMatch(brokeM20), null);
  const wickM20 = bars.map(b => ({...b}));
  wickM20[38].low = 12.0;
  assert.ok(live.bflPullbackMatch(wickM20));

  // Reject <3 limits (2 limits rejected), and do not cap pullback days (pullDays=10 with 3 limits passes)
  const twoLim = bars.map(b => ({...b}));
  twoLim[34].limit = 0;
  assert.equal(live.bflPullbackMatch(twoLim), null);

  const longPull = bars.map(b => ({...b}));
  longPull[34].limit = 0;
  longPull[35].limit = 0;
  longPull[36].limit = 0;
  longPull[27].limit = 1;
  longPull[28].limit = 1;
  longPull[29].limit = 1;
  const longPullItem = live.bflPullbackMatch(longPull);
  assert.ok(longPullItem);
  assert.equal(longPullItem.pullDays, 10);

  // Reject if all stop candidates (MA5/10/20 & stabilizing bullish low) are > 5% below close
  const tooFar = bars.map(b => ({...b}));
  Object.assign(tooFar[38], {open: 13.6, high: 13.7, low: 13.3, close: 13.35});
  Object.assign(tooFar[39], {open: 14.0, high: 15.0, low: 13.2, close: 14.8, change: -1.0});
  assert.equal(live.bflPullbackMatch(tooFar), null);

  const lowAmt = bars.map(b => ({...b, amount: 8.0e8}));
  assert.equal(live.bflPullbackMatch(lowAmt), null);
  const fallM30 = bars.map(b => ({...b}));
  fallM30[9].close = 25.0;
  assert.equal(live.bflPullbackMatch(fallM30), null);

  const html = fs.readFileSync(path.join(__dirname, '..', 'strategy.html'), 'utf8');
  const bflHtml = fs.readFileSync(path.join(__dirname, '..', 'bfl.html'), 'utf8');
  for (const host of ['proxy.finance.qq.com', 'web.ifzq.gtimg.cn', 'push2ex.eastmoney.com', 'data.10jqka.com.cn', 'eq.10jqka.com.cn']) {
    assert.match(html, new RegExp(host.replaceAll('.', '\\.')));
    assert.match(bflHtml, new RegExp(host.replaceAll('.', '\\.')));
  }
  assert.match(html, /strategy-live\.js/);
  assert.match(bflHtml, /bfl\.js/);
}

// 7. Market pulse freshness and fresher-snapshot merge
{
  const closeClock = {session: '2026-12-15', phase: 'close'};
  const intradayClock = {session: '2026-12-15', phase: 'intraday'};
  const yest = {asOf: '2026-12-14', session: '公开收盘快照', limits: {up: 50, down: 6}, sentiment: {score: 72}};
  const todayIntraday = {asOf: '2026-12-15', session: '实时盘中核验', updatedAt: '2026-12-15T14:20:00+08:00', limits: {up: 35, down: 20}, sentiment: {score: 48}};
  const todayClose = {asOf: '2026-12-15', session: '实时收盘核验', updatedAt: '2026-12-15T15:10:00+08:00', limits: {up: 40, down: 31}, sentiment: {score: 46}};

  assert.equal(live.isMarketFresh(yest, closeClock), false);
  assert.equal(live.isMarketFresh(todayIntraday, closeClock), false);
  assert.equal(live.isMarketFresh(todayClose, closeClock), true);
  assert.equal(live.isMarketFresh(todayIntraday, intradayClock, Date.parse('2026-12-15T14:22:00+08:00')), true);
  assert.equal(live.isMarketFresh(todayIntraday, intradayClock, Date.parse('2026-12-15T14:30:00+08:00')), false);

  assert.equal(live.pickFresherMarket(yest, todayClose).asOf, '2026-12-15');
  assert.equal(live.pickFresherMarket(todayClose, todayIntraday).session, '实时收盘核验');

  // 8. 24h Top-50 consecutive days streak computation
  const hist = {
    asOf: '2026-12-15',
    days: [
      {date: '2026-12-14', ranks: {'002261': 9, '000001': 30, '000002': 55}},
      {date: '2026-12-15', ranks: {'002261': 17, '000002': 20}}
    ]
  };
  const liveHot = {
    '002261': {popRank: 9, popHeat: 3323903, popTag: '', popLongTerm: false},
    '000001': {popRank: 12, popHeat: 100000, popTag: '', popLongTerm: false},
    '000002': {popRank: 25, popHeat: 90000, popTag: '', popLongTerm: false}
  };
  const streaks = live.computeHotStreaks(hist, liveHot, '2026-12-16', 50);
  assert.equal(streaks['002261'].popDays, 3);
  assert.equal(streaks['000001'].popDays, 1); // missed 12-15 -> streak resets to 1
  assert.equal(streaks['000002'].popDays, 2); // 12-14 rank 55 > 50 -> only 12-15 & 12-16 count
}

// 9. mechLow v3 (机械低吸策略: 破20日线不考虑; 【低吸】大跌回踩M20(0%～+3%) / 趋势首踩M10(±3%)；【企稳不破】小阳站M5 / 重心上移 / 长下影 / 回踩缺口)
{
  const bars = makeHistory();
  bars.forEach((b, i) => {
    const px = Number((10 + i * 0.05).toFixed(2));
    Object.assign(b, {open: px, high: px + 0.1, low: px - 0.1, close: px, change: 0.5, limit: 0});
  });
  bars[30].limit = bars[31].limit = bars[35].limit = 1;
  const m20Base = bars.slice(-20, -1).reduce((s, b) => s + b.close, 0) / 19;
  Object.assign(bars[38], {open: Number((m20Base * 1.05).toFixed(2)), high: Number((m20Base * 1.07).toFixed(2)), low: Number((m20Base * 1.04).toFixed(2)), close: Number((m20Base * 1.06).toFixed(2))});
  Object.assign(bars[39], {open: Number((m20Base * 1.05).toFixed(2)), high: Number((m20Base * 1.055).toFixed(2)), low: Number((m20Base * 1.005).toFixed(2)), close: Number((m20Base * 1.01).toFixed(2)), change: -4.7});
  const item = live.evaluate(bars).mechLow;
  assert.ok(item);
  assert.equal(item.limitCount20, 3);
  assert.ok(item.categories.includes('低吸'));
  assert.ok(item.lowDipTags.includes('大跌回踩M20'));
  assert.ok(item.gap20 >= 0 && item.gap20 <= 3.0);
  assert.equal(item.ruleVersion, live.MECH_LOW_RULE_VERSION);

  for (const mult of [0.995, 0.9801, 0.965]) {
    const below = bars.map(b => ({...b}));
    below[39].close = Number((m20Base * mult).toFixed(2));
    assert.equal(live.mechLowMatch(below), null);
  }

  // Reject if > 5 trading days since latest limit-up (popularity faded)
  const staleLu = bars.map(b => ({...b}));
  staleLu[35].limit = 0; staleLu[33].limit = 1;
  assert.equal(live.mechLowMatch(staleLu), null);

  // Reject if MA10 <= MA20 on any of the last 5 sessions
  const badMa = bars.map(b => ({...b}));
  for (let i = 16; i < 26; i++) badMa[i].close = 18.0;
  assert.equal(live.mechLowMatch(badMa), null);

  // Branch 1b: strong M5 trend first pullback to M10 (+/-3%)
  const trend = makeHistory();
  let px = 10;
  trend.forEach((b, i) => {
    px = i < 20 ? Number((10 + i * 0.05).toFixed(2)) : i < 39 ? Number((px * 1.035).toFixed(2)) : px;
    Object.assign(b, {open: Number((px * 0.995).toFixed(2)), high: Number((px * 1.03).toFixed(2)), low: Number((px * 0.99).toFixed(2)), close: px, change: 3.5, limit: 0});
  });
  trend[28].limit = trend[30].limit = trend[35].limit = 1;
  const m10Est = trend.slice(-10, -1).reduce((s, b) => s + b.close, 0) / 9;
  trend[39].close = Number((m10Est * 0.985).toFixed(2));
  trend[39].change = -4.0;
  const tItem = live.mechLowMatch(trend);
  assert.ok(tItem);
  assert.ok(tItem.categories.includes('低吸'));
  assert.ok(tItem.aboveM5Streak >= 5);
  assert.ok(tItem.lowDipTags.some(s => s.includes('趋势首踩M10')));

  // Branch 2: 企稳不破 (企稳小阳站上M5 + 重心上移 + 长下影线回踩 — 首次触发；重复触发被拒)
  const stab = bars.map(b => ({...b}));
  stab[36].high = stab[35].high; // no prior stabilization before the pullback
  Object.assign(stab[37], {open: 11.3, high: 11.4, low: 11.0, close: 11.1, change: -3.0});
  Object.assign(stab[38], {open: 11.15, high: 11.55, low: 11.08, close: 11.35, change: 2.25});
  Object.assign(stab[39], {open: 11.65, high: 11.82, low: 11.22, close: 11.75, change: 3.5});
  const sItem = live.mechLowMatch(stab);
  assert.ok(sItem);
  assert.ok(sItem.categories.includes('企稳不破'));
  assert.ok(sItem.stabilizeTags.includes('企稳小阳站上M5'));
  assert.ok(sItem.stabilizeTags.includes('重心上移(高低点抬高)'));
  assert.ok(sItem.stabilizeTags.includes('长下影线回踩'));

  // 2nd stabilization without a new limit-up must be rejected
  const stabRepeat = stab.map(b => ({...b}));
  stabRepeat.push({date: '2026-12-24', open: 11.75, high: 12.0, low: 11.45, close: 11.9, volume: 1000, change: 1.28, limit: 0});
  assert.equal(live.mechLowMatch(stabRepeat), null);

  // New limit-up resets the round
  const stabReset = stab.map(b => ({...b}));
  stabReset.push({date: '2026-12-24', open: 11.8, high: 12.93, low: 11.8, close: 12.93, volume: 1500, change: 10.0, limit: 1});
  stabReset.push({date: '2026-12-25', open: 12.8, high: 12.85, low: 11.75, close: 11.8, volume: 1200, change: -8.74, limit: 0});
  assert.ok(live.mechLowMatch(stabReset));

  const html = fs.readFileSync(path.join(__dirname, '..', 'strategy.html'), 'utf8');
  assert.match(html, /data-kind="mechLow"/);
  assert.match(html, /data-kind="ma20Break"/);
  assert.match(html, /data-mech-cat="低吸"/);
  assert.match(html, /data-mech-cat="企稳不破"/);
}

// 10. ma20Break (回踩20日线: 当日回踩跌破20日线底仓低吸，次日不收回20日线走人)
{
  const bars = makeHistory();
  bars.forEach((b, i) => {
    const px = Number((10 + i * 0.05).toFixed(2));
    Object.assign(b, {open: px, high: px + 0.1, low: px - 0.1, close: px, change: 0.5, limit: 0});
  });
  bars[30].limit = bars[31].limit = 1;
  const m20Est = bars.slice(-20, -1).reduce((s, b) => s + b.close, 0) / 19;
  Object.assign(bars[38], {open: Number((m20Est * 1.02).toFixed(2)), high: Number((m20Est * 1.04).toFixed(2)), low: Number((m20Est * 1.01).toFixed(2)), close: Number((m20Est * 1.03).toFixed(2)), change: 2.0});
  Object.assign(bars[39], {open: Number((m20Est * 1.02).toFixed(2)), high: Number((m20Est * 1.025).toFixed(2)), low: Number((m20Est * 0.98).toFixed(2)), close: Number((m20Est * 0.985).toFixed(2)), change: -4.37});
  const mb = live.evaluate(bars).ma20Break;
  assert.ok(mb);
  assert.equal(mb.limitCount20, 2);
  assert.equal(mb.recommendedPosition, 10);
  assert.ok(mb.gap20 < 0 && mb.gap20 >= -5.0);
  assert.equal(mb.ruleVersion, live.MA20_BREAK_RULE_VERSION);
  assert.match(mb.exit, /次日若不能收回20日线/);

  const above = bars.map(b => ({...b}));
  above[39].close = Number((m20Est * 1.01).toFixed(2));
  assert.equal(live.ma20BreakMatch(above), null);

  const alreadyBelow = bars.map(b => ({...b}));
  alreadyBelow[38].close = Number((m20Est * 0.97).toFixed(2));
  assert.equal(live.ma20BreakMatch(alreadyBelow), null);

  const crash = bars.map(b => ({...b}));
  crash[39].close = Number((m20Est * 0.93).toFixed(2));
  assert.equal(live.ma20BreakMatch(crash), null);
}

console.log('Strategy live tests passed');
