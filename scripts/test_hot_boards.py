import unittest
import update_hot_boards as hb


class HotBoardsTests(unittest.TestCase):
    def test_parse_ths_list_extracts_fields_and_deduplicates(self):
        payload = dict(data=dict(stock_list=[
            dict(order=2, code='2086', name='东方海洋', rise_and_fall='10.0159', rate='833921.0',
                 tag=dict(popularity_tag='持续上榜', concept_tag=['预制菜', '海参', '冷链', '多余'])),
            dict(order=1, code='000158', name='常山北明', rise_and_fall=0.4658, rate=7416959,
                 tag=dict(popularity_tag='持续上榜', concept_tag=['华为昇腾'])),
            dict(order=3, code='000158', name='重复', rise_and_fall=0, rate=100, tag={}),
        ]))
        rows = hb.parse_ths_list(payload, limit=10)
        self.assertEqual([r['code'] for r in rows], ['000158', '002086'])
        self.assertEqual(rows[1]['change'], 10.02)
        self.assertEqual(rows[1]['concepts'], ['预制菜', '海参', '冷链'])

    def test_parse_ths_plate_list_extracts_sector_and_etf_fields(self):
        payload = dict(data=dict(plate_list=[
            dict(order=2, code='886054', name='光刻机', rise_and_fall='-0.998', rate='37911.5',
                 tag='2家涨停', hot_tag='10天9次上榜', hot_rank_chg=1,
                 etf_name='科创半导体设备ETF', etf_product_id='588710', etf_rise_and_fall=-3.4704),
            dict(order=1, code='886069', name='人形机器人', rise_and_fall=-3.1635, rate='55472.5',
                 tag='1家涨停', hot_tag='连续49天上榜', hot_rank_chg=0,
                 etf_name='机器人ETF', etf_product_id='159213', etf_rise_and_fall='-2.7523'),
        ]))
        rows = hb.parse_ths_plate_list(payload, limit=10)
        self.assertEqual([r['code'] for r in rows], ['886069', '886054'])
        self.assertEqual(rows[0]['hotTag'], '连续49天上榜')
        self.assertEqual(rows[0]['etfName'], '机器人ETF')
        self.assertEqual(rows[0]['etfChange'], -2.75)
        self.assertEqual(rows[1]['change'], -1.0)

    def test_merge_snapshot_deduplicates_same_hour_and_drops_eastmoney(self):
        existing = dict(
            meta={'002086': dict(name='东方海洋', change=5.0)},
            snapshots=[
                dict(ts='2026-12-23T10:30:00+08:00', date='2026-12-23', slot='10:30', source='live',
                     hour={'002086': 3}, day={'002086': 2}, skyrocket={}, eastmoney={'002086': 1}),
            ],
        )
        snap_same = dict(ts='2026-12-23T10:45:00+08:00', date='2026-12-23', slot='10:45', source='live',
                         hour={'002086': 1}, day={'002086': 2}, skyrocket={'002086': 5},
                         concept={'886069': 1}, industry={'881155': 1})
        merged1 = hb.merge_snapshot(existing, snap_same,
                                    dict(day=[], hour=[], skyrocket=[], concept=[], industry=[]),
                                    {'002086': dict(name='东方海洋', change=10.02)}, snap_same['ts'])
        self.assertEqual(merged1['version'], 2)
        self.assertEqual(merged1['boards'], ['day', 'hour', 'skyrocket', 'concept', 'industry'])
        self.assertEqual(merged1['snapshotCount'], 1)
        self.assertNotIn('eastmoney', merged1['snapshots'][0])
        self.assertNotIn('eastmoney', merged1['latest'])
        self.assertEqual(merged1['snapshots'][0]['concept']['886069'], 1)
        self.assertEqual(merged1['snapshots'][0]['industry']['881155'], 1)

        snap_next = dict(ts='2026-12-23T11:30:00+08:00', date='2026-12-23', slot='11:30', source='live',
                         hour={'002086': 1, '000158': 2}, day={'000158': 1}, skyrocket={}, concept={}, industry={})
        merged2 = hb.merge_snapshot(merged1, snap_next,
                                    dict(day=[], hour=[], skyrocket=[], concept=[], industry=[]),
                                    {'000158': dict(name='常山北明', change=0.47)}, snap_next['ts'])
        self.assertEqual(merged2['snapshotCount'], 2)
        self.assertEqual([s['slot'] for s in merged2['snapshots']], ['10:45', '11:30'])


if __name__ == '__main__':
    unittest.main()
