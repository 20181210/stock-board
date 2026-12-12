"""Small quote snapshots for the watchlist, independent of chart aggregation."""
import datetime as dt
import json
import math
import re
import time
from functools import lru_cache
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from cn_catalog import canonical
from market import fetch


def snapshot(price, previous, as_of, source):
    price, previous = float(price), float(previous)
    if not all(math.isfinite(v) and v > 0 for v in (price, previous)):
        raise ValueError("invalid quote")
    if not re.match(r"^\d{4}-\d{2}-\d{2}", as_of):
        raise ValueError("missing quote date")
    return dict(price=price, pct=(price / previous - 1) * 100, asOf=as_of, source=source)


def feed_code(market, symbol):
    if market == "cn" and re.fullmatch(r"(?:(?:SH|SZ|BJ))?\d{6}", symbol):
        return canonical(symbol)
    if market == "us" and re.fullmatch(r"\.?[A-Z][A-Z0-9.\-]{0,19}", symbol):
        symbol = re.sub(r"\.(OQ|N|A)$", "", symbol)
        return "us" + {"SPX": ".INX", ".SPX": ".INX"}.get(symbol, symbol)
    if market == "fx" and re.fullmatch(r"[A-Z]{6}", symbol):
        return "hf_XAU" if symbol == "XAUUSD" else "fx_s" + symbol.lower()
    if market == "crypto" and re.fullmatch(r"[A-Z0-9]{5,22}", symbol):
        return symbol
    raise ValueError("标的代码无效")


@lru_cache(maxsize=256)
def _short_quotes(market, codes, bucket):
    result = {}
    if market == "crypto":
        code, = codes
        rows = json.loads(fetch("https://data-api.binance.vision/api/v3/klines?interval=1d&limit=2&symbol=" + code))
        if isinstance(rows, list) and len(rows) == 2:
            date = dt.datetime.fromtimestamp(rows[-1][0]/1000, dt.timezone.utc).date().isoformat()
            result[code] = snapshot(rows[-1][4], rows[-2][4], date, "币安 · UTC 日线")
        return result
    fx = market == "fx"
    url = "https://hq.sinajs.cn/list=" if fx else "https://qt.gtimg.cn/q="
    pattern = r'(?:var hq_str_|v_)([A-Za-z0-9_.-]+)="([^"]*)";'
    for code, value in re.findall(pattern, fetch(url + ",".join(codes))):
        if code not in codes:
            continue
        fields = value.split("," if fx else "~")
        try:
            if code == "hf_XAU":
                q = snapshot(fields[0], fields[7], fields[12] + " " + fields[6], "新浪现货黄金")
            elif fx:
                price = float(fields[8])
                q = snapshot(price, price - float(fields[11]), fields[-1] + " " + fields[0], "新浪外汇")
            else:
                stamp = fields[30]
                if market == "cn":
                    stamp = dt.datetime.strptime(stamp[:14], "%Y%m%d%H%M%S").isoformat(" ")
                q = snapshot(fields[3], fields[4], stamp, "腾讯行情")
            result[code] = q
        except (IndexError, ValueError, OverflowError):
            continue
    return result


def quotes(market, symbols):
    if market not in ("us", "cn", "fx", "crypto") or not 1 <= len(symbols) <= (1 if market == "crypto" else 40):
        raise ValueError("报价请求范围无效")
    codes = {}
    for symbol in symbols:
        try:
            codes[symbol] = feed_code(market, symbol)
        except ValueError:
            continue
    if not codes:
        return {}
    batch = _short_quotes(market, tuple(sorted(set(codes.values()))), int(time.time() // 30))
    return {s: batch[code] for s, code in codes.items() if code in batch}

NEW_YORK = ZoneInfo("America/New_York")
US_INDICES = {"NDX", "IXIC", "SPX", "INX", "DJI"}


def night_session(moment):
    local = moment.astimezone(NEW_YORK)
    minute = local.hour * 60 + local.minute
    if minute >= 21 * 60:
        start = local.date()
    elif minute < 3 * 60 + 55:
        start = local.date() - dt.timedelta(days=1)
    else:
        return None
    return start if start.weekday() in (6, 0, 1, 2, 3) else None


def night_snapshot(data, symbol, now):
    if data.get("symbol") != symbol or data.get("marketStatus") != "Global Trading Session":
        return None
    trade = data.get("primaryData") or {}
    try:
        stamp = dt.datetime.strptime(trade["lastTradeTimestamp"], "%b %d, %Y %I:%M %p ET").replace(tzinfo=NEW_YORK)
        session = night_session(now)
        if session is None or night_session(stamp) != session or stamp > now:
            return None
        price = float(trade["lastSalePrice"].replace("$", "").replace(",", ""))
        if not math.isfinite(price) or price <= 0:
            return None
    except (ValueError, TypeError, KeyError, AttributeError):
        return None
    percent = str(trade.get("percentageChange", ""))
    pct = float(percent[:-1]) if re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]+)?)%", percent) else None
    return dict(price=price, pct=pct, asOf=stamp.isoformat(), realTime=trade.get("isRealTime") is True)


@lru_cache(maxsize=256)
def _night_data(symbol, bucket):
    for asset in ("stocks", "etf"):
        url = f"https://api.nasdaq.com/api/quote/{symbol}/info?assetclass={asset}"
        try:
            with urlopen(Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"}), timeout=5) as response:
                payload = json.load(response)
        except HTTPError as exc:
            if exc.code == 404:
                continue
            raise
        except (ValueError, UnicodeError) as exc:
            raise OSError("Invalid Nasdaq response") from exc
        if not isinstance(payload, dict):
            raise OSError("Invalid Nasdaq response")
        data = payload.get("data")
        if data and data.get("symbol") == symbol:
            return data
        if (payload.get("status") or {}).get("rCode") not in (200, 400, 404):
            raise OSError("Nasdaq quote unavailable")
    return {}


def us_overnight(raw):
    symbol = re.sub(r"\.(OQ|N)$", "", raw.strip().upper())
    if not re.fullmatch(r"\.?[A-Z][A-Z0-9.\-]{0,19}", symbol):
        raise ValueError("美股代码无效")
    if symbol.startswith(".") or symbol in US_INDICES:
        return {"state": "unsupported"}
    now = dt.datetime.now(dt.timezone.utc)
    if night_session(now) is None:
        return {"state": "closed"}
    data = _night_data(symbol, int(now.timestamp() // 60))
    row = night_snapshot(data, symbol, dt.datetime.now(dt.timezone.utc))
    return {"state": "quote", **row} if row else {"state": "unavailable"}
