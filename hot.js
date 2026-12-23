'use strict';

const BOARD_KEYS = ['day', 'hour', 'skyrocket', 'concept', 'industry'];

const BOARD_LABELS = {
  day: '同花顺 24h热榜',
  hour: '同花顺 1h热榜',
  skyrocket: '同花顺 飙升榜',
  concept: '同花顺 概念板块',
  industry: '同花顺 行业板块'
};

const isPlateBoard = board => board === 'concept' || board === 'industry';

const LOCAL_CACHE_KEY = 'radar-hot-boards-local-v2';
const MAX_LOCAL_SNAPS = 60;
const MAX_MATRIX_COLS = 24;

function cnIso(ms = Date.now()) {
  const t = new Date(ms + 8 * 3600000);
  return t.toISOString().replace('Z', '+08:00');
}

function cnDate(ms = Date.now()) {
  return new Date(ms).toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'});
}

function cnSlot(ms = Date.now()) {
  return new Date(ms).toLocaleTimeString('en-GB', {timeZone: 'Asia/Shanghai', hour12: false}).slice(0, 5);
}

function normalizeSnapshot(s) {
  return {
    ts: s.ts,
    date: s.date,
    slot: s.slot || '00:00',
    source: s.source || 'live',
    day: {...(s.day || {})},
    hour: {...(s.hour || {})},
    skyrocket: {...(s.skyrocket || {})},
    concept: {...(s.concept || {})},
    industry: {...(s.industry || {})}
  };
}

function emptyLatest() {
  return {day: [], hour: [], skyrocket: [], concept: [], industry: []};
}

function mergeDatasets(base, extraSnaps = [], extraMeta = {}, extraLatest = null) {
  const meta = {...(base?.meta || {})};
  for (const [code, info] of Object.entries(extraMeta || {})) {
    const prev = {...(meta[code] || {})};
    for (const [k, v] of Object.entries(info || {})) {
      if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) prev[k] = v;
    }
    meta[code] = prev;
  }

  const byKey = new Map();
  for (const s of (base?.snapshots || [])) {
    if (!s?.ts || !s?.date) continue;
    const key = `${s.date}_${String(s.slot || '00:00').slice(0, 2)}_${s.source === 'daily-backfill' ? 'bf' : 'lv'}`;
    byKey.set(key, normalizeSnapshot(s));
  }
  for (const s of (extraSnaps || [])) {
    if (!s?.ts || !s?.date) continue;
    const key = `${s.date}_${String(s.slot || '00:00').slice(0, 2)}_lv`;
    const prev = byKey.get(key);
    if (!prev || String(s.ts) >= String(prev.ts)) byKey.set(key, normalizeSnapshot(s));
  }
  const snapshots = [...byKey.values()].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

  const baseLatest = base?.latest || emptyLatest();
  let latest = emptyLatest();
  for (const b of BOARD_KEYS) {
    latest[b] = (extraLatest?.[b]?.length ? extraLatest[b] : baseLatest[b]) || [];
  }

  const lastSnap = snapshots[snapshots.length - 1];
  return {
    version: 2,
    asOf: lastSnap?.date || base?.asOf || '',
    updatedAt: lastSnap?.ts || base?.updatedAt || '',
    boards: [...BOARD_KEYS],
    meta,
    latest,
    snapshots
  };
}

function filterSnapshots(snapshots, options = {}) {
  const board = options.board || 'day';
  const days = Number(options.days) || 0;
  const startDate = String(options.startDate || '').trim();
  const endDate = String(options.endDate || '').trim();

  let list = (snapshots || []).filter(s => s && s[board] && Object.keys(s[board]).length > 0);
  if (!list.length) return [];

  if (startDate || endDate) {
    list = list.filter(s => (!startDate || s.date >= startDate) && (!endDate || s.date <= endDate));
  } else if (days > 0) {
    const uniqueDates = [...new Set(list.map(s => s.date))].sort();
    const keep = new Set(uniqueDates.slice(-days));
    list = list.filter(s => keep.has(s.date));
  }
  return list.slice(-MAX_MATRIX_COLS);
}

function buildMatrix(dataset, options = {}) {
  const board = options.board || 'day';
  const topCutoff = Math.max(1, Number(options.topCutoff) || 20);
  const highlightTop = Math.max(1, Number(options.highlightTop) || 10);
  const sortBy = options.sortBy || 'appear';
  const displayLimit = Number(options.displayLimit) || 0;
  const query = String(options.query || '').trim().toLowerCase();

  const slots = filterSnapshots(dataset?.snapshots || [], options);
  if (!slots.length) return {slots: [], rows: [], totalMatched: 0};

  const meta = dataset?.meta || {};
  const latest = dataset?.latest || emptyLatest();
  const latestMap = new Map((latest[board] || []).map(r => [r.code, r.order]));
  const latestRowMap = new Map((latest[board] || []).map(r => [r.code, r]));

  const codes = new Set();
  for (const s of slots) {
    for (const [c, rk] of Object.entries(s[board] || {})) {
      if (Number(rk) <= Math.max(topCutoff, 50)) codes.add(c);
    }
  }

  const rows = [];
  for (const code of codes) {
    const info = meta[code] || {};
    const liveRow = latestRowMap.get(code) || {};
    const name = liveRow.name || info.name || code;
    const tag = liveRow.tag || info.tag || '';
    const hotTag = liveRow.hotTag || info.hotTag || '';
    const etfName = liveRow.etfName || info.etfName || '';
    const concepts = Array.isArray(liveRow.concepts) && liveRow.concepts.length
      ? liveRow.concepts
      : (Array.isArray(info.concepts) ? info.concepts : []);

    if (query) {
      const hay = `${code} ${name} ${tag} ${hotTag} ${etfName} ${concepts.join(' ')}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    const ranks = slots.map(s => {
      const v = s[board]?.[code];
      return v != null ? Number(v) : null;
    });
    const appearCount = ranks.filter(r => r != null && r <= topCutoff).length;
    if (appearCount === 0) continue;

    const highlightCount = ranks.filter(r => r != null && r <= highlightTop).length;
    const validRanks = ranks.filter(r => r != null);
    const bestRank = validRanks.length ? Math.min(...validRanks) : 999;
    const latestRank = ranks[ranks.length - 1];
    const prevRank = ranks.length >= 2 ? ranks[ranks.length - 2] : null;
    const delta = (latestRank != null && prevRank != null) ? (prevRank - latestRank) : null;

    rows.push({
      code,
      name,
      change: liveRow.change != null ? Number(liveRow.change) : (info.change != null ? Number(info.change) : null),
      tag,
      hotTag,
      etfName,
      etfChange: liveRow.etfChange != null ? Number(liveRow.etfChange) : (info.etfChange != null ? Number(info.etfChange) : null),
      concepts,
      ranks,
      appearCount,
      highlightCount,
      bestRank,
      latestRank,
      delta,
      boardRank: latestMap.get(code) ?? latestRank ?? null
    });
  }

  rows.sort((a, b) => {
    if (sortBy === 'latest') {
      return (a.latestRank ?? 999) - (b.latestRank ?? 999) || b.appearCount - a.appearCount || a.bestRank - b.bestRank;
    }
    if (sortBy === 'highlight') {
      return b.highlightCount - a.highlightCount || b.appearCount - a.appearCount || (a.latestRank ?? 999) - (b.latestRank ?? 999);
    }
    return b.appearCount - a.appearCount || b.highlightCount - a.highlightCount || (a.latestRank ?? 999) - (b.latestRank ?? 999) || a.bestRank - b.bestRank;
  });

  const totalMatched = rows.length;
  const visible = displayLimit > 0 ? rows.slice(0, displayLimit) : rows;
  return {slots, rows: visible, totalMatched};
}

function toCsv(matrixResult, board) {
  const {slots, rows} = matrixResult;
  const plate = isPlateBoard(board);
  const header = plate
    ? ['序号', '板块代码', '板块名称', '上榜次数', '高光次数', '当前排名', '上榜周期', '涨停提示', '对应ETF', '涨跌幅%',
      ...slots.map(s => `${s.date} ${s.slot}`)]
    : ['序号', '代码', '名称', '上榜次数', '高光次数', '当前排名', '上榜标签', '涨跌幅%',
      ...slots.map(s => `${s.date} ${s.slot}`)];
  const lines = [header.join(',')];
  rows.forEach((r, idx) => {
    const base = plate
      ? [
          idx + 1,
          `"${r.code}"`,
          `"${String(r.name).replace(/"/g, '""')}"`,
          r.appearCount,
          r.highlightCount,
          r.boardRank ?? '',
          `"${String(r.hotTag || '').replace(/"/g, '""')}"`,
          `"${String(r.tag || '').replace(/"/g, '""')}"`,
          `"${String(r.etfName || '').replace(/"/g, '""')}"`,
          r.change != null ? r.change.toFixed(2) : ''
        ]
      : [
          idx + 1,
          `"${r.code}"`,
          `"${String(r.name).replace(/"/g, '""')}"`,
          r.appearCount,
          r.highlightCount,
          r.boardRank ?? '',
          `"${String(r.tag || '').replace(/"/g, '""')}"`,
          r.change != null ? r.change.toFixed(2) : ''
        ];
    lines.push([...base, ...r.ranks.map(x => x ?? '')].join(','));
  });
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

if (typeof document !== 'undefined') {
  (() => {
    const $ = id => document.getElementById(id);
    const state = {
      dataset: null,
      view: 'matrix',
      board: 'day',
      topCutoff: 20,
      highlightTop: 10,
      displayLimit: 25,
      days: 0,
      startDate: '',
      endDate: '',
      sortBy: 'appear',
      query: '',
      busy: false
    };

    function loadLocalCache() {
      try {
        const raw = JSON.parse(localStorage.getItem(LOCAL_CACHE_KEY));
        if (raw && Array.isArray(raw.snapshots)) return raw;
      } catch {}
      return {snapshots: [], meta: {}, latest: null};
    }

    function saveLocalCache(cache) {
      try {
        const trimmed = {
          snapshots: (cache.snapshots || []).slice(-MAX_LOCAL_SNAPS),
          meta: cache.meta || {},
          latest: cache.latest || null
        };
        localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(trimmed));
      } catch {}
    }

    function itemUrl(code, board) {
      if (board === 'concept') return `https://q.10jqka.com.cn/gn/detail/code/${code}/`;
      if (board === 'industry') return `https://q.10jqka.com.cn/thshy/detail/code/${code}/`;
      return `https://stockpage.10jqka.com.cn/${code}/`;
    }

    function fmtHeat(rate) {
      const n = Number(rate);
      if (!Number.isFinite(n) || n <= 0) return '—';
      return n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(Math.round(n));
    }

    function parseThsStockList(payload) {
      const list = payload?.data?.stock_list || [];
      return list.slice(0, 50).map((r, i) => ({
        order: Number(r.order) || (i + 1),
        code: String(r.code || '').padStart(6, '0'),
        name: String(r.name || r.code || ''),
        change: r.rise_and_fall != null && r.rise_and_fall !== '' ? Math.round(Number(r.rise_and_fall) * 100) / 100 : null,
        rate: r.rate != null && r.rate !== '' ? Math.round(Number(r.rate) * 10) / 10 : null,
        tag: String(r?.tag?.popularity_tag || '').trim() || null,
        concepts: (r?.tag?.concept_tag || []).map(x => String(x).trim()).filter(Boolean).slice(0, 3)
      })).filter(x => /^\d{6}$/.test(x.code));
    }

    function parseThsPlateList(payload) {
      const list = payload?.data?.plate_list || [];
      return list.slice(0, 50).map((r, i) => ({
        order: Number(r.order) || (i + 1),
        code: String(r.code || '').trim(),
        name: String(r.name || r.code || '').trim(),
        change: r.rise_and_fall != null && r.rise_and_fall !== '' ? Math.round(Number(r.rise_and_fall) * 100) / 100 : null,
        rate: r.rate != null && r.rate !== '' ? Math.round(Number(r.rate) * 10) / 10 : null,
        tag: String(r.tag || '').trim() || null,
        hotTag: String(r.hot_tag || '').trim() || null,
        rankChange: r.hot_rank_chg != null && r.hot_rank_chg !== '' ? Number(r.hot_rank_chg) : null,
        etfName: String(r.etf_name || '').trim() || null,
        etfCode: String(r.etf_product_id || '').trim() || null,
        etfChange: r.etf_rise_and_fall != null && r.etf_rise_and_fall !== '' ? Math.round(Number(r.etf_rise_and_fall) * 100) / 100 : null,
        concepts: []
      })).filter(x => /^\d{6}$/.test(x.code));
    }

    async function fetchThsStockBoard(type, listType = 'normal') {
      try {
        const url = `https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock?stock_type=a&type=${type}&list_type=${listType}`;
        const resp = await fetch(url, {cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000)});
        if (resp.ok) {
          const rows = parseThsStockList(await resp.json());
          if (rows.length) return rows;
        }
      } catch {}
      if (listType === 'normal' && (type === 'hour' || type === 'day')) {
        const resp = await fetch(`https://eq.10jqka.com.cn/open/api/hot_list/v1/hot_stock/a/${type}/data.txt`, {
          cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000)
        });
        if (resp.ok) return parseThsStockList(await resp.json());
      }
      return [];
    }

    async function fetchThsPlateBoard(plateType) {
      try {
        const url = `https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/plate?type=${plateType}`;
        const resp = await fetch(url, {cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000)});
        if (resp.ok) return parseThsPlateList(await resp.json());
      } catch {}
      return [];
    }

    function toRankMap(rows) {
      const m = {};
      for (const r of (rows || [])) if (r?.code && r?.order) m[r.code] = r.order;
      return m;
    }

    async function refreshLive(manual = false) {
      if (state.busy) return;
      state.busy = true;
      $('refreshLive').disabled = true;
      $('notice').textContent = '正在实时同步同花顺（24h / 1h / 飙升 / 概念板块 / 行业板块）…';
      try {
        const [dayRows, hourRows, skyRows, conceptRows, industryRows] = await Promise.all([
          fetchThsStockBoard('day', 'normal'),
          fetchThsStockBoard('hour', 'normal'),
          fetchThsStockBoard('day', 'skyrocket'),
          fetchThsPlateBoard('concept'),
          fetchThsPlateBoard('industry')
        ]);
        if (!(dayRows.length || hourRows.length || skyRows.length || conceptRows.length || industryRows.length)) {
          throw Error('同花顺实时接口暂不可用');
        }
        const now = Date.now();
        const ts = cnIso(now);
        const date = cnDate(now);
        const slot = cnSlot(now);
        const metaUpdates = {};
        for (const list of [dayRows, hourRows, skyRows]) {
          for (const r of list) {
            metaUpdates[r.code] = {
              ...(metaUpdates[r.code] || {}),
              name: r.name,
              change: r.change ?? metaUpdates[r.code]?.change ?? null,
              tag: r.tag || metaUpdates[r.code]?.tag || null,
              concepts: r.concepts?.length ? r.concepts : (metaUpdates[r.code]?.concepts || [])
            };
          }
        }
        for (const [kind, list] of [['concept', conceptRows], ['industry', industryRows]]) {
          for (const r of list) {
            metaUpdates[r.code] = {
              ...(metaUpdates[r.code] || {}),
              name: r.name,
              change: r.change ?? null,
              tag: r.tag || null,
              hotTag: r.hotTag || null,
              etfName: r.etfName || null,
              etfChange: r.etfChange ?? null,
              plateType: kind
            };
          }
        }
        const snap = {
          ts,
          date,
          slot,
          source: 'browser-live',
          day: toRankMap(dayRows),
          hour: toRankMap(hourRows),
          skyrocket: toRankMap(skyRows),
          concept: toRankMap(conceptRows),
          industry: toRankMap(industryRows)
        };
        const latest = {
          day: dayRows,
          hour: hourRows,
          skyrocket: skyRows,
          concept: conceptRows,
          industry: industryRows
        };

        const cache = loadLocalCache();
        const mergedLocal = mergeDatasets({snapshots: cache.snapshots, meta: cache.meta, latest: cache.latest}, [snap], metaUpdates, latest);
        saveLocalCache(mergedLocal);

        state.dataset = mergeDatasets(state.dataset, [snap], metaUpdates, latest);
        render();
        $('notice').textContent = `已实时同步同花顺 5 大榜单（${date} ${slot} · 24h ${dayRows.length} / 1h ${hourRows.length} / 飙升 ${skyRows.length} / 概念 ${conceptRows.length} / 行业 ${industryRows.length}）。`;
      } catch (err) {
        if (manual) {
          $('notice').textContent = `实时刷新失败（${err?.message || '网络异常'}），已保留当前台账。`;
        }
      } finally {
        state.busy = false;
        $('refreshLive').disabled = false;
      }
    }

    function renderMatrix() {
      const plate = isPlateBoard(state.board);
      const res = buildMatrix(state.dataset, state);
      const body = $('matrixBody');
      const empty = $('matrixEmpty');
      body.replaceChildren();
      $('slotMeta').textContent = `${BOARD_LABELS[state.board]} · 展示 ${res.slots.length} 个时段切片 · 命中 ${res.rows.length} / ${res.totalMatched} ${plate ? '个板块' : '只'}`;

      if (!res.slots.length || !res.rows.length) {
        empty.hidden = false;
        return;
      }
      empty.hidden = true;

      const gridTpl = `170px ${res.slots.length * 38}px 1fr`;

      const head = document.createElement('div');
      head.className = 'hot-mhead';
      head.style.gridTemplateColumns = gridTpl;
      const hLeft = document.createElement('div');
      hLeft.textContent = plate ? '排名 / 板块' : '排名 / 标的';
      const hSlots = document.createElement('div');
      hSlots.className = 'hot-m-slots';
      for (const s of res.slots) {
        const sp = document.createElement('span');
        sp.className = 'hot-m-slot-hd';
        sp.title = `${s.date} ${s.slot}`;
        sp.textContent = `${s.date.slice(5)}\n${s.slot}`;
        hSlots.append(sp);
      }
      const hRight = document.createElement('div');
      hRight.className = 'hot-m-stats';
      hRight.innerHTML = `<span class="hot-stat-cnt">上榜</span><span class="hot-stat-extra">${plate ? '周期标签' : '标签'}</span><span class="hot-stat-ths">当前排名</span><span class="hot-stat-chg">最新涨跌</span>`;
      head.append(hLeft, hSlots, hRight);
      body.append(head);

      res.rows.forEach((r, idx) => {
        const row = document.createElement('div');
        row.className = 'hot-mrow';
        row.style.gridTemplateColumns = gridTpl;

        const left = document.createElement('div');
        left.className = 'hot-m-stock';
        const idxEl = document.createElement('span');
        idxEl.className = 'hot-m-idx';
        idxEl.textContent = String(idx + 1);
        const link = document.createElement('a');
        link.className = 'hot-m-name';
        link.href = itemUrl(r.code, state.board);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = r.name;
        const tipParts = [r.code, r.hotTag, r.tag, r.etfName, r.concepts.join('/')].filter(Boolean);
        link.title = tipParts.join(' · ');
        const delta = document.createElement('span');
        if (r.delta == null || r.delta === 0) {
          delta.className = 'hot-m-delta flat';
          delta.textContent = '—';
        } else if (r.delta > 0) {
          delta.className = 'hot-m-delta up';
          delta.textContent = `↑${r.delta}`;
        } else {
          delta.className = 'hot-m-delta down';
          delta.textContent = `↓${Math.abs(r.delta)}`;
        }
        left.append(idxEl, link, delta);

        const cells = document.createElement('div');
        cells.className = 'hot-m-slots';
        r.ranks.forEach((rk, i) => {
          const cell = document.createElement('span');
          const slot = res.slots[i];
          if (rk == null) {
            cell.className = 'hot-cell miss';
            cell.textContent = '·';
          } else {
            cell.className = 'hot-cell ' + (rk <= 3 ? 'top3' : rk <= state.highlightTop ? 'top10' : rk <= state.topCutoff ? 'in-cut' : 'low');
            cell.textContent = String(rk);
            cell.title = `${slot.date} ${slot.slot} · ${BOARD_LABELS[state.board]} #${rk}`;
          }
          cells.append(cell);
        });

        const stats = document.createElement('div');
        stats.className = 'hot-m-stats';
        const cntEl = document.createElement('span');
        cntEl.className = 'hot-stat-cnt';
        cntEl.textContent = `上榜${r.appearCount}`;
        cntEl.title = `前${state.topCutoff}上榜 ${r.appearCount} 次 · 前${state.highlightTop}高光 ${r.highlightCount} 次`;
        const extraEl = document.createElement('span');
        extraEl.className = 'hot-stat-extra';
        extraEl.textContent = plate ? (r.hotTag || r.tag || '—') : (r.tag || '—');
        const thsEl = document.createElement('span');
        thsEl.className = 'hot-stat-ths';
        thsEl.textContent = r.boardRank != null ? `同花顺#${r.boardRank}` : '同花顺—';
        const chgEl = document.createElement('span');
        const chgVal = r.change;
        chgEl.className = 'hot-stat-chg ' + (chgVal == null ? 'flat' : chgVal > 0 ? 'up' : chgVal < 0 ? 'down' : 'flat');
        chgEl.textContent = chgVal != null ? `${chgVal > 0 ? '+' : ''}${chgVal.toFixed(2)}%` : '—';
        stats.append(cntEl, extraEl, thsEl, chgEl);

        row.append(left, cells, stats);
        body.append(row);
      });
    }

    function renderLatest() {
      const plate = isPlateBoard(state.board);
      const thead = $('latestHead');
      const tbody = $('latestBody');
      thead.innerHTML = plate
        ? '<tr><th>排名</th><th>板块 / 代码</th><th>最新涨跌</th><th>热度值</th><th>上榜周期</th><th>涨停家数</th><th>对应 ETF</th></tr>'
        : '<tr><th>排名</th><th>标的 / 代码</th><th>最新涨跌</th><th>热度值</th><th>上榜标签</th><th>核心题材</th><th>同花顺跨榜（24h / 1h / 飙升）</th></tr>';
      tbody.replaceChildren();

      const latest = state.dataset?.latest || emptyLatest();
      const list = latest[state.board] || [];
      const q = state.query.trim().toLowerCase();
      const mapD = new Map((latest.day || []).map(x => [x.code, x.order]));
      const mapH = new Map((latest.hour || []).map(x => [x.code, x.order]));
      const mapS = new Map((latest.skyrocket || []).map(x => [x.code, x.order]));

      const filtered = list.filter(r => {
        if (!q) return true;
        const hay = `${r.code} ${r.name || ''} ${r.tag || ''} ${r.hotTag || ''} ${r.etfName || ''} ${(r.concepts || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
      $('slotMeta').textContent = `${BOARD_LABELS[state.board]} · 最新实时 Top ${filtered.length}`;

      if (!filtered.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 7;
        td.className = 'hot-empty';
        td.textContent = '暂无匹配结果。';
        tr.append(td);
        tbody.append(tr);
        return;
      }

      for (const r of filtered) {
        const tr = document.createElement('tr');

        const tdRk = document.createElement('td');
        const pill = document.createElement('span');
        pill.className = 'hot-rk-pill ' + (r.order <= 3 ? 'top3' : r.order <= 10 ? 'top10' : '');
        pill.textContent = `#${r.order}`;
        tdRk.append(pill);

        const tdName = document.createElement('td');
        const a = document.createElement('a');
        a.className = 'hot-m-name';
        a.href = itemUrl(r.code, state.board);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = r.name || r.code;
        const sm = document.createElement('small');
        sm.style.cssText = 'display:block;color:#748f9b;font:11px monospace;margin-top:2px';
        sm.textContent = r.code;
        tdName.append(a, sm);

        const tdChg = document.createElement('td');
        const chg = r.change != null ? Number(r.change) : null;
        tdChg.className = 'hot-stat-chg ' + (chg == null ? 'flat' : chg > 0 ? 'up' : chg < 0 ? 'down' : 'flat');
        tdChg.style.textAlign = 'left';
        tdChg.textContent = chg != null ? `${chg > 0 ? '+' : ''}${chg.toFixed(2)}%` : '—';

        const tdHeat = document.createElement('td');
        tdHeat.style.fontFamily = 'monospace';
        tdHeat.textContent = fmtHeat(r.rate);

        if (plate) {
          const tdHot = document.createElement('td');
          if (r.hotTag) {
            const sp = document.createElement('span');
            sp.className = 'hot-hottag-badge';
            sp.textContent = r.hotTag;
            tdHot.append(sp);
          } else {
            tdHot.textContent = '—';
          }

          const tdTag = document.createElement('td');
          if (r.tag) {
            const sp = document.createElement('span');
            sp.className = 'hot-tag-badge';
            sp.textContent = r.tag;
            tdTag.append(sp);
          } else {
            tdTag.textContent = '—';
          }

          const tdEtf = document.createElement('td');
          if (r.etfName) {
            const sp = document.createElement('span');
            sp.className = 'hot-etf-pill';
            sp.textContent = r.etfName + ' ';
            if (r.etfChange != null) {
              const ec = Number(r.etfChange);
              const b = document.createElement('b');
              b.className = ec > 0 ? 'up' : ec < 0 ? 'down' : '';
              b.textContent = `${ec > 0 ? '+' : ''}${ec.toFixed(2)}%`;
              sp.append(b);
            }
            tdEtf.append(sp);
          } else {
            tdEtf.textContent = '—';
          }

          tr.append(tdRk, tdName, tdChg, tdHeat, tdHot, tdTag, tdEtf);
        } else {
          const tdTag = document.createElement('td');
          if (r.tag) {
            const sp = document.createElement('span');
            sp.className = 'hot-tag-badge';
            sp.textContent = r.tag;
            tdTag.append(sp);
          } else {
            tdTag.textContent = '—';
          }

          const tdCon = document.createElement('td');
          if (r.concepts?.length) {
            for (const c of r.concepts) {
              const sp = document.createElement('span');
              sp.className = 'hot-concept';
              sp.textContent = c;
              tdCon.append(sp);
            }
          } else {
            tdCon.textContent = '—';
          }

          const tdCross = document.createElement('td');
          tdCross.className = 'hot-cross';
          tdCross.textContent = [
            `24h:${mapD.has(r.code) ? '#' + mapD.get(r.code) : '—'}`,
            `1h:${mapH.has(r.code) ? '#' + mapH.get(r.code) : '—'}`,
            `飙升:${mapS.has(r.code) ? '#' + mapS.get(r.code) : '—'}`
          ].join(' · ');

          tr.append(tdRk, tdName, tdChg, tdHeat, tdTag, tdCon, tdCross);
        }
        tbody.append(tr);
      }
    }

    function render() {
      if (!state.dataset) return;
      $('date').textContent = state.dataset.asOf || '—';
      const updated = state.dataset.updatedAt ? new Date(state.dataset.updatedAt).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false}) : '—';
      $('stamp').textContent = `更新于 ${updated} · 共 ${state.dataset.snapshots.length} 个切片`;

      const isMatrix = state.view === 'matrix';
      $('matrixPanel').hidden = !isMatrix;
      $('matrixControls').hidden = !isMatrix;
      $('latestPanel').hidden = isMatrix;

      if (isMatrix) renderMatrix();
      else renderLatest();
    }

    function bindEvents() {
      document.querySelectorAll('[data-view]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.view = btn.dataset.view;
          document.querySelectorAll('[data-view]').forEach(b => {
            const act = b.dataset.view === state.view;
            b.classList.toggle('active', act);
            b.setAttribute('aria-selected', String(act));
          });
          render();
        });
      });

      document.querySelectorAll('[data-board]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.board = btn.dataset.board;
          document.querySelectorAll('[data-board]').forEach(b => {
            const act = b.dataset.board === state.board;
            b.classList.toggle('active', act);
            b.setAttribute('aria-selected', String(act));
          });
          render();
        });
      });

      document.querySelectorAll('[data-days]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.days = Number(btn.dataset.days) || 0;
          state.startDate = '';
          state.endDate = '';
          $('dateStart').value = '';
          $('dateEnd').value = '';
          document.querySelectorAll('[data-days]').forEach(b => b.classList.toggle('active', Number(b.dataset.days) === state.days));
          render();
        });
      });

      document.querySelectorAll('[data-sort]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.sortBy = btn.dataset.sort;
          document.querySelectorAll('[data-sort]').forEach(b => b.classList.toggle('active', b.dataset.sort === state.sortBy));
          render();
        });
      });

      $('topCutoff').addEventListener('input', e => {
        state.topCutoff = Math.max(1, Math.min(50, Number(e.target.value) || 20));
        $('cutoffAll').classList.toggle('active', state.topCutoff >= 50);
        render();
      });
      $('cutoffAll').addEventListener('click', () => {
        state.topCutoff = 50;
        $('topCutoff').value = '50';
        $('cutoffAll').classList.add('active');
        render();
      });

      $('highlightTop').addEventListener('input', e => {
        state.highlightTop = Math.max(1, Math.min(50, Number(e.target.value) || 10));
        render();
      });
      $('displayLimit').addEventListener('input', e => {
        state.displayLimit = Math.max(0, Number(e.target.value) || 25);
        $('limitAll').classList.remove('active');
        render();
      });
      $('limitAll').addEventListener('click', () => {
        state.displayLimit = 0;
        $('limitAll').classList.add('active');
        render();
      });

      $('applyDates').addEventListener('click', () => {
        state.startDate = $('dateStart').value || '';
        state.endDate = $('dateEnd').value || '';
        if (state.startDate || state.endDate) {
          document.querySelectorAll('[data-days]').forEach(b => b.classList.remove('active'));
        }
        render();
      });
      $('resetFilters').addEventListener('click', () => {
        state.topCutoff = 20;
        state.highlightTop = 10;
        state.displayLimit = 25;
        state.days = 0;
        state.startDate = '';
        state.endDate = '';
        state.sortBy = 'appear';
        state.query = '';
        $('topCutoff').value = '20';
        $('highlightTop').value = '10';
        $('displayLimit').value = '25';
        $('dateStart').value = '';
        $('dateEnd').value = '';
        $('searchQuery').value = '';
        $('cutoffAll').classList.remove('active');
        $('limitAll').classList.remove('active');
        document.querySelectorAll('[data-days]').forEach(b => b.classList.toggle('active', Number(b.dataset.days) === 0));
        document.querySelectorAll('[data-sort]').forEach(b => b.classList.toggle('active', b.dataset.sort === 'appear'));
        render();
      });

      $('searchQuery').addEventListener('input', e => {
        state.query = e.target.value || '';
        render();
      });
      $('refreshLive').addEventListener('click', () => refreshLive(true));
      $('exportCsv').addEventListener('click', () => {
        if (!state.dataset) return;
        const csv = toCsv(buildMatrix(state.dataset, state), state.board);
        const blob = new Blob([csv], {type: 'text/csv;charset=utf-8'});
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ths-hot-${state.board}-${state.dataset.asOf || 'latest'}.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }

    async function init() {
      bindEvents();
      try {
        const resp = await fetch(new URL('data/hot-boards.json', location.href), {cache: 'no-store', credentials: 'omit'});
        if (!resp.ok) throw Error('读取人气台账失败');
        const published = await resp.json();
        const local = loadLocalCache();
        state.dataset = mergeDatasets(published, local.snapshots, local.meta, local.latest);
        $('screen').hidden = false;
        render();
        $('notice').textContent = `已加载同花顺人气与板块台账（${state.dataset.snapshots.length} 个时段切片 · 最新 ${state.dataset.asOf}）。`;

        const lastTs = Date.parse(state.dataset.updatedAt || '');
        if (!Number.isFinite(lastTs) || (Date.now() - lastTs) > 15 * 60 * 1000) {
          refreshLive(false);
        }
      } catch (err) {
        $('notice').textContent = `暂无法读取本地台账（${err?.message || '网络异常'}），正在直连同花顺实时接口…`;
        state.dataset = {version: 2, asOf: '', updatedAt: '', boards: [...BOARD_KEYS], meta: {}, latest: emptyLatest(), snapshots: []};
        $('screen').hidden = false;
        refreshLive(true);
      }
    }

    init();
  })();
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    BOARD_KEYS,
    BOARD_LABELS,
    isPlateBoard,
    mergeDatasets,
    filterSnapshots,
    buildMatrix,
    toCsv
  };
}
