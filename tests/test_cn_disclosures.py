import unittest
from unittest.mock import patch
from cn_disclosures import classify, event_summary, turnover_summary


class ReportsTest(unittest.TestCase):
    def setUp(self):
        self.days = ['2026-11-16','2026-11-17','2026-11-18','2026-11-19','2026-11-20','2026-11-23',
                     '2026-11-24','2026-11-25','2026-11-26','2026-11-27','2026-11-30','2026-12-01']
        self.prices = dict.fromkeys(self.days,100)
        self.index = dict(self.prices)

    def summary(self, records, simulation=False):
        return event_summary([dict(TRADE_DATE=self.days[i],EXPLANATION=s) for i,s in records],
                             self.days[-1],self.days[-1],self.prices,self.index,20,simulation)

    def test_distinct_days_direction_separate_resets(self):
        up='连续三个交易日内，涨幅偏离值累计达到20%的证券'
        down=up.replace('涨幅','跌幅')
        serious='连续10个交易日内4次出现同正向异常波动的证券'
        records=[(5,serious),(8,down),(11,up),(11,up),(11,'日换手率达到20%的前5只证券')]
        close=self.summary(records)
        self.assertEqual(close['counts'],dict(up=1,down=1,unsigned=0))
        self.assertEqual(close['ordinary']['start'],self.days[9])
        self.assertEqual(close['serious']['start'],self.days[6])
        self.assertEqual(self.summary(records,True)['ordinary'],dict(event=self.days[-1],start=None))

    def test_simulation_ages_out_tenth_day_and_does_not_count_turnover(self):
        rows=[(2,'连续3个交易日内收盘价格涨幅偏离值累计达到30%的证券'),(10,'连续三个交易日内换手率累计达到20%')]
        self.assertEqual(self.summary(rows)['counts']['up'],1)
        self.assertEqual(self.summary(rows,True)['counts']['up'],0)

    def test_combined_reason_uses_benchmark_and_never_invents_direction(self):
        reason='连续3个交易日内日收盘价涨跌幅偏离值累计达到+40%(-40%)'
        self.assertEqual(self.summary([(11,reason)])['counts']['unsigned'],1)
        self.prices[self.days[-1]]=60
        self.assertEqual(self.summary([(11,reason)])['counts']['down'],1)
        self.assertIsNone(classify('日跌幅达到15%的前5只证券'))

    @patch('cn_disclosures.turnover_series')
    def test_turnover_alignment_zero_and_missing(self,feed):
        rows=[dict(date=d,eligible=True) for d in self.days]
        feed.return_value=dict(zip(self.days[-8:],[0.1]*5+[2,3,15]))
        result=turnover_summary('sh600000',rows,0)
        self.assertEqual(result['total'],20)
        self.assertAlmostEqual(result['ratio'],20/3/0.1)
        for d in self.days[-8:-3]:feed.return_value[d]=0
        self.assertIsNone(turnover_summary('sh600000',rows,0)['ratio'])
        del feed.return_value[self.days[-2]]
        with self.assertRaises(KeyError):turnover_summary('sh600000',rows,0)

