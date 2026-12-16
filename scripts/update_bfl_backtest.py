"""Daily backtest & forward-tracking ledger for the 84宝丰隆 (BFL) pullback strategy.

Rules:
- Entry: each trading day T, rank all mainboard stocks passing `bfl_pullback_match` by priority
  (24h popularity rank & streak + 20d limit-up count + 5d turnover + model tier) and buy ONLY the Top 5
  at T's closing price (if fewer than 5 qualify, buy all qualifying stocks without padding).
- Exit (from T+1 onward, respecting A-share T+1):
  - Gap down (`open <= stopPrice`): stop-loss at `open`.
  - Gap up (`open >= targetPrice`): take-profit (2:1) at `open`.
  - Intraday both hit (`low <= stopPrice and high >= targetPrice`): conservatively settle as stop-loss at `stopPrice`.
  - Intraday stop (`low <= stopPrice`): stop-loss at `stopPrice`.
  - Intraday target (`high >= targetPrice`): take-profit at `targetPrice`.
  - Otherwise remain `open` and mark-to-market at latest close.
- Every purchased trade is classified across all triggered models (A/C/B/K).
- Existing ledger entries are preserved incrementally; open positions are settled as new trading days arrive.
"""
import argparse
import concurrent.futures
import datetime as dt
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import sys
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / 'scripts') not in sys.path:
    sys.path.insert(0, str(ROOT / 'scripts'))

import leader_sources as ls
import strategy_screen as ss

CN = dt.timezone(dt.timedelta(hours=8))
OUTPUT = ROOT / 'data' / 'bfl-backtest.json'
HOT_HISTORY = ROOT / 'data' / 'hot-history.json'
STRATEGIES_PATH = ROOT / 'data' / 'strategies.json'
DAILY_TOP_N = 5

MODEL_DEFS = [
    ('A', '模型A·回踩M20企稳'),
    ('C', '模型C·回踩M10企稳'),
    ('B', '模型B·破M5重站企稳阳'),
    ('K', '模型K·阳线反包企稳'),
]


def extract_model_keys(models):
    keys = []
    text_list = [str(m) for m in (models or [])]
    for key, _ in MODEL_DEFS:
        if any(f'模型{key}' in m for m in text_list):
            keys.append(key)
    return keys


def bfl_priority(rec):
    """Priority score matching bfl.js (24h popularity + streak + 20d limit-ups + model tier)."""
    hits = int(rec.get('limitCount20') or 0)
    rank = rec.get('popRank')
    pop_days = int(rec.get('popDays') or 0)
    pop_score = 0.0
    if rank is not None and int(rank) > 0:
        rk = int(rank)
        if rk <= 50:
            pop_score = 50.0 + (51 - rk) * 1.2 + pop_days * 10.0
        elif rk <= 100:
            pop_score = 10.0 + max(0.0, (101 - rk) * 0.2) + pop_days * 5.0
    hit_score = hits * 20.0
    keys = rec.get('modelKeys') or extract_model_keys(rec.get('models'))
    model_score = 8.0 if 'A' in keys else (6.0 if 'C' in keys else (4.0 if 'B' in keys else 2.0))
    return round(pop_score + hit_score + model_score, 1)


def select_daily_top_n(recs, limit=DAILY_TOP_N):
    """Keep only top-N highest-priority signals per trading day, annotating dailyRank & dailyTotal."""
    by_day = {}
    for r in recs:
        by_day.setdefault(r['entryDate'], []).append(r)
    selected = []
    for day in sorted(by_day):
        day_list = by_day[day]
        for r in day_list:
            r['priority'] = bfl_priority(r)
        day_list.sort(key=lambda r: (
            -float(r.get('priority') or 0),
            -int(r.get('limitCount20') or 0),
            -float(r.get('avgAmount5') or 0),
            r['code'],
        ))
        total_day = len(day_list)
        for rank_idx, r in enumerate(day_list[:limit], 1):
            r['dailyRank'] = rank_idx
            r['dailyTotal'] = total_day
            selected.append(r)
    return selected


def simulate_trade(entry_date, entry_price, stop_price, target_price, future_bars):
    """Simulate T+1 onward execution for a single BFL trade."""
    entry = float(entry_price)
    stop = float(stop_price)
    target = float(target_price)
    risk = entry - stop
    if risk <= 0 or entry <= 0:
        return dict(
            status='open',
            exitDate=None,
            exitPrice=None,
            exitReason='止损位无效',
            lastDate=entry_date,
            lastPrice=round(entry, 3),
            holdDays=0,
            returnPct=0.0,
            rMultiple=0.0,
        )

    for idx, bar in enumerate(future_bars, 1):
        o = float(bar['open'])
        h = float(bar['high'])
        l = float(bar['low'])
        d = bar['date']
        if o <= stop:
            px = o
            return dict(
                status='loss',
                exitDate=d,
                exitPrice=round(px, 3),
                exitReason='止损·低开破位',
                lastDate=d,
                lastPrice=round(px, 3),
                holdDays=idx,
                returnPct=round((px - entry) / entry * 100, 2),
                rMultiple=round((px - entry) / risk, 2),
            )
        if o >= target:
            px = o
            return dict(
                status='win',
                exitDate=d,
                exitPrice=round(px, 3),
                exitReason='止盈·高开达2:1',
                lastDate=d,
                lastPrice=round(px, 3),
                holdDays=idx,
                returnPct=round((px - entry) / entry * 100, 2),
                rMultiple=round((px - entry) / risk, 2),
            )
        if l <= stop and h >= target:
            px = stop
            return dict(
                status='loss',
                exitDate=d,
                exitPrice=round(px, 3),
                exitReason='止损·同日双触保守止损',
                lastDate=d,
                lastPrice=round(px, 3),
                holdDays=idx,
                returnPct=round((px - entry) / entry * 100, 2),
                rMultiple=round((px - entry) / risk, 2),
            )
        if l <= stop:
            px = stop
            return dict(
                status='loss',
                exitDate=d,
                exitPrice=round(px, 3),
                exitReason='止损·盘中破位',
                lastDate=d,
                lastPrice=round(px, 3),
                holdDays=idx,
                returnPct=round((px - entry) / entry * 100, 2),
                rMultiple=round((px - entry) / risk, 2),
            )
        if h >= target:
            px = target
            return dict(
                status='win',
                exitDate=d,
                exitPrice=round(px, 3),
                exitReason='止盈·达2:1目标',
                lastDate=d,
                lastPrice=round(px, 3),
                holdDays=idx,
                returnPct=round((px - entry) / entry * 100, 2),
                rMultiple=round((px - entry) / risk, 2),
            )

    if future_bars:
        last = future_bars[-1]
        px = float(last['close'])
        return dict(
            status='open',
            exitDate=None,
            exitPrice=None,
            exitReason='持仓跟踪中',
            lastDate=last['date'],
            lastPrice=round(px, 3),
            holdDays=len(future_bars),
            returnPct=round((px - entry) / entry * 100, 2),
            rMultiple=round((px - entry) / risk, 2),
        )

    return dict(
        status='open',
        exitDate=None,
        exitPrice=None,
        exitReason='今日收盘建仓',
        lastDate=entry_date,
        lastPrice=round(entry, 3),
        holdDays=0,
        returnPct=0.0,
        rMultiple=0.0,
    )


def summarize_trades(trades):
    total = len(trades)
    wins = [t for t in trades if t.get('status') == 'win']
    losses = [t for t in trades if t.get('status') == 'loss']
    opens = [t for t in trades if t.get('status') == 'open']
    closed = wins + losses
    win_rate = round(len(wins) / len(closed) * 100, 1) if closed else None
    avg_win = round(sum(t['returnPct'] for t in wins) / len(wins), 2) if wins else None
    avg_loss = round(sum(t['returnPct'] for t in losses) / len(losses), 2) if losses else None
    avg_ret = round(sum(t['returnPct'] for t in closed) / len(closed), 2) if closed else None
    avg_r = round(sum(t['rMultiple'] for t in closed) / len(closed), 2) if closed else None
    realized_rr = round(avg_win / abs(avg_loss), 2) if (avg_win is not None and avg_loss and avg_loss < 0) else None
    avg_hold = round(sum(t['holdDays'] for t in closed) / len(closed), 1) if closed else None
    gross_win = sum(t['returnPct'] for t in wins if t['returnPct'] > 0)
    gross_loss = abs(sum(t['returnPct'] for t in losses if t['returnPct'] < 0))
    profit_factor = round(gross_win / gross_loss, 2) if gross_loss > 0 else None
    implied_kelly = None
    if win_rate is not None and realized_rr and realized_rr > 0:
        p = win_rate / 100.0
        implied_kelly = round(max(0.0, (p - (1.0 - p) / realized_rr)) * 100, 1)
    return dict(
        total=total,
        closed=len(closed),
        open=len(opens),
        wins=len(wins),
        losses=len(losses),
        winRate=win_rate,
        avgWinPct=avg_win,
        avgLossPct=avg_loss,
        avgReturnPct=avg_ret,
        avgR=avg_r,
        realizedRR=realized_rr,
        profitFactor=profit_factor,
        avgHoldDays=avg_hold,
        impliedKellyPct=implied_kelly,
    )


def fetch_limit_pool_day(day):
    """Fetch official limit-up pool for one YYYY-MM-DD trading day via leader_sources."""
    try:
        rows, _ = ls.limit_pool(day)
        return {str(code).zfill(6): str(name or code) for code, name, _ in rows}
    except Exception:
        return {}


def fetch_bars_for_stock(code, end_date, count, pool_flags):
    """Fetch Tencent qfq + raw daily bars and compute official limit flags."""
    symbol = ('sh' if code.startswith('6') else 'sz') + code
    candles = ss.tencent_daily(symbol, end_date, count, 'qfq', full=True)
    raw = ss.tencent_daily(symbol, end_date, count, '', full=True)
    days = sorted(set(candles) & set(raw))
    if len(days) < 31:
        return []
    raw_closes = {d: Decimal(raw[d][2]) for d in days}
    adjusted = {d: Decimal(candles[d][2]) for d in days}
    limit_mult = Decimal('1.10')
    code_flags = pool_flags.get(code, set())
    bars = []
    for idx, d in enumerate(days):
        prior = days[max(0, idx - 1)]
        if raw_closes[prior] <= 0 or raw_closes[d] <= 0:
            return []
        stable = abs(adjusted[d] / raw_closes[d] - adjusted[prior] / raw_closes[prior]) < Decimal('.0008')
        cap = (raw_closes[prior] * limit_mult).quantize(Decimal('.01'), rounding=ROUND_HALF_UP)
        flag = int(idx > 0 and (d in code_flags or (stable and raw_closes[d] == cap)))
        row = candles[d]
        raw_row = raw[d]
        bar_amt = None
        if len(row) > 8 and row[8] not in (None, ''):
            try:
                bar_amt = float(row[8]) * 10000
            except (ValueError, TypeError):
                bar_amt = None
        if bar_amt is None:
            bar_amt = float(raw_row[2]) * float(raw_row[5]) * 100
        bars.append(dict(
            date=d,
            open=float(row[1]),
            close=float(adjusted[d]),
            high=float(row[3]),
            low=float(row[4]),
            volume=float(row[5]),
            amount=bar_amt,
            change=float((raw_closes[d] / raw_closes[prior] - 1) * 100),
            limit=flag,
        ))
    return bars


def load_hot_history_index(path=HOT_HISTORY):
    """Build {date: {code: (rank, streak)}} from data/hot-history.json."""
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
        days = sorted((raw.get('days') or []), key=lambda x: x.get('date', ''))
    except Exception:
        return {}
    by_date = {}
    for idx, entry in enumerate(days):
        d = entry.get('date')
        ranks = entry.get('ranks') or {}
        if not d or not isinstance(ranks, dict):
            continue
        info = {}
        for code, rk in ranks.items():
            rk_int = int(rk)
            if rk_int > 50:
                continue
            streak = 0
            for prev_idx in range(idx, -1, -1):
                prev_rk = (days[prev_idx].get('ranks') or {}).get(code)
                if prev_rk is not None and int(prev_rk) <= 50:
                    streak += 1
                else:
                    break
            info[code] = (rk_int, streak)
        by_date[d] = info
    return by_date


def make_trade_record(code, name, entry_date, close_px, bfl, hot_info=None, source='daily'):
    entry_price = round(float(close_px), 3)
    stop_price = round(float(bfl['stopPrice']), 3)
    risk = entry_price - stop_price
    target_price = round(entry_price + 2.0 * risk, 3)
    keys = extract_model_keys(bfl.get('models'))
    rec = dict(
        id=f'{entry_date}_{code}',
        entryDate=entry_date,
        code=code,
        name=name,
        entryPrice=entry_price,
        stopPrice=stop_price,
        targetPrice=target_price,
        stopSource=bfl.get('stopSource') or '默认防守位',
        riskPct=round(risk / entry_price * 100, 2) if entry_price > 0 else 0.0,
        models=bfl.get('models') or [],
        modelKeys=keys,
        primaryModel=keys[0] if keys else 'B',
        limitCount20=int(bfl.get('limitCount20') or 3),
        pullDays=int(bfl.get('pullDays') or 0),
        avgAmount5=bfl.get('avgAmount5'),
        m5=bfl.get('m5'),
        m10=bfl.get('m10'),
        m20=bfl.get('m20'),
        m30=bfl.get('m30'),
        popRank=hot_info[0] if hot_info else None,
        popDays=hot_info[1] if hot_info else 0,
        source=source,
    )
    return rec


def build_ledger(backfill_days=25, output_path=OUTPUT):
    now = dt.datetime.now(CN)
    today = now.date()
    in_market_before_close = today.weekday() < 5 and (9, 30) <= (now.hour, now.minute) < (15, 0)
    end_date = (today - dt.timedelta(days=1)).isoformat() if in_market_before_close else today.isoformat()

    cal_days = sorted(ss.tencent_daily('sh000001', end_date, 90))
    if len(cal_days) < 40:
        raise RuntimeError('Trading calendar incomplete for BFL backtest')
    session = cal_days[-1]

    existing = {}
    existing_as_of = None
    if output_path.exists():
        try:
            prev = json.loads(output_path.read_text(encoding='utf-8'))
            existing_as_of = prev.get('asOf')
            for t in (prev.get('trades') or []):
                if t.get('id'):
                    existing[t['id']] = t
        except Exception:
            existing = {}

    # Determine which trading dates need scanning for new signals
    if existing and existing_as_of:
        scan_dates = [d for d in cal_days if d >= existing_as_of]
        if not scan_dates:
            scan_dates = [session]
    else:
        scan_dates = cal_days[-backfill_days:]

    earliest_scan_idx = cal_days.index(scan_dates[0])
    pool_start_idx = max(0, earliest_scan_idx - 20)
    pool_dates = cal_days[pool_start_idx:]

    print(f'BFL backtest: session={session}, scan_dates={scan_dates[0]}..{scan_dates[-1]} ({len(scan_dates)}d), pool_dates={len(pool_dates)}d', flush=True)

    # Fetch ZT pools for candidate discovery & official limit verification
    pool_flags = {}
    code_names = {}
    pool_hit_counts = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        results = list(ex.map(fetch_limit_pool_day, pool_dates))
    for day, day_map in zip(pool_dates, results):
        for code, name in day_map.items():
            if not ss.pullback_security_allowed(code, name):
                continue
            code_names[code] = name
            pool_flags.setdefault(code, set()).add(day)
            pool_hit_counts[code] = pool_hit_counts.get(code, 0) + 1

    # Also include codes of any existing open trades (for settlement) and today's strategies.json bflPullback
    open_codes = {t['code'] for t in existing.values() if t.get('status') == 'open'}
    for t in existing.values():
        code_names.setdefault(t['code'], t.get('name', t['code']))

    # Candidate stocks: appeared >= 2 times in ZT pools (could have >=3 limits with stable-cap check) or open trade
    candidate_codes = sorted({c for c, cnt in pool_hit_counts.items() if cnt >= 2} | open_codes)
    print(f'BFL backtest candidates to verify: {len(candidate_codes)} (open={len(open_codes)})', flush=True)

    bar_count = min(110, len(cal_days) + 15)
    hot_index = load_hot_history_index()
    scan_set = set(scan_dates)
    is_backfill = not bool(existing)

    def process_code(code):
        try:
            bars = fetch_bars_for_stock(code, session, bar_count, pool_flags)
        except Exception:
            return code, [], {}
        if not bars:
            return code, [], {}
        bar_idx_by_date = {b['date']: i for i, b in enumerate(bars)}
        new_recs = []
        for idx, bar in enumerate(bars):
            d = bar['date']
            if d not in scan_set or idx < 30:
                continue
            bfl = ss.bfl_pullback_match(bars[:idx + 1])
            if not bfl:
                continue
            hot_info = (hot_index.get(d) or {}).get(code)
            src = 'daily' if (d == session and not is_backfill) or d == session else 'backfill'
            rec = make_trade_record(code, code_names.get(code, code), d, bar['close'], bfl, hot_info, source=src)
            sim = simulate_trade(d, rec['entryPrice'], rec['stopPrice'], rec['targetPrice'], bars[idx + 1:])
            rec.update(sim)
            new_recs.append(rec)
        return code, new_recs, (bars, bar_idx_by_date)

    bars_cache = {}
    scanned_recs = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as ex:
        for code, new_recs, bar_bundle in ex.map(process_code, candidate_codes):
            if bar_bundle:
                bars_cache[code] = bar_bundle
            scanned_recs.extend(new_recs)

    # Apply strict Daily Top-5 priority selection to every newly scanned trading day
    top_scanned = select_daily_top_n(scanned_recs, DAILY_TOP_N)
    refreshed_days = {r['entryDate'] for r in top_scanned}
    # On incremental runs, replace only days newly scanned (today or days > existing_as_of), never wiping older history
    for old_id in [k for k, v in existing.items() if v.get('entryDate') in refreshed_days and (is_backfill or v.get('entryDate') == session or (existing_as_of and v.get('entryDate') > existing_as_of))]:
        del existing[old_id]
    for rec in top_scanned:
        if rec['id'] not in existing or rec['entryDate'] == session:
            existing[rec['id']] = rec

    # Settle / mark-to-market all open trades (and refresh hot_index metadata if newly available)
    for rec in existing.values():
        if rec.get('status') == 'open' and rec['code'] in bars_cache:
            bars, idx_map = bars_cache[rec['code']]
            start_idx = idx_map.get(rec['entryDate'])
            if start_idx is not None:
                sim = simulate_trade(rec['entryDate'], rec['entryPrice'], rec['stopPrice'], rec['targetPrice'], bars[start_idx + 1:])
                rec.update(sim)
        if rec.get('popRank') is None:
            hi = (hot_index.get(rec['entryDate']) or {}).get(rec['code'])
            if hi:
                rec['popRank'], rec['popDays'] = hi[0], hi[1]
        if rec.get('priority') is None:
            rec['priority'] = bfl_priority(rec)

    # Sort strictly by entryDate DESC, dailyRank ASC, priority DESC, code ASC
    trades = sorted(existing.values(), key=lambda t: (
        -int(t['entryDate'].replace('-', '')),
        int(t.get('dailyRank') or 99),
        -float(t.get('priority') or 0),
        t['code'],
    ))

    by_model = {}
    for key, label in MODEL_DEFS:
        subset = [t for t in trades if key in (t.get('modelKeys') or extract_model_keys(t.get('models')))]
        by_model[key] = dict(key=key, label=label, **summarize_trades(subset))

    all_dates = sorted({t['entryDate'] for t in trades})
    payload = dict(
        version=1,
        asOf=session,
        generatedAt=now.isoformat(timespec='seconds'),
        ruleVersion=ss.BFL_RULE_VERSION,
        dailyTopN=DAILY_TOP_N,
        entryRule=f'每日收盘按优先度（24h人气/连续天数 + 20日涨停次数 + 5日均额 + 模型）仅买入前 {DAILY_TOP_N} 只（A股 T+1 次日起考核）',
        exitRule='触及 2:1 止盈价卖出，或跌破止损位止损（低开/高开按开盘价成交；同日双触保守按止损计）',
        dateRange=[all_dates[0], all_dates[-1]] if all_dates else [session, session],
        recordedDays=len(all_dates),
        summary=summarize_trades(trades),
        byModel=by_model,
        trades=trades,
    )
    tmp = output_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(output_path)
    return payload


def main():
    parser = argparse.ArgumentParser(description='Update 84宝丰隆 daily backtest ledger.')
    parser.add_argument('--backfill-days', type=int, default=25, help='Trading days to backfill when creating a fresh ledger.')
    parser.add_argument('--rebuild', action='store_true', help='Rebuild ledger from scratch over backfill window.')
    args = parser.parse_args()
    if args.rebuild and OUTPUT.exists():
        OUTPUT.unlink()
    payload = build_ledger(backfill_days=args.backfill_days)
    s = payload['summary']
    print(f"BFL backtest ready: asOf={payload['asOf']}, days={payload['recordedDays']}, trades={s['total']} "
          f"(closed={s['closed']}, win={s['wins']}, loss={s['losses']}, open={s['open']}, "
          f"winRate={s['winRate']}%, avgRet={s['avgReturnPct']}%, RR={s['realizedRR']})")
    for k, m in payload['byModel'].items():
        print(f"  模型{k} ({m['label']}): total={m['total']}, closed={m['closed']}, winRate={m['winRate']}%, avgRet={m['avgReturnPct']}%, RR={m['realizedRR']}")


if __name__ == '__main__':
    main()
