import unittest

import update_bfl_backtest as bt


class BflBacktestTests(unittest.TestCase):
    def test_intraday_2_to_1_win(self):
        # Entry 10.0, stop 9.6 (4% risk), 2:1 target 10.8
        bars = [
            dict(date='2026-12-10', open=10.0, high=10.5, low=9.7, close=10.3),
            dict(date='2026-12-11', open=10.4, high=10.9, low=10.2, close=10.7),
        ]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'win')
        self.assertEqual(res['exitDate'], '2026-12-11')
        self.assertEqual(res['exitPrice'], 10.8)
        self.assertEqual(res['holdDays'], 2)
        self.assertEqual(res['returnPct'], 8.0)
        self.assertEqual(res['rMultiple'], 2.0)

    def test_intraday_stop_loss(self):
        bars = [dict(date='2026-12-10', open=9.9, high=10.1, low=9.55, close=9.8)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'loss')
        self.assertEqual(res['exitPrice'], 9.6)
        self.assertEqual(res['returnPct'], -4.0)
        self.assertEqual(res['rMultiple'], -1.0)

    def test_gap_down_fills_at_open(self):
        bars = [dict(date='2026-12-10', open=9.3, high=9.7, low=9.2, close=9.5)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'loss')
        self.assertEqual(res['exitPrice'], 9.3)
        self.assertEqual(res['returnPct'], -7.0)
        self.assertIn('低开', res['exitReason'])

    def test_gap_up_fills_at_open(self):
        bars = [dict(date='2026-12-10', open=11.0, high=11.1, low=10.5, close=10.9)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'win')
        self.assertEqual(res['exitPrice'], 11.0)
        self.assertEqual(res['returnPct'], 10.0)
        self.assertIn('高开', res['exitReason'])

    def test_same_day_double_touch_is_conservative_loss(self):
        bars = [dict(date='2026-12-10', open=10.1, high=11.0, low=9.5, close=10.9)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'loss')
        self.assertEqual(res['exitPrice'], 9.6)
        self.assertIn('保守', res['exitReason'])

    def test_open_trade_mark_to_market(self):
        bars = [dict(date='2026-12-10', open=10.0, high=10.5, low=9.8, close=10.4)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'open')
        self.assertIsNone(res['exitDate'])
        self.assertEqual(res['lastPrice'], 10.4)
        self.assertEqual(res['returnPct'], 4.0)
        self.assertEqual(res['rMultiple'], 1.0)
        self.assertEqual(res['holdDays'], 1)

    def test_summarize_and_model_keys(self):
        self.assertEqual(bt.extract_model_keys(['模型A·回踩M20企稳', '模型C·回踩M10企稳']), ['A', 'C'])
        trades = [
            dict(status='win', returnPct=8.0, rMultiple=2.0, holdDays=2),
            dict(status='loss', returnPct=-4.0, rMultiple=-1.0, holdDays=1),
            dict(status='open', returnPct=1.5, rMultiple=0.4, holdDays=1),
        ]
        s = bt.summarize_trades(trades)
        self.assertEqual(s['total'], 3)
        self.assertEqual(s['closed'], 2)
        self.assertEqual(s['open'], 1)
        self.assertEqual(s['winRate'], 50.0)
        self.assertEqual(s['realizedRR'], 2.0)
        self.assertEqual(s['avgReturnPct'], 2.0)
        self.assertEqual(s['impliedKellyPct'], 25.0)

    def test_select_daily_top_n_caps_at_five_by_priority(self):
        recs = [
            dict(entryDate='2026-12-16', code=f'00000{i}', limitCount20=3 + (i % 4), avgAmount5=3.0 + i,
                 modelKeys=['A' if i % 2 == 0 else 'B'], popRank=(10 if i == 7 else None), popDays=(3 if i == 7 else 0))
            for i in range(1, 9)
        ]
        top5 = bt.select_daily_top_n(recs, limit=5)
        self.assertEqual(len(top5), 5)
        # Stock 000007 has top-50 popularity + 3d streak -> must be #1
        self.assertEqual(top5[0]['code'], '000007')
        self.assertEqual(top5[0]['dailyRank'], 1)
        self.assertEqual(top5[0]['dailyTotal'], 8)
        self.assertEqual([r['dailyRank'] for r in top5], [1, 2, 3, 4, 5])


if __name__ == '__main__':
    unittest.main()
