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
    ruleVersions: {pullback: live.PULLBACK_RULE_VERSION},
    groups: {pullback: [], maPullback: [], second: [], triple: []},
    groupAsOf: {pullback: date, maPullback: date, second: date, triple: date},
    groupGeneratedAt: {pullback: generatedAt, maPullback: generatedAt, second: generatedAt, triple: generatedAt},
    groupStats: {
      pullback: {mode}, maPullback: {mode}, second: {mode}, triple: {mode}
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

// 5. strategy.html CSP permits live screening endpoints and loads strategy-live.js
{
  const html = fs.readFileSync(path.join(__dirname, '..', 'strategy.html'), 'utf8');
  for (const host of ['proxy.finance.qq.com', 'web.ifzq.gtimg.cn', 'push2ex.eastmoney.com', 'data.10jqka.com.cn']) {
    assert.match(html, new RegExp(host.replaceAll('.', '\\.')));
  }
  assert.match(html, /strategy-live\.js/);
}

console.log('Strategy live tests passed');
