'use strict';

const stages = ['24h人气前10', '主板非ST', '持续在榜(≥一周)', '同板块核心#1', '未淘汰/模式内'];
const strictStages = ['24h人气前50', '连续≥3天/主板', '涨停达标', '板块龙头', '多头趋势', '均线信号', '止损≤5%', '资金确认'];
const DEFAULT_SHANXIA_MIN_POP_DAYS = 5;
const NOISE_TAGS = new Set(['', '-', '--', '其他', '其它', '未知', '央企', '国企改革', '地方国企', '国企', '股权转让', '昨日涨停', '超跌反弹', '公告', '次新股', '“羊”字辈', '羊字辈']);

function sectorTags(row) {
  const tags = [];
  const seen = new Set();
  const push = raw => {
    const t = String(raw || '').trim();
    if (!t || NOISE_TAGS.has(t) || seen.has(t)) return;
    seen.add(t);
    tags.push(t);
  };
  for (const c of (row.concepts || [])) push(c);
  for (const l of (row.leaders || [])) push(l.name);
  return tags;
}

function primarySectorLabel(row) {
  const c = (row.concepts || []).map(x => String(x || '').trim()).filter(x => x && !NOISE_TAGS.has(x));
  if (c.length) return c.slice(0, 2).join(' / ');
  const l = (row.leaders || []).map(x => String(x?.name || '').trim()).filter(x => x && !NOISE_TAGS.has(x));
  if (l.length) return l[0];
  return '独立题材';
}

function findOverlapSector(rowA, rowB) {
  const setA = new Set(sectorTags(rowA));
  for (const tag of sectorTags(rowB)) {
    if (setA.has(tag)) return tag;
  }
  return null;
}

const round2 = v => Math.round(v * 100) / 100;

function shanxiaLevels(price) {
  const p = Number(price);
  if (!(p > 0)) return null;
  return {
    base: round2(p),
    dipRegularLow: round2(p * 0.97),
    dipRegularHigh: round2(p * 0.98),
    dipDeepLow: round2(p * 0.92),
    dipDeepHigh: round2(p * 0.93),
    killStop: round2(p * 0.94),
    midAirLow: round2(p * 1.06),
    midAirHigh: round2(p * 1.09),
    boardBreakExit: round2(p * 1.07),
    limitUp: round2(p * 1.10),
    limitDown: round2(p * 0.90),
    antiT3: round2(p * 1.03),
    antiT4: round2(p * 1.04),
  };
}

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
  const heatRatio = Number.isFinite(row.heatRatio) ? Number(row.heatRatio) : 0;
  const hitScore = hits * 30;
  const popScore = Math.max(0, 51 - rank) * 0.8 + popDays * 6 + (longTerm ? 15 : 0) + (spanDays >= 5 ? 5 : 0) + (heatRatio >= 1.5 ? 20 : 0);
  return Math.round((hitScore + popScore) * 10) / 10;
}

function screenLeaders(rows, options) {
  const filterMode = options.strategyMode || 'strict';
  if (filterMode === 'shanxia') {
    const counts = stages.map(() => 0);
    const selected = [], checks = [];
    const maxRank = Number(options.rank) || 10;
    const minPopDays = Number.isFinite(Number(options.minPopDays)) ? Number(options.minPopDays) : DEFAULT_SHANXIA_MIN_POP_DAYS;
    const ordered = rows.filter(r => r.rank <= maxRank).sort((a, b) => a.rank - b.rank);
    const activeSectorCores = [];
    for (const row of ordered) {
      const popDays = Number(row.popDays) || 0;
      const popOk = !minPopDays || popDays >= minPopDays;
      const disc = evaluateDiscipline(row);
      const notEliminated = disc.lifecycle.code !== 'eliminated';
      const inMode = disc.regulation?.level !== 'danger' && !disc.dipStatus?.warn;
      const overlapCore = (!row.excluded && !row.missing && popOk)
        ? activeSectorCores.find(c => findOverlapSector(c, row))
        : null;
      const overlapTag = overlapCore ? findOverlapSector(overlapCore, row) : null;
      const reasons = [
        (row.excluded || row.missing) ? (row.excluded ? '范围外（非沪深主板/ST）' : '日线不足') : '',
        !popOk ? `连续在榜 ${popDays} 天（未满 ${minPopDays} 天持续一周）` : '',
        overlapCore ? `同「${overlapTag}」后排（已有 #${overlapCore.rank} ${overlapCore.name}）` : '',
        (!notEliminated || !inMode) ? (!notEliminated ? `连续 ${disc.weakStreak} 日走弱（996淘汰）` : (disc.regulation?.level === 'danger' ? '触及异动监管红线' : `本轮第 ${disc.dipStatus?.count || 3} 次低吸（模式外）`)) : '',
      ];
      const stop = reasons.findIndex(Boolean);
      counts[0]++;
      for (let i = 0; i < reasons.length; i++) {
        if (stop < 0 || i < stop) counts[i + 1]++;
      }
      checks.push({row, reason: reasons[stop] || '入选'});
      if (stop < 0) {
        activeSectorCores.push(row);
        selected.push({...row, stopCheck: stopMetrics(row, row.signals), priority: leaderPriority(row), sectorLabel: primarySectorLabel(row)});
      }
    }
    selected.sort((a, b) => a.rank - b.rank || b.priority - a.priority);
    return {counts, selected, checks};
  }

  const counts = strictStages.map(() => 0);
  const selected = [], checks = [];
  const maxStopPct = Number(options.maxStopPct) || 0;
  const minPopDays = Number(options.minPopDays) || 0;
  const requireLongPop = Boolean(options.longPop);
  for (const row of rows) {
    if (row.rank > options.rank) continue;
    const leaders = (row.leaders || []).filter(x => x.rank <= options.leader);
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
      (row.hits || []).length < options.hits && '涨停次数不足',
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
      guidance: '大盘情绪快照尚未同日同步，山霞H口径下仍可只盯同花顺前10人气核心，开仓前请核对大盘。'};
  }
  if (score >= 55) {
    return {level: 'strong', label: market.sentiment.label || '偏强', score,
      maxTotalPct: 1, allowAdd: true, synced: true,
      guidance: '赚钱效应较好：山霞H单票参考 30%～40%（上限 60%）；稳健口径单只 ≤ 20%（10% 试错 + 10% 确认加仓）。'};
  }
  if (score >= 45) {
    return {level: 'neutral', label: market.sentiment.label || '分歧', score,
      maxTotalPct: 0.6, allowAdd: false, synced: true,
      guidance: '市场处于分歧期：保持高机动性留足现金（总仓 ≤ 60%），只做 #1 核心低吸，拒做杂毛试错。'};
  }
  return {level: 'weak', label: market.sentiment.label || '偏弱', score,
    maxTotalPct: 0.2, allowAdd: false, synced: true,
    guidance: '市场偏弱/退潮期：警惕“鸡肋行情轻仓乱试错”，无核心总龙宁可空仓等待。'};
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
  const sectorName = primarySectorLabel(row);
  if (rank <= 10 && hasTopSector) {
    tier = {code: 'core', label: `★ 板块核心 · ${sectorName}`, note: '同花顺前 10 且为所在板块核心龙头，流动性与辨识度最优'};
  } else if (rank <= 10) {
    tier = {code: 'front', label: `前排人气 · ${sectorName}`, note: '同花顺前 10，若同板块有更高人气票则只做更高的那只'};
  } else {
    tier = {code: 'follow', label: '前10外 · 观察', note: '不在同花顺前 10 核心池，零容忍后排杂毛'};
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
      : {sustained: false, spanDays, label: `短期脉冲 ${spanDays} 天（需≥1周累积）`};
  }

  const weakStreak = Number.isInteger(row.weakStreak) ? row.weakStreak : 0;
  let lifecycle;
  if (weakStreak >= 2) {
    lifecycle = {
      code: 'eliminated',
      warn: true,
      weakStreak,
      label: `✕ 连续 ${weakStreak} 日走弱淘汰`,
      note: '龙头“996”生命周期：允许休整 1 天，连续 2 天走弱直接淘汰；弱势第 2 天禁低吸，只认重新封板确认。'
    };
  } else if (weakStreak === 1) {
    lifecycle = {
      code: 'rest',
      warn: false,
      weakStreak,
      label: '休整第 1 天（允许）',
      note: '龙头允许休整 1 天，观察明日是否转强；若连续第 2 天走弱立刻触发淘汰红线。'
    };
  } else {
    lifecycle = {
      code: 'active',
      warn: false,
      weakStreak: 0,
      label: '走势未触发走弱淘汰',
      note: '未触发连续 2 日走弱红线。'
    };
  }

  const recentDips = Number.isInteger(row.recentDips) ? row.recentDips : null;
  let dipStatus = null;
  if (recentDips != null) {
    if (row.sealed || recentDips === 0) {
      dipStatus = {
        code: 'fresh',
        warn: false,
        count: 0,
        label: row.sealed ? '今日封板 · 新轮起点' : '本轮尚未出现低吸点',
        note: '本轮尚未消耗低吸次数，后续首次回踩 -2%～-3% 为黄金买点。'
      };
    } else if (recentDips === 1) {
      dipStatus = {
        code: 'first',
        warn: false,
        count: 1,
        label: '本轮第 1 次低吸（黄金点）',
        note: '大数定理黄金点：本轮首次回踩，每轮上限 1 次常规低吸 + 1 次深水低吸。'
      };
    } else if (recentDips === 2) {
      dipStatus = {
        code: 'second',
        warn: false,
        count: 2,
        label: '本轮第 2 次低吸（仅深水）',
        note: '常规低吸额度已用，仅在恐慌深水 -7%～-8% 具性价比，切忌半山腰追接。'
      };
    } else {
      dipStatus = {
        code: 'exhausted',
        warn: true,
        count: recentDips,
        label: `⚠ 本轮第 ${recentDips} 次回调（模式外）`,
        note: `自上次涨停后已回调 ${recentDips} 次，接力动能持续消耗，属于模式外谨防核按钮（错过点位按“拟制”跳过）。`
      };
    }
  }

  const change = Number(row.change);
  let entryZone;
  if (row.sealed) {
    entryZone = {code: 'sealed', label: '确认封板区', warn: false,
      note: '当日已封板：不无脑顶一字，持仓盯明日连板或盘中炸板回落至 +7% 以下立刻止盈。'};
  } else if (row.unsealedLimitDown) {
    entryZone = {code: 'rebound', label: '一字跌停放量开板', warn: false,
      note: '仅限空仓者在地板附近翘板套利（绝不带套牢底仓补仓），次日无论红绿冲高无条件兑现。'};
  } else if (Number.isFinite(change) && change >= 6) {
    entryZone = {code: 'midair', label: '🚫 +6%～+9% 半空追高禁区', warn: true,
      note: `当日已涨 +${change.toFixed(2)}% 未封板，处于山霞H严禁的 +6%～+9% 半空追高区；没先手宁可等低吸或等封板确认，绝不半空追。`};
  } else if (Number.isFinite(change) && change >= 5) {
    entryZone = {code: 'midair', label: '⚠ 逼近半空区 · 警惕追高', warn: true,
      note: `当日已涨 +${change.toFixed(2)}% 未封板，盈亏比偏低，宜等回踩低吸或确认封板。`};
  } else if (Number.isFinite(change) && change <= -6) {
    entryZone = {code: 'deep', label: '恐慌深水低吸区', warn: false,
      note: `当日深水 ${change.toFixed(2)}%：无利空充分换手可看尾盘反核低吸；持仓者注意 -6% 反抽控风险红线。`};
  } else if (Number.isFinite(change) && change <= -2) {
    entryZone = {code: 'dip', label: '常规回踩低吸区（-2%～-3%）', warn: false,
      note: `当日回踩 ${change.toFixed(2)}%，落入高人气股首阴低吸安全区。`};
  } else {
    entryZone = {code: 'dip', label: '震荡承接区', warn: false,
      note: '温和震荡未进 +6%～+9% 禁区，明日挂单仍以 -2%～-3% / -7%～-8% 为准。'};
  }

  const executionRule = row.sealed
    ? '严禁集合竞价盲目追高；若早盘卖飞后强势回封，可多花 3%～4% 打板买回（换确定性）；可做可不做一律不做。'
    : '严禁集合竞价买卖（等开盘企稳）；低吸按 -2%～-3% / -7%～-8% 分档挂单，避免半山腰打光子弹；未买到教科书点位按“拟制”跳过不隔日追高。';

  let exitRule;
  if (row.sealed) {
    exitRule = '封板持有至次日：盘中炸板回落至 +7% 以下立刻止盈；开盘急杀超 -6% 借反抽控风险；连续 2 日走弱直接淘汰。';
  } else if (Number.isFinite(change) && change <= -3) {
    exitRule = '深水套牢无砸盘次日看反包（封板持有，冲高不封板即卖）；开盘急杀超 -6% 借反抽离场；连续 2 日走弱果断淘汰。';
  } else {
    exitRule = '常规低吸有盈利次日早盘冲高必卖（不赌连板）；开盘急杀超 -6% 借水下反抽先控风险；买错跟风次日不看盈亏割肉，连续 2 日走弱淘汰。';
  }

  const gain10d = Number.isFinite(row.gain10d) ? Number(row.gain10d) : null;
  const gain20d = Number.isFinite(row.gain20d) ? Number(row.gain20d) : null;
  const gain30d = Number.isFinite(row.gain30d) ? Number(row.gain30d) : null;
  const headroom10d = Number.isFinite(row.headroom10d) ? Number(row.headroom10d) : null;
  const boardsLeft10d = Number.isInteger(row.boardsLeft10d) ? row.boardsLeft10d : null;
  const trigger10d = Number.isFinite(row.trigger10d) ? Number(row.trigger10d) : null;
  const headroom30d = Number.isFinite(row.headroom30d) ? Number(row.headroom30d) : null;
  const boardsLeft30d = Number.isInteger(row.boardsLeft30d) ? row.boardsLeft30d : null;
  const trigger30d = Number.isFinite(row.trigger30d) ? Number(row.trigger30d) : null;

  let regulation = null;
  if ((gain10d != null && gain10d >= 100) || (headroom10d != null && headroom10d <= 0) ||
      (gain30d != null && gain30d >= 200) || (headroom30d != null && headroom30d <= 0)) {
    const is30 = (gain30d != null && gain30d >= 200) || (headroom30d != null && headroom30d <= 0);
    regulation = {
      level: 'danger',
      label: is30
        ? `🚨 已触及 30 日严重异动红线（30日 ${gain30d != null ? '+' + gain30d.toFixed(1) + '%' : '超限'}）`
        : `🚨 已触及 10 日严重异动红线（10日 ${gain10d != null ? '+' + gain10d.toFixed(1) + '%' : '超限'}）`,
      note: '进监管 = 天道压制，市场共识随时瓦解；不与监管对抗，有流动性立刻离场保利润。'
    };
  } else if ((headroom10d != null && headroom10d <= 22) || (headroom30d != null && headroom30d <= 22)) {
    const parts = [];
    if (headroom10d != null && headroom10d <= 22) parts.push(`10日仅剩 +${headroom10d.toFixed(1)}%（约 ${boardsLeft10d ?? 0} 板）`);
    if (headroom30d != null && headroom30d <= 22) parts.push(`30日仅剩 +${headroom30d.toFixed(1)}%（约 ${boardsLeft30d ?? 0} 板）`);
    regulation = {
      level: 'warn',
      label: `⚠ 控异动压制区 · ${parts.join(' / ')}`,
      note: `剩余安全空间 ≤ 22%，性价比骤降；刚控完异动打开 60%~70% 空间才是高盈亏比主升段。`
    };
  } else if ((gain10d != null && gain10d >= 80) || (gain20d != null && gain20d >= 150)) {
    const detail = [
      gain10d != null ? `10日 +${gain10d.toFixed(1)}%` : null,
      gain20d != null ? `20日 +${gain20d.toFixed(1)}%` : null
    ].filter(Boolean).join(' / ');
    regulation = {
      level: 'warn',
      label: `⚠ 临近严重异动预警（${detail}）`,
      note: '短期累计涨幅偏大，谨防触发控异动或交易所重点监控。'
    };
  }

  return {
    tier, heatInfo, persistence, lifecycle, weakStreak, dipStatus, entryZone,
    executionRule, exitRule, regulation,
    gain10d, gain20d, gain30d,
    headroom10d, boardsLeft10d, trigger10d,
    headroom30d, boardsLeft30d, trigger30d,
    isLimitDown: Boolean(row.isLimitDown),
    unsealedLimitDown: Boolean(row.unsealedLimitDown),
  };
}

function buildShanxiaPlan(row, posMode = 'shanxia', riskOptions = DEFAULT_RISK) {
  const disc = evaluateDiscipline(row);
  const lv = shanxiaLevels(row.price);
  const baseText = lv ? `¥${lv.base.toFixed(2)}` : '—';
  const lowDipText = lv ? `¥${lv.dipRegularLow.toFixed(2)} – ¥${lv.dipRegularHigh.toFixed(2)}` : '—';
  const deepDipText = lv ? `¥${lv.dipDeepLow.toFixed(2)} – ¥${lv.dipDeepHigh.toFixed(2)}` : '—';
  const breakText = lv ? `¥${lv.boardBreakExit.toFixed(2)}` : '—';
  const killText = lv ? `¥${lv.killStop.toFixed(2)}` : '—';
  const midAirText = lv ? `¥${lv.midAirLow.toFixed(2)} – ¥${lv.midAirHigh.toFixed(2)}` : '—';
  const limitUpText = lv ? `¥${lv.limitUp.toFixed(2)}` : '—';
  const antiTText = lv ? `¥${lv.antiT3.toFixed(2)} – ¥${lv.antiT4.toFixed(2)}` : '—';

  const blockedReasons = [];
  if (row.excluded) blockedReasons.push('非沪深主板或含 ST/退市风险');
  if (row.missing) blockedReasons.push('缺少连续 21 日 K 线');
  if (disc.regulation?.level === 'danger') blockedReasons.push('已触及 10 日/30 日严重异动红线（天道压制）');
  if (disc.lifecycle.code === 'eliminated') blockedReasons.push(`连续 ${disc.weakStreak} 日走弱（996 生命周期淘汰）`);
  if (disc.dipStatus?.warn) blockedReasons.push(`本轮已回调 ${disc.dipStatus.count} 次（超过 1 常规 + 1 深水上限）`);

  let verdict, verdictCode;
  if (blockedReasons.length) {
    verdictCode = 'blocked';
    verdict = `暂不上车 · ${blockedReasons[0]}`;
  } else if (row.unsealedLimitDown) {
    verdictCode = 'rebound';
    verdict = '一字跌停翘板套利（仅限空仓者地板试错）';
  } else if (row.sealed) {
    verdictCode = 'sealed';
    verdict = row.rank === 1
      ? '今日封板 · 明日不顶一字，等首阴低吸或回封反 T'
      : '今日封板 · 仅在 #1 控异动/走弱时切入观察';
  } else if (Number.isFinite(row.change) && row.change >= 6) {
    verdictCode = 'midair';
    verdict = '处于 +6%～+9% 半空禁区 · 严禁追高，等回踩或封板';
  } else if (Number.isFinite(row.change) && row.change <= -6) {
    verdictCode = 'deep';
    verdict = '深水区 · 无利空尾盘充分换手可低吸博次日反包';
  } else {
    verdictCode = 'dip';
    verdict = disc.dipStatus?.count === 2
      ? '等待恐慌深水低吸（常规额度已用）'
      : '明日首阴回踩低吸候选（按 -2%～-3% / -7%～-8% 分档）';
  }

  const sectorLabel = primarySectorLabel(row);
  const whenBuy = [
    `严禁 9:15–9:25 集合竞价买卖，等开盘 9:30 后分时企稳再动。`,
    `半空禁区：明日涨幅落在 +6%～+9%（${midAirText}）未封板时，宁可错过绝不追高。`,
    `拟制铁律：如果完美低吸点错过没买到，在心里“拟制”为已成交，绝不隔天去追高。`,
    `同板块纪律：属于「${sectorLabel}」方向，同板块有多只在前 10 时只做人气最高的核心，不买后排跟风。`
  ];

  const dipLine = disc.dipStatus?.count >= 3
    ? `⛔ 本轮已回调 ${disc.dipStatus.count} 次，超过「1 常规 + 1 深水」上限，属于模式外，禁止低吸接飞刀。`
    : disc.dipStatus?.count === 2
      ? `常规低吸额度已用：明日仅盯恐慌深水 -7%～-8%（${deepDipText}）且无重大利空分时承接时小试。`
      : `常规首阴低吸（-2%～-3%）：${lowDipText}；恐慌深水低吸（-7%～-8%）：${deepDipText}（以今收 ${baseText} 推演，每轮最多各 1 次）。`;
  const whenDip = disc.lifecycle.code === 'eliminated'
    ? `⛔ 当前已连续 ${disc.weakStreak} 日走弱，山霞H铁律：弱势第 2 天起严禁低吸！只能等重新强势封板确认。`
    : `${dipLine} 若无利空从高位杀至深水、尾盘低位充分换手，也可做尾盘反核低吸博次日冲高/反包。`;

  const whenBoard = row.unsealedLimitDown
    ? `不追涨停板！一字跌停翘板只在放巨量开板当天于地板附近（空仓）低吸；绝不带套牢底仓补仓。`
    : disc.lifecycle.code === 'eliminated'
      ? `走弱淘汰期唯一允许的回买信号：重新强势放量封死涨停（${limitUpText}）才算转强确认，否则观望。`
      : `没有先手要么低吸、要么确认封板（${limitUpText}）。若卖飞后龙头重新强势封板，不怕多花 3%～4%（${antiTText} 区间参照）打板买回，那是购买确定性的机会成本。`;

  const whenSell = [
    `常规低吸有浮盈 → 次日早盘冲高无条件兑现（不赌连板）。`,
    `深水套牢无明显砸盘 → 次日看反包：封板持有，冲高不封板即卖。`,
    `封板 / 打板单 → 盘中炸板回落至 +7% 以下（明日参照 ${breakText}）立刻止盈。`,
    `开盘急杀 > -6%（明日参照 ${killText}）→ 在随后水下反抽中果断离场控风险，不由果推因后悔。`,
    `996 淘汰 / 杂毛 / 监管 → 允许休整 1 天，连续 2 天走弱直接淘汰；买错杂毛次日不看盈亏割肉；进监管有流动性立刻出逃。`
  ];

  const safePlan = positionPlan(row, riskOptions);
  const positionAdvice = posMode === 'safe'
    ? {
        mode: 'safe',
        headline: safePlan.shares > 0
          ? `稳健护城河：${(safePlan.positionPct * 100).toFixed(1)}%（${safePlan.shares} 股 · ¥${Math.round(safePlan.amount).toLocaleString('zh-CN')}）`
          : `稳健护城河：暂观望（${safePlan.constraint}）`,
        detail: `10W · ${safePlan.kellyTag} · 单只上限 ${safePlan.maxSinglePct}%（10%试错+10%加仓）· 单笔最大止损 ${safePlan.riskPct}%（¥${Math.round(safePlan.maxLoss).toLocaleString('zh-CN')}）。`,
        plan: safePlan
      }
    : {
        mode: 'shanxia',
        headline: row.unsealedLimitDown
          ? `山霞H实盘：轻仓机动（建议 ≤ 20%～30%，严禁带底仓补）`
          : row.rank === 1
            ? `山霞H实盘：常规 30%～40%（舒适上限 60%，留 ≥40% 现金保机动）`
            : `山霞H实盘：过渡轻仓 20%～30%（#1 控完异动立刻切回）`,
        detail: `警示：山霞H 11/18 唯一一次打破 60% 上限满仓天地板单日 -10.36%；如不想承受单日大回撤，请切至「稳健护城河口径」。`,
        plan: safePlan
      };

  return {row, disc, levels: lv, verdictCode, verdict, blockedReasons, whenBuy, whenDip, whenBoard, whenSell, positionAdvice};
}

function classifyShanxiaBoard(rows, posMode = 'shanxia', riskOptions = DEFAULT_RISK) {
  const minPopDays = Number.isFinite(Number(riskOptions.minPopDays))
    ? Number(riskOptions.minPopDays)
    : DEFAULT_SHANXIA_MIN_POP_DAYS;
  const maxRank = Number(riskOptions.rank) || 10;
  const pool = rows.filter(r => r.rank <= maxRank).sort((a, b) => a.rank - b.rank);
  const primary = [];
  const transition = [];
  const watch = [];
  const rebound = [];
  const reboundWatch = [];
  const avoid = [];
  const activeSectorCores = [];
  const blockedSectorCores = [];

  for (const row of pool) {
    const plan = buildShanxiaPlan(row, posMode, riskOptions);
    const sectorLabel = primarySectorLabel(row);
    plan.sectorLabel = sectorLabel;

    if (row.excluded || row.missing) {
      avoid.push({...plan, avoidTag: row.excluded ? '范围外（创业板/科创板/ST）' : '日线不足'});
      continue;
    }

    const popDays = Number(row.popDays) || 0;
    const popOk = !minPopDays || popDays >= minPopDays;
    const activeOverlap = activeSectorCores.find(c => findOverlapSector(c.row, row));
    const blockedOverlap = blockedSectorCores.find(c => findOverlapSector(c.row, row));

    if (!popOk) {
      const ovTag = activeOverlap ? `（且与 #${activeOverlap.row.rank} ${activeOverlap.row.name} 同属「${findOverlapSector(activeOverlap.row, row)}」）` : '';
      const extra = plan.blockedReasons.length ? `；${plan.blockedReasons[0]}` : (row.change >= 6 && !row.sealed ? '；处于 +6%～+9% 半空禁追区' : '');
      watch.push({...plan, watchTag: `连续在榜 ${popDays} 天（未满 ${minPopDays} 天持续一周要求）${ovTag}${extra}`});
      continue;
    }

    if (plan.verdictCode === 'blocked') {
      avoid.push({...plan, avoidTag: plan.blockedReasons[0]});
      if (!activeOverlap) blockedSectorCores.push({row, plan});
      continue;
    }

    if (activeOverlap) {
      const tag = findOverlapSector(activeOverlap.row, row);
      avoid.push({...plan, avoidTag: `同「${tag}」后排杂毛（已被更高人气 #${activeOverlap.row.rank} ${activeOverlap.row.name} 取代）`});
      continue;
    }

    if (blockedOverlap) {
      const tag = findOverlapSector(blockedOverlap.row, row);
      plan.transitionNote = `同「${tag}」原核心 #${blockedOverlap.row.rank} ${blockedOverlap.row.name}（${blockedOverlap.plan.blockedReasons[0]}）`;
      transition.push(plan);
      activeSectorCores.push({row, plan});
      continue;
    }

    primary.push(plan);
    activeSectorCores.push({row, plan});
  }

  for (const row of rows) {
    if (row.excluded || row.missing) continue;
    if (row.unsealedLimitDown) {
      rebound.push(buildShanxiaPlan(row, posMode, riskOptions));
    } else if ((row.oneWordDownStreak || 0) >= 2 || (row.downStreak || 0) >= 2) {
      reboundWatch.push(buildShanxiaPlan(row, posMode, riskOptions));
    }
  }

  const emptyMode = primary.length === 0 && transition.length === 0;
  return {primary, transition, watch, rebound, reboundWatch, avoid, emptyMode, top10: pool, minPopDays};
}

if (typeof module !== 'undefined') {
  module.exports = {
    screenLeaders, positionPlan, allocatePositions, marketRegime,
    evaluateDiscipline, stopMetrics, leaderPriority, DEFAULT_RISK,
    shanxiaLevels, buildShanxiaPlan, classifyShanxiaBoard,
    sectorTags, primarySectorLabel, findOverlapSector, DEFAULT_SHANXIA_MIN_POP_DAYS
  };
}

function init() {
  const $ = id => document.getElementById(id);
  const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const amount = v => v == null ? '缺数据' : (v > 0 ? '+' : '') +
    (Math.abs(v) >= 1e8 ? (v / 1e8).toFixed(2) + ' 亿' : (v / 1e4).toFixed(1) + ' 万');
  const md = day => day.slice(5).replace('-', '/');
  const money = v => '¥' + Math.round(v).toLocaleString('zh-CN');
  const stockLink = code => 'https://quote.eastmoney.com/' + (code.startsWith('6') ? 'sh' : 'sz') + code + '.html';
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

  function playbookCard(plan, badgeText, badgeClass) {
    const r = plan.row;
    const disc = plan.disc;
    const lv = plan.levels;
    const direction = r.change > 0 ? 'up' : r.change < 0 ? 'down' : '';
    const alerts = [];
    if (disc.regulation) alerts.push(`<div class="position-alert ${disc.regulation.level}">${esc(disc.regulation.label)} · ${esc(disc.regulation.note)}</div>`);
    if (disc.lifecycle.warn) alerts.push(`<div class="position-alert danger">${esc(disc.lifecycle.label)} · ${esc(disc.lifecycle.note)}</div>`);
    if (disc.dipStatus?.warn) alerts.push(`<div class="position-alert warn">${esc(disc.dipStatus.label)} · ${esc(disc.dipStatus.note)}</div>`);
    if (disc.entryZone.warn) alerts.push(`<div class="position-alert warn">${esc(disc.entryZone.label)} · ${esc(disc.entryZone.note)}</div>`);

    const concepts = (r.concepts || []).slice(0, 3).map(c => `<span>${esc(c)}</span>`).join('');
    const headroomHtml = [
      disc.headroom10d != null ? `<span class="${disc.headroom10d <= 22 ? 'warn-ref' : ''}">10日+100% 剩 <b>${disc.headroom10d > 0 ? '+' : ''}${disc.headroom10d.toFixed(1)}%</b>（约 ${disc.boardsLeft10d ?? 0} 板 · 触发 ¥${disc.trigger10d.toFixed(2)}）</span>` : '',
      disc.headroom30d != null ? `<span class="${disc.headroom30d <= 22 ? 'warn-ref' : ''}">30日+200% 剩 <b>${disc.headroom30d > 0 ? '+' : ''}${disc.headroom30d.toFixed(1)}%</b>（约 ${disc.boardsLeft30d ?? 0} 板 · 触发 ¥${disc.trigger30d.toFixed(2)}）</span>` : '',
      disc.gain10d != null ? `<span>10日涨幅 ${disc.gain10d > 0 ? '+' : ''}${disc.gain10d.toFixed(1)}%</span>` : '',
      disc.gain20d != null ? `<span>20日涨幅 ${disc.gain20d > 0 ? '+' : ''}${disc.gain20d.toFixed(1)}%</span>` : '',
      disc.gain30d != null ? `<span>30日涨幅 ${disc.gain30d > 0 ? '+' : ''}${disc.gain30d.toFixed(1)}%</span>` : '',
    ].filter(Boolean).join('');

    return `<article class="playbook-card ${badgeClass} verdict-${plan.verdictCode}">
      <div class="heading">
        <div class="pb-title">
          <span class="pb-badge ${badgeClass}">${esc(badgeText)}</span>
          <a href="${esc(stockLink(r.code))}" target="_blank" rel="noopener">${esc(r.name)} ↗</a>
          <small>${esc(r.code)}</small>
        </div>
        <div class="price">${r.price.toFixed(2)} <span class="${direction}">${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%</span></div>
      </div>

      <div class="tags">
        <strong>同花顺24h #${r.rank}</strong>
        ${r.popDays ? `<strong class="heat-tag">连续 ${r.popDays} 天在榜</strong>` : ''}
        ${disc.heatInfo ? `<span class="${disc.heatInfo.runaway ? 'heat-runaway' : 'heat-tag'}">${esc(disc.heatInfo.label)}</span>` : ''}
        ${r.popularityTag ? `<strong class="heat-tag">${esc(r.popularityTag)}</strong>` : ''}
        <strong>20日 ${r.hits.length} 次涨停</strong>
        <span class="zone-badge zone-${disc.entryZone.code}">${esc(disc.entryZone.label)}</span>
        ${disc.dipStatus ? `<span class="dip-badge dip-${disc.dipStatus.code}">${esc(disc.dipStatus.label)}</span>` : ''}
        <span class="${disc.lifecycle.warn ? 'zone-badge zone-midair' : ''}">${esc(disc.lifecycle.label)}</span>
        ${disc.persistence ? `<span class="${disc.persistence.sustained ? '' : 'warn-tag'}">${esc(disc.persistence.label)}</span>` : ''}
        ${concepts}
      </div>

      <div class="pb-verdict verdict-${plan.verdictCode}">
        <strong>今日结论：</strong>${esc(plan.verdict)}
        <span class="pb-pos-chip">${esc(plan.positionAdvice.headline)}</span>
      </div>

      ${alerts.join('')}

      ${lv ? `<div class="pb-levels">
        <div><small>常规首阴低吸 (-2%～-3%)</small><b class="lv-dip">¥${lv.dipRegularLow.toFixed(2)} – ${lv.dipRegularHigh.toFixed(2)}</b></div>
        <div><small>恐慌深水低吸 (-7%～-8%)</small><b class="lv-deep">¥${lv.dipDeepLow.toFixed(2)} – ${lv.dipDeepHigh.toFixed(2)}</b></div>
        <div><small>半空追高禁区 (+6%～+9%)</small><b class="lv-ban">¥${lv.midAirLow.toFixed(2)} – ${lv.midAirHigh.toFixed(2)}</b></div>
        <div><small>炸板止盈红线 (+7%)</small><b class="lv-sell">¥${lv.boardBreakExit.toFixed(2)}</b></div>
        <div><small>急杀反抽止损 (-6%)</small><b class="lv-stop">¥${lv.killStop.toFixed(2)}</b></div>
        <div><small>涨停确认参考 (+10%)</small><b class="lv-up">¥${lv.limitUp.toFixed(2)}</b></div>
      </div>` : ''}

      <div class="pb-scenarios">
        <div class="sc-box">
          <h4>① 什么时候买 · 总纲与禁区</h4>
          <ul>${plan.whenBuy.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
        </div>
        <div class="sc-box">
          <h4>② 什么时候低吸 · 价位与次数</h4>
          <p>${esc(plan.whenDip)}</p>
        </div>
        <div class="sc-box">
          <h4>③ 什么时候打板 / 反 T 确认</h4>
          <p>${esc(plan.whenBoard)}</p>
        </div>
        <div class="sc-box sc-sell">
          <h4>④ 什么时候卖 / 止损（全场景）</h4>
          <ul>${plan.whenSell.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
        </div>
      </div>

      <div class="position-refs">
        <span>仓位提示：${esc(plan.positionAdvice.detail)}</span>
        ${headroomHtml}
      </div>
      <details>
        <summary>核对涨停日期 · 连续在榜轨迹 · MA 均线参考</summary>
        <p>${esc(r.source)}日线 · 昨收 ${r.prevClose != null ? r.prevClose.toFixed(2) : '—'} · 开 ${r.open != null ? r.open.toFixed(2) : '—'} · 高 ${r.high != null ? r.high.toFixed(2) : '—'} · 低 ${r.low.toFixed(2)} · 均线 ${(r.averages || []).map((v, i) => `MA${[5,10,20][i]} ${v.toFixed(2)}`).join(' / ')}</p>
        <p>近 20 日涨停日：${r.hits.length ? esc(r.hits.map(md).join('、')) : '暂无'}</p>
        ${Array.isArray(r.popTrail) && r.popTrail.length ? `<p>24h 人气连续在榜：${esc(r.popTrail.map(t => `${md(t.date)} #${t.rank}`).join(' → '))}</p>` : ''}
      </details>
    </article>`;
  }

  function card(r, plan) {
    const direction = r.change > 0 ? 'up' : r.change < 0 ? 'down' : '';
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
    if (disc.lifecycle.warn) alerts.push(`<div class="position-alert danger">${esc(disc.lifecycle.label)} · ${esc(disc.lifecycle.note)}</div>`);
    if (disc.dipStatus?.warn) alerts.push(`<div class="position-alert warn">${esc(disc.dipStatus.label)} · ${esc(disc.dipStatus.note)}</div>`);
    if (disc.entryZone.warn) alerts.push(`<div class="position-note">⚠ ${esc(disc.entryZone.note)}</div>`);
    if (plan.warning) alerts.push(`<div class="position-note">⚠ ${esc(plan.warning)}</div>`);
    return `<article class="pick tier-${disc.tier.code}">
      <div class="heading">
        <div><a href="${esc(stockLink(r.code))}" target="_blank" rel="noopener">${esc(r.name)} ↗</a> <small>${esc(r.code)}</small></div>
        <div class="price">${r.price.toFixed(2)} <span class="${direction}">${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%</span></div>
      </div>
      <div class="tags"><strong class="tier-badge tier-${disc.tier.code}">${esc(disc.tier.label)}</strong><strong>24h人气 #${r.rank}</strong>${r.popDays ? `<strong class="heat-tag">连续 ${r.popDays} 天在榜</strong>` : ''}${disc.heatInfo ? `<span class="${disc.heatInfo.runaway ? 'heat-runaway' : 'heat-tag'}">${esc(disc.heatInfo.label)}</span>` : ''}${r.popularityTag ? `<strong class="heat-tag">${esc(r.popularityTag)}</strong>` : ''}<strong>20 日 ${r.hits.length} 次涨停</strong><span>优先度 ${(r.priority ?? leaderPriority(r)).toFixed(0)}分</span>${r.stopCheck?.best ? `<span class="${r.stopCheck.best.pct <= 5 ? '' : 'warn-tag'}">最近止损 -${r.stopCheck.best.pct.toFixed(1)}% (${esc(r.stopCheck.best.label)})</span>` : ''}<span class="zone-badge zone-${disc.entryZone.code}">${esc(disc.entryZone.label)}</span>${disc.dipStatus ? `<span class="dip-badge dip-${disc.dipStatus.code}">${esc(disc.dipStatus.label)}</span>` : ''}${disc.persistence ? `<span class="${disc.persistence.sustained ? '' : 'warn-tag'}">${esc(disc.persistence.label)}</span>` : ''}${r.sealed ? '<strong>当日涨停</strong>' : ''}
        ${(r.leaders || []).map(t => `<span>${esc(t.name)} · 第 ${t.rank}</span>`).join('')}</div>
      <div class="signals">${(r.signals || []).map(s => `<b>${s.kind} MA${s.ma} <small>+${s.gap.toFixed(2)}%</small></b>`).join('')}</div>
      <div class="ma">${(r.averages || []).map((v, i) => `<span>MA${[5,10,20][i]} <b>${v.toFixed(3)}</b></span>`).join('')}</div>
      <div class="capital">
        <div>5 日主力净流入<b class="${r.main ? 'pass' : ''}">${amount(r.flow)}</b><small>${esc(r.flowSource || '参考展示')}</small></div>
        <div>龙虎榜机构净买入<b class="${r.board ? 'pass' : ''}">${r.board ? amount(r.institution.net) : data.board ? '未见正额' : '待核验'}</b>
          <small>${esc(data.board || '来源缺失')} ${r.board ? esc(md(r.institution.date)) : ''}</small></div>
      </div>
      <div class="position-plan ${observe ? 'observe' : ''}">
        <div class="position-grid">
          <div>
            <small>稳健护城河仓位（以损定量 ∩ ${esc(plan.kellyTag)}）</small>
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
        <div class="position-refs">${refItems}${disc.headroom10d != null ? `<span class="${disc.headroom10d <= 22 ? 'warn-ref' : ''}">10日异动空间 ${disc.headroom10d > 0 ? '+' : ''}${disc.headroom10d.toFixed(1)}%（约 ${disc.boardsLeft10d ?? 0} 板${disc.trigger10d != null ? ' · 触发 ¥' + disc.trigger10d.toFixed(2) : ''}）</span>` : ''}${disc.headroom30d != null ? `<span class="${disc.headroom30d <= 22 ? 'warn-ref' : ''}">30日异动空间 ${disc.headroom30d > 0 ? '+' : ''}${disc.headroom30d.toFixed(1)}%（约 ${disc.boardsLeft30d ?? 0} 板）</span>` : ''}</div>
        ${alerts.join('')}
      </div>
    </article>`;
  }

  function render() {
    if (!data) return;
    const raw = Object.fromEntries(new FormData($('filters')));
    const strategyMode = raw.strategyMode || 'shanxia';
    const posMode = raw.posMode || 'shanxia';
    const options = {
      strategyMode,
      rank: Number(raw.rank) || 10,
      hits: Number(raw.hits) || 3,
      leader: Number(raw.leader) || 2,
      ma: Number(raw.ma) || 0,
      maxStopPct: Number(raw.maxStopPct) || 0,
      minPopDays: raw.minPopDays === '' || raw.minPopDays == null ? DEFAULT_SHANXIA_MIN_POP_DAYS : Number(raw.minPopDays),
      longPop: raw.longPop === '1',
      flow: Number(raw.flow) || 5e7,
      mode: raw.mode || 'either',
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
    const board = classifyShanxiaBoard(data.rows, posMode, {
      ...options,
      allowAdd: regime.allowAdd,
      maxTotalPct: regime.maxTotalPct,
    });

    // Render hero daily recommendation section
    $('boardDate').textContent = `${data.asOf} · 同花顺前 ${options.rank} · 持续 ≥ ${options.minPopDays} 天在榜 · 同板块只取人气最高核心`;
    $('emptyBanner').hidden = !board.emptyMode;
    $('primaryCards').innerHTML = board.primary.length
      ? board.primary.map(p => playbookCard(p, `★ 推荐上车 · ${p.sectorLabel || '核心'} #1`, 'badge-primary')).join('')
      : '<p class="blank">今日暂无同时满足「前 10 + 持续一周 + 模式内」的板块核心，宁可空仓等待。</p>';
    $('transitionCards').innerHTML = board.transition.length
      ? board.transition.map(p => playbookCard(p, `过渡备选 · ${p.transitionNote || p.sectorLabel || '同板块切换'}`, 'badge-transition')).join('')
      : '<p class="blank">今日无同板块原核心受阻后的过渡备选。</p>';
    if (board.watch.length) {
      $('watchWrap').innerHTML = board.watch.map(p => {
        const r = p.row;
        const chg = Number.isFinite(r.change) ? `${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%` : '—';
        return `<div class="avoid-row">
          <span class="avoid-rank">#${r.rank}</span>
          <span class="avoid-name">${esc(r.name || r.code)} <small>${esc(r.code)} · ${esc(p.sectorLabel || '')}</small></span>
          <span class="avoid-chg ${r.change > 0 ? 'up' : r.change < 0 ? 'down' : ''}">${chg}</span>
          <span>${r.popDays ? `${r.popDays}天` : '—'}</span>
          <span>${(r.hits || []).length}次</span>
          <span class="avoid-reason">${esc(p.watchTag)}</span>
        </div>`;
      }).join('');
    } else {
      $('watchWrap').innerHTML = '<div class="rebound-empty">前 10 主板标的全部已满足持续在榜天数要求。</div>';
    }

    if (board.rebound.length) {
      $('reboundWrap').innerHTML = board.rebound.map(p => playbookCard(p, '一字跌停翘板 · 备用套利', 'badge-rebound')).join('');
    } else if (board.reboundWatch.length) {
      $('reboundWrap').innerHTML = `<div class="rebound-empty">今日无放量开板翘板标的。<b>观察连续跌停股（等待放量开板当天再评估，绝不提前接飞刀）：</b>${board.reboundWatch.map(p => `${esc(p.row.name)}(#${p.row.rank} · 连续${p.row.downStreak}跌停)`).join('、')}</div>`;
    } else {
      $('reboundWrap').innerHTML = '<div class="rebound-empty">今日同花顺前 50 人气池无符合「连续一字跌停放量开板」的翘板标的。</div>';
    }

    $('avoidList').innerHTML = board.avoid.map(p => {
      const r = p.row;
      const chg = Number.isFinite(r.change) ? `${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%` : '—';
      const hitText = r.excluded ? '—' : `${(r.hits || []).length}次`;
      return `<div class="avoid-row">
        <span class="avoid-rank">#${r.rank}</span>
        <span class="avoid-name">${esc(r.name || r.code)} <small>${esc(r.code)}</small></span>
        <span class="avoid-chg ${r.change > 0 ? 'up' : r.change < 0 ? 'down' : ''}">${chg}</span>
        <span>${r.popDays ? `${r.popDays}天` : '—'}</span>
        <span>${hitText}</span>
        <span class="avoid-reason">${esc(p.avoidTag)}</span>
      </div>`;
    }).join('');
    $('avoidCount').textContent = `${board.avoid.length} 只`;

    // Render optional full filter pool
    const stageLabels = strategyMode === 'shanxia' ? stages : strictStages;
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

    $('strictOnlyControls').hidden = strategyMode === 'shanxia';
    $('regimeBar').className = 'regime-bar regime-' + regime.level;
    $('regimeBar').innerHTML =
      `<div class="regime-head"><strong>环境开关 · 大盘情绪 ${regime.score != null ? regime.score + ' 分（' + esc(regime.label) + '）' : esc(regime.label)}</strong>` +
      `<span>仓位口径：<b>${posMode === 'shanxia' ? '山霞H实盘（30%～40%，上限60%）' : `稳健护城河（单只≤${options.maxSinglePct}% · 单笔止损${options.riskPct}%）`}</b></span>` +
      `<a href="market.html">核对大盘概览 ↗</a></div>` +
      `<p>${esc(regime.guidance)} 铁律：严禁集合竞价买卖；+6%～+9% 半空禁追；早盘专注 30～60 分钟；连续 3 笔止损或回撤达 5% 强制减半仓复盘。</p>`;
    $('riskSummary').innerHTML =
      `<span>当前模式 <b>${strategyMode === 'shanxia' ? '山霞H纯人气（前10）' : '叠加多头与资金过滤'}</b></span>` +
      `<span>总资金 <b>${money(options.capital)}</b></span>` +
      `<span>单只止损 <b>${options.riskPct}%（${money(maxLoss)}）</b></span>` +
      `<span>${kellyLabel} · 胜率 <b>${options.winRate}%</b>（平衡 ${breakEven}:1）</span>` +
      `<span>试错合计 <b>${trialTotalPct.toFixed(1)}%（${money(totalTrialAmount)}）</b></span>` +
      `<span>满计划 <b>${totalPct.toFixed(1)}%（${money(totalAmount)}）</b></span>` +
      `<span>最大止损敞口 <b>${money(totalLoss)}</b></span>`;
    $('stages').innerHTML = stageLabels.map((s, i) => `<span>${s} <b>${counts[i]}</b></span>`).join('');
    $('count').textContent = selected.length + ' 只入选';
    $('cards').innerHTML = selected.map((r, i) => card(r, plans[i])).join('') ||
      '<p class="blank">当前条件下无通过标的。可查看上方推荐列表或展开筛选明细。</p>';
    $('checks').innerHTML = checks.map(({row:r, reason}) => `
      <div><small>#${r.rank}</small><span>${esc(r.name || r.code)}</span><span>${r.excluded ? '—' : (r.hits || []).length + ' 次涨停'}</span>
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
