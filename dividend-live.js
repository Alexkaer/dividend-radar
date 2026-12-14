/* Live A-share dividend screen for a static site. No API keys or proxy required. */
(() => {
  'use strict';
  const CAP = 50e9;
  const EM = 'https://push2.eastmoney.com/api/qt/';
  const SINA = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.';
  const fields = 'f12,f13,f14,f2,f3,f20,f23,f115,f124';
  const day = ms => new Date(ms).toLocaleDateString('sv-SE', {timeZone:'Asia/Shanghai'});
  const startOf = date => day(Date.parse(date + 'T12:00:00Z') - 365 * 86400000);
  const num = x => x == null || x === '' || !Number.isFinite(+x) ? null : +x;
  const secid = code => (code.startsWith('6') ? '1.' : '0.') + code;
  const valid = q => q && /^\d{6}$/.test(q.f12) && q.f14 && num(q.f2) > 0 &&
    num(q.f20) > 0 && num(q.f124) > 0 && +q.f124 <= Date.now() / 1000 + 600;
  const timestamp = d => Date.parse(d.replace(' ', 'T') + '+08:00') / 1000;
  const unique = rows => new Set(rows.map(q => q.f12)).size === rows.length;

  async function get(url, params = {}, asText = false) {
    const target = new URL(url, location.href);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    const r = await fetch(target, {cache:'no-store', signal:AbortSignal.timeout(6500)});
    if (!r.ok) throw Error('行情接口暂不可用');
    return asText ? r.text() : r.json();
  }

  async function ths(code, type) {
    const path = type === 'line' ? 'line/hs_' + code + '/01' : 'realhead/hs_' + code;
    const raw = await get('https://d.10jqka.com.cn/v6/' + path + '/last.js', {}, true);
    // Parse the wrapped JSON as data, without running the remote script.
    return JSON.parse(raw.slice(raw.indexOf('(') + 1, raw.lastIndexOf(')')));
  }

  async function thsQuote(code) {
    const {items:r} = await ths(code, 'quote');
    if (r[5] !== code || !r.updateTime) throw Error('同花顺代码或时间错误');
    return {f12:code, f14:r.name, f2:num(r[10]), f3:num(r[199112]), f20:num(r[3541450]),
      f124:timestamp(r.updateTime), provider:'同花顺'};
  }

  async function listQuotes(codes) {
    const {data} = await get(EM + 'ulist.np/get',
      {fltt:2, invt:2, secids:codes.map(secid).join(','), fields});
    return Object.values(data.diff).map(r => ({...r, provider:'东方财富'}));
  }

  // Missing or stale symbols are retried individually, even on a successful HTTP response.
  async function batch(codes, api, previous = new Map(), allowSingle = true) {
    const result = new Map();
    const pending = () => codes.filter(c => !result.has(c));
    function accept(rows, provider) {
      for (const q of rows) {
        if (!valid(q) || !codes.includes(q.f12) || result.has(q.f12) ||
            +q.f124 < (previous.get(q.f12)?.quoteTime || 0)) continue;
        result.set(q.f12, {...q, provider:q.provider || provider});
      }
    }
    try { accept(await api.tencentQuotes(codes), '腾讯'); } catch {}
    if (pending().length) {
      try { accept(await listQuotes(pending()), '东方财富'); } catch {}
    }
    if (allowSingle && pending().length) {
      await api.pool(pending(), async c => {
        try { accept([await thsQuote(c)], '同花顺'); } catch {}
      }, 4);
    }
    return [...result.values()];
  }

  async function quick(seed, api) {
    const prior = new Map(seed.stocks.map(s => [s.code, s]));
    const codes = [...prior.keys()];
    const rows = await batch(codes, api, prior);
    if (!rows.length) throw Error('当前名单行情不可用');
    const date = day(Math.max(...rows.map(q => q.f124)) * 1000);
    const events = new Map(seed.stocks.map(s => [s.code, s.dividends]));
    const result = select(rows, events, date, seed);
    if (!result.length) throw Error('当前名单暂无有效行情');
    return {...seed, stocks:result, partial:true, source:sources(rows), quoteAt:Math.max(...result.map(s => s.quoteTime)),
      warnings:['仅复核原名单 ' + rows.length + '/' + codes.length + ' 只，分红资料截至 ' + seed.windowEnd]};
  }

  async function indexDate() {
    const text = await get('https://qt.gtimg.cn/q=sh000001', {}, true);
    const stamp = text.split('~')[30];
    if (!/^\d{14}$/.test(stamp)) throw Error('无法核实交易日');
    return stamp.slice(0,4) + '-' + stamp.slice(4,6) + '-' + stamp.slice(6,8);
  }

  async function ranked(provider, progress) {
    const east = provider === '东方财富';
    const [date, count] = east ? [null, null] : await Promise.all([
      indexDate().catch(async () => (await thsQuote('600000')).f124 * 1000).then(x => typeof x === 'string' ? x : day(x)),
      get(SINA + 'getHQNodeStockCount', {node:'hs_a'}).catch(() => null)
    ]);
    let total = num(count);
    const rows = [];
    // Stop only after crossing the cap threshold in descending order.
    for (let page = 1; page <= 60; page++) {
      progress?.(provider + ' · 按总市值核验行情，第 ' + page + ' 页');
      let items;
      if (east) {
        const {data} = await get(EM + 'clist/get', {pn:page, pz:100, np:1, fltt:2, invt:2,
          fid:'f20', po:1, fs:'m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048', fields});
        total = num(data.total);
        items = Object.values(data.diff).map(r => ({...r,provider}));
      } else {
        const records = await get(SINA + 'getHQNodeData', {node:'hs_a', num:100, sort:'mktcap', asc:0, page});
        items = records.map(r => ({f12:r.code, f14:r.name, f2:num(r.trade), f3:num(r.changepercent),
          f20:num(r.mktcap) * 10000, f23:num(r.pb), f124:timestamp(date + ' ' + r.ticktime), provider}));
      }
      if (items.length !== 100 || items.some((q,i) => !num(q.f20) || (i && +q.f20 > +items[i-1].f20)))
        throw Error('市值排序或分页异常');
      rows.push(...items.filter(q => +q.f20 > CAP));
      if (items.at(-1).f20 <= CAP) {
        if (rows.length < 100 || !unique(rows) || (total && total < 4500)) throw Error('行情覆盖不足');
        const quotes = rows.filter(valid);
        if (quotes.length < rows.length * 0.95) throw Error('有效行情不足');
        return {quotes, total, provider, missing:rows.length - quotes.length};
      }
    }
    throw Error('未找到市值边界');
  }

  async function market(base, api, progress, floor) {
    for (const provider of ['新浪','东方财富']) {
      try {
        const result = await ranked(provider, progress);
        if (day(Math.max(...result.quotes.map(q => +q.f124)) * 1000) >= floor) return result;
      } catch {}
    }
    // A batch feed needs explicit codes. Never use just yesterday's qualifying stocks.
    const reserve = await base;
    if (!reserve?.universe || reserve.universe.length < 4500) throw Error('缺少市场代码表');
    const codes = Object.keys(reserve.events);
    const chunks = [];
    for (let i = 0; i < codes.length; i += 60) chunks.push(codes.slice(i, i + 60));
    progress?.('腾讯 / 东方财富 · 正在逐批复核派息公司');
    const read = r => batch(r, api, new Map(), false);
    const first = await read(chunks.shift());
    if (!first.length) throw Error('批量行情暂不可用');
    const quotes = first.concat((await api.pool(chunks, read, 4)).flat());
    if (!unique(quotes) || quotes.length < codes.length * 0.98) throw Error('批量行情覆盖不足');
    return {quotes, total:reserve.universe.length, provider:sources(quotes), missing:codes.length-quotes.length,
      limited:reserve.asOf};
  }

  function records(rows, date) {
    const seen = new Set(), events = new Map(), start = startOf(date);
    for (const r of rows) {
      const code = r.SECURITY_CODE, ex = r.EX_DIVIDEND_DATE.slice(0,10);
      const key = [code,ex,r.REPORT_DATE].join('/');
      if (seen.has(key) || ex <= start || ex > date) throw Error('分红重复或越界');
      seen.add(key);
      if (!(num(r.PRETAX_BONUS_RMB) > 0)) continue;
      if (!events.has(code)) events.set(code, []);
      events.get(code).push({date:ex,cash:r.PRETAX_BONUS_RMB/10,plan:r.IMPL_PLAN_PROFILE});
    }
    return events;
  }

  async function dividends(date, api, base) {
    for (const host of ['datacenter-web.eastmoney.com','datacenter.eastmoney.com']) {
      try {
        const read = async pageNumber => {
          const {result} = await get('https://' + host + '/api/data/v1/get', {
            reportName:'RPT_SHAREBONUS_DET', pageSize:500, pageNumber,
            sortColumns:'EX_DIVIDEND_DATE,SECURITY_CODE,REPORT_DATE', sortTypes:'-1,1,-1',
            columns:'SECURITY_CODE,PRETAX_BONUS_RMB,EX_DIVIDEND_DATE,IMPL_PLAN_PROFILE,REPORT_DATE',
            filter:"(EX_DIVIDEND_DATE>'" + startOf(date) + "')(EX_DIVIDEND_DATE<='" + date + "')(ASSIGN_PROGRESS=\"实施分配\")"
          });
          if (!result?.data?.length || result.pages > 50) throw Error('分红分页异常');
          return result;
        };
        const first = await read(1);
        const rest = await api.pool(Array.from({length:first.pages - 1}, (_,i) => i+2), read);
        const rows = first.data.concat(...rest.map(x => x.data));
        if (rows.length !== first.count || rows.length < 1000) throw Error('分红记录不足');
        return {events:records(rows,date), count:rows.length, asOf:date};
      } catch {}
    }
    const cached = await base;
    if (!cached?.events || cached.asOf > date || Object.keys(cached.events).length < 1000)
      throw Error('分红源不可用');
    const events = new Map(Object.entries(cached.events).map(([code, list]) =>
      [code, list.map(([date,cash]) => ({date,cash,plan:'每股税前派息 ' + cash + ' 元'}))]));
    return {events, count:cached.count, asOf:cached.asOf, cached:true};
  }

  function select(rows, events, date, seed) {
    const start = startOf(date);
    const prior = new Map((seed?.stocks || []).map(s => [s.code, s]));
    const stocks = [];
    for (const q of rows) {
      if (!valid(q) || q.f20 <= CAP || day(q.f124 * 1000) !== date) continue;
      const code = q.f12, old = prior.get(code);
      if (old?.quoteTime > q.f124) continue;
      const dividends = (events.get(code) || []).filter(r => r.date > start && r.date <= date && num(r.cash) > 0);
      const cash = Math.round(dividends.reduce((s,r) => s + +r.cash, 0) * 1e8) / 1e8;
      if (cash * 100 <= q.f2 * 5) continue;
      const technical = old?.technical;
      stocks.push({code, name:q.f14, market:code.startsWith('6')?'沪市':/^[489]/.test(code)?'北交所':'深市',
        price:+q.f2, change:num(q.f3), cap:+q.f20, quoteTime:+q.f124, quoteSource:q.provider,
        yieldRate:+(cash / q.f2 * 100).toFixed(4), cash, dividends,
        pe:num(q.f115) ?? old?.pe, pb:num(q.f23) ?? old?.pb,
        ownership:old?.ownership, fundamentals:old?.fundamentals,
        technical:technical && (technical.asOf === date ? technical : {...technical,status:'incomplete'})});
    }
    return stocks.sort((a,b) => b.yieldRate - a.yieldRate);
  }

  function sources(rows) {
    return [...new Set(rows.map(r => r.provider).filter(Boolean))].join(' / ');
  }

  async function history(stock, api, date) {
    const code = stock.code;
    try {
      const data = await ths(code, 'line');
      const bars = data.data.split(';').filter(Boolean).map(row => {
        const fields = row.split(',');
        return {date:fields[0].replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'), close:num(fields[4])};
      }).filter(b => b.date < date && b.close > 0);
      if (data.today !== date.replaceAll('-','') || !bars.length ||
          Date.parse(date) - Date.parse(bars.at(-1).date) > 15 * 86400000) throw Error();
      bars.push({date,close:stock.price});
      const result = api.technical(bars, date);
      if (result.status !== 'ok') throw Error();
      return {...result,source:'同花顺前复权日K，末日使用最新价，周线按自然周聚合'};
    } catch {
      const {data} = await get('https://push2his.eastmoney.com/api/qt/stock/kline/get', {
        secid:secid(code), klt:101, fqt:1, lmt:320, end:20500101,
        fields1:'f1,f2,f3,f4,f5,f6', fields2:'f51,f52,f53,f54,f55,f56,f57,f58,f59'});
      const bars = data.klines.map(line => line.split(',')).map(r => ({date:r[0],close:num(r[2])}));
      if (bars.at(-1)?.date === date) bars.at(-1).close = stock.price;
      return api.technical(bars, date);
    }
  }

  let lastCash;
  async function refresh(seed, progress, preview, lightweight, api) {
    const base = get('./data/dividend-base.json').catch(() => null);
    const floor = seed?.quoteAt ? day(seed.quoteAt * 1000) : '';
    const quickResult = seed?.stocks?.length ? quick(seed,api).catch(() => null) : Promise.resolve(null);
    let finished = false;
    quickResult.then(d => { if (d && !finished) preview?.(d); });
    try {
      const marketData = await market(base, api, progress, floor);
      const {quotes, limited, missing, provider} = marketData;
      const date = day(Math.max(...quotes.map(q => +q.f124)) * 1000);
      if (date < floor) throw Error('行情日期滞后');
      progress?.('正在核验近 365 天实施分红…');
      const cash = lightweight && lastCash?.asOf === date && !lastCash.cached
        ? lastCash : await dividends(date, api, base);
      lastCash = cash;
      const stocks = select(quotes, cash.events, date, seed);
      if (!stocks.length) throw Error('全市场筛选异常为空');
      const warnings = [];
      if (limited) warnings.push('按 ' + limited + ' 的派息公司名单复核');
      if (missing) warnings.push('缺少 ' + missing + ' 只有效行情');
      if (cash.cached) warnings.push('使用备用分红记录，核验至 ' + cash.asOf);
      const snapshot = {stocks, live:true, source:provider, updatedAt:new Date().toISOString(),
        method:seed?.method || '过去 365 天已除息税前现金分红之和 ÷ 最新价。',
        quoteAt:Math.max(...stocks.map(s => s.quoteTime)), windowStart:startOf(date), windowEnd:date,
        dividendRecords:cash.count, dividendAsOf:cash.asOf, universe:marketData.total || quotes.length,
        coverageLabel:marketData.total ? '全市场代码数' : '市值达标数', warnings};
      finished = true;
      preview?.(snapshot);
      if (lightweight) return snapshot;
      progress?.(provider + '行情已更新，核验财报与日周线…');
      let gaps = 0;
      await Promise.all([
        api.ownership(stocks).catch(() => warnings.push('国资资料未更新')),
        api.fundamentals(stocks).catch(() => warnings.push('财报未更新')),
        api.pool(stocks, async s => {
          try { s.technical = await history(s, api, date); }
          catch { gaps++; }
        }, 5)
      ]);
      if (gaps) warnings.push(gaps + ' 只历史指标未更新');
      return snapshot;
    } catch (error) {
      const partial = await quickResult;
      if (partial) return partial;
      throw error;
    } finally { finished = true; }
  }

  const exported = {refresh,select,records,batch,ranked,day};
  if (typeof module !== 'undefined') module.exports = exported;
  else window.DividendLive = exported;
})();
