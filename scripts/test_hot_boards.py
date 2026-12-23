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

    def test_merge_snapshot_deduplicates_same_hour_and_appends_new_hour(self):
        existing = dict(
            meta={'002086': dict(name='东方海洋', change=5.0)},
            snapshots=[
                dict(ts='2026-12-23T10:30:00+08:00', date='2026-12-23', slot='10:30', source='live',
                     hour={'002086': 3}, day={'002086': 2}, skyrocket={}, eastmoney={}),
            ],
        )
        # Same hour (10:45) replaces 10:30 in-place
        snap_same = dict(ts='2026-12-23T10:45:00+08:00', date='2026-12-23', slot='10:45', source='live',
                         hour={'002086': 1}, day={'002086': 2}, skyrocket={'002086': 5}, eastmoney={'002086': 1})
        merged1 = hb.merge_snapshot(existing, snap_same, dict(hour=[], day=[], skyrocket=[], eastmoney=[]),
                                    {'002086': dict(name='东方海洋', change=10.02)}, snap_same['ts'])
        self.assertEqual(merged1['snapshotCount'], 1)
        self.assertEqual(merged1['snapshots'][0]['slot'], '10:45')
        self.assertEqual(merged1['meta']['002086']['change'], 10.02)

        # Next hour (11:30) appends cleanly
        snap_next = dict(ts='2026-12-23T11:30:00+08:00', date='2026-12-23', slot='11:30', source='live',
                         hour={'002086': 1, '000158': 2}, day={'000158': 1}, skyrocket={}, eastmoney={})
        merged2 = hb.merge_snapshot(merged1, snap_next, dict(hour=[], day=[], skyrocket=[], eastmoney=[]),
                                    {'000158': dict(name='常山北明', change=0.47)}, snap_next['ts'])
        self.assertEqual(merged2['snapshotCount'], 2)
        self.assertEqual([s['slot'] for s in merged2['snapshots']], ['10:45', '11:30'])


if __name__ == '__main__':
    unittest.main()
