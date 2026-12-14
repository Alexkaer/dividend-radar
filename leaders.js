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
      row.excluded ? '范围外' : row.missing ? '日线不足' : row.sealed ? '当日涨停' : '',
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

if (typeof module !== 'undefined') module.exports = {screenLeaders};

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

  function card(r) {
    const direction = r.change > 0 ? 'up' : r.change < 0 ? 'down' : '';
    const link = 'https://quote.eastmoney.com/' + (r.code.startsWith('6') ? 'sh' : 'sz') + r.code + '.html';
    return `<article class="pick">
      <div class="heading">
        <div><a href="${esc(link)}" target="_blank" rel="noopener">${esc(r.name)} ↗</a> <small>${esc(r.code)}</small></div>
        <div class="price">${r.price.toFixed(2)} <span class="${direction}">${r.change > 0 ? '+' : ''}${r.change.toFixed(2)}%</span></div>
      </div>
      <div class="tags"><strong>人气 #${r.rank}</strong><strong>20 日 ${r.hits.length} 次涨停</strong>
        ${r.leaders.map(t => `<span>${esc(t.name)} · 第 ${t.rank}</span>`).join('')}</div>
      <div class="signals">${r.signals.map(s => `<b>${s.kind} MA${s.ma} <small>+${s.gap.toFixed(2)}%</small></b>`).join('')}</div>
      <div class="ma">${r.averages.map((v, i) => `<span>MA${[5,10,20][i]} <b>${v.toFixed(3)}</b></span>`).join('')}</div>
      <div class="capital">
        <div>5 日主力净流入<b class="${r.main ? 'pass' : ''}">${amount(r.flow)}</b><small>${esc(r.flowSource || '来源缺失')}</small></div>
        <div>龙虎榜机构净买入<b class="${r.board ? 'pass' : ''}">${r.board ? amount(r.institution.net) : data.board ? '未见正额' : '待核验'}</b>
          <small>${esc(data.board || '来源缺失')} ${r.board ? esc(md(r.institution.date)) : ''}</small></div>
      </div>
      <details><summary>核对涨停日期与信号</summary>
        <p>${esc(r.source)}日线 · 最低 ${r.low.toFixed(2)} · 三条均线均上行。百分比为价格高于均线的幅度。</p>
        <p>涨停日　${esc(r.hits.map(md).join('、'))}</p>
        ${r.leaders.map(t => `<p>${esc(t.name)}　近 5 日 ${t.count} 家次涨停，20 日 ${t.size} 只涨停股参与排名。</p>`).join('')}
      </details>
    </article>`;
  }

  function render() {
    if (!data) return;
    const options = Object.fromEntries(Array.from(new FormData($('filters')),
      ([key, value]) => [key, key === 'mode' ? value : Number(value)]));
    const {counts, selected, checks} = screenLeaders(data.rows, options);
    $('stages').innerHTML = stages.map((s, i) => `<span>${s} <b>${counts[i]}</b></span>`).join('');
    $('count').textContent = selected.length + ' 只入选';
    $('cards').innerHTML = selected.map(card).join('') ||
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
  $('reset').onclick = () => { $('filters').reset(); render(); };
  load();
}

if (typeof document !== 'undefined') init();
