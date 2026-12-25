"""Small quote snapshots for the watchlist, independent of chart aggregation."""
import datetime as dt
import json
import math
import re
import time
import threading
from concurrent.futures import Future
from functools import lru_cache
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from cn_catalog import canonical
from market import fetch, parse_ts, _US_SHORT


def snapshot(price, previous, as_of, source):
    price, previous = float(price), float(previous)
    if not all(math.isfinite(v) and v > 0 for v in (price, previous)) or not math.isfinite(price/previous*100):
        raise ValueError("invalid quote")
    if not re.match(r"^\d{4}-\d{2}-\d{2}", as_of):
        raise ValueError("missing quote date")
    return dict(price=price, tick=parse_ts(as_of), pct=(price / previous - 1) * 100, asOf=as_of, source=source)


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


def add_day(q, opening, high, low, volume=None, multiplier=1):
    # Day totals are snapshots, never deltas. Missing fields must not discard the price.
    try:
        opening, high, low = map(float, (opening, high, low))
        if not all(math.isfinite(x) and x > 0 for x in (opening, high, low)):
            return
        if low <= opening <= high:
            q.update(open=opening, high=max(high, q['price']), low=min(low, q['price']))
        if volume is not None:
            value = float(volume) * multiplier
            if math.isfinite(value) and value > 0:
                q['dayVolume'] = value
    except (TypeError, ValueError, OverflowError):
        pass


@lru_cache(maxsize=256)
def _short_quotes(market, codes, bucket):
    result = {}
    if market == "crypto":
        code, = codes
        rows = json.loads(fetch("https://data-api.binance.vision/api/v3/klines?interval=1d&limit=2&symbol=" + code))
        if isinstance(rows, list) and len(rows) == 2:
            bar = rows[-1]
            # The daily kline's close time is midnight in the future. Use the
            # sampling instant, and never move an old response into a new day.
            stamp = min(int(time.time()*1000), int(bar[0])+86399999)
            sampled = dt.datetime.fromtimestamp(stamp/1000, dt.timezone.utc)
            if stamp >= int(bar[0]):
                q = snapshot(bar[4], rows[-2][4], sampled.strftime('%Y-%m-%d %H:%M:%S'), "币安 · UTC 采样")
                add_day(q, bar[1], bar[2], bar[3], bar[5])
                result[code] = q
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
                add_day(q, fields[8], fields[4], fields[5])
            elif fx:
                price = float(fields[8])
                q = snapshot(price, price - float(fields[11]), fields[-1] + " " + fields[0], "新浪外汇")
                add_day(q, fields[5], fields[6], fields[7])
            else:
                stamp = fields[30]
                if market == "cn":
                    stamp = dt.datetime.strptime(stamp[:14], "%Y%m%d%H%M%S").isoformat(" ")
                q = snapshot(fields[3], fields[4], stamp, "腾讯行情")
                if market == 'us':
                    q['sessionEnd'] = 780 if dt.date.fromisoformat(stamp[:10]) in _US_SHORT else 960
                if len(fields) > 34:
                    add_day(q, fields[5], fields[33], fields[34],
                            fields[36] if len(fields) > 36 else None, 100 if market == 'cn' else 1)
            result[code] = q
        except (IndexError, ValueError, OverflowError):
            continue
    return result


# Share in-flight batches across tabs even when the upstream takes over a second.
_pending = {}
_pending_lock = threading.Lock()


def live_batch(market, codes):
    key = (market, codes)
    with _pending_lock:
        future = _pending.get(key)
        if future is None:
            future = _pending[key] = Future()
            owner = True
        else:
            owner = False
    if not owner:
        return future.result(timeout=15)
    try:
        data = _short_quotes(market, codes, int(time.time()))
        future.set_result(data)
        return data
    except Exception as exc:
        future.set_exception(exc)
        raise
    finally:
        with _pending_lock:
            _pending.pop(key, None)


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
    batch = live_batch(market, tuple(sorted(set(codes.values()))))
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
