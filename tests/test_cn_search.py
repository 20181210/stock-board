from unittest import TestCase, mock
from cn_catalog import canonical, search


class SearchTests(TestCase):
    @mock.patch("cn_catalog.directory", return_value=[
        ("sz000002", "万 科Ａ", "万科a", "wka"),
        ("sh600000", "浦发银行", "浦发银行", "pfyh"),
        ("bj920185", "贝特瑞", "贝特瑞", "btr"),
    ])
    def test_name_fragment_code_and_initials(self, _):
        for query, symbol in [("万科a", "000002"), ("银行", "600000"),
                              (" BJ920185 ", "920185"), ("BTR", "920185")]:
            self.assertEqual(search(query)[0]["symbol"], symbol)
        self.assertEqual(search("不存在"), [])

    def test_market_prefix(self):
        for code, expected in [("920185", "bj920185"), ("600519", "sh600519"),
                               ("300750", "sz300750"), ("SH000001", "sh000001")]:
            self.assertEqual(canonical(code), expected)
