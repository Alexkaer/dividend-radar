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
  gateFilter: 'noEuphoria',
  changeFilter: 'all',
  popFilter: 'all',
  entryDate: 'all',
  query: ''
};

const DEFAULT_CAPITAL = {
  capital: 100000,
  allocPct: 20,
  cashMode: 'realistic'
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
    const isDnBlocked = Boolean(t.gateBlocked || Number(t.dayLimitDown) > 10);
    const isEuphoria = Boolean(t.euphoriaBlocked || (Number(t.dayLimitUp) >= 85 && Number(t.dayLimitDown) <= 1));
    if (f.gateFilter === 'noEuphoria' && isEuphoria) return false;
    if (f.gateFilter === 'dn10' && isDnBlocked) return false;
    if (f.gateFilter === 'both' && (isEuphoria || isDnBlocked)) return false;
    const chg = Number(t.entryChange);
    if (f.changeFilter === 'green' && Number.isFinite(chg) && !(chg < 0)) return false;
    if (f.changeFilter === 'le2' && Number.isFinite(chg) && !(chg <= 2.0)) return false;
    const rk = Number(t.popRank);
    const days = Number(t.popDays) || 0;
    if (f.popFilter === 'top30' && !(rk >= 1 && rk <= 30)) return false;
    if (f.popFilter === 'top30d3' && !(rk >= 1 && rk <= 30 && days >= 3)) return false;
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
  const list = (trades || []).filter(t => !t.skipped);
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

  const realizedPnl = round(closed.reduce((s, t) => s + (Number(t.pnlYuan) || 0), 0), 2);
  const unrealizedPnl = round(opens.reduce((s, t) => s + (Number(t.pnlYuan) || 0), 0), 2);
  const totalPnl = round(realizedPnl + unrealizedPnl, 2);
  const avgWinYuan = round(avg(wins.map(t => Number(t.pnlYuan) || 0)), 0);
  const avgLossYuan = round(avg(losses.map(t => Number(t.pnlYuan) || 0)), 0);
  const skippedCount = (trades || []).filter(t => t.skipped).length;

  return {
    total: list.length,
    rawTotal: (trades || []).length,
    skippedCount,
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
    impliedKellyPct,
    realizedPnl,
    unrealizedPnl,
    totalPnl,
    avgWinYuan,
    avgLossYuan
  };
}

function simulatePortfolio(trades, options = {}) {
  const initialCapital = Math.max(10000, Number(options.capital) || DEFAULT_CAPITAL.capital);
  const allocPct = Math.min(100, Math.max(5, Number(options.allocPct) || DEFAULT_CAPITAL.allocPct)) / 100;
  const cashMode = options.cashMode || DEFAULT_CAPITAL.cashMode;
  const list = trades || [];

  if (cashMode === 'independent') {
    const enriched = list.map(t => {
      const entry = Number(t.entryPrice) || 0;
      const budget = initialCapital * allocPct;
      const shares = entry > 0 ? Math.floor(budget / entry / 100) * 100 : 0;
      const buyAmount = Math.round(shares * entry * 100) / 100;
      const pnlYuan = Math.round(buyAmount * ((Number(t.returnPct) || 0) / 100) * 100) / 100;
      return {...t, shares, buyAmount, pnlYuan, skipped: shares <= 0, skipReason: shares <= 0 ? '单手超单笔预算' : ''};
    });
    // Build chronological cumulative P&L curve by exit/last date
    const pnlByDate = new Map();
    for (const t of enriched) {
      const d = t.exitDate || t.lastDate || t.entryDate;
      pnlByDate.set(d, (pnlByDate.get(d) || 0) + (t.pnlYuan || 0));
    }
    const dates = [...pnlByDate.keys()].sort();
    let cum = 0;
    let peak = initialCapital;
    let maxDdYuan = 0;
    let maxDdPct = 0;
    const curve = [];
    for (const d of dates) {
      cum += pnlByDate.get(d);
      const eq = Math.round((initialCapital + cum) * 100) / 100;
      if (eq > peak) peak = eq;
      const ddY = peak - eq;
      const ddP = peak > 0 ? (ddY / peak) * 100 : 0;
      if (ddY > maxDdYuan) { maxDdYuan = ddY; maxDdPct = ddP; }
      curve.push({date: d, equity: eq, pnl: Math.round(cum * 100) / 100});
    }
    const totalPnl = Math.round(enriched.reduce((s, t) => s + (t.pnlYuan || 0), 0) * 100) / 100;
    const realizedPnl = Math.round(enriched.filter(t => t.status !== 'open').reduce((s, t) => s + (t.pnlYuan || 0), 0) * 100) / 100;
    const unrealizedPnl = Math.round(enriched.filter(t => t.status === 'open').reduce((s, t) => s + (t.pnlYuan || 0), 0) * 100) / 100;
    return {
      initialCapital,
      cashMode,
      allocPct: allocPct * 100,
      trades: enriched,
      finalEquity: Math.round((initialCapital + totalPnl) * 100) / 100,
      totalPnl,
      totalReturnPct: Math.round((totalPnl / initialCapital) * 10000) / 100,
      realizedPnl,
      unrealizedPnl,
      cashLeft: null,
      openValue: Math.round(enriched.filter(t => t.status === 'open').reduce((s, t) => s + t.buyAmount * ((t.remainingPct ?? 100) / 100), 0) * 100) / 100,
      maxDrawdownYuan: Math.round(maxDdYuan * 100) / 100,
      maxDrawdownPct: Math.round(maxDdPct * 100) / 100,
      curve
    };
  }

  // Realistic 10W rolling cash pool simulation: strictly chronological, never exceeds cash
  const dateSet = new Set();
  for (const t of list) {
    if (t.entryDate) dateSet.add(t.entryDate);
    if (t.exitDate) dateSet.add(t.exitDate);
    if (t.lastDate) dateSet.add(t.lastDate);
    for (const e of (t.exits || [])) if (e.date) dateSet.add(e.date);
  }
  const allDates = [...dateSet].sort();

  const entriesByDate = new Map();
  for (const t of list) {
    if (!entriesByDate.has(t.entryDate)) entriesByDate.set(t.entryDate, []);
    entriesByDate.get(t.entryDate).push(t);
  }
  for (const arr of entriesByDate.values()) {
    arr.sort((a, b) => (a.dailyRank || 99) - (b.dailyRank || 99) || (b.priority || 0) - (a.priority || 0) || String(a.code).localeCompare(String(b.code)));
  }

  let cash = initialCapital;
  const active = new Map(); // id -> {trade, buyAmount, shares, remainingW, realizedProceeds}
  const resultMap = new Map();
  let peak = initialCapital;
  let maxDdYuan = 0;
  let maxDdPct = 0;
  const curve = [];

  for (const d of allDates) {
    // 1. Settle any tranche exits occurring on day d
    for (const [id, pos] of [...active.entries()]) {
      const t = pos.trade;
      const dayExits = (t.exits || []).filter(e => e.date === d);
      for (const e of dayExits) {
        const w = Math.min(pos.remainingW, Number(e.weight) || 0);
        if (w <= 0) continue;
        const proceeds = pos.buyAmount * w * (Number(e.price) / Number(t.entryPrice));
        cash += proceeds;
        pos.realizedProceeds += proceeds;
        pos.remainingW = Math.max(0, pos.remainingW - w);
      }
      if (t.status !== 'open' && t.exitDate === d) {
        // Close any residual rounding weight cleanly
        if (pos.remainingW > 1e-6) {
          const px = Number(t.exitPrice || t.lastPrice || t.entryPrice);
          const proceeds = pos.buyAmount * pos.remainingW * (px / Number(t.entryPrice));
          cash += proceeds;
          pos.realizedProceeds += proceeds;
          pos.remainingW = 0;
        }
        const pnlYuan = Math.round((pos.realizedProceeds - pos.buyAmount) * 100) / 100;
        resultMap.set(id, {...t, shares: pos.shares, buyAmount: pos.buyAmount, pnlYuan, skipped: false, skipReason: ''});
        active.delete(id);
      }
    }

    // 2. Open new positions on day d in priority order using available cash
    const todayEntries = entriesByDate.get(d) || [];
    for (const t of todayEntries) {
      const entry = Number(t.entryPrice) || 0;
      const openValNow = [...active.values()].reduce((s, p) => s + p.buyAmount * p.remainingW, 0);
      const equityNow = cash + openValNow;
      const targetBudget = Math.min(equityNow * allocPct, cash);
      const shares = entry > 0 ? Math.floor(targetBudget / entry / 100) * 100 : 0;
      if (shares < 100) {
        resultMap.set(t.id, {...t, shares: 0, buyAmount: 0, pnlYuan: 0, skipped: true, skipReason: '现金已满仓'});
        continue;
      }
      const buyAmount = Math.round(shares * entry * 100) / 100;
      cash -= buyAmount;
      active.set(t.id, {trade: t, shares, buyAmount, remainingW: 1.0, realizedProceeds: 0});
    }

    // 3. End-of-day mark-to-market equity
    let openMtm = 0;
    for (const pos of active.values()) {
      const t = pos.trade;
      const px = d >= (t.lastDate || t.entryDate) ? Number(t.lastPrice || t.entryPrice) : Number(t.entryPrice);
      openMtm += pos.buyAmount * pos.remainingW * (px / Number(t.entryPrice));
    }
    const equity = Math.round((cash + openMtm) * 100) / 100;
    if (equity > peak) peak = equity;
    const ddY = peak - equity;
    const ddP = peak > 0 ? (ddY / peak) * 100 : 0;
    if (ddY > maxDdYuan) { maxDdYuan = ddY; maxDdPct = ddP; }
    curve.push({date: d, equity, pnl: Math.round((equity - initialCapital) * 100) / 100});
  }

  // Finalize still-open positions
  let openValue = 0;
  for (const [id, pos] of active.entries()) {
    const t = pos.trade;
    const markPx = Number(t.lastPrice || t.entryPrice);
    const openMark = pos.buyAmount * pos.remainingW * (markPx / Number(t.entryPrice));
    openValue += openMark;
    const pnlYuan = Math.round((pos.realizedProceeds + openMark - pos.buyAmount) * 100) / 100;
    resultMap.set(id, {...t, shares: pos.shares, buyAmount: pos.buyAmount, pnlYuan, skipped: false, skipReason: ''});
  }

  const enriched = list.map(t => resultMap.get(t.id) || {...t, shares: 0, buyAmount: 0, pnlYuan: 0, skipped: true, skipReason: '未成交'});
  const finalEquity = Math.round((cash + openValue) * 100) / 100;
  const totalPnl = Math.round((finalEquity - initialCapital) * 100) / 100;
  const realizedPnl = Math.round(enriched.filter(t => !t.skipped && t.status !== 'open').reduce((s, t) => s + t.pnlYuan, 0) * 100) / 100;
  const unrealizedPnl = Math.round(enriched.filter(t => !t.skipped && t.status === 'open').reduce((s, t) => s + t.pnlYuan, 0) * 100) / 100;

  return {
    initialCapital,
    cashMode,
    allocPct: allocPct * 100,
    trades: enriched,
    finalEquity,
    totalPnl,
    totalReturnPct: Math.round((totalPnl / initialCapital) * 10000) / 100,
    realizedPnl,
    unrealizedPnl,
    cashLeft: Math.round(cash * 100) / 100,
    openValue: Math.round(openValue * 100) / 100,
    maxDrawdownYuan: Math.round(maxDdYuan * 100) / 100,
    maxDrawdownPct: Math.round(maxDdPct * 100) / 100,
    curve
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
    '买入收盘价', '买入股数', '买入金额(元)', '是否成交', '止损价', '止损依据', '止损距(%)', '首目标价(≥2:1且≥5%)', '状态', '剩余仓位(%)', '平仓日期', '均卖/最新价', '分批卖出轨迹', '盈亏金额(元)', '收益率(%)', 'R倍数', '持仓交易日'];
  const statusMap = {win: '盈利平仓', loss: '亏损平仓', open: '持仓中'};
  const lines = [header.join(',')];
  for (const t of (trades || [])) {
    const trail = Array.isArray(t.exits) && t.exits.length
      ? t.exits.map(e => `${e.date} ${e.label}@${e.price}`).join(' -> ')
      : (t.exitReason || '');
    lines.push([
      t.entryDate, t.dailyRank ?? '', t.dailyTotal ?? '', t.priority ?? '', t.code, t.name, t.popRank ?? '', t.popDays ?? 0, t.limitCount20 ?? '',
      (t.models || []).join(' / '), t.primaryModel || '',
      t.entryPrice, t.shares ?? '', t.buyAmount ?? '', t.skipped ? (t.skipReason || '满仓跳过') : '已买入',
      t.stopPrice, t.stopSource || '', t.riskPct, t.targetPrice,
      statusMap[t.status] || t.status, t.remainingPct ?? (t.status === 'open' ? 100 : 0), t.exitDate || '', t.exitPrice ?? t.lastPrice ?? '',
      trail, t.pnlYuan ?? '', t.returnPct ?? '', t.rMultiple ?? '', t.holdDays ?? 0
    ].map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  (() => {
    const $ = id => document.getElementById(id);
    const fmt = (v, d = 2) => Number.isFinite(Number(v)) ? Number(v).toFixed(d) : '—';
    const fmtPct = (v, d = 2) => Number.isFinite(Number(v)) ? `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(d)}%` : '—';
    const fmtYuan = (v, signed = false) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return '—';
      const abs = Math.round(Math.abs(n)).toLocaleString('zh-CN');
      if (signed) return `${n > 0 ? '+' : n < 0 ? '-' : ''}¥${abs}`;
      return `${n < 0 ? '-' : ''}¥${abs}`;
    };

    let dataset = null;
    let quotes = {};
    let activeTab = 'trades';
    let quoteBusy = false;

    function readCapitalOptions() {
      const form = $('capitalForm');
      if (!form) return {...DEFAULT_CAPITAL};
      const fd = new FormData(form);
      return {
        capital: Math.max(10000, Number(fd.get('capital')) || DEFAULT_CAPITAL.capital),
        allocPct: Number(fd.get('allocPct')) || DEFAULT_CAPITAL.allocPct,
        cashMode: String(fd.get('cashMode') || DEFAULT_CAPITAL.cashMode)
      };
    }

    function emUrl(code) {
      return `https://quote.eastmoney.com/${String(code).startsWith('6') ? 'sh' : 'sz'}${code}.html`;
    }

    function readFilters() {
      const fd = new FormData($('filters'));
      return {
        model: String(fd.get('model') || 'all'),
        status: String(fd.get('status') || 'all'),
        gateFilter: String(fd.get('gateFilter') || 'noEuphoria'),
        changeFilter: String(fd.get('changeFilter') || 'all'),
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

    function renderKpis(stats, port) {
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
        `总盈亏 / 总收益率（本金 ${fmtYuan(port.initialCapital)}）`,
        `${fmtYuan(port.totalPnl, true)} (${fmtPct(port.totalReturnPct, 2)})`,
        `期末总资产 ${fmtYuan(port.finalEquity)} · 已实现 ${fmtYuan(port.realizedPnl, true)} / 浮盈亏 ${fmtYuan(port.unrealizedPnl, true)}`,
        port.totalPnl > 0 ? 'up' : port.totalPnl < 0 ? 'down' : ''
      );
      add(
        '最大回撤 / 资金状态',
        `-${fmtYuan(port.maxDrawdownYuan)} (-${fmt(port.maxDrawdownPct, 2)}%)`,
        port.cashLeft != null
          ? `当前可用现金 ${fmtYuan(port.cashLeft)} · 持仓市值 ${fmtYuan(port.openValue)}`
          : `等额模式 · 当前持仓本金 ${fmtYuan(port.openValue)}`,
        port.maxDrawdownPct > 10 ? 'down' : 'cyan'
      );
      add(
        '实际成交与已平仓胜率',
        stats.winRate != null ? `${stats.winRate.toFixed(1)}%` : '—',
        `成交 ${stats.total} 笔（胜 ${stats.wins} / 负 ${stats.losses} / 持 ${stats.open}` +
          (stats.skippedCount ? ` · 满仓跳过 ${stats.skippedCount}` : '') + '）',
        stats.winRate != null ? (stats.winRate >= 40 ? 'up' : stats.winRate < 33.3 ? 'down' : '') : ''
      );
      add(
        '实测盈亏比 / 单笔均盈亏',
        stats.realizedRR != null ? `${stats.realizedRR.toFixed(2)}:1` : '—',
        `均盈 ${fmtYuan(stats.avgWinYuan, true)} (${fmtPct(stats.avgWinPct)}) · 均亏 ${fmtYuan(stats.avgLossYuan, true)} (${fmtPct(stats.avgLossPct)})`,
        stats.avgReturnPct != null ? (stats.avgReturnPct >= 0 ? 'up' : 'down') : ''
      );
    }

    function renderEquityCurve(port) {
      const box = $('equityChart');
      box.replaceChildren();
      const pts = port.curve || [];
      $('curveSub').textContent = `初始本金 ${fmtYuan(port.initialCapital)} · ${port.cashMode === 'realistic' ? '真实 10W 现金滚动' : '逐笔等额累加'}（单笔 ${port.allocPct}%）`;
      $('curveMeta').textContent = pts.length
        ? `起点 ${pts[0].date} → 最新 ${pts[pts.length - 1].date} · 期末 ${fmtYuan(port.finalEquity)} (${fmtYuan(port.totalPnl, true)})`
        : '暂无曲线数据';
      if (pts.length < 2) return;

      const W = 900, H = 170, padL = 62, padR = 16, padT = 16, padB = 26;
      const vals = [...pts.map(p => p.equity), port.initialCapital];
      const minV = Math.min(...vals);
      const maxV = Math.max(...vals);
      const span = Math.max(1000, maxV - minV);
      const lo = minV - span * 0.08;
      const hi = maxV + span * 0.08;
      const xOf = i => padL + (i / (pts.length - 1)) * (W - padL - padR);
      const yOf = v => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);

      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

      const baseY = yOf(port.initialCapital);
      const baseLine = document.createElementNS(ns, 'line');
      baseLine.setAttribute('x1', padL);
      baseLine.setAttribute('x2', W - padR);
      baseLine.setAttribute('y1', baseY.toFixed(1));
      baseLine.setAttribute('y2', baseY.toFixed(1));
      baseLine.setAttribute('stroke', '#334a58');
      baseLine.setAttribute('stroke-dasharray', '4 4');
      svg.append(baseLine);

      for (const [val, lbl] of [[hi, fmtYuan(hi)], [port.initialCapital, fmtYuan(port.initialCapital)], [lo, fmtYuan(lo)]]) {
        const txt = document.createElementNS(ns, 'text');
        txt.setAttribute('x', padL - 6);
        txt.setAttribute('y', (yOf(val) + 4).toFixed(1));
        txt.setAttribute('text-anchor', 'end');
        txt.setAttribute('fill', '#7f97a6');
        txt.setAttribute('font-size', '10');
        txt.textContent = lbl;
        svg.append(txt);
      }

      const dStr = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.equity).toFixed(1)}`).join(' ');
      const lineColor = port.totalPnl >= 0 ? '#a8f06c' : '#ff8891';
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', dStr);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', lineColor);
      path.setAttribute('stroke-width', '2.2');
      svg.append(path);

      // X-axis first, middle, last date labels
      const labelIdxs = [...new Set([0, Math.floor((pts.length - 1) / 2), pts.length - 1])];
      for (const idx of labelIdxs) {
        const txt = document.createElementNS(ns, 'text');
        txt.setAttribute('x', xOf(idx).toFixed(1));
        txt.setAttribute('y', H - 6);
        txt.setAttribute('text-anchor', idx === 0 ? 'start' : idx === pts.length - 1 ? 'end' : 'middle');
        txt.setAttribute('fill', '#7f97a6');
        txt.setAttribute('font-size', '10');
        txt.textContent = pts[idx].date;
        svg.append(txt);
      }

      box.append(svg);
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
        addMeta('总盈亏', fmtYuan(m.totalPnl, true));
        addMeta('盈亏比', m.realizedRR != null ? `${m.realizedRR.toFixed(2)}:1` : '—');
        addMeta('均收益', fmtPct(m.avgReturnPct));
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
        if (t.skipped) tr.className = 'is-skipped';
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
        if (Array.isArray(t.stabilizePatterns) && t.stabilizePatterns.length) {
          const pSub = document.createElement('span');
          pSub.className = 'bt-code';
          pSub.textContent = t.stabilizePatterns.slice(0, 2).join(' · ') + (Number.isFinite(Number(t.entryChange)) ? ` (${Number(t.entryChange) >= 0 ? '+' : ''}${Number(t.entryChange).toFixed(1)}%)` : '');
          mTd.append(pSub);
        }
        tr.append(mTd);

        const buyTd = document.createElement('td');
        buyTd.textContent = fmt(t.entryPrice, 2);
        const buySub = document.createElement('span');
        buySub.className = 'bt-code';
        buySub.textContent = t.skipped ? (t.skipReason || '满仓跳过') : `${fmtYuan(t.buyAmount)} · ${t.shares}股`;
        buyTd.append(buySub);
        tr.append(buyTd);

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
        badge.className = 'bt-status ' + (t.skipped ? 'skipped' : t.status);
        if (t.skipped) {
          badge.textContent = t.skipReason || '满仓跳过';
        } else if (t.status === 'open' && Number(t.remainingPct) > 0 && Number(t.remainingPct) < 100) {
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
        const pnlVal = Number(t.pnlYuan);
        const retVal = Number(t.returnPct);
        const retSpan = document.createElement('span');
        retSpan.className = 'bt-ret ' + (t.skipped ? 'flat' : pnlVal > 0 ? 'up' : pnlVal < 0 ? 'down' : 'flat');
        retSpan.textContent = t.skipped ? '¥0' : fmtYuan(pnlVal, true);
        const rSub = document.createElement('span');
        rSub.className = 'bt-code';
        rSub.textContent = `${fmtPct(retVal, 2)}` + (Number.isFinite(Number(t.rMultiple)) ? ` · ${Number(t.rMultiple) > 0 ? '+' : ''}${Number(t.rMultiple).toFixed(2)}R` : '');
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
          `${fmtYuan(d.totalPnl, true)} (${fmtPct(d.avgReturnPct, 2)})`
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
      const capOpts = readCapitalOptions();
      const all = liveTrades();
      const filters = readFilters();
      // Filter first, then run 10W capital simulation on the active strategy slice!
      const filteredRaw = filterTrades(all, filters);
      const port = simulatePortfolio(filteredRaw, capOpts);
      const filtered = port.trades;
      const modelBasePort = simulatePortfolio(filterTrades(all, {...filters, model: 'all'}), capOpts);
      const stats = summarizeTrades(filtered);

      $('date').textContent = dataset.asOf || '—';
      $('stamp').textContent = dataset.generatedAt
        ? `区间 ${dataset.dateRange?.[0] || '—'} ~ ${dataset.dateRange?.[1] || '—'} · 共 ${dataset.recordedDays || 0} 个交易日`
        : '本地回测快照';
      $('ruleLine').textContent = `${dataset.entryRule || ''}；${dataset.exitRule || ''}（规则版本：${dataset.ruleVersion || '—'}）`;
      $('count').textContent = `当前筛选 ${filtered.length} 笔（实际成交 ${stats.total} 笔） / 总计 ${all.length} 笔`;
      $('tabTradesCnt').textContent = String(filtered.length);

      renderKpis(stats, port);
      renderEquityCurve(port);
      renderModelCards(modelBasePort.trades, filters.model);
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
      const port = simulatePortfolio(filterTrades(liveTrades(), readFilters()), readCapitalOptions());
      const csv = toCsv(port.trades);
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
        $('notice').textContent = `已加载 ${dataset.recordedDays || 0} 个交易日台账（《总结2》v10：6大止跌企稳形态 + 不限红绿盘 + 换手板≥2 + 均额≥10亿 + 全程不破M20 + 浮盈5%即保本 · 最新 ${dataset.asOf || '—'}）。`;
      } catch (err) {
        $('notice').textContent = `暂无法读取回测台账（${err?.message || '网络异常'}），请稍后重试。`;
      }
    }

    $('filters').addEventListener('input', render);
    $('filters').addEventListener('change', render);
    $('capitalForm')?.addEventListener('input', render);
    $('capitalForm')?.addEventListener('change', render);
    $('reset').addEventListener('click', () => {
      $('filters').reset();
      $('capitalForm')?.reset();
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
    DEFAULT_CAPITAL,
    getModelKeys,
    applyLiveQuote,
    filterTrades,
    summarizeTrades,
    simulatePortfolio,
    groupByModel,
    groupByDate,
    toCsv
  };
}
