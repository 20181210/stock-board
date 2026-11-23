"""Chart server. Run: python server.py"""
import argparse
import datetime as dt
import json
import mimetypes
import re
import secrets
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from market import aggregate, load_market, fetch, HTTP, cn_stock_name, cn_realtime_bar
import urllib.parse


def cn_suggest(query):
    """Return a small public A-share name/code suggestion list."""
    query = query.strip()[:32]
    if not query:
        return []
    url = "https://searchapi.eastmoney.com/api/suggest/get?" + urllib.parse.urlencode({
        "input": query, "type": 14, "token": "0c7e8b6f5b8c0c4f8b3e6a8c7d9e0f1a",
    })
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Referer": "https://quote.eastmoney.com/"})
    with HTTP.open(request, timeout=12) as response:
        raw = json.loads(response.read().decode("utf-8"))
    rows = raw.get("QuotationCodeTable", {}).get("Data", []) if isinstance(raw, dict) else []
    return [dict(symbol=str(row.get("Code", "")), name=str(row.get("Name", "")), market="cn")
            for row in rows if row.get("Code") and row.get("Name") and row.get("Classify") == "AStock"][:10]

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "data" / "cache"
OPINIONS = ROOT / "data" / "opinions.json"
BOARD_STATE = ROOT / "data" / "browser-state.json"
LOCKS = {}
LOCK = threading.Lock()
OPINIONS_LOCK = threading.RLock()
BOARD_STATE_LOCK = threading.RLock()


def read_board_state():
    with BOARD_STATE_LOCK:
        try:
            data = json.loads(BOARD_STATE.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}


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


def history(market, symbol, refresh=False):
    # Never use an untrusted symbol as a path.
    import hashlib
    identity = market + ":" + symbol
    key = hashlib.sha256(identity.encode()).hexdigest()
    path = CACHE / (key + ".json")
    with LOCK:
        gate = LOCKS.setdefault(key, threading.Lock())
    with gate:
        saved = None
        if path.exists():
            try:
                saved = json.loads(path.read_text(encoding="utf-8"))
            except (ValueError, OSError):
                pass
        if saved and saved.get("schema") == 3 and not refresh and time.time() - saved["fetchedAt"] < 300:
            return dict(saved, cached=True, stale=False)
        try:
            bars, meta = load_market(market, symbol)
            if not bars:
                raise ValueError("数据源未返回有效K线，请检查代码")
            # Each response is kept intact, so adjustment changes cannot mix
            # historical price bases. Multi-day grouping uses an explicit anchor.
            # Schema 3 adds canonical Chinese names for A-share codes.
            result = dict(bars=bars, meta=meta, fetchedAt=time.time(), schema=3)
            CACHE.mkdir(parents=True, exist_ok=True)
            temporary = path.with_suffix(".tmp")
            temporary.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            temporary.replace(path)
            return dict(result, cached=False, stale=False)
        except Exception as error:
            if saved:
                return dict(saved, cached=True, stale=True, warning="数据源连接失败，正在显示上次缓存：" + str(error))
            raise


class Handler(BaseHTTPRequestHandler):
    def send_json(self, payload, status=200):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            return self.send_json({"ok": True, "app": "free-chart"})
        if parsed.path == "/api/state":
            return self.send_json({"data": read_board_state()})
        if parsed.path == "/api/opinions":
            return self.send_json({"data": read_opinions()})
        if parsed.path == "/api/cn-search":
            args = parse_qs(parsed.query)
            try:
                return self.send_json({"data": cn_suggest(args.get("q", [""])[0])})
            except Exception:
                return self.send_json({"data": [], "warning": "A股名称搜索暂时不可用"})
        if parsed.path == "/api/cn-name":
            symbol = parse_qs(parsed.query).get("symbol", [""])[0].strip().lower()
            if not re.fullmatch(r"(?:(?:sh|sz|bj))?\d{6}", symbol):
                return self.send_json({"error": "A股代码无效"}, 400)
            if symbol.isdigit():
                symbol = ("sh" if symbol.startswith(("6", "5", "9")) else "bj" if symbol.startswith(("4", "8", "92")) else "sz") + symbol
            return self.send_json({"name": cn_stock_name(symbol), "symbol": symbol.upper()})
        if parsed.path == "/api/history":
            args = parse_qs(parsed.query)
            get = lambda key, default: args.get(key, [default])[0]
            market, symbol = get("market", "us"), get("symbol", "AAPL").strip()[:32]
            if market not in ("us", "cn", "fx", "crypto"):
                return self.send_json({"error": "不支持的市场"}, 400)
            try:
                result = history(market, symbol, get("refresh", "0") == "1")
                bars = list(result["bars"])
                if market == "cn":
                    realtime = cn_realtime_bar(symbol)
                    if realtime and realtime["timestamp"] > bars[-1]["timestamp"]:
                        bars.append(realtime)
                        result["warning"] = "当天K线由腾讯实时行情临时补全，收盘后请以历史数据为准。"
                        result["realtime"] = True
                period, anchor = get("period", "1"), get("anchor", "2025-01-01")
                result["data"] = aggregate(bars, period, anchor)
                result["meta"] = dict(result["meta"], firstDate=dt.datetime.fromtimestamp(bars[0]["timestamp"] / 1000, dt.timezone.utc).strftime("%Y-%m-%d"),
                    lastDate=dt.datetime.fromtimestamp(bars[-1]["timestamp"] / 1000, dt.timezone.utc).strftime("%Y-%m-%d"),
                    rawCount=len(bars), period=period, anchor=anchor)
                del result["bars"]
                return self.send_json(result)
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
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        parsed = urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            max_length = 1_000_000 if parsed.path == "/api/state" else 10_000
            if not 0 < length <= max_length:
                raise ValueError("请求内容无效")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("请求内容无效")
            if parsed.path == "/api/state":
                write_board_state(payload)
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
