"""Public feeds for the short-term screen. All amounts are converted to yuan."""
import datetime as dt
import json
import math
import re
from pathlib import Path
import subprocess
import sys
from http.client import HTTPException
from urllib.parse import urlencode
from urllib.request import Request, urlopen

CN = dt.timezone(dt.timedelta(hours=8))
EM, THS, QQ, SINA = '东方财富', '同花顺', '腾讯', '新浪'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def request(url, params=None, body=None, html=False):
    if params:
        url += '?' + urlencode(params)
    headers = {'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity'}
    if 'sina.' in url or 'sinajs.cn' in url:
        headers['Referer'] = 'https://finance.sina.com.cn/'
    if '10jqka.' in url:
        headers['Referer'] = 'https://data.10jqka.com.cn/'
    if body:
        headers['Content-Type'] = 'application/json'
    with urlopen(Request(url, json.dumps(body).encode() if body else None, headers),
                 timeout=9) as response:
        raw = response.read()
    return raw.decode('gb18030') if html else json.loads(raw)


def first(label, *providers):
    for source, fetch in providers:
        try:
            return fetch(), source
        except (OSError, HTTPException, ValueError, TypeError, KeyError, IndexError, AttributeError,
                ArithmeticError) as exc:
            print(f'{label} / {source}: {type(exc).__name__} {str(exc)[:100]}')
    raise ValueError(f'{label}: no valid feed')


def symbol(code):
    return ('sh' if code.startswith('6') else 'sz') + code


def secid(code):
    return ('1.' if code.startswith('6') else '0.') + code


def popularity(limit=50):
    def validate(rows):
        ranked = sorted(rows, key=lambda r: r[0])
        top = ranked[:limit]
        require([r[0] for r in top] == list(range(1, limit + 1)) and
                len({r[1] for r in top}) == limit and
                all(re.fullmatch(r'\d{6}', r[1]) for r in top), '人气榜不完整')
        return top

    def east():
        result = request('https://emappdata.eastmoney.com/stockrank/getAllCurrentList',
                         body=dict(appId='appId01', globalId='786e4c21-70dc-435a-93bb-38',
                                   marketType='', pageNo=1, pageSize=100))
        return validate((int(r['rk']), r['sc'][-6:], None, '') for r in result['data'])

    def ths_dq():
        result = request('https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock',
                         params=dict(stock_type='a', type='day', list_type='normal'))
        rows = []
        for r in result['data']['stock_list']:
            try:
                heat = float(r.get('rate')) if r.get('rate') not in (None, '') else None
            except (TypeError, ValueError):
                heat = None
            tag_obj = r.get('tag') or {}
            tag = tag_obj.get('popularity_tag') or ''
            concepts = [str(c) for c in (tag_obj.get('concept_tag') or []) if c]
            rows.append((int(r['order']), str(r['code']).zfill(6), heat, str(tag), concepts))
        return validate(rows)

    def ths():
        result = request('https://eq.10jqka.com.cn/open/api/hot_list/v1/hot_stock/a/day/data.txt')
        rows = []
        for r in result['data']['stock_list']:
            try:
                heat = float(r.get('rate')) if r.get('rate') not in (None, '') else None
            except (TypeError, ValueError):
                heat = None
            tag_obj = r.get('tag') or {}
            tag = tag_obj.get('popularity_tag') or ''
            concepts = [str(c) for c in (tag_obj.get('concept_tag') or []) if c]
            rows.append((int(r['order']), str(r['code']).zfill(6), heat, str(tag), concepts))
        return validate(rows)

    return first('人气', (THS, ths_dq), (THS, ths), (EM, east))


def daily(code=None, dates=None, today=None, *, after_close=False, return_extra=False):
    """Use an index calendar. Require 21 consecutive, tradable, adjusted stock bars."""
    ticker = symbol(code) if code else 'sh000001'

    def validate(bars, name=None):
        require(len(bars) >= 21 and [r[0] for r in bars] == sorted({r[0] for r in bars}),
                '日线不足或重复')
        if not code:
            days = [dt.date.fromisoformat(r[0]) for r in bars]
            require(0 <= (today - days[-1]).days <= 10 and
                    (days[-1] == today or today.weekday() >= 5), '交易日历滞后')
            return [d.isoformat() for d in days[-21:]]
        tail = bars[-21:]
        require(name and [r[0] for r in tail] == dates, '个股缺失交易日')
        source_bars = bars if return_extra else tail
        normalized = []
        for row in source_bars:
            if len(row) >= 6:
                day, op, close, high, low, volume = row[:6]
                require(0 < low <= min(op, close) and max(op, close) <= high and volume > 0 and
                        all(map(math.isfinite, [op, close, high, low, volume])), '非有效行情')
                normalized.append((day, op, close, high, low, volume))
            else:
                day, close, low, volume = row[:4]
                require(0 < low <= close and volume > 0 and
                        all(map(math.isfinite, [low, close, volume])), '非有效行情')
                normalized.append((day, close, close, close, low, volume))
        return name, normalized

    def tencent():
        data = request('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get',
                       {'param': f'{ticker},day,,,35,qfq'})['data'][ticker]
        name = data['qt'][ticker][1] if code else None
        return validate([(r[0], float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]))
                         for r in data.get('qfqday') or data['day']], name)

    def east():
        data = request('https://push2his.eastmoney.com/api/qt/stock/kline/get', dict(
            secid=secid(code) if code else '1.000001', fields1='f1,f2,f3,f4,f5,f6',
            fields2='f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61',
            klt=101, fqt=1, end=20500101, lmt=35))['data']
        require(data['code'] == (code or '000001'), '行情代码错误')
        return validate([(r[0], float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]))
                         for r in (line.split(',') for line in data['klines'])], data['name'])

    def sina_index():
        rows = request('https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData',
                       dict(symbol=ticker, scale=240, ma='no', datalen=35))
        return validate([(r['day'],) for r in rows])

    def sdk(provider):
        # Bound SDK calls, including third-party network requests without timeouts.
        try:
            result = subprocess.run(
                [sys.executable, str(Path(__file__).with_name('leader_history.py')),
                 provider, ticker, dates[0], dates[-1]],
                capture_output=True, timeout=22, check=True)
        except subprocess.SubprocessError as exc:
            raise ValueError('日线服务不可用') from exc
        bars = json.loads(result.stdout.splitlines()[-1])
        quote = request('https://hq.sinajs.cn/list=' + ticker, html=True)
        name = quote.split('"')[1].split(',')[0]
        return validate(bars, name)

    feeds = [(QQ, tencent), (EM, east)]
    if code:
        feeds.append(('AKShare / 新浪', lambda: sdk('ak')))
        if after_close:
            feeds.append(('BaoStock', lambda: sdk('bs')))
    if not code:
        feeds.insert(1, (SINA, sina_index))
    return first(ticker, *feeds)


def limit_pool(day):
    date = day.replace('-', '')

    def validate(source_date, total, rows):
        require(str(source_date) == date and len(rows) == int(total) > 0 and
                len({r[0] for r in rows}) == len(rows) and
                all(re.fullmatch(r'\d{6}', r[0]) and r[1] for r in rows), '涨停池日期或覆盖错误')
        return rows

    def ths():
        params = dict(
            page=1, limit=200, field='199112,10,330324,330325,9001,330329,133971,133970,1968584,3475914,9002,199234,3475900,330351,8854',
            filter='HS,GEM2STAR', order_field=330324, order_type=0, date=date)
        url = 'https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool'
        rows, total = [], None
        for page in range(1, 31):
            params['page'] = page
            data = request(url, params)['data']
            require(str(data['date']) == date and data['info'], '涨停池日期错误或为空')
            total = data['page']['total']
            rows.extend((r['code'], r['name'], r.get('reason_type') or '') for r in data['info'])
            if len(rows) >= total:
                break
        return validate(date, total, rows)

    def east():
        data = request('https://push2ex.eastmoney.com/getTopicZTPool', dict(
            ut='7eea3edcaed734bea9cbfc24409ed989', dpt='wz.ztzt', Pageindex=0,
            pagesize=1000, sort='fbt:asc', date=date))['data']
        # qdate is the latest available date even for historical requests.
        require(data['pool'] and int(data['qdate']) >= int(date), '涨停池不可用')
        if str(data['qdate']) != date:
            for item in data['pool'][:2]:
                ticker = symbol(item['c'])
                def qq_close():
                    bars = request('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get',
                                   {'param': f'{ticker},day,,,35,'})['data'][ticker]['day']
                    return {r[0]: round(float(r[2]) * 1000) for r in bars}[day]

                def sina_close():
                    bars = request('https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData',
                                   dict(symbol=ticker, scale=240, ma='no', datalen=35))
                    return {r['day']: round(float(r['close']) * 1000) for r in bars}[day]

                close, _ = first(day + ticker, (QQ, qq_close), (SINA, sina_close))
                require(close == item['p'], '历史涨停池价格不符')
        return validate(date, data['tc'],
                        [(r['c'], r['n'], r.get('hybk') or '') for r in data['pool']])

    return first(day, (THS, ths), (EM, east))


def main_flow(code, days):
    def total(rows):
        values = {day: amount for day, amount in rows if day in days}
        require(len(values) == 5 and all(map(math.isfinite, values.values())), '资金不足五日')
        return round(sum(values.values()))

    def east():
        data = request('https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get', dict(
            secid=secid(code), fields1='f1,f2,f3,f7', fields2='f51,f52,f53,f54,f55,f56',
            lmt=10, klt=101))['data']
        require(data['code'] == code, '资金代码错误')
        return total((r[0], float(r[1])) for r in (s.split(',') for s in data['klines']))

    def sina():
        data = request('https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_lscjfb',
                       dict(page=1, num=20, sort='opendate', asc=0, daima=symbol(code)))
        return total((r['opendate'], float(r['r0_net']) + float(r['r1_net'])) for r in data)

    return first(code + '资金', (EM, east), (SINA, sina))


def institutions(days):
    # One positive disclosure suffices. Never add overlapping 1/3-day reports.
    def collect(rows):
        best = {}
        for day, code, amount in rows:
            if day in days and math.isfinite(amount) and amount > best.get(code, {}).get('net', 0):
                best[code] = dict(date=day, net=round(amount, 2))
        return best

    def east():
        data = request('https://datacenter-web.eastmoney.com/api/data/v1/get', dict(
            reportName='RPT_ORGANIZATION_TRADE_DETAILS', columns='ALL',
            pageNumber=1, pageSize=1000, sortTypes=-1, sortColumns='TRADE_DATE',
            source='WEB', client='WEB',
            filter=f"(TRADE_DATE>='{days[0]}')(TRADE_DATE<='{days[-1]}')"))['result']
        rows = data['data']
        require(len(rows) == data['count'] > 0 and
                all(r['TRADE_DATE'][:10] in days for r in rows), '龙虎榜不完整')
        return collect((r['TRADE_DATE'][:10], r['SECURITY_CODE'], float(r['NET_BUY_AMT']))
                       for r in rows)

    def sina():
        rows = []
        for page in range(1, 16):
            html = request('https://vip.stock.finance.sina.com.cn/q/go.php/vLHBData/kind/jgmx/index.phtml',
                           dict(p=page, num=60), html=True)
            records = []
            for tr in re.findall(r'<tr[^>]*>(.*?)</tr>', html, re.S):
                cells = [re.sub('<[^>]+>', '', c).strip() for c in re.findall(r'<td[^>]*>(.*?)</td>', tr, re.S)]
                if len(cells) >= 5 and re.fullmatch(r'\d{6}', cells[0]):
                    records.append((cells[2], cells[0], (float(cells[3]) - float(cells[4])) * 10000))
            require(records and (not rows or records[0][0] <= rows[-1][0]), '机构席位页异常')
            rows.extend(records)
            if rows[-1][0] < days[0]:
                require(rows[0][0] >= days[0], '机构席位数据过期')
                return collect(rows)
        raise ValueError('机构席位覆盖不足')

    return first('龙虎榜', (EM, east), (SINA, sina))
