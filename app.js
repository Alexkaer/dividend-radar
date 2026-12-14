const $=id=>document.getElementById(id);let data,market='全部',onlyDoubleLow=false,visible=[];let saved;try{saved=new Set(JSON.parse(localStorage.getItem('dividend-favorites')||'[]'))}catch{saved=new Set()}
const fmt=(v,d=2)=>v==null?'—':Number(v).toFixed(d);const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function isDoubleLow(s){const t=s.technical;return t?.status==='ok'&&t.daily?.position==='日下'&&t.weekly?.position==='周下';}
function bandCell(t,period){const b=t?.[period];if(!b)return '<span class="muted">待更新</span>';const stale=t.status!=='ok';const cls=b.position.endsWith('上')?'band-high':b.position.endsWith('下')?'band-low':'band-mid';return `<span class="band ${cls}" title="${esc(b.asOf)} · 下轨 ${fmt(b.lower)} / 中轨 ${fmt(b.middle)} / 上轨 ${fmt(b.upper)} · %B ${fmt(b.percentB*100)}%">${esc(b.position)}</span><small>${esc(b.location)}${period==='weekly'&&t.weeklyPartial?' · 本周未完成':''}${stale?' · 数据不齐':''}</small>`}
function trendLabel(b){return b?`${b.trend==='向上'?'↗':b.trend==='向下'?'↘':'→'} ${b.trend}`:'待更新'}
function technicalDetail(t){return `<section class="technical-detail"><h3>日线 / 周线 BOLL(20, 2)</h3>${['daily','weekly'].map((period,i)=>{const b=t?.[period];return b?`<p><b>${i?'周线':'日线'}：${esc(b.position)} · ${esc(b.location)} · 趋势${b.trend}</b><br>下轨 ${fmt(b.lower)} / 中轨 ${fmt(b.middle)} / 上轨 ${fmt(b.upper)}<br>前复权收盘 ${fmt(b.close)} · %B ${fmt(b.percentB*100)}% · 中轨较上期 ${fmt(b.middleChangePct,3)}%<br>数据截至 ${esc(b.asOf)}${i&&t.weeklyPartial?' · 本周K线未完成':''}${t.status!=='ok'?' · 数据不齐，请核对日期':''}</p>`:'<p>历史行情不足或暂不可用，无法计算。</p>'}).join('')}<p>${esc(t?.source||'前复权日K，周线按自然周聚合')}。中轨为20期均值，上下轨为均值±2倍总体标准差。%B≥80%标上，≤20%标下，其余标中；超出轨道另行注明。趋势按中轨较上期变化判断：超过+0.1%向上，低于−0.1%向下，其余走平。与券商软件的复权及标准差口径可能有差异。</p></section>`}


function financialBadge(label){const tone=label==='向好'?'good':label==='承压'||label==='亏损'?'weak':'mixed';return `<span class="financial-badge ${tone}">${esc(label||'待更新')}</span>`}
function financialDetail(f){if(!f||f.status==='unavailable')return '<section class="financial-detail"><h3>公司业绩分析</h3><p>财报数据暂不可用，等待下次更新。</p></section>';const sector=f.sector;const pct=v=>v==null?'—':(v>0?'+':'')+fmt(v)+'%';const yuan=v=>v==null?'—':fmt(v/1e8)+' 亿元';return `<section class="financial-detail"><div class="eyebrow">EARNINGS / 基于财报的规则分析</div><h3>公司业绩 ${financialBadge(f.label)}</h3><p>报告期 ${esc(f.reportDate||'待更新')} · 公告日 ${esc(f.noticeDate||'待更新')}<br>行业：${esc(f.industry||'待更新')} · 核验 ${esc(f.checkedAt||'待更新')}</p><div class="financial-grid"><div><small>累计营业收入</small><b>${yuan(f.revenue)}</b><span>同比 ${pct(f.revenueGrowth)}</span></div><div><small>累计归母净利润</small><b>${yuan(f.profit)}</b><span>同比 ${pct(f.profitGrowth)}</span></div><div><small>累计扣非归母净利润</small><b>${yuan(f.deductProfit)}</b><span>同比 ${pct(f.deductGrowth)}</span></div><div><small>经营现金流净额</small><b>${yuan(f.operatingCashFlow)}</b><span>${f.financialSector?'金融业，不作现金利润比评价':'现金/归母利润 '+(f.cashProfitRatio==null?'—':fmt(f.cashProfitRatio)+' 倍')}</span></div></div><h4>公司表现解读</h4><ul>${(f.analysis||[]).map(x=>`<li>${esc(x)}</li>`).join('')}</ul><h4>需关注的事项</h4><ul class="financial-risks">${(f.risks||[]).map(x=>`<li>${esc(x)}</li>`).join('')}</ul>${sector?`<div class="sector-analysis"><h4>${esc(sector.industry)} · 行业业绩 ${financialBadge(sector.label)}</h4><p>同行报告期 ${esc(sector.reportDate)}${sector.periodFallback?'（最新季度样本不足，回退上一期）':''}<br>同报告期 ${sector.samples} 家 / 上一期 ${sector.baselineSamples} 家；盈利公司占比 ${sector.profitableShare==null?'—':fmt(sector.profitableShare*100)+'%'}<br>营收增速中位数 ${pct(sector.revenueGrowthMedian)}<br>盈利样本利润增速中位数 ${pct(sector.profitGrowthMedian)}（${sector.profitGrowthSamples} 家，可能含低基数影响）</p></div>`:''}<details><summary>查看判定规则与局限</summary><p>公司：当期归母亏损标亏损；上年同期亏损、本期盈利标扭亏；营收/归母/扣非同比任一≤−10%标承压；营收同比≥5%、归母≥10%、扣非≥0%且无已知扣非亏损基数标向好；其余可比盈利公司标平稳。现金流风险另列。<br>行业：同报告期至少3家公司，样本覆盖不低于上期70%，有效利润增速至少2家且占样本30%。营收增速中位数≥5%、盈利样本利润增速中位数≥10%、盈利占比≥70%标向好；营收与利润中位增速同为负、或利润中位增速≤−10%、或盈利占比&lt;60%标承压；其余标分化。<br>均为累计财报同比，不是单季度增速。标签是规则分析，不是投资评级或未来预测；行业样本取全A股同分类，不局限于本看板。行业对亏损及低基数的处理仍有限，需结合公告复核。</p></details><p><a href="${esc(f.source||'https://data.eastmoney.com/bbsj/')}" target="_blank" rel="noopener">查看财报数据来源 ↗</a></p></section>`}

function render(){if(!data)return;const matches=data.stocks.filter(s=>(market==='全部'||s.market===market)&&($('financialFilter').value==='all'||s.fundamentals?.label===$('financialFilter').value)&&($('industryFilter').value==='all'||s.fundamentals?.industry===$('industryFilter').value)&&($('ownerFilter').value==='all'||($('ownerFilter').value==='state'?s.ownership&&s.ownership.category!=='待核实':s.ownership?.category===$('ownerFilter').value))&&(`${s.name}${s.code}`.toLowerCase().includes($('search').value.trim().toLowerCase())));$('doubleLowFilter').disabled=false;$('doubleLowCount').textContent=matches.filter(isDoubleLow).length;$('doubleLowFilter').setAttribute('aria-pressed',String(onlyDoubleLow));visible=onlyDoubleLow?matches.filter(isDoubleLow):matches;visible.sort((a,b)=>$('sort').value==='cap'?(b.cap||0)-(a.cap||0):$('sort').value==='name'?a.code.localeCompare(b.code):b.yieldRate-a.yieldRate);$('rows').innerHTML=visible.map(s=>`<tr class="${isDoubleLow(s)?'double-low-row':''}"><td><button class="star ${saved.has(s.code)?'saved':''}" data-save="${s.code}" aria-label="${saved.has(s.code)?'取消':'添加'}观察 ${esc(s.name)}">${saved.has(s.code)?'★':'☆'}</button></td><td><b>${esc(s.name)}</b><button class="stock-share" data-share="${s.code}" aria-label="分享${esc(s.name)}">↗ 分享</button><small>${s.code}</small>${isDoubleLow(s)?'<span class="double-low-badge">日下 · 周下</span>':''}${s.ownership&&s.ownership.category!=='待核实'?`<span class="ownership ${s.ownership.category==='地方国企'?'local':'central'}">◆ ${esc(s.ownership.category)}</span>`:'<span class="ownership unknown">国资背景待核实</span>'}</td><td class="industry-cell"><b>${esc(s.fundamentals?.industry||'待更新')}</b>${financialBadge(s.fundamentals?.sector?.label)}<small>${esc(s.fundamentals?.sector?.reportDate||'')}</small></td><td class="company-cell">${financialBadge(s.fundamentals?.label)}<small>营收 ${fmt(s.fundamentals?.revenueGrowth)}% / 利润 ${fmt(s.fundamentals?.profitGrowth)}%</small><button class="analysis-button" data-detail="${s.code}" aria-label="${esc(s.name)}公司业绩分析">公司分析 ↗</button></td><td><span class="badge">${s.market}</span></td><td>¥ ${fmt(s.price)}<small>${esc(s.quoteSource||"快照")} · ${quoteClock(s.quoteTime)}</small></td><td class="${s.change>0?'up':s.change<0?'down':''}">${s.change>0?'+':''}${fmt(s.change)}%</td><td><b class="yield">${fmt(s.yieldRate)}<small style="display:inline;color:inherit"> %</small></b><span class="track"><i style="width:${Math.min(100,s.yieldRate/15*100)}%"></i></span></td><td>${bandCell(s.technical,'daily')}</td><td>${bandCell(s.technical,'weekly')}</td><td class="trend-cell"><span class="${s.technical?.daily?.trend==='向上'?'trend-up':s.technical?.daily?.trend==='向下'?'trend-down':'muted'}">日 ${trendLabel(s.technical?.daily)}</span><small>周 ${trendLabel(s.technical?.weekly)}</small></td><td>¥ ${fmt(s.cash,3)}</td><td>${fmt(s.pe)}</td><td>${fmt(s.cap/1e8,0)}</td><td><button class="detail-button" data-detail="${s.code}" aria-label="查看${esc(s.name)}分红明细">↗</button></td></tr>`).join('');$('empty').hidden=visible.length>0;$('empty').textContent=onlyDoubleLow?'当前筛选范围内暂无日线、周线同时处于 BOLL 下轨区的标的。':'暂无匹配标的，请调整筛选条件。';$('shareBoard').disabled=visible.length===0;$('resultCount').textContent=`${visible.length} ASSETS`;$('showing').textContent=`显示 ${visible.length} / ${data.stocks.length} 只标的`;}
$('rows').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;if(b.dataset.share){window.dividendShare.stock(data.stocks.find(s=>s.code===b.dataset.share),data);return}if(b.dataset.save){const c=b.dataset.save;saved.has(c)?saved.delete(c):saved.add(c);try{localStorage.setItem('dividend-favorites',JSON.stringify([...saved]))}catch{}render()}if(b.dataset.detail){const s=data.stocks.find(x=>x.code===b.dataset.detail);$('detailBody').innerHTML=`<div class="eyebrow">DIVIDEND RECORDS / 分红明细</div><h2>${esc(s.name)} ${s.code}</h2><button class="detail-share" data-share="${s.code}" aria-label="分享${esc(s.name)}详情图片">↗ 生成分享图片</button><h1 class="cyan">${fmt(s.yieldRate)}%</h1><p>最新价 ¥${fmt(s.price)} · 税前每股现金分红合计 ¥${fmt(s.cash,3)}</p>${financialDetail(s.fundamentals)}${technicalDetail(s.technical)}<section class="ownership-detail"><h3>企业性质与国资标注</h3><p>源站企业性质：${esc(s.ownership?.nature||'待核实')}<br>实际控制人：${esc(s.ownership?.controller||'待核实')}<br>控股股东：${esc(s.ownership?.holder||'待核实')}${s.ownership?.shareholderEvidence?.length?`<br>国资股东依据：${s.ownership.shareholderEvidence.map(r=>`${esc(r.name)} ${fmt(r.ratio)}%（${r.date}）`).join('；')}`:''}<br>核验时间：${esc(s.ownership?.checkedAt?.slice(0,10)||'暂无')}</p>${s.ownership?`<a href="${esc(s.ownership.source)}" target="_blank" rel="noopener">查看公司资料依据 ↗</a>`:''}<p>依据源站企业性质及实控人字段分类。国资背景待核实不代表无国资参股；国资参股含中央汇金等机构持股，不代表国资控股或经营背书。仅匹配明确国资机构，未穷尽少数股权穿透关系。</p></section><ul>${s.dividends.map(r=>`<li>${r.date} 除息 · ${esc(r.plan)}</li>`).join('')}</ul><p>${esc(data.method)}</p><a target="_blank" rel="noopener" href="https://data.eastmoney.com/yjfp/detail/${s.code}.html">源站分红记录 ↗</a>`;$('detail').showModal()}});
$('detailBody').addEventListener('click',e=>{const b=e.target.closest('[data-share]');if(b)window.dividendShare.stock(data.stocks.find(s=>s.code===b.dataset.share),data)});$('shareBoard').onclick=()=>window.dividendShare.board(visible,data);
$('closeDetail').onclick=()=>$('detail').close();$('doubleLowFilter').onclick=()=>{onlyDoubleLow=!onlyDoubleLow;render()};$('search').oninput=render;$('sort').onchange=render;$('ownerFilter').onchange=render;$('financialFilter').onchange=render;$('industryFilter').onchange=render;$('markets').onclick=e=>{if(!e.target.dataset.market)return;market=e.target.dataset.market;document.querySelectorAll('.tabs button').forEach(b=>b.classList.toggle('selected',b===e.target));render()};
$('export').onclick=()=>{if(!data)return;const rows=[['代码','名称','市场','价格','涨跌幅%','滚动股息率%','税前每股派息','PE TTM','行业','行业业绩','公司业绩','财报期','营收同比%','归母同比%','扣非同比%','日BOLL','周BOLL','日趋势','周趋势','BOLL截至','行情来源','行情时间'],...visible.map(s=>[s.code,s.name,s.market,s.price,s.change,s.yieldRate,s.cash,s.pe,s.fundamentals?.industry,s.fundamentals?.sector?.label,s.fundamentals?.label,s.fundamentals?.reportDate,s.fundamentals?.revenueGrowth,s.fundamentals?.profitGrowth,s.fundamentals?.deductGrowth,s.technical?.daily?.position,s.technical?.weekly?.position,s.technical?.daily?.trend,s.technical?.weekly?.trend,s.technical?.asOf,s.quoteSource||data.source,new Date(s.quoteTime*1000).toISOString()])];const csv=rows.map(r=>r.map(x=>'"'+String(x??'').replace(/^[=+@-]/,"'").replaceAll('"','""')+'"').join(',')).join('\r\n');const url=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`红利看板-${data.windowEnd}.csv`;a.click();URL.revokeObjectURL(url)};
$('clock').textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium'}).format(new Date())+' / CST';
let refreshBusy = false;
const cn = {timeZone:'Asia/Shanghai',hour12:false};
const quoteClock = seconds => new Date(seconds*1000).toLocaleTimeString('zh-CN',cn);
function displaySnapshot(d) {
  if (!d?.stocks?.length || !d.quoteAt) throw Error('数据为空');
  const industry = $('industryFilter').value;
  data = d;
  const industries = [...new Set(d.stocks.map(s=>s.fundamentals?.industry).filter(Boolean))].sort();
  $('industryFilter').innerHTML = '<option value="all">全部行业</option>' +
    industries.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('');
  if (industries.includes(industry)) $('industryFilter').value = industry;
  const yields = d.stocks.map(s=>s.yieldRate).sort((a,b)=>a-b), n = yields.length;
  $('count').textContent = n.toLocaleString();
  $('median').textContent = fmt(n%2 ? yields[(n-1)/2] : (yields[n/2-1]+yields[n/2])/2)+'%';
  $('universe').textContent = d.universe.toLocaleString();
  $('coverageLabel').textContent = d.coverageLabel || '全市场代码数';
  $('date').textContent = new Date(d.quoteAt*1000).toLocaleDateString('sv-SE',cn);
  $('update').textContent = '行情 ' + quoteClock(d.quoteAt);
  $('status').textContent = (d.partial ? '原名单复核' : d.live ? '行情已刷新' : '备用快照') +
    ' · ' + d.source + ' · 分红截至 ' + (d.dividendAsOf || d.windowEnd);
  $('method').textContent = d.method + ' 高股息可能包含特别分红，不代表未来收益。';
  const warnings = [...(d.warnings || [])];
  if (Date.now()-d.quoteAt*1000 > 36*3600000) warnings.unshift('行情已超过 36 小时，请核对交易日期');
  $('alert').textContent = warnings.join('。');
  render();
}

async function refreshLiveStocks(lightweight = false) {
  if (refreshBusy) return;
  refreshBusy = true;
  $('refreshData').disabled = true;
  $('refreshData').textContent = '↻ 正在刷新…';
  const seed = data;
  try {
    const next = await window.RadarLive.refreshStocks(seed,
      message => { $('status').textContent = message; }, displaySnapshot, lightweight);
    displaySnapshot(next);
    if (!next.partial) window.RadarLive.cache.put('stocks',next);
  } catch (error) {
    $('status').textContent = data ? '刷新失败 · 保留上次行情' : '暂无可用行情';
    $('alert').textContent = error.message + '。请核对行情日期，稍后可再次刷新。';
    if (!data) {
      $('empty').hidden = false;
      $('empty').textContent = '暂无可用数据，请重试刷新。';
    }
  } finally {
    refreshBusy = false;
    $('refreshData').disabled = false;
    $('refreshData').textContent = '↻ 刷新数据';
  }
}

$('refreshData').onclick = () => refreshLiveStocks();
(async () => {
  const local = window.RadarLive.cache.get('stocks');
  if (local?.stocks?.length) {
    try { displaySnapshot(local); $('status').textContent = '本地快照 · 正在重新核验…'; } catch {}
  }
  try {
    const r = await fetch('./data/stocks.json',{cache:'no-store',signal:AbortSignal.timeout(5000)});
    if (r.ok) {
      const backup = await r.json();
      if (!data || backup.quoteAt > data.quoteAt) displaySnapshot(backup);
    }
  } catch {}
  window.RadarLive.onVisit(refreshLiveStocks);
})();
