'use strict';

const stages = ['24h人气前50', '连续≥3天/主板', '涨停达标', '板块龙头', '多头趋势', '均线信号', '止损≤5%', '资金确认'];

function stopMetrics(row, signals) {
  const price = Number(row.price);
  const maMap = {
    5: Number.isFinite(row.averages?.[0]) ? Number(row.averages[0]) : null,
    10: Number.isFinite(row.averages?.[1]) ? Number(row.averages[1]) : null,
    20: Number.isFinite(row.averages?.[2]) ? Number(row.averages[2]) : null
  };
  const bull = Number.isFinite(row.stabilizeLow)
    ? Number(row.stabilizeLow)
    : (row.change > 0 && Number.isFinite(row.low) && row.low < price ? Number(row.low) : null);
  const candidates = [];
  if (price > 0) {
    for (const s of (signals || [])) {
      const maVal = maMap[s.ma];
      if (maVal != null && maVal > 0 && maVal < price) {
        candidates.push({key: 'ma' + s.ma, label: `${s.ma}日均线`, stop: maVal, pct: (price - maVal) / price * 100});
      }
    }
    if (bull != null && bull > 0 && bull < price) {
      candidates.push({key: 'bull', label: '企稳阳线低点', stop: bull, pct: (price - bull) / price * 100});
    }
  }
  candidates.sort((a, b) => a.pct - b.pct);
  const within5 = candidates.filter(c => c.pct <= 5.0 + 1e-9);
  return {candidates, best: within5[0] || candidates[0] || null, within5};
}

function leaderPriority(row) {
  const hits = (row.hits || []).length;
  const rank = Number(row.rank) || 51;
  const popDays = Number(row.popDays) || 0;
  const longTerm = row.popularityTag === '持续上榜';
  const hitDates = Array.isArray(row.hits) ? row.hits.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
  const spanDays = hitDates.length >= 2
    ? Math.round((Date.parse(hitDates[hitDates.length - 1] + 'T00:00:00Z') - Date.parse(hitDates[0] + 'T00:00:00Z')) / 86400000)
    : 0;
  // Rule 1 & 2: more 20d limit-ups -> higher priority; higher 24h popularity & consecutive days -> higher priority
  const hitScore = hits * 30;
  const popScore = Math.max(0, 51 - rank) * 0.8 + popDays * 6 + (longTerm ? 15 : 0) + (spanDays >= 5 ? 5 : 0);
  return Math.round((hitScore + popScore) * 10) / 10;
}

function screenLeaders(rows, options) {
  const counts = stages.map(() => 0);
  const selected = [], checks = [];
  const maxStopPct = Number(options.maxStopPct) || 0;
  const minPopDays = Number(options.minPopDays) || 0;
  const requireLongPop = Boolean(options.longPop);
  for (const row of rows) {
    if (row.rank > options.rank) continue;
    const leaders = row.leaders.filter(x => x.rank <= options.leader);
    const signals = (row.signals || []).filter(x => !options.ma || x.ma === options.ma);
    const stopCheck = stopMetrics(row, signals);
    const stopOk = !maxStopPct || !Number.isFinite(row.price) ||
      stopCheck.candidates.some(c => c.pct <= maxStopPct + 1e-9);
    const popDays = Number(row.popDays) || 0;
    const popOk = (!minPopDays || popDays >= minPopDays || row.popularityTag === '持续上榜') &&
      (!requireLongPop || row.popularityTag === '持续上榜');
    const main = Number.isFinite(row.flow) && row.flow >= options.flow;
    const board = row.institution?.net > 0;
    const funding = {either: main || board, both: main && board, main, board}[options.mode];
    const reasons = [
      row.excluded ? '范围外' : row.missing ? '日线不足' : !popOk ? (minPopDays ? `连续在榜不足 ${minPopDays} 天（${popDays}天）` : '非持续上榜') : '',
      row.hits.length < options.hits && '涨停次数不足',
      !leaders.length && '未进热门板块指定名次',
      !row.trend && '均线未多头向上',
      !signals.length && '未触发指定均线',
      !stopOk && `止损/乖离超 ${maxStopPct}%`,
      !funding && (row.flow == null && !board ? '资金证据不足' : '未满足资金条件'),
    ];
    const stop = reasons.findIndex(Boolean);
    for (let i = 0; i <= (stop < 0 ? reasons.length : stop); i++) counts[i]++;
    checks.push({row, reason: reasons[stop] || '入选'});
    if (stop < 0) selected.push({...row, leaders, signals, main, board, stopCheck, priority: leaderPriority(row)});
  }
  selected.sort((a, b) => b.priority - a.priority || b.hits.length - a.hits.length || a.rank - b.rank);
  return {counts, selected, checks};
}

const DEFAULT_RISK = {
  capital: 100000,
  winRate: 40,
  riskPct: 1,
  kellyFactor: 0.5,
  maxSinglePct: 20,
  maxThemePct: 40,
  regimeMode: 'auto',
  stopBasis: 'auto',
  targetMode: 'high20',
};

function marketRegime(market, leadersDate, mode = 'auto') {
  if (mode === 'normal') {
    return {level: 'normal', label: '手动正常', score: market?.sentiment?.score ?? null,
      maxTotalPct: 1, allowAdd: true, synced: true,
      guidance: '按计划执行试错与企稳加仓，单只严格控仓并严守止损。'};
  }
  if (mode === 'cautious') {
    return {level: 'cautious', label: '手动分歧防守', score: market?.sentiment?.score ?? null,
      maxTotalPct: 0.6, allowAdd: false, synced: true,
      guidance: '总仓位上限 60%，仅做轻仓试错，暂不追高加仓。'};
  }
  if (mode === 'defensive') {
    return {level: 'defensive', label: '手动弱势控仓', score: market?.sentiment?.score ?? null,
      maxTotalPct: 0.2, allowAdd: false, synced: true,
      guidance: '总仓位上限 20%，仅 10% 极轻仓试错或空仓等待情绪回暖。'};
  }
  const score = Number(market?.sentiment?.score);
  const synced = Boolean(market?.asOf && (!leadersDate || market.asOf === leadersDate));
  if (!Number.isFinite(score) || !synced) {
    return {level: 'unknown', label: market?.sentiment?.label || '待同步', score: Number.isFinite(score) ? score : null,
      maxTotalPct: 1, allowAdd: true, synced: false,
      guidance: '大盘情绪快照尚未同日同步，暂按常规上限测算，开仓前请先核对大盘概览。'};
  }
  if (score >= 55) {
    return {level: 'strong', label: market.sentiment.label || '偏强', score,
      maxTotalPct: 1, allowAdd: true, synced: true,
      guidance: '赚钱效应较好：总仓位上限 100%，可按 10% 试错 + 企稳确认加仓至单只上限。'};
  }
  if (score >= 45) {
    return {level: 'neutral', label: market.sentiment.label || '分歧', score,
      maxTotalPct: 0.6, allowAdd: false, synced: true,
      guidance: '市场处于分歧期：总仓位压缩至 ≤ 60%，仅做半仓试错，不急于加仓。'};
  }
  return {level: 'weak', label: market.sentiment.label || '偏弱', score,
    maxTotalPct: 0.2, allowAdd: false, synced: true,
    guidance: '市场偏弱/退潮期：总仓位压至 ≤ 20%，建议空仓观望或仅极轻仓试错，严禁加仓。'};
}

function splitEntry(shares, price, capital, allowAdd) {
  if (!(shares > 0) || !(price > 0) || !(capital > 0)) {
    return {trialShares: 0, addShares: 0, trialAmount: 0, addAmount: 0, trialPct: 0, addPct: 0};
  }
  if (!allowAdd || shares <= 100) {
    const trialAmount = shares * price;
    return {trialShares: shares, addShares: 0, trialAmount, addAmount: 0, trialPct: trialAmount / capital, addPct: 0};
  }
  const tenPctLots = Math.floor((capital * 0.10) / price / 100) * 100;
  const halfLots = Math.floor(shares / 2 / 100) * 100;
  const trialShares = Math.max(100, Math.min(shares, tenPctLots > 0 ? Math.min(tenPctLots, halfLots || shares) : (halfLots || 100)));
  const addShares = Math.max(0, shares - trialShares);
  const trialAmount = trialShares * price;
  const addAmount = addShares * price;
  return {
    trialShares,
    addShares,
    trialAmount,
    addAmount,
    trialPct: trialAmount / capital,
    addPct: addAmount / capital
  };
}

function positionPlan(row, options = {}) {
  const capital = Math.max(0, Number(options.capital) || DEFAULT_RISK.capital);
  const winRatePct = Math.min(95, Math.max(5, Number(options.winRate) || DEFAULT_RISK.winRate));
  const riskPct = Math.min(10, Math.max(0.1, Number(options.riskPct) || DEFAULT_RISK.riskPct));
  const kellyFactor = Math.min(1, Math.max(0.1, Number(options.kellyFactor) || DEFAULT_RISK.kellyFactor));
  const maxSinglePct = Math.min(100, Math.max(5, Number(options.maxSinglePct) || DEFAULT_RISK.maxSinglePct));
  const singleCap = maxSinglePct / 100;
  const allowAdd = options.allowAdd !== false;
  const kellyTag = kellyFactor === 1 ? '全凯利' : kellyFactor === 0.5 ? '1/2 凯利' : kellyFactor === 0.25 ? '1/4 凯利' : `${kellyFactor}×凯利`;
  const stopBasis = options.stopBasis || DEFAULT_RISK.stopBasis;
  const targetMode = options.targetMode || DEFAULT_RISK.targetMode;

  const price = Number(row.price);
  const ma5 = Number.isFinite(row.averages?.[0]) ? Number(row.averages[0]) : null;
  const ma10 = Number.isFinite(row.averages?.[1]) ? Number(row.averages[1]) : null;
  const ma20 = Number.isFinite(row.averages?.[2]) ? Number(row.averages[2]) : null;
  const bull = Number.isFinite(row.stabilizeLow)
    ? Number(row.stabilizeLow)
    : (row.change > 0 && Number.isFinite(row.low) && row.low < price ? Number(row.low) : null);
  const bullDate = row.stabilizeDate || (row.change > 0 && bull != null ? row.asOf || null : null);
  const refs = {ma5, ma10, ma20, bull, bullDate};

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
  } else if (stopBasis === 'ma20') {
    pick('ma20', ma20, '20 日均线');
  } else if (stopBasis === 'bull') {
    pick('bull', bull, bullTag);
  } else {
    const signals = row.signals || [];
    const within5 = val => val != null && val > 0 && val < price && ((price - val) / price * 100) <= 5.0 + 1e-9;
    const preferList = options.ma === 20 ? [20, 10, 5] : options.ma === 10 ? [10, 5, 20] : [5, 10, 20];
    const maLookup = {5: ['ma5', ma5, '5 日均线'], 10: ['ma10', ma10, '10 日均线'], 20: ['ma20', ma20, '20 日均线']};
    const triggeredMa = signals.map(s => s.ma);
    const ordered = [...new Set([...preferList.filter(n => triggeredMa.includes(n)), ...preferList])];
    let picked = false;
    // Prefer triggered MA that satisfies <=5% stop distance first, then bull low <=5%, then any valid < price
    for (const n of ordered) {
      const [k, v, lbl] = maLookup[n];
      if (within5(v)) { pick(k, v, lbl); picked = true; break; }
    }
    if (!picked && within5(bull)) { pick('bull', bull, bullTag); picked = true; }
    if (!picked) {
      for (const n of ordered) {
        const [k, v, lbl] = maLookup[n];
        if (v != null && v < price) { pick(k, v, lbl); picked = true; break; }
      }
    }
    if (!picked && bull != null && bull < price) pick('bull', bull, bullTag);
  }

  if (!(price > 0) || !(stop > 0) || !(stop < price)) {
    return {
      valid: false, capital, winRatePct, riskPct, kellyFactor, kellyTag, maxSinglePct, maxLoss, breakEvenRR,
      stopKey, stop, stopLabel, stopPct: null, riskPerShare: null,
      target: null, targetLabel: '—', rewardRisk: 0,
      riskPositionPct: 0, kellyRiskPct: 0, kellyFullPct: 0, kellyPositionPct: 0,
      targetPct: 0, scaled: false, rawPositionPct: 0,
      shares: 0, lots: 0, amount: 0, positionPct: 0, actualLoss: 0,
      ...splitEntry(0, 0, capital, allowAdd),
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
    const effectiveSingleCap = allowAdd ? singleCap : Math.min(singleCap, 0.10);
    targetPct = Math.min(riskPositionPct, kellyPositionPct, effectiveSingleCap, 1);
    shares = Math.floor((capital * targetPct) / price / 100) * 100;
    amount = shares * price;
    positionPct = capital > 0 ? amount / capital : 0;
    actualLoss = shares * riskPerShare;
    if (shares === 0) {
      constraint = '单手（100 股）金额超过建议仓位上限';
    } else if (!allowAdd && effectiveSingleCap < Math.min(riskPositionPct, kellyPositionPct, singleCap)) {
      constraint = '分歧/弱势期仅保留 10% 试错上限';
    } else if (kellyPositionPct <= riskPositionPct && kellyPositionPct <= effectiveSingleCap) {
      constraint = `${kellyTag}仓位 ${(kellyPositionPct * 100).toFixed(1)}% 生效`;
    } else if (riskPositionPct <= effectiveSingleCap) {
      constraint = `以损定量 ${riskPct}% 生效`;
    } else {
      constraint = `单只上限 ${maxSinglePct}% 生效`;
    }
    if (stopPct < 0.015) {
      warning = '止损距现价不足 1.5%，易被日内波动扫损，建议对比 10 日均线或企稳阳线低点。';
    }
  }

  return {
    valid: true, capital, winRatePct, riskPct, kellyFactor, kellyTag, maxSinglePct, maxLoss, breakEvenRR,
    stopKey, stop, stopLabel, stopPct, riskPerShare,
    target, targetLabel, rewardRisk,
    riskPositionPct, kellyRiskPct, kellyFullPct, kellyPositionPct,
    targetPct, scaled: false, scaleReason: null, rawPositionPct: positionPct,
    shares, lots: shares / 100, amount, positionPct, actualLoss,
    ...splitEntry(shares, price, capital, allowAdd),
    constraint, warning, refs
  };
}

function allocatePositions(rows, options = {}) {
  const allowAdd = options.allowAdd !== false;
  const maxTotalPct = Math.min(1, Math.max(0, options.maxTotalPct ?? 1));
  const maxThemePct = Math.min(1, Math.max(0.1, (Number(options.maxThemePct) || DEFAULT_RISK.maxThemePct) / 100));
  const plans = rows.map(r => positionPlan(r, {...options, allowAdd}));
  const capital = plans[0]?.capital ?? (Number(options.capital) || DEFAULT_RISK.capital);
  if (!(capital > 0)) return plans;

  const working = plans.map(p => ({...p, allocatedPct: p.shares > 0 ? p.targetPct : 0}));

  // 1. Same-theme correlation cap (default <= 40% per primary theme)
  const themeBuckets = new Map();
  rows.forEach((r, idx) => {
    if (!(working[idx].allocatedPct > 0)) return;
    const theme = r.leaders?.[0]?.name;
    if (!theme) return;
    if (!themeBuckets.has(theme)) themeBuckets.set(theme, []);
    themeBuckets.get(theme).push(idx);
  });
  for (const [theme, indices] of themeBuckets) {
    if (indices.length < 2) continue;
    const themeSum = indices.reduce((s, i) => s + working[i].allocatedPct, 0);
    if (themeSum > maxThemePct) {
      const factor = maxThemePct / themeSum;
      for (const i of indices) {
        working[i].allocatedPct *= factor;
        working[i].scaled = true;
        working[i].scaleReason = `同主线「${theme}」上限 ${Math.round(maxThemePct * 100)}%`;
      }
    }
  }

  // 2. Portfolio / market-regime total capital cap (<= maxTotalPct * capital)
  const totalPct = working.reduce((s, p) => s + p.allocatedPct, 0);
  if (totalPct > maxTotalPct && totalPct > 0) {
    const factor = maxTotalPct / totalPct;
    const reason = maxTotalPct < 1 ? `情绪周期总仓上限 ${Math.round(maxTotalPct * 100)}%` : '组合总资金 100% 上限';
    for (const p of working) {
      if (!(p.allocatedPct > 0)) continue;
      p.allocatedPct *= factor;
      p.scaled = true;
      p.scaleReason = p.scaleReason ? `${p.scaleReason} + ${reason}` : reason;
    }
  }

  return working.map((p, idx) => {
    if (!p.scaled) return p;
    const price = Number(rows[idx].price);
    const shares = Math.floor((capital * p.allocatedPct) / price / 100) * 100;
    const amount = shares * price;
    const positionPct = amount / capital;
    const actualLoss = shares * p.riskPerShare;
    return {
      ...p,
      shares,
      lots: shares / 100,
      amount,
      positionPct,
      actualLoss,
      ...splitEntry(shares, price, capital, allowAdd),
      constraint: shares > 0
        ? `${p.scaleReason}（原单票 ${(p.rawPositionPct * 100).toFixed(1)}%）`
        : `${p.scaleReason}后不足 1 手（100 股）`
    };
  });
}

function evaluateDiscipline(row) {
  const rank = Number(row.rank) || 99;
  const leaders = row.leaders || [];
  const hasTopSector = leaders.some(l => l.rank === 1);
  let tier;
  if (rank <= 10 && hasTopSector) {
    tier = {code: 'core', label: '★ 核心总龙', note: '人气前 10 且主线第 1，流动性与辨识度最优'};
  } else if (rank <= 10 || hasTopSector) {
    tier = {code: 'front', label: '前排人气', note: rank <= 10 ? '人气前 10，注意核对是否弱于主线第 1' : '主线第 1，人气暂居前 10 外'};
  } else {
    tier = {code: 'follow', label: '后排跟风 · 走弱先切', note: '非人气前 10 且为板块第 2，买错或走弱须次日果断纠错'};
  }

  const heat = Number.isFinite(row.heat) && row.heat > 0 ? Number(row.heat) : null;
  const heatRatio = Number.isFinite(row.heatRatio) && row.heatRatio > 0 ? Number(row.heatRatio) : null;
  let heatInfo = null;
  if (heat != null) {
    const heatLabel = heat >= 1e4 ? (heat / 1e4).toFixed(1) + '万' : String(Math.round(heat));
    const runaway = rank === 1 && heatRatio != null && heatRatio >= 1.5;
    heatInfo = {
      heat,
      heatRatio,
      runaway,
      label: runaway
        ? `🔥 热度断档 ${heatLabel}（${heatRatio.toFixed(2)}×第2）`
        : rank === 1 && heatRatio != null
          ? `热度 ${heatLabel}（${heatRatio.toFixed(2)}×第2）`
          : heatRatio != null
            ? `热度 ${heatLabel}（${Math.round(heatRatio * 100)}%榜首）`
            : `热度 ${heatLabel}`
    };
  }

  const hits = Array.isArray(row.hits) ? row.hits.filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
  let spanDays = null;
  let persistence = null;
  if (hits.length >= 2) {
    spanDays = Math.round((Date.parse(hits[hits.length - 1] + 'T00:00:00Z') - Date.parse(hits[0] + 'T00:00:00Z')) / 86400000);
    persistence = spanDays >= 5
      ? {sustained: true, spanDays, label: `人气累积 ${spanDays} 天`}
      : {sustained: false, spanDays, label: `短期脉冲 ${spanDays} 天（持续度待验）`};
  }

  const recentDips = Number.isInteger(row.recentDips) ? row.recentDips : null;
  let dipStatus = null;
  if (recentDips != null && !row.sealed) {
    if (recentDips === 1) {
      dipStatus = {code: 'first', warn: false, count: 1, label: '首次低吸黄金点', note: '近 5 日第 1 次回调触线，大数定理胜率最优。'};
    } else if (recentDips === 2) {
      dipStatus = {code: 'second', warn: false, count: 2, label: '二次低吸（仅深水）', note: '近 5 日已第 2 次回调，仅在深水 -7% 附近具性价比，切忌半山腰追接。'};
    } else if (recentDips >= 3) {
      dipStatus = {code: 'exhausted', warn: true, count: recentDips, label: `⚠ 近 5 日第 ${recentDips} 次回调`, note: `近 5 日已出现 ${recentDips} 次回调低吸机会，接力动能持续消耗，属于模式外谨防接飞刀（已错过的买点按“拟制”跳过）。`};
    }
  }

  const change = Number(row.change);
  let entryZone;
  if (row.sealed) {
    entryZone = {code: 'sealed', label: '确认封板区', warn: false,
      note: '当日已封板，按打板/次日承接逻辑跟踪，不无脑顶一字。'};
  } else if (Number.isFinite(change) && change >= 5) {
    entryZone = {code: 'midair', label: '⚠ 半空尴尬区 · 警惕追高', warn: true,
      note: `当日已涨 +${change.toFixed(2)}% 未封板，处于 +5%～+9% 半空区，盈亏比偏低，宜等回踩或确认封板。`};
  } else if (Number.isFinite(change) && change <= -3) {
    entryZone = {code: 'deep', label: '深水低吸区', warn: false,
      note: `当日回调 ${change.toFixed(2)}% 触线承接，具备一定安全边际，严守止损位。`};
  } else {
    entryZone = {code: 'dip', label: '回踩低吸安全区', warn: false,
      note: '处于温和回踩/收复均线区间，符合低吸安全边界。'};
  }

  const executionRule = row.sealed
    ? '严禁集合竞价盲目追高；若早盘卖飞后强势回封，可接受 3%～4% 反 T 确认成本；可做可不做一律不做。'
    : '严禁集合竞价买卖（等开盘企稳）；低吸按 -3% / -7% 分档挂单，避免半山腰打光子弹；未买到教科书点位按“拟制”跳过不隔日追高。';

  let exitRule;
  if (row.sealed) {
    exitRule = '次日连板持有；若冲高不封板或破板回落至 +7% 附近及时止盈；开盘急杀超 -6% 借反抽控风险；连续 2 日走弱直接淘汰。';
  } else if (Number.isFinite(change) && change <= -3) {
    exitRule = '深水低吸次日看反包/早盘冲高兑现，不封板冲高即卖；开盘急杀超 -6% 借反抽离场；连续 2 日走弱果断淘汰。';
  } else {
    exitRule = '低吸有盈利次日早盘冲高必卖（不赌连板）；开盘急杀超 -6% 借水下反抽先控风险；买错跟风次日无条件纠错，连续 2 日走弱淘汰。';
  }

  const gain10d = Number.isFinite(row.gain10d) ? Number(row.gain10d) : null;
  const gain20d = Number.isFinite(row.gain20d) ? Number(row.gain20d) : null;
  const headroom10d = Number.isFinite(row.headroom10d) ? Number(row.headroom10d) : null;
  const boardsLeft10d = Number.isInteger(row.boardsLeft10d) ? row.boardsLeft10d : null;
  const trigger10d = Number.isFinite(row.trigger10d) ? Number(row.trigger10d) : null;

  let regulation = null;
  if ((gain10d != null && gain10d >= 100) || (headroom10d != null && headroom10d <= 0)) {
    regulation = {
      level: 'danger',
      label: `🚨 已触及 10 日严重异动红线（10日 ${gain10d != null ? '+' + gain10d.toFixed(1) + '%' : '超限'}）`,
      note: '主板 10 个交易日累计涨幅触及 100% 极易触发重点监控/停牌核查，不与监管对抗，优先保利润。'
    };
  } else if (headroom10d != null && headroom10d <= 22) {
    regulation = {
      level: 'warn',
      label: `⚠ 控异动压制区 · 距 10 日异动线仅剩 +${headroom10d.toFixed(1)}%（约 ${boardsLeft10d ?? 0} 板）`,
      note: `T+1 触发参考价 ¥${trigger10d != null ? trigger10d.toFixed(2) : '—'}，剩余主升空间受限，谨防控异动压制或进监管黑天鹅。`
    };
  } else if ((gain10d != null && gain10d >= 80) || (gain20d != null && gain20d >= 150)) {
    const detail = [
      gain10d != null ? `10日 +${gain10d.toFixed(1)}%` : null,
      gain20d != null ? `20日 +${gain20d.toFixed(1)}%` : null
    ].filter(Boolean).join(' / ');
    regulation = {
      level: 'warn',
      label: `⚠ 临近严重异动/监管预警（${detail}）`,
      note: '短期累计涨幅偏大，谨防触发交易所重点监控或停牌核查黑天鹅。'
    };
  }

  return {tier, heatInfo, persistence, dipStatus, entryZone, executionRule, exitRule, regulation,
    gain10d, gain20d, headroom10d, boardsLeft10d, trigger10d};
}

if (typeof module !== 'undefined') module.exports = {screenLeaders, positionPlan, allocatePositions, marketRegime, evaluateDiscipline, stopMetrics, leaderPriority, DEFAULT_RISK};

function init() {
  const $ = id => document.getElementById(id);
  const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const amount = v => v == null ? '缺数据' : (v > 0 ? '+' : '') +
    (Math.abs(v) >= 1e8 ? (v / 1e8).toFixed(2) + ' 亿' : (v / 1e4).toFixed(1) + ' 万');
  const md = day => day.slice(5).replace('-', '/');
  let data, marketData = null;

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
    const disc = evaluateDiscipline(r);
    const stopPctText = plan.stopPct != null ? '-' + (plan.stopPct * 100).toFixed(2) + '%' : '—';
    const kellyText = plan.kellyRiskPct > 0
      ? `${plan.kellyTag} ${(plan.kellyPositionPct * 100).toFixed(1)}%（全 ${(plan.kellyFullPct * 100).toFixed(1)}%）· 以损定量 ${(Math.min(plan.riskPositionPct, 1) * 100).toFixed(1)}%`
      : `凯利 ${(plan.kellyRiskPct * 100).toFixed(1)}%（需 ≥ ${plan.breakEvenRR.toFixed(2)}:1）`;
    const refItems = [
      ['ma5', 'MA5', plan.refs.ma5],
      ['ma10', 'MA10', plan.refs.ma10],
      ['ma20', 'MA20', plan.refs.ma20],
      ['bull', plan.refs.bullDate ? `企稳阳线低点(${md(plan.refs.bullDate)})` : '企稳阳线低点', plan.refs.bull]
    ].map(([key, label, value]) => {
      const dist = value != null && r.price > 0 && value < r.price ? ` -${((r.price - value) / r.price * 100).toFixed(1)}%` : '';
      return `<span class="${plan.stopKey === key ? 'active-stop' : ''}">${label} ${value != null ? value.toFixed(2) + dist : '暂无'}</span>`;
    }).join('');
    const stagedHtml = observe ? '' : plan.addShares > 0
      ? `<div class="position-stage"><span>① 首次试错 <b>${plan.trialShares} 股</b>（${(plan.trialPct * 100).toFixed(1)}% · ${money(plan.trialAmount)}）</span><span>② 企稳/符合预期加仓 <b>+${plan.addShares} 股</b>（+${(plan.addPct * 100).toFixed(1)}% · 加仓后整体止损上移至保本位 ¥${r.price.toFixed(2)} 附近）</span></div>`
      : `<div class="position-stage"><span>① 仅轻仓试错 <b>${plan.trialShares} 股</b>（${(plan.trialPct * 100).toFixed(1)}% · ${money(plan.trialAmount)}），当前环境/手数不建议追加</span></div>`;
    const alerts = [];
    if (disc.regulation) alerts.push(`<div class="position-alert ${disc.regulation.level}">${esc(disc.regulation.label)} · ${esc(disc.regulation.note)}</div>`);
    if (disc.dipStatus?.warn) alerts.push(`<div class="position-alert warn">${esc(disc.dipStatus.label)} · ${esc(disc.dipStatus.note)}</div>`);
    if (disc.entryZone.warn) alerts.push(`<div class="position-note">⚠ ${esc(disc.entryZone.note)}</div>`);
    if (disc.tier.code === 'follow') alerts.push(`<div class="position-note">⚠ ${esc(disc.tier.note)}</div>`);
    if (plan.warning) alerts.push(`<div class="position-note">⚠ ${esc(plan.warning)}</div>`);
    return `<article class="pick tier-${disc.tier.code}">
      <div class="heading">
        <div><a href="${esc(link)}" target="_blank" rel="noopener">${esc(r.name)} ↗</a> <small>${esc(r.code)}</small></div>
        <div class="price">${r.price.toFixed(2)} <span class="${direction}">${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%</span></div>
      </div>
      <div class="tags"><strong class="tier-badge tier-${disc.tier.code}">${esc(disc.tier.label)}</strong><strong>24h人气 #${r.rank}</strong>${r.popDays ? `<strong class="heat-tag">连续 ${r.popDays} 天在榜</strong>` : ''}${disc.heatInfo ? `<span class="${disc.heatInfo.runaway ? 'heat-runaway' : 'heat-tag'}">${esc(disc.heatInfo.label)}</span>` : ''}${r.popularityTag ? `<strong class="heat-tag">${esc(r.popularityTag)}</strong>` : ''}<strong>20 日 ${r.hits.length} 次涨停</strong><span>优先度 ${(r.priority ?? leaderPriority(r)).toFixed(0)}分</span>${r.stopCheck?.best ? `<span class="${r.stopCheck.best.pct <= 5 ? '' : 'warn-tag'}">最近止损 -${r.stopCheck.best.pct.toFixed(1)}% (${esc(r.stopCheck.best.label)})</span>` : ''}<span class="zone-badge zone-${disc.entryZone.code}">${esc(disc.entryZone.label)}</span>${disc.dipStatus ? `<span class="dip-badge dip-${disc.dipStatus.code}">${esc(disc.dipStatus.label)}</span>` : ''}${disc.persistence ? `<span class="${disc.persistence.sustained ? '' : 'warn-tag'}">${esc(disc.persistence.label)}</span>` : ''}${r.sealed ? '<strong>当日涨停</strong>' : ''}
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
        ${stagedHtml}
        <div class="position-exit"><b>买入执行：</b>${esc(disc.executionRule)}</div>
        <div class="position-exit"><b>退出纪律：</b>${esc(disc.exitRule)}</div>
        <div class="position-refs">${refItems}${disc.headroom10d != null ? `<span class="${disc.headroom10d <= 22 ? 'warn-ref' : ''}">10日异动空间 ${disc.headroom10d > 0 ? '+' : ''}${disc.headroom10d.toFixed(1)}%（约 ${disc.boardsLeft10d ?? 0} 板${disc.trigger10d != null ? ' · 触发价 ¥' + disc.trigger10d.toFixed(2) : ''}）</span>` : ''}${disc.gain10d != null ? `<span>10日涨幅 ${disc.gain10d > 0 ? '+' : ''}${disc.gain10d.toFixed(1)}%</span>` : ''}${disc.gain20d != null ? `<span>20日涨幅 ${disc.gain20d > 0 ? '+' : ''}${disc.gain20d.toFixed(1)}%</span>` : ''}</div>
        ${alerts.join('')}
      </div>
      <details><summary>核对涨停日期与信号</summary>
        <p>${esc(r.source)}日线 · 当日最低 ${r.low.toFixed(2)}${r.recentHigh ? ' · 20 日高点 ' + r.recentHigh.toFixed(2) : ''} · 三条均线均上行。百分比为价格高于均线的幅度。</p>
        <p>涨停日　${esc(r.hits.map(md).join('、'))}</p>
        ${Array.isArray(r.popTrail) && r.popTrail.length ? `<p>24h 人气连续在榜　${esc(r.popTrail.map(t => `${md(t.date)} #${t.rank}`).join(' → '))}</p>` : ''}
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
      maxStopPct: Number(raw.maxStopPct) || 0,
      minPopDays: Number(raw.minPopDays) || 0,
      longPop: raw.longPop === '1',
      flow: Number(raw.flow),
      mode: raw.mode,
      capital: Number(raw.capital) || DEFAULT_RISK.capital,
      winRate: Number(raw.winRate) || DEFAULT_RISK.winRate,
      riskPct: Number(raw.riskPct) || DEFAULT_RISK.riskPct,
      kellyFactor: Number(raw.kellyFactor) || DEFAULT_RISK.kellyFactor,
      maxSinglePct: Number(raw.maxSinglePct) || DEFAULT_RISK.maxSinglePct,
      regimeMode: raw.regimeMode || DEFAULT_RISK.regimeMode,
      stopBasis: raw.stopBasis || DEFAULT_RISK.stopBasis,
      targetMode: raw.targetMode || DEFAULT_RISK.targetMode,
    };
    const regime = marketRegime(marketData, data.asOf, options.regimeMode);
    const {counts, selected, checks} = screenLeaders(data.rows, options);
    const plans = allocatePositions(selected.map(r => ({...r, asOf: data.asOf})), {
      ...options,
      allowAdd: regime.allowAdd,
      maxTotalPct: regime.maxTotalPct,
    });
    const totalAmount = plans.reduce((s, p) => s + p.amount, 0);
    const totalTrialAmount = plans.reduce((s, p) => s + p.trialAmount, 0);
    const totalLoss = plans.reduce((s, p) => s + p.actualLoss, 0);
    const totalPct = options.capital > 0 ? totalAmount / options.capital * 100 : 0;
    const trialTotalPct = options.capital > 0 ? totalTrialAmount / options.capital * 100 : 0;
    const maxLoss = options.capital * (options.riskPct / 100);
    const breakEven = ((100 - options.winRate) / options.winRate).toFixed(2);
    const kellyLabel = options.kellyFactor === 1 ? '全凯利' : options.kellyFactor === 0.5 ? '1/2 凯利' : options.kellyFactor === 0.25 ? '1/4 凯利' : `${options.kellyFactor}×凯利`;
    const wasScaled = plans.some(p => p.scaled);
    const disciplines = selected.map(evaluateDiscipline);
    const actionableCore = selected.filter((_, i) => plans[i].shares > 0 && disciplines[i].tier.code === 'core').length;
    const noCoreWarning = actionableCore === 0
      ? '<p class="regime-empty-warn">⚠ 当前无凯利达标的「★ 核心总龙」，宁可空仓等待（不要倒在模式票出现以前，警惕鸡肋期为了交易而轻仓乱试错杂毛）。</p>'
      : '';
    $('regimeBar').className = 'regime-bar regime-' + regime.level;
    $('regimeBar').innerHTML =
      `<div class="regime-head"><strong>环境开关 · 大盘情绪 ${regime.score != null ? regime.score + ' 分（' + esc(regime.label) + '）' : esc(regime.label)}</strong>` +
      `<span>总仓上限 <b>${Math.round(regime.maxTotalPct * 100)}%</b> · 单只上限 <b>${options.maxSinglePct}%</b> · 同主线上限 <b>40%</b> · ${regime.allowAdd ? '允许试错 + 确认加仓' : '仅试错，禁止加仓'}</span>` +
      `<a href="market.html">核对大盘概览 ↗</a></div>` +
      `<p>${esc(regime.guidance)} 交易纪律：严禁集合竞价买卖；盈亏比不达标直接放弃；连续 3 笔止损或回撤达 5% 强制减半仓复盘。</p>` +
      noCoreWarning;
    $('riskSummary').innerHTML =
      `<span>总资金 <b>${money(options.capital)}</b></span>` +
      `<span>单只止损 <b>${options.riskPct}%（${money(maxLoss)}）</b></span>` +
      `<span>口径 <b>${kellyLabel}</b> · 胜率 <b>${options.winRate}%</b>（平衡 ${breakEven}:1）</span>` +
      `<span>首笔试错合计 <b>${trialTotalPct.toFixed(1)}%（${money(totalTrialAmount)}）</b></span>` +
      `<span>加仓后满计划 <b>${totalPct.toFixed(1)}%（${money(totalAmount)}）</b></span>` +
      `<span>最大止损敞口 <b>${money(totalLoss)}</b></span>` +
      (wasScaled ? '<span class="warn">已按主线/情绪总仓上限自动缩仓</span>' : '');
    $('stages').innerHTML = stages.map((s, i) => `<span>${s} <b>${counts[i]}</b></span>`).join('');
    $('count').textContent = selected.length + ' 只入选';
    $('cards').innerHTML = selected.map((r, i) => card(r, plans[i])).join('') ||
      '<p class="blank">当前条件下无可确认的龙头。展开下方明细可查看每只股票的首个未通过条件。</p>';
    $('checks').innerHTML = checks.map(({row:r, reason}) => `
      <div><small>#${r.rank}</small><span>${esc(r.name || r.code)}</span><span>${r.excluded ? '—' : r.hits.length + ' 次涨停'}</span>
      <span class="${reason === '入选' ? 'pass' : ''}">${reason}</span></div>`).join('');
  }

  async function loadMarket() {
    const pick = (a, b) => window.StrategyLive?.pickFresherMarket ? window.StrategyLive.pickFresherMarket(a, b) : (b || a);
    let best = null;
    for (const key of ['radar-live-market', 'radar-live-market-pulse']) {
      try {
        const raw = JSON.parse(localStorage.getItem(key));
        if (raw?.version === 1 && raw.data?.asOf) best = pick(best, raw.data);
      } catch {}
    }
    try {
      const response = await fetch('data/market.json', {cache: 'no-store', signal: AbortSignal.timeout(6000)});
      if (response.ok) best = pick(best, await response.json());
    } catch {}
    if (window.StrategyLive?.marketClock && window.StrategyLive?.fetchLivePulse) {
      try {
        const clock = await window.StrategyLive.marketClock();
        if (!window.StrategyLive.isMarketFresh(best, clock)) {
          const livePulse = await window.StrategyLive.fetchLivePulse(clock);
          best = pick(best, livePulse);
          try { localStorage.setItem('radar-live-market-pulse', JSON.stringify({version: 1, data: best})); } catch {}
        }
      } catch {}
    }
    return best;
  }

  async function load() {
    $('reload').disabled = true;
    $('notice').textContent = '正在读取快照…';
    try {
      const [response, market] = await Promise.all([
        fetch('data/leaders.json', {cache: 'no-store', signal: AbortSignal.timeout(15000)}),
        loadMarket()
      ]);
      if (!response.ok) throw Error();
      const next = await response.json();
      if (!next.rows?.length || !next.themes?.length || next.history?.length !== 10) throw Error();
      data = next;
      marketData = market;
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
