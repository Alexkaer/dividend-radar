const assert = require('node:assert/strict');
const {screenLeaders, positionPlan, allocatePositions, marketRegime, evaluateDiscipline, stopMetrics, leaderPriority, shanxiaLevels, buildShanxiaPlan, classifyShanxiaBoard, DEFAULT_RISK} = require('../leaders.js');
const options = {rank: 20, hits: 3, leader: 2, ma: 0, flow: 5e7, mode: 'either'};
const base = {rank: 1, hits: [1,2,3], leaders: [{rank: 2}], signals: [{ma: 10}],
  trend: true, flow: 5e7, institution: null};
const board = {...base, rank: 12, flow: null, institution: {net: 1}, hits: [1,2,3,4]};
const run = (overrides = {}, rows = [base, board]) => screenLeaders(rows, {...options, ...overrides});
assert.deepEqual(run().selected.map(r => r.rank), [12,1]);
assert.equal(run({ma: 5}).selected.length, 0);
assert.equal(run({ma: 10}).selected.length, 2);
assert.equal(run({mode: 'both'}).selected.length, 0);
assert.equal(run({mode: 'both'}, [{...board, flow: 5e7}]).selected.length, 1);
assert.equal(run({mode: 'main'}).selected.length, 1);
assert.equal(run({mode: 'board'}).selected.length, 1);
assert.equal(run({leader: 1}).selected.length, 0);
assert.equal(run({}, [{...base, sealed: true}]).selected.length, 1);
for (const patch of [{missing:true}, {excluded:true}, {trend:false},
  {hits:[1,2]}, {flow:null}, {flow:49999999}, {leaders:[]}, {signals:[]}]) {
  assert.equal(run({}, [{...base, ...patch}]).selected.length, 0);
}

// Position sizing (classical Kelly + fixed risk): 10W capital, 40% winRate, 1% max risk (1000 yuan), 1/2 Kelly
{
  const sample = {
    price: 13.82,
    low: 12.8,
    change: -2.81,
    averages: [13.418, 12.877, 10.397],
    signals: [{ma: 5, kind: '回踩'}, {ma: 10, kind: '回踩'}],
    recentHigh: 15.2,
    stabilizeLow: 13.01,
    stabilizeDate: '2026-12-10'
  };

  // Fixed 2:1 RR at 40% winRate -> full Kelly = 10% (10,000), 1/2 Kelly = 5% (5,000)
  const rr2Half = positionPlan(sample, {...DEFAULT_RISK, stopBasis: 'ma5', targetMode: '2'});
  assert.ok(Math.abs(rr2Half.kellyFullPct - 0.1) < 1e-9);
  assert.ok(Math.abs(rr2Half.kellyPositionPct - 0.05) < 1e-9);
  assert.equal(rr2Half.shares, 300); // floor(5000 / 13.82 / 100) * 100 = 300
  assert.ok(rr2Half.actualLoss <= 1000);

  const rr2Full = positionPlan(sample, {...DEFAULT_RISK, kellyFactor: 1, stopBasis: 'ma5', targetMode: '2'});
  assert.equal(rr2Full.shares, 700); // floor(10000 / 13.82 / 100) * 100 = 700

  // Auto picks MA5 (13.418): RR = 3.43 -> full Kelly = 22.5%, 1/2 Kelly = 11.26% < 34.4% fixed-risk -> 800 shares
  const ma5Plan = positionPlan(sample, DEFAULT_RISK);
  assert.equal(ma5Plan.valid, true);
  assert.equal(ma5Plan.stopKey, 'ma5');
  assert.equal(ma5Plan.shares, 800);
  assert.ok(ma5Plan.actualLoss <= 1000);

  // MA10 (12.877): RR to 15.2 is ~1.46 < 1.50 -> Kelly negative => 0 shares
  const ma10Neg = positionPlan(sample, {...DEFAULT_RISK, stopBasis: 'ma10', targetMode: 'high20'});
  assert.equal(ma10Neg.shares, 0);
  assert.ok(ma10Neg.kellyRiskPct < 0);

  // Wide stop where fixed-risk 1% < 1/2 Kelly: price 10, stop 8.5 (15% stop), RR 3:1 -> 1/2 Kelly = 10%, fixed-risk = 6.67%
  const riskCapped = positionPlan(
    {...sample, price: 10, averages: [8.5, 8.0, 7.5], recentHigh: 14.5},
    {...DEFAULT_RISK, stopBasis: 'ma5', targetMode: '3'}
  );
  assert.equal(riskCapped.constraint, '以损定量 1% 生效');
  assert.equal(riskCapped.shares, 600); // floor(6666 / 10 / 100) * 100 = 600
  assert.ok(riskCapped.actualLoss <= 1000);

  // Stabilizing bullish candle low (13.01)
  const bullPlan = positionPlan(sample, {...DEFAULT_RISK, stopBasis: 'bull', targetMode: 'high20'});
  assert.equal(bullPlan.stopKey, 'bull');
  assert.equal(bullPlan.stop, 13.01);
  assert.ok(bullPlan.shares > 0 && bullPlan.actualLoss <= 1000);

  // 20% single-stock cap + 10% trial + 10% confirm-add split (price 10, 60% winRate, full Kelly 40% -> capped to 20%)
  const staged = positionPlan(
    {...sample, price: 10, averages: [9.8, 9.5, 9.0], recentHigh: 12},
    {...DEFAULT_RISK, winRate: 60, kellyFactor: 1, maxSinglePct: 20, targetMode: '2'}
  );
  assert.equal(staged.shares, 2000);
  assert.equal(staged.trialShares, 1000); // 10% trial
  assert.equal(staged.addShares, 1000);   // +10% confirm add
  assert.equal(staged.constraint, '单只上限 20% 生效');

  // Market regime gates: strong (>=55) 100% + add; neutral (45-54) 60% no add; weak (<45) 20% no add
  assert.deepEqual(
    (({maxTotalPct, allowAdd}) => ({maxTotalPct, allowAdd}))(marketRegime({asOf: '2026-12-14', sentiment: {score: 72, label: '偏强'}}, '2026-12-14', 'auto')),
    {maxTotalPct: 1, allowAdd: true}
  );
  assert.deepEqual(
    (({maxTotalPct, allowAdd}) => ({maxTotalPct, allowAdd}))(marketRegime({asOf: '2026-12-14', sentiment: {score: 50, label: '分歧'}}, '2026-12-14', 'auto')),
    {maxTotalPct: 0.6, allowAdd: false}
  );
  assert.deepEqual(
    (({maxTotalPct, allowAdd}) => ({maxTotalPct, allowAdd}))(marketRegime({asOf: '2026-12-14', sentiment: {score: 30, label: '偏弱'}}, '2026-12-14', 'auto')),
    {maxTotalPct: 0.2, allowAdd: false}
  );

  // Same-theme correlation cap (<= 40% across 3 stocks in the same theme, each capped at 20% -> 60% scaled to 40%)
  const sameTheme = Array.from({length: 3}, () => ({
    ...sample, price: 10, averages: [9.8, 9.5, 9.0], recentHigh: 16, leaders: [{name: '算力', rank: 1}]
  }));
  const themeAllocated = allocatePositions(sameTheme, {...DEFAULT_RISK, winRate: 60, kellyFactor: 1, maxSinglePct: 20, maxThemePct: 40, targetMode: '3'});
  assert.ok(themeAllocated.reduce((s, p) => s + p.amount, 0) <= 40000);
  assert.ok(themeAllocated.every(p => p.scaled));

  // Weak regime caps portfolio total <= 20% (20,000) and disables add-on
  const weakAllocated = allocatePositions(sameTheme, {...DEFAULT_RISK, winRate: 60, kellyFactor: 1, maxSinglePct: 20, maxTotalPct: 0.2, allowAdd: false, targetMode: '3'});
  assert.ok(weakAllocated.reduce((s, p) => s + p.amount, 0) <= 20000);
  assert.ok(weakAllocated.every(p => p.addShares === 0));

  // Portfolio allocation strictly caps total capital <= 100,000 when many high-conviction picks sum > 100%
  const many = Array.from({length: 6}, (_, i) => ({
    ...sample, price: 10, averages: [9.8, 9.5, 9.0], recentHigh: 16, leaders: [{name: '题材' + i, rank: 1}]
  }));
  const allocated = allocatePositions(many, {...DEFAULT_RISK, winRate: 60, kellyFactor: 1, maxSinglePct: 20, riskPct: 5, targetMode: '3'});
  assert.ok(allocated.reduce((s, p) => s + p.amount, 0) <= 100000);
  assert.ok(allocated.every(p => p.scaled));

  // Discipline checks: tiering, heat runaway, dip count, persistence span, mid-air warning, exit/execution rules, and 10d headroom
  const core = evaluateDiscipline({
    rank: 1, heat: 1929000, heatRatio: 1.84,
    leaders: [{name: '主线', rank: 1}], hits: ['2026-11-20', '2026-12-14'],
    change: 10.0, sealed: true, gain10d: 105.2, gain20d: 160.0, headroom10d: -2.0, boardsLeft10d: 0, trigger10d: 20.0, recentDips: 1
  });
  assert.equal(core.tier.code, 'core');
  assert.equal(core.heatInfo.runaway, true);
  assert.equal(core.persistence.sustained, true);
  assert.equal(core.entryZone.code, 'sealed');
  assert.match(core.exitRule, /\+7%/);
  assert.match(core.executionRule, /集合竞价/);
  assert.equal(core.regulation.level, 'danger');

  const midairFollow = evaluateDiscipline({
    rank: 15, heat: 320000, heatRatio: 0.28,
    leaders: [{name: '主线', rank: 2}], hits: ['2026-12-11', '2026-12-14'],
    change: 6.2, sealed: false, gain10d: 75.0, gain20d: 110.0, headroom10d: 18.5, boardsLeft10d: 1, trigger10d: 16.5, recentDips: 3
  });
  assert.equal(midairFollow.tier.code, 'follow');
  assert.equal(midairFollow.heatInfo.runaway, false);
  assert.equal(midairFollow.dipStatus.code, 'exhausted');
  assert.equal(midairFollow.dipStatus.warn, true);
  assert.equal(midairFollow.persistence.sustained, false);
  assert.equal(midairFollow.entryZone.code, 'midair');
  assert.equal(midairFollow.entryZone.warn, true);
  assert.equal(midairFollow.regulation.level, 'warn');
  assert.match(midairFollow.regulation.label, /控异动压制区/);
  assert.match(midairFollow.exitRule, /次日早盘冲高必卖/);

  const firstDip = evaluateDiscipline({
    rank: 5, leaders: [{name: '主线', rank: 1}], hits: ['2026-12-01', '2026-12-12'],
    change: -2.5, sealed: false, recentDips: 1, headroom10d: 55.0, boardsLeft10d: 4
  });
  assert.equal(firstDip.dipStatus.code, 'first');
  assert.equal(firstDip.dipStatus.warn, false);
  assert.equal(firstDip.regulation, null);

  // Rule 1-3 upgrades: >=2 hits, sustained top-20 priority, MA20 signal, <=5% stop distance
  const ma20Row = {
    ...base,
    rank: 35,
    popDays: 3,
    popularityTag: '持续上榜',
    hits: ['2026-12-01', '2026-12-10'],
    price: 10.4,
    low: 9.95,
    change: 1.5,
    averages: [10.3, 10.15, 10.0],
    signals: [{ma: 20, kind: '回踩', gap: 4.0}],
    stabilizeLow: 9.95,
    recentHigh: 12.0
  };
  const shortPopRow = {
    ...ma20Row,
    rank: 5,
    popDays: 2,
    popularityTag: ''
  };
  const farRow = {
    ...base,
    rank: 2,
    popDays: 4,
    hits: ['2026-12-01', '2026-12-10'],
    price: 12.0,
    low: 11.2,
    change: 2.0,
    averages: [11.1, 10.5, 10.0],
    signals: [{ma: 20, kind: '回踩', gap: 20.0}],
    stabilizeLow: 11.1
  };
  const optRes = screenLeaders([farRow, shortPopRow, ma20Row], {rank: 50, hits: 2, leader: 2, ma: 20, maxStopPct: 5, minPopDays: 3, flow: 5e7, mode: 'either'});
  assert.equal(optRes.selected.length, 1);
  assert.equal(optRes.selected[0].rank, 35);
  assert.ok(optRes.selected[0].stopCheck.best.pct <= 5);
  assert.ok(leaderPriority(ma20Row) > leaderPriority({...ma20Row, popularityTag: '', popDays: 1, rank: 45}));

  // ShanxiaH 57-note pure popularity system checks
  const lv = shanxiaLevels(10.0);
  assert.equal(lv.dipRegularLow, 9.7);
  assert.equal(lv.dipRegularHigh, 9.8);
  assert.equal(lv.dipDeepLow, 9.2);
  assert.equal(lv.dipDeepHigh, 9.3);
  assert.equal(lv.midAirLow, 10.6);
  assert.equal(lv.midAirHigh, 10.9);
  assert.equal(lv.boardBreakExit, 10.7);
  assert.equal(lv.killStop, 9.4);
  assert.equal(lv.limitUp, 11.0);

  const sxRows = [
    {rank: 1, code: '000158', name: '华为老龙', price: 10.0, change: 0.5, low: 9.8, hits: ['2026-12-20'], popDays: 8, trend: false, signals: [], flow: null, concepts: ['华为昇腾', '华为盘古'], leaders: [], recentDips: 1, weakStreak: 0, headroom10d: 120},
    {rank: 2, code: '002242', name: '家电核心', price: 12.0, change: 10.0, low: 11.0, hits: ['2026-12-23'], popDays: 8, sealed: true, trend: false, signals: [], flow: null, concepts: ['净水概念', '家用电器'], leaders: [], recentDips: 0, weakStreak: 0, headroom10d: 90},
    {rank: 3, code: '002086', name: '预制菜核心', price: 8.0, change: 10.0, low: 7.4, hits: ['2026-12-23'], popDays: 8, sealed: true, trend: false, signals: [], flow: null, concepts: ['预制菜'], leaders: [], recentDips: 0, weakStreak: 0, headroom10d: 80},
    {rank: 4, code: '002642', name: '华为跟风', price: 9.0, change: -2.0, low: 8.8, hits: ['2026-12-22'], popDays: 7, trend: false, signals: [], flow: null, concepts: ['华为鲲鹏'], leaders: [{name: '华为昇腾', rank: 2}], recentDips: 1, weakStreak: 1, headroom10d: 60},
    {rank: 5, code: '000721', name: '预制菜跟风', price: 7.0, change: 2.0, low: 6.8, hits: ['2026-12-20'], popDays: 8, trend: false, signals: [], flow: null, concepts: ['预制菜', '职业教育'], leaders: [], recentDips: 1, weakStreak: 0, headroom10d: 60},
    {rank: 6, code: '002583', name: '新进观察', price: 11.0, change: 3.0, low: 10.5, hits: ['2026-12-22'], popDays: 4, trend: false, signals: [], flow: null, concepts: ['量子科技'], leaders: [], recentDips: 1, weakStreak: 0, headroom10d: 60},
    {rank: 15, code: '000999', name: '翘板样本', price: 7.8, change: -3.7, low: 7.29, hits: [], popDays: 3, unsealedLimitDown: true, trend: false, signals: [], flow: null, concepts: [], leaders: [], recentDips: 0, weakStreak: 3, headroom10d: 100},
  ];
  // Multi-sector cores all qualify; same-sector followers are eliminated; <5 popDays goes to watch
  const sxBoard = classifyShanxiaBoard(sxRows, 'shanxia');
  assert.equal(sxBoard.emptyMode, false);
  assert.deepEqual(sxBoard.primary.map(p => p.row.code), ['000158', '002242', '002086']);
  assert.equal(sxBoard.transition.length, 0);
  assert.deepEqual(sxBoard.watch.map(p => p.row.code), ['002583']);
  assert.equal(sxBoard.rebound.length, 1);
  assert.equal(sxBoard.rebound[0].row.code, '000999');
  assert.deepEqual(sxBoard.avoid.map(p => p.row.code), ['002642', '000721']);
  assert.match(sxBoard.avoid[0].avoidTag, /华为昇腾/);
  assert.match(sxBoard.avoid[1].avoidTag, /预制菜/);

  // Blocked sector core promotes next same-sector stock to transition
  const sxTransition = classifyShanxiaBoard([
    {...sxRows[0], recentDips: 5},
    sxRows[1],
    sxRows[3],
  ], 'shanxia');
  assert.equal(sxTransition.emptyMode, false);
  assert.deepEqual(sxTransition.primary.map(p => p.row.code), ['002242']);
  assert.deepEqual(sxTransition.transition.map(p => p.row.code), ['002642']);
  assert.match(sxTransition.transition[0].transitionNote, /华为昇腾/);

  // All cores blocked triggers emptyMode (鸡肋期空仓等待)
  const blockedTop = classifyShanxiaBoard([{...sxRows[0], weakStreak: 2}], 'shanxia');
  assert.equal(blockedTop.emptyMode, true);
  assert.match(blockedTop.avoid[0].whenDip, /严禁低吸/);

  // ShanxiaH screenLeaders deduplicates same-sector followers and requires >=5 popDays
  const sxScreen = screenLeaders(sxRows, {strategyMode: 'shanxia', rank: 10, minPopDays: 5});
  assert.deepEqual(sxScreen.selected.map(r => r.rank), [1, 2, 3]);

  // 3rd dip lockout & safe vs shanxia position modes
  const dip3Plan = buildShanxiaPlan({...sxRows[0], recentDips: 3}, 'safe', DEFAULT_RISK);
  assert.equal(dip3Plan.verdictCode, 'blocked');
  assert.match(dip3Plan.whenDip, /模式外/);
  assert.equal(dip3Plan.positionAdvice.mode, 'safe');

  // 30d +200% abnormal-move trigger
  const reg30 = evaluateDiscipline({...sxRows[0], gain30d: 205.0, headroom30d: -1.5, boardsLeft30d: 0});
  assert.equal(reg30.regulation.level, 'danger');
  assert.match(reg30.regulation.label, /30 日/);

  const ma20Plan = positionPlan(ma20Row, {...DEFAULT_RISK, stopBasis: 'ma20', targetMode: '2'});
  assert.equal(ma20Plan.stopKey, 'ma20');
  assert.equal(ma20Plan.stop, 10.0);
  assert.ok(ma20Plan.stopPct <= 0.05);
}

const data = require('../data/leaders.json');
assert.equal(data.rows.length, 50);
assert.equal(data.history.at(-1).day, data.asOf);
assert.equal(Object.values(data.pools).reduce((a, b) => a + b), 20);
assert.equal(run({rank: 50}, data.rows).counts.at(-1), run({rank: 50}, data.rows).selected.length);
console.log('Leader screening passed');
