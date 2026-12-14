"""Isolated optional SDKs. BaoStock uses process-global socket state."""
import json
import sys


def history(provider, ticker, start, end):
    if provider == 'ak':
        import akshare as ak
        frame = ak.stock_zh_a_daily(symbol=ticker, start_date=start.replace('-', ''),
                                    end_date=end.replace('-', ''), adjust='qfq')
    else:
        import baostock as bs
        if bs.login().error_code != '0':
            raise ValueError('BaoStock unavailable')
        try:
            result = bs.query_history_k_data_plus(
                ticker[:2] + '.' + ticker[2:], 'date,open,close,high,low,volume,isST',
                start_date=start, end_date=end, frequency='d', adjustflag='2')
            frame = result.get_data()
            if frame.empty or frame.iloc[-1]['isST'] != '0':
                raise ValueError('Missing or risk-flagged security')
        finally:
            bs.logout()
    return [[str(r.date)[:10], float(r.open), float(r.close), float(r.high), float(r.low), float(r.volume)]
            for r in frame.itertuples()]


if __name__ == '__main__':
    print(json.dumps(history(*sys.argv[1:]), allow_nan=False))
