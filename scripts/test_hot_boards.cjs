const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const hot = require('../hot.js');

const sample = {
  version: 1,
  asOf: '2026-12-23',
  updatedAt: '2026-12-23T22:30:00+08:00',
  meta: {
    '002086': {name: '东方海洋', change: 10.02, tag: '持续上榜', concepts: ['预制菜']},
    '000158': {name: '常山北明', change: 0.47, tag: '持续上榜', concepts: ['华为昇腾']},
    '002467': {name: '二六三', change: -8.77, tag: '持续上榜', concepts: ['云办公']}
  },
  latest: {
    hour: [{order: 1, code: '002086', name: '东方海洋'}, {order: 2, code: '002467', name: '二六三'}],
    day: [{order: 1, code: '000158', name: '常山北明'}, {order: 3, code: '002086', name: '东方海洋'}],
    skyrocket: [{order: 10, code: '002086', name: '东方海洋'}],
    eastmoney: [{order: 1, code: '002086', name: '东方海洋'}, {order: 3, code: '000158', name: '常山北明'}]
  },
  snapshots: [
    {ts: '2026-12-22T15:05:00+08:00', date: '2026-12-22', slot: '15:05', hour: {'002086': 4, '000158': 2}, day: {'002086': 3, '000158': 1}, skyrocket: {}, eastmoney: {}},
    {ts: '2026-12-23T15:05:00+08:00', date: '2026-12-23', slot: '15:05', hour: {'002086': 1, '002467': 2, '000158': 15}, day: {'002086': 3, '000158': 1}, skyrocket: {'002086': 10}, eastmoney: {'002086': 1}}
  ]
};

// 1. Matrix aggregation, sorting, delta arrows & highlight counts
const mHour = hot.buildMatrix(sample, {board: 'hour', topCutoff: 20, highlightTop: 10, sortBy: 'appear'});
assert.equal(mHour.slots.length, 2);
assert.equal(mHour.rows[0].code, '002086');
assert.equal(mHour.rows[0].appearCount, 2);
assert.equal(mHour.rows[0].highlightCount, 2);
assert.equal(mHour.rows[0].delta, 3); // 4 -> 1 (+3 improvement)
assert.equal(mHour.rows[0].emRank, 1);

// 2. Date range & search filters
const mOnly23 = hot.buildMatrix(sample, {board: 'hour', days: 1});
assert.equal(mOnly23.slots.length, 1);
assert.equal(mOnly23.slots[0].date, '2026-12-23');
const mSearch = hot.buildMatrix(sample, {board: 'hour', query: '华为'});
assert.equal(mSearch.rows.length, 1);
assert.equal(mSearch.rows[0].code, '000158');

// 3. CSV export includes UTF-8 BOM and all rows
const csv = hot.toCsv(mHour, 'hour');
assert.ok(csv.startsWith('\uFEFF'));
assert.match(csv, /东方海洋/);
assert.equal(csv.trim().split('\r\n').length, 4);

// 4. Real data/hot-boards.json & HTML navigation links check
const root = path.join(__dirname, '..');
const realData = JSON.parse(fs.readFileSync(path.join(root, 'data', 'hot-boards.json'), 'utf8'));
assert.ok(Array.isArray(realData.snapshots) && realData.snapshots.length >= 1);
assert.ok(Array.isArray(realData.latest?.hour) && realData.latest.hour.length > 0);
assert.ok(Array.isArray(realData.latest?.day) && realData.latest.day.length > 0);
assert.ok(Array.isArray(realData.latest?.skyrocket) && realData.latest.skyrocket.length > 0);

for (const page of ['index.html', 'market.html', 'strategy.html', 'leaders.html', 'hardware.html', 'bfl.html', 'bfl-backtest.html', 'hot.html']) {
  const html = fs.readFileSync(path.join(root, page), 'utf8');
  assert.match(html, /href="hot\.html"/, `${page} should link to hot.html`);
}

const hotHtml = fs.readFileSync(path.join(root, 'hot.html'), 'utf8');
for (const host of ['dq.10jqka.com.cn', 'eq.10jqka.com.cn', 'emappdata.eastmoney.com']) {
  assert.match(hotHtml, new RegExp(host.replaceAll('.', '\\.')));
}

console.log('Hot boards tests passed');
