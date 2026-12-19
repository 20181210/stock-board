'use strict';
(function (root) {
  const day = 86400000;
  function symbolCode(market, symbol) {
    const code = symbol.toUpperCase();
    if (market === 'cn' && /^\d{6}$/.test(code)) {
      return (/^(92|4|8)/.test(code) ? 'BJ' : /^[659]/.test(code) ? 'SH' : 'SZ') + code;
    }
    if (market === 'crypto') return code.replace(/[\/-]/g, '');
    if (market === 'us') {
      const raw = code.replace(/\.(OQ|N|A)$/, '');
      return ({'.NDX':'NDX','.IXIC':'IXIC','.INX':'SPX','.DJI':'DJI'})[raw] || raw;
    }
    if (market === 'fx') return code.replace('/', '').replace(/=X$/, '');
    return code;
  }
  // Weekly/monthly buckets use the same UTC origins as the OHLC aggregation.
  const monday = Date.UTC(1970, 0, 5);
  function calendarBucket(time, unit, size) {
    if (unit === 'W') return Math.floor((time - monday) / (7 * size * day));
    const date = new Date(time);
    return Math.floor(((date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth()) / size);
  }
  function calendarStart(bucket, unit, size) {
    return unit === 'W' ? monday + bucket * size * 7 * day : Date.UTC(1970, bucket * size, 1);
  }
  // Future trading sessions are unknown. Estimate only the daily chart's empty slots.
  function sessionSpacing(data, size) {
    const end = data.length - 1, start = Math.max(0, end - 60);
    return end > start ? (data[end].timestamp - data[start].timestamp) / (end - start) : size * day;
  }
  function timeAt(index, data, period) {
    if (data[index]) return data[index].timestamp;
    const {unit, size} = MarketData.parsePeriod(period);
    const edge = index < 0 ? 0 : data.length - 1;
    const delta = index - edge, time = data[edge].timestamp;
    if (unit === 'm' || unit === 'h') return time + delta * size * (unit === 'h' ? 3600000 : 60000);
    if (unit !== 'D') return calendarStart(calendarBucket(time, unit, size) + delta, unit, size);
    return Math.round((time + delta * sessionSpacing(data, size)) / day) * day;
  }
  function indexAt(time, data, period) {
    const {unit, size} = MarketData.parsePeriod(period);
    if (unit === 'm' || unit === 'h') {
      // Intraday labels now identify actual opens. Project onto the most
      // recent opening, even when there are lunch or overnight gaps.
      const step = size * (unit === 'h' ? 3600000 : 60000);
      const last = data.length - 1;
      if (time % day === 0 && Math.floor(data[0].timestamp / day) === time/day) return 0;
      if (time < data[0].timestamp) return Math.floor((time - data[0].timestamp) / step);
      if (time >= data[last].timestamp) {
        if (time < data[last].endTimestamp) return last;
        return last + Math.floor((time - data[last].timestamp) / step);
      }
      let lo=0, hi=last;
      while (lo<hi) {
        const mid=Math.ceil((lo+hi)/2);
        if (data[mid].timestamp <= time) lo=mid; else hi=mid-1;
      }
      // A date-only anchor from a daily chart belongs to that day's first bar.
      if (time % day === 0 && data[lo].timestamp < time && Math.floor(data[lo+1].timestamp/day) === time/day) return lo+1;
      return lo;
    }
    const calendar = unit !== 'D';
    const key = calendar ? t => calendarBucket(t, unit, size) : t => Math.floor(t / day);
    const target = key(time), last = data.length - 1;
    const firstKey = key(data[0].timestamp), lastKey = key(data[last].endTimestamp ?? data[last].timestamp);
    if (target < firstKey || target > lastKey) {
      const before = target < firstKey, edge = before ? 0 : last;
      const delta = target - key(data[edge].timestamp);
      if (calendar) return edge + delta;
      const count = Math.round((time - data[edge].timestamp) / sessionSpacing(data, size));
      return edge + (before ? Math.min(-1, count) : Math.max(1, count));
    }
    let lo = 0, hi = last;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (key(data[mid].timestamp) <= target) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function project(drawing, data, period) {
    return { ...drawing, points: drawing.points.map(({timestamp, value}) => {
      const dataIndex = indexAt(timestamp, data, period);
      return { dataIndex, value, ...(data[dataIndex] ? { timestamp: data[dataIndex].timestamp } : {}) };
    }) };
  }
  function capture(overlay, old, data, period) {
    const points = overlay.points.map((p, i) => {
      const original = old?.points[i];
      const index = Number.isInteger(p.dataIndex) ? p.dataIndex : indexAt(p.timestamp, data, period);
      const keepTime = original && indexAt(original.timestamp, data, period) === index;
      return { value: p.value, timestamp: keepTime ? original.timestamp : timeAt(index, data, period) };
    });
    return {id: overlay.id, name: overlay.name, points, styles: overlay.styles, lock: overlay.lock, extendData: overlay.extendData};
  }
  function legacyRows(storage, market, symbol) {
    const found = new Map();
    for (const key of Object.keys(storage)) {
      if (!key.startsWith('guanshi:drawings:')) continue;
      const parts = key.slice('guanshi:drawings:'.length).split(':');
      if (parts[0] === 'fib') parts.shift();
      if (parts[0] !== market || symbolCode(market, parts[1] || '') !== symbolCode(market, symbol)) continue;
      const [period, anchor] = parts.slice(2);
      const scoped = /^(\d+[mhWM]?|[WM])$/.test(period || '');
      for (const row of JSON.parse(storage.getItem(key)) || []) {
        if (!row?.id || !Array.isArray(row.points)) continue;
        if (!found.has(row.id)) found.set(row.id, []);
        found.get(row.id).push({row, period: scoped ? period : null, anchor: scoped ? anchor : period});
      }
    }
    return found;
  }
  async function migrate(found, barsFor) {
    const result = [];
    for (const copies of found.values()) {
      const main = copies.find(c => !c.period) || copies[0];
      const points = [];
      for (const [i, p] of main.row.points.entries()) {
        const dated = Number.isFinite(p.timestamp) ? p : copies.map(c => c.row.points[i]).find(q => Number.isFinite(q?.timestamp));
        if (dated) { points.push({timestamp: dated.timestamp, value: p.value}); continue; }
        const source = copies.find(c => c.period && Number.isInteger(c.row.points[i]?.dataIndex)) || main;
        const period = source.period || '1';
        const data = await barsFor(period, source.anchor);
        points.push({timestamp: timeAt(source.row.points[i].dataIndex, data, period), value: p.value});
      }
      result.push({...main.row, points});
    }
    return result;
  }
  const api = {symbolCode, project, capture, legacyRows, migrate, indexAt, timeAt};
  if (typeof module !== 'undefined') module.exports = api;
  else root.BoardDrawings = api;
})(globalThis);
