"""Build the public leaders page without depending on the private strategy job."""
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import json
import os
from pathlib import Path
import re
from statistics import fmean

from leader_sources import (CN, THS, daily, institutions, limit_pool, main_flow,
                            popularity, require)

OUTPUT = Path(__file__).resolve().parents[1] / 'data' / 'leaders.json'


def eligible(code, name):
    return bool(re.fullmatch(r'(?:60[0135]|00[0123])\d{3}', code) and name and
                not re.search('ST|退|^N|^C', name.upper().replace(' ', '')))


def sectors(pools):
    """Rank across the whole pool before intersecting with the popularity list."""
    hits, groups = defaultdict(list), defaultdict(set)
    activity = Counter()
    use_themes = any(source == THS for _, source in pools.values())
    for i, (day, (records, source)) in enumerate(sorted(pools.items())):
        for code, name, reason in records:
            if not eligible(code, name):
                continue
            hits[code].append(day)
            if use_themes and source != THS:
                continue  # Industry classifications and news tags are not interchangeable.
            for tag in {s.strip() for s in re.split('[+＋]', reason)}:
                if tag in {'', '-', '--', '其他', '其它', '未知', '央企', '国企改革', '地方国企',
                           '国企', '股权转让', '昨日涨停', '超跌反弹', '公告', '次新股'}:
                    continue
                groups[tag].add(code)
                if i >= len(pools) - 5:
                    activity[tag] += 1

    leaders = defaultdict(list)
    themes = []
    for tag in sorted(activity, key=lambda t: (-activity[t], t)):
        members = groups[tag]
        if len(members) < 3 or activity[tag] < 3:
            continue
        ordered = sorted(members, key=lambda c: (-len(hits[c]), -int(hits[c][-1].replace('-', '')), c))
        themes.append(dict(name=tag, count=activity[tag], size=len(members)))
        for rank, code in enumerate(ordered[:2], 1):
            leaders[code].append(dict(**themes[-1], rank=rank))
        if len(themes) == 8:
            break
    return hits, leaders, themes, '题材' if use_themes else '行业'


def technicals(closes, low, bars=None):
    now = {n: fmean(closes[-n:]) for n in (5, 10, 20)}
    prev = {n: fmean(closes[-n-1:-1]) for n in now}
    trend = now[5] > now[10] > now[20] and all(now[n] > prev[n] for n in now)
    signals = []
    for n in (5, 10):
        line = now[n]
        if closes[-1] < line:
            continue
        if low <= line * 1.01:
            kind = '回踩' if closes[-2] >= prev[n] else '收复'
        elif closes[-2] >= prev[n] and closes[-1] <= line * 1.03:
            kind = '站稳'
        else:
            continue
        signals.append(dict(ma=n, kind=kind, gap=round(100 * (closes[-1] / line - 1), 2)))
    recent_high = round(max(b[3] for b in bars[-20:]), 3) if bars else round(max(closes[-20:]), 3)
    stabilize_low = None
    stabilize_date = None
    if bars:
        total = len(bars)
        for idx in range(total - 1, max(-1, total - 6), -1):
            day, op, close, _, bar_low, _ = bars[idx]
            ma10 = fmean(b[2] for b in bars[max(0, idx - 9):idx + 1])
            if close > op and close >= ma10 and bar_low < closes[-1]:
                stabilize_low = round(bar_low, 3)
                stabilize_date = day
                break
    gain10d = round((closes[-1] / closes[-11] - 1) * 100, 2) if len(closes) >= 11 and closes[-11] > 0 else None
    gain20d = round((closes[-1] / closes[-21] - 1) * 100, 2) if len(closes) >= 21 and closes[-21] > 0 else None
    return dict(price=closes[-1], low=low, trend=trend, signals=signals,
                averages=[round(v, 3) for v in now.values()],
                change=round((closes[-1] / closes[-2] - 1) * 100, 2),
                recentHigh=recent_high, stabilizeLow=stabilize_low, stabilizeDate=stabilize_date,
                gain10d=gain10d, gain20d=gain20d)


def get_pool(day, current):
    # Only reuse completed sessions. The most recent pool may still change.
    folder = os.getenv('LEADER_POOL_CACHE')
    if not folder or day == current:
        return limit_pool(day)
    path = Path(folder) / (day + '.json')
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
            if data['day'] == day and data['rows'] and data['source'] == THS:
                return data['rows'], THS
        except (ValueError, KeyError, OSError, TypeError):
            pass
    rows, source = limit_pool(day)
    if source == THS:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(dict(day=day, rows=rows, source=source)), encoding='utf-8')
    return rows, source


def build(now):
    dates, calendar = daily(today=now.date())
    days = dates[-5:]
    hot, ranking = popularity()
    with ThreadPoolExecutor(max_workers=4) as workers:
        pools = dict(zip(dates[1:], workers.map(lambda day: get_pool(day, dates[-1]), dates[1:])))
    if os.getenv('LEADER_POOL_CACHE'):
        for file in Path(os.environ['LEADER_POOL_CACHE']).glob('????-??-??.json'):
            if file.stem < dates[1] and re.fullmatch(r'\d{4}-\d{2}-\d{2}', file.stem):
                file.unlink()
    hits, leaders, themes, group_type = sectors(pools)
    sources = dict(Counter(source for _, source in pools.values()))
    notes = []
    if len(sources) > 1:
        notes.append('部分日期仅有行业数据，已计入涨停次数，未混入题材统计。')
    require(themes, '题材或行业信息不足，无法核验龙头')
    try:
        buys, board = institutions(days)
    except ValueError:
        buys, board = {}, None
        notes.append('龙虎榜暂不可用，仅凭完整的五日资金数据入选。')

    def inspect(pair):
        rank, code = pair
        row = dict(rank=rank, code=code, hits=hits.get(code, []), leaders=leaders.get(code, []),
                   institution=buys.get(code), flow=None, flowSource=None)
        if not eligible(code, 'A'):
            return dict(row, excluded=True)
        try:
            (name, bars), source = daily(code, dates, after_close=now.time() >= dt.time(15, 5))
        except ValueError:
            return dict(row, missing=True)
        if not eligible(code, name):
            return dict(row, name=name, excluded=True)
        closes = [b[2] for b in bars]
        low = bars[-1][4]
        row.update(name=name, source=source, **technicals(closes, low, bars))
        row['sealed'] = dates[-1] in row['hits']
        if len(row['hits']) >= 2:
            try:
                row['flow'], row['flowSource'] = main_flow(code, days)
            except ValueError:
                pass
        return row

    with ThreadPoolExecutor(max_workers=4) as workers:
        rows = list(workers.map(inspect, hot))
    missing = sum(bool(r.get('missing')) for r in rows)
    require(any('price' in r for r in rows), '无有效日线')
    if missing:
        notes.append(f'{missing} 只缺少连续日线或停牌，已排除。')
    unknown = [r for r in rows if r.get('trend') and r['signals'] and r['leaders']
               and len(r['hits']) >= 2 and r['flow'] is None and not r['institution']]
    if unknown:
        notes.append(f'{len(unknown)} 只形态达标但资金证据不足，未入选。')
    history = []
    for day, (pool, _) in pools.items():
        codes = {code for code, name, _ in pool if eligible(code, name)}
        previous = history[-1]['codes'] if history else set()
        history.append(dict(day=day, codes=codes, count=len(codes), repeat=len(codes & previous)))
    return dict(asOf=days[-1], generated=now.isoformat(timespec='minutes'),
                intraday=now.date().isoformat() == days[-1] and now.time() < dt.time(15, 5),
                calendar=calendar, ranking=ranking, pools=sources, board=board, groupType=group_type,
                themes=themes[:8], notes=notes, rows=rows,
                history=[dict(day=h['day'], count=h['count'], repeat=h['repeat']) for h in history[-10:]])


def publish(result, path=OUTPUT):
    if path.exists():
        previous = json.loads(path.read_text(encoding='utf-8'))
        require(result['asOf'] >= previous['asOf'], '拒绝覆盖较新的快照')
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(path)


if __name__ == '__main__':
    snapshot = build(dt.datetime.now(CN))
    publish(snapshot)
    print(snapshot['asOf'], snapshot['pools'], snapshot['ranking'], snapshot['board'], snapshot['notes'])
