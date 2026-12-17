'use strict';

const DEFAULT_BFL_FILTERS = {
  model: 'all',
  hits: '3',
  popFilter: 'top30d3',
  maxStopPct: '5',
  query: ''
};

const DEFAULT_BFL_RISK = {
  capital: 100000,
  winRate: 40,
  riskPct: 1,
  kellyFactor: 0.5,
  maxSinglePct: 20,
  regimeMode: 'auto',
  stopBasis: 'auto',
  targetRR: 2
};

function bflRegime(market, asOf, mode = 'auto') {
  const up = Number(market?.limits?.up);
  const down = Number(market?.limits?.down);
  const score = Number(market?.sentiment?.score);
  const hasLimits = Number.isFinite(up) && Number.isFinite(down);
  const synced = Boolean(market?.asOf && (!asOf || market.asOf === asOf));

  if (mode === 'bull') {
    return {
      level: 'strong', label: '手动多头模式', up: hasLimits ? up : null, down: hasLimits ? down : null,
      score: Number.isFinite(score) ? score : null, synced: true, maxTotalPct: 1.0, allowAdd: true,
      guidance: '手动设定多头环境：总仓上限 100%，支持试错 1 份 + 尾盘企稳确认 3 份分批建仓。'
    };
  }
  if (mode === 'split') {
    return {
      level: 'neutral', label: '手动分歧半凯利', up: hasLimits ? up : null, down: hasLimits ? down : null,
      score: Number.isFinite(score) ? score : null, synced: true, maxTotalPct: 0.5, allowAdd: false,
      guidance: '手动设定分歧环境：总仓压缩至 ≤ 50%，仅执行半凯利/小仓试错，不急于加仓。'
    };
  }
  if (mode === 'empty') {
    return {
      level: 'weak', label: '手动弱势空仓/极轻试错', up: hasLimits ? up : null, down: hasLimits ? down : null,
      score: Number.isFinite(score) ? score : null, synced: true, maxTotalPct: 0.2, allowAdd: false,
      guidance: '手动设定弱势环境：总仓压至 ≤ 20% 或直接空仓休息，绝不越跌越补。'
    };
  }

  if (!hasLimits) {
    return {
      level: 'neutral', label: '涨跌停数据待同步', up: null, down: null,
      score: Number.isFinite(score) ? score : null, synced: false, maxTotalPct: 0.5, allowAdd: false,
      guidance: '暂未读取到当日涨跌停对比快照，保守按半仓试错上限测算，开仓前请先核对早盘 9:40–10:30 涨跌停对比。'
    };
  }

  // Breadth gate: only block new entries when limit-down > 10 (morning ~10:00 reference); allow entries even when limit-up < 50
  if (down > 10) {
    return {
      level: 'weak', label: '跌停 > 10 家 · 严禁开新仓', up, down, score: Number.isFinite(score) ? score : null,
      synced, maxTotalPct: 0, allowAdd: false,
      guidance: `当前涨跌停对比 ${up} : ${down}（跌停 > 10 家），按早盘 10 点跌停闸门属于杀跌盘面：不开新仓、只卖不买，绝不越跌越补。`
    };
  }
  if (up >= 85 && down <= 1) {
    return {
      level: 'cautious', label: '情绪过热 · 冷静控仓', up, down, score: Number.isFinite(score) ? score : null,
      synced, maxTotalPct: 0.3, allowAdd: false,
      guidance: `当前涨跌停对比 ${up} : ${down}，盘面一致亢奋：优先趁冲高分批减仓兑现，新开仓严格压在 ≤ 30% 轻仓试错。`
    };
  }
  if (down >= 6 || up < 45) {
    return {
      level: 'neutral', label: '分歧震荡 · 半凯利低吸', up, down, score: Number.isFinite(score) ? score : null,
      synced, maxTotalPct: 0.5, allowAdd: false,
      guidance: `当前涨跌停对比 ${up} : ${down}（跌停 ≤ 10 家允许开仓，但盘面偏分歧）：总仓位控制在 ≤ 50%，以半凯利/轻仓试错为主，严守 -5% 硬止损底线。`
    };
  }
  return {
    level: 'strong', label: '多头健康 · 可做企稳确认', up, down, score: Number.isFinite(score) ? score : null,
    synced, maxTotalPct: 0.85, allowAdd: true,
    guidance: `当前涨跌停对比 ${up} : ${down}（跌停 ≤ 5 家且涨停活跃）：情绪达标，可执行「水下试错 1 份 + 尾盘企稳确认 3 份」，总仓建议 ≤ 85%。`
  };
}

function hasModel(row, letter) {
  const list = Array.isArray(row.models) ? row.models : [row.status || row.evidence || ''];
  return list.some(m => String(m).includes('模型' + letter));
}

function bflStopMetrics(row, priceOverride = null) {
  const price = Number.isFinite(Number(priceOverride)) && Number(priceOverride) > 0
    ? Number(priceOverride)
    : Number(row.close);
  const candidates = [];
  if (price > 0) {
    const pushIf = (key, label, val) => {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0 && n < price) {
        candidates.push({key, label, stop: n, pct: (price - n) / price * 100});
      }
    };
    if (hasModel(row, 'B') || hasModel(row, 'K')) pushIf('m5', 'M5均线', row.m5);
    if (hasModel(row, 'C')) pushIf('m10', 'M10均线', row.m10);
    if (hasModel(row, 'A')) pushIf('m20', 'M20黄线', row.m20);
    pushIf('bull', '企稳阳低点', row.stabilizeLow ?? row.barLow);
    if (!candidates.length) {
      pushIf('m5', 'M5均线', row.m5);
      pushIf('m10', 'M10均线', row.m10);
      pushIf('m20', 'M20黄线', row.m20);
      pushIf('stop', row.stopSource || '默认防守位', row.stopPrice ?? row.invalidation);
    }
  }
  candidates.sort((a, b) => a.pct - b.pct);
  const within5 = candidates.filter(c => c.pct <= 5.0 + 1e-9);
  return {candidates, best: within5[0] || candidates[0] || null, within5};
}

function bflPriority(row) {
  const hits = Number(row.limitCount20) || 0;
  const turnoverHits = Number(row.turnoverLimitCount20) || 0;
  const rank = Number(row.popRank);
  const popDays = Number(row.popDays) || 0;
  const longTerm = Boolean(row.popLongTerm || row.popTag === '持续上榜');
  let popScore = 0;
  if (Number.isFinite(rank) && rank > 0) {
    if (rank <= 50) {
      popScore = 50 + (51 - rank) * 1.2 + popDays * 10 + (longTerm ? 20 : 0);
    } else if (rank <= 100) {
      popScore = 10 + Math.max(0, (101 - rank) * 0.2) + popDays * 5 + (longTerm ? 10 : 0);
    }
  }
  const hitScore = hits * 20 + turnoverHits * 3;
  const modelScore = hasModel(row, 'A') ? 8 : hasModel(row, 'C') ? 6 : hasModel(row, 'B') ? 4 : 2;
  return Math.round((popScore + hitScore + modelScore) * 10) / 10;
}

function screenBfl(rows, filters = {}) {
  const f = {...DEFAULT_BFL_FILTERS, ...filters};
  const q = String(f.query || '').trim().toLowerCase();
  const maxStop = Number(f.maxStopPct) || 0;
  const stageCounts = [rows.length, 0, 0, 0, 0, 0];
  const out = [];

  for (const row of rows) {
    const okModel = f.model === 'all' || hasModel(row, f.model);
    if (!okModel) continue;
    stageCounts[1]++;

    const hits = Number(row.limitCount20) || 0;
    const okHits = f.hits === '3only' ? hits === 3 : f.hits === '2only' ? hits === 2 : hits >= Number(f.hits || 3);
    if (!okHits) continue;
    stageCounts[2]++;

    const rank = Number(row.popRank);
    const hasRank = Number.isFinite(rank) && rank > 0;
    const popDays = Number(row.popDays) || 0;
    const longTerm = Boolean(row.popLongTerm || row.popTag === '持续上榜');
    const okPop = f.popFilter === 'all' ||
      (f.popFilter === 'top30d3' ? (hasRank && rank <= 30 && (popDays >= 3 || longTerm)) :
        f.popFilter === 'top30' ? (hasRank && rank <= 30) :
          f.popFilter === 'top50d3' ? (hasRank && rank <= 50 && (popDays >= 3 || longTerm)) :
            f.popFilter === 'top50' ? (hasRank && rank <= 50) :
              f.popFilter === 'top20' ? (hasRank && rank <= 20) :
                f.popFilter === 'top20long' ? (hasRank && rank <= 20 && (popDays >= 3 || longTerm)) :
                  (hasRank && rank <= 100));
    if (!okPop) continue;
    stageCounts[3]++;

    const stopCheck = bflStopMetrics(row);
    const okStop = !maxStop || stopCheck.candidates.some(c => c.pct <= maxStop + 1e-9);
    if (!okStop) continue;
    stageCounts[4]++;

    if (q && !String(row.code || '').toLowerCase().includes(q) && !String(row.name || '').toLowerCase().includes(q)) {
      continue;
    }
    stageCounts[5]++;
    out.push({...row, stopCheck, priority: bflPriority(row)});
  }

  // Sort: priority (Top-20 sustained popularity + higher 20d limit-ups), then limitCount20, code
  out.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if ((b.limitCount20 || 0) !== (a.limitCount20 || 0)) return (b.limitCount20 || 0) - (a.limitCount20 || 0);
    return (a.gain30 || 0) - (b.gain30 || 0) || String(a.code).localeCompare(String(b.code));
  });

  return {selected: out, stageCounts};
}

function splitOneToThree(shares, price, capital, allowAdd) {
  if (!(shares > 0) || !(price > 0) || !(capital > 0)) {
    return {trialShares: 0, confirmShares: 0, trialAmount: 0, confirmAmount: 0, trialPct: 0, confirmPct: 0};
  }
  if (!allowAdd || shares <= 100) {
    return {
      trialShares: shares,
      confirmShares: 0,
      trialAmount: shares * price,
      confirmAmount: 0,
      trialPct: (shares * price) / capital,
      confirmPct: 0
    };
  }
  // 84宝丰隆铁律 [141]: 企稳仓位 = 低吸试错仓位 × 3 (即 1/4 试错 + 3/4 企稳确认)
  const trialShares = Math.max(100, Math.floor(shares / 4 / 100) * 100);
  const confirmShares = Math.max(0, shares - trialShares);
  return {
    trialShares,
    confirmShares,
    trialAmount: trialShares * price,
    confirmAmount: confirmShares * price,
    trialPct: (trialShares * price) / capital,
    confirmPct: (confirmShares * price) / capital
  };
}

function bflPositionPlan(row, options = {}) {
  const capital = Math.max(0, Number(options.capital) || DEFAULT_BFL_RISK.capital);
  const winRatePct = Math.min(90, Math.max(10, Number(options.winRate) || DEFAULT_BFL_RISK.winRate));
  const riskPct = Math.min(5, Math.max(0.2, Number(options.riskPct) || DEFAULT_BFL_RISK.riskPct));
  const kellyFactor = Math.min(1, Math.max(0.1, Number(options.kellyFactor) || DEFAULT_BFL_RISK.kellyFactor));
  const maxSinglePct = Math.min(50, Math.max(5, Number(options.maxSinglePct) || DEFAULT_BFL_RISK.maxSinglePct));
  const targetRR = Math.max(1.5, Number(options.targetRR) || DEFAULT_BFL_RISK.targetRR);
  const stopBasis = options.stopBasis || 'auto';
  const allowAdd = options.allowAdd !== false;
  const maxTotalPct = options.maxTotalPct ?? 1;

  const livePrice = Number(options.livePrice);
  const price = Number.isFinite(livePrice) && livePrice > 0 ? livePrice : Number(row.close);
  const m5 = Number.isFinite(Number(row.m5)) ? Number(row.m5) : null;
  const m10 = Number.isFinite(Number(row.m10)) ? Number(row.m10) : null;
  const m20 = Number.isFinite(Number(row.m20)) ? Number(row.m20) : null;
  const m30 = Number.isFinite(Number(row.m30)) ? Number(row.m30) : null;
  const barLow = Number.isFinite(Number(row.stabilizeLow ?? row.barLow)) ? Number(row.stabilizeLow ?? row.barLow) : Number(row.stopPrice ?? row.invalidation);
  const snapshotStop = Number(row.stopPrice ?? row.invalidation);
  const isModelA = hasModel(row, 'A');
  const isModelC = hasModel(row, 'C');
  const gain30 = Number.isFinite(Number(row.gain30)) ? Number(row.gain30) : 0;

  let stop = null;
  let stopLabel = '默认防守位';
  if (stopBasis === 'm20') {
    stop = m20 != null ? m20 : snapshotStop;
    stopLabel = 'M20 黄线';
  } else if (stopBasis === 'm10') {
    stop = m10 != null ? m10 : snapshotStop;
    stopLabel = 'M10 均线';
  } else if (stopBasis === 'bull') {
    stop = barLow;
    stopLabel = '企稳阳低点';
  } else if (stopBasis === 'm5') {
    stop = m5 != null ? m5 : snapshotStop;
    stopLabel = 'M5 均线';
  } else {
    const liveCheck = bflStopMetrics(row, price);
    if (snapshotStop > 0 && snapshotStop < price && (price - snapshotStop) / price <= 0.05 + 1e-9) {
      stop = snapshotStop;
      stopLabel = row.stopSource || (isModelA ? 'M20 黄线' : isModelC ? 'M10 均线' : '企稳阳低点');
    } else if (liveCheck.best) {
      stop = liveCheck.best.stop;
      stopLabel = liveCheck.best.label;
    } else {
      stop = snapshotStop;
      stopLabel = row.stopSource || (isModelA ? 'M20 黄线 / 低点' : isModelC ? 'M10 均线 / 低点' : '企稳阳低点');
    }
  }

  const p = winRatePct / 100;
  const q = 1 - p;
  const breakEvenRR = q / p;
  const kellyFullPct = Math.max(0, p - q / targetRR);
  const kellyPosPct = kellyFullPct * kellyFactor;
  const kellyTag = kellyFactor === 1 ? '全凯利' : kellyFactor === 0.5 ? '1/2 凯利' : kellyFactor <= 0.26 ? '1/4 凯利' : '1/3 凯利';

  if (!(price > 0) || !(stop > 0) || !(stop < price)) {
    return {
      valid: false, price, stop, stopLabel, stopPct: null, target: null, rewardRisk: targetRR,
      kellyFullPct, kellyPosPct, kellyTag, riskPosPct: 0, shares: 0, amount: 0, positionPct: 0, actualLoss: 0,
      ...splitOneToThree(0, 0, capital, allowAdd),
      constraint: '最新价已跌破所选止损位，按纪律放弃/观望', warning: null
    };
  }

  const riskPerShare = price - stop;
  const stopPct = riskPerShare / price;
  const target = price + targetRR * riskPerShare;
  const riskPosPct = (riskPct / 100) / stopPct;
  const singleCap = allowAdd ? (maxSinglePct / 100) : Math.min(maxSinglePct / 100, 0.10);

  let shares = 0;
  let amount = 0;
  let positionPct = 0;
  let actualLoss = 0;
  let constraint = '';
  let warning = null;

  if (maxTotalPct <= 0) {
    constraint = '涨跌停对比触发空仓闸门 · 严禁开新仓';
  } else if (kellyFullPct <= 0) {
    constraint = `盈亏比 ${targetRR}:1 未达胜率 ${winRatePct}% 盈亏平衡线 (${breakEvenRR.toFixed(2)}:1)`;
  } else {
    const rawCap = Math.min(riskPosPct, kellyPosPct, singleCap, maxTotalPct);
    shares = Math.floor((capital * rawCap) / price / 100) * 100;
    amount = shares * price;
    positionPct = capital > 0 ? amount / capital : 0;
    actualLoss = shares * riskPerShare;
    if (shares <= 0) {
      constraint = '单手（100股）金额超过允许仓位上限';
    } else if (kellyPosPct <= riskPosPct && kellyPosPct <= singleCap) {
      constraint = `${kellyTag}仓位 ${(kellyPosPct * 100).toFixed(1)}% 生效`;
    } else if (riskPosPct <= singleCap) {
      constraint = `以损定量 ${riskPct}% 生效（止损距 ${(stopPct * 100).toFixed(2)}%）`;
    } else {
      constraint = allowAdd ? `单只上限 ${maxSinglePct}% 生效` : '分歧期单只上限 10% 试错生效';
    }
    if (stopPct > 0.08) {
      warning = `止损距离达 ${(stopPct * 100).toFixed(1)}%（>8%），隔夜低开滑点风险大，建议压轻仓位或放弃。`;
    } else if (stopPct < 0.015) {
      warning = '止损距离不足 1.5%，盘中波动易扫损，可切「收盘破位确认」或参考 M20。';
    }
  }

  return {
    valid: true, price, stop, stopLabel, stopPct, riskPerShare, target, rewardRisk: targetRR,
    kellyFullPct, kellyPosPct, kellyTag, riskPosPct,
    shares, lots: shares / 100, amount, positionPct, actualLoss,
    ...splitOneToThree(shares, price, capital, allowAdd),
    constraint, warning, scaled: false
  };
}

function allocateBflPositions(rows, options = {}) {
  const capital = Math.max(0, Number(options.capital) || DEFAULT_BFL_RISK.capital);
  const maxTotalPct = Math.min(1, Math.max(0, options.maxTotalPct ?? 1));
  const quotes = options.quotes || {};
  const plans = rows.map(row => bflPositionPlan(row, {
    ...options,
    maxTotalPct,
    livePrice: quotes[row.code]?.price
  }));

  if (!(capital > 0) || maxTotalPct <= 0) return plans;

  const totalPct = plans.reduce((acc, p) => acc + p.positionPct, 0);
  if (totalPct > maxTotalPct + 1e-6) {
    const ratio = maxTotalPct / totalPct;
    for (const p of plans) {
      if (p.shares <= 0) continue;
      const nextShares = Math.floor((p.shares * ratio) / 100) * 100;
      p.shares = nextShares;
      p.lots = nextShares / 100;
      p.amount = nextShares * p.price;
      p.positionPct = p.amount / capital;
      p.actualLoss = nextShares * p.riskPerShare;
      Object.assign(p, splitOneToThree(nextShares, p.price, capital, options.allowAdd !== false));
      p.scaled = true;
      p.constraint = `按总仓上限 ${(maxTotalPct * 100).toFixed(0)}% 等比缩仓`;
    }
  }
  return plans;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  (() => {
    const $ = id => document.getElementById(id);
    const fmt = (v, d = 2) => Number.isFinite(v) ? v.toFixed(d) : '—';
    const fmtMoney = v => Number.isFinite(v) ? Math.round(v).toLocaleString('zh-CN') + ' 元' : '—';
    const when = t => new Date(t * 1000).toLocaleTimeString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false});

    let report = null;
    let market = null;
    let hotHistory = null;
    let hotMap = {};
    let quotes = {};
    let busy = false;
    let quoteBusy = false;

    function enrichRows(rows) {
      return (rows || []).map(r => hotMap[r.code] ? {...r, ...hotMap[r.code]} : r);
    }

    function readForm() {
      const form = $('filters');
      const data = new FormData(form);
      return {
        filters: {
          model: String(data.get('model') || 'all'),
          hits: String(data.get('hits') || '3'),
          popFilter: String(data.get('popFilter') || 'top30d3'),
          maxStopPct: String(data.get('maxStopPct') ?? '5'),
          query: String(data.get('query') || '')
        },
        risk: {
          capital: Number(data.get('capital')) || DEFAULT_BFL_RISK.capital,
          winRate: Number(data.get('winRate')) || DEFAULT_BFL_RISK.winRate,
          riskPct: Number(data.get('riskPct')) || DEFAULT_BFL_RISK.riskPct,
          kellyFactor: Number(data.get('kellyFactor')) || DEFAULT_BFL_RISK.kellyFactor,
          maxSinglePct: Number(data.get('maxSinglePct')) || DEFAULT_BFL_RISK.maxSinglePct,
          regimeMode: String(data.get('regimeMode') || 'auto'),
          stopBasis: String(data.get('stopBasis') || 'auto'),
          targetRR: Number(data.get('targetRR')) || DEFAULT_BFL_RISK.targetRR
        }
      };
    }

    function emQuoteUrl(code) {
      return `https://quote.eastmoney.com/${code.startsWith('6') ? 'sh' : 'sz'}${code}.html`;
    }

    function renderPulse(rows, reg) {
      const asOf = report?.groupAsOf?.bflPullback || report?.asOf || '—';
      $('breadthDate').textContent = market?.asOf
        ? `${market.live ? '实时核验' : '大盘快照'} ${market.asOf}`
        : '等待大盘快照';

      const ratioEl = $('limitRatio');
      ratioEl.replaceChildren();
      const upSpan = document.createElement('span');
      upSpan.className = 'up-num';
      upSpan.textContent = reg.up != null ? `${reg.up} 涨停` : '— 涨停';
      const colon = document.createElement('span');
      colon.className = 'colon';
      colon.textContent = ':';
      const dnSpan = document.createElement('span');
      dnSpan.className = 'down-num';
      dnSpan.textContent = reg.down != null ? `${reg.down} 跌停` : '— 跌停';
      const meta = document.createElement('span');
      meta.className = 'ratio-meta';
      meta.textContent = reg.score != null ? `情绪分 ${reg.score}/100 · ${reg.label}` : reg.label;
      ratioEl.append(upSpan, colon, dnSpan, meta);

      const barEl = $('limitBar');
      barEl.replaceChildren();
      const total = (reg.up || 0) + (reg.down || 0);
      if (total > 0) {
        const uBar = document.createElement('div');
        uBar.className = 'bar-up';
        uBar.style.width = `${(reg.up / total) * 100}%`;
        const dBar = document.createElement('div');
        dBar.className = 'bar-down';
        dBar.style.width = `${(reg.down / total) * 100}%`;
        barEl.append(uBar, dBar);
      }
      $('limitGuidance').textContent = reg.guidance;

      const cntA = rows.filter(r => hasModel(r, 'A')).length;
      const cntC = rows.filter(r => hasModel(r, 'C')).length;
      const cntBK = rows.filter(r => hasModel(r, 'B') || hasModel(r, 'K')).length;
      const cntTop30D3 = rows.filter(r => Number(r.popRank) > 0 && Number(r.popRank) <= 30 && ((Number(r.popDays) || 0) >= 3 || r.popLongTerm || r.popTag === '持续上榜')).length;
      $('modelTotal').textContent = `基准 ${asOf} · 共 ${rows.length} 只`;

      const statsEl = $('modelStats');
      statsEl.replaceChildren();
      for (const [cls, lbl, num] of [
        ['m-a', '模型A · 踩M20', cntA],
        ['m-c', '模型C · 踩M10', cntC],
        ['m-b', '模型B/K · M5/反包', cntBK],
        ['m-pop', '24h前30·连续≥3天', cntTop30D3]
      ]) {
        const box = document.createElement('div');
        box.className = 'bfl-model-box ' + cls;
        const sm = document.createElement('small');
        sm.textContent = lbl;
        const b = document.createElement('b');
        b.textContent = String(num);
        box.append(sm, b);
        statsEl.append(box);
      }
    }

    function render() {
      if (!report) return;
      const rows = enrichRows(report.groups?.bflPullback || []);
      const asOf = report.groupAsOf?.bflPullback || report.asOf || '—';
      const stats = report.groupStats?.bflPullback;
      const genTime = report.groupGeneratedAt?.bflPullback || report.generatedAt;
      $('date').textContent = asOf;
      $('phase').textContent = stats?.mode === 'intraday' ? '盘中临时快照' : stats?.mode === 'auction' ? '竞价观察快照' : '收盘快照';
      $('stamp').textContent = genTime
        ? `更新于 ${new Date(genTime).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false})} · 复核 ${stats?.verified ?? '—'}/${stats?.universe ?? '—'}`
        : '本地快照';
      $('sourceLine').textContent = (stats?.source || report.source || '') + `（规则版本：${report.ruleVersions?.bflPullback || 'bfl-v1'}）`;

      const {filters, risk} = readForm();
      const reg = bflRegime(market, asOf, risk.regimeMode);
      renderPulse(rows, reg);

      const {selected, stageCounts} = screenBfl(rows, filters);
      const plans = allocateBflPositions(selected, {
        ...risk,
        maxTotalPct: reg.maxTotalPct,
        allowAdd: reg.allowAdd,
        quotes
      });

      $('count').textContent = `命中 ${selected.length} / 池内 ${rows.length} 只`;

      // Regime bar
      const regBar = $('regimeBar');
      regBar.className = 'regime-bar regime-' + reg.level;
      regBar.replaceChildren();
      const head = document.createElement('div');
      head.className = 'regime-head';
      const strong = document.createElement('strong');
      strong.textContent = `涨跌停闸门：${reg.label}`;
      const capSpan = document.createElement('span');
      capSpan.textContent = `允许总仓上限 ${(reg.maxTotalPct * 100).toFixed(0)}% · ${reg.allowAdd ? '可按 1:3 试错+企稳确认加仓' : '仅限轻仓试错 / 空仓观望'}`;
      const link = document.createElement('a');
      link.href = 'market.html';
      link.textContent = '查看完整大盘概览 ↗';
      head.append(strong, capSpan, link);
      const pGuide = document.createElement('p');
      pGuide.textContent = reg.guidance;
      regBar.append(head, pGuide);

      // Risk summary bar
      const activePlans = plans.filter(p => p.shares > 0);
      const totalAmt = activePlans.reduce((a, p) => a + p.amount, 0);
      const totalPct = risk.capital > 0 ? (totalAmt / risk.capital) * 100 : 0;
      const totalRiskAmt = activePlans.reduce((a, p) => a + p.actualLoss, 0);
      const sumBar = $('riskSummary');
      sumBar.replaceChildren();
      const addSummary = (label, val, warn = false) => {
        const sp = document.createElement('span');
        sp.textContent = label + ' ';
        const b = document.createElement('b');
        if (warn) b.className = 'warn';
        b.textContent = val;
        sp.append(b);
        sumBar.append(sp);
      };
      addSummary('可建仓标的', `${activePlans.length} / ${selected.length} 只`);
      addSummary('合计计划投入', `${fmtMoney(totalAmt)} (${totalPct.toFixed(1)}%)`);
      addSummary('合计极限止损', `${fmtMoney(totalRiskAmt)} (${((totalRiskAmt / risk.capital) * 100).toFixed(2)}%)`, totalRiskAmt > risk.capital * 0.04);
      addSummary('凯利参考', `${(plans[0]?.kellyPosPct * 100 || 0).toFixed(1)}% (${plans[0]?.kellyTag || '半凯利'})`);

      // Funnel stages
      const stageLabels = ['主板≥3板(换手≥2)·6大止跌形态·≥10亿·不破M20', '企稳模型(A/B/K)', '涨停次数', '24h前30·连续≥3天', '止损距≤上限', '搜索筛选'];
      const stEl = $('stages');
      stEl.replaceChildren();
      stageLabels.forEach((lbl, idx) => {
        const sp = document.createElement('span');
        sp.textContent = lbl;
        const b = document.createElement('b');
        b.textContent = String(stageCounts[idx]);
        sp.append(b);
        stEl.append(sp);
      });

      // Cards
      const cardsEl = $('cards');
      cardsEl.replaceChildren();
      if (!selected.length) {
        const blank = document.createElement('div');
        blank.className = 'blank';
        blank.textContent = rows.length
          ? '当前筛选条件下无匹配标的（可放宽「企稳模型」「人气榜筛选」或「止损/乖离上限」）。'
          : '今日收盘无符合 84宝丰隆 涨停回调多头企稳条件的标的，按纪律空仓等待。';
        cardsEl.append(blank);
        return;
      }

      selected.forEach((row, idx) => {
        const plan = plans[idx];
        const q = quotes[row.code];
        const livePx = q?.price ?? row.close;
        const liveChg = q?.change ?? row.change;
        const isA = hasModel(row, 'A');
        const g30 = Number(row.gain30 ?? 0);

        const card = document.createElement('article');
        card.className = 'pick ' + (isA ? 'bfl-model-a' : 'bfl-model-b');

        // Heading
        const h = document.createElement('div');
        h.className = 'heading';
        const left = document.createElement('div');
        const a = document.createElement('a');
        a.href = emQuoteUrl(row.code);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = row.name;
        const codeSm = document.createElement('small');
        codeSm.textContent = `${row.code} · 最近涨停 ${row.latestLimitDate || '—'}`;
        left.append(a, codeSm);

        const pxDiv = document.createElement('div');
        pxDiv.className = 'price';
        pxDiv.textContent = fmt(livePx, 2);
        const chgSp = document.createElement('span');
        chgSp.className = liveChg >= 0 ? 'up' : 'down';
        chgSp.textContent = `${liveChg >= 0 ? '+' : ''}${fmt(liveChg, 2)}%`;
        pxDiv.append(chgSp);
        if (q?.time) {
          const ts = document.createElement('small');
          ts.className = 'quote-sub';
          ts.textContent = when(q.time);
          pxDiv.append(ts);
        }
        h.append(left, pxDiv);
        card.append(h);

        // Tags
        const tags = document.createElement('div');
        tags.className = 'tags';
        if (Number(row.popRank) > 0) {
          const popTag = document.createElement('strong');
          const days = Number(row.popDays) || 0;
          const isQual = Number(row.popRank) <= 50 && (days >= 3 || row.popLongTerm || row.popTag === '持续上榜');
          popTag.className = isQual ? 'badge-pop-top' : 'badge-pop';
          const streakText = days > 0 ? ` · 连续${days}天在榜` : (row.popLongTerm || row.popTag === '持续上榜' ? ' · 持续上榜' : '');
          popTag.textContent = `🔥 24h人气 #${row.popRank}${streakText}`;
          if (Array.isArray(row.popTrail) && row.popTrail.length) {
            popTag.title = '连续在榜轨迹：' + row.popTrail.map(t => `${t.date.slice(5)} #${t.rank}`).join(' → ');
          }
          tags.append(popTag);
        }
        for (const m of (row.models || [])) {
          const sp = document.createElement('span');
          sp.className = m.includes('模型A') ? 'badge-model-a' : m.includes('模型C') ? 'badge-model-c' : m.includes('模型B') ? 'badge-model-b' : 'badge-model-k';
          sp.textContent = (m.includes('模型A') ? '★ ' : '') + m;
          tags.append(sp);
        }
        for (const pat of (row.stabilizePatterns || [])) {
          const ps = document.createElement('span');
          ps.className = 'badge-model-k';
          ps.textContent = pat;
          tags.append(ps);
        }
        const hitTag = document.createElement('strong');
        const turnCnt = Number(row.turnoverLimitCount20);
        hitTag.textContent = Number.isFinite(turnCnt) && turnCnt > 0
          ? `20日 ${row.limitCount20 || 3}板(换手${turnCnt})`
          : `20日 ${row.limitCount20 || 3} 板`;
        const pullTag = document.createElement('span');
        pullTag.textContent = `回调 ${row.pullDays || '—'} 日`;
        tags.append(hitTag, pullTag);
        if (row.stopCheck?.best) {
          const stTag = document.createElement('span');
          stTag.className = row.stopCheck.best.pct <= 5 ? 'badge-low' : 'badge-mid';
          stTag.textContent = `止损距 -${row.stopCheck.best.pct.toFixed(1)}% (${row.stopCheck.best.label})`;
          tags.append(stTag);
        }
        if (Number.isFinite(Number(row.avgAmount5))) {
          const amtTag = document.createElement('span');
          amtTag.textContent = `5日均额 ${Number(row.avgAmount5).toFixed(2)}亿`;
          tags.append(amtTag);
        }
        const gainTag = document.createElement('span');
        gainTag.textContent = `30日涨幅 +${g30.toFixed(1)}%`;
        tags.append(gainTag);
        card.append(tags);

        // Tonghuashun M5 / M10 / M20 / M30 / 企稳阳低 line
        const maDiv = document.createElement('div');
        maDiv.className = 'ma';
        const addMa = (cls, label, val) => {
          const sp = document.createElement('span');
          sp.className = cls;
          const dist = val != null && livePx > 0 && val < livePx ? ` (-${((livePx - val) / livePx * 100).toFixed(1)}%)` : '';
          sp.textContent = `${label} ${val != null ? fmt(val, 2) + dist : '—'}`;
          maDiv.append(sp);
        };
        addMa('ma-m5', 'M5', row.m5);
        addMa('ma-m10', 'M10', row.m10);
        addMa('ma-m20', 'M20黄线↑', row.m20);
        addMa('ma-m30', 'M30粉线↑', row.m30);
        addMa('', '企稳阳低', row.stabilizeLow ?? row.barLow ?? row.stopPrice);
        card.append(maDiv);

        // Position plan box
        const pBox = document.createElement('div');
        pBox.className = 'position-plan' + (plan.shares > 0 ? '' : ' observe');

        const pGrid = document.createElement('div');
        pGrid.className = 'position-grid';
        const cellBox = (lbl, mainTxt, subTxt, valCls = '') => {
          const d = document.createElement('div');
          const s1 = document.createElement('small');
          s1.textContent = lbl;
          const b = document.createElement('b');
          if (valCls) b.className = valCls;
          b.textContent = mainTxt;
          const s2 = document.createElement('small');
          s2.textContent = subTxt;
          d.append(s1, b, s2);
          return d;
        };
        pGrid.append(
          cellBox(
            '建议仓位 / 股数',
            plan.shares > 0 ? `${(plan.positionPct * 100).toFixed(1)}% · ${plan.shares}股` : '0% · 观望',
            plan.shares > 0 ? `${fmtMoney(plan.amount)} (${plan.lots}手)` : plan.constraint,
            plan.shares > 0 ? 'kelly-val' : ''
          ),
          cellBox(
            `止损价 (${plan.stopLabel})`,
            plan.stop != null ? fmt(plan.stop, 2) : '—',
            plan.stopPct != null ? `回撤 -${(plan.stopPct * 100).toFixed(2)}% · 亏${fmtMoney(plan.actualLoss)}` : '跌破防守位',
            'stop-val'
          ),
          cellBox(
            `止盈目标 (${plan.rewardRisk}:1)`,
            plan.target != null ? fmt(plan.target, 2) : '—',
            `计划买区 ${(row.entryRange || row.zone || []).map(x => fmt(x, 2)).join('–')}`,
            ''
          )
        );
        pBox.append(pGrid);

        if (plan.shares > 0) {
          const stage = document.createElement('div');
          stage.className = 'position-stage';
          const s1 = document.createElement('span');
          s1.innerHTML = '';
          const b1 = document.createElement('b');
          b1.textContent = '1:3 分批纪律：';
          const t1 = document.createTextNode(
            plan.confirmShares > 0
              ? `早盘水下低开试错 ${plan.trialShares}股 (${(plan.trialPct * 100).toFixed(1)}%) → 尾盘14:30企稳确认加 ${plan.confirmShares}股 (${(plan.confirmPct * 100).toFixed(1)}%)`
              : `分歧/轻仓仅做试错 ${plan.trialShares}股 (${(plan.trialPct * 100).toFixed(1)}%)，暂不加仓`
          );
          stage.append(b1, t1);
          pBox.append(stage);
        }

        if (plan.warning) {
          const al = document.createElement('div');
          al.className = 'position-alert';
          al.textContent = plan.warning;
          pBox.append(al);
        }

        const exitP = document.createElement('div');
        exitP.className = 'position-exit';
        const eb = document.createElement('b');
        eb.textContent = '约束与退出：';
        exitP.append(eb, document.createTextNode(`${plan.constraint}。${row.exit || ''}`));
        pBox.append(exitP);
        card.append(pBox);

        // Details
        const det = document.createElement('details');
        const sum = document.createElement('summary');
        sum.textContent = '查看完整日线依据与盘中确认条件';
        const p1 = document.createElement('p');
        p1.textContent = row.evidence || '';
        const p2 = document.createElement('p');
        p2.textContent = row.confirmation || '';
        det.append(sum, p1, p2);
        if (Array.isArray(row.popTrail) && row.popTrail.length) {
          const p3 = document.createElement('p');
          p3.textContent = '24h 人气连续在榜轨迹：' + row.popTrail.map(t => `${t.date} 第${t.rank}名`).join(' → ');
          det.append(p3);
        }
        card.append(det);

        cardsEl.append(card);
      });
    }

    async function refreshQuotes() {
      if (quoteBusy || !report) return;
      const rows = report.groups?.bflPullback || [];
      const codes = [...new Set(rows.map(r => r.code))];
      if (!codes.length) return;
      quoteBusy = true;
      $('refreshQuotes').disabled = true;
      $('notice').textContent = '正在刷新候选标的最新实时行情…';
      const next = {};
      try {
        for (let i = 0; i < codes.length; i += 50) {
          const batch = codes.slice(i, i + 50);
          let data = null;
          for (const host of ['push2.eastmoney.com', 'push2delay.eastmoney.com']) {
            try {
              const url = new URL('https://' + host + '/api/qt/ulist.np/get');
              url.search = new URLSearchParams({
                secids: batch.map(c => (c.startsWith('6') ? '1.' : '0.') + c).join(','),
                fltt: '2', fields: 'f12,f2,f3,f6,f124', _: String(Date.now())
              });
              const resp = await fetch(url, {cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000)});
              if (!resp.ok) throw Error('quote');
              const body = await resp.json();
              if (body.rc !== 0 || !body.data?.diff) throw Error('quote');
              data = Array.isArray(body.data.diff) ? body.data.diff : Object.values(body.data.diff);
              break;
            } catch {}
          }
          if (!data && window.RadarTencentQuotes) {
            try { data = await window.RadarTencentQuotes(batch); } catch {}
          }
          if (!data) continue;
          for (const row of data) {
            if (!batch.includes(row.f12)) continue;
            const num = v => v !== null && v !== '' && v !== '-' && Number.isFinite(Number(v)) ? Number(v) : null;
            next[row.f12] = {price: num(row.f2), change: num(row.f3), time: num(row.f124)};
          }
        }
        quotes = next;
        render();
        const validCnt = Object.values(quotes).filter(q => q.price > 0).length;
        $('notice').textContent = `实时行情已更新（${validCnt}/${codes.length} 只有效 · ${new Date().toLocaleTimeString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false})}）。`;
      } finally {
        quoteBusy = false;
        $('refreshQuotes').disabled = false;
      }
    }

    async function ensureMarketLatest(clock, force = false) {
      if (!window.StrategyLive?.fetchLivePulse) return false;
      if (!force && window.StrategyLive.isMarketFresh(market, clock)) return false;
      try {
        const livePulse = await window.StrategyLive.fetchLivePulse(clock);
        market = window.StrategyLive.pickFresherMarket(market, livePulse);
        window.RadarLive?.cache?.put('market-pulse', market);
        if (report) render();
        return true;
      } catch {
        return false;
      }
    }

    async function ensureHotList(force = false) {
      if (!window.StrategyLive?.fetchHotList) return;
      try {
        const liveHot = await window.StrategyLive.fetchHotList(force);
        const session = report?.groupAsOf?.bflPullback || report?.asOf || hotHistory?.asOf || null;
        const next = window.StrategyLive.computeHotStreaks
          ? window.StrategyLive.computeHotStreaks(hotHistory, liveHot, session, 50)
          : liveHot;
        if (next && Object.keys(next).length) {
          hotMap = next;
          if (report) render();
        }
      } catch {}
    }

    async function ensureLatest(force = false) {
      if (busy) return;
      busy = true;
      $('reload').disabled = true;
      try {
        if (!window.StrategyLive) return;
        const hotTask = ensureHotList(force);
        const strategyClosedToday = !force && window.StrategyLive.isAlreadyClosedToday(report, Date.now(), ['bflPullback']);
        const today = new Date().toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'});
        const marketClosedToday = !force && window.StrategyLive.isMarketFresh(market, {session: today, phase: 'close'});
        if (strategyClosedToday && marketClosedToday) {
          await hotTask;
          const asOf = report.groupAsOf?.bflPullback || report.asOf;
          $('notice').textContent = `策略与涨跌停对比均已是今日收盘最新（${asOf}），人气榜已实时联动。`;
          return;
        }
        $('notice').textContent = '正在核验最新交易日、涨跌停对比与人气榜…';
        const clock = await window.StrategyLive.marketClock();
        const phaseLabel = clock.phase === 'close' ? '收盘' : '盘中';
        const marketUpdated = await ensureMarketLatest(clock, force);
        if (!force && window.StrategyLive.isFresh(report, clock, Date.now(), ['bflPullback'])) {
          await hotTask;
          $('notice').textContent = marketUpdated
            ? `大盘涨跌停已实时更新至 ${clock.session}（${market.limits?.up ?? '—'} 涨停 : ${market.limits?.down ?? '—'} 跌停）；策略快照已是最新，人气榜已同步。`
            : `策略与涨跌停对比均已是最新（${clock.session} ${phaseLabel}），人气榜已同步。`;
          return;
        }
        const next = await window.StrategyLive.refresh(report, clock, msg => {
          $('notice').textContent = msg;
        }, {groups: ['bflPullback']});
        await hotTask;
        report = next;
        window.RadarLive?.cache?.put('strategy', next);
        $('screen').hidden = false;
        render();
        $('notice').textContent = `已更新至 ${clock.session} ${phaseLabel}快照（命中 ${(next.groups?.bflPullback || []).length} 只 · 涨跌停 ${market?.limits?.up ?? '—'}:${market?.limits?.down ?? '—'}）。`;
        refreshQuotes();
      } catch (err) {
        $('notice').textContent = report
          ? `自动更新暂不可用（${err?.message || '网络异常'}），继续展示当前快照。`
          : '策略快照暂不可用，请稍后重试。';
      } finally {
        busy = false;
        $('reload').disabled = false;
      }
    }

    async function init() {
      const cached = window.RadarLive?.cache?.get('strategy');
      if (cached?.groups?.bflPullback) report = cached;
      const pick = (a, b) => window.StrategyLive?.pickFresherMarket ? window.StrategyLive.pickFresherMarket(a, b) : (b || a);
      market = pick(window.RadarLive?.cache?.get('market'), window.RadarLive?.cache?.get('market-pulse'));

      const [stratRes, mktRes, histRes] = await Promise.allSettled([
        fetch(new URL('data/strategies.json', location.href), {cache: 'no-store', credentials: 'omit'}).then(r => r.ok ? r.json() : null),
        fetch(new URL('data/market.json', location.href), {cache: 'no-store', credentials: 'omit'}).then(r => r.ok ? r.json() : null),
        fetch(new URL('data/hot-history.json', location.href), {cache: 'no-store', credentials: 'omit'}).then(r => r.ok ? r.json() : null)
      ]);
      if (stratRes.status === 'fulfilled' && stratRes.value?.groups) {
        report = window.StrategyLive ? window.StrategyLive.mergeReports(report, stratRes.value) : stratRes.value;
      }
      if (mktRes.status === 'fulfilled' && mktRes.value) {
        market = pick(market, mktRes.value);
      }
      if (histRes.status === 'fulfilled' && histRes.value?.days) {
        hotHistory = histRes.value;
        if (window.StrategyLive?.computeHotStreaks) {
          hotMap = window.StrategyLive.computeHotStreaks(hotHistory, {}, hotHistory.asOf, 50);
        }
      }

      if (report) {
        $('screen').hidden = false;
        render();
      }
      await ensureLatest(false);
      if (report && !Object.keys(quotes).length) refreshQuotes();
    }

    $('filters').addEventListener('input', render);
    $('filters').addEventListener('change', render);
    $('reset').addEventListener('click', () => {
      $('filters').reset();
      render();
    });
    $('reload').addEventListener('click', () => ensureLatest(true));
    $('refreshQuotes').addEventListener('click', refreshQuotes);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') ensureLatest(false);
    });
    init();
  })();
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    DEFAULT_BFL_FILTERS,
    DEFAULT_BFL_RISK,
    bflRegime,
    hasModel,
    bflStopMetrics,
    bflPriority,
    screenBfl,
    splitOneToThree,
    bflPositionPlan,
    allocateBflPositions
  };
}
