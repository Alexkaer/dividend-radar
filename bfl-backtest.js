'use strict';

const MODEL_DEFS = [
  {key: 'A', label: '模型A·回踩M20企稳', short: '模型A · 踩M20'},
  {key: 'C', label: '模型C·回踩M10企稳', short: '模型C · 踩M10'},
  {key: 'B', label: '模型B·破M5重站企稳阳', short: '模型B · 站M5'},
  {key: 'K', label: '模型K·阳线反包企稳', short: '模型K · 反包'}
];

const DEFAULT_BT_FILTERS = {
  model: 'all',
  status: 'all',
  popFilter: 'all',
  entryDate: 'all',
  query: ''
};

function getModelKeys(trade) {
  if (Array.isArray(trade.modelKeys) && trade.modelKeys.length) return trade.modelKeys;
  const list = Array.isArray(trade.models) ? trade.models : [];
  return MODEL_DEFS.filter(d => list.some(m => String(m).includes('模型' + d.key))).map(d => d.key);
}

function applyLiveQuote(trade, quote) {
  if (trade.status !== 'open' || !quote || !(quote.price > 0)) return trade;
  const px = Number(quote.price);
  const entry = Number(trade.entryPrice);
  const stop = Number(trade.stopPrice);
  const target = Number(trade.targetPrice);
  const risk = entry - stop;
  const exits = Array.isArray(trade.exits) ? trade.exits : [];
  const realizedSum = exits.reduce((s, e) => s + Number(e.price) * Number(e.weight), 0);
  const realizedW = exits.reduce((s, e) => s + Number(e.weight), 0);
  const remW = Math.max(0, 1 - realizedW);
  const blended = realizedSum + remW * px;
  let liveNote = trade.exitReason || '持仓跟踪中';
  if (!exits.length) {
    if (px < stop) liveNote = '实时价低于止损位（待收盘确认）';
    else if (px >= target) liveNote = '盘中实时已达首目标（可减1/3）';
  }
  return {
    ...trade,
    livePrice: px,
    lastPrice: px,
    exitReason: liveNote,
    returnPct: entry > 0 ? Math.round((blended - entry) / entry * 10000) / 100 : trade.returnPct,
    rMultiple: risk > 0 ? Math.round((blended - entry) / risk * 100) / 100 : trade.rMultiple
  };
}

function filterTrades(trades, filters = {}) {
  const f = {...DEFAULT_BT_FILTERS, ...filters};
  const q = String(f.query || '').trim().toLowerCase();
  return (trades || []).filter(t => {
    if (f.model !== 'all' && !getModelKeys(t).includes(f.model)) return false;
    if (f.status === 'closed' && t.status !== 'win' && t.status !== 'loss') return false;
    if (f.status === 'win' && t.status !== 'win') return false;
    if (f.status === 'loss' && t.status !== 'loss') return false;
    if (f.status === 'open' && t.status !== 'open') return false;
    const rk = Number(t.popRank);
    const days = Number(t.popDays) || 0;
    if (f.popFilter === 'top50' && !(rk >= 1 && rk <= 50)) return false;
    if (f.popFilter === 'top50d3' && !(rk >= 1 && rk <= 50 && days >= 3)) return false;
    if (f.entryDate !== 'all' && t.entryDate !== f.entryDate) return false;
    if (q && !String(t.code || '').toLowerCase().includes(q) && !String(t.name || '').toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });
}

function summarizeTrades(trades) {
  const list = trades || [];
  const wins = list.filter(t => t.status === 'win');
  const losses = list.filter(t => t.status === 'loss');
  const opens = list.filter(t => t.status === 'open');
  const closed = [...wins, ...losses];
  const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  const round = (v, d = 2) => v == null ? null : Math.round(v * (10 ** d)) / (10 ** d);

  const winRate = closed.length ? round(wins.length / closed.length * 100, 1) : null;
  const avgWinPct = round(avg(wins.map(t => Number(t.returnPct) || 0)), 2);
  const avgLossPct = round(avg(losses.map(t => Number(t.returnPct) || 0)), 2);
  const avgReturnPct = round(avg(closed.map(t => Number(t.returnPct) || 0)), 2);
  const avgR = round(avg(closed.map(t => Number(t.rMultiple) || 0)), 2);
  const realizedRR = (avgWinPct != null && avgLossPct != null && avgLossPct < 0)
    ? round(avgWinPct / Math.abs(avgLossPct), 2)
    : null;
  const grossWin = wins.reduce((s, t) => s + Math.max(0, Number(t.returnPct) || 0), 0);
  const grossLoss = losses.reduce((s, t) => s + Math.abs(Math.min(0, Number(t.returnPct) || 0)), 0);
  const profitFactor = grossLoss > 0 ? round(grossWin / grossLoss, 2) : null;
  const avgHoldDays = round(avg(closed.map(t => Number(t.holdDays) || 0)), 1);
  let impliedKellyPct = null;
  if (winRate != null && realizedRR != null && realizedRR > 0) {
    const p = winRate / 100;
    impliedKellyPct = round(Math.max(0, p - (1 - p) / realizedRR) * 100, 1);
  }
  return {
    total: list.length,
    closed: closed.length,
    open: opens.length,
    wins: wins.length,
    losses: losses.length,
    winRate,
    avgWinPct,
    avgLossPct,
    avgReturnPct,
    avgR,
    realizedRR,
    profitFactor,
    avgHoldDays,
    impliedKellyPct
  };
}

function groupByModel(trades) {
  return MODEL_DEFS.map(def => {
    const subset = (trades || []).filter(t => getModelKeys(t).includes(def.key));
    return {...def, ...summarizeTrades(subset)};
  });
}

function groupByDate(trades) {
  const map = new Map();
  for (const t of (trades || [])) {
    if (!map.has(t.entryDate)) map.set(t.entryDate, []);
    map.get(t.entryDate).push(t);
  }
  return [...map.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, list]) => {
      const counts = {A: 0, C: 0, B: 0, K: 0};
      for (const t of list) {
        for (const k of getModelKeys(t)) {
          if (counts[k] != null) counts[k]++;
        }
      }
      return {date, counts, ...summarizeTrades(list)};
    });
}

function toCsv(trades) {
  const esc = v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const header = ['建仓日期', '当日优先排名', '当日候选总数', '优先度分值', '代码', '名称', '24h人气排名', '连续在榜天数', '20日涨停次数', '触发模型', '主模型',
    '买入收盘价', '止损价', '止损依据', '止损距(%)', '首目标价(≥2:1且≥5%)', '状态', '剩余仓位(%)', '平仓日期', '均卖/最新价', '分批卖出轨迹', '收益率(%)', 'R倍数', '持仓交易日'];
  const statusMap = {win: '盈利平仓', loss: '亏损平仓', open: '持仓中'};
  const lines = [header.join(',')];
  for (const t of (trades || [])) {
    const trail = Array.isArray(t.exits) && t.exits.length
      ? t.exits.map(e => `${e.date} ${e.label}@${e.price}`).join(' -> ')
      : (t.exitReason || '');
    lines.push([
      t.entryDate, t.dailyRank ?? '', t.dailyTotal ?? '', t.priority ?? '', t.code, t.name, t.popRank ?? '', t.popDays ?? 0, t.limitCount20 ?? '',
      (t.models || []).join(' / '), t.primaryModel || '',
      t.entryPrice, t.stopPrice, t.stopSource || '', t.riskPct, t.targetPrice,
      statusMap[t.status] || t.status, t.remainingPct ?? (t.status === 'open' ? 100 : 0), t.exitDate || '', t.exitPrice ?? t.lastPrice ?? '',
      trail, t.returnPct ?? '', t.rMultiple ?? '', t.holdDays ?? 0
    ].map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  (() => {
    const $ = id => document.getElementById(id);
    const fmt = (v, d = 2) => Number.isFinite(Number(v)) ? Number(v).toFixed(d) : '—';
    const fmtPct = (v, d = 2) => Number.isFinite(Number(v)) ? `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(d)}%` : '—';

    let dataset = null;
    let quotes = {};
    let activeTab = 'trades';
    let quoteBusy = false;

    function emUrl(code) {
      return `https://quote.eastmoney.com/${String(code).startsWith('6') ? 'sh' : 'sz'}${code}.html`;
    }

    function readFilters() {
      const fd = new FormData($('filters'));
      return {
        model: String(fd.get('model') || 'all'),
        status: String(fd.get('status') || 'all'),
        popFilter: String(fd.get('popFilter') || 'all'),
        entryDate: String(fd.get('entryDate') || 'all'),
        query: String(fd.get('query') || '')
      };
    }

    function liveTrades() {
      return (dataset?.trades || []).map(t => applyLiveQuote(t, quotes[t.code]));
    }

    function populateDateSelect(trades) {
      const sel = $('dateSelect');
      const current = sel.value || 'all';
      const dates = [...new Set((trades || []).map(t => t.entryDate))].sort((a, b) => b.localeCompare(a));
      sel.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = 'all';
      allOpt.textContent = `全部交易日（共 ${dates.length} 天）`;
      sel.append(allOpt);
      for (const d of dates) {
        const opt = document.createElement('option');
        opt.value = d;
        opt.textContent = d;
        sel.append(opt);
      }
      if ([...sel.options].some(o => o.value === current)) sel.value = current;
    }

    function renderKpis(stats) {
      const grid = $('kpiGrid');
      grid.replaceChildren();
      const add = (label, val, sub, cls = '') => {
        const box = document.createElement('div');
        box.className = 'bt-kpi';
        const sm = document.createElement('small');
        sm.textContent = label;
        const b = document.createElement('b');
        if (cls) b.className = cls;
        b.textContent = val;
        const sp = document.createElement('span');
        sp.textContent = sub;
        box.append(sm, b, sp);
        grid.append(box);
      };
      add(
        '回测样本总数',
        `${stats.total} 笔`,
        `已平仓 ${stats.closed}（胜 ${stats.wins} / 负 ${stats.losses}）· 持仓中 ${stats.open}`,
        'cyan'
      );
      add(
        '已平仓胜率',
        stats.winRate != null ? `${stats.winRate.toFixed(1)}%` : '—',
        stats.closed ? `对比 2:1 盈亏平衡线 33.3%（基准 40%）` : '暂无已平仓交易',
        stats.winRate != null ? (stats.winRate >= 40 ? 'up' : stats.winRate < 33.3 ? 'down' : '') : ''
      );
      add(
        '单笔期望 / 实测盈亏比',
        stats.avgReturnPct != null ? fmtPct(stats.avgReturnPct, 2) : '—',
        `实测盈亏比 ${stats.realizedRR != null ? stats.realizedRR.toFixed(2) + ':1' : '—'} · 均盈 ${fmtPct(stats.avgWinPct)} / 均亏 ${fmtPct(stats.avgLossPct)}`,
        stats.avgReturnPct != null ? (stats.avgReturnPct >= 0 ? 'up' : 'down') : ''
      );
      add(
        '期望 R 倍数 / 半凯利参考',
        stats.avgR != null ? `${stats.avgR > 0 ? '+' : ''}${stats.avgR.toFixed(2)}R` : '—',
        `半凯利参考 ${stats.impliedKellyPct != null ? (stats.impliedKellyPct / 2).toFixed(1) + '%' : '—'} · 均持仓 ${stats.avgHoldDays != null ? stats.avgHoldDays + ' 日' : '—'}`,
        stats.avgR != null ? (stats.avgR >= 0 ? 'up' : 'down') : ''
      );
    }

    function renderModelCards(baseTrades, activeModel) {
      const container = $('modelCards');
      container.replaceChildren();
      for (const m of groupByModel(baseTrades)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `bt-mcard m-${m.key}` + (activeModel === m.key ? ' active' : '');
        btn.onclick = () => {
          const sel = $('filters').elements.model;
          sel.value = sel.value === m.key ? 'all' : m.key;
          render();
        };
        const head = document.createElement('div');
        head.className = 'bt-mcard-head';
        const st = document.createElement('strong');
        st.textContent = m.short;
        const cnt = document.createElement('span');
        cnt.textContent = `${m.total} 笔（平 ${m.closed}）`;
        head.append(st, cnt);

        const rateRow = document.createElement('div');
        rateRow.className = 'bt-mcard-rate';
        const rb = document.createElement('b');
        if (m.winRate != null && m.winRate < 33.3) rb.className = 'low';
        rb.textContent = m.winRate != null ? `${m.winRate.toFixed(1)}%` : '—';
        const rsm = document.createElement('small');
        rsm.textContent = `胜 ${m.wins} / 负 ${m.losses} / 持 ${m.open}`;
        rateRow.append(rb, rsm);

        const bar = document.createElement('div');
        bar.className = 'bt-bar';
        const fill = document.createElement('i');
        if (m.winRate != null && m.winRate < 33.3) fill.className = 'low';
        fill.style.width = `${Math.min(100, Math.max(0, m.winRate || 0))}%`;
        bar.append(fill);

        const meta = document.createElement('div');
        meta.className = 'bt-mcard-stats';
        const addMeta = (k, v) => {
          const sp = document.createElement('span');
          sp.textContent = k + ' ';
          const b = document.createElement('b');
          b.textContent = v;
          sp.append(b);
          meta.append(sp);
        };
        addMeta('均收益', fmtPct(m.avgReturnPct));
        addMeta('盈亏比', m.realizedRR != null ? `${m.realizedRR.toFixed(2)}:1` : '—');
        addMeta('期望R', m.avgR != null ? `${m.avgR > 0 ? '+' : ''}${m.avgR.toFixed(2)}R` : '—');
        addMeta('均持仓', m.avgHoldDays != null ? `${m.avgHoldDays}日` : '—');

        btn.append(head, rateRow, bar, meta);
        container.append(btn);
      }
    }

    function renderTradesTable(rows) {
      const body = $('tradesBody');
      body.replaceChildren();
      if (!rows.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 10;
        td.style.textAlign = 'center';
        td.style.padding = '24px';
        td.style.color = '#8fa5b3';
        td.textContent = '当前筛选条件下无匹配回测记录。';
        tr.append(td);
        body.append(tr);
        return;
      }

      const statusText = {win: '盈利平仓', loss: '止损/亏损', open: '持仓中'};
      for (const t of rows) {
        const tr = document.createElement('tr');
        const td = txt => {
          const cell = document.createElement('td');
          cell.textContent = txt;
          return cell;
        };

        const dayTd = document.createElement('td');
        dayTd.textContent = t.entryDate;
        if (t.dailyRank) {
          const rkSub = document.createElement('span');
          rkSub.className = 'bt-code';
          rkSub.textContent = `当日 #${t.dailyRank}` + (t.dailyTotal ? ` / ${t.dailyTotal}` : '') + (t.priority != null ? ` · ${t.priority}分` : '');
          dayTd.append(rkSub);
        }
        tr.append(dayTd);

        const stockTd = document.createElement('td');
        const a = document.createElement('a');
        a.href = emUrl(t.code);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = t.name;
        stockTd.append(a);
        if (Number(t.popRank) > 0) {
          const p = document.createElement('span');
          p.className = 'bt-pop' + (Number(t.popRank) <= 50 && Number(t.popDays) >= 3 ? '' : ' soft');
          p.textContent = `24h#${t.popRank}` + (t.popDays ? `·${t.popDays}天` : '');
          stockTd.append(p);
        }
        const sub = document.createElement('span');
        sub.className = 'bt-code';
        sub.textContent = `${t.code} · 20日${t.limitCount20 || 3}板`;
        stockTd.append(sub);
        tr.append(stockTd);

        const mTd = document.createElement('td');
        const mWrap = document.createElement('div');
        mWrap.className = 'bt-models';
        for (const k of getModelKeys(t)) {
          const sp = document.createElement('span');
          sp.className = 'm-' + k;
          sp.textContent = MODEL_DEFS.find(d => d.key === k)?.short || ('模型' + k);
          mWrap.append(sp);
        }
        mTd.append(mWrap);
        tr.append(mTd);

        tr.append(td(fmt(t.entryPrice, 2)));

        const stopTd = document.createElement('td');
        stopTd.textContent = fmt(t.stopPrice, 2);
        const stopSub = document.createElement('span');
        stopSub.className = 'bt-code';
        stopSub.textContent = `-${fmt(t.riskPct, 2)}% · ${t.stopSource || ''}`;
        stopTd.append(stopSub);
        tr.append(stopTd);

        const targetTd = document.createElement('td');
        targetTd.textContent = fmt(t.targetPrice, 2);
        const tgSub = document.createElement('span');
        tgSub.className = 'bt-code';
        const gainPct = t.targetGainPct ?? (t.entryPrice > 0 ? ((t.targetPrice - t.entryPrice) / t.entryPrice * 100) : null);
        const rrVal = t.targetRR ?? (t.entryPrice > t.stopPrice ? ((t.targetPrice - t.entryPrice) / (t.entryPrice - t.stopPrice)) : null);
        tgSub.textContent = `+${fmt(gainPct, 1)}%` + (rrVal != null ? ` (${fmt(rrVal, 1)}:1)` : '');
        targetTd.append(tgSub);
        tr.append(targetTd);

        const stTd = document.createElement('td');
        const badge = document.createElement('span');
        badge.className = 'bt-status ' + t.status;
        if (t.status === 'open' && Number(t.remainingPct) > 0 && Number(t.remainingPct) < 100) {
          badge.textContent = `持仓 ${t.remainingPct === 67 ? '2/3' : '1/3'} (动态止盈中)`;
        } else {
          badge.textContent = statusText[t.status] || t.status;
        }
        const reason = document.createElement('span');
        reason.className = 'bt-reason';
        if (Array.isArray(t.exits) && t.exits.length) {
          reason.textContent = t.exits.map(e => `${e.date.slice(5)} ${e.label}@${fmt(e.price, 2)}`).join(' → ');
        } else {
          reason.textContent = (t.exitDate ? `${t.exitDate.slice(5)} · ` : '') + (t.exitReason || '');
        }
        stTd.append(badge, reason);
        tr.append(stTd);

        const pxTd = document.createElement('td');
        const showPx = t.exitPrice ?? t.lastPrice;
        pxTd.textContent = fmt(showPx, 2);
        if (t.status === 'open') {
          const pxSub = document.createElement('span');
          pxSub.className = 'bt-code';
          pxSub.textContent = t.livePrice ? '实时价' : `${t.lastDate || ''} 收盘`;
          pxTd.append(pxSub);
        }
        tr.append(pxTd);

        const retTd = document.createElement('td');
        const retVal = Number(t.returnPct);
        const retSpan = document.createElement('span');
        retSpan.className = 'bt-ret ' + (retVal > 0 ? 'up' : retVal < 0 ? 'down' : 'flat');
        retSpan.textContent = fmtPct(retVal, 2);
        const rSub = document.createElement('span');
        rSub.className = 'bt-code';
        rSub.textContent = Number.isFinite(Number(t.rMultiple)) ? `${Number(t.rMultiple) > 0 ? '+' : ''}${Number(t.rMultiple).toFixed(2)}R` : '—';
        retTd.append(retSpan, rSub);
        tr.append(retTd);

        tr.append(td(`${t.holdDays ?? 0} 日`));
        body.append(tr);
      }
    }

    function renderDailyTable(rows) {
      const body = $('dailyBody');
      body.replaceChildren();
      const days = groupByDate(rows);
      $('tabDailyCnt').textContent = String(days.length);
      for (const d of days) {
        const tr = document.createElement('tr');
        const dayTd = document.createElement('td');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bt-day-link';
        btn.textContent = d.date;
        btn.onclick = () => {
          $('dateSelect').value = d.date;
          setTab('trades');
          render();
        };
        dayTd.append(btn);
        tr.append(dayTd);
        for (const val of [
          String(d.total),
          String(d.counts.A),
          String(d.counts.C),
          String(d.counts.B),
          String(d.counts.K),
          String(d.wins),
          String(d.losses),
          String(d.open),
          d.winRate != null ? `${d.winRate.toFixed(1)}%` : '—',
          fmtPct(d.avgReturnPct, 2)
        ]) {
          const cell = document.createElement('td');
          cell.textContent = val;
          tr.append(cell);
        }
        body.append(tr);
      }
    }

    function setTab(tab) {
      activeTab = tab;
      const isTrades = tab === 'trades';
      $('tabTrades').classList.toggle('active', isTrades);
      $('tabDaily').classList.toggle('active', !isTrades);
      $('tabTrades').setAttribute('aria-selected', String(isTrades));
      $('tabDaily').setAttribute('aria-selected', String(!isTrades));
      $('tradesPanel').hidden = !isTrades;
      $('dailyPanel').hidden = isTrades;
    }

    function render() {
      if (!dataset) return;
      const all = liveTrades();
      const filters = readFilters();
      // Model cards reflect popFilter/status/entryDate/query without model self-filtering
      const modelBase = filterTrades(all, {...filters, model: 'all'});
      const filtered = filterTrades(all, filters);
      const stats = summarizeTrades(filtered);

      $('date').textContent = dataset.asOf || '—';
      $('stamp').textContent = dataset.generatedAt
        ? `区间 ${dataset.dateRange?.[0] || '—'} ~ ${dataset.dateRange?.[1] || '—'} · 共 ${dataset.recordedDays || 0} 个交易日`
        : '本地回测快照';
      $('ruleLine').textContent = `${dataset.entryRule || ''}；${dataset.exitRule || ''}（规则版本：${dataset.ruleVersion || '—'}）`;
      $('count').textContent = `当前筛选 ${filtered.length} / 总计 ${all.length} 笔`;
      $('tabTradesCnt').textContent = String(filtered.length);

      renderKpis(stats);
      renderModelCards(modelBase, filters.model);
      renderTradesTable(filtered);
      renderDailyTable(filtered);
    }

    async function refreshOpenQuotes() {
      if (quoteBusy || !dataset) return;
      const openCodes = [...new Set((dataset.trades || []).filter(t => t.status === 'open').map(t => t.code))];
      if (!openCodes.length) {
        $('notice').textContent = '当前没有持仓中的记录需要刷新实时行情。';
        return;
      }
      quoteBusy = true;
      $('refreshQuotes').disabled = true;
      $('notice').textContent = `正在刷新 ${openCodes.length} 只持仓中标的的实时行情…`;
      const next = {};
      try {
        for (let i = 0; i < openCodes.length; i += 50) {
          const batch = openCodes.slice(i, i + 50);
          let rows = null;
          for (const host of ['push2.eastmoney.com', 'push2delay.eastmoney.com']) {
            try {
              const url = new URL(`https://${host}/api/qt/ulist.np/get`);
              url.search = new URLSearchParams({
                secids: batch.map(c => (c.startsWith('6') ? '1.' : '0.') + c).join(','),
                fltt: '2', fields: 'f12,f2,f3,f124', _: String(Date.now())
              });
              const resp = await fetch(url, {cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000)});
              if (!resp.ok) throw Error('quote');
              const body = await resp.json();
              if (body.rc !== 0 || !body.data?.diff) throw Error('quote');
              rows = Array.isArray(body.data.diff) ? body.data.diff : Object.values(body.data.diff);
              break;
            } catch {}
          }
          if (!rows && window.RadarTencentQuotes) {
            try { rows = await window.RadarTencentQuotes(batch); } catch {}
          }
          if (!rows) continue;
          for (const r of rows) {
            const px = Number(r.f2);
            if (batch.includes(r.f12) && Number.isFinite(px) && px > 0) {
              next[r.f12] = {price: px, change: Number(r.f3)};
            }
          }
        }
        quotes = next;
        render();
        $('notice').textContent = `已刷新 ${Object.keys(quotes).length}/${openCodes.length} 只持仓标的实时行情（仅作盘中浮盈亏参考，正式结算以收盘 OHLC 为准）。`;
      } finally {
        quoteBusy = false;
        $('refreshQuotes').disabled = false;
      }
    }

    function exportCsv() {
      if (!dataset) return;
      const filtered = filterTrades(liveTrades(), readFilters());
      const csv = toCsv(filtered);
      const blob = new Blob([csv], {type: 'text/csv;charset=utf-8'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bfl-backtest-${dataset.asOf || 'latest'}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function init() {
      try {
        const resp = await fetch(new URL('data/bfl-backtest.json', location.href), {cache: 'no-store', credentials: 'omit'});
        if (!resp.ok) throw Error('读取回测数据失败');
        dataset = await resp.json();
        populateDateSelect(dataset.trades || []);
        $('screen').hidden = false;
        render();
        $('notice').textContent = `已加载 ${dataset.recordedDays || 0} 个交易日、共 ${(dataset.trades || []).length} 笔回测记录（每日仅买优先度前 ${dataset.dailyTopN || 5} 只 · 最新收盘 ${dataset.asOf || '—'}）。`;
      } catch (err) {
        $('notice').textContent = `暂无法读取回测台账（${err?.message || '网络异常'}），请稍后重试。`;
      }
    }

    $('filters').addEventListener('input', render);
    $('filters').addEventListener('change', render);
    $('reset').addEventListener('click', () => {
      $('filters').reset();
      render();
    });
    $('tabTrades').addEventListener('click', () => setTab('trades'));
    $('tabDaily').addEventListener('click', () => setTab('daily'));
    $('refreshQuotes').addEventListener('click', refreshOpenQuotes);
    $('exportCsv').addEventListener('click', exportCsv);
    init();
  })();
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    MODEL_DEFS,
    DEFAULT_BT_FILTERS,
    getModelKeys,
    applyLiveQuote,
    filterTrades,
    summarizeTrades,
    groupByModel,
    groupByDate,
    toCsv
  };
}
