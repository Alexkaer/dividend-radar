const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bfl = require('../bfl.js');

// 1. 涨跌停对比仓位管理器闸门校验
{
  const ice = bfl.bflRegime({asOf: '2026-12-14', limits: {up: 26, down: 73}}, '2026-12-14', 'auto');
  assert.equal(ice.level, 'weak');
  assert.equal(ice.maxTotalPct, 0);
  assert.equal(ice.allowAdd, false);

  // down <= 10 still allows opening positions even if up < 50 (e.g. 28:6 -> split 50%)
  const lowUpOk = bfl.bflRegime({asOf: '2026-12-14', limits: {up: 28, down: 6}}, '2026-12-14', 'auto');
  assert.equal(lowUpOk.level, 'neutral');
  assert.equal(lowUpOk.maxTotalPct, 0.5);

  const down11 = bfl.bflRegime({asOf: '2026-12-14', limits: {up: 60, down: 11}}, '2026-12-14', 'auto');
  assert.equal(down11.level, 'weak');
  assert.equal(down11.maxTotalPct, 0);

  const hot = bfl.bflRegime({asOf: '2026-12-14', limits: {up: 90, down: 0}}, '2026-12-14', 'auto');
  assert.equal(hot.level, 'cautious');
  assert.equal(hot.maxTotalPct, 0.3);

  const split = bfl.bflRegime({asOf: '2026-12-14', limits: {up: 50, down: 6}}, '2026-12-14', 'auto');
  assert.equal(split.level, 'neutral');
  assert.equal(split.maxTotalPct, 0.5);
  assert.equal(split.allowAdd, false);

  const bull = bfl.bflRegime({asOf: '2026-12-14', limits: {up: 55, down: 1}}, '2026-12-14', 'auto');
  assert.equal(bull.level, 'strong');
  assert.equal(bull.maxTotalPct, 0.85);
  assert.equal(bull.allowAdd, true);
}

// 2. 筛选排序（默认硬条件：24h人气前50且连续>=3天在榜 + 涨停>=3次 + 止损<=5%，不限高位与回调天数）、MA10 模型与 1:3 分批纪律校验
{
  const rows = [
    {code: '000001', name: '连续3天踩M20', close: 15.0, change: 2.0, limitCount20: 3, pullDays: 10, avgAmount5: 5.6, models: ['模型A·回踩M20企稳'], m5: 15.2, m10: 14.9, m20: 14.7, m30: 14.0, barLow: 14.6, stabilizeLow: 14.6, stopPrice: 14.5, gain30: 22, popRank: 28, popDays: 3},
    {code: '000002', name: '仅上榜2天', close: 25.0, change: 4.0, limitCount20: 6, pullDays: 1, avgAmount5: 18.2, models: ['模型B·破M5重站企稳阳'], m5: 24.5, m10: 23.0, m20: 19.0, m30: 16.0, barLow: 24.0, stabilizeLow: 24.0, stopPrice: 24.0, gain30: 95, popRank: 12, popDays: 2},
    {code: '000003', name: '前10连续4天踩M10', close: 10.2, change: 1.5, limitCount20: 3, pullDays: 3, avgAmount5: 6.1, models: ['模型C·回踩M10企稳'], m5: 10.1, m10: 9.95, m20: 9.6, m30: 9.2, barLow: 9.9, stabilizeLow: 9.9, stopPrice: 9.95, gain30: 18, popRank: 9, popDays: 4, popTag: '持续上榜', popLongTerm: true},
    {code: '000004', name: '止损超5%样本', close: 12.0, change: 3.0, limitCount20: 3, pullDays: 2, avgAmount5: 4.0, models: ['模型B·破M5重站企稳阳'], m5: 11.2, m10: 10.8, m20: 10.2, m30: 9.8, barLow: 11.1, stabilizeLow: 11.1, stopPrice: 11.1, gain30: 20, popRank: 5, popDays: 4},
    {code: '000005', name: '仅2板样本', close: 10.2, change: 1.5, limitCount20: 2, pullDays: 3, avgAmount5: 5.0, models: ['模型C·回踩M10企稳'], m5: 10.1, m10: 9.95, m20: 9.6, m30: 9.2, barLow: 9.9, stabilizeLow: 9.9, stopPrice: 9.95, gain30: 18, popRank: 8, popDays: 3},
    {code: '000006', name: '人气第35名', close: 15.0, change: 2.0, limitCount20: 4, pullDays: 3, avgAmount5: 5.6, models: ['模型A·回踩M20企稳'], m5: 15.2, m10: 14.9, m20: 14.7, m30: 14.0, barLow: 14.6, stabilizeLow: 14.6, stopPrice: 14.5, gain30: 22, popRank: 35, popDays: 5}
  ];

  // Default popFilter='top30d3' + hits>=3 + maxStopPct=5 keeps ONLY top-30 with >=3 consecutive days (000003 & 000001)
  const filtered = bfl.screenBfl(rows);
  assert.equal(filtered.selected.length, 2);
  assert.equal(filtered.selected[0].code, '000003');
  assert.equal(filtered.selected[1].code, '000001');

  // popFilter='all' also shows 000002 (2-day streak) and 000006 (rank #55)
  const allPop = bfl.screenBfl(rows, {popFilter: 'all'});
  assert.equal(allPop.selected.length, 4);

  // Model C (MA10) filter + M10 stop basis
  const onlyC = bfl.screenBfl(rows, {model: 'C'});
  assert.equal(onlyC.selected.length, 1);
  assert.equal(onlyC.selected[0].code, '000003');
  const m10Plan = bfl.bflPositionPlan(onlyC.selected[0], {
    capital: 100000, winRate: 40, riskPct: 1, kellyFactor: 0.5, maxSinglePct: 20, targetRR: 2, stopBasis: 'm10', allowAdd: true, maxTotalPct: 0.85
  });
  assert.equal(m10Plan.stop, 9.95);
  assert.equal(m10Plan.stopLabel, 'M10 均线');
  assert.ok(m10Plan.stopPct <= 0.05);

  // Bull mode, full Kelly on 000001 and high-gain 000002 (no A-kill zeroing!)
  const plans = bfl.allocateBflPositions([rows[0], rows[1]], {
    capital: 100000, winRate: 40, riskPct: 1, kellyFactor: 1, maxSinglePct: 20, targetRR: 2, allowAdd: true, maxTotalPct: 0.85
  });
  assert.equal(plans[0].shares, 600);
  assert.equal(plans[0].trialShares, 100);
  assert.equal(plans[0].confirmShares, 500);
  assert.equal(plans[1].shares, 400); // floor(10000 / 25 / 100) * 100 = 400

  // Empty regime zeroes everything
  const emptyPlans = bfl.allocateBflPositions([rows[0], rows[1]], {
    capital: 100000, winRate: 40, riskPct: 1, kellyFactor: 0.5, maxSinglePct: 20, targetRR: 2, allowAdd: false, maxTotalPct: 0
  });
  assert.equal(emptyPlans[0].shares, 0);

  // bfl.html no longer has highGuard or pullDays filters
  const bflHtml = fs.readFileSync(path.join(__dirname, '..', 'bfl.html'), 'utf8');
  assert.doesNotMatch(bflHtml, /name="highGuard"/);
  assert.doesNotMatch(bflHtml, /name="pullDays"/);
}

// 3. 全站 6 个页面均包含 05 84宝丰隆低吸 侧边栏入口
{
  const root = path.join(__dirname, '..');
  for (const file of ['index.html', 'market.html', 'strategy.html', 'leaders.html', 'hardware.html', 'bfl.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(html, /href="bfl\.html"/, `${file} missing bfl.html sidebar link`);
  }
  const stratHtml = fs.readFileSync(path.join(root, 'strategy.html'), 'utf8');
  assert.doesNotMatch(stratHtml, /tab-bflPullback/, 'strategy.html should not duplicate bflPullback inner tab');
}

console.log('BFL standalone page tests passed');
