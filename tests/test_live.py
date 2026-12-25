import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from threading import Event
import watch_quotes as w

def quote(symbol='sh600000', stamp='20261225095959'):
    fields = [''] * 37
    fields[3:6] = ['10.2','10','10.1']
    fields[30] = stamp
    fields[33:37] = ['10.4','9.9','','140']
    return 'v_'+symbol+'="'+'~'.join(fields)+'";'

class LiveTests(unittest.TestCase):
    def setUp(self):
        w._short_quotes.cache_clear()

    @patch('watch_quotes.fetch', return_value=quote())
    def test_cache_and_day(self, fetch):
        with patch('watch_quotes.time.time', side_effect=[120.1,120.4,121.2]):
            for _ in range(3):
                q=w.quotes('cn',['600000'])['600000']
                self.assertEqual([q['price'],q['open'],q['low'],q['high'],q['dayVolume']],[10.2,10.1,9.9,10.4,14000])
        self.assertEqual(fetch.call_count,2)

    def test_concurrent(self):
        entered, release = Event(),Event()
        def slow(url):
            entered.set()
            release.wait(3)
            return quote()
        with patch('watch_quotes.fetch', side_effect=slow) as fetch, ThreadPoolExecutor(4) as pool:
            futures=[pool.submit(w.quotes,'cn',['600000']) for _ in range(4)]
            entered.wait(2)
            release.set()
            for f in futures:
                self.assertIn('600000', f.result())
            self.assertEqual(fetch.call_count,1)
            self.assertFalse(w._pending)

    @patch('watch_quotes.fetch',return_value=quote('usAAPL','2026-12-24 12:59:58'))
    def test_us(self, fetch):
        row=w.quotes('us',['AAPL'])['AAPL']
        self.assertEqual(row['sessionEnd'],780)
        self.assertEqual(row['dayVolume'],140)

    @patch('watch_quotes.fetch',side_effect=OSError('offline'))
    def test_error_does_not_block_retry(self, fetch):
        with self.assertRaises(OSError):
            w.quotes('cn',['600000'])
        self.assertFalse(w._pending)
