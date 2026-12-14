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

  // Portfolio allocation strictly caps total capital <= 100,000 when many high-conviction picks sum > 100%
  const many = Array.from({length: 4}, () => ({...sample, price: 10, averages: [9.8, 9.5, 9.0], recentHigh: 16}));
  const allocated = allocatePositions(many, {...DEFAULT_RISK, winRate: 60, kellyFactor: 1, riskPct: 5, targetMode: '3'});
  assert.ok(allocated.reduce((s, p) => s + p.amount, 0) <= 100000);
  assert.ok(allocated.every(p => p.scaled));
}

const data = require('../data/leaders.json');
assert.equal(data.rows.length, 20);
assert.equal(data.history.at(-1).day, data.asOf);
assert.equal(Object.values(data.pools).reduce((a, b) => a + b), 20);
assert.equal(run({}, data.rows).counts.at(-1), run({}, data.rows).selected.length);
console.log('Leader screening passed');
