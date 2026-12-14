const assert = require('node:assert/strict');
const {screenLeaders} = require('../leaders.js');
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
for (const patch of [{sealed:true}, {missing:true}, {excluded:true}, {trend:false},
  {hits:[1,2]}, {flow:null}, {flow:49999999}, {leaders:[]}, {signals:[]}]) {
  assert.equal(run({}, [{...base, ...patch}]).selected.length, 0);
}
const data = require('../data/leaders.json');
assert.equal(data.rows.length, 20);
assert.equal(data.history.at(-1).day, data.asOf);
assert.equal(Object.values(data.pools).reduce((a, b) => a + b), 20);
assert.equal(run({}, data.rows).counts.at(-1), run({}, data.rows).selected.length);
console.log('Leader screening passed');
