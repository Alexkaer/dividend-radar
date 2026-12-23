const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const hot = require('../hot.js');

const sample = {
  version: 2,
  asOf: '2026-12-23',
  updatedAt: '2026-12-23T22:45:00+08:00',
  boards: ['day', 'hour', 'skyrocket', 'concept', 'industry'],
  meta: {
    '002086': {name: '东方海洋', change: 10.02, tag: '持续上榜', concepts: ['预制菜']},
    '000158': {name: '常山北明', change: 1.66, tag: '持续上榜', concepts: ['华为昇腾']},
    '002467': {name: '二六三', change: -6.07, tag: '持续上榜', concepts: ['云办公']},
    '886069': {name: '人形机器人', change: -3.16, tag: '1家涨停', hotTag: '连续49天上榜', etfName: '机器人ETF', etfChange: -2.75},
    '881155': {name: '银行', change: 1.18, hotTag: '连续993天上榜', etfName: '银行ETF', etfChange: 1.47}
  },
  latest: {
    day: [{order: 1, code: '000158', name: '常山北明'}, {order: 2, code: '002086', name: '东方海洋'}],
    hour: [{order: 2, code: '002086', name: '东方海洋'}, {order: 3, code: '002467', name: '二六三'}],
    skyrocket: [{order: 10, code: '002086', name: '东方海洋'}],
    concept: [{order: 1, code: '886069', name: '人形机器人', hotTag: '连续49天上榜', tag: '1家涨停', etfName: '机器人ETF', etfChange: -2.75}],
    industry: [{order: 1, code: '881155', name: '银行', hotTag: '连续993天上榜', etfName: '银行ETF', etfChange: 1.47}]
  },
  snapshots: [
    {ts: '2026-12-22T15:05:00+08:00', date: '2026-12-22', slot: '15:05', day: {'002086': 3, '000158': 1}, hour: {'002086': 4, '000158': 2}, skyrocket: {}, concept: {'886069': 3}, industry: {'881155': 2}},
    {ts: '2026-12-23T22:45:00+08:00', date: '2026-12-23', slot: '22:45', day: {'002086': 2, '000158': 1}, hour: {'002086': 1, '002467': 2, '000158': 15}, skyrocket: {'002086': 10}, concept: {'886069': 1}, industry: {'881155': 1}}
  ]
};

// 1. THS stock matrix aggregation, delta & sort
const mHour = hot.buildMatrix(sample, {board: 'hour', topCutoff: 20, highlightTop: 10, sortBy: 'appear'});
assert.equal(mHour.slots.length, 2);
assert.equal(mHour.rows[0].code, '002086');
assert.equal(mHour.rows[0].appearCount, 2);
assert.equal(mHour.rows[0].highlightCount, 2);
assert.equal(mHour.rows[0].delta, 3);
assert.equal(mHour.rows[0].boardRank, 2);

// 2. THS concept & industry plate boards
assert.equal(hot.isPlateBoard('concept'), true);
assert.equal(hot.isPlateBoard('industry'), true);
assert.equal(hot.isPlateBoard('day'), false);

const mConcept = hot.buildMatrix(sample, {board: 'concept', topCutoff: 20, highlightTop: 10});
assert.equal(mConcept.rows.length, 1);
assert.equal(mConcept.rows[0].name, '人形机器人');
assert.equal(mConcept.rows[0].hotTag, '连续49天上榜');
assert.equal(mConcept.rows[0].delta, 2);
assert.equal(mConcept.rows[0].etfName, '机器人ETF');

const mIndustry = hot.buildMatrix(sample, {board: 'industry', query: '银行'});
assert.equal(mIndustry.rows.length, 1);
assert.equal(mIndustry.rows[0].code, '881155');

// 3. Date range & search filters
const mOnly23 = hot.buildMatrix(sample, {board: 'hour', days: 1});
assert.equal(mOnly23.slots.length, 1);
assert.equal(mOnly23.slots[0].date, '2026-12-23');
const mSearch = hot.buildMatrix(sample, {board: 'hour', query: '华为'});
assert.equal(mSearch.rows.length, 1);
assert.equal(mSearch.rows[0].code, '000158');

// 4. CSV export includes UTF-8 BOM and no Eastmoney column
const csvStock = hot.toCsv(mHour, 'hour');
assert.ok(csvStock.startsWith('\uFEFF'));
assert.doesNotMatch(csvStock, /东财/);
assert.match(csvStock, /东方海洋/);
assert.equal(csvStock.trim().split('\r\n').length, 4);

const csvPlate = hot.toCsv(mConcept, 'concept');
assert.match(csvPlate, /板块名称/);
assert.match(csvPlate, /人形机器人/);
assert.match(csvPlate, /机器人ETF/);

// 5. Real data/hot-boards.json & HTML check (THS-only, no Eastmoney)
const root = path.join(__dirname, '..');
const realData = JSON.parse(fs.readFileSync(path.join(root, 'data', 'hot-boards.json'), 'utf8'));
assert.deepEqual(realData.boards, ['day', 'hour', 'skyrocket', 'concept', 'industry']);
assert.equal(realData.latest?.eastmoney, undefined);
assert.ok(Array.isArray(realData.snapshots) && realData.snapshots.length >= 1);
assert.ok(Array.isArray(realData.latest?.day) && realData.latest.day.length > 0);
assert.ok(Array.isArray(realData.latest?.hour) && realData.latest.hour.length > 0);
assert.ok(Array.isArray(realData.latest?.skyrocket) && realData.latest.skyrocket.length > 0);
assert.ok(Array.isArray(realData.latest?.concept) && realData.latest.concept.length > 0);
assert.ok(Array.isArray(realData.latest?.industry) && realData.latest.industry.length > 0);

const hotHtml = fs.readFileSync(path.join(root, 'hot.html'), 'utf8');
assert.doesNotMatch(hotHtml, /emappdata\.eastmoney\.com|东财人气榜/);
assert.match(hotHtml, /data-board="concept"/);
assert.match(hotHtml, /data-board="industry"/);
for (const host of ['dq.10jqka.com.cn', 'eq.10jqka.com.cn']) {
  assert.match(hotHtml, new RegExp(host.replaceAll('.', '\\.')));
}

console.log('Hot boards tests passed');
