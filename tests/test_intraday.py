import datetime as dt
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from market import aggregate, timestamp
from server import merge_intraday

DAY = timestamp('2026-12-14')
MIN = 60000


def sample(minutes, day=DAY):
    return [dict(timestamp=day + m*MIN, open=i+1, high=i+3,
                 low=i+1, close=i+2, volume=i+1) for i, m in enumerate(minutes)]


def ticks(bars):
    return [(b['timestamp']-DAY)//MIN for b in bars]


class Sessions(unittest.TestCase):
    def test_us_session(self):
        bars = sample(range(571,961))
        r = aggregate(bars, '8m', market='us')
        self.assertEqual(len(r),49)
        self.assertEqual(ticks(r)[:2],[570,578])
        self.assertEqual(r[-1]['count'],6)
        self.assertEqual(r[-1]['endTimestamp'],DAY+960*MIN)
        self.assertEqual(r[0]['volume'],36)
        self.assertEqual(r[0]['close'],9)
        hours = sample([630,690,750,810,870,930,960])
        self.assertEqual(ticks(aggregate(hours,'4h',market='us')),[570,810])
        self.assertEqual([b['count'] for b in aggregate(hours,'2h',market='us')],[2,2,2,1])
        self.assertEqual(aggregate(hours,'1h',market='us'),aggregate(hours,'60m',market='us'))

    def test_us_early_close_print(self):
        day=timestamp('2026-11-27')
        result=aggregate(sample([775,780,785],day),'5m',market='us')
        self.assertEqual(len(result),2)
        self.assertEqual(result[-1]['endTimestamp'],day+780*MIN)
        self.assertEqual(result[-1]['close'],4)
        self.assertEqual(result[-1]['volume'],5)

    def test_cn_trading_minutes(self):
        bars=sample([*range(571,691),*range(781,901)])
        r=aggregate(bars,'8m',market='cn')
        self.assertEqual(len(r),30)
        self.assertEqual(ticks(r)[14:16],[682,780])
        self.assertTrue(all(b['count']==8 for b in r))
        hours=sample([630,690,840,900])
        self.assertEqual(ticks(aggregate(hours,'1h',market='cn')),[570,630,780,840])
        self.assertEqual(ticks(aggregate(hours,'2h',market='cn')),[570,780])
        self.assertEqual(ticks(aggregate(hours,'3h',market='cn')),[570,840])
        for p in ('4h','240m','12h'):
            both=hours+sample([630,690,840,900],DAY+1440*MIN)
            self.assertEqual([b['count'] for b in aggregate(both,p,market='cn')],[4,4])

    def test_raw_window_and_missing_bars(self):
        bars=sample([576,577,578,579,581,585])
        r=aggregate(bars,'8m',market='us')
        self.assertEqual(ticks(r),[578])
        self.assertEqual(r[-1]['count'],3)
        self.assertEqual(r[-1]['endTimestamp'],DAY+585*MIN)

    def test_forex_boundary(self):
        hh=sample([60,120,180,240,300,360,420,480])
        self.assertEqual(ticks(aggregate(hh,'4h',market='fx')),[0,240])
        self.assertEqual(ticks(aggregate(hh,'2h',market='fx')),[0,120,240,360])
        self.assertEqual(ticks(aggregate(sample([1435,1440,1445]),'5m',market='fx')),[1430,1435,1440])
        self.assertEqual(ticks(aggregate(sample([0,1,2]),'1m',market='fx')),[0,1,2])

    def test_crypto_utc(self):
        self.assertEqual(ticks(aggregate(sample([0,240,480]),'4h',market='crypto')),[0,240,480])
        r=aggregate(sample([1435,1436,1437,1438,1439,1440,1441]),'7m',market='crypto')
        self.assertEqual(ticks(r),[1435,1440])

    def test_cache_updates_and_discontinuity(self):
        bars=sample([1,2,3,4,5])
        old=dict(bars=bars[:4],schema=3,intraday=True)
        fresh=[dict(b) for b in bars[1:]]
        fresh[-2]['close']+=0.1
        merged=merge_intraday(old,fresh,1)
        self.assertEqual(merged,bars[:1]+fresh)
        self.assertEqual(merge_intraday(old,bars[4:],1),bars[4:])
        fresh[0]['close']*=2
        self.assertEqual(merge_intraday(old,fresh,1),fresh)
        with self.assertRaises(ValueError):
            merge_intraday(old,bars[:2],1)
