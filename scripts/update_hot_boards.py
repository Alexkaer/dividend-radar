"""Record hourly/daily THS hot stock (1h, 24h, skyrocket) and plate (concept, industry) boards into data/hot-boards.json."""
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
BOARDS = ('day', 'hour', 'skyrocket', 'concept', 'industry')


def fetch_json(url, params=None, timeout=10):
    if params:
        url += '?' + urlencode(params)
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://eq.10jqka.com.cn/',
        'Accept-Encoding': 'identity',
    }
    req = Request(url, headers=headers)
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


def parse_ths_plate_list(payload, limit=TOP_LIMIT):
    items = ((payload or {}).get('data') or {}).get('plate_list') or []
    out = []
    seen = set()
    for idx, row in enumerate(items, 1):
        code = str(row.get('code') or '').strip()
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
        try:
            etf_chg = round(float(row.get('etf_rise_and_fall')), 2) if row.get('etf_rise_and_fall') not in (None, '') else None
        except (TypeError, ValueError):
            etf_chg = None
        try:
            rank_chg = int(row.get('hot_rank_chg')) if row.get('hot_rank_chg') not in (None, '') else None
        except (TypeError, ValueError):
            rank_chg = None
        tag = str(row.get('tag') or '').strip() or None
        hot_tag = str(row.get('hot_tag') or '').strip() or None
        etf_name = str(row.get('etf_name') or '').strip() or None
        etf_code = str(row.get('etf_product_id') or '').strip() or None
        out.append(dict(
            order=order,
            code=code,
            name=str(row.get('name') or code).strip(),
            change=chg,
            rate=rate,
            tag=tag,
            hotTag=hot_tag,
            rankChange=rank_chg,
            etfName=etf_name,
            etfCode=etf_code,
            etfChange=etf_chg,
            concepts=[],
        ))
        if len(out) >= limit:
            break
    out.sort(key=lambda x: x['order'])
    return out


def fetch_ths_board(board_type='hour', list_type='normal', limit=TOP_LIMIT):
    """Fetch THS hot stock board via dq.10jqka.com.cn with eq.10jqka.com.cn fallback for normal boards."""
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


def fetch_ths_plate(plate_type='concept', limit=TOP_LIMIT):
    """Fetch THS hot concept or industry plate board via dq.10jqka.com.cn."""
    try:
        data = fetch_json(
            'https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/plate',
            params=dict(type=plate_type),
        )
        return parse_ths_plate_list(data, limit=limit)
    except Exception:
        return []


def fetch_tencent_quotes(codes):
    """Batch fetch stock names and latest change% from qt.gtimg.cn for historical codes missing metadata."""
    codes = sorted({c for c in codes if re.fullmatch(r'\d{6}', c) and not c.startswith('88')})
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
            concept={},
            industry={},
        ))
    snaps.sort(key=lambda s: s.get('ts', ''))
    existing['snapshots'] = snaps
    return existing


def normalize_snapshot(s):
    return dict(
        ts=s.get('ts', ''),
        date=s.get('date', ''),
        slot=s.get('slot', ''),
        source=s.get('source', 'live'),
        hour=dict(s.get('hour') or {}),
        day=dict(s.get('day') or {}),
        skyrocket=dict(s.get('skyrocket') or {}),
        concept=dict(s.get('concept') or {}),
        industry=dict(s.get('industry') or {}),
    )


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

    snaps = [normalize_snapshot(s) for s in (data.get('snapshots') or [])]
    norm_new = normalize_snapshot(snapshot)
    slot_key = (norm_new['date'], norm_new['slot'][:2])
    replaced = False
    for idx, s in enumerate(snaps):
        if (s.get('date'), str(s.get('slot') or '')[:2]) == slot_key and s.get('source') != 'daily-backfill':
            snaps[idx] = norm_new
            replaced = True
            break
    if not replaced:
        snaps.append(norm_new)
    snaps.sort(key=lambda s: s.get('ts', ''))
    if len(snaps) > MAX_SNAPSHOTS:
        snaps = snaps[-MAX_SNAPSHOTS:]

    referenced = set()
    for s in snaps:
        for b in BOARDS:
            referenced.update((s.get(b) or {}).keys())
    for b in BOARDS:
        for r in (latest.get(b) or []):
            referenced.add(r['code'])
    meta = {c: v for c, v in meta.items() if c in referenced}

    clean_latest = {b: list(latest.get(b) or []) for b in BOARDS}
    return dict(
        version=2,
        asOf=norm_new['date'],
        updatedAt=now_iso,
        snapshotCount=len(snaps),
        boards=list(BOARDS),
        meta=meta,
        latest=clean_latest,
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
    concept_rows = fetch_ths_plate('concept', TOP_LIMIT)
    industry_rows = fetch_ths_plate('industry', TOP_LIMIT)

    if not (hour_rows or day_rows or sky_rows or concept_rows or industry_rows):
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
    for kind, rows in (('concept', concept_rows), ('industry', industry_rows)):
        for r in rows:
            meta_updates.setdefault(r['code'], {}).update(
                name=r['name'],
                change=r['change'],
                tag=r.get('tag'),
                hotTag=r.get('hotTag'),
                etfName=r.get('etfName'),
                etfChange=r.get('etfChange'),
                plateType=kind,
            )

    existing_meta = existing.get('meta') or {}
    need_quotes = set()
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

    latest = dict(
        day=day_rows,
        hour=hour_rows,
        skyrocket=sky_rows,
        concept=concept_rows,
        industry=industry_rows,
    )
    snapshot = dict(
        ts=now_iso,
        date=today,
        slot=slot,
        source='live',
        day=to_rank_map(day_rows),
        hour=to_rank_map(hour_rows),
        skyrocket=to_rank_map(sky_rows),
        concept=to_rank_map(concept_rows),
        industry=to_rank_map(industry_rows),
    )

    payload = merge_snapshot(existing, snapshot, latest, meta_updates, now_iso)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = output_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(output_path)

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
    print(f"THS hot boards updated: asOf={res['asOf']}, snapshots={res['snapshotCount']}, "
          f"day={len(res['latest']['day'])}, hour={len(res['latest']['hour'])}, "
          f"skyrocket={len(res['latest']['skyrocket'])}, "
          f"concept={len(res['latest']['concept'])}, industry={len(res['latest']['industry'])}")
