import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import leader_sources as feeds
import update_leaders as strategy


class LeaderTests(unittest.TestCase):
    def test_board(self):
        for code in ('300001', '688001', '920001', '200001'):
            self.assertFalse(strategy.eligible(code, '普通'))
        for name in ('*ST测试', '退市测试', 'ST测试', 'Ｎ退'):
            self.assertFalse(strategy.eligible('600000', name))
        self.assertTrue(strategy.eligible('002001', '普通'))

    def test_touch_and_hold(self):
        prices = list(range(10, 31))
        touch = strategy.technicals(prices, 25)
        self.assertTrue(touch['trend'])
        self.assertEqual([s['ma'] for s in touch['signals']], [5, 10])
        self.assertFalse(strategy.technicals(prices, 29)['signals'])
        stable = strategy.technicals(list(range(100, 121)), 119.8)
        self.assertEqual(stable['signals'][0]['kind'], '站稳')
        self.assertFalse(strategy.technicals(prices[::-1], 9)['trend'])
        reclaim = strategy.technicals(prices[:-2] + [24, 30], 23)
        self.assertEqual(reclaim['signals'][0]['kind'], '收复')
        self.assertEqual([s['ma'] for s in strategy.technicals(prices[:-1] + [20], 19)['signals']], [20])
        self.assertFalse(strategy.technicals(prices[:-1] + [19], 18)['signals'])
        # MA20 pullback signal (ma20=20.5, low=20.4 <= 20.5*1.015, close=30 >= 20.5)
        touch20 = strategy.technicals(prices, 20.4)
        self.assertIn(20, [s['ma'] for s in touch20['signals']])

    def test_stabilize_low_and_recent_high(self):
        # 21 bars: last bar is bearish, previous bar is a bullish stabilizing candle above MA10
        bars = [
            (f'2026-11-{i + 1:02d}', 10 + i * 0.2, 10.1 + i * 0.2, 10.4 + i * 0.2, 9.9 + i * 0.2, 1000)
            for i in range(19)
        ]
        bars.append(('2026-12-11', 14.0, 14.5, 15.2, 13.8, 1200))  # bullish candle
        bars.append(('2026-12-14', 14.8, 14.3, 15.0, 13.7, 1100))  # bearish pullback
        closes = [b[2] for b in bars]
        info = strategy.technicals(closes, bars[-1][4], bars, ['2026-11-18'])
        self.assertEqual(info['recentHigh'], 15.2)
        self.assertEqual(info['stabilizeLow'], 13.8)
        self.assertEqual(info['stabilizeDate'], '2026-12-11')
        self.assertEqual(info['gain10d'], round((14.3 / closes[-11] - 1) * 100, 2))
        self.assertEqual(info['gain20d'], round((14.3 / closes[-21] - 1) * 100, 2))
        self.assertEqual(info['trigger10d'], round(closes[-10] * 2.0, 2))
        self.assertGreater(info['headroom10d'], 0)
        self.assertGreaterEqual(info['boardsLeft10d'], 1)
        self.assertGreaterEqual(info['recentDips'], 1)

    def test_rank_before_popularity(self):
        members = [('60000' + str(i), '普通', '算力+算力') for i in range(3)]
        pools = {f'2026-01-0{i}': (members[:i], feeds.THS) for i in range(1, 4)}
        hits, leaders, themes, _ = strategy.sectors(pools)
        self.assertEqual(len(hits['600000']), 3)
        self.assertEqual(themes[0]['count'], 6)
        self.assertEqual(leaders['600001'][0]['rank'], 2)
        self.assertNotIn('600002', leaders)
        self.assertFalse(strategy.sectors({'2026-01-01': (members[:1], feeds.EM)})[1])

    @patch('leader_sources.request')
    def test_incomplete_flow_switches_without_mixing(self, request):
        days = [f'2026-01-0{i}' for i in range(1, 6)]
        request.side_effect = [
            {'data': {'code': '600001', 'klines': [day + ',999' for day in days[:-1]]}},
            [dict(opendate=d, r0_net='30', r1_net='-10') for d in days]]
        self.assertEqual(feeds.main_flow('600001', days), (100, feeds.SINA))
        request.side_effect = OSError('offline')
        with self.assertRaises(ValueError):
            feeds.main_flow('600001', days)

    @patch('leader_sources.request')
    def test_no_duplicate_institution_totals(self, request):
        days = ['2026-01-09']
        request.return_value = {'result': {'count': 3, 'data': [
            dict(TRADE_DATE=days[0], SECURITY_CODE='600001', NET_BUY_AMT=n)
            for n in (-10, 42, 42)]}}
        self.assertEqual(feeds.institutions(days)[0]['600001']['net'], 42)

    @patch('leader_sources.request')
    def test_stale_calendar_switches(self, request):
        today = dt.date(2026, 12, 14)
        days = [(today - dt.timedelta(days=i)).isoformat() for i in reversed(range(22))]
        request.side_effect = [
            {'data': {'sh000001': {'day': [[d, 1, 1, 1, 1, 1] for d in days[:-1]]}}},
            [{'day': d} for d in days]]
        self.assertEqual(feeds.daily(today=today), (days[-21:], feeds.SINA))

    def test_preserve_newer_snapshot(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'snapshot.json'
            strategy.publish({'asOf': '2026-12-14'}, path)
            with self.assertRaises(ValueError):
                strategy.publish({'asOf': '2026-12-11'}, path)
            self.assertEqual(json.loads(path.read_text())['asOf'], '2026-12-14')

    def test_hot_streak_counts_consecutive_top50_days(self):
        days = [
            dict(date='2026-12-14', ranks={'002261': 9, '000001': 12, '000002': 55}),
            dict(date='2026-12-15', ranks={'002261': 17, '000002': 20}),
            dict(date='2026-12-16', ranks={'002261': 9, '000001': 10, '000002': 25}),
        ]
        self.assertEqual(strategy.hot_streak('002261', days, 50)[0], 3)
        self.assertEqual(strategy.hot_streak('000001', days, 50)[0], 1)
        self.assertEqual(strategy.hot_streak('000002', days, 50)[0], 2)

    def test_shanxia_signals(self):
        # 31-bar history for 30d +200% headroom, ending with 2 consecutive weak days
        extra = [10.0] * 10
        bars = [
            (f'2026-11-{i + 1:02d}', 10.0 + i * 0.2, 10.1 + i * 0.2, 10.3 + i * 0.2, 9.9 + i * 0.2, 1000)
            for i in range(19)
        ]
        bars.append(('2026-12-22', 14.0, 13.0, 14.1, 12.9, 1200))
        bars.append(('2026-12-23', 12.9, 12.5, 13.0, 12.4, 1300))
        closes = [b[2] for b in bars]
        info = strategy.technicals(closes, bars[-1][4], bars, ['2026-12-10'], extra_closes=extra + closes)
        self.assertEqual(info['weakStreak'], 2)
        self.assertEqual(info['gain30d'], 25.0)
        self.assertEqual(info['trigger30d'], 30.0)
        self.assertGreater(info['headroom30d'], 100)
        self.assertEqual(info['prevClose'], 13.0)

        # Limit-up today resets round dip counter to 0
        bars_lu = bars[:-1] + [('2026-12-23', 13.1, 14.3, 14.3, 13.0, 1500)]
        info_lu = strategy.technicals([b[2] for b in bars_lu], 13.0, bars_lu, ['2026-12-23'])
        self.assertEqual(info_lu['recentDips'], 0)
        self.assertEqual(info_lu['weakStreak'], 0)

        # One-word limit-down rebound detection (2 consecutive limit-downs incl. 1 one-word, then unsealed today)
        ld_bars = [(f'2026-11-{i + 1:02d}', 10.0, 10.0, 10.0, 10.0, 1000) for i in range(18)]
        ld_bars.append(('2026-12-21', 9.0, 9.0, 9.0, 9.0, 200))      # one-word limit-down
        ld_bars.append(('2026-12-22', 8.1, 8.1, 8.1, 8.1, 300))      # one-word limit-down
        ld_bars.append(('2026-12-23', 7.3, 7.8, 7.9, 7.29, 2500))    # unsealed rebound
        info_ld = strategy.technicals([b[2] for b in ld_bars], 7.29, ld_bars, [])
        self.assertTrue(info_ld['unsealedLimitDown'])


if __name__ == '__main__':
    unittest.main()
