/* Each panel validates its trading day independently. */
(() => {
  'use strict';
  const symbols = {
    sh000001:'上证指数', sz399001:'深证成指', sz399006:'创业板指', sh000688:'科创50',
    sh000300:'沪深300', bj899050:'北证50', sh000016:'上证50', sh000905:'中证500'
  };
  const iso = d => d.slice(0,4) + '-' + d.slice(4,6) + '-' + d.slice(6,8);
  const cn = t => new Date(t).toLocaleDateString('sv-SE', {timeZone:'Asia/Shanghai'});
  const pool = (...args) => window.RadarLive.pool(...args);
  const sum = list => list.reduce((a,b) => a + b, 0);

  async function get(url, params = {}, text = false) {
    const target = new URL(url, location.href);
    for (const [k,v] of Object.entries(params)) target.searchParams.set(k,v);
    const retryable = ['d.10jqka.com.cn','vip.stock.finance.sina.com.cn','push2.eastmoney.com','push2delay.eastmoney.com'].includes(target.hostname);
    const maxAttempts = target.hostname === 'd.10jqka.com.cn' ? 3 : retryable ? 2 : 1;
    for (let attempt=0; ; attempt++) {
      try {
        if (attempt) target.searchParams.set('_',Date.now());
        const timeout = target.hostname === 'd.10jqka.com.cn' ? 8500 : 6500;
        const response = await fetch(target, {cache:'no-store',signal:AbortSignal.timeout(timeout)});
        if (!response.ok) throw Error('行情连接失败');
        return await (text ? response.text() : response.json());
      } catch (error) {
        if (attempt + 1 >= maxAttempts) throw error;
        await new Promise(resolve => setTimeout(resolve, 450 * (attempt + 1)));
      }
    }
  }

  async function ths(path) {
    const raw = await get('https://d.10jqka.com.cn/v6/line/' + path, {}, true);
    return JSON.parse(raw.slice(raw.indexOf('(') + 1, raw.lastIndexOf(')')));
  }

  function validateIndices(rows, minDate) {
    const date = rows[0]?.date;
    if (!date || date < minDate || date > cn(Date.now()) || rows.length !== 8 ||
        rows.some(r => r.date !== date || !(r.close > 0) || !Number.isFinite(r.change)) ||
        rows.slice(0,2).some(r => !(r.amount > 0))) throw Error('指数日期或覆盖不足');
    return rows;
  }

  async function indices(minDate) {
    const codes = Object.keys(symbols);
    try {
      const text = await get('https://qt.gtimg.cn/q=' + codes.join(','), {}, true);
      const byCode = new Map([...text.matchAll(/v_([a-z]{2}\d{6})="([^"]+)"/g)]
        .map(m => [m[1],m[2].split('~')]));
      return validateIndices(codes.map(symbol => {
        const f = byCode.get(symbol), stamp = f[30];
        if (!/^\d{14}$/.test(stamp) || f[2] !== symbol.slice(2)) throw Error();
        return {code:f[2],name:symbols[symbol],close:+f[3],change:+f[32],amount:+f[37]*10000,
          date:iso(stamp),time:stamp.slice(8,10)+':'+stamp.slice(10,12),provider:'腾讯'};
      }), minDate);
    } catch {}
    try {
      const secids = codes.map(k => (k.startsWith('sh')?'1.':'0.') + k.slice(2)).join(',');
      const {data} = await get('https://push2.eastmoney.com/api/qt/ulist.np/get',
        {fltt:2,secids,fields:'f12,f13,f14,f2,f3,f6,f124,f104,f105,f106'});
      return validateIndices(codes.map(symbol => {
        const r = Object.values(data.diff).find(q => q.f12 === symbol.slice(2));
        const ms = r.f124*1000;
        return {code:r.f12,name:symbols[symbol],date:cn(ms),close:+r.f2,change:+r.f3,amount:+r.f6,
          time:new Date(ms).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'}),
          provider:'东方财富'};
      }), minDate);
    } catch {
      const rows = await pool(codes, async symbol => {
        const {data} = await get('https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
          {param:symbol+',day,,,20,qfq'});
        const f = data[symbol].qt[symbol];
        if (f[2] !== symbol.slice(2) || !/^\d{14}$/.test(f[30])) throw Error('备用指数行情无效');
        return {code:f[2],name:symbols[symbol],date:iso(f[30]),time:f[30].slice(8,10)+':'+f[30].slice(10,12),
          close:+f[3],change:+f[32],amount:+f[37]*10000,provider:'腾讯证券'};
      });
      return validateIndices(rows,minDate);
    }
  }

  function breadth(rows, provider) {
    if (rows.length < 4500 || new Set(rows.map(r => r.code)).size !== rows.length)
      throw Error('全市场分页不完整');
    const values = rows.filter(r => +r.trade > 0 && r.changepercent != null && Number.isFinite(+r.changepercent));
    if (values.length < 4500) throw Error('涨跌样本不足');
    const up = values.filter(r => r.changepercent > 0).length;
    const down = values.filter(r => r.changepercent < 0).length;
    return {up,down,total:values.length,flat:values.length-up-down,universe:rows.length,
      advanceShare:up+down ? up/(up+down) : null,provider};
  }

  async function distribution(date) {
    try {
      // The stock-count endpoint disallows cross-origin requests in some browsers.
      // Use the first short page as the end marker and require unique ordered symbols.
      const page = i => get('https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData',
        {node:'hs_a',num:100,sort:'symbol',asc:1,page:i});
      const first = await page(1);
      if (first.length !== 100) throw Error();
      const rows = [...first];
      for (let i = 2; i < 80; i += 3) {
        const pages = await Promise.all(Array.from({length:3}, (_,j) => page(i+j)));
        for (const batch of pages) {
          if (batch !== null && !Array.isArray(batch)) throw Error();
          rows.push(...(batch || []));
          if (!batch || batch.length < 100) {
            if (!rows.at(-1)?.symbol?.startsWith('sz')) throw Error();
            return breadth(rows, '新浪');
          }
        }
      }
      throw Error();
    } catch {
      const page = async pn => (await get('https://push2.eastmoney.com/api/qt/clist/get',
        {pn,pz:100,np:1,fltt:2,invt:2,fid:'f12',po:1,
          fs:'m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048',fields:'f12,f2,f3,f124'})).data;
      const first = await page(1);
      if (!(first.total >= 4500 && first.total <= 10000)) throw Error();
      const pages = await pool(Array.from({length:Math.ceil(first.total/100)-1},(_,i)=>i+2),page,6);
      const rows = [first,...pages].flatMap(p => Object.values(p.diff));
      if (rows.length !== first.total) throw Error();
      return breadth(rows.filter(q=>cn(q.f124*1000)===date)
        .map(q=>({code:q.f12,trade:q.f2,changepercent:q.f3})), '东方财富');
    }
  }

  async function limits(date) {
    const compact = date.replaceAll('-','');
    try {
      const result = await Promise.all(['getTopicZTPool','getTopicDTPool'].map(async (name,i) => {
        const {data} = await get('https://push2ex.eastmoney.com/' + name,
          {ut:'7eea3edcaed734bea9cbfc24409ed989',dpt:'wz.ztzt',Pageindex:0,pagesize:1000,
            sort:i?'fund:asc':'fbt:asc',date:compact});
        if (String(data.qdate)!==compact || !Number.isInteger(data.tc) || data.tc<0) throw Error();
        return data.tc;
      }));
      return {up:result[0],down:result[1],scope:'东方财富涨跌停股池收录数，覆盖范围与全市场涨跌家数不同。'};
    } catch {
      const {data} = await get('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool',
        {page:1,limit:20,field:'199112,10',filter:'HS,GEM2STAR',order_field:330324,order_type:0,date:compact});
      const up = data.limit_up_count.today.num, down = data.limit_down_count.today.num;
      if (String(data.date)!==compact || !Number.isInteger(up) || !Number.isInteger(down)) throw Error();
      return {up,down,scope:'同花顺涨跌停池收录数，覆盖范围与全市场涨跌家数不同。'};
    }
  }

  function sentiment(b, l, indices) {
    if (b.advanceShare == null || l.up == null || l.down == null || !l.up && !l.down)
      return {label:'待判断',score:null};
    const movement = (indices[0].change + indices[1].change) / 2;
    const score = Math.round(100 * (.6*b.advanceShare + .25*l.up/(l.up+l.down) +
      .15*Math.max(0,Math.min(1,.5+movement/6))));
    return {score,label:score>=75?'活跃':score>=55?'偏强':score>=45?'分歧':score>=25?'偏弱':'低迷',
      method:'60% 上涨占比 + 25% 涨停池占比 + 15% 指数强弱。指数强弱取 0.5 加沪深平均涨幅百分数的六分之一，限制在 0 到 1。'};
  }

  async function turnover(indices) {
    const date = indices[0].date;
    const read = async i => {
      const code = i ? 'sz399001' : 'sh000001';
      try {
        const {data} = await get('https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
          {param:code+',day,,,20,qfq'});
        const list = data[code].day || data[code].qfqday;
        const rows = list.filter(r => r[0] < date && +r[8]>0).map(r=>[r[0],+r[8]*10000]);
        if (rows.length < 9) throw Error();
        return new Map(rows);
      } catch {
        const {data} = await ths('hs_' + (i?'399001':'1A0001') + '/00/last.js');
        return new Map(data.split(';').map(s=>s.split(',')).filter(r=>iso(r[0])<date && +r[6]>0)
          .map(r=>[iso(r[0]),+r[6]]));
      }
    };
    const [sh,sz] = await Promise.all([read(0),read(1)]);
    const dates = [...sh.keys()].filter(d=>sz.has(d)).sort().slice(-13);
    if (dates.length < 9 || Date.parse(date)-Date.parse(dates.at(-1))>15*86400000) throw Error();
    sh.set(date,indices[0].amount);
    sz.set(date,indices[1].amount);
    const full = dates.concat(date).map(d=>({date:d,shanghai:sh.get(d),shenzhen:sz.get(d),amount:sh.get(d)+sz.get(d)}));
    const start = full.length - 10;
    const days = full.slice(start).map((r,idx)=>{
      const gi = start + idx;
      const ma5 = gi >= 4 ? sum(full.slice(gi-4,gi+1).map(x=>x.amount))/5 : null;
      return ma5 != null ? {...r, ma5} : r;
    });
    const today = days[9].amount, recent = sum(days.slice(5).map(r=>r.amount)), prior = sum(days.slice(0,5).map(r=>r.amount));
    return {days,today,dayChangePct:(today/days[8].amount-1)*100,fiveDayChangePct:(recent/prior-1)*100,
      recentFiveDayAverage:recent/5,previousFiveDayAverage:prior/5,scope:'沪深主指数成交额合计，不含北交所。盘中为累计成交额。'};
  }

  async function eastmoneySectors(dates) {
    const endDate = dates.at(-1), priorDate = dates.at(-2), startDate = dates.at(-6);
    const loadTop = async fid => {
      for (const host of ['push2.eastmoney.com', 'push2delay.eastmoney.com']) {
        try {
          const {data} = await get(`https://${host}/api/qt/clist/get`, {
            pn: 1, pz: 30, np: 1, fltt: 2, invt: 2, fid, po: 1,
            fs: 'm:90+t:2+f:!50', fields: 'f12,f14,f2,f3,f109,f124'
          });
          const diff = Array.isArray(data?.diff) ? data.diff : Object.values(data?.diff || {});
          const valid = diff.filter(r => r.f12 && r.f14 && Number.isFinite(+r.f3) && Number.isFinite(+r.f109) && cn(+r.f124 * 1000) === endDate);
          if (valid.length >= 15) return {rows: valid.slice(0, 15), total: data.total || valid.length};
        } catch {}
      }
      throw Error('东财行业榜暂不可用');
    };
    const [dayTop, weekTop] = await Promise.all([loadTop('f3'), loadTop('f109')]);
    const mapRow = (r, isDay) => ({
      code: r.f12, name: r.f14,
      startDate: isDay ? priorDate : startDate, priorDate, endDate,
      change: +r.f3, fiveDayChange: +r.f109
    });
    return {
      provider: 'eastmoney',
      items: weekTop.rows.map(r => mapRow(r, false)),
      todayItems: dayTop.rows.map(r => mapRow(r, true)),
      universe: Math.max(dayTop.total, weekTop.total),
      cached: 0, missing: 0,
      scope: '东方财富行业板块实时排行（同花顺限流时自动切换，含细分行业层级）。'
    };
  }

  async function sectors(dates, seed) {
    try {
      const names = await get('./data/industry-codes.json');
      const compact = dates.slice(-6).map(d=>d.replaceAll('-',''));
      let cached = 0;
      const rows = await pool(Object.keys(names), async code => {
        const symbol = 'bk_' + code;
        let prior = new Map(seed?.history?.[code]);
        let close;
        try {
          const current = (await ths(symbol + '/00/today.js'))[symbol];
          if (current[1] !== compact[5] || !(+current[11] > 0)) throw Error();
          close = +current[11];
        } catch {
          close = prior.get(compact[5]);
          if (!(close > 0)) return null;
          cached++;
        }
        if (!compact.slice(0,5).every(d => prior.get(d)>0) || seed?.intraday && seed.items[0].endDate !== dates.at(-1)) {
          const {data} = await ths(symbol + '/00/last.js').catch(()=>({data:''}));
          prior = new Map(data.split(';').map(line=>line.split(',')).filter(r=>+r[5]>0).map(r=>[r[0],+r[4]]));
        }
        prior.set(compact[5], close);
        if (compact.some(d => !(prior.get(d)>0))) return null;
        return {code,name:names[code],startDate:dates.at(-6),priorDate:dates.at(-2),endDate:dates.at(-1),
          change:(close/prior.get(compact[4])-1)*100,
          fiveDayChange:(close/prior.get(compact[0])-1)*100,history:compact.map(d=>[d,prior.get(d)])};
      }, 3);
      const valid = rows.filter(Boolean);
      if (valid.length < Object.keys(names).length * .8 || cached === valid.length) throw Error();
      const history = Object.fromEntries(valid.map(r=>[r.code,r.history]));
      const ordered = valid.map(({history,...row})=>row);
      const items = [...ordered].sort((a,b)=>b.fiveDayChange-a.fiveDayChange).slice(0,15);
      const todayItems = ordered.sort((a,b)=>b.change-a.change).slice(0,15).map(r=>({...r,startDate:r.priorDate}));
      return {provider:'ths',history,items,todayItems,universe:valid.length, cached, missing:rows.length-valid.length,scope:'同花顺行业指数，按最新点位和同一交易日窗口计算。'};
    } catch {
      return eastmoneySectors(dates);
    }
  }

  async function refresh(seed, progress) {
    progress('正在核验沪深北指数…');
    const list = await indices(seed?.asOf || '');
    const date = list[0].date;
    const intraday = date === cn(Date.now()) && new Date(Date.now()+8*3600000).getUTCHours() < 15;
    progress(list[0].provider + '指数 ' + date + ' · 正在更新涨跌家数、成交额及行业榜…');
    const warnings = [];
    const retain = (name, fallback) => { warnings.push(name + '未刷新'); return fallback; };
    const volumes = turnover(list).catch(()=>retain('成交额',seed?.turnover));
    const [b,l,v,s] = await Promise.all([
      distribution(date).catch(()=>retain('涨跌家数',null)),
      limits(date).catch(()=>retain('涨跌停池',null)), volumes,
      volumes.then(v => {
        if (v?.days.at(-1).date !== date) throw Error();
        return sectors(v.days.map(r=>r.date),seed?.sectors).then(r=>({...r,intraday}));
      }).catch(()=>retain('行业榜',seed?.sectors))
    ]);
    if (!v || !s) throw Error('成交额或行业榜暂不可用');
    if (s.cached || s.missing) warnings.push('行业榜中 ' + s.cached + ' 个沿用当日数据，' + s.missing + ' 个缺失');
    const previous = seed?.asOf === date ? seed : null;
    const counts = b || previous?.breadth || {total:0,up:null,down:null,flat:null,advanceShare:null};
    const poolData = l || previous?.limits || {up:null,down:null,scope:'涨跌停数据待核验'};
    return {asOf:date,indices:list,turnover:v,sectors:s,breadth:counts,limits:poolData,
      sentiment:b && l ? sentiment(counts,poolData,list) : {label:'待判断',score:null},updatedAt:new Date().toISOString(),live:true,
      session:intraday?'盘中快照':'收盘快照',source:list[0].provider,
      partialSource:warnings.join('，')};
  }
  const api = {refresh,breadth,sentiment,validateIndices,eastmoneySectors};
  if (typeof module !== 'undefined') module.exports = api;
  else window.MarketLive = api;
})();
