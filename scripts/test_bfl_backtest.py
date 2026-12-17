import unittest

import update_bfl_backtest as bt


class BflBacktestTests(unittest.TestCase):
    def test_first_target_enforces_min_2_to_1_and_min_5_pct(self):
        # Tight 1% stop -> 2:1 is +2% (<5%) -> must hold to +5% (10.50, 5:1)
        self.assertEqual(bt.compute_first_target(10.0, 9.9), 10.5)
        # Wide 4% stop -> 2:1 is +8% (>=5%) -> stays at 2:1 (10.80)
        self.assertEqual(bt.compute_first_target(10.0, 9.6), 10.8)

    def test_three_tranche_dynamic_trailing_tp_and_wick_hold(self):
        # Entry 10.0, stop 9.6, hard stop 9.5 (-5%), TP1 = 10.8 (+8%):
        # Day 1: intraday wick 9.55 (<9.6 stop, >9.5 hard stop) closes 9.7 (>=9.6) -> stays open (no stop)
        # Day 2: high 10.9 >= 10.8 -> sells 1/3 at 10.8 (TP1)
        # Day 3: rides above MA5 (close 11.5 >= ma5 11.0, low 10.7 > entry 10.0) -> holds 2/3
        # Day 4: close 11.1 < ma5 11.2, >= ma10 10.6 -> sells 1/3 at 11.1 (TP2)
        # Day 5: close 10.5 < ma10 10.7 -> sells final 1/3 at 10.5 (TP3 clear)
        bars = [
            dict(date='2026-12-10', open=9.8, high=10.1, low=9.55, close=9.7, ma5=9.8, ma10=9.6),
            dict(date='2026-12-11', open=9.9, high=10.9, low=9.8, close=10.7, ma5=10.1, ma10=9.8),
            dict(date='2026-12-12', open=10.8, high=11.7, low=10.7, close=11.5, ma5=11.0, ma10=10.2),
            dict(date='2026-12-13', open=11.4, high=11.5, low=11.0, close=11.1, ma5=11.2, ma10=10.6),
            dict(date='2026-12-14', open=11.0, high=11.1, low=10.4, close=10.5, ma5=11.0, ma10=10.7),
        ]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'win')
        self.assertEqual(res['exitDate'], '2026-12-14')
        self.assertEqual(res['remainingPct'], 0)
        self.assertEqual([e['stage'] for e in res['exits']], ['TP1', 'TP2', 'TP3'])
        # Weighted avg exit = (10.8 + 11.1 + 10.5) / 3 = 10.8 -> +8.0%
        self.assertEqual(res['exitPrice'], 10.8)
        self.assertEqual(res['returnPct'], 8.0)
        self.assertEqual(res['holdDays'], 5)

    def test_tp1_moves_remaining_stop_to_breakeven(self):
        # Day 1 hits TP1 (10.8) -> sells 1/3 at 10.8; Day 2 drops to 9.3 -> breakeven stop exits remaining 2/3 at 10.0!
        bars = [
            dict(date='2026-12-10', open=10.1, high=10.9, low=10.0, close=10.7, ma5=10.2, ma10=9.9),
            dict(date='2026-12-11', open=10.4, high=10.5, low=9.3, close=9.4, ma5=10.1, ma10=9.8),
        ]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'win')
        self.assertEqual([e['stage'] for e in res['exits']], ['TP1', 'BE'])
        # Weighted avg = 1/3*10.8 + 2/3*10.0 = 10.267 -> +2.67% (protected net win!)
        self.assertEqual(res['returnPct'], 2.67)

    def test_float_5pct_arms_breakeven_before_tp1(self):
        # Entry 10.0, stop 9.6 (-4%), TP1 = 10.8 (+8%):
        # Day 1 spikes to +5.5% (10.55 >= 10.5, < 10.8 TP1) and closes 10.3 -> arms breakeven!
        # Day 2 reverses down to 9.5 -> exits cleanly at 10.0 (0.0% breakeven instead of -5% hard stop!)
        bars = [
            dict(date='2026-12-10', open=10.05, high=10.55, low=10.0, close=10.3, ma5=10.1, ma10=9.9),
            dict(date='2026-12-11', open=10.2, high=10.3, low=9.5, close=9.55, ma5=10.0, ma10=9.8),
        ]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['exitDate'], '2026-12-11')
        self.assertEqual(res['exitPrice'], 10.0)
        self.assertEqual(res['returnPct'], 0.0)
        self.assertEqual(res['exits'][0]['stage'], 'BE')

    def test_intraday_hard_stop_caps_crash_at_minus_5_pct(self):
        # Entry 10.0, stop 9.6, hard stop 9.5 (-5%); plunges to 9.1 close -> capped at 9.5 (-5.0%)!
        bars = [dict(date='2026-12-10', open=9.9, high=10.0, low=9.1, close=9.1, ma5=9.7, ma10=9.5)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'loss')
        self.assertEqual(res['exitPrice'], 9.5)
        self.assertEqual(res['returnPct'], -5.0)
        self.assertEqual(res['exits'][0]['stage'], 'HS')

    def test_close_below_stop_before_tp1_exits_full(self):
        # Low 9.52 stays above -5% hard stop (9.5), closes 9.55 (<9.6 stop) -> closing break stop at 9.55
        bars = [dict(date='2026-12-10', open=9.9, high=10.1, low=9.52, close=9.55, ma5=9.8, ma10=9.6)]
        res = bt.simulate_trade('2026-12-09', 10.0, 9.6, 10.8, bars)
        self.assertEqual(res['status'], 'loss')
        self.assertEqual(res['exitPrice'], 9.55)
        self.assertEqual(res['remainingPct'], 0)
        self.assertEqual(res['returnPct'], -4.5)
        self.assertIn('收盘跌破', res['exitReason'])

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
                 modelKeys=['A' if i % 2 == 0 else 'B'], popRank=(10 if i == 7 else 40), popDays=(3 if i == 7 else 1))
            for i in range(1, 9)
        ]
        # Without hot_dates restriction -> keeps top 5 by priority
        top5 = bt.select_daily_top_n(recs, limit=5)
        self.assertEqual(len(top5), 5)
        self.assertEqual(top5[0]['code'], '000007')
        self.assertEqual(top5[0]['dailyRank'], 1)
        self.assertEqual(top5[0]['dailyTotal'], 8)
        self.assertEqual([r['dailyRank'] for r in top5], [1, 2, 3, 4, 5])
        # With hot_dates containing 2026-12-16 -> strictly filters to popRank <= 30 (only 000007!)
        top30_only = bt.select_daily_top_n(recs, limit=5, max_pop_rank=30, hot_dates={'2026-12-16'})
        self.assertEqual([r['code'] for r in top30_only], ['000007'])


if __name__ == '__main__':
    unittest.main()
