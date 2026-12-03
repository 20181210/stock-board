import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import server
from market import aggregate

class SyncTests(unittest.TestCase):
    def test_independent_edits_and_legacy_initialization(self):
        key = 'guanshi:annotations:us:TST'
        a = {'id':'a','points':[]}
        b = {'id':'b','points':[]}
        with tempfile.TemporaryDirectory() as folder, patch.object(server,'BOARD_STATE',Path(folder)/'board.json'):
            def apply(op, **fields):
                server.patch_board_state(dict(key=key,op=op,**fields))
            apply('init',rows=[a])
            apply('add',id='b',row=b)
            apply('remove',id='a')
            apply('edit',id='a',row=a)
            apply('init',rows=[a])
            server.patch_board_state(dict(key='guanshi:session',op='set',value='{}'))
            self.assertEqual(json.loads(server.read_board_state()[key]),[b])
            apply('remove',id='b')
            apply('init',rows=[a,b])
            self.assertEqual(json.loads(server.read_board_state()[key]),[])
    def test_daily_history_does_not_depend_on_multiday_anchor(self):
        bar = dict(timestamp=1000,open=1,close=1,high=1,low=1,volume=0)
        self.assertEqual(aggregate([bar],'1','2050-01-01')[0]['timestamp'],1000)

