(() => {
  const $=id=>document.getElementById(id);let sectorPeriod='day',sectorData=null;
  const esc=s=>String(s??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt=(v,d=2)=>v==null||!Number.isFinite(Number(v))?'—':Number(v).toLocaleString('zh-CN',{minimumFractionDigits:d,maximumFractionDigits:d});
  const pct=v=>v==null?'—':(v>0?'+':'')+fmt(v)+'%';
  const tone=v=>v>0?'up':v<0?'down':'muted';
  function volumeSVG(days,recentAvg){
    const width=1100,height=312,left=65,right=25,top=40,bottom=50,plot=width-left-right;
    const ma5=days.map((r,i)=>Number.isFinite(Number(r.ma5))&&Number(r.ma5)>0?Number(r.ma5):(i<4?null:days.slice(i-4,i+1).reduce((s,d)=>s+d.amount,0)/5));
    const avgVal=Number.isFinite(Number(recentAvg))?Number(recentAvg):ma5.at(-1);
    const max=Math.max(...days.map(r=>r.amount),...ma5.filter(v=>v!=null),avgVal||0)*1.18;
    const y=v=>height-bottom-(v/max)*(height-top-bottom),step=plot/days.length;
    const cx=i=>left+step*i+step*.5;
    const maPoints=ma5.map((v,i)=>v==null?null:`${cx(i).toFixed(1)},${y(v).toFixed(1)}`).filter(Boolean).join(' ');
    const avgLine=avgVal>0?`<line x1="${left}" x2="${width-right}" y1="${y(avgVal).toFixed(1)}" y2="${y(avgVal).toFixed(1)}" stroke="#f5c85b" stroke-width="1.2" stroke-dasharray="6 5" opacity=".55"/>`:'';
    const bars=days.map((r,i)=>{
      const x=left+step*i+step*.2,barWidth=step*.6,by=y(r.amount),mv=ma5[i];
      const my=mv==null?null:y(mv);
      const labelY=(my!=null&&my>=by-28&&my<=by+12)?Math.min(by,my)-16:by-10;
      const maText=mv==null?'':' · 5日均量 '+fmt(mv/1e8)+'亿元';
      return `<g><title>${esc(r.date)}：${fmt(r.amount/1e8)}亿元${maText}</title><rect x="${x}" y="${by}" width="${barWidth}" height="${height-bottom-by}" fill="${i===days.length-1?'#dcff75':'#7dfbd3'}" opacity="${i===days.length-1?1:.35+i*.05}"/><text x="${x+barWidth/2}" y="${labelY}" text-anchor="middle" font-size="13" fill="#c2ddd3" paint-order="stroke" stroke="#0d171e" stroke-width="4" stroke-linejoin="round">${fmt(r.amount/1e12,2)}</text><text x="${x+barWidth/2}" y="${height-bottom+27}" text-anchor="middle" font-size="12" fill="#8da7b0">${r.date.slice(5).replace('-','/')}</text></g>`;
    }).join('');
    const maDots=ma5.map((v,i)=>{
      if(v==null)return '';
      const isLast=i===days.length-1;
      return `<g><title>${esc(days[i].date)} 5日均量：${fmt(v/1e8)}亿元</title><circle cx="${cx(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${isLast?5:4}" fill="#0d171e" stroke="#f5c85b" stroke-width="2.2"/></g>`;
    }).join('');
    const legend=`<g font-size="12" fill="#b7cbd1"><line x1="${width-right-290}" x2="${width-right-264}" y1="15" y2="15" stroke="#f5c85b" stroke-width="2.5"/><circle cx="${width-right-277}" cy="15" r="3.5" fill="#0d171e" stroke="#f5c85b" stroke-width="2"/><text x="${width-right-256}" y="19">5日均量线（滚动）</text>${avgVal>0?`<line x1="${width-right-132}" x2="${width-right-108}" y1="15" y2="15" stroke="#f5c85b" stroke-width="1.3" stroke-dasharray="5 4" opacity=".75"/><text x="${width-right-100}" y="19" fill="#f5c85b">均 ${fmt(avgVal/1e12,2)} 万亿</text>`:''}</g>`;
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="最近10个交易日沪深成交额柱状图及5日均量线，完整数值见下方逐日表">${[0,.5,1].map(f=>`<line x1="${left}" x2="${width-right}" y1="${y(max*f)}" y2="${y(max*f)}" stroke="#253a43" stroke-dasharray="4 7"/><text x="${left-12}" y="${y(max*f)+5}" text-anchor="end" fill="#718c98" font-size="13">${(max*f/1e12).toFixed(1)}</text>`).join('')}<text x="${left}" y="19" fill="#718c98" font-size="12">万亿元</text>${legend}${avgLine}${bars}${maPoints?`<polyline fill="none" stroke="#f5c85b" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${maPoints}"/>`:''}${maDots}</svg>`;
  }
  function render(d){
    if(!d.indices?.length||d.turnover?.days?.length!==10||d.sectors?.items?.length!==15)throw Error('快照不完整');
    $('marketAlert').textContent='';$('marketDate').textContent=d.asOf;$('marketDate').previousElementSibling.textContent='行情日期 / '+(d.session||'行情快照');
    $('marketState').textContent=(d.live?'行情更新 ':'备用快照 ')+new Date(d.updatedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
    const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
    if(d.asOf!==today)$('marketAlert').textContent='当前展示 '+d.asOf+' 的收盘快照，可能因休市或更新延迟。请核对日期。';
    const turnoverDate=d.turnover.days.at(-1).date;
    const sectorDate=d.sectors.items[0]?.endDate;
    const sections=[];
    if(turnoverDate!==d.asOf)sections.push('成交额历史快照 '+turnoverDate);
    if(sectorDate&&sectorDate!==d.asOf)sections.push('行业榜历史快照 '+sectorDate);
    if(sections.length)$('marketAlert').textContent+=' '+sections.join(' · ')+'。';
    if(d.partialSource)$('marketAlert').textContent+=' '+d.partialSource;
    $('indices').innerHTML=d.indices.map(r=>`<article><div><span>${esc(r.name)}</span><small>${esc(r.code)}</small></div><b>${fmt(r.close)}</b><strong class="${tone(r.change)}">${pct(r.change)}</strong><small>${esc(d.session||'行情快照')} · ${esc(r.date)} ${esc(r.time||'')}</small></article>`).join('');
    const b=d.breadth,m=d.sentiment,l=d.limits;
    $('moodScore').textContent=m.score??'—';$('moodLabel').textContent=m.label;
    $('moodDial').style.setProperty('--score',Math.max(0,Math.min(100,m.score||0))+'%');
    $('moodSummary').textContent=m.score==null?'同日有效数据不足，暂不判断。':`上涨 ${fmt(b.up,0)} 家 / 下跌 ${fmt(b.down,0)} 家，涨停池 ${l.up} 家 / 跌停池 ${l.down} 家。`;
    $('moodMethod').textContent=m.method||'同日有效样本不足。';
    $('breadthScope').textContent=b.total ? (b.provider||'有效行情')+' '+fmt(b.total,0)+' 家' : '暂未核验';
    $('breadthNumbers').innerHTML=[['上涨',b.up,'up'],['下跌',b.down,'down'],['平盘 / 停牌',b.flat,'muted']].map(([label,n,cls])=>`<div><small>${label}</small><b class="${cls}">${fmt(n,0)}</b></div>`).join('');
    $('breadthBar').innerHTML=[['#ff869b',b.up],['#7dfbd3',b.down],['#566c78',b.flat]].map(([c,n])=>`<span style="background:${c};width:${b.total?n/b.total*100:0}%"></span>`).join('');
    $('limitUp').textContent=fmt(l.up,0);$('limitDown').textContent=fmt(l.down,0);$('advanceShare').textContent=b.advanceShare==null?'—':fmt(b.advanceShare*100,1)+'%';$('limitScope').textContent=l.scope;
    const v=d.turnover,intraday=d.session==='盘中快照';
    $('volumeMetrics').innerHTML=[[turnoverDate!==d.asOf?'历史成交额 '+turnoverDate:intraday?'当前累计成交额':'今日成交额',fmt(v.today/1e12)+' 万亿',''],[intraday?'当前累计较昨全日':'较上一交易日',pct(v.dayChangePct),tone(v.dayChangePct)],[intraday?'近5日比较（含盘中）':'近5日较此前5日',pct(v.fiveDayChangePct),tone(v.fiveDayChangePct)],['最近5日日均',fmt(v.recentFiveDayAverage/1e12)+' 万亿','']].map(([label,value,cls])=>`<div><small>${label}</small><b class="${cls}">${value}</b></div>`).join('');
    $('volumeChart').innerHTML=volumeSVG(v.days,v.recentFiveDayAverage);$('volumeScope').textContent=v.scope+' 黄色折线为滚动 5 日均量线（10 个交易日全覆盖），黄色虚线为最新 5 日均量参考线。';
    $('volumeRows').innerHTML=v.days.map(r=>`<tr><td>${r.date}</td><td>${fmt(r.shanghai/1e8)}</td><td>${fmt(r.shenzhen/1e8)}</td><td>${fmt(r.amount/1e8)}</td></tr>`).join('');
    sectorData=d.sectors;renderSectors();
  }
  function renderSectors(){
    if(!sectorData)return;const daily=sectorPeriod==='day',items=daily?sectorData.todayItems||[]:sectorData.items||[],metric=r=>daily?r.change:r.fiveDayChange,max=Math.max(...items.map(r=>Math.abs(metric(r))),1);
    $('sectorTitle').innerHTML=(daily?'当日领涨行业':'近5日领涨行业')+' <span>TOP 15</span>';
    document.querySelectorAll('#sectorPeriods button').forEach(b=>b.classList.toggle('selected',b.dataset.period===sectorPeriod));
    $('sectorWindow').textContent=items.length?(daily?items[0].endDate+' / 当日':items[0].startDate+' → '+items[0].endDate+' / 5个交易日'):'该周期榜单待刷新';
    $('sectorList').innerHTML=items.length?items.map((r,i)=>`<a class="sector-row" href="${sectorData.provider==='ths'?'https://q.10jqka.com.cn/thshy/detail/code/'+encodeURIComponent(r.code)+'/':sectorData.provider==='shenwan'?'https://www.swsresearch.com/institute_sw/allIndex/releasedIndex/releasedetail?code='+encodeURIComponent(r.code)+'&name='+encodeURIComponent(r.name):'https://quote.eastmoney.com/bk/90.'+esc(r.code)+'.html'}" target="_blank" rel="noopener"><span class="rank">${String(i+1).padStart(2,'0')}</span><div class="sector-name"><b>${esc(r.name)}</b><small>${esc(r.code)}</small></div><div class="sector-track"><i style="width:${Math.abs(metric(r))/max*100}%"></i></div><b class="${tone(metric(r))}">${pct(metric(r))}</b><small>${daily?'当日涨幅':'今日 '+pct(r.change)}</small><span class="sector-arrow">↗</span></a>`).join(''):'<p class="market-footnote">当日榜数据待刷新，不使用5日榜代替。</p>';
    $('sectorScope').textContent=sectorData.scope+' 共比较 '+sectorData.universe+' 个板块指数。';
  }
  $('sectorPeriods').onclick=e=>{const b=e.target.closest('[data-period]');if(b){sectorPeriod=b.dataset.period;renderSectors()}};

  let current=null,busy=false;
  const hasFullMa5=d=>d?.turnover?.days?.length===10&&d.turnover.days.every(r=>Number.isFinite(Number(r.ma5))&&Number(r.ma5)>0);
  function isCompleteTodayClose(d){
    if(!d||d.partialSource||d.session==='盘中快照')return false;
    const now=new Date(),today=now.toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
    const hm=now.toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour12:false}).slice(0,5);
    return hm>='15:05'&&d.asOf===today&&d.turnover?.days?.at(-1)?.date===today&&hasFullMa5(d)&&d.sectors?.items?.[0]?.endDate===today&&d.breadth?.total>0;
  }
  async function refresh(auto=false){
    if(busy)return;
    if(auto===true&&isCompleteTodayClose(current))return;
    busy=true;$('refreshMarket').disabled=true;$('refreshMarket').textContent='↻ 正在刷新…';
    try{const d=await window.MarketLive.refresh(current,message=>{$('marketState').textContent=message});if(current&&d.asOf<current.asOf){render(current);return;}render(d);current=d;window.RadarLive.cache.put('market',d)}
    catch(error){$('marketState').textContent='刷新失败 · 保留上次数据';$('marketAlert').textContent=error.message+'。当前仍为上次有效快照，可点击刷新重试。';}
    finally{busy=false;$('refreshMarket').disabled=false;$('refreshMarket').textContent='↻ 刷新数据';}}
  $('refreshMarket').onclick=()=>refresh(false);
  (async()=>{
    const cached=window.RadarLive.cache.get('market');
    if(cached){try{render(cached);current=cached}catch{}}
    try{
      const response=await fetch('./data/market.json',{cache:'no-store',signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw Error('快照暂不可用');
      const published=await response.json();
      const upgradeMa5=!hasFullMa5(current)&&hasFullMa5(published);
      if(!current||published.asOf>current.asOf||published.asOf===current.asOf&&(upgradeMa5||Date.parse(published.updatedAt)>Date.parse(current.updatedAt))){
        render(published);current=published;window.RadarLive.cache.put('market',published);
      }
    }catch{}
    window.RadarLive.onVisit(()=>refresh(true));
  })();
})();
