const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dividend = require('../dividend-live.js');
const market = require('../market-live.js');
const day = '2025-01-01';
const row = {f12:'600000',f14:'样本',f20:50000000001,f2:10,f124:Date.parse(day+'T07:00:00Z')/1000};
const screen = (q,cash) => dividend.select([q],new Map([[row.f12,[{date:day,cash},{date:'2024-01-02',cash:100}]]]),day);
assert.equal(screen(row,.5).length,0);
assert.equal(screen(row,.51)[0].yieldRate,5.1);
assert.equal(screen({...row,f20:50000000000},1).length,0);
assert.equal(screen({...row,f124:row.f124-86400},1).length,0);
assert.throws(()=>market.breadth([], 'test'));
assert.equal(market.sentiment({advanceShare:.5},{up:null,down:2},[]).score,null);
assert.throws(()=>market.validateIndices([],day));
for (const page of ['index','leaders','market','strategy','hardware','bfl','bfl-backtest','hot']) {
  const html = fs.readFileSync(path.join(__dirname,'..',page+'.html'),'utf8');
  const nav = html.split('<aside>')[1].split('</aside>')[0];
  assert.doesNotMatch(nav,/我的观察|硬件AI科技/);
  assert.match(nav,/大盘概览/);
  assert.match(nav,/84宝丰隆低吸/);
  assert.match(nav,/策略数据回测/);
  assert.match(nav,/人气榜单/);
  assert.equal(nav.match(/class="nav/g).length,7);
}
console.log('Live market and dividend tests passed');
