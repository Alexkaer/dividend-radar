const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bt = require('../bfl-backtest.js');

const sampleTrades = [
  {
    id: '2026-12-10_000001', entryDate: '2026-12-10', code: '000001', name: '样本A',
    entryPrice: 10.0, stopPrice: 9.6, targetPrice: 10.8, stopSource: 'M20黄线', riskPct: 4.0,
    models: ['模型A·回踩M20企稳', '模型C·回踩M10企稳'], modelKeys: ['A', 'C'], primaryModel: 'A',
    limitCount20: 4, popRank: 9, popDays: 3,
    status: 'win', exitDate: '2026-12-12', exitPrice: 10.8, exitReason: '止盈·达2:1目标',
    lastDate: '2026-12-12', lastPrice: 10.8, holdDays: 2, returnPct: 8.0, rMultiple: 2.0
  },
  {
    id: '2026-12-10_000002', entryDate: '2026-12-10', code: '000002', name: '样本B',
    entryPrice: 20.0, stopPrice: 19.2, targetPrice: 21.6, stopSource: 'M5均线', riskPct: 4.0,
    models: ['模型B·破M5重站企稳阳'], modelKeys: ['B'], primaryModel: 'B',
    limitCount20: 3, popRank: 45, popDays: 1,
    status: 'loss', exitDate: '2026-12-11', exitPrice: 19.2, exitReason: '止损·盘中破位',
    lastDate: '2026-12-11', lastPrice: 19.2, holdDays: 1, returnPct: -4.0, rMultiple: -1.0
  },
  {
    id: '2026-12-16_002261', entryDate: '2026-12-16', code: '002261', name: '拓维信息',
    entryPrice: 26.87, stopPrice: 26.835, targetPrice: 26.94, stopSource: 'M20黄线', riskPct: 0.13,
    models: ['模型A·回踩M20企稳'], modelKeys: ['A'], primaryModel: 'A',
    limitCount20: 5, popRank: 9, popDays: 3, dayLimitDown: 25, gateBlocked: true,
    status: 'open', exitDate: null, exitPrice: null, exitReason: '今日收盘建仓',
    lastDate: '2026-12-16', lastPrice: 26.87, holdDays: 0, returnPct: 0.0, rMultiple: 0.0
  }
];

// 1. Filtering & model classification (default gateFilter='noEuphoria' skips dayLimitUp>=85 & dayLimitDown<=1)
assert.equal(bt.filterTrades(sampleTrades).length, 3);
assert.equal(bt.filterTrades([
  ...sampleTrades,
  {...sampleTrades[0], id: '2026-12-09_000003', entryDate: '2026-12-09', code: '000003', dayLimitUp: 90, dayLimitDown: 0, euphoriaBlocked: true}
]).length, 3); // euphoria day skipped by default noEuphoria
assert.equal(bt.filterTrades(sampleTrades, {gateFilter: 'dn10'}).length, 2); // 002261 blocked by dayLimitDown=25 > 10
assert.equal(bt.filterTrades([
  ...sampleTrades,
  {...sampleTrades[0], id: '2026-12-09_000003', entryDate: '2026-12-09', code: '000003', dayLimitUp: 90, dayLimitDown: 0, euphoriaBlocked: true}
], {gateFilter: 'both'}).length, 2); // both euphoria and dn10 skipped
assert.equal(bt.filterTrades(sampleTrades, {gateFilter: 'all'}).length, 3);
assert.equal(bt.filterTrades(sampleTrades, {gateFilter: 'all', popFilter: 'top30'}).length, 2); // 000001 (#9) & 002261 (#9)
assert.equal(bt.filterTrades(sampleTrades, {gateFilter: 'all', model: 'A'}).length, 2);
assert.equal(bt.filterTrades(sampleTrades, {model: 'C'}).length, 1);
assert.equal(bt.filterTrades(sampleTrades, {status: 'closed'}).length, 2);
assert.equal(bt.filterTrades(sampleTrades, {gateFilter: 'all', popFilter: 'top30d3'}).length, 2);
assert.equal(bt.filterTrades(sampleTrades, {gateFilter: 'all', entryDate: '2026-12-16'}).length, 1);

// 2. Summary, model breakdown & date grouping
const sum = bt.summarizeTrades(sampleTrades);
assert.equal(sum.total, 3);
assert.equal(sum.closed, 2);
assert.equal(sum.winRate, 50.0);
assert.equal(sum.realizedRR, 2.0);
assert.equal(sum.impliedKellyPct, 25.0);

const byModel = bt.groupByModel(sampleTrades);
assert.equal(byModel.find(m => m.key === 'A').total, 2);
assert.equal(byModel.find(m => m.key === 'A').winRate, 100.0);
assert.equal(byModel.find(m => m.key === 'B').winRate, 0.0);

const byDate = bt.groupByDate(sampleTrades);
assert.equal(byDate.length, 2);
assert.equal(byDate[0].date, '2026-12-16');
assert.equal(byDate[1].counts.A, 1);
assert.equal(byDate[1].counts.B, 1);

// 3. Live quote mark-to-market for open trades (including blended return after TP1)
const liveOpen = bt.applyLiveQuote({...sampleTrades[2], targetPrice: 28.214}, {price: 28.5});
assert.equal(liveOpen.lastPrice, 28.5);
assert.match(liveOpen.exitReason, /首目标/);
const partialOpen = bt.applyLiveQuote({
  ...sampleTrades[2],
  entryPrice: 10.0, stopPrice: 9.6, targetPrice: 10.8,
  exits: [{stage: 'TP1', date: '2026-12-17', price: 11.0, weight: 1 / 3, label: '高开减1/3'}]
}, {price: 11.3});
assert.equal(partialOpen.returnPct, 12.0);

// 4. 10W capital portfolio simulation (realistic rolling cash pool & independent equal-size)
const realPort = bt.simulatePortfolio(sampleTrades, {capital: 100000, allocPct: 20, cashMode: 'realistic'});
assert.equal(realPort.initialCapital, 100000);
assert.equal(realPort.trades[0].buyAmount, 20000);
assert.equal(realPort.trades[0].pnlYuan, 1600); // +8% on 20,000
assert.equal(realPort.trades[1].pnlYuan, -800); // -4% on 20,000
assert.equal(realPort.totalPnl, 800);
assert.equal(realPort.finalEquity, 100800);
assert.ok(realPort.curve.length >= 2);

const indepPort = bt.simulatePortfolio(sampleTrades, {capital: 100000, allocPct: 20, cashMode: 'independent'});
assert.equal(indepPort.totalPnl, 800);

// 5. CSV export includes UTF-8 BOM, RMB P&L columns, and all rows
const csv = bt.toCsv(realPort.trades);
assert.ok(csv.startsWith('\uFEFF'));
assert.match(csv, /盈亏金额\(元\)/);
assert.equal(csv.trim().split('\r\n').length, 4);

// 5. Real data/bfl-backtest.json schema & page links check
const root = path.join(__dirname, '..');
const data = JSON.parse(fs.readFileSync(path.join(root, 'data', 'bfl-backtest.json'), 'utf8'));
assert.ok(Array.isArray(data.trades) && data.trades.length > 0, 'data/bfl-backtest.json should contain trades');
assert.equal(data.dailyTopN, 5);
const dayCounts = {};
for (const t of data.trades) {
  dayCounts[t.entryDate] = (dayCounts[t.entryDate] || 0) + 1;
  assert.ok(dayCounts[t.entryDate] <= 5, `${t.entryDate} exceeded daily top-5 cap (${dayCounts[t.entryDate]})`);
}
assert.ok(data.byModel?.A && data.byModel?.C && data.byModel?.B && data.byModel?.K);
for (const file of ['index.html', 'market.html', 'strategy.html', 'leaders.html', 'hardware.html', 'bfl.html', 'bfl-backtest.html']) {
  const html = fs.readFileSync(path.join(root, file), 'utf8');
  assert.match(html, /href="bfl-backtest\.html"/, `${file} missing bfl-backtest.html link`);
}

console.log('BFL backtest page tests passed');
