"""Published exchange trading disclosures and dated daily turnover for the A-share calculator."""
import bisect
import datetime as dt
import functools
import json
import logging
import math
import re
import time
from urllib.parse import urlencode

from market import fetch

START = "2026-07-06"
REPORT_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get?"
FIELDS = "SECUCODE,TRADE_DATE,EXPLANATION,CHANGE_TYPE,TRADE_ID"


def report_page(condition, page=1, size=100):
    params = dict(reportName="RPT_DAILYBILLBOARD_DETAILS", columns=FIELDS, filter=condition,
                  pageNumber=page, pageSize=size, sortColumns="TRADE_DATE,TRADE_ID", sortTypes="-1,-1")
    data = json.loads(fetch(REPORT_URL + urlencode(params)))
    if data.get("code") == 9201 and data.get("message") == "返回数据为空":
        return [], 0, 0
    if data.get("success") is not True:
        raise ValueError("公开信息查询失败")
    result = data["result"]
    return result["data"], int(result["pages"]), int(result["count"])


@functools.lru_cache(maxsize=64)
def published_through(exchange, end, cache_slot):
    rows, _, _ = report_page(f'(MARKET="{exchange}")(TRADE_DATE<=\'{end}\')', size=1)
    return rows[0]["TRADE_DATE"][:10] if rows else None


@functools.lru_cache(maxsize=384)
def stock_reports(code, end, slot):
    exchange = code[:2].upper()
    sec = code[2:] + "." + exchange
    coverage = published_through(exchange, end, slot)
    if not coverage:
        raise ValueError("尚无可核对的交易公开信息")
    condition = f'(SECUCODE="{sec}")(TRADE_DATE>=\'{START}\')(TRADE_DATE<=\'{coverage}\')'
    rows, pages, count = report_page(condition)
    for page in range(2, pages + 1):
        more, _, _ = report_page(condition, page)
        rows.extend(more)
    if len(rows) != count or len({r["TRADE_ID"] for r in rows}) != count:
        raise ValueError("披露分页不完整")
    for row in rows:
        day = dt.date.fromisoformat(row["TRADE_DATE"][:10]).isoformat()
        if row["SECUCODE"] != sec or not START <= day <= coverage or not row["EXPLANATION"]:
            raise ValueError("公开信息代码或日期不符")
    return coverage, rows


def classify(reason):
    if "严重异常" in reason or re.search(r"连续(?:10|十|30|三十)个交易日内", reason):
        return "serious"
    if re.search(r"(?:3|三)个(?:有成交的)?交易日", reason):
        if "换手率" in reason:
            return "turnover"
        if "偏离" in reason:
            if "涨跌幅" in reason:
                return "unsigned"
            if "涨幅" in reason:
                return "up"
            if "跌幅" in reason:
                return "down"
    if "异常波动" in reason or "偏离值累计" in reason:
        return "unclassified"
    return None


def resolve_direction(day, dates, prices, index, threshold, previous):
    # Some Beijing disclosures give both thresholds. Only resolve an actual
    # disclosed event, using its cumulative deviation, never its last-day return.
    pos = bisect.bisect_left(dates, day)
    if pos == len(dates) or dates[pos] != day:
        return "unsigned"
    found = set()
    for start in range(pos, max(-1, pos - 3), -1):
        if start == 0 or dates[start] <= previous or dates[start] not in prices:
            break
        base = dates[start - 1]
        if base not in prices:
            break
        deviation = 100 * (prices[day] / prices[base] - index[day] / index[base])
        if abs(deviation) >= threshold - 1e-9:
            found.add("up" if deviation > 0 else "down")
    return found.pop() if len(found) == 1 else "unsigned"


def event_summary(raw, coverage, end, prices, index, threshold, next_session=False):
    cutoff = end if next_session else None
    market_days = sorted(d for d in index if d <= end)
    traded = sorted(d for d in prices if d <= end)
    events = {}
    for r in raw:
        kind = classify(r["EXPLANATION"])
        if kind == "unclassified":
            raise ValueError("披露原因待核对")
        if kind:
            events.setdefault(r["TRADE_DATE"][:10], set()).add(kind)
    last_normal = ""
    history = []
    for day, kinds in sorted(events.items()):
        if "unsigned" in kinds:
            kinds.discard("unsigned")
            kinds.add(resolve_direction(day, market_days, prices, index, threshold, last_normal))
        if kinds - {"serious"}:
            last_normal = day
        history.append((day,kinds))
    def reset(kind):
        applicable = [d for d, kinds in history if (("serious" in kinds) if kind == "long" else bool(kinds - {"serious"}))
                      and (d < end or d == cutoff)]
        if not applicable:
            return None
        day = applicable[-1]
        pos = bisect.bisect_right(traded, day)
        return dict(event=day, start=traded[pos] if pos < len(traded) else None)
    ordinary, serious = reset("short"), reset("long")
    count_days = set(market_days[-(9 if next_session else 10):])
    recent = [(day,kinds) for day,kinds in history if day in count_days and (not serious or day > serious["event"])]
    counts = {side:sum(side in kinds for _,kinds in recent) for side in ("up","down","unsigned")}
    return dict(ordinary=ordinary, serious=serious, counts=counts,
                today=sorted(events.get(end, set())), coverage=coverage, complete=coverage == end)


@functools.lru_cache(maxsize=256)
def turnover_series(code, start, end, slot):
    params = dict(code="cn_"+code[2:], start=start.replace("-",""), end=end.replace("-",""),
                  stat=0, order="D", period="d", rt="json")
    payload = json.loads(fetch("https://q.stock.sohu.com/hisHq?" + urlencode(params)))
    if len(payload) != 1 or payload[0].get("status") != 0 or payload[0].get("code") != "cn_"+code[2:]:
        raise ValueError("换手率历史行情不可用")
    rates = {}
    for row in payload[0]["hq"]:
        raw = str(row[9])
        if re.fullmatch(r"\d+(?:\.\d+)?%", raw):
            rate = float(raw[:-1])
            if math.isfinite(rate):
                rates[row[0]] = rate
    return rates


def turnover_summary(code, rows, slot):
    if len(rows) < 8 or not all(r["eligible"] for r in rows[-3:]):
        raise ValueError("缺少连续8个交易日或最近3日不符合计算条件")
    days = [r["date"] for r in rows[-8:]]
    rates = turnover_series(code, days[0], days[-1], slot)
    values = [rates[d] for d in days]
    total = sum(values[-3:])
    prior = sum(values[:5]) / 5
    return dict(start=days[0], recentStart=days[-3], end=days[-1], total=total, prior=prior,
                ratio=total / 3 / prior if prior > 0 else None)


def automatic(code, rows, stock, index, threshold, main_board):
    end = rows[-1]["date"]
    slot = int(time.time() // 300)
    result = {"disclosures":None, "turnover":None}
    try:
        coverage, raw = stock_reports(code, end, slot)
        prices = {dt.datetime.fromtimestamp(b["timestamp"]/1000, dt.timezone.utc).date().isoformat():b["close"]
                  for b in stock if b["volume"] > 0}
        result["disclosures"] = {mode:event_summary(raw, coverage, end, prices, index, threshold, mode=="next")
                                 for mode in ("close","next")}
    except Exception as exc:
        logging.warning("交易公开信息 %s: %s", code, exc)
    if main_board:
        try:
            result["turnover"] = turnover_summary(code, rows, slot)
        except Exception as exc:
            logging.warning("换手率 %s: %s", code, exc)
    return result

