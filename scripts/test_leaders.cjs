const assert = require('node:assert/strict');
const {screenLeaders, positionPlan, allocatePositions, DEFAULT_RISK} = require('../leaders.js');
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

// Position sizing: 10W capital, 40% winRate, 1% max risk (1000 yuan)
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

  // Auto picks MA5 (13.418): risk/share = 0.402, 1000/0.402 = 2487 -> 2400 shares, actualLoss <= 1000
  const ma5Plan = positionPlan(sample, DEFAULT_RISK);
  assert.equal(ma5Plan.valid, true);
  assert.equal(ma5Plan.stopKey, 'ma5');
  assert.equal(ma5Plan.shares, 2400);
  assert.ok(ma5Plan.actualLoss <= 1000);
  assert.ok(ma5Plan.rewardRisk > 3);

  // MA10 (12.877): RR to 15.2 is ~1.46 < 1.50 (40% win rate break-even) -> Kelly negative => 0 shares
  const ma10Neg = positionPlan(sample, {...DEFAULT_RISK, stopBasis: 'ma10', targetMode: 'high20'});
  assert.equal(ma10Neg.shares, 0);
  assert.ok(ma10Neg.kellyRiskPct < 0);

  // MA10 with fixed 2.5:1 RR: positive Kelly, capped by 1% risk (1000 / 0.943 = 1060 -> 1000 shares)
  const ma10Fixed = positionPlan(sample, {...DEFAULT_RISK, stopBasis: 'ma10', targetMode: '2.5'});
  assert.equal(ma10Fixed.shares, 1000);
  assert.ok(ma10Fixed.actualLoss <= 1000);

  // Stabilizing bullish candle low (13.01): risk/share = 0.81, 1000/0.81 = 1234 -> 1200 shares
  const bullPlan = positionPlan(sample, {...DEFAULT_RISK, stopBasis: 'bull', targetMode: 'high20'});
  assert.equal(bullPlan.stopKey, 'bull');
  assert.equal(bullPlan.stop, 13.01);
  assert.equal(bullPlan.shares, 1200);
  assert.ok(bullPlan.actualLoss <= 1000);

  // Tight Kelly check: at 40% winRate and RR = 1.52, r* = 0.4 - 0.6/1.52 = 0.00526 -> half-Kelly = 0.263% < 1% risk!
  const kellyCapped = positionPlan(
    {...sample, price: 10, averages: [9.5, 9.0, 8.5], recentHigh: 10.76},
    {...DEFAULT_RISK, stopBasis: 'ma5', targetMode: 'high20'}
  );
  assert.equal(kellyCapped.constraint, '半凯利上限生效');
  assert.equal(kellyCapped.shares, 500); // half-Kelly = 0.00263 / 0.05 = 5.26% -> 5263 / 10 -> 500 shares
  assert.ok(kellyCapped.actualLoss < 1000);

  // Ultra-tight stop (< 1%): capped by single-stock cap (default 50%)
  const capitalCapped = positionPlan(
    {...sample, price: 25.18, averages: [24.93, 23.373, 18.489], recentHigh: 26.96},
    {...DEFAULT_RISK, stopBasis: 'ma5', targetMode: 'high20'}
  );
  assert.equal(capitalCapped.shares, 1900); // 50000 / 25.18 = 1985 -> 1900 shares
  assert.ok(capitalCapped.amount <= 50000);
  assert.ok(capitalCapped.warning);

  // Portfolio allocation strictly caps total capital <= 100,000 even when maxSinglePct = 100%
  const twoStocks = [
    sample,
    {...sample, price: 25.18, averages: [24.93, 23.373, 18.489], recentHigh: 26.96}
  ];
  const allocatedUnbounded = allocatePositions(twoStocks, {...DEFAULT_RISK, maxSinglePct: 100});
  const totalAmt = allocatedUnbounded.reduce((s, p) => s + p.amount, 0);
  assert.ok(totalAmt <= 100000);
  assert.ok(allocatedUnbounded.every(p => p.scaled && p.actualLoss <= 1000));

  // Default 50% single cap keeps 荣联科技 (33.2%) + 常山北明 (47.8%) = 81.0% <= 100,000 without needing scale-down
  const allocatedDefault = allocatePositions(twoStocks, DEFAULT_RISK);
  assert.ok(allocatedDefault.reduce((s, p) => s + p.amount, 0) <= 100000);
  assert.equal(allocatedDefault.some(p => p.scaled), false);
}

const data = require('../data/leaders.json');
assert.equal(data.rows.length, 20);
assert.equal(data.history.at(-1).day, data.asOf);
assert.equal(Object.values(data.pools).reduce((a, b) => a + b), 20);
assert.equal(run({}, data.rows).counts.at(-1), run({}, data.rows).selected.length);
console.log('Leader screening passed');
