import datetime as dt
import unittest
from cn_volatility import aligned, board_for
from market import timestamp


class VolatilityTest(unittest.TestCase):
    def test_stock_boards(self):
        for code, board in [('sh600519','sh'),('sz000001','sz'),('sh688981','star'),('sz302132','gem'),('bj920000','bj')]:
            self.assertEqual(board_for(code),board)
        for code in ['sh000001','sh510300','sz399102','AAPL','sh900901','sz200012']:
            with self.assertRaises(ValueError):
                board_for(code)

    def test_completed_sessions_and_ipo(self):
        dates=['2026-11-23','2026-11-24','2026-11-25','2026-11-26','2026-11-27','2026-11-30','2026-12-01']
        index={d:200 for d in dates}
        stock=[dict(timestamp=timestamp(d),close=10,volume=1) for d in dates]
        rows,_,_=aligned(stock,index,dt.datetime(2026,12,1,10),5)
        self.assertEqual([r['date'] for r in rows],dates[4:6])
        self.assertEqual([r['eligible'] for r in rows],[False,True])
        rows,_,_=aligned(stock,index,dt.datetime(2026,12,1,17),5)
        self.assertEqual(rows[-1]['date'],dates[-1])

    def test_missing_index_or_stock_never_bridged(self):
        dates=['2026-11-23','2026-11-24','2026-11-25']
        stock=[dict(timestamp=timestamp(d),close=10,volume=1) for d in dates]
        index={d:200 for d in dates}
        now=dt.datetime(2026,12,1,17)
        for bars, points in [(stock,{dates[0]:200,dates[2]:210}),([stock[0],stock[2]],index)]:
            rows,_,_=aligned(bars,points,now,0)
            self.assertEqual([r['date'] for r in rows],[dates[2]])

