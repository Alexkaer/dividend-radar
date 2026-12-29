import copy
import datetime as dt
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import strategy_screen as strategy
from strategy_screen import evaluate, bars_from_tables, check_quota, QuotaExceeded, reclaim_match, pullback_security_allowed, bullish_averages, apply_trade_plan, bfl_pullback_match


def history():
    return [dict(date=(dt.date(2026,9,1)+dt.timedelta(days=i)).isoformat(),open=10,high=10.3,low=9.9,close=10,
        volume=100,amount=2e8,change=0,limit=0) for i in range(1,41)]


class StrategyTests(unittest.TestCase):
    def test_ma_pullback_requires_two_limits_and_two_to_one_at_current_price(self):
        bars = history()[-20:]
        for bar in bars[-5:-1]:
            bar.update(close=11.5)
        for bar in bars[-3:-1]:
            bar.update(limit=1)
        bars[-1].update(close=10.6)

        item = evaluate(bars)['maPullback']
        self.assertEqual(item['stopPrice'], 10.33)
        self.assertEqual(item['firstTarget'], 11.32)
        self.assertEqual(item['entryRange'], [10.34, 10.66])
        self.assertEqual(item['limitCount20'], 2)
        bars[-5]['close'] = 11.46
        bars[-1]['close'] = 10.66
        self.assertEqual(evaluate(bars)['maPullback']['rewardRisk'], 2)
        for close in (10.30, 10.67, 11.5):
            bars[-1]['close'] = close
            self.assertNotIn('maPullback', evaluate(bars))
        bars[-1]['close'] = 10.6
        bars[-2]['limit'] = 0
        self.assertNotIn('maPullback', evaluate(bars))

    def reclaim_history(self,count=2):
        bars=history()
        for i,b in enumerate(bars,1): b.update(close=8+i*.1,open=8+i*.1,high=8+i*.1+.2,low=8+i*.1-.1)
        for i in range(count): bars[-20+i]['limit']=1
        bars[-3].update(open=11.3,low=11,high=11.5,close=11.4)
        bars[-2].update(open=11.5,low=11.45,high=11.8,close=11.7)
        bars[-1].update(open=11.8,low=11.7,high=12.1,close=12,change=2.56)
        return bars

    def test_at_least_two_limits_without_upper_cap(self):
        for count in (2,3,4,8):
            item=evaluate(self.reclaim_history(count))['pullback']
            self.assertEqual(item['limitCount20'],count)
            self.assertEqual({x['period'] for x in item['reclaimLines']},{5})
        for count in (0,1): self.assertNotIn('pullback',evaluate(self.reclaim_history(count)))

    def test_mainboard_only_and_st_exclusions(self):
        for code in ('000001','001359','002029','003000','600000','601000','603000','605000'):
            self.assertTrue(pullback_security_allowed(code,'测试公司'))
        for code in ('300001','301001','688001','689001','920001','830001','870001','430001','900001','200001'):
            self.assertFalse(pullback_security_allowed(code,'测试公司'))
        for name in ('ST测试','*ST测试','ＳＴ测试','测试退'):
            self.assertFalse(pullback_security_allowed('600000',name))

    def test_ma10_above_ma20_and_both_slopes_are_required(self):
        bars=self.reclaim_history()
        self.assertIsNotNone(bullish_averages(bars))
        flat=history();flat[-20]['limit']=flat[-18]['limit']=1
        flat[-1].update(low=9.8,close=10)
        self.assertIsNone(reclaim_match(flat))
        falling=self.reclaim_history();falling[-21]['close']=14.5
        self.assertIsNone(reclaim_match(falling))
        wrong=self.reclaim_history()
        for b in wrong[-20:-5]: b['close']=14
        self.assertIsNone(reclaim_match(wrong))

    def test_pullback_does_not_inherit_old_turnover_filter(self):
        bars=self.reclaim_history();bars[-1]['amount']=50000000
        self.assertIn('pullback',evaluate(bars))

    def test_limits_outside_20_days_do_not_count_and_need_no_consecutive_boards(self):
        bars=self.reclaim_history(2);bars[-19]['limit']=0;bars[-18]['limit']=1
        self.assertIsNotNone(reclaim_match(bars))
        bars[-18]['limit']=0;bars[-21]['limit']=1
        self.assertIsNone(reclaim_match(bars))

    def test_touching_or_staying_above_is_not_reclaim(self):
        bars=self.reclaim_history(2);bars[-1]['close']=9.8
        self.assertIsNone(reclaim_match(bars))
        bars=history();bars[-20]['limit']=bars[-18]['limit']=1
        bars[-1].update(low=10,close=10.2)
        self.assertIsNone(reclaim_match(bars))
        bars[-1].update(low=9.8,close=10)
        self.assertIsNone(reclaim_match(bars))

    def test_intraday_breach_and_return_is_valid(self):
        bars=self.reclaim_history()
        result=reclaim_match(bars)
        self.assertIn(bars[-3]['date'],result['lines'][0]['breakDates'])

    def test_ma5_bias_must_stay_within_five_percent(self):
        bars=self.reclaim_history(2)
        self.assertIsNotNone(reclaim_match(bars))
        bars[-1].update(close=13,high=13.1)
        self.assertIsNone(reclaim_match(bars))

    def test_unknown_limit_status_cannot_pass(self):
        bars=self.reclaim_history(2);del bars[-5]['limit']
        self.assertIsNone(reclaim_match(bars))

    def test_trade_plan_does_not_mark_price_above_rr_zone_as_buyable(self):
        item=evaluate(self.reclaim_history(2))['pullback']
        context=dict(currentPrice=item['firstTarget']*.99,vwap=item['entryRange'][0],aboveVwap=True,
            volumeSignal={'ratio':2},sector='fixture',sectorChange=2)
        apply_trade_plan(item,context,'intraday')
        self.assertEqual(item['recommendedPosition'],0)
        self.assertIn('不追',item['status'])

    def test_auction_uses_previous_session_and_preserves_other_groups(self):
        bars=self.reclaim_history(2)
        for i,b in enumerate(bars): b['date']=(dt.date(2026,11,6)-dt.timedelta(days=39-i)).isoformat()
        fixed=dt.datetime(2026,11,9,9,15,tzinfo=dt.timezone(dt.timedelta(hours=8)))
        fake_clock=SimpleNamespace(datetime=SimpleNamespace(now=lambda *args:fixed),timezone=dt.timezone,timedelta=dt.timedelta)
        preserved=dict(code='000002',name='fixture',signalDate='2026-11-04',change=1)
        previous=dict(asOf='2026-11-04',generatedAt='2026-11-04T15:45:00+08:00',verified=10,universe=12,
            groups={'pullback':[],'second':[preserved],'triple':[]},coverage={},failures=[])
        value={'searchDataResultDTO':{'dataTableDTOList':[{'rawTable':{'headName':['2026-11-09','2026-11-06']}}]}}
        with tempfile.TemporaryDirectory() as folder:
            base=Path(folder);(base/'previous.json').write_text(json.dumps(previous),encoding='utf-8')
            arguments=['screen','--mode','auction','--previous',str(base/'previous.json'),'--output',str(base/'output.json')]
            with mock.patch.object(strategy,'dt',fake_clock),mock.patch.object(strategy,'api',return_value=value), \
                 mock.patch.object(strategy,'wide_screen',return_value=([{'SECURITY_CODE':'000001','SECURITY_SHORT_NAME':'fixture'}],dict(total=1,returned=1,complete=True))), \
                 mock.patch.object(strategy,'bars_from_tables',return_value=bars),mock.patch('sys.argv',arguments):
                strategy.main()
            result=json.loads((base/'output.json').read_text(encoding='utf-8'))
        self.assertEqual(result['groupAsOf']['pullback'],'2026-11-06')
        self.assertEqual(result['groupAsOf']['second'],'2026-11-04')
        self.assertEqual(result['groups']['second'],[preserved])
        self.assertEqual(result['groupStats']['second']['verified'],10)
        self.assertTrue(result['groups']['pullback'][0]['provisional'])
        self.assertEqual(result['groups']['pullback'][0]['signalDate'],'2026-11-06')

    def test_invalid_screen_response_does_not_become_empty_success(self):
        with mock.patch.object(strategy,'api',return_value={'message':'no data'}):
            with self.assertRaises(RuntimeError): strategy.screen('query','2026-11-09')
    def test_mx_quota_stops_instead_of_appearing_empty(self):
        with self.assertRaises(QuotaExceeded):
            check_quota({'message':'您今日请求的数据量已达到上限，额度将于次日恢复'})
        check_quota({'message':'ok'})
    def test_same_day_triple_and_signal_day_observe(self):
        bars=history()
        bars[-1].update(open=10,close=10.5,high=10.6,low=10,volume=300,change=5-0.1)
        result=evaluate(bars)['triple']
        self.assertEqual(result['status'],'信号日 · 仅观察')
        self.assertEqual(result['zone'],[10,10.2])
        self.assertEqual(result['invalidation'],10)

    def test_split_events_not_triple(self):
        bars=history();bars[-2].update(volume=300,close=10,change=0)
        bars[-1].update(volume=100,close=10.4,change=4)
        self.assertNotIn('triple',evaluate(bars))

    def test_shadow_is_not_breakout(self):
        bars=history();bars[-3].update(open=10,close=10.4,high=10.6,low=9.9,volume=300,change=4)
        bars[-1].update(open=10,close=10.5,high=11,low=9.95,change=4)
        self.assertEqual('等待回踩 / 实体突破',evaluate(bars)['triple']['status'])

    def test_broken_low_removes_signal(self):
        bars=history();bars[-3].update(close=10.4,high=10.6,low=9.9,volume=300,change=4)
        bars[-1].update(low=9.5,close=9.6)
        self.assertNotIn('triple',evaluate(bars))

    def test_intraday_wick_does_not_invalidate_closing_guard(self):
        bars=history();bars[-3].update(close=10.4,high=10.6,low=9.9,volume=300,change=4)
        bars[-1].update(low=9.5,close=10)
        self.assertIn('triple',evaluate(bars))

    def test_large_gain_is_observation_only(self):
        bars=history();bars[-1].update(open=10,close=11,high=11,low=10,volume=300,change=10)
        self.assertEqual(evaluate(bars)['triple']['status'],'涨幅≥5% · 仅观察不追涨')

    def test_right_breakout_defense(self):
        bars=history();bars[-3].update(close=10.4,high=10.6,low=9.9,volume=300,change=4)
        bars[-1].update(open=10.5,close=10.8,high=11,low=10.3,change=4)
        self.assertEqual(evaluate(bars)['triple']['invalidation'],10.3)

    def test_no_chasing_or_missing_history(self):
        bars=history();bars[-1]['change']=5
        self.assertEqual(evaluate(bars),{})
        self.assertEqual(evaluate(bars[:20]),{})

    def test_two_boards_volume_support_and_one_price(self):
        bars=history()
        for i in (31,32): bars[i].update(limit=1,low=9.8)
        bars[33]['volume']=300
        bars[-1].update(low=9.99,open=10,close=10.01,change=.1,volume=100)
        self.assertIn('second',evaluate(bars))
        more=copy.deepcopy(bars);more[-1]['volume']=151
        self.assertNotIn('second',evaluate(more))
        one=copy.deepcopy(bars);one[32].update(high=10,low=10)
        self.assertEqual(evaluate(one)['second']['status'],'高风险形态 · 仅观察')
        separated=copy.deepcopy(bars);separated[32]['limit']=0;separated[34]['limit']=1
        self.assertNotIn('second',evaluate(separated))

    def test_parser_adjustment_and_bool_status(self):
        block=dict(code='000001.SZ',rawTable={'headName':['2026-11-04'],'1':['10'],'2':['10.1'],'3':['9.9'],'4':['10'],'5':['100'],'6':['1'],'7':['是']},fieldSet=[])
        for ident,name in [('1','开盘价'),('2','最高价'),('3','最低价'),('4','收盘价'),('5','成交量'),('6','涨跌幅'),('7','是否涨停')]:
            block['fieldSet'].append(dict(returnCode=ident,returnName=name,fixedParamValue='AdjustFlag=1,Period=1'))
        self.assertEqual(bars_from_tables([block],'000001')[0]['limit'],1)
        bad=copy.deepcopy(block);bad['fieldSet'][0]['fixedParamValue']='AdjustFlag=0'
        self.assertEqual(bars_from_tables([bad],'000001'),[])

    def test_bfl_pullback_models_and_parity(self):
        # Construct 40 bars with M5 > M20 > M30, M20 rising, M30 rising, close > M30, avgAmount5 >= 10e8, >=3 limits in last 20d, green pullback (change < 0), <=5% stop
        bars = history()
        for i, b in enumerate(bars, 1):
            px = round(10.0 + i * 0.08, 2)
            b.update(open=px - 0.05, high=px + 0.15, low=px - 0.12, close=px, change=0.8, limit=0, amount=12e8)
        bars[-6].update(limit=1, close=12.4, high=12.4, open=11.4, low=11.4, change=10.0, amount=13.5e8)
        bars[-5].update(limit=1, close=13.5, high=13.5, open=12.4, low=12.4, change=10.0, amount=13.5e8)
        bars[-4].update(limit=1, close=14.85, high=14.85, open=13.6, low=13.5, change=10.0, amount=13.5e8)
        # Pullback 3 days: Case 1 (green-day pullback touches M20 & M10 -> Model A + Model C + Model B, <=5% stop)
        bars[-3].update(open=14.6, high=14.7, low=13.3, close=13.5, change=-9.09, limit=0, amount=12e8)
        bars[-2].update(open=13.4, high=13.5, low=12.8, close=13.0, change=-3.7, limit=0, amount=12e8)
        bars[-1].update(open=13.25, high=13.9, low=13.2, close=13.85, change=-1.2, limit=0, amount=12e8)
        res = evaluate(bars)
        self.assertIn('bflPullback', res)
        item = res['bflPullback']
        self.assertEqual(item['limitCount20'], 3)
        self.assertEqual(item['turnoverLimitCount20'], 3)
        self.assertEqual(item['pullDays'], 3)
        self.assertEqual(item['avgAmount5'], 12.6)
        self.assertTrue(any('模型A' in m for m in item['models']))
        self.assertTrue(any('模型B' in m for m in item['models']))
        self.assertLessEqual(item['riskPct'], 5.0)
        self.assertGreaterEqual(item['rewardRisk'], 2.0)
        self.assertGreater(item['recommendedPosition'], 0)

        # Case 2 (Pure Model B green-day low-open bullish candle with stabilizing bullish low <=5% -> stopPrice == 13.45)
        pure_b = copy.deepcopy(bars)
        pure_b[-2].update(open=13.6, high=13.7, low=13.3, close=13.35, change=-1.1, limit=0)
        pure_b[-1].update(open=13.55, high=14.1, low=13.45, close=14.0, change=-1.5, limit=0)
        item_b = evaluate(pure_b)['bflPullback']
        self.assertIn('模型B·破M5重站企稳阳', item_b['models'])
        self.assertEqual(item_b['stopPrice'], 13.45)
        self.assertLessEqual(item_b['riskPct'], 5.0)
        self.assertAlmostEqual(item_b['firstTarget'], 14.0 + 2 * (14.0 - 13.45), places=2)

        # Reject <3 limits (2 limits rejected), and allow pullDays outside 2-8 (e.g. pullDays=10 with 3 limits)
        two_limits = copy.deepcopy(pure_b)
        two_limits[-6]['limit'] = 0
        self.assertIsNone(bfl_pullback_match(two_limits))
        # Reject when fewer than 2 turnover limit-ups (pure one-word boards where low == high)
        one_word = copy.deepcopy(pure_b)
        for idx in (-6, -5):
            px = one_word[idx]['close']
            one_word[idx].update(open=px, high=px, low=px)
        self.assertIsNone(bfl_pullback_match(one_word))
        # Reject if any bar in pullback CLOSED below MA20 (even if today recovered above MA20), but allow intraday wick below MA20 ("不破不立")
        broke_m20 = copy.deepcopy(pure_b)
        broke_m20[-2].update(open=12.6, low=12.0, close=12.1)
        self.assertIsNone(bfl_pullback_match(broke_m20))
        wick_m20 = copy.deepcopy(pure_b)
        wick_m20[-2].update(low=12.0)
        self.assertIsNotNone(bfl_pullback_match(wick_m20))

        long_pull = copy.deepcopy(pure_b)
        for idx in (-6, -5, -4):
            long_pull[idx]['limit'] = 0
        long_pull[-13]['limit'] = 1
        long_pull[-12]['limit'] = 1
        long_pull[-11]['limit'] = 1
        self.assertEqual(bfl_pullback_match(long_pull)['pullDays'], 10)

        # Reject if all stops (triggered MA & stabilizing bullish low) exceed 5%
        too_far = copy.deepcopy(pure_b)
        too_far[-1].update(open=14.0, high=15.0, low=13.2, close=14.8, change=-1.0)
        self.assertIsNone(bfl_pullback_match(too_far))

        # Reject if 5-day avg turnover < 10e8
        low_amt = copy.deepcopy(pure_b)
        for b in low_amt[-5:]:
            b['amount'] = 8.0e8
        self.assertIsNone(bfl_pullback_match(low_amt))

        # Reject if M30 is falling (bars[-31] very high)
        falling_m30 = copy.deepcopy(pure_b)
        falling_m30[-31]['close'] = 25.0
        self.assertIsNone(bfl_pullback_match(falling_m30))

        # Allow red stabilizing small bullish candle (+2.5%), reject non-stabilizing bearish break & same-day limit-up (limit==1)
        red_small = copy.deepcopy(pure_b)
        red_small[-1].update(open=13.7, high=14.1, low=13.65, close=14.0, change=2.5)
        red_item = bfl_pullback_match(red_small)
        self.assertIsNotNone(red_item)
        self.assertIn('企稳小阳线', red_item['stabilizePatterns'])
        self.assertIn('不破前低', red_item['stabilizePatterns'])
        # Long lower shadow passes
        long_shadow = copy.deepcopy(pure_b)
        long_shadow[-1].update(open=13.95, high=14.0, low=13.35, close=13.90, change=-1.0)
        ls_item = bfl_pullback_match(long_shadow)
        self.assertIsNotNone(ls_item)
        self.assertIn('长下影线', ls_item['stabilizePatterns'])
        # Non-stabilizing bearish candle (breaks prev low, big body, no lower shadow) rejected
        bear_drop = copy.deepcopy(pure_b)
        bear_drop[-1].update(open=14.2, high=14.25, low=13.2, close=13.22, change=-4.5)
        self.assertIsNone(bfl_pullback_match(bear_drop))
        sealed = copy.deepcopy(pure_b)
        sealed[-1].update(limit=1)
        self.assertIsNone(bfl_pullback_match(sealed))

        # Reject if M5 <= M20 (bearish alignment)
        flat = history()
        flat[-6]['limit'] = flat[-5]['limit'] = flat[-4]['limit'] = 1
        self.assertIsNone(bfl_pullback_match(flat))

    def test_mech_low_m20_and_first_m10_trend_pullback(self):
        # Case 1 (低吸 · 大跌回踩M20): >=3 limits, big drop back to M20 (0% to +3%, never below M20)
        bars = history()
        for i, b in enumerate(bars):
            px = round(10.0 + i * 0.05, 2)
            b.update(open=px, high=px + 0.1, low=px - 0.1, close=px, change=0.5, limit=0)
        bars[-10]['limit'] = bars[-9]['limit'] = bars[-5]['limit'] = 1
        m20_base = sum(b['close'] for b in bars[-20:-1]) / 19
        # Simulate big drop (-4.5%) landing at +1.0% above M20 (within 0% to +3%) -> passes 低吸
        bars[-2].update(close=round(m20_base * 1.06, 2), high=round(m20_base * 1.07, 2), open=round(m20_base * 1.05, 2), low=round(m20_base * 1.04, 2))
        bars[-1].update(close=round(m20_base * 1.01, 2), open=round(m20_base * 1.05, 2), low=round(m20_base * 1.005, 2), high=round(m20_base * 1.055, 2), change=-4.7)
        res = evaluate(bars)
        self.assertIn('mechLow', res)
        item = res['mechLow']
        self.assertEqual(item['limitCount20'], 3)
        self.assertIn('低吸', item['categories'])
        self.assertIn('大跌回踩M20', item['lowDipTags'])
        self.assertGreaterEqual(item['gap20'], 0.0)
        self.assertLessEqual(item['gap20'], 3.0)

        # Reject if closed below M20 (even slightly, e.g. -0.5% or -1.99%)
        for mult in (0.995, 0.9801, 0.965):
            below = copy.deepcopy(bars)
            below[-1]['close'] = round(m20_base * mult, 2)
            self.assertIsNone(strategy.mech_low_match(below))

        # Reject if <3 limits in 20d
        only_two = copy.deepcopy(bars)
        only_two[-10]['limit'] = 0
        self.assertIsNone(strategy.mech_low_match(only_two))

        # Reject if any of the last 5 trading days had MA10 <= MA20
        ma_cross = copy.deepcopy(bars)
        for i in range(-15, -10):
            ma_cross[i]['close'] = 25.0
        # Force earlier bars high enough so MA20 >= MA10 around -5..-2 while current close stays >= M20
        m20_c = sum(b['close'] for b in ma_cross[-20:]) / 20
        ma_cross[-1]['close'] = round(m20_c * 1.01, 2)
        m10_5 = sum(b['close'] for b in ma_cross[-14:-4]) / 10
        m20_5 = sum(b['close'] for b in ma_cross[-24:-4]) / 20
        if m10_5 <= m20_5:
            self.assertIsNone(strategy.mech_low_match(ma_cross))
        else:
            bad_ma = copy.deepcopy(bars)
            for i in range(len(bad_ma) - 24, len(bad_ma) - 14):
                bad_ma[i]['close'] = 18.0
            self.assertIsNone(strategy.mech_low_match(bad_ma))

        # Case 2 (低吸 · 趋势首踩M10): strong uptrend riding above M5 >=5d without touching M10, first pullback to M10 (+/-3%)
        trend = history()
        px = 10.0
        for i, b in enumerate(trend):
            if i < 20:
                px = round(10.0 + i * 0.05, 2)
            elif i < 39:
                px = round(px * 1.035, 2)
            b.update(open=round(px * 0.995, 2), high=round(px * 1.03, 2), low=round(px * 0.99, 2), close=px, change=3.5, limit=0)
        trend[-12]['limit'] = trend[-10]['limit'] = trend[-5]['limit'] = 1
        m10_est = sum(b['close'] for b in trend[-10:-1]) / 9
        dip_px = round(m10_est * 0.985, 2)
        trend[-1].update(open=round(dip_px * 1.02, 2), high=round(dip_px * 1.03, 2), low=round(dip_px * 0.99, 2), close=dip_px, change=-4.0)
        t_item = strategy.mech_low_match(trend)
        self.assertIsNotNone(t_item)
        self.assertIn('低吸', t_item['categories'])
        self.assertGreaterEqual(t_item['aboveM5Streak'], 5)
        self.assertTrue(any('趋势首踩M10' in br for br in t_item['lowDipTags']))

        # Reject if NOT first pullback (previously broke below M10)
        not_first = copy.deepcopy(trend)
        not_first[-4]['low'] = round(m10_est * 0.80, 2)
        self.assertIsNone(strategy.mech_low_match(not_first))

        # Case 3 (企稳不破 · 企稳小阳站上M5 + 重心上移 + 长下影线回踩)
        stab = copy.deepcopy(bars)
        stab[-3].update(open=11.3, high=11.4, low=11.0, close=11.1, change=-3.0)
        stab[-2].update(open=11.2, high=11.55, low=11.12, close=11.45, change=3.15)
        stab[-1].update(open=11.65, high=11.82, low=11.22, close=11.75, change=2.6)
        s_item = strategy.mech_low_match(stab)
        self.assertIsNotNone(s_item)
        self.assertIn('企稳不破', s_item['categories'])
        self.assertIn('企稳小阳站上M5', s_item['stabilizeTags'])
        self.assertIn('重心上移(高低点抬高)', s_item['stabilizeTags'])
        self.assertIn('长下影线回踩', s_item['stabilizeTags'])

        # Case 4 (企稳不破 · 回踩向上跳空缺口不破 — 首次命中；重复回踩被拒；再次涨停后重置)
        gap_bars = history()
        for i, b in enumerate(gap_bars):
            px = round(10.0 + i * 0.05, 2)
            b.update(open=px, high=px + 0.08, low=px - 0.08, close=px, change=0.5, limit=0)
        gap_bars[-10]['limit'] = gap_bars[-9]['limit'] = 1
        # Gap-up limit-up at [-5] (prev high=11.8, gap low=12.2); stay above gap until [-1] without triggering prior stabilization
        gap_bars[-6].update(open=11.65, high=11.8, low=11.6, close=11.75)
        gap_bars[-5].update(open=12.3, high=12.8, low=12.2, close=12.7, change=8.0, limit=1)
        gap_bars[-4].update(open=12.7, high=12.78, low=12.5, close=12.75, change=0.4)
        gap_bars[-3].update(open=12.75, high=12.8, low=12.5, close=12.65, change=-0.8)
        gap_bars[-2].update(open=12.65, high=12.75, low=12.5, close=12.6, change=-0.4)
        gap_bars[-1].update(open=12.55, high=12.6, low=12.05, close=12.15, change=-3.5)
        g_item = strategy.mech_low_match(gap_bars)
        self.assertIsNotNone(g_item)
        self.assertEqual(g_item['daysSinceLimit'], 4)
        self.assertEqual(g_item['pullbackWindow'], '黄金3-5天')
        self.assertIn('企稳不破', g_item['categories'])
        self.assertTrue(any('回踩缺口' in t for t in g_item['stabilizeTags']))

        # Reject if > 5 trading days since latest limit-up (popularity faded)
        stale_lu = copy.deepcopy(gap_bars)
        stale_lu[-5]['limit'] = 0
        stale_lu[-7]['limit'] = 1  # 6 days ago
        self.assertIsNone(strategy.mech_low_match(stale_lu))

        # 2nd gap pullback without a new limit-up must be rejected
        gap_repeat = copy.deepcopy(gap_bars)
        gap_repeat.append(dict(date='2026-10-16', open=12.2, high=12.3, low=12.0, close=12.1, volume=1000, change=-0.4, limit=0))
        self.assertIsNone(strategy.mech_low_match(gap_repeat))

        # A new limit-up resets the round so the next pullback qualifies again
        gap_reset = copy.deepcopy(gap_bars)
        gap_reset.append(dict(date='2026-10-16', open=12.2, high=13.37, low=12.2, close=13.37, volume=1500, change=10.0, limit=1))
        gap_reset.append(dict(date='2026-10-19', open=13.2, high=13.3, low=12.05, close=12.2, volume=1200, change=-8.75, limit=0))
        self.assertIsNotNone(strategy.mech_low_match(gap_reset))

    def test_ma20_break_entry_and_rejections(self):
        bars = history()
        for i, b in enumerate(bars):
            px = round(10.0 + i * 0.05, 2)
            b.update(open=px, high=px + 0.1, low=px - 0.1, close=px, change=0.5, limit=0)
        bars[-10]['limit'] = bars[-9]['limit'] = 1
        m20_est = sum(b['close'] for b in bars[-20:-1]) / 19
        # Yesterday closed cleanly above MA20; today breaks down to ~-1.5% below MA20
        bars[-2].update(open=round(m20_est * 1.02, 2), high=round(m20_est * 1.04, 2), low=round(m20_est * 1.01, 2), close=round(m20_est * 1.03, 2), change=2.0)
        bars[-1].update(open=round(m20_est * 1.02, 2), high=round(m20_est * 1.025, 2), low=round(m20_est * 0.98, 2), close=round(m20_est * 0.985, 2), change=-4.37)
        mb = strategy.ma20_break_match(bars)
        self.assertIsNotNone(mb)
        self.assertEqual(mb['limitCount20'], 2)
        self.assertEqual(mb['recommendedPosition'], 10)
        self.assertLess(mb['gap20'], 0)
        self.assertGreaterEqual(mb['gap20'], -5.0)
        self.assertIn('ma20Break', evaluate(bars))

        # Reject if still closing above MA20
        above = copy.deepcopy(bars)
        above[-1]['close'] = round(m20_est * 1.01, 2)
        self.assertIsNone(strategy.ma20_break_match(above))

        # Reject if already below MA20 yesterday (not today's break)
        already_below = copy.deepcopy(bars)
        already_below[-2]['close'] = round(m20_est * 0.97, 2)
        self.assertIsNone(strategy.ma20_break_match(already_below))

        # Reject if broke > 5% below MA20
        crash = copy.deepcopy(bars)
        crash[-1]['close'] = round(m20_est * 0.93, 2)
        self.assertIsNone(strategy.ma20_break_match(crash))

        # Reject if < 2 limit-ups in 20d
        few_lu = copy.deepcopy(bars)
        few_lu[-10]['limit'] = 0
        self.assertIsNone(strategy.ma20_break_match(few_lu))

    def test_delayed_close_skips_when_latest_session_already_closed(self):
        # Saturday morning run for Friday's close should not fail when Friday close is already present.
        saturday=dt.datetime(2026,12,12,8,40,tzinfo=dt.timezone(dt.timedelta(hours=8)))
        fake_clock=SimpleNamespace(
            datetime=SimpleNamespace(now=lambda *args:saturday),
            date=dt.date,
            timezone=dt.timezone,
            timedelta=dt.timedelta,
        )
        cal={(dt.date(2026,11,1)+dt.timedelta(days=i)).isoformat():'3000' for i in range(41)}
        cal['2026-12-11']='3000'
        previous=dict(
            asOf='2026-12-11',
            generatedAt='2026-12-11T15:35:00+08:00',
            groups={'pullback':[],'maPullback':[],'second':[],'triple':[]},
            groupAsOf={'pullback':'2026-12-11','maPullback':'2026-12-11','second':'2026-12-11','triple':'2026-12-11'},
            groupStats={k:{'mode':'close'} for k in ('pullback','maPullback','second','triple')},
        )
        with mock.patch.object(strategy,'dt',fake_clock), mock.patch.object(strategy,'tencent_daily',return_value=cal):
            result=strategy.public_ma_pullback(previous,'close',('pullback','maPullback','second','triple'))
        self.assertEqual(result['groupAsOf']['pullback'],'2026-12-11')


if __name__=='__main__': unittest.main()
