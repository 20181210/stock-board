import datetime as dt
import unittest
from watch_quotes import night_session, night_snapshot


class NightQuoteTests(unittest.TestCase):
    def test_session_calendar(self):
        for stamp in ('2026-12-07T02:00:00+00:00','2026-07-06T01:00:00+00:00'):
            self.assertEqual(night_session(dt.datetime.fromisoformat(stamp)).weekday(), 6)
        for stamp in ('2026-12-06T03:00:00+00:00','2026-12-09T08:55:00+00:00','2026-12-09T01:30:00+00:00'):
            self.assertIsNone(night_session(dt.datetime.fromisoformat(stamp)))

    def test_only_actual_trade_in_current_session(self):
        data = dict(symbol='AAPL',marketStatus='Global Trading Session',
                    primaryData=dict(lastSalePrice='$352.59',percentageChange='-0.41%',isRealTime=True))
        now = dt.datetime.fromisoformat('2026-12-09T03:10:00+00:00')
        for stamp in ('Dec 8, 2026 7:59 PM ET','Dec 7, 2026 10:08 PM ET','Dec 8, 2026 10:30 PM ET'):
            data['primaryData']['lastTradeTimestamp'] = stamp
            self.assertIsNone(night_snapshot(data,'AAPL',now))
        data['primaryData']['lastTradeTimestamp']='Dec 8, 2026 10:08 PM ET'
        self.assertEqual(night_snapshot(data,'AAPL',now)['price'],352.59)
        data['marketStatus']='After-Hours'
        self.assertIsNone(night_snapshot(data,'AAPL',now))
