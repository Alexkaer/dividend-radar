/* Browser-side live A-share strategy screening with freshness checks. */
(function(root) {
  'use strict';
  const PULLBACK_RULE_VERSION = '2026-11-10-mainboard-reclaim-v4';
  const BFL_RULE_VERSION = '2026-12-17-bfl-stabilize6-v10';
  const MECH_LOW_RULE_VERSION = '2026-12-23-mech-low-v6';
  const MA20_BREAK_RULE_VERSION = '2026-12-29-ma20-break-v1';
  const LIVE_GROUPS = ['pullback', 'maPullback', 'bflPullback', 'mechLow', 'ma20Break', 'second'];
  const INTRADAY_TTL_MS = 5 * 60 * 1000;
  const POOL_CACHE_KEY = 'radar-live-zt-pools-v1';
  const HOT_CACHE_KEY = 'radar-live-ths-hot24-v2';

  const iso = s => s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
  const cnDate = (ms = Date.now()) => new Date(ms).toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'});
  const cnClock = (ms = Date.now()) => new Date(ms).toLocaleTimeString('en-GB', {timeZone: 'Asia/Shanghai', hour12: false});
  const cnIso = (ms = Date.now()) => {
    const t = new Date(ms + 8 * 3600000);
    return t.toISOString().replace('Z', '+08:00');
  };
  const roundTo = (value, digits) => {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  };
  const roundHalfUp = value => Math.floor(value + 0.5 + 1e-12);
  const sum = values => values.reduce((acc, x) => acc + x, 0);

  async function pool(items, task, parallel = 6) {
    if (root.RadarLive?.pool) return root.RadarLive.pool(items, task, parallel);
    const result = new Array(items.length);
    let cursor = 0;
    await Promise.all(Array.from({length: Math.min(parallel, items.length)}, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        result[index] = await task(items[index], index);
      }
    }));
    return result;
  }

  async function fetchData(url, params = {}, asText = false, timeout = 8000) {
    const target = new URL(url);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, String(v));
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt) target.searchParams.set('_', String(Date.now()));
        const response = await fetch(target, {
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(timeout)
        });
        if (!response.ok) throw Error('接口响应异常 ' + response.status);
        return asText ? await response.text() : await response.json();
      } catch (error) {
        lastError = error;
        if (!attempt) await new Promise(resolve => setTimeout(resolve, 350));
      }
    }
    throw lastError;
  }

  function pullbackSecurityAllowed(code, name) {
    const normalized = String(name || '').normalize('NFKC').toUpperCase();
    return Boolean(normalized.trim()) && /^(?:60|00)\d{4}$/.test(String(code)) && !/ST|退/.test(normalized);
  }

  function bullishAverages(bars) {
    if (bars.length < 21) return null;
    const current = {};
    const previous = {};
    for (const n of [5, 10, 20]) {
      current[n] = roundTo(sum(bars.slice(-n).map(b => b.close)) / n, 10);
      previous[n] = roundTo(sum(bars.slice(-n - 1, -1).map(b => b.close)) / n, 10);
    }
    if (!(current[10] > current[20])) return null;
    if (!(current[10] > previous[10] && current[20] > previous[20])) return null;
    return {current, previous};
  }

  function reclaimMatch(bars) {
    if (bars.length < 21 || bars.slice(-20).some(b => b.limit !== 0 && b.limit !== 1)) return null;
    const recent = bars.slice(-20);
    const count = recent.filter(b => b.limit === 1).length;
    if (count < 2) return null;
    const trend = bullishAverages(bars);
    if (!trend) return null;
    const last = bars[bars.length - 1];
    let latestLimit = -1;
    for (let i = bars.length - 20; i < bars.length; i++) {
      if (bars[i].limit === 1) latestLimit = i;
    }
    if (latestLimit < 0 || latestLimit >= bars.length - 1 || last.close <= trend.current[20]) return null;
    for (let i = latestLimit + 1; i < bars.length; i++) {
      const ma20 = sum(bars.slice(i - 19, i + 1).map(x => x.close)) / 20;
      if (bars[i].close < ma20) return null;
    }
    const centerBars = last.partial ? bars.slice(-4, -1) : bars.slice(-3);
    const centers = centerBars.map(b => (b.high + b.low + b.close) / 3);
    if (!(centers[0] < centers[1] && centers[1] < centers[2])) return null;
    const breaks = [];
    for (let i = latestLimit + 1; i < bars.length; i++) {
      if (i < 4) continue;
      const prev4 = bars.slice(i - 4, i).map(b => b.close);
      const dynamicLowMa = roundTo((sum(prev4) + bars[i].low) / 5, 10);
      const dailyMa5 = sum(bars.slice(i - 4, i + 1).map(b => b.close)) / 5;
      if (bars[i].low < dynamicLowMa || bars[i].close < dailyMa5) breaks.push(i);
    }
    const bias = (last.close / trend.current[5] - 1) * 100;
    const reclaimed = breaks.some(i => {
      for (let j = i; j < bars.length; j++) {
        const ma5 = sum(bars.slice(j - 4, j + 1).map(b => b.close)) / 5;
        if (bars[j].close > ma5) return true;
      }
      return false;
    });
    if (!breaks.length || !reclaimed || !(last.close > trend.current[5] && bias >= 0 && bias <= 5)) return null;
    const line = {
      period: 5,
      ma: trend.current[5],
      previousMA: trend.previous[5],
      breakDates: breaks.map(i => bars[i].date),
      bias: roundTo(bias, 4)
    };
    return {count, lines: [line], trend, centers, latestLimit: bars[latestLimit].date};
  }

  function maPullbackPlan(bars) {
    const window = bars.slice(-20);
    if (window.length < 20 || window.some(b => b.limit !== 0 && b.limit !== 1)) return null;
    const limits = window.filter(b => b.limit === 1);
    const last = window[window.length - 1];
    if (limits.length < 2 || last.limit === 1 || last.close >= limits[limits.length - 1].close) return null;

    const ma20Cents = sum(window.map(b => b.close)) / 20 * 100;
    const ma5Cents = sum(window.slice(-5).map(b => b.close)) / 5 * 100;
    const stop = roundHalfUp(ma20Cents);
    const target = roundHalfUp(ma5Cents);
    const price = last.close * 100;
    const entryMin = Math.max(stop, Math.floor(ma20Cents + 1e-12)) + 1;
    const pullbackCeiling = Math.ceil(limits[limits.length - 1].close * 100 - 1e-12) - 1;
    const entryMax = Math.min(Math.floor((target + 2 * stop) / 3), pullbackCeiling);
    if (!(price >= entryMin - 1e-9 && price <= entryMax + 1e-9)) return null;
    const ratio = (target - price) / (price - stop);
    return {
      event: limits[limits.length - 1],
      levels: {
        limitCount20: limits.length,
        latestLimitClose: limits[limits.length - 1].close,
        stopPrice: stop / 100,
        firstTarget: target / 100,
        rewardRisk: ratio,
        entryRange: [entryMin / 100, entryMax / 100]
      }
    };
  }

  function detectStabilizePatterns(bars) {
    if (bars.length < 3) return [];
    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    const prev2 = bars[bars.length - 3];
    const o = Number(last.open), h = Number(last.high), l = Number(last.low), c = Number(last.close);
    const po = Number(prev.open), pl = Number(prev.low), pc = Number(prev.close);
    const p2o = Number(prev2.open), p2c = Number(prev2.close);
    const rng = Math.max(h - l, 1e-6);
    const body = Math.abs(c - o);
    const bodyPct = c > 0 ? (body / c) * 100 : 0;
    const lowerShadow = Math.min(o, c) - l;
    const vol = Number(last.volume) || 0;
    const pvol = Number(prev.volume) || 0;
    const priorVols = bars.slice(-6, -1).map(b => Number(b.volume) || 0).filter(v => v > 0);
    const avgVol5 = priorVols.length ? sum(priorVols) / priorVols.length : 0;

    const patterns = [];
    // 1. 企稳小阳线
    if (c > o && bodyPct <= 4.5 && (Number(last.change) || 0) <= 5.0) patterns.push('企稳小阳线');
    // 2. 长下影线
    if (lowerShadow >= Math.max(body * 1.5, c * 0.015) && (lowerShadow / rng) >= 0.45) patterns.push('长下影线');
    // 3. 缩量十字星
    if (bodyPct <= 1.2 && ((pvol > 0 && vol < pvol) || (avgVol5 > 0 && vol < avgVol5))) patterns.push('缩量十字星');
    // 4. 不破前低
    if (l >= pl && (c >= o || c >= pc)) patterns.push('不破前低');
    // 5. 阳包阴反包
    if (pc < po && l >= pl && c > o && c >= po) patterns.push('阳包阴反包');
    // 6. 早晨之星
    const prevBodyPct = pc > 0 ? (Math.abs(pc - po) / pc) * 100 : 99;
    if (p2c < p2o && (Number(prev2.change) || 0) <= -2.0 && prevBodyPct <= 2.5 && c > o && c >= (p2o + p2c) / 2) {
      patterns.push('早晨之星');
    }
    return patterns;
  }

  function bflPullbackMatch(bars) {
    if (bars.length < 31 || bars.slice(-20).some(b => b.limit !== 0 && b.limit !== 1)) return null;
    const recent = bars.slice(-20);
    const limitCount = recent.filter(b => b.limit === 1).length;
    const turnoverLimitCount = recent.filter(b => b.limit === 1 && Number(b.low) < Number(b.high)).length;
    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    if (limitCount < 3 || turnoverLimitCount < 2 || last.limit === 1) return null;
    let latestLimitIdx = -1;
    for (let i = bars.length - 20; i < bars.length; i++) {
      if (bars[i].limit === 1) latestLimitIdx = i;
    }
    const pullDays = (bars.length - 1) - latestLimitIdx;

    const m5 = sum(bars.slice(-5).map(b => b.close)) / 5;
    const m10 = sum(bars.slice(-10).map(b => b.close)) / 10;
    const m20 = sum(bars.slice(-20).map(b => b.close)) / 20;
    const m20Prev = sum(bars.slice(-21, -1).map(b => b.close)) / 20;
    const m30 = sum(bars.slice(-30).map(b => b.close)) / 30;
    const m30Prev = sum(bars.slice(-31, -1).map(b => b.close)) / 30;
    if (!(m5 > m20 && m20 > m30 && m20 > m20Prev && m30 > m30Prev && last.close >= m20 && last.close > m30)) return null;

    // 84宝丰隆铁律：不看20日线下的标的；回调期间若曾收盘有效跌破MA20，即使后续重新站回也直接放弃（允许盘中下影线刺破后收回）
    for (let j = latestLimitIdx + 1; j < bars.length; j++) {
      if (j >= 19) {
        const ma20j = sum(bars.slice(j - 19, j + 1).map(b => b.close)) / 20;
        if (bars[j].close < ma20j) return null;
      }
    }

    const avgAmount5 = sum(bars.slice(-5).map(b => Number(b.amount) || 0)) / 5;
    if (!(avgAmount5 >= 10e8)) return null;

    const stabilizePatterns = detectStabilizePatterns(bars);
    if (!stabilizePatterns.length) return null;

    const brokeM5 = lookback => {
      const start = Math.max(4, bars.length - lookback);
      for (let i = start; i < bars.length; i++) {
        const ma5i = sum(bars.slice(i - 4, i + 1).map(b => b.close)) / 5;
        if (bars[i].low < ma5i || bars[i].close < ma5i) return true;
      }
      return false;
    };

    const llv2 = Math.min(prev.low, last.low);
    const modelA = brokeM5(4) && llv2 <= m20 * 1.03 && last.close >= m20;
    const modelB = brokeM5(3) && last.close >= m5 && (
      last.close > last.open ||
      stabilizePatterns.includes('长下影线') ||
      stabilizePatterns.includes('缩量十字星') ||
      stabilizePatterns.includes('不破前低')
    );
    const modelK = brokeM5(4) && (stabilizePatterns.includes('阳包阴反包') || stabilizePatterns.includes('早晨之星'));
    if (!(modelA || modelB || modelK)) return null;

    const models = [];
    if (modelA) models.push('模型A·回踩M20企稳');
    if (modelB) models.push('模型B·破M5重站企稳阳');
    if (modelK) models.push('模型K·阳包阴/早晨之星');

    let stabilizeLow = null;
    let stabilizeDate = null;
    for (let i = bars.length - 1; i >= Math.max(0, bars.length - 5); i--) {
      const b = bars[i];
      if (b.close > b.open && b.low < last.close) {
        stabilizeLow = Number(b.low);
        stabilizeDate = b.date;
        break;
      }
    }

    const stopCandidates = [];
    if ((modelB || (llv2 <= m5 * 1.015 && last.close >= m5)) && m5 < last.close) {
      stopCandidates.push({key: 'm5', label: 'M5均线', stop: m5, pct: (last.close - m5) / last.close * 100});
    }
    if (modelA && m20 < last.close) {
      stopCandidates.push({key: 'm20', label: 'M20黄线', stop: m20, pct: (last.close - m20) / last.close * 100});
    }
    if (stabilizeLow != null && stabilizeLow < last.close) {
      stopCandidates.push({key: 'bull', label: '企稳阳低点', stop: stabilizeLow, pct: (last.close - stabilizeLow) / last.close * 100});
    }
    if (Number(last.low) < last.close && stabilizePatterns.some(p => p === '长下影线' || p === '缩量十字星' || p === '早晨之星' || p === '不破前低')) {
      stopCandidates.push({key: 'pat', label: '止跌形态低点', stop: Number(last.low), pct: (last.close - Number(last.low)) / last.close * 100});
    }

    const within5 = stopCandidates.filter(c => c.pct <= 5.0 + 1e-9);
    if (!within5.length) return null;

    const prefOrder = modelA ? ['m20', 'bull', 'pat', 'm5'] : ['bull', 'pat', 'm5', 'm20'];
    let chosen = within5[0];
    for (const k of prefOrder) {
      const hit = within5.find(c => c.key === k);
      if (hit) { chosen = hit; break; }
    }
    const stopPrice = chosen.stop;
    if (stopPrice >= last.close) return null;

    const minStopPct = Math.min(...within5.map(c => c.pct));
    const stopDist = last.close - stopPrice;
    const riskPct = (stopDist / last.close) * 100;
    const firstTarget = last.close + 2.0 * stopDist;
    const anchor = modelA ? m20 : m5 * 0.995;
    let entryLow = Math.max(stopPrice * 1.005, Math.min(anchor, last.close));
    const entryHigh = last.close;
    if (entryLow > entryHigh) entryLow = entryHigh;
    const midEntry = (entryLow + entryHigh) / 2;
    const rr = midEntry > stopPrice ? (firstTarget - midEntry) / (midEntry - stopPrice) : 2.0;

    const low30 = Math.min(...bars.slice(-30).map(b => b.low));
    const gain30 = low30 > 0 ? ((last.close / low30) - 1) * 100 : 0;
    let pos, status, action;
    if (riskPct > 5.0 + 1e-9) {
      pos = 5;
      status = `${models[0]} · 止损偏宽仅观察`;
      action = '轻仓观察';
    } else {
      pos = Math.round(Math.min(10, Math.max(3, 100 / Math.max(riskPct, 1))));
      status = `${models[0]} · ${stabilizePatterns.slice(0, 2).join('/')}`;
      action = pos >= 8 ? '企稳确认仓' : '半凯利试错仓';
    }

    return {
      event: bars[latestLimitIdx],
      limitCount20: limitCount,
      turnoverLimitCount20: turnoverLimitCount,
      pullDays,
      models,
      stabilizePatterns,
      m5: roundTo(m5, 3),
      m10: roundTo(m10, 3),
      m20: roundTo(m20, 3),
      m30: roundTo(m30, 3),
      stabilizeLow: stabilizeLow != null ? roundTo(stabilizeLow, 3) : null,
      stabilizeDate,
      stopSource: chosen.label,
      minStopPct: roundTo(minStopPct, 2),
      avgAmount5: roundTo(avgAmount5 / 1e8, 2),
      gain30: roundTo(gain30, 1),
      riskPct: roundTo(riskPct, 2),
      stopPrice: roundTo(stopPrice, 3),
      firstTarget: roundTo(firstTarget, 3),
      entryRange: [roundTo(entryLow, 3), roundTo(entryHigh, 3)],
      rewardRisk: roundTo(rr, 2),
      recommendedPosition: pos,
      status,
      action,
      ruleVersion: BFL_RULE_VERSION
    };
  }

  function mechSignalsAt(bars, closes, idx) {
    if (idx < 19) return {lowDipTags: [], stabilizeTags: [], gapBottom: null, hitM20: false, hitM10: false, aboveM5Streak: 0, dipLen: 0};
    const last = bars[idx], prev = bars[idx - 1], prev2 = bars[idx - 2];
    const c = closes[idx];
    const o = Number(last.open), h = Number(last.high), l = Number(last.low);
    const m5 = sum(closes.slice(idx - 4, idx + 1)) / 5;
    const m5Prev = sum(closes.slice(idx - 5, idx)) / 5;
    const m10 = sum(closes.slice(idx - 9, idx + 1)) / 10;
    const m10Prev = sum(closes.slice(idx - 10, idx)) / 10;
    const m20 = sum(closes.slice(idx - 19, idx + 1)) / 20;
    if (!(c > 0 && m5 > 0 && m10 > 0 && m20 > 0)) {
      return {lowDipTags: [], stabilizeTags: [], gapBottom: null, hitM20: false, hitM10: false, aboveM5Streak: 0, dipLen: 0};
    }
    const gap5 = (c - m5) / m5 * 100;
    const gap10 = (c - m10) / m10 * 100;
    const gap20 = (c - m20) / m20 * 100;
    if (c < m20 - 1e-9) {
      return {lowDipTags: [], stabilizeTags: [], gapBottom: null, hitM20: false, hitM10: false, aboveM5Streak: 0, dipLen: 0, m5, m10, m20, gap5, gap10, gap20};
    }

    // --- 情况一：低吸 ---
    const lowDipTags = [];
    const high5Slice = bars.slice(Math.max(0, idx - 5), idx);
    const high5 = high5Slice.length ? Math.max(...high5Slice.map(b => Number(b.high))) : 0;
    const drawdownH5 = high5 > 0 ? ((high5 - c) / high5) * 100 : 0;
    const chg3Sum = idx >= 3 && closes[idx - 3] > 0 ? ((c / closes[idx - 3]) - 1) * 100 : 0;
    const bigDrop = (Number(last.change) || 0) <= -3.5 ||
      bars.slice(Math.max(0, idx - 2), idx + 1).some(b => (Number(b.change) || 0) <= -5.0) ||
      chg3Sum <= -6.0 || drawdownH5 >= 8.0;
    const hitM20 = bigDrop && gap20 >= 0.0 - 1e-9 && gap20 <= 3.0 + 1e-9;
    if (hitM20) lowDipTags.push('大跌回踩M20');

    let hitM10 = false, aboveM5Streak = 0, dipLen = 0;
    const pulledToM10 = (Number(last.change) || 0) <= -0.5 || c < m5 || l <= m10 * 1.01;
    if (pulledToM10 && Math.abs(gap10) <= 3.0 + 1e-9 && m10 > m20 && m10 >= m10Prev && c >= m20 - 1e-9) {
      let dipStart = idx;
      while (dipStart > 10 && (idx - dipStart) < 2) {
        const prevI = dipStart - 1;
        const m5Pi = sum(closes.slice(prevI - 4, prevI + 1)) / 5;
        if (closes[prevI] < m5Pi) dipStart = prevI;
        else break;
      }
      dipLen = idx - dipStart + 1;
      let k = dipStart - 1;
      while (k >= 9) {
        const m5K = sum(closes.slice(k - 4, k + 1)) / 5;
        const m10K = sum(closes.slice(k - 9, k + 1)) / 10;
        if (closes[k] >= m5K && Number(bars[k].low) > m10K) { aboveM5Streak++; k--; }
        else break;
      }
      if (aboveM5Streak >= 5 && dipLen <= 3) {
        hitM10 = true;
        lowDipTags.push(`趋势首踩M10(连站M5 ${aboveM5Streak}日)`);
      }
    }

    // --- 情况二：企稳不破（收盘严格守住20日线） ---
    const stabilizeTags = [];
    let gapBottom = null;
    const brokeM5 = lookback => {
      for (let i = Math.max(4, idx - lookback + 1); i <= idx; i++) {
        const mi = sum(closes.slice(i - 4, i + 1)) / 5;
        if (Number(bars[i].low) < mi || closes[i] < mi) return true;
      }
      return false;
    };
    const rng = Math.max(h - l, 1e-6);
    const body = Math.abs(c - o);
    const bodyPct = (body / c) * 100;
    const lowerShadow = Math.min(o, c) - l;

    if (brokeM5(4) && c > o && bodyPct <= 5.0 && (Number(last.change) || 0) <= 6.0 &&
      c >= m5 - 1e-9 && gap5 <= 5.0 + 1e-9 && (Number(prev.close) < m5Prev || l <= m5 * 1.015)) {
      stabilizeTags.push('企稳小阳站上M5');
    }
    const center = b => (Number(b.open) + Number(b.close) + Number(b.high) + Number(b.low)) / 4;
    if (l > Number(prev.low) && Number(prev.low) >= Number(prev2.low) &&
      h > Number(prev.high) &&
      center(last) > center(prev) && center(prev) > center(prev2) &&
      (c >= o || (Number(last.change) || 0) >= -1.5) &&
      brokeM5(6) && Math.min(Math.abs(gap5), Math.abs(gap10), Math.abs(gap20)) <= 6.0) {
      stabilizeTags.push('重心上移(高低点抬高)');
    }
    if (lowerShadow >= Math.max(body * 1.5, c * 0.015) && (lowerShadow / rng) >= 0.45 &&
      (l <= m5 * 1.015 || l <= m10 * 1.02 || l <= m20 * 1.03)) {
      stabilizeTags.push('长下影线回踩');
    }
    for (let g = idx - 2; g > Math.max(1, idx - 15); g--) {
      const gBot = Number(bars[g - 1].high);
      const gTop = Number(bars[g].low);
      if (gTop > gBot * 1.003) {
        let priorMinClose = Infinity;
        for (let j = g; j < idx; j++) priorMinClose = Math.min(priorMinClose, Number(bars[j].close));
        if (priorMinClose >= gBot * 0.995 && l <= gTop * 1.02 && c >= gBot * 0.995 && c <= gTop * 1.05) {
          gapBottom = gBot;
          stabilizeTags.push(`回踩缺口(${String(bars[g].date).slice(5)})`);
          break;
        }
      }
    }
    return {lowDipTags, stabilizeTags, gapBottom, hitM20, hitM10, aboveM5Streak, dipLen, m5, m10, m20, gap5, gap10, gap20};
  }

  function mechLowMatch(bars) {
    if (bars.length < 25 || bars.slice(-20).some(b => b.limit !== 0 && b.limit !== 1)) return null;
    const recent = bars.slice(-20);
    const limitCount = recent.filter(b => b.limit === 1).length;
    const last = bars[bars.length - 1];
    if (limitCount < 3 || last.limit === 1) return null;
    let latestLimitIdx = -1;
    for (let i = bars.length - 20; i < bars.length; i++) {
      if (bars[i].limit === 1) latestLimitIdx = i;
    }
    const daysSinceLimit = (bars.length - 1) - latestLimitIdx;
    if (daysSinceLimit < 1 || daysSinceLimit > 5) return null;

    const closes = bars.map(b => Number(b.close));
    const c = closes[closes.length - 1];
    const l = Number(last.low);
    // 最近一周（5个交易日）每天必须满足 MA10 > MA20
    for (let idx = bars.length - 5; idx < bars.length; idx++) {
      const m10i = sum(closes.slice(idx - 9, idx + 1)) / 10;
      const m20i = sum(closes.slice(idx - 19, idx + 1)) / 20;
      if (!(m10i > m20i)) return null;
    }

    let {lowDipTags, stabilizeTags, gapBottom, hitM20, hitM10, aboveM5Streak, dipLen, m5, m10, m20, gap5, gap10, gap20} =
      mechSignalsAt(bars, closes, bars.length - 1);
    if (!(lowDipTags.length || stabilizeTags.length)) return null;

    // 涨停之后的首次回踩或首次企稳（再次涨停则重置，自 latestLimitIdx + 1 起算）
    for (let priorIdx = Math.max(19, latestLimitIdx + 1); priorIdx < bars.length - 1; priorIdx++) {
      const priorSig = mechSignalsAt(bars, closes, priorIdx);
      if (priorSig.lowDipTags.length && lowDipTags.length) {
        lowDipTags = []; hitM20 = false; hitM10 = false;
      }
      if (priorSig.stabilizeTags.length && stabilizeTags.length) {
        stabilizeTags = []; gapBottom = null;
      }
      if (!(lowDipTags.length || stabilizeTags.length)) return null;
    }

    const categories = [];
    if (lowDipTags.length) categories.push('低吸');
    if (stabilizeTags.length) categories.push('企稳不破');
    const branches = [...lowDipTags, ...stabilizeTags];

    let stopPrice, entryLow, entryHigh, stopSource, anchorGap;
    if (hitM20) {
      stopPrice = c <= m20 * 1.01 ? Math.min(m20 * 0.98, c * 0.97) : m20 * 0.985;
      entryLow = m20;
      entryHigh = Math.min(Math.max(c, entryLow), m20 * 1.03);
      stopSource = 'M20下沿(-2%)';
      anchorGap = Math.abs(gap20);
    } else if (hitM10) {
      stopPrice = Math.min(m10 * 0.97, c * 0.97);
      if (stopPrice < m20 * 0.98 && m20 * 0.98 < c) stopPrice = m20 * 0.98;
      entryLow = m10 * 0.97;
      entryHigh = Math.min(Math.max(c, entryLow), m10 * 1.03);
      stopSource = 'M10下沿(-3%)';
      anchorGap = Math.abs(gap10);
    } else {
      const candStops = [];
      if (gapBottom != null && gapBottom < c) candStops.push([gapBottom, '缺口下沿']);
      if (l < c) candStops.push([l, '企稳K低点']);
      if (m5 < c) candStops.push([m5, 'M5均线']);
      if (m20 * 0.98 < c) candStops.push([m20 * 0.98, 'M20下沿']);
      const validStops = candStops.filter(([p]) => {
        const d = (c - p) / c;
        return d >= 0.005 && d <= 0.06;
      });
      if (validStops.length) {
        validStops.sort((a, b) => (c - a[0]) - (c - b[0]));
        [stopPrice, stopSource] = validStops[0];
      } else {
        stopPrice = l < c ? Math.max(l, c * 0.95) : c * 0.96;
        stopSource = '企稳防守位';
      }
      entryLow = Math.max(stopPrice * 1.005, Math.min(m5, c));
      entryHigh = c;
      anchorGap = Math.min(Math.abs(gap5), Math.abs(gap10), Math.abs(gap20));
    }

    if (stopPrice >= c) stopPrice = c * 0.98;
    if (entryLow > entryHigh) entryLow = entryHigh;
    const stopDist = c - stopPrice;
    const riskPct = (stopDist / c) * 100;
    const firstTarget = c + 2.0 * stopDist;
    const midEntry = (entryLow + entryHigh) / 2;
    const rr = midEntry > stopPrice ? (firstTarget - midEntry) / (midEntry - stopPrice) : 2.0;
    const pos = Math.round(Math.min(10, Math.max(3, 100 / Math.max(riskPct, 1))));

    return {
      event: bars[latestLimitIdx],
      limitCount20: limitCount,
      daysSinceLimit,
      pullbackWindow: daysSinceLimit >= 3 ? '黄金3-5天' : `刚断板${daysSinceLimit}天`,
      categories,
      lowDipTags,
      stabilizeTags,
      branches,
      aboveM5Streak,
      dipDays: dipLen,
      m5: roundTo(m5, 3),
      m10: roundTo(m10, 3),
      m20: roundTo(m20, 3),
      gap5: roundTo(gap5, 2),
      gap10: roundTo(gap10, 2),
      gap20: roundTo(gap20, 2),
      anchorGap: roundTo(anchorGap, 2),
      stopSource,
      riskPct: roundTo(riskPct, 2),
      stopPrice: roundTo(stopPrice, 3),
      firstTarget: roundTo(firstTarget, 3),
      entryRange: [roundTo(entryLow, 3), roundTo(entryHigh, 3)],
      rewardRisk: roundTo(rr, 2),
      recommendedPosition: pos,
      status: `【${categories.join('/')}】${branches.slice(0, 2).join(' · ')}`,
      action: categories.includes('低吸') && !categories.includes('企稳不破') ? '低吸观察'
        : categories.includes('企稳不破') && !categories.includes('低吸') ? '企稳确认' : '低吸+企稳共振',
      ruleVersion: MECH_LOW_RULE_VERSION
    };
  }

  function ma20BreakMatch(bars) {
    if (bars.length < 25 || bars.slice(-20).some(b => b.limit !== 0 && b.limit !== 1)) return null;
    const recent = bars.slice(-20);
    const limitCount = recent.filter(b => b.limit === 1).length;
    const last = bars[bars.length - 1];
    if (limitCount < 2 || last.limit === 1) return null;
    const closes = bars.map(b => Number(b.close));
    const c = closes[closes.length - 1];
    const prevC = closes[closes.length - 2];
    const l = Number(last.low);
    const h = Number(last.high);
    const chg = Number(last.change) || 0;
    if (chg <= -9.5 && Math.abs(h - l) <= Math.max(0.02, c * 0.005)) return null;
    const m5 = sum(closes.slice(-5)) / 5;
    const m10 = sum(closes.slice(-10)) / 10;
    const m20 = sum(closes.slice(-20)) / 20;
    const m20Prev = sum(closes.slice(-21, -1)) / 20;
    if (!(c > 0 && prevC > 0 && m20 > 0 && m20Prev > 0)) return null;
    if (prevC < m20Prev - 1e-9) return null;
    const gap20 = (c - m20) / m20 * 100;
    if (!(l < m20 && gap20 >= -5.0 - 1e-9 && gap20 < -1e-9)) return null;
    let latestLimitIdx = -1;
    for (let i = bars.length - 20; i < bars.length; i++) {
      if (bars[i].limit === 1) latestLimitIdx = i;
    }
    const daysSinceLimit = (bars.length - 1) - latestLimitIdx;
    let stopPrice = Math.min(l, m20 * 0.96);
    if (stopPrice >= c) stopPrice = c * 0.97;
    let firstTarget = Math.max(m5, m20 * 1.05);
    if (firstTarget <= c) firstTarget = c * 1.05;
    const entryLow = c;
    const entryHigh = m20;
    const midEntry = (entryLow + entryHigh) / 2;
    const riskPct = ((c - stopPrice) / c) * 100;
    const rr = (firstTarget - midEntry) / Math.max(midEntry - stopPrice, 1e-6);
    const depthTag = gap20 >= -2.0 ? '轻破MA20' : '深踩MA20';
    return {
      event: bars[latestLimitIdx],
      limitCount20: limitCount,
      daysSinceLimit,
      m5: roundTo(m5, 3),
      m10: roundTo(m10, 3),
      m20: roundTo(m20, 3),
      gap20: roundTo(gap20, 2),
      riskPct: roundTo(riskPct, 2),
      stopPrice: roundTo(stopPrice, 3),
      firstTarget: roundTo(firstTarget, 3),
      entryRange: [roundTo(entryLow, 3), roundTo(entryHigh, 3)],
      rewardRisk: roundTo(rr, 2),
      recommendedPosition: 10,
      status: `当日破MA20(${gap20.toFixed(2)}%) · ${depthTag} · 底仓低吸`,
      action: '底仓低吸（次日不收回MA20走人）',
      ruleVersion: MA20_BREAK_RULE_VERSION
    };
  }

  function evaluate(bars) {
    const found = {};
    if (!bars?.length) return found;
    const last = bars[bars.length - 1];
    const intact = (low, start) => Math.min(...bars.slice(start).map(b => b.low)) >= low - 0.005;
    const record = (kind, event, low, zone, status, evidence) => {
      found[kind] = {
        signalDate: event.date,
        close: last.close,
        change: last.change,
        status,
        zone: zone.map(x => roundTo(x, 3)),
        invalidation: roundTo(low, 3),
        evidence,
        volumeRatio: event.volume > 0 ? roundTo(last.volume / event.volume, 4) : null,
        confirmation: '分时VWAP、板块强度与指定时段承接未查询；完成日线条件不等于买入信号',
        exit: '收盘跌破防守位退出；冲高失去VWAP或量价转弱先减仓。'
      };
    };

    const plan = maPullbackPlan(bars);
    if (plan) {
      record('maPullback', plan.event, plan.levels.stopPrice, plan.levels.entryRange,
        '回调观察 · 快照盈亏比达标',
        `近20日${plan.levels.limitCount20}次涨停；低于最近涨停日收盘价 ${plan.event.close.toFixed(2)}`);
      Object.assign(found.maPullback, plan.levels, {exit: '触及MA20参考价止损；MA5参考价为初步止盈位。'});
    }

    const reclaim = reclaimMatch(bars);
    if (reclaim) {
      const support = reclaim.trend.current[5];
      const event = [...bars.slice(-20)].reverse().find(b => b.limit === 1);
      const zone = [support, Math.max(support, Math.min(last.close, support * 1.025))];
      const stop = support * 0.99;
      const priorHigh = Math.max(...bars.slice(-21, -1).map(b => b.high));
      const mean = reclaim.trend.current[20];
      const variance = sum(bars.slice(-20).map(b => (b.close - mean) ** 2)) / 20;
      const bollUpper = mean + 2 * Math.sqrt(variance);
      const midZone = (zone[0] + zone[1]) / 2;
      const targets = [priorHigh, bollUpper].filter(x => x > midZone);
      const target = targets.length ? Math.min(...targets) : Math.max(priorHigh, bollUpper, last.high);
      const rr = midZone > stop ? (target - midZone) / (midZone - stop) : 0;
      record('pullback', event, stop, zone,
        '日线满足 · 待分时与板块确认',
        `近20交易日累计${reclaim.count}次涨停；回调收盘守住MA20；近3根K线重心上移；MA10>MA20且两线向上；回调曾破MA5后重新站回，当前MA5乖离${reclaim.lines[0].bias.toFixed(2)}%`);
      Object.assign(found.pullback, {
        limitCount20: reclaim.count,
        reclaimLines: reclaim.lines,
        ruleVersion: PULLBACK_RULE_VERSION,
        signalDate: last.date,
        bullishAverages: reclaim.trend,
        kCenters: reclaim.centers.map(x => roundTo(x, 4)),
        latestLimitDate: reclaim.latestLimit,
        entryRange: zone.map(x => roundTo(x, 3)),
        stopPrice: roundTo(stop, 3),
        firstTarget: roundTo(target, 3),
        rewardRisk: roundTo(rr, 2),
        recommendedPosition: 0,
        action: '观察'
      });
    }

    const bfl = bflPullbackMatch(bars);
    if (bfl) {
      record('bflPullback', bfl.event, bfl.stopPrice, bfl.entryRange,
        bfl.status,
        `近20日${bfl.limitCount20}次涨停(换手${bfl.turnoverLimitCount20}) · 回调${bfl.pullDays}日 · ${bfl.models.join(' / ')} · 止损距${bfl.riskPct.toFixed(2)}%(${bfl.stopSource}) · 5日均额${bfl.avgAmount5.toFixed(2)}亿 · M5=${bfl.m5.toFixed(2)}/M20=${bfl.m20.toFixed(2)}↑/M30=${bfl.m30.toFixed(2)}↑ · 近30日涨幅${bfl.gain30.toFixed(1)}%`);
      Object.assign(found.bflPullback, {
        signalDate: last.date,
        latestLimitDate: bfl.event.date,
        limitCount20: bfl.limitCount20,
        turnoverLimitCount20: bfl.turnoverLimitCount20,
        pullDays: bfl.pullDays,
        models: bfl.models,
        stabilizePatterns: bfl.stabilizePatterns,
        m5: bfl.m5,
        m10: bfl.m10,
        m20: bfl.m20,
        m30: bfl.m30,
        stabilizeLow: bfl.stabilizeLow,
        stabilizeDate: bfl.stabilizeDate,
        stopSource: bfl.stopSource,
        minStopPct: bfl.minStopPct,
        avgAmount5: bfl.avgAmount5,
        barOpen: roundTo(last.open, 3),
        barHigh: roundTo(last.high, 3),
        barLow: roundTo(last.low, 3),
        gain30: bfl.gain30,
        riskPct: bfl.riskPct,
        entryRange: bfl.entryRange,
        stopPrice: bfl.stopPrice,
        firstTarget: bfl.firstTarget,
        rewardRisk: bfl.rewardRisk,
        recommendedPosition: bfl.recommendedPosition,
        action: bfl.action,
        ruleVersion: bfl.ruleVersion,
        confirmation: '尾盘14:30后试错买入，次日开盘合适再锁仓加单；早盘涨跌停仅作情绪控仓辅助（跌停>10家停新仓）；有效收盘跌破过M20永放弃。',
        exit: '条件单/收盘破位坚决止损（三组5分K起不来先走一半）；浮盈≥5%立即把止损上移至保本位；达max(2:1,+5%)减1/3，余仓保本跟5日/10日线，上升趋势少做T。'
      });
    }

    const mech = mechLowMatch(bars);
    if (mech) {
      const g5 = `${mech.gap5 >= 0 ? '+' : ''}${mech.gap5.toFixed(2)}%`;
      const g10 = `${mech.gap10 >= 0 ? '+' : ''}${mech.gap10.toFixed(2)}%`;
      const g20 = `${mech.gap20 >= 0 ? '+' : ''}${mech.gap20.toFixed(2)}%`;
      record('mechLow', mech.event, mech.stopPrice, mech.entryRange,
        mech.status,
        `近20日${mech.limitCount20}次涨停 · 距涨停第${mech.daysSinceLimit}天(${mech.pullbackWindow}) · 【${mech.categories.join('/')}】${mech.branches.join(' / ')} · 距M5 ${g5} / M10 ${g10} / M20 ${g20} · 止损距${mech.riskPct.toFixed(2)}%(${mech.stopSource})`);
      Object.assign(found.mechLow, {
        signalDate: last.date,
        latestLimitDate: mech.event.date,
        limitCount20: mech.limitCount20,
        daysSinceLimit: mech.daysSinceLimit,
        pullbackWindow: mech.pullbackWindow,
        categories: mech.categories,
        lowDipTags: mech.lowDipTags,
        stabilizeTags: mech.stabilizeTags,
        branches: mech.branches,
        aboveM5Streak: mech.aboveM5Streak,
        dipDays: mech.dipDays,
        m5: mech.m5,
        m10: mech.m10,
        m20: mech.m20,
        gap5: mech.gap5,
        gap20: mech.gap20,
        gap10: mech.gap10,
        anchorGap: mech.anchorGap,
        stopSource: mech.stopSource,
        riskPct: mech.riskPct,
        entryRange: mech.entryRange,
        stopPrice: mech.stopPrice,
        firstTarget: mech.firstTarget,
        rewardRisk: mech.rewardRisk,
        recommendedPosition: mech.recommendedPosition,
        action: mech.action,
        ruleVersion: mech.ruleVersion,
        confirmation: '硬前提：收盘≥M20、近5日每天MA10>MA20、距最近涨停≤5个交易日（3-5天最佳）、且须为首次回踩/企稳（再次涨停重置）。【低吸】M20上方3%内或首踩M10(±3%)；【企稳不破】小阳站上M5/重心上移/长下影/回踩缺口。',
        exit: '收盘跌破M20或防守位（企稳K低点、缺口下沿）止损；达2:1目标或放量滞涨分批止盈。'
      });
    }

    const mb = ma20BreakMatch(bars);
    if (mb) {
      record('ma20Break', mb.event, mb.stopPrice, mb.entryRange,
        mb.status,
        `近20日${mb.limitCount20}次涨停 · 距涨停${mb.daysSinceLimit}日 · 昨收在MA20上方 · 今日跌破MA20(${mb.m20.toFixed(2)}) ${mb.gap20 >= 0 ? '+' : ''}${mb.gap20.toFixed(2)}% · 硬止损距${mb.riskPct.toFixed(2)}%`);
      Object.assign(found.ma20Break, {
        signalDate: last.date,
        latestLimitDate: mb.event.date,
        limitCount20: mb.limitCount20,
        daysSinceLimit: mb.daysSinceLimit,
        m5: mb.m5,
        m10: mb.m10,
        m20: mb.m20,
        gap20: mb.gap20,
        riskPct: mb.riskPct,
        entryRange: mb.entryRange,
        stopPrice: mb.stopPrice,
        firstTarget: mb.firstTarget,
        rewardRisk: mb.rewardRisk,
        recommendedPosition: mb.recommendedPosition,
        action: mb.action,
        ruleVersion: mb.ruleVersion,
        confirmation: `底仓低吸（≤10% 试错，勿一次性重仓）；次日重点观察是否收回20日线（¥${mb.m20.toFixed(2)}）。`,
        exit: `核心纪律：次日若不能收回20日线（¥${mb.m20.toFixed(2)}）直接走人；收回后以MA20作防守，上看5日线或+5%附近分批止盈。`
      });
    }

    if (bars.length < 35 || !(last.amount > 1e8)) return found;
    if (last.change >= 5) {
      if (found.pullback) found.pullback.status = '涨幅≥5% · 仅观察不追涨';
      return found;
    }

    const limits = bars.map(b => b.limit === 1);
    for (let end = bars.length - 2; end > Math.max(0, bars.length - 31); end--) {
      if (!limits[end] || limits[end + 1]) continue;
      let start = end;
      while (start > 0 && limits[start - 1]) start--;
      const count = end - start + 1;
      const age = bars.length - 1 - (end + 1);
      const broken = bars[end + 1];
      if (count < 2 || age < 3 || age > 10 || !(broken.volume > 0) || last.volume / broken.volume > 0.5 || !intact(bars[start].low, start)) {
        continue;
      }
      const ma = sum(bars.slice(-10).map(b => b.close)) / 10;
      if (!(last.low <= ma * 1.01 && last.close >= ma && last.close <= ma * 1.03)) continue;
      const guard = Math.max(bars[start].low, Math.min(last.low, ma * 0.99));
      const onePrice = bars.slice(start, end + 1).some(k => Math.abs(k.high - k.low) < 0.005);
      record('second', bars[end], guard, [ma * 0.99, ma * 1.01],
        count === 2 && !onePrice ? '缩量回踩 · 待承接' : '高风险形态 · 仅观察',
        `真实连续${count}板 ${bars[start].date}~${bars[end].date}；断板后${age}日；量/断板量=${(last.volume / broken.volume).toFixed(2)}；MA10=${ma.toFixed(2)}` + (onePrice ? '；含一字板' : ''));
      found.second.volumeRatio = roundTo(last.volume / broken.volume, 4);
      break;
    }
    return found;
  }

  function classifyPhase(session, quoteClock, now = Date.now()) {
    const today = cnDate(now);
    const hm = cnClock(now).slice(0, 5);
    if (session < today) return 'close';
    if (quoteClock && quoteClock >= '15:00:00') return 'close';
    if (hm >= '15:05') return 'close';
    return 'intraday';
  }

  async function marketClock(now = Date.now()) {
    try {
      const text = await fetchData('https://qt.gtimg.cn/q=sh000001', {}, true, 6500);
      const match = text.match(/v_sh000001="([^"]+)"/);
      const stamp = match?.[1]?.split('~')?.[30];
      if (!/^\d{14}$/.test(stamp)) throw Error('上证指数时间异常');
      const session = iso(stamp);
      const quoteClock = stamp.slice(8, 10) + ':' + stamp.slice(10, 12) + ':' + stamp.slice(12, 14);
      return {session, quoteClock, phase: classifyPhase(session, quoteClock, now), provider: '腾讯'};
    } catch {
      const payload = await fetchData('https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
        {param: 'sh000001,day,,,5,qfq'}, false, 8000);
      const node = payload?.data?.sh000001;
      const rows = node?.day || node?.qfqday || [];
      const session = rows[rows.length - 1]?.[0];
      const stamp = node?.qt?.sh000001?.[30];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(session || '')) throw Error('无法核验最新交易日');
      const quoteClock = /^\d{14}$/.test(stamp || '')
        ? stamp.slice(8, 10) + ':' + stamp.slice(10, 12) + ':' + stamp.slice(12, 14)
        : '';
      return {session, quoteClock, phase: classifyPhase(session, quoteClock, now), provider: '腾讯证券'};
    }
  }

  function isGroupFresh(report, kind, clock, now = Date.now()) {
    if (!report?.groups || !clock?.session) return false;
    const asOf = report.groupAsOf?.[kind] || ((kind === 'maPullback' || kind === 'bflPullback' || kind === 'mechLow' || kind === 'ma20Break') ? null : report.asOf);
    if (!asOf || asOf < clock.session) return false;
    if (kind === 'pullback' && report.ruleVersions?.pullback !== PULLBACK_RULE_VERSION) return false;
    if (kind === 'bflPullback' && report.ruleVersions?.bflPullback !== BFL_RULE_VERSION) return false;
    if (kind === 'mechLow' && report.ruleVersions?.mechLow !== MECH_LOW_RULE_VERSION) return false;
    if (kind === 'ma20Break' && report.ruleVersions?.ma20Break !== MA20_BREAK_RULE_VERSION) return false;
    const mode = report.groupStats?.[kind]?.mode || report.mode;
    if (clock.phase === 'close') return mode === 'close';
    if (mode !== 'intraday' && mode !== 'close') return false;
    const generated = Date.parse(report.groupGeneratedAt?.[kind] || report.generatedAt || '');
    return Number.isFinite(generated) && (now - generated) < INTRADAY_TTL_MS;
  }

  function isFresh(report, clock, now = Date.now(), groups = LIVE_GROUPS) {
    return groups.every(kind => isGroupFresh(report, kind, clock, now));
  }

  function isAlreadyClosedToday(report, now = Date.now(), groups = LIVE_GROUPS) {
    const today = cnDate(now);
    const hm = cnClock(now).slice(0, 5);
    if (hm < '15:05') return false;
    return isFresh(report, {session: today, phase: 'close'}, now, groups);
  }

  function modeRank(mode) {
    return mode === 'close' ? 3 : mode === 'intraday' ? 2 : mode === 'auction' ? 1 : 0;
  }

  function mergeReports(primary, secondary) {
    if (!primary?.groups) return secondary || null;
    if (!secondary?.groups) return primary;
    const merged = {
      ...secondary,
      ...primary,
      groups: {...secondary.groups, ...primary.groups},
      coverage: {...secondary.coverage, ...primary.coverage},
      queries: {...secondary.queries, ...primary.queries},
      groupAsOf: {...secondary.groupAsOf, ...primary.groupAsOf},
      groupGeneratedAt: {...secondary.groupGeneratedAt, ...primary.groupGeneratedAt},
      groupStats: {...secondary.groupStats, ...primary.groupStats},
      ruleVersions: {...secondary.ruleVersions, ...primary.ruleVersions}
    };
    const keys = new Set([...Object.keys(primary.groups || {}), ...Object.keys(secondary.groups || {})]);
    for (const kind of keys) {
      const aDate = primary.groupAsOf?.[kind] || ((kind === 'maPullback' || kind === 'bflPullback' || kind === 'mechLow' || kind === 'ma20Break') ? '' : primary.asOf || '');
      const bDate = secondary.groupAsOf?.[kind] || ((kind === 'maPullback' || kind === 'bflPullback' || kind === 'mechLow' || kind === 'ma20Break') ? '' : secondary.asOf || '');
      const aMode = modeRank(primary.groupStats?.[kind]?.mode || primary.mode);
      const bMode = modeRank(secondary.groupStats?.[kind]?.mode || secondary.mode);
      const aGen = Date.parse(primary.groupGeneratedAt?.[kind] || primary.generatedAt || '') || 0;
      const bGen = Date.parse(secondary.groupGeneratedAt?.[kind] || secondary.generatedAt || '') || 0;
      const pickSecondary = Boolean(secondary.groups?.[kind]) && (
        bDate > aDate ||
        (bDate === aDate && bMode > aMode) ||
        (bDate === aDate && bMode === aMode && bGen > aGen)
      );
      const winner = pickSecondary ? secondary : primary;
      if (winner.groups?.[kind]) merged.groups[kind] = winner.groups[kind];
      if (winner.coverage?.[kind]) merged.coverage[kind] = winner.coverage[kind];
      if (winner.queries?.[kind]) merged.queries[kind] = winner.queries[kind];
      if (winner.groupAsOf?.[kind]) merged.groupAsOf[kind] = winner.groupAsOf[kind];
      if (winner.groupGeneratedAt?.[kind]) merged.groupGeneratedAt[kind] = winner.groupGeneratedAt[kind];
      if (winner.groupStats?.[kind]) merged.groupStats[kind] = winner.groupStats[kind];
      if (winner.ruleVersions?.[kind]) merged.ruleVersions[kind] = winner.ruleVersions[kind];
    }
    return merged;
  }

  function loadPoolCache() {
    try {
      const raw = root.localStorage?.getItem(POOL_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function savePoolCache(cache) {
    try {
      const entries = Object.entries(cache).sort((a, b) => a[0].localeCompare(b[0])).slice(-40);
      root.localStorage?.setItem(POOL_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {}
  }

  async function fetchThsPool(day) {
    const compact = day.replaceAll('-', '');
    const rows = [];
    let page = 1;
    while (page <= 5) {
      const payload = await fetchData('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool', {
        page, limit: 200, field: '199112,10', filter: 'HS,GEM2STAR',
        order_field: 330324, order_type: 0, date: compact
      }, false, 7000);
      const data = payload?.data;
      if (!data || String(data.date) !== compact) throw Error('同花顺涨停池日期不匹配');
      const info = data.info || [];
      for (const r of info) {
        if (/^\d{6}$/.test(String(r.code || ''))) rows.push([String(r.code), String(r.name || '')]);
      }
      const total = data.page?.total ?? rows.length;
      if (rows.length >= total || !info.length) break;
      page++;
    }
    return rows;
  }

  async function fetchEastmoneyPool(day) {
    const compact = day.replaceAll('-', '');
    const payload = await fetchData('https://push2ex.eastmoney.com/getTopicZTPool', {
      ut: '7eea3edcaed734bea9cbfc24409ed989',
      dpt: 'wz.ztzt',
      Pageindex: 0,
      pagesize: 500,
      sort: 'fbt:asc',
      date: compact
    }, false, 7000);
    const data = payload?.data;
    if (!data || String(data.qdate) !== compact) throw Error('东财涨停池日期不匹配');
    const items = data.pool || [];
    if (data.tc !== items.length) throw Error('东财涨停池不完整');
    return items.map(r => [String(r.c), String(r.n || '')]);
  }

  async function fetchDailyLimitPool(day, cache, canUseCache) {
    if (canUseCache && Array.isArray(cache[day]) && cache[day].length) {
      return {day, rows: cache[day], source: 'cache'};
    }
    try {
      const rows = await fetchThsPool(day);
      if (canUseCache && rows.length) cache[day] = rows;
      return {day, rows, source: 'ths'};
    } catch {
      try {
        const rows = await fetchEastmoneyPool(day);
        if (canUseCache && rows.length) cache[day] = rows;
        return {day, rows, source: 'eastmoney'};
      } catch {
        return {day, rows: [], source: null};
      }
    }
  }

  async function fetchTencentKline(symbol, count, end = '', adjust = 'qfq') {
    const param = `${symbol},day,,${end},${count},${adjust}`;
    for (const host of [
      'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
      'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get'
    ]) {
      try {
        const payload = await fetchData(host, {param}, false, 8000);
        const node = payload?.data?.[symbol];
        const rows = node?.qfqday || node?.day;
        if (Array.isArray(rows)) return {rows, qt: node?.qt?.[symbol] || null};
      } catch {}
    }
    throw Error('腾讯日K暂不可用');
  }

  async function refresh(seed, clock, progress, options = {}) {
    const activeClock = clock || await marketClock();
    const session = activeClock.session;
    const mode = activeClock.phase;
    const selected = options.groups || LIVE_GROUPS;
    progress?.(`检测到最新交易日 ${session}（${mode === 'close' ? '收盘' : '盘中'}），正在获取交易日历…`);

    const calRes = await fetchTencentKline('sh000001', 40, '', 'qfq');
    const allDates = calRes.rows.map(r => r[0]).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= session).sort();
    const dates = allDates.slice(-30);
    if (dates.length < 30 || dates[dates.length - 1] !== session) {
      throw Error('交易日历尚未同步至 ' + session);
    }

    progress?.(`正在核验近 30 日涨停池（截至 ${session}）…`);
    const poolCache = loadPoolCache();
    let poolDone = 0;
    const poolResults = await pool(dates, async day => {
      const allowCache = day < session || mode === 'close';
      const entry = await fetchDailyLimitPool(day, poolCache, allowCache);
      poolDone++;
      if (poolDone % 6 === 0 || poolDone === dates.length) {
        progress?.(`正在核验近 30 日涨停池 ${poolDone}/${dates.length}…`);
      }
      return entry;
    }, 6);
    savePoolCache(poolCache);

    const availableDays = poolResults.filter(r => r.rows.length > 0);
    if (availableDays.length < 15) {
      throw Error(`涨停池覆盖不足（${availableDays.length}/30 日）`);
    }

    const last20Set = new Set(dates.slice(-20));
    const names = new Map();
    const flags = new Map();
    const hits20 = new Map();
    const hitIndices30 = new Map();
    dates.forEach((day, idx) => {
      const entry = poolResults[idx];
      for (const [code, name] of entry.rows) {
        names.set(code, name);
        if (!flags.has(code)) flags.set(code, new Set());
        flags.get(code).add(day);
        if (!hitIndices30.has(code)) hitIndices30.set(code, []);
        hitIndices30.get(code).push(idx);
        if (last20Set.has(day)) hits20.set(code, (hits20.get(code) || 0) + 1);
      }
    });

    const fullPoolCoverage = availableDays.length === dates.length;
    const candidates = new Set();
    for (const code of names.keys()) {
      if (!fullPoolCoverage) {
        candidates.add(code);
        continue;
      }
      if ((hits20.get(code) || 0) >= 2) candidates.add(code);
      const idxs = hitIndices30.get(code) || [];
      for (let i = 1; i < idxs.length; i++) {
        if (idxs[i] - idxs[i - 1] === 1) {
          candidates.add(code);
          break;
        }
      }
    }

    const candidateList = [...candidates].sort();
    const ageCutoff = new Date(Date.parse(session + 'T12:00:00Z') - 366 * 86400000).toISOString().slice(0, 10);
    let checkedCount = 0;
    progress?.(`正在复核候选标的前复权日K 0/${candidateList.length}…`);

    const checked = await pool(candidateList, async code => {
      const name = names.get(code) || '';
      const market = code.startsWith('6') ? 'sh' : /^(?:4|8|92)/.test(code) ? 'bj' : 'sz';
      const symbol = market + code;
      const limitDays = flags.get(code) || new Set();
      try {
        const {rows} = await fetchTencentKline(symbol, 40, '', 'qfq');
        const byDate = new Map();
        for (const r of rows) {
          if (r[0] <= session) byDate.set(r[0], r);
        }
        const days = [...byDate.keys()].sort().slice(-40);
        if (days.length < 21 || days[days.length - 1] !== session) throw Error('日K不足');
        const bars = days.map((day, i) => {
          const r = byDate.get(day);
          const close = Number(r[2]);
          const prevClose = i > 0 ? Number(byDate.get(days[i - 1])[2]) : close;
          if (!(close > 0) || !(prevClose > 0)) throw Error('收盘价无效');
          const open = Number(r[1]);
          const high = Number(r[3]);
          const low = Number(r[4]);
          const volume = Number(r[5]);
          const amount = r[8] != null && Number.isFinite(Number(r[8])) ? Number(r[8]) * 10000 : close * volume * 100;
          return {
            date: day,
            open,
            close,
            high,
            low,
            volume,
            amount,
            change: (close / prevClose - 1) * 100,
            limit: limitDays.has(day) ? 1 : 0,
            partial: mode === 'intraday' && day === session
          };
        });

        const evalResult = evaluate(bars);
        const items = {};
        for (const kind of selected) {
          const matched = evalResult[kind];
          if (!matched) continue;
          if (kind === 'pullback') {
            if (!pullbackSecurityAllowed(code, name)) continue;
            const ageRes = await fetchTencentKline(symbol, 5, ageCutoff, '');
            if (!ageRes.rows.some(r => r[0] <= ageCutoff)) continue;
          } else if (kind === 'bflPullback' || kind === 'ma20Break') {
            if (!pullbackSecurityAllowed(code, name)) continue;
          } else if (kind === 'mechLow') {
            if (/ST|退/i.test(name)) continue;
          } else if (kind === 'second') {
            if (/ST|退/i.test(name)) continue;
            const ageRes = await fetchTencentKline(symbol, 5, ageCutoff, '');
            if (!ageRes.rows.some(r => r[0] <= ageCutoff)) continue;
          }
          const copy = {
            ...matched,
            code,
            name,
            provisional: mode !== 'close'
          };
          if (kind === 'maPullback') {
            copy.status = mode === 'close' ? '公开行情实时复核 · 回调观察' : '盘中临时观察 · 回调观察';
            copy.evidence = `近20日核验${copy.limitCount20}次涨停`;
            copy.confirmation = '公开行情浏览器实时复核，盘中承接待确认';
            copy.exit = 'MA20参考价止损，MA5参考价初步止盈';
          } else if (mode === 'intraday') {
            copy.status = '盘中临时 · ' + copy.status;
          }
          items[kind] = copy;
        }
        return {code, name, items, ok: true};
      } catch {
        return {code, name, items: {}, ok: false};
      } finally {
        checkedCount++;
        if (checkedCount % 20 === 0 || checkedCount === candidateList.length) {
          progress?.(`正在复核候选标的前复权日K ${checkedCount}/${candidateList.length}…`);
        }
      }
    }, 6);

    const verified = checked.filter(r => r.ok).length;
    if (!verified || verified < candidateList.length * 0.7) {
      throw Error(`日K复核覆盖不足（${verified}/${candidateList.length}），保留原快照`);
    }

    const failures = checked.filter(r => !r.ok).map(r => ({code: r.code, name: r.name, reason: '公开日K不可用'}));
    const stamp = cnIso();
    const report = {
      version: 1,
      asOf: session,
      generatedAt: stamp,
      source: seed?.source || '公开行情实时复核 · 同花顺/东财涨停池 + 腾讯前复权日K',
      priceBasis: seed?.priceBasis || '前复权日K；涨停采用近30日涨停池逐日核验。',
      schedule: '打开页面自动核验当日最新交易日；若已是最新收盘快照则直接复用缓存，不重复筛选。',
      ruleVersion: PULLBACK_RULE_VERSION,
      limitations: seed?.limitations || '浏览器公开行情实时复核；所有结果为日线观察候选，未自动交易或加入自选。',
      ...(seed || {}),
      groups: {...(seed?.groups || {})},
      coverage: {...(seed?.coverage || {})},
      queries: {...(seed?.queries || {})},
      groupAsOf: {...(seed?.groupAsOf || {})},
      groupGeneratedAt: {...(seed?.groupGeneratedAt || {})},
      groupStats: {...(seed?.groupStats || {})},
      ruleVersions: {...(seed?.ruleVersions || {})},
      failures: seed?.failures || []
    };

    let hotMap = {};
    if (selected.includes('bflPullback')) {
      const [liveHot, histData] = await Promise.all([
        fetchHotList().catch(() => ({})),
        options.hotHistory
          ? Promise.resolve(options.hotHistory)
          : (typeof location !== 'undefined'
            ? fetch(new URL('data/hot-history.json', location.href), {cache: 'no-store', credentials: 'omit'})
              .then(r => r.ok ? r.json() : null).catch(() => null)
            : Promise.resolve(null))
      ]);
      hotMap = computeHotStreaks(histData, liveHot, session, 50);
    }
    const sourceLabel = `浏览器实时筛选 · 涨停池 ${availableDays.length}/${dates.length} 日 · 腾讯前复权日K`;
    for (const kind of selected) {
      const matches = checked.map(r => r.items[kind]).filter(Boolean);
      if (kind === 'bflPullback' && hotMap && Object.keys(hotMap).length) {
        for (const item of matches) {
          if (hotMap[item.code]) Object.assign(item, hotMap[item.code]);
        }
        matches.sort((a, b) => {
          const aQual = (a.popRank || 999) <= 50 && ((a.popDays || 0) >= 3 || a.popLongTerm) ? 0 : 1;
          const bQual = (b.popRank || 999) <= 50 && ((b.popDays || 0) >= 3 || b.popLongTerm) ? 0 : 1;
          if (aQual !== bQual) return aQual - bQual;
          if ((b.popDays || 0) !== (a.popDays || 0)) return (b.popDays || 0) - (a.popDays || 0);
          return (a.popRank || 999) - (b.popRank || 999) || (b.limitCount20 || 0) - (a.limitCount20 || 0) || (b.rewardRisk || 0) - (a.rewardRisk || 0) || a.code.localeCompare(b.code);
        });
      } else if (kind === 'mechLow') {
        matches.sort((a, b) => (b.limitCount20 || 0) - (a.limitCount20 || 0) || (a.anchorGap ?? 99) - (b.anchorGap ?? 99) || a.code.localeCompare(b.code));
      } else if (kind === 'ma20Break') {
        matches.sort((a, b) => (b.limitCount20 || 0) - (a.limitCount20 || 0) || Math.abs(a.gap20 ?? 99) - Math.abs(b.gap20 ?? 99) || a.code.localeCompare(b.code));
      } else {
        matches.sort((a, b) => (b.limitCount20 || 0) - (a.limitCount20 || 0) || (b.rewardRisk || 0) - (a.rewardRisk || 0) || a.code.localeCompare(b.code));
      }
      report.groups[kind] = matches;
      report.coverage[kind] = {
        total: names.size,
        returned: candidateList.length,
        complete: fullPoolCoverage && failures.length === 0,
        conditions: [`近 ${dates.length} 个交易日涨停池覆盖 ${availableDays.length}/${dates.length} 日，复核候选 ${candidateList.length} 只`]
      };
      report.queries[kind] = '同花顺/东方财富 30 日涨停池 + 腾讯前复权日K（浏览器实时筛选）';
      report.groupAsOf[kind] = session;
      report.groupGeneratedAt[kind] = stamp;
      report.groupStats[kind] = {
        verified,
        universe: candidateList.length,
        failures,
        mode,
        source: sourceLabel
      };
      if (kind === 'pullback') report.ruleVersions[kind] = PULLBACK_RULE_VERSION;
      if (kind === 'bflPullback') report.ruleVersions[kind] = BFL_RULE_VERSION;
      if (kind === 'mechLow') report.ruleVersions[kind] = MECH_LOW_RULE_VERSION;
      if (kind === 'ma20Break') report.ruleVersions[kind] = MA20_BREAK_RULE_VERSION;
    }
    report.asOf = session;
    report.generatedAt = stamp;
    report.mode = mode;
    return report;
  }

  function isMarketFresh(market, clock, now = Date.now()) {
    if (!market?.asOf || !clock?.session || market.asOf < clock.session) return false;
    if (!Number.isFinite(Number(market.limits?.up)) || !Number.isFinite(Number(market.limits?.down))) return false;
    const isIntradaySnap = String(market.session || '').includes('盘中');
    if (clock.phase === 'close') return !isIntradaySnap;
    const updated = Date.parse(market.updatedAt || '');
    return Number.isFinite(updated) && (now - updated) < INTRADAY_TTL_MS;
  }

  function pickFresherMarket(a, b) {
    if (!a?.asOf) return b || null;
    if (!b?.asOf) return a;
    if (b.asOf !== a.asOf) return b.asOf > a.asOf ? b : a;
    const aClosed = !String(a.session || '').includes('盘中');
    const bClosed = !String(b.session || '').includes('盘中');
    if (aClosed !== bClosed) return bClosed ? b : a;
    const aHasScore = Number.isFinite(Number(a.sentiment?.score));
    const bHasScore = Number.isFinite(Number(b.sentiment?.score));
    if (aHasScore !== bHasScore) return bHasScore ? b : a;
    return (Date.parse(b.updatedAt || '') || 0) > (Date.parse(a.updatedAt || '') || 0) ? b : a;
  }

  async function fetchLivePulse(clock) {
    const activeClock = clock || await marketClock();
    const session = activeClock.session;
    const compact = session.replaceAll('-', '');

    const limitsTask = (async () => {
      try {
        const [zt, dt] = await Promise.all(['getTopicZTPool', 'getTopicDTPool'].map(async (name, i) => {
          const payload = await fetchData('https://push2ex.eastmoney.com/' + name, {
            ut: '7eea3edcaed734bea9cbfc24409ed989',
            dpt: 'wz.ztzt',
            Pageindex: 0,
            pagesize: 1000,
            sort: i ? 'fund:asc' : 'fbt:asc',
            date: compact
          }, false, 7000);
          const data = payload?.data;
          if (!data || String(data.qdate) !== compact || !Number.isInteger(data.tc) || data.tc < 0) {
            throw Error('东财涨跌停池日期不匹配');
          }
          return data.tc;
        }));
        return {up: zt, down: dt, scope: '东方财富涨跌停股池实时核验'};
      } catch {
        const payload = await fetchData('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool', {
          page: 1, limit: 10, field: '199112,10', filter: 'HS,GEM2STAR',
          order_field: 330324, order_type: 0, date: compact
        }, false, 7000);
        const data = payload?.data;
        const up = data?.limit_up_count?.today?.num;
        const down = data?.limit_down_count?.today?.num;
        if (!data || String(data.date) !== compact || !Number.isInteger(up) || !Number.isInteger(down)) {
          throw Error('同花顺涨跌停池不可用');
        }
        return {up, down, scope: '同花顺涨跌停池实时核验'};
      }
    })();

    const breadthTask = (async () => {
      for (const host of ['push2.eastmoney.com', 'push2delay.eastmoney.com']) {
        try {
          const payload = await fetchData(`https://${host}/api/qt/ulist.np/get`, {
            fltt: 2,
            secids: '1.000001,0.399001',
            fields: 'f12,f2,f3,f104,f105,f106,f124'
          }, false, 6500);
          const diff = payload?.data?.diff;
          const rows = Array.isArray(diff) ? diff : Object.values(diff || {});
          const sh = rows.find(r => r.f12 === '000001');
          const sz = rows.find(r => r.f12 === '399001');
          if (!sh || !sz) throw Error('指数缺失');
          if (cnDate(Number(sh.f124) * 1000) !== session || cnDate(Number(sz.f124) * 1000) !== session) {
            throw Error('指数日期不匹配');
          }
          const up = Number(sh.f104) + Number(sz.f104);
          const down = Number(sh.f105) + Number(sz.f105);
          const flat = Number(sh.f106) + Number(sz.f106);
          if (!(up + down >= 3000)) throw Error('涨跌家数不足');
          return {
            breadth: {up, down, flat, total: up + down + flat, advanceShare: up / (up + down)},
            avgChange: (Number(sh.f3) + Number(sz.f3)) / 2
          };
        } catch {}
      }
      return null;
    })();

    const [limits, breadthInfo] = await Promise.all([limitsTask, breadthTask]);
    let sentiment = {score: null, label: '待判断'};
    if (breadthInfo?.breadth && (limits.up + limits.down) > 0) {
      const idxScore = Math.max(0, Math.min(1, 0.5 + breadthInfo.avgChange / 6));
      const score = Math.round(100 * (
        0.6 * breadthInfo.breadth.advanceShare +
        0.25 * (limits.up / (limits.up + limits.down)) +
        0.15 * idxScore
      ));
      const label = score >= 75 ? '活跃' : score >= 55 ? '偏强' : score >= 45 ? '分歧' : score >= 25 ? '偏弱' : '低迷';
      sentiment = {score, label};
    }

    return {
      asOf: session,
      session: activeClock.phase === 'close' ? '实时收盘核验' : '实时盘中核验',
      live: true,
      updatedAt: cnIso(),
      limits,
      breadth: breadthInfo?.breadth || null,
      sentiment
    };
  }

  async function fetchHotList(force = false) {
    if (!force && typeof localStorage !== 'undefined') {
      try {
        const cached = JSON.parse(localStorage.getItem(HOT_CACHE_KEY));
        if (cached?.ts && (Date.now() - cached.ts) < INTRADAY_TTL_MS && cached.map && Object.keys(cached.map).length) {
          return cached.map;
        }
      } catch {}
    }
    const payload = await fetchData('https://eq.10jqka.com.cn/open/api/hot_list/v1/hot_stock/a/day/data.txt', {}, false, 7000);
    const list = payload?.data?.stock_list || [];
    const map = {};
    list.forEach((item, idx) => {
      const code = String(item?.code || '').padStart(6, '0');
      if (!/^\d{6}$/.test(code)) return;
      const rank = Number(item.order) || (idx + 1);
      const tag = String(item?.tag?.popularity_tag || '');
      map[code] = {
        popRank: rank,
        popHeat: Number(item.rate) || 0,
        popTag: tag,
        popLongTerm: tag === '持续上榜'
      };
    });
    if (Object.keys(map).length && typeof localStorage !== 'undefined') {
      try { localStorage.setItem(HOT_CACHE_KEY, JSON.stringify({ts: Date.now(), map})); } catch {}
    }
    return map;
  }

  function computeHotStreaks(history, liveMap = {}, session = null, maxRank = 50) {
    const byDate = new Map();
    for (const entry of (history?.days || [])) {
      if (entry?.date && entry?.ranks && typeof entry.ranks === 'object') {
        byDate.set(entry.date, {...entry.ranks});
      }
    }
    const liveTop = {};
    for (const [code, info] of Object.entries(liveMap || {})) {
      const rk = Number(info?.popRank);
      if (rk >= 1 && rk <= maxRank) liveTop[code] = rk;
    }
    const activeDate = session || history?.asOf || cnDate();
    if (Object.keys(liveTop).length) {
      byDate.set(activeDate, liveTop);
    }
    const dates = [...byDate.keys()].sort();
    const out = {};
    const allCodes = new Set([...Object.keys(liveMap || {}), ...Object.keys(byDate.get(dates[dates.length - 1]) || {})]);
    for (const code of allCodes) {
      const base = liveMap?.[code] ? {...liveMap[code]} : {};
      const trail = [];
      for (let i = dates.length - 1; i >= 0; i--) {
        const rk = Number(byDate.get(dates[i])?.[code]);
        if (rk >= 1 && rk <= maxRank) {
          trail.push({date: dates[i], rank: rk});
        } else {
          break;
        }
      }
      trail.reverse();
      const latestRank = base.popRank ?? (trail.length ? trail[trail.length - 1].rank : null);
      out[code] = {
        ...base,
        popRank: latestRank,
        popDays: trail.length,
        popTrail: trail
      };
    }
    return out;
  }

  const api = {
    PULLBACK_RULE_VERSION,
    BFL_RULE_VERSION,
    MECH_LOW_RULE_VERSION,
    MA20_BREAK_RULE_VERSION,
    LIVE_GROUPS,
    pullbackSecurityAllowed,
    bullishAverages,
    reclaimMatch,
    maPullbackPlan,
    bflPullbackMatch,
    mechLowMatch,
    ma20BreakMatch,
    evaluate,
    classifyPhase,
    marketClock,
    isGroupFresh,
    isFresh,
    isAlreadyClosedToday,
    isMarketFresh,
    pickFresherMarket,
    fetchLivePulse,
    fetchHotList,
    computeHotStreaks,
    mergeReports,
    refresh
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StrategyLive = api;
})(typeof window !== 'undefined' ? window : globalThis);
