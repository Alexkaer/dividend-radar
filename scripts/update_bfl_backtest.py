"""Daily backtest & forward-tracking ledger for the 84宝丰隆 (BFL) pullback strategy.

Rules:
- Entry: each trading day T, rank all mainboard stocks passing `bfl_pullback_match` by priority
  (24h popularity rank & streak + 20d limit-up count + 5d turnover + model tier) and buy ONLY the Top 5
  at T's closing price (if fewer than 5 qualify, buy all qualifying stocks without padding).
- Exit (from T+1 onward, respecting A-share T+1):
  - First take-profit target (`targetPrice = max(entry + 2*(entry - stop), entry * 1.05)`):
    at least 2:1 reward/risk AND at least +5% profit.
  - Emergency hard stop floor before TP1: `hardStop = entry * 0.95` (-5% intraday cap to prevent -10% crash slippage).
  - Before TP1 is hit:
    - If `open <= hardStop`: emergency stop at `open`.
    - Else if `open >= targetPrice`: sell 1/3 at `open` (TP1); remaining 2/3 enters dynamic trailing TP with breakeven stop at `entry`.
    - Else if `low <= hardStop`: emergency stop at `hardStop` (-5% floor, conservative if same-day double touch).
    - Else if `high >= targetPrice`: sell 1/3 at `targetPrice` (TP1); remaining 2/3 enters dynamic trailing TP with breakeven stop at `entry`.
    - Else if `close < stopPrice`: closing-break stop-loss at `close`.
  - After TP1 is hit (subsequent trading days, breakeven stop at `entry` + dynamic MA5/MA10 trailing):
    - If `open <= entry`: sell remaining at `open` (breakeven protection).
    - Else if `low <= entry`: sell remaining at `entry` (breakeven protection).
    - Else if holding 2/3 and `close < ma5`:
      - If also `close < ma10`: sell remaining 2/3 at `close` (TP2+TP3 clear).
      - Else: sell 1/3 at `close` (TP2), leaving final 1/3.
    - Else if holding final 1/3 and `close < ma10`: sell final 1/3 at `close` (TP3 clear).
  - Market breadth gate: record daily THS limit-up/limit-down counts; `limitDown > 10` marks `gateBlocked = True` (no new entries).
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
MAX_POP_RANK = 30
HARD_STOP_PCT = 5.0
MAX_LIMIT_DOWN = 10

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
    """Priority score matching bfl.js (24h popularity + streak + 20d limit-ups + turnover boards + model tier)."""
    hits = int(rec.get('limitCount20') or 0)
    turnover_hits = int(rec.get('turnoverLimitCount20') or 0)
    rank = rec.get('popRank')
    pop_days = int(rec.get('popDays') or 0)
    pop_score = 0.0
    if rank is not None and int(rank) > 0:
        rk = int(rank)
        if rk <= 50:
            pop_score = 50.0 + (51 - rk) * 1.2 + pop_days * 10.0
        elif rk <= 100:
            pop_score = 10.0 + max(0.0, (101 - rk) * 0.2) + pop_days * 5.0
    hit_score = hits * 20.0 + turnover_hits * 3.0
    keys = rec.get('modelKeys') or extract_model_keys(rec.get('models'))
    model_score = 8.0 if 'A' in keys else (6.0 if 'C' in keys else (4.0 if 'B' in keys else 2.0))
    return round(pop_score + hit_score + model_score, 1)


def select_daily_top_n(recs, limit=DAILY_TOP_N, max_pop_rank=MAX_POP_RANK, hot_dates=None):
    """Keep only top-N highest-priority signals per trading day.

    When `hot_dates` contains a trading day (i.e. real 24h popularity snapshot exists for that date),
    strictly enforce `popRank <= max_pop_rank` (buy ONLY 24h Top 30 popularity stocks).
    """
    by_day = {}
    for r in recs:
        by_day.setdefault(r['entryDate'], []).append(r)
    selected = []
    hot_date_set = set(hot_dates or ())
    for day in sorted(by_day):
        day_list = by_day[day]
        if max_pop_rank and day in hot_date_set:
            day_list = [r for r in day_list if r.get('popRank') is not None and int(r['popRank']) <= max_pop_rank]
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


def compute_first_target(entry_price, stop_price, min_rr=2.0, min_gain_pct=5.0):
    """First take-profit price: at least 2:1 R:R AND at least +5% profit."""
    entry = float(entry_price)
    stop = float(stop_price)
    rr_target = entry + min_rr * max(0.0, entry - stop)
    pct_target = entry * (1.0 + min_gain_pct / 100.0)
    return round(max(rr_target, pct_target), 3)


def simulate_trade(entry_date, entry_price, stop_price, target_price, future_bars, hard_stop_pct=HARD_STOP_PCT):
    """Simulate T+1 onward execution:
    - Before TP1: -5% intraday hard stop floor + closing break below stopPrice; TP1 at max(2:1, +5%) sells 1/3.
    - After TP1: remaining position moves stop to breakeven (entry_price), plus dynamic MA5 (1/3) & MA10 (clear).
    """
    entry = float(entry_price)
    stop = float(stop_price)
    target = float(target_price)
    risk = entry - stop
    hard_stop = round(entry * (1.0 - float(hard_stop_pct) / 100.0), 3) if hard_stop_pct else 0.0
    if risk <= 0 or entry <= 0:
        return dict(
            status='open',
            exitDate=None,
            exitPrice=None,
            exitReason='止损位无效',
            lastDate=entry_date,
            lastPrice=round(entry, 3),
            holdDays=0,
            remainingPct=100,
            exits=[],
            returnPct=0.0,
            rMultiple=0.0,
        )

    w1 = 1.0 / 3.0
    remaining = 1.0
    tp1_hit = False
    tp2_hit = False
    be_armed = False
    exits = []

    def finalize_closed(d, last_close, idx, reason_prefix='动态止盈清仓'):
        total_w = sum(e['weight'] for e in exits)
        avg_px = sum(e['price'] * e['weight'] for e in exits) / total_w if total_w > 0 else last_close
        ret_pct = round((avg_px - entry) / entry * 100, 2)
        r_mult = round((avg_px - entry) / risk, 2)
        return dict(
            status='win' if ret_pct > 0 else 'loss',
            exitDate=d,
            exitPrice=round(avg_px, 3),
            exitReason=reason_prefix + '（' + ' → '.join(e['label'] for e in exits) + '）',
            lastDate=d,
            lastPrice=round(last_close, 3),
            holdDays=idx,
            remainingPct=0,
            exits=exits,
            returnPct=ret_pct,
            rMultiple=r_mult,
        )

    for idx, bar in enumerate(future_bars, 1):
        o = float(bar['open'])
        h = float(bar['high'])
        l = float(bar['low'])
        c = float(bar['close'])
        d = bar['date']
        ma5 = bar.get('ma5')
        ma10 = bar.get('ma10')

        if not tp1_hit:
            if be_armed and o <= entry:
                exits.append(dict(stage='BE', date=d, price=round(o, 3), weight=1.0, label='浮盈5%后低开保本'))
                return finalize_closed(d, o, idx, '保本止损')
            if hard_stop > 0 and o <= hard_stop:
                exits.append(dict(stage='HS', date=d, price=round(o, 3), weight=1.0, label='低开破-5%硬止损'))
                return finalize_closed(d, o, idx, '硬止损')
            if o >= target:
                exits.append(dict(stage='TP1', date=d, price=round(o, 3), weight=round(w1, 4), label='高开减1/3'))
                tp1_hit = True
                be_armed = True
                remaining = 2.0 / 3.0
                continue
            if be_armed and l <= entry:
                exits.append(dict(stage='BE', date=d, price=round(entry, 3), weight=1.0, label='浮盈5%后回踩保本'))
                return finalize_closed(d, entry, idx, '保本止损')
            if hard_stop > 0 and l <= hard_stop:
                lbl = '同日破-5%保守硬止损' if h >= target else '盘中破-5%硬止损'
                exits.append(dict(stage='HS', date=d, price=round(hard_stop, 3), weight=1.0, label=lbl))
                return finalize_closed(d, hard_stop, idx, '硬止损')
            if h >= target:
                exits.append(dict(stage='TP1', date=d, price=round(target, 3), weight=round(w1, 4), label='达标减1/3'))
                tp1_hit = True
                be_armed = True
                remaining = 2.0 / 3.0
                continue
            # 84宝丰隆《总结2》评论确认：买入后浮盈达到 +5% 即把止损上移至成本保本位
            if h >= entry * 1.05:
                be_armed = True
            eff_stop = entry if be_armed else stop
            if c < eff_stop:
                lbl = '浮盈5%后收盘破成本保本' if be_armed else '收盘跌破止损'
                exits.append(dict(stage='BE' if be_armed else 'SL', date=d, price=round(c, 3), weight=1.0, label=lbl))
                return finalize_closed(d, c, idx, '保本止损' if be_armed else '收盘止损')
        else:
            # Breakeven protection on remaining position after TP1!
            if o <= entry:
                exits.append(dict(stage='BE', date=d, price=round(o, 3), weight=round(remaining, 4), label='低开保本清仓'))
                remaining = 0.0
                return finalize_closed(d, o, idx, '保本清仓')
            if l <= entry:
                exits.append(dict(stage='BE', date=d, price=round(entry, 3), weight=round(remaining, 4), label='回踩成本保本清仓'))
                remaining = 0.0
                return finalize_closed(d, entry, idx, '保本清仓')

            # Dynamic trailing stop on subsequent days after TP1
            broke_ma5 = ma5 is not None and c < float(ma5)
            broke_ma10 = ma10 is not None and c < float(ma10)
            if not tp2_hit:
                if broke_ma5 and broke_ma10:
                    exits.append(dict(stage='TP2+3', date=d, price=round(c, 3), weight=round(remaining, 4), label='破5/10日线清2/3'))
                    remaining = 0.0
                elif broke_ma5:
                    exits.append(dict(stage='TP2', date=d, price=round(c, 3), weight=round(w1, 4), label='破5日线减1/3'))
                    tp2_hit = True
                    remaining = 1.0 / 3.0
                elif broke_ma10:
                    exits.append(dict(stage='TP2+3', date=d, price=round(c, 3), weight=round(remaining, 4), label='破10日线清2/3'))
                    remaining = 0.0
            else:
                if broke_ma10:
                    exits.append(dict(stage='TP3', date=d, price=round(c, 3), weight=round(remaining, 4), label='破10日线清1/3'))
                    remaining = 0.0

            if remaining <= 1e-6:
                return finalize_closed(d, c, idx, '动态止盈清仓')

    if future_bars:
        last = future_bars[-1]
        px = float(last['close'])
        realized_sum = sum(e['price'] * e['weight'] for e in exits)
        realized_w = sum(e['weight'] for e in exits)
        rem_w = max(0.0, 1.0 - realized_w)
        blended_px = realized_sum + rem_w * px
        rem_pct = int(round(rem_w * 100))
        if tp2_hit:
            reason = '已止盈2/3 · 余1/3保本跟10日线'
        elif tp1_hit:
            reason = '已止盈1/3 · 余2/3保本跟5日线'
        elif be_armed:
            reason = '已浮盈≥5% · 止损已上移保本'
        else:
            reason = '持仓跟踪中'
        return dict(
            status='open',
            exitDate=None,
            exitPrice=None,
            exitReason=reason,
            lastDate=last['date'],
            lastPrice=round(px, 3),
            holdDays=len(future_bars),
            remainingPct=rem_pct,
            exits=exits,
            returnPct=round((blended_px - entry) / entry * 100, 2),
            rMultiple=round((blended_px - entry) / risk, 2),
        )

    return dict(
        status='open',
        exitDate=None,
        exitPrice=None,
        exitReason='今日收盘建仓',
        lastDate=entry_date,
        lastPrice=round(entry, 3),
        holdDays=0,
        remainingPct=100,
        exits=[],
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
    """Fetch official limit-up pool + daily limit-up/limit-down counts via THS / leader_sources."""
    compact = day.replace('-', '')
    limits = None
    try:
        url = (
            'https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool?'
            f'page=1&limit=10&field=199112,10&filter=HS,GEM2STAR&order_field=330324&order_type=0&date={compact}'
        )
        req = urllib.request.Request(
            url,
            headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://data.10jqka.com.cn/', 'Accept-Encoding': 'identity'},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.load(resp).get('data') or {}
        if str(data.get('date')) == compact:
            up = (data.get('limit_up_count') or {}).get('today', {}).get('num')
            dn = (data.get('limit_down_count') or {}).get('today', {}).get('num')
            if isinstance(up, int) and isinstance(dn, int):
                limits = dict(up=up, down=dn)
    except Exception:
        pass
    try:
        rows, _ = ls.limit_pool(day)
        return {str(code).zfill(6): str(name or code) for code, name, _ in rows}, limits
    except Exception:
        return {}, limits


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
    # Precompute daily MA5 and MA10 for dynamic trailing take-profit
    closes = [b['close'] for b in bars]
    for i, b in enumerate(bars):
        b['ma5'] = round(sum(closes[i - 4:i + 1]) / 5.0, 4) if i >= 4 else None
        b['ma10'] = round(sum(closes[i - 9:i + 1]) / 10.0, 4) if i >= 9 else None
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
    target_price = compute_first_target(entry_price, stop_price, min_rr=2.0, min_gain_pct=5.0)
    target_gain_pct = round((target_price - entry_price) / entry_price * 100, 2) if entry_price > 0 else 0.0
    target_rr = round((target_price - entry_price) / risk, 2) if risk > 0 else 2.0
    keys = extract_model_keys(bfl.get('models'))
    rec = dict(
        id=f'{entry_date}_{code}',
        entryDate=entry_date,
        code=code,
        name=name,
        entryPrice=entry_price,
        stopPrice=stop_price,
        targetPrice=target_price,
        targetGainPct=target_gain_pct,
        targetRR=target_rr,
        stopSource=bfl.get('stopSource') or '默认防守位',
        riskPct=round(risk / entry_price * 100, 2) if entry_price > 0 else 0.0,
        models=bfl.get('models') or [],
        stabilizePatterns=bfl.get('stabilizePatterns') or [],
        modelKeys=keys,
        primaryModel=keys[0] if keys else 'B',
        limitCount20=int(bfl.get('limitCount20') or 3),
        turnoverLimitCount20=int(bfl.get('turnoverLimitCount20') or 0),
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

    # Fetch ZT pools & daily limit-up/down counts for candidate discovery & breadth gate
    pool_flags = {}
    code_names = {}
    pool_hit_counts = {}
    market_limits = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        results = list(ex.map(fetch_limit_pool_day, pool_dates))
    for day, (day_map, day_limits) in zip(pool_dates, results):
        if day_limits is not None:
            market_limits[day] = day_limits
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
            rec['entryChange'] = round(float(bar.get('change') or 0), 2)
            dl = market_limits.get(d)
            rec['dayLimitUp'] = dl['up'] if dl else None
            rec['dayLimitDown'] = dl['down'] if dl else None
            rec['gateBlocked'] = bool(dl and dl['down'] > MAX_LIMIT_DOWN)
            rec['euphoriaBlocked'] = bool(dl and dl['up'] >= 85 and dl['down'] <= 1)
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

    # Apply strict Daily Top-5 + 24h Top-30 popularity selection on every date covered by hot-history.json
    top_scanned = select_daily_top_n(scanned_recs, DAILY_TOP_N, MAX_POP_RANK, hot_dates=set(hot_index))
    refreshed_days = set(scan_dates)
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
        maxPopRank=MAX_POP_RANK,
        hardStopPct=HARD_STOP_PCT,
        maxLimitDown=MAX_LIMIT_DOWN,
        hotHistorySince=min(hot_index) if hot_index else None,
        entryRule=f'《总结2》v10：不限红绿盘 + 6大止跌企稳形态(企稳小阳/长下影/缩量十字星/不破前低/阳包阴/早晨之星) + 5日均额≥10亿 + 换手板≥2 + 全程不收盘破M20；过滤高潮日，每日买24h前{MAX_POP_RANK}中优先度前{DAILY_TOP_N}只',
        exitRule=f'浮盈达 +5% 立即把止损上移至成本保本；TP1 达 max(2:1, +5%) 减 1/3 → 破 5 日线减 1/3 → 破 10 日线清仓；未达保本前收盘破止损位或盘中触 -{HARD_STOP_PCT:g}% 硬底线止损',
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
