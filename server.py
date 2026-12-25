"""Chart server. Run: python server.py"""
import argparse
import bisect
import datetime as dt
import gzip
import json
import mimetypes
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from watch_quotes import quotes, us_overnight
from market import (aggregate, load_market, load_intraday, is_intraday, intraday_base,
                    period_minutes, parse_period, cn_stock_name, cn_realtime_bar, us_stock_name)
from cn_volatility import snapshot as cn_volatility_snapshot
from cn_catalog import canonical, search as cn_suggest

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "data" / "cache"
OPINIONS = ROOT / "data" / "opinions.json"
BOARD_STATE = ROOT / "data" / "browser-state.json"
LOCKS = {}
LOCK = threading.Lock()
OPINIONS_LOCK = threading.RLock()
BOARD_STATE_LOCK = threading.RLock()
LEGACY_RETIRED = "guanshi:legacy-drawings-retired"


def read_board_state():
    with BOARD_STATE_LOCK:
        try:
            data = json.loads(BOARD_STATE.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        if not isinstance(data, dict):
            raise ValueError("服务器设置文件格式无效")
        return data


def write_board_state(data):
    if not isinstance(data, dict) or len(data) > 500 or any(
        not isinstance(key, str) or not key.startswith("guanshi:") or len(key) > 200
        or not isinstance(value, str) or len(value) > 200_000
        for key, value in data.items()
    ):
        raise ValueError("看盘设置数据无效")
    with BOARD_STATE_LOCK:
        BOARD_STATE.parent.mkdir(parents=True, exist_ok=True)
        temporary = BOARD_STATE.with_suffix(".tmp")
        temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(BOARD_STATE)


def patch_board_state(payload):
    """Apply changes under the same lock as the atomic on-disk replacement."""
    key, op = payload.get("key"), payload.get("op")
    if not isinstance(key, str) or not key.startswith("guanshi:"):
        raise ValueError("无效的设置名称")
    with BOARD_STATE_LOCK:
        data = read_board_state()
        if data.get(LEGACY_RETIRED) == "true":
            if key == LEGACY_RETIRED or key.startswith("guanshi:drawings:"):
                return
            if key.startswith("guanshi:annotations:") and op == "init":
                return
        if key.startswith("guanshi:annotations:"):
            rows = json.loads(data.get(key, "[]"))
            if op == "init":
                if key in data:
                    return
                rows = payload.get("rows")
                if not isinstance(rows, list) or not all(isinstance(row, dict) and isinstance(row.get("id"), str) for row in rows):
                    raise ValueError("画线格式无效")
            elif op in ("add", "edit", "remove"):
                ident = payload.get("id")
                if not isinstance(ident, str) or not ident:
                    raise ValueError("画线编号无效")
                by_id = {row["id"]: row for row in rows}
                if op == "remove":
                    by_id.pop(ident, None)
                else:
                    row = payload.get("row")
                    if not isinstance(row, dict) or row.get("id") != ident or not isinstance(row.get("points"), list):
                        raise ValueError("画线格式无效")
                    if op == "add" or ident in by_id:
                        by_id[ident] = row
                rows = list(by_id.values())
            else:
                raise ValueError("无效的画线操作")
            data[key] = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
        elif op == "set":
            data[key] = payload.get("value")
        else:
            raise ValueError("无效的设置操作")
        write_board_state(data)


def read_opinions():
    """Read the project-local opinion knowledge base, oldest first."""
    with OPINIONS_LOCK:
        try:
            rows = json.loads(OPINIONS.read_text(encoding="utf-8"))
            return rows if isinstance(rows, list) else []
        except (OSError, ValueError):
            return []


def write_opinions(rows):
    """Atomically save the project-local opinion knowledge base."""
    with OPINIONS_LOCK:
        OPINIONS.parent.mkdir(parents=True, exist_ok=True)
        temporary = OPINIONS.with_suffix(".tmp")
        temporary.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(OPINIONS)


def create_opinion(payload):
    content = str(payload.get("content", "")).strip()
    source = str(payload.get("source", "")).strip()
    if not content or not source:
        raise ValueError("观点内容和来源均不能为空")
    if len(content) > 2000 or len(source) > 300:
        raise ValueError("观点内容最多2000字，来源最多300字")
    with OPINIONS_LOCK:
        rows = read_opinions()
        opinion = dict(id=secrets.token_urlsafe(12), content=content, source=source,
                       createdAt=dt.datetime.now(dt.timezone.utc).isoformat(), voided=False, voidedAt=None)
        rows.append(opinion)
        write_opinions(rows)
        return opinion


def set_opinion_voided(opinion_id, voided):
    with OPINIONS_LOCK:
        rows = read_opinions()
        for opinion in rows:
            if opinion.get("id") == opinion_id:
                opinion["voided"] = voided
                opinion["voidedAt"] = dt.datetime.now(dt.timezone.utc).isoformat() if voided else None
                write_opinions(rows)
                return opinion
    raise ValueError("未找到该观点")


# Keep source candles, never pre-aggregated samples. A longer rolling window
# improves long EMA warm-up without injecting synthetic or differently adjusted bars.
MAX_NATIVE = 24000
MAX_CHART = 5000


def merge_intraday(saved, incoming, base):
    if not saved or not saved.get("intraday") or saved.get("schema") not in (3, 4):
        return incoming
    if saved.get("meta", {}).get("baseMinutes", base) != base:
        return incoming
    older = saved.get("bars") or []
    if not older or not incoming:
        return incoming
    if incoming[-1]["timestamp"] < older[-1]["timestamp"]:
        raise ValueError("分时数据源返回的时间落后于缓存")
    if incoming[0]["timestamp"] <= older[0]["timestamp"]:
        return incoming[-MAX_NATIVE:]
    # Require a real overlap and a consistent price basis. If the feed has
    # advanced beyond our cache, do not bridge a hole with phantom candles.
    start = incoming[0]["timestamp"]
    cut = bisect.bisect_left(older, start, key=lambda b: b["timestamp"])
    if cut == len(older) or older[cut]["timestamp"] != start:
        return incoming
    shared = [(a, b) for a, b in zip(older[cut:cut+16], incoming)
              if a["timestamp"] == b["timestamp"] and a["timestamp"] < older[-1]["timestamp"]]
    if any(abs(a["close"] / b["close"] - 1) > 0.005 for a, b in shared):
        return incoming
    return (older[:cut] + incoming)[-MAX_NATIVE:]


def history(market, symbol, period="1", refresh=False):
    # Never use an untrusted symbol as a path.
    import hashlib
    intraday = is_intraday(period)
    identity = market + ":" + symbol
    if intraday:
        unit, size = parse_period(period)
        base = intraday_base(market, period_minutes(unit, size))
        identity += ":intraday:" + str(base)
    key = hashlib.sha256(identity.encode()).hexdigest()
    path = CACHE / (key + ".json")
    ttl = 45 if intraday else 300
    schema = 4 if intraday else 3
    with LOCK:
        gate = LOCKS.setdefault(key, threading.Lock())
    with gate:
        saved = None
        if path.exists():
            try:
                saved = json.loads(path.read_text(encoding="utf-8"))
            except (ValueError, OSError):
                pass
        if saved and saved.get("schema") == schema and not refresh and time.time() - saved["fetchedAt"] < ttl:
            return dict(saved, cached=True, stale=False)
        try:
            if intraday:
                recent = (saved or {}).get("bars") or []
                incremental = (market == "crypto" and len(recent) >= 3000 and
                               time.time()*1000 - recent[-1]["timestamp"] < base*60000*950)
                bars, meta = load_intraday(market, symbol, base, incremental=incremental)
                bars = merge_intraday(saved, bars, base)
                meta.update(baseMinutes=base)
            else:
                bars, meta = load_market(market, symbol)
            if not bars:
                raise ValueError("数据源未返回有效K线，请检查代码")
            result = dict(bars=bars, meta=meta, fetchedAt=time.time(), schema=schema, intraday=intraday)
            CACHE.mkdir(parents=True, exist_ok=True)
            temporary = path.with_suffix(".tmp")
            temporary.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            temporary.replace(path)
            return dict(result, cached=False, stale=False)
        except Exception as error:
            if saved and saved.get("bars"):
                if intraday:
                    oldmeta = dict(saved["meta"], baseMinutes=base)
                    if saved.get("schema") != schema:
                        oldmeta["notice"] = "旧缓存已按交易时段重新分组，等待数据源更新。"
                    saved = dict(saved, meta=oldmeta)
                return dict(saved, cached=True, stale=True, warning="数据源连接失败，正在显示上次缓存：" + str(error))
            raise


class Handler(BaseHTTPRequestHandler):
    def send_json(self, payload, status=200, compress=False):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        if compress:
            self.send_header("Vary", "Accept-Encoding")
            accept = self.headers.get("Accept-Encoding", "")
            if len(raw) >= 16384 and re.search(r"(?:^|,)\s*gzip\s*(?:,|$)", accept, re.I):
                raw = gzip.compress(raw, compresslevel=1)
                self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/watch-quotes":
            query = parse_qs(parsed.query)
            try:
                data = quotes(query.get("market", [""])[0], query.get("symbol", []))
                return self.send_json({"quotes": data})
            except ValueError as error:
                return self.send_json({"error": str(error)}, 400)
            except Exception:
                return self.send_json({"error": "报价源暂时不可用"}, 502)
        if parsed.path == "/api/us-overnight":
            symbol = parse_qs(parsed.query).get("symbol", [""])[0]
            try:
                return self.send_json(us_overnight(symbol))
            except ValueError:
                return self.send_json({"error": "代码或报价格式无效"}, 400)
            except OSError:
                return self.send_json({"error": "夜盘报价源暂时不可用"}, 502)
        if parsed.path == "/api/health":
            return self.send_json({"ok": True, "app": "free-chart"})
        if parsed.path == "/api/state":
            try:
                return self.send_json({"data": read_board_state()})
            except (OSError, ValueError):
                return self.send_json({"error": "服务器设置读取失败"}, 503)
        if parsed.path == "/api/opinions":
            return self.send_json({"data": read_opinions()})
        if parsed.path == "/api/cn-volatility":
            args = parse_qs(parsed.query)
            symbol = args.get("symbol", [""])[0]
            try:
                return self.send_json(cn_volatility_snapshot(symbol, history))
            except ValueError as error:
                return self.send_json({"error": str(error)}, 400)
            except Exception:
                return self.send_json({"error": "个股或基准指数行情暂时不可用，请稍后重试"}, 503)
        if parsed.path == "/api/cn-search":
            args = parse_qs(parsed.query)
            try:
                return self.send_json({"data": cn_suggest(args.get("q", [""])[0])})
            except (ValueError, OSError):
                return self.send_json({"error": "A股名录暂时不可用，请稍后重试"}, 503)
        if parsed.path == "/api/cn-name":
            symbol = parse_qs(parsed.query).get("symbol", [""])[0].strip().lower()
            if not re.fullmatch(r"(?:(?:sh|sz|bj))?\d{6}", symbol):
                return self.send_json({"error": "A股代码无效"}, 400)
            symbol = canonical(symbol)
            return self.send_json({"name": cn_stock_name(symbol), "symbol": symbol.upper()})
        if parsed.path == "/api/us-name":
            symbol = parse_qs(parsed.query).get("symbol", [""])[0].strip().upper()[:24]
            if not re.fullmatch(r"\.?[A-Z][A-Z0-9.\-]{0,19}", symbol):
                return self.send_json({"error": "美股代码无效"}, 400)
            try:
                name = us_stock_name(symbol)
            except Exception:
                name = None
            return self.send_json({"name": name, "symbol": symbol})
        if parsed.path == "/api/history":
            args = parse_qs(parsed.query)
            get = lambda key, default: args.get(key, [default])[0]
            market, symbol = get("market", "us"), get("symbol", "AAPL").strip()[:32]
            if market not in ("us", "cn", "fx", "crypto"):
                return self.send_json({"error": "不支持的市场"}, 400)
            period, anchor = get("period", "1"), get("anchor", "2025-01-01")
            try:
                parse_period(period)
            except ValueError as error:
                return self.send_json({"error": str(error)}, 400)
            try:
                result = history(market, symbol, period, get("refresh", "0") == "1")
                bars = list(result["bars"])
                # The provisional daily realtime bar only belongs on daily views;
                # intraday feeds already carry the latest in-session bar.
                if market == "cn" and not result.get("intraday"):
                    realtime = cn_realtime_bar(symbol)
                    if realtime and realtime["timestamp"] > bars[-1]["timestamp"]:
                        bars.append(realtime)
                        result["warning"] = "当天K线由腾讯实时行情临时补全，收盘后请以历史数据为准。"
                        result["realtime"] = True
                result["data"] = aggregate(bars, period, anchor, market=market)
                if not result["data"]:
                    raise ValueError("所选时段无有效K线")
                if result.get("intraday"):
                    result["data"] = result["data"][-MAX_CHART:]
                    result["meta"] = dict(result["meta"], timeLabel={
                        "us": "美东时间", "cn": "北京时间", "crypto": "UTC", "fx": "新浪报价时间"
                    }[market], timeBasis="open", chartCount=len(result["data"]))

                if not result.get("intraday"):
                    # Used to replace the current day's volume in a composite candle.
                    result["data"][-1]["dayVolume"] = bars[-1]["volume"]
                bounds = result["data"] if result.get("intraday") else bars
                result["meta"] = dict(result["meta"],
                    firstDate=dt.datetime.fromtimestamp(bounds[0]["timestamp"]/1000, dt.timezone.utc).date().isoformat(),
                    lastDate=dt.datetime.fromtimestamp(bounds[-1]["timestamp"]/1000, dt.timezone.utc).date().isoformat(),
                    rawCount=len(bars), period=period, anchor=anchor)
                del result["bars"]
                return self.send_json(result, compress=True)
            except ValueError as error:
                return self.send_json({"error": str(error)}, 400)
            except Exception as error:
                return self.send_json({"error": "免费数据源暂时不可用，请稍后重试或导入CSV。" + str(error)}, 502)
        relative = "index.html" if parsed.path == "/" else parsed.path.lstrip("/")
        path = (ROOT / "public" / relative).resolve()
        if (ROOT / "public").resolve() not in path.parents or not path.is_file():
            self.send_error(404)
            return
        raw = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", (mimetypes.guess_type(str(path))[0] or "application/octet-stream") + "; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        # Static assets change on deploy; always revalidate so a browser cannot
        # keep showing an older chart script with different colors.
        self.send_header("Cache-Control", "no-cache, max-age=0")
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        parsed = urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            max_length = 1_000_000 if parsed.path in ("/api/state", "/api/state-patch") else 10_000
            if not 0 < length <= max_length:
                raise ValueError("请求内容无效")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("请求内容无效")
            if parsed.path == "/api/state-patch":
                patch_board_state(payload)
                return self.send_json({"ok": True})
            if parsed.path == "/api/state":
                # Older tabs still send full snapshots. Protect migrated drawings.
                with BOARD_STATE_LOCK:
                    existing = read_board_state()
                    settings = {k: v for k, v in payload.items() if not k.startswith("guanshi:annotations:")}
                    if existing.get(LEGACY_RETIRED) == "true":
                        settings = {k: v for k, v in settings.items() if k != LEGACY_RETIRED and not k.startswith("guanshi:drawings:")}
                    write_board_state({**existing, **settings})
                return self.send_json({"ok": True, "count": len(payload)})
            if parsed.path == "/api/opinions":
                return self.send_json({"data": create_opinion(payload)}, 201)
            match = re.fullmatch(r"/api/opinions/([A-Za-z0-9_-]{8,80})/(void|restore)", parsed.path)
            if match:
                return self.send_json({"data": set_opinion_voided(match.group(1), match.group(2) == "void")})
            self.send_json({"error": "未找到接口"}, 404)
        except (ValueError, json.JSONDecodeError) as error:
            self.send_json({"error": str(error)}, 400)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print("Free Chart: http://%s:%s" % (args.host, args.port), flush=True)
    server.serve_forever()
