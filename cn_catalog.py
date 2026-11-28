"""Search a validated snapshot of the Shanghai, Shenzhen and Beijing listings."""
import concurrent.futures
import functools
import json
import os
from pathlib import Path
import re
import tempfile
import unicodedata

CATALOG = Path(__file__).with_name("cn_stocks.json")
EXCHANGES = {"sh": "沪市", "sz": "深市", "bj": "北交所"}
SINA = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center."


def canonical(symbol):
    symbol = symbol.lower()
    if not symbol.isdigit():
        return symbol
    if symbol.startswith(("92", "4", "8")):
        return "bj" + symbol
    return ("sh" if symbol.startswith(("6", "5", "9")) else "sz") + symbol


def normal(text):
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


@functools.lru_cache(maxsize=1)
def _read(version):
    rows = json.loads(CATALOG.read_text(encoding="utf-8"))
    return [(symbol, name, normal(name), initials) for symbol, name, initials in rows]


def directory():
    return _read(CATALOG.stat().st_mtime_ns)


def stock_name(symbol):
    try:
        return next((name for code, name, _, _ in directory() if code == symbol), None)
    except (OSError, ValueError):
        return None


def search(query):
    query = normal(query[:64])
    if not query:
        return []
    matches = []
    for code, name, normalized, initials in directory():
        keys = (normalized, code[2:], code, initials)
        if query in keys:
            rank = 0
        elif any(key.startswith(query) for key in keys):
            rank = 1
        elif any(query in key for key in keys):
            rank = 2
        else:
            continue
        matches.append((rank, code, name))
    return [dict(symbol=code[2:], name=name, market="cn", exchange=EXCHANGES[code[:2]])
            for _, code, name in sorted(matches)]


def refresh():
    from market import fetch
    count = int(json.loads(fetch(SINA + "getHQNodeStockCount?node=hs_a")))
    if not 5000 <= count <= 20000:
        raise ValueError("Unexpected A-share count")
    def page(number):
        url = SINA + f"getHQNodeData?node=hs_a&sort=symbol&asc=1&num=100&page={number}"
        return json.loads(fetch(url))
    names = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for rows in pool.map(page, range(1, (count + 99) // 100 + 1)):
            for row in rows:
                symbol, name = row["symbol"], row["name"].strip()
                if not re.fullmatch(r"(?:bj|sh|sz)[0-9]{6}", symbol) or not name:
                    raise ValueError("Invalid listing")
                names[symbol] = name
    if len(names) != count or set(symbol[:2] for symbol in names) != set(EXCHANGES):
        raise ValueError("Incomplete A-share directory")
    source = json.loads(fetch("https://www.cninfo.com.cn/new/data/szse_stock.json"))
    initials = {row["code"]: normal(row.get("pinyin") or "") for row in source["stockList"]}
    catalog = [(code, name, initials.get(code[2:], "")) for code, name in sorted(names.items())]
    with tempfile.NamedTemporaryFile(mode="w", dir=CATALOG.parent, encoding="utf-8", delete=False) as tmp:
        json.dump(catalog, tmp, ensure_ascii=False, separators=(",", ":"))
    try:
        os.chmod(tmp.name, 0o644)
        os.replace(tmp.name, CATALOG)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    print(f"Indexed {len(catalog)} A-share listings", flush=True)


if __name__ == "__main__":
    refresh()
