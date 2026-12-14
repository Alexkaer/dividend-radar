'use strict';

const stages = ['人气榜', '主板可选', '涨停达标', '板块龙头', '多头趋势', '均线信号', '资金确认'];

function screenLeaders(rows, options) {
  const counts = stages.map(() => 0);
  const selected = [], checks = [];
  for (const row of rows) {
    if (row.rank > options.rank) continue;
    const leaders = row.leaders.filter(x => x.rank <= options.leader);
    const signals = (row.signals || []).filter(x => !options.ma || x.ma === options.ma);
    const main = Number.isFinite(row.flow) && row.flow >= options.flow;
    const board = row.institution?.net > 0;
    const funding = {either: main || board, both: main && board, main, board}[options.mode];
    const reasons = [
      row.excluded ? '范围外' : row.missing ? '日线不足' : '',
      row.hits.length < options.hits && '涨停次数不足',
      !leaders.length && '未进热门板块指定名次',
      !row.trend && '均线未多头向上',
      !signals.length && '未触发指定均线',
      !funding && (row.flow == null && !board ? '资金证据不足' : '未满足资金条件'),
    ];
    const stop = reasons.findIndex(Boolean);
    for (let i = 0; i <= (stop < 0 ? reasons.length : stop); i++) counts[i]++;
    checks.push({row, reason: reasons[stop] || '入选'});
    if (stop < 0) selected.push({...row, leaders, signals, main, board});
  }
  selected.sort((a, b) => b.hits.length - a.hits.length || a.rank - b.rank);
  return {counts, selected, checks};
}

const DEFAULT_RISK = {
  capital: 100000,
  winRate: 40,
  riskPct: 1,
  kellyFactor: 0.5,
  stopBasis: 'auto',
  targetMode: 'high20',
};

function positionPlan(row, options = {}) {
  const capital = Math.max(0, Number(options.capital) || DEFAULT_RISK.capital);
  const winRatePct = Math.min(95, Math.max(5, Number(options.winRate) || DEFAULT_RISK.winRate));
  const riskPct = Math.min(10, Math.max(0.1, Number(options.riskPct) || DEFAULT_RISK.riskPct));
  const kellyFactor = Math.min(1, Math.max(0.1, Number(options.kellyFactor) || DEFAULT_RISK.kellyFactor));
  const kellyTag = kellyFactor === 1 ? '全凯利' : kellyFactor === 0.5 ? '1/2 凯利' : kellyFactor === 0.25 ? '1/4 凯利' : `${kellyFactor}×凯利`;
  const stopBasis = options.stopBasis || DEFAULT_RISK.stopBasis;
  const targetMode = options.targetMode || DEFAULT_RISK.targetMode;

  const price = Number(row.price);
  const ma5 = Number.isFinite(row.averages?.[0]) ? Number(row.averages[0]) : null;
  const ma10 = Number.isFinite(row.averages?.[1]) ? Number(row.averages[1]) : null;
  const bull = Number.isFinite(row.stabilizeLow)
    ? Number(row.stabilizeLow)
    : (row.change > 0 && Number.isFinite(row.low) && row.low < price ? Number(row.low) : null);
  const bullDate = row.stabilizeDate || (row.change > 0 && bull != null ? row.asOf || null : null);
  const refs = {ma5, ma10, bull, bullDate};

  const p = winRatePct / 100;
  const q = 1 - p;
  const breakEvenRR = q / p;
  const maxLoss = capital * (riskPct / 100);

  let stopKey = stopBasis;
  let stop = null;
  let stopLabel = '待确认';
  const pick = (key, val, label) => {
    stopKey = key;
    stop = val;
    stopLabel = label;
  };
  const bullTag = bullDate ? `企稳阳线低点 ${bullDate.slice(5).replace('-', '/')}` : '企稳阳线低点';

  if (stopBasis === 'ma5') {
    pick('ma5', ma5, '5 日均线');
  } else if (stopBasis === 'ma10') {
    pick('ma10', ma10, '10 日均线');
  } else if (stopBasis === 'bull') {
    pick('bull', bull, bullTag);
  } else {
    const signals = row.signals || [];
    const preferMa = options.ma === 10 || (signals.length && !signals.some(s => s.ma === 5)) ? 10 : 5;
    if (preferMa === 5 && ma5 != null && ma5 < price) pick('ma5', ma5, '5 日均线');
    else if (preferMa === 10 && ma10 != null && ma10 < price) pick('ma10', ma10, '10 日均线');
    else if (bull != null && bull < price) pick('bull', bull, bullTag);
    else if (ma5 != null && ma5 < price) pick('ma5', ma5, '5 日均线');
    else if (ma10 != null && ma10 < price) pick('ma10', ma10, '10 日均线');
  }

  if (!(price > 0) || !(stop > 0) || !(stop < price)) {
    return {
      valid: false, capital, winRatePct, riskPct, kellyFactor, kellyTag, maxLoss, breakEvenRR,
      stopKey, stop, stopLabel, stopPct: null, riskPerShare: null,
      target: null, targetLabel: '—', rewardRisk: 0,
      riskPositionPct: 0, kellyRiskPct: 0, kellyFullPct: 0, kellyPositionPct: 0,
      targetPct: 0, scaled: false, rawPositionPct: 0,
      shares: 0, lots: 0, amount: 0, positionPct: 0, actualLoss: 0,
      constraint: stop == null ? '缺少所选止损位数据，暂观望' : '所选止损位不低于现价，无法按以损定量建仓',
      warning: null, refs
    };
  }

  const riskPerShare = price - stop;
  const stopPct = riskPerShare / price;
  const riskPositionPct = (riskPct / 100) / stopPct;

  let target = null;
  let targetLabel = '20 日前高';
  let rewardRisk = 0;
  if (targetMode === 'high20') {
    const swingHigh = Number(row.recentHigh);
    if (Number.isFinite(swingHigh) && swingHigh > price) {
      target = swingHigh;
      rewardRisk = (target - price) / riskPerShare;
    }
  } else {
    rewardRisk = Number(targetMode) || 2;
    target = price + rewardRisk * riskPerShare;
    targetLabel = `${rewardRisk}:1 目标`;
  }

  // Classical Kelly position fraction: f* = p - (1 - p) / b, scaled by kellyFactor (default 1/2 Kelly).
  const kellyRiskPct = rewardRisk > 0 ? p - q / rewardRisk : -1;
  const kellyFullPct = kellyRiskPct > 0 ? kellyRiskPct : 0;
  const kellyPositionPct = kellyFullPct * kellyFactor;

  let shares = 0;
  let amount = 0;
  let positionPct = 0;
  let actualLoss = 0;
  let targetPct = 0;
  let constraint = '';
  let warning = null;

  if (kellyRiskPct <= 0) {
    constraint = target == null
      ? '已处 20 日高点，可切换固定盈亏比测算'
      : `前高盈亏比 ${rewardRisk.toFixed(2)}:1 < ${breakEvenRR.toFixed(2)}:1，凯利为负建议观望`;
  } else {
    targetPct = Math.min(riskPositionPct, kellyPositionPct, 1);
    shares = Math.floor((capital * targetPct) / price / 100) * 100;
    amount = shares * price;
    positionPct = capital > 0 ? amount / capital : 0;
    actualLoss = shares * riskPerShare;
    if (shares === 0) {
      constraint = '单手（100 股）金额超过建议仓位上限';
    } else if (kellyPositionPct <= riskPositionPct && kellyPositionPct <= 1) {
      constraint = `${kellyTag}仓位 ${(kellyPositionPct * 100).toFixed(1)}% 生效`;
    } else if (riskPositionPct <= 1) {
      constraint = `以损定量 ${riskPct}% 生效`;
    } else {
      constraint = '总资金 100% 上限生效';
    }
    if (stopPct < 0.015) {
      warning = '止损距现价不足 1.5%，易被日内波动扫损，建议对比 10 日均线或企稳阳线低点。';
    }
  }

  return {
    valid: true, capital, winRatePct, riskPct, kellyFactor, kellyTag, maxLoss, breakEvenRR,
    stopKey, stop, stopLabel, stopPct, riskPerShare,
    target, targetLabel, rewardRisk,
    riskPositionPct, kellyRiskPct, kellyFullPct, kellyPositionPct,
    targetPct, scaled: false, rawPositionPct: positionPct,
    shares, lots: shares / 100, amount, positionPct, actualLoss,
    constraint, warning, refs
  };
}

function allocatePositions(rows, options = {}) {
  const plans = rows.map(r => positionPlan(r, options));
  const capital = plans[0]?.capital ?? (Number(options.capital) || DEFAULT_RISK.capital);
  const totalAmount = plans.reduce((s, p) => s + p.amount, 0);
  if (!(capital > 0) || totalAmount <= capital) return plans;
  const totalTarget = plans.reduce((s, p) => s + (p.shares > 0 ? p.targetPct : 0), 0);
  if (!(totalTarget > 0)) return plans;
  const scale = 1 / totalTarget;
  return plans.map((p, idx) => {
    if (!(p.shares > 0)) return p;
    const price = Number(rows[idx].price);
    const allocatedPct = p.targetPct * scale;
    const shares = Math.floor((capital * allocatedPct) / price / 100) * 100;
    const amount = shares * price;
    const positionPct = amount / capital;
    const actualLoss = shares * p.riskPerShare;
    return {
      ...p,
      scaled: true,
      rawPositionPct: p.positionPct,
      shares,
      lots: shares / 100,
      amount,
      positionPct,
      actualLoss,
      constraint: shares > 0
        ? `组合等比缩仓（原单票 ${(p.positionPct * 100).toFixed(1)}%）`
        : '组合缩放后不足 1 手（100 股）'
    };
  });
}

if (typeof module !== 'undefined') module.exports = {screenLeaders, positionPlan, allocatePositions, DEFAULT_RISK};

function init() {
  const $ = id => document.getElementById(id);
  const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const amount = v => v == null ? '缺数据' : (v > 0 ? '+' : '') +
    (Math.abs(v) >= 1e8 ? (v / 1e8).toFixed(2) + ' 亿' : (v / 1e4).toFixed(1) + ' 万');
  const md = day => day.slice(5).replace('-', '/');
  let data;

  function overview() {
    const {history, themes} = data;
    const last = history.at(-1);
    const diff = last.count - history.at(-2).count;
    $('phase').textContent = data.intraday ? '盘中试算 · 待收盘确认' : '收盘快照';
    $('date').textContent = data.asOf;
    $('stamp').textContent = '采集于 ' + data.generated.slice(0, 16).replace('T', ' ') + ' 北京时间';
    $('breadth').innerHTML = `<b>${last.count}</b> 家涨停 <span>较前日 ${diff > 0 ? '+' : ''}${diff}</span>
      <b>${last.repeat}</b> 家连板`;
    const peak = Math.max(1, ...history.map(h => h.count));
    $('bars').innerHTML = history.map(h => `
      <div title="${esc(h.day)} · ${h.count} 家涨停，${h.repeat} 家连板">
        <small>${h.count}</small><i style="height:${h.count / peak * 68}px"><b style="height:${h.repeat / (h.count || 1) * 100}%"></b></i>
        <small>${esc(md(h.day))}</small>
      </div>`).join('');
    $('hotTitle').textContent = '热门' + data.groupType;
    $('themes').innerHTML = themes.map((t, i) => `
      <div><small>0${i + 1}</small><span>${esc(t.name)}</span><b>${t.count}</b>
        <i style="width:${100 * t.count / themes[0].count}%"></i></div>`).join('');
    const pools = Object.entries(data.pools).map(([s, n]) => s + ' ' + n + ' 日').join('、');
    $('feeds').textContent = `人气榜 · ${data.ranking}　交易日历 · ${data.calendar}　涨停池 · ${pools}　龙虎榜 · ${data.board || '暂无'}。日线和资金来源见个股。`;
  }

  const money = v => '¥' + Math.round(v).toLocaleString('zh-CN');

  function card(r, plan) {
    const direction = r.change > 0 ? 'up' : r.change < 0 ? 'down' : '';
    const link = 'https://quote.eastmoney.com/' + (r.code.startsWith('6') ? 'sh' : 'sz') + r.code + '.html';
    const observe = !plan.valid || plan.shares === 0;
    const stopPctText = plan.stopPct != null ? '-' + (plan.stopPct * 100).toFixed(2) + '%' : '—';
    const kellyText = plan.kellyRiskPct > 0
      ? `${plan.kellyTag} ${(plan.kellyPositionPct * 100).toFixed(1)}%（全 ${(plan.kellyFullPct * 100).toFixed(1)}%）· 以损定量 ${(Math.min(plan.riskPositionPct, 1) * 100).toFixed(1)}%`
      : `凯利 ${(plan.kellyRiskPct * 100).toFixed(1)}%（需 ≥ ${plan.breakEvenRR.toFixed(2)}:1）`;
    const refItems = [
      ['ma5', 'MA5', plan.refs.ma5],
      ['ma10', 'MA10', plan.refs.ma10],
      ['bull', plan.refs.bullDate ? `企稳阳线低点(${md(plan.refs.bullDate)})` : '企稳阳线低点', plan.refs.bull]
    ].map(([key, label, value]) => `<span class="${plan.stopKey === key ? 'active-stop' : ''}">${label} ${value != null ? value.toFixed(2) : '暂无'}</span>`).join('');
    return `<article class="pick">
      <div class="heading">
        <div><a href="${esc(link)}" target="_blank" rel="noopener">${esc(r.name)} ↗</a> <small>${esc(r.code)}</small></div>
        <div class="price">${r.price.toFixed(2)} <span class="${direction}">${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%</span></div>
      </div>
      <div class="tags"><strong>人气 #${r.rank}</strong><strong>20 日 ${r.hits.length} 次涨停</strong>${r.sealed ? '<strong>当日涨停</strong>' : ''}
        ${r.leaders.map(t => `<span>${esc(t.name)} · 第 ${t.rank}</span>`).join('')}</div>
      <div class="signals">${r.signals.map(s => `<b>${s.kind} MA${s.ma} <small>+${s.gap.toFixed(2)}%</small></b>`).join('')}</div>
      <div class="ma">${r.averages.map((v, i) => `<span>MA${[5,10,20][i]} <b>${v.toFixed(3)}</b></span>`).join('')}</div>
      <div class="capital">
        <div>5 日主力净流入<b class="${r.main ? 'pass' : ''}">${amount(r.flow)}</b><small>${esc(r.flowSource || '来源缺失')}</small></div>
        <div>龙虎榜机构净买入<b class="${r.board ? 'pass' : ''}">${r.board ? amount(r.institution.net) : data.board ? '未见正额' : '待核验'}</b>
          <small>${esc(data.board || '来源缺失')} ${r.board ? esc(md(r.institution.date)) : ''}</small></div>
      </div>
      <div class="position-plan ${observe ? 'observe' : ''}">
        <div class="position-grid">
          <div>
            <small>建议仓位（以损定量 ∩ ${esc(plan.kellyTag)}）</small>
            <b>${observe ? '0% · 观望' : (plan.positionPct * 100).toFixed(1) + '% · ' + money(plan.amount)}</b>
            <small>${observe ? esc(plan.constraint) : `${plan.shares} 股（${plan.lots} 手）· ${esc(plan.constraint)}`}</small>
          </div>
          <div>
            <small>止损位（${esc(plan.stopLabel)}）</small>
            <b class="stop-val">${plan.stop != null ? '¥' + plan.stop.toFixed(2) : '—'} <small>${stopPctText}</small></b>
            <small>${observe ? `单只止损上限 ${money(plan.maxLoss)}` : `触发止损约亏 ${money(plan.actualLoss)}（≤ ${money(plan.maxLoss)}）`}</small>
          </div>
          <div>
            <small>盈亏比 / 凯利测算（胜率 ${plan.winRatePct}%）</small>
            <b class="kelly-val">${plan.rewardRisk > 0 ? plan.rewardRisk.toFixed(2) + ':1' : '—'} <small>${plan.target != null ? esc(plan.targetLabel) + ' ¥' + plan.target.toFixed(2) : ''}</small></b>
            <small>${esc(kellyText)}</small>
          </div>
        </div>
        <div class="position-refs">${refItems}</div>
        ${plan.warning ? `<div class="position-note">⚠ ${esc(plan.warning)}</div>` : ''}
      </div>
      <details><summary>核对涨停日期与信号</summary>
        <p>${esc(r.source)}日线 · 当日最低 ${r.low.toFixed(2)}${r.recentHigh ? ' · 20 日高点 ' + r.recentHigh.toFixed(2) : ''} · 三条均线均上行。百分比为价格高于均线的幅度。</p>
        <p>涨停日　${esc(r.hits.map(md).join('、'))}</p>
        ${r.leaders.map(t => `<p>${esc(t.name)}　近 5 日 ${t.count} 家次涨停，20 日 ${t.size} 只涨停股参与排名。</p>`).join('')}
      </details>
    </article>`;
  }

  function render() {
    if (!data) return;
    const raw = Object.fromEntries(new FormData($('filters')));
    const options = {
      rank: Number(raw.rank),
      hits: Number(raw.hits),
      leader: Number(raw.leader),
      ma: Number(raw.ma),
      flow: Number(raw.flow),
      mode: raw.mode,
      capital: Number(raw.capital) || DEFAULT_RISK.capital,
      winRate: Number(raw.winRate) || DEFAULT_RISK.winRate,
      riskPct: Number(raw.riskPct) || DEFAULT_RISK.riskPct,
      kellyFactor: Number(raw.kellyFactor) || DEFAULT_RISK.kellyFactor,
      stopBasis: raw.stopBasis || DEFAULT_RISK.stopBasis,
      targetMode: raw.targetMode || DEFAULT_RISK.targetMode,
    };
    const {counts, selected, checks} = screenLeaders(data.rows, options);
    const plans = allocatePositions(selected.map(r => ({...r, asOf: data.asOf})), options);
    const totalAmount = plans.reduce((s, p) => s + p.amount, 0);
    const totalLoss = plans.reduce((s, p) => s + p.actualLoss, 0);
    const totalPct = options.capital > 0 ? totalAmount / options.capital * 100 : 0;
    const maxLoss = options.capital * (options.riskPct / 100);
    const breakEven = ((100 - options.winRate) / options.winRate).toFixed(2);
    const kellyLabel = options.kellyFactor === 1 ? '全凯利' : options.kellyFactor === 0.5 ? '1/2 凯利' : options.kellyFactor === 0.25 ? '1/4 凯利' : `${options.kellyFactor}×凯利`;
    const wasScaled = plans.some(p => p.scaled);
    $('riskSummary').innerHTML =
      `<span>总资金 <b>${money(options.capital)}</b></span>` +
      `<span>单只止损 <b>${options.riskPct}%（${money(maxLoss)}）</b></span>` +
      `<span>凯利口径 <b>${kellyLabel}</b></span>` +
      `<span>胜率 <b>${options.winRate}%</b>（平衡 ${breakEven}:1）</span>` +
      `<span>合计建议仓位 <b>${totalPct.toFixed(1)}%（${money(totalAmount)}）</b></span>` +
      `<span>组合总止损敞口 <b>${money(totalLoss)}</b></span>` +
      (wasScaled ? '<span class="warn">已按总资金上限等比缩仓，合计不超过 100%</span>' : '');
    $('stages').innerHTML = stages.map((s, i) => `<span>${s} <b>${counts[i]}</b></span>`).join('');
    $('count').textContent = selected.length + ' 只入选';
    $('cards').innerHTML = selected.map((r, i) => card(r, plans[i])).join('') ||
      '<p class="blank">当前条件下无可确认的龙头。展开下方明细可查看每只股票的首个未通过条件。</p>';
    $('checks').innerHTML = checks.map(({row:r, reason}) => `
      <div><small>#${r.rank}</small><span>${esc(r.name || r.code)}</span><span>${r.excluded ? '—' : r.hits.length + ' 次涨停'}</span>
      <span class="${reason === '入选' ? 'pass' : ''}">${reason}</span></div>`).join('');
  }

  async function load() {
    $('reload').disabled = true;
    $('notice').textContent = '正在读取快照…';
    try {
      const response = await fetch('data/leaders.json', {cache: 'no-store', signal: AbortSignal.timeout(15000)});
      if (!response.ok) throw Error();
      const next = await response.json();
      if (!next.rows?.length || !next.themes?.length || next.history?.length !== 10) throw Error();
      data = next;
      overview();
      render();
      const notes = [...data.notes];
      if (Date.now() - Date.parse(data.asOf + 'T15:00:00+08:00') > 36 * 3600000)
        notes.unshift('行情已超过 36 小时，请核对快照日期。');
      if (data.intraday) notes.unshift('盘中信号会变化，当日龙虎榜可能尚未披露。');
      $('notice').textContent = notes.join(' ');
      $('screen').hidden = false;
    } catch {
      $('notice').textContent = data ? '读取失败，保留上次快照与原日期。' : '快照暂不可用，请稍后重试。';
    } finally {
      $('reload').disabled = false;
    }
  }
  $('reload').onclick = load;
  $('filters').onchange = render;
  $('filters').oninput = render;
  $('reset').onclick = () => { $('filters').reset(); render(); };
  load();
}

if (typeof document !== 'undefined') init();
