"""Alternative public market feeds for the published fallback snapshot."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from urllib.request import Request, urlopen


def read(url):
    with urlopen(Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=9) as response:
        return response.read()


def index_quotes(definitions, day):
    symbols = [('sh' if secid.startswith('1.') else 'bj' if secid.endswith('899050') else 'sz') +
               secid.split('.')[1] for secid, _ in definitions]
    raw = read('https://qt.gtimg.cn/q=' + ','.join(symbols)).decode('gbk')
    names = {key.split('.')[1]: name for key, name in definitions}
    rows = {}
    for line in raw.splitlines():
        fields = line.split('~')
        if len(fields) < 38 or fields[30][:8] != day.replace('-', ''):
            continue
        code = fields[2]
        if code in names and float(fields[3]) > 0:
            rows[code] = dict(code=code, name=names[code], date=day, close=float(fields[3]),
                              change=float(fields[32]), amount=float(fields[37]) * 10000)
    return rows


def ths(path):
    raw = read('https://d.10jqka.com.cn/v6/line/' + path).decode()
    return json.loads(raw[raw.index('(')+1:raw.rindex(')')])


def sector_snapshot(day):
    names = json.loads((Path(__file__).resolve().parents[1] / 'data' /
                        'industry-codes.json').read_text(encoding='utf-8'))
    def one(code):
        prefix = 'bk_' + code
        bars = ths(prefix + '/00/last.js')['data']
        rows = [line.split(',') for line in bars.split(';') if line]
        # The final history row can be a placeholder. Use the dated latest bar.
        current = ths(prefix + '/00/today.js')[prefix]
        last = day.replace('-', '')
        prior = [r for r in rows if r[0] < last and float(r[4]) > 0][-5:]
        if current['1'] != last or len(prior) != 5 or not float(current['11']) > 0:
            raise ValueError('Incomplete sector ' + code)
        return code, [[r[0], float(r[4])] for r in prior] + [[last, float(current['11'])]]

    with ThreadPoolExecutor(max_workers=6) as pool:
        history = dict(pool.map(one, names))
    if len({tuple(d for d, _ in bars) for bars in history.values()}) != 1:
        raise ValueError('Industry trading sessions differ')
    def iso(d):
        return d[:4] + '-' + d[4:6] + '-' + d[6:]
    items = [dict(code=code, name=names[code], endDate=day, startDate=iso(bars[0][0]),
                  priorDate=iso(bars[-2][0]), change=(bars[-1][1]/bars[-2][1]-1)*100,
                  fiveDayChange=(bars[-1][1]/bars[0][1]-1)*100) for code, bars in history.items()]
    daily = sorted(items, key=lambda r: -r['change'])[:15]
    return dict(provider='ths', universe=len(names), history=history,
                items=sorted(items, key=lambda r: -r['fiveDayChange'])[:15],
                todayItems=[{**r, 'startDate': r['priorDate']} for r in daily],
                scope='同花顺行业指数，按同一交易日收盘数据计算当日和近 5 日涨幅。')
