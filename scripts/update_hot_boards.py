"""Record hourly/daily THS (1h, 24h, skyrocket) and Eastmoney popularity boards into data/hot-boards.json."""
import datetime as dt
import json
from pathlib import Path
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen

CN = dt.timezone(dt.timedelta(hours=8))
ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'data' / 'hot-boards.json'
HOT_HISTORY = ROOT / 'data' / 'hot-history.json'
MAX_SNAPSHOTS = 240  # ~14 trading days of hourly/daily snapshots
TOP_LIMIT = 50


def fetch_json(url, params=None, body=None, timeout=10):
    if params:
        url += '?' + urlencode(params)
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://eq.10jqka.com.cn/',
        'Accept-Encoding': 'identity',
    }
    if body is not None:
        headers['Content-Type'] = 'application/json'
    req = Request(url, json.dumps(body).encode('utf-8') if body is not None else None, headers)
    with urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def parse_ths_list(payload, limit=TOP_LIMIT):
    items = ((payload or {}).get('data') or {}).get('stock_list') or []
    out = []
    seen = set()
    for idx, row in enumerate(items, 1):
        code = str(row.get('code') or '').zfill(6)
        if not re.fullmatch(r'\d{6}', code) or code in seen:
            continue
        seen.add(code)
        try:
            order = int(row.get('order') or idx)
        except (TypeError, ValueError):
            order = idx
        try:
            rate = round(float(row.get('rate')), 1) if row.get('rate') not in (None, '') else None
        except (TypeError, ValueError):
            rate = None
        try:
            chg = round(float(row.get('rise_and_fall')), 2) if row.get('rise_and_fall') not in (None, '') else None
        except (TypeError, ValueError):
            chg = None
        tag_obj = row.get('tag') or {}
        ptag = str(tag_obj.get('popularity_tag') or '').strip()
        concepts = [str(c).strip() for c in (tag_obj.get('concept_tag') or []) if str(c).strip()][:3]
        out.append(dict(
            order=order,
            code=code,
            name=str(row.get('name') or code).strip(),
            change=chg,
            rate=rate,
            tag=ptag or None,
            concepts=concepts,
        ))
        if len(out) >= limit:
            break
    out.sort(key=lambda x: x['order'])
    return out


def fetch_ths_board(board_type='hour', list_type='normal', limit=TOP_LIMIT):
    """Fetch THS hot board via dq.10jqka.com.cn with eq.10jqka.com.cn fallback for normal boards."""
    try:
        data = fetch_json(
            'https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock',
            params=dict(stock_type='a', type=board_type, list_type=list_type),
        )
        rows = parse_ths_list(data, limit=limit)
        if rows:
            return rows
    except Exception:
        pass
    if list_type == 'normal' and board_type in ('hour', 'day'):
        data = fetch_json(f'https://eq.10jqka.com.cn/open/api/hot_list/v1/hot_stock/a/{board_type}/data.txt')
        return parse_ths_list(data, limit=limit)
    return []


def fetch_eastmoney_board(limit=TOP_LIMIT):
    """Fetch Eastmoney popularity Top-N list (returns code + rank; names enriched via meta/quotes)."""
    try:
        payload = fetch_json(
            'https://emappdata.eastmoney.com/stockrank/getAllCurrentList',
            body=dict(
                appId='appId01',
                globalId='786e4c21-70dc-435a-93bb-38',
                marketType='',
                pageNo=1,
                pageSize=limit,
            ),
        )
    except Exception:
        return []
    out = []
    seen = set()
    for row in (payload or {}).get('data') or []:
        sc = str(row.get('sc') or '')
        code = sc[-6:]
        if not re.fullmatch(r'\d{6}', code) or code in seen:
            continue
        seen.add(code)
        try:
            rk = int(row.get('rk'))
        except (TypeError, ValueError):
            continue
        out.append(dict(
            order=rk,
            code=code,
            name=None,
            change=None,
            rate=None,
            hisRankChange=row.get('hisRc'),
            tag=None,
            concepts=[],
        ))
        if len(out) >= limit:
            break
    out.sort(key=lambda x: x['order'])
    return out


def fetch_tencent_quotes(codes):
    """Batch fetch stock names and latest change% from qt.gtimg.cn for codes missing metadata."""
    codes = sorted({c for c in codes if re.fullmatch(r'\d{6}', c)})
    if not codes:
        return {}
    out = {}
    for start in range(0, len(codes), 60):
        batch = codes[start:start + 60]
        syms = [('sh' if c.startswith('6') else 'bj' if c.startswith(('4', '8', '92')) else 'sz') + c for c in batch]
        url = 'https://qt.gtimg.cn/q=' + ','.join(syms)
        req = Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity'})
        try:
            with urlopen(req, timeout=8) as resp:
                text = resp.read().decode('gb18030', errors='ignore')
        except Exception:
            continue
        for line in text.strip().splitlines():
            parts = line.split('~')
            if len(parts) <= 32:
                continue
            code = parts[2].strip()
            name = parts[1].strip()
            try:
                chg = round(float(parts[32]), 2)
            except (TypeError, ValueError):
                chg = None
            try:
                px = round(float(parts[3]), 2)
            except (TypeError, ValueError):
                px = None
            if re.fullmatch(r'\d{6}', code) and name:
                out[code] = dict(name=name, change=chg, price=px)
    return out


def to_rank_map(rows, limit=TOP_LIMIT):
    return {r['code']: int(r['order']) for r in (rows or [])[:limit] if r.get('code') and r.get('order')}


def seed_from_hot_history(existing, hot_history_path=HOT_HISTORY):
    """Backfill daily 24h snapshots from data/hot-history.json when snapshots are absent for those dates."""
    if not hot_history_path.exists():
        return existing
    try:
        hh = json.loads(hot_history_path.read_text(encoding='utf-8'))
    except Exception:
        return existing
    snaps = list(existing.get('snapshots') or [])
    existing_dates = {s.get('date') for s in snaps if s.get('date')}
    for entry in (hh.get('days') or []):
        d = entry.get('date')
        ranks = entry.get('ranks') or {}
        if not d or not ranks or d in existing_dates:
            continue
        snaps.append(dict(
            ts=f'{d}T15:05:00+08:00',
            date=d,
            slot='15:05',
            source='daily-backfill',
            hour={},
            day={str(c).zfill(6): int(rk) for c, rk in ranks.items() if int(rk) <= TOP_LIMIT},
            skyrocket={},
            eastmoney={},
        ))
    snaps.sort(key=lambda s: s.get('ts', ''))
    existing['snapshots'] = snaps
    return existing


def merge_snapshot(existing, snapshot, latest, meta_updates, now_iso):
    """Insert or update snapshot by slot (same date+hour replaces in-place; distinct hours append)."""
    data = dict(existing or {})
    meta = dict(data.get('meta') or {})
    for code, info in (meta_updates or {}).items():
        prev = dict(meta.get(code) or {})
        for k, v in info.items():
            if v not in (None, '', []):
                prev[k] = v
        meta[code] = prev

    snaps = list(data.get('snapshots') or [])
    # Deduplicate same date + hour slot (e.g. two runs at 15:05 and 15:12 share 15:xx slot -> keep latest)
    slot_key = (snapshot['date'], snapshot['slot'][:2])
    replaced = False
    for idx, s in enumerate(snaps):
        if (s.get('date'), str(s.get('slot') or '')[:2]) == slot_key and s.get('source') != 'daily-backfill':
            snaps[idx] = snapshot
            replaced = True
            break
    if not replaced:
        snaps.append(snapshot)
    snaps.sort(key=lambda s: s.get('ts', ''))
    if len(snaps) > MAX_SNAPSHOTS:
        snaps = snaps[-MAX_SNAPSHOTS:]

    # Prune meta to codes still referenced in snapshots or latest
    referenced = set()
    for s in snaps:
        for b in ('hour', 'day', 'skyrocket', 'eastmoney'):
            referenced.update((s.get(b) or {}).keys())
    for b in ('hour', 'day', 'skyrocket', 'eastmoney'):
        for r in (latest.get(b) or []):
            referenced.add(r['code'])
    meta = {c: v for c, v in meta.items() if c in referenced}

    return dict(
        version=1,
        asOf=snapshot['date'],
        updatedAt=now_iso,
        snapshotCount=len(snaps),
        boards=['hour', 'day', 'skyrocket', 'eastmoney'],
        meta=meta,
        latest=latest,
        snapshots=snaps,
    )


def update_boards(output_path=OUTPUT, hot_history_path=HOT_HISTORY, now=None):
    now = now or dt.datetime.now(CN)
    now_iso = now.isoformat(timespec='seconds')
    today = now.date().isoformat()
    slot = now.strftime('%H:%M')

    existing = {}
    if output_path.exists():
        try:
            existing = json.loads(output_path.read_text(encoding='utf-8'))
        except Exception:
            existing = {}

    existing = seed_from_hot_history(existing, hot_history_path)

    hour_rows = fetch_ths_board('hour', 'normal', TOP_LIMIT)
    day_rows = fetch_ths_board('day', 'normal', TOP_LIMIT)
    sky_rows = fetch_ths_board('day', 'skyrocket', TOP_LIMIT)
    em_rows = fetch_eastmoney_board(TOP_LIMIT)

    if not (hour_rows or day_rows or sky_rows):
        raise RuntimeError('THS hot boards unavailable; preserving previous data/hot-boards.json')

    meta_updates = {}
    for rows in (day_rows, hour_rows, sky_rows):
        for r in rows:
            meta_updates.setdefault(r['code'], {}).update(
                name=r['name'],
                change=r['change'],
                tag=r.get('tag'),
                concepts=r.get('concepts') or [],
            )

    # Enrich Eastmoney-only codes & any historical codes missing names/changes via Tencent batch quote
    existing_meta = existing.get('meta') or {}
    need_quotes = set()
    for r in em_rows:
        if r['code'] not in meta_updates or meta_updates[r['code']].get('change') is None:
            need_quotes.add(r['code'])
    for s in existing.get('snapshots') or []:
        for c in (s.get('day') or {}):
            if c not in meta_updates and not (existing_meta.get(c) or {}).get('name'):
                need_quotes.add(c)

    if need_quotes:
        quotes = fetch_tencent_quotes(need_quotes)
        for code, q in quotes.items():
            entry = meta_updates.setdefault(code, {})
            if not entry.get('name'):
                entry['name'] = q['name']
            if entry.get('change') is None:
                entry['change'] = q['change']
            if q.get('price') is not None:
                entry['price'] = q['price']

    for r in em_rows:
        info = meta_updates.get(r['code']) or existing_meta.get(r['code']) or {}
        if not r.get('name'):
            r['name'] = info.get('name') or r['code']
        if r.get('change') is None:
            r['change'] = info.get('change')
        if not r.get('tag'):
            r['tag'] = info.get('tag')
        if not r.get('concepts'):
            r['concepts'] = info.get('concepts') or []

    latest = dict(
        hour=hour_rows,
        day=day_rows,
        skyrocket=sky_rows,
        eastmoney=em_rows,
    )
    snapshot = dict(
        ts=now_iso,
        date=today,
        slot=slot,
        source='live',
        hour=to_rank_map(hour_rows),
        day=to_rank_map(day_rows),
        skyrocket=to_rank_map(sky_rows),
        eastmoney=to_rank_map(em_rows),
    )

    payload = merge_snapshot(existing, snapshot, latest, meta_updates, now_iso)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = output_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(output_path)

    # Also keep data/hot-history.json synchronized with today's 24h day board
    if day_rows and hot_history_path.exists():
        try:
            hh = json.loads(hot_history_path.read_text(encoding='utf-8'))
            days = [d for d in (hh.get('days') or []) if d.get('date') != today]
            days.append(dict(date=today, ranks=to_rank_map(day_rows)))
            days.sort(key=lambda x: x['date'])
            days = days[-15:]
            hh['asOf'] = days[-1]['date']
            hh['updatedAt'] = now_iso
            hh['days'] = days
            htmp = hot_history_path.with_suffix('.tmp')
            htmp.write_text(json.dumps(hh, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            htmp.replace(hot_history_path)
        except Exception:
            pass

    return payload


if __name__ == '__main__':
    res = update_boards()
    print(f"Hot boards updated: asOf={res['asOf']}, snapshots={res['snapshotCount']}, "
          f"hour={len(res['latest']['hour'])}, day={len(res['latest']['day'])}, "
          f"skyrocket={len(res['latest']['skyrocket'])}, eastmoney={len(res['latest']['eastmoney'])}")
