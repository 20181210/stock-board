'use strict';
(function (root) {
function dateText(timestamp) { return new Date(timestamp).toISOString().slice(0, 10); }
function parseCsv(text) {
  // Daily numeric CSV only; quoted cells and CRLF are accepted.
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const split = (line) => (line.match(/(?:"(?:[^"]|"")*"|[^,]*)(?:,|$)/g) || []).filter((cell, i, all) => i < all.length - 1 || cell).map((cell) => cell.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"').trim());
  const headers = split(lines.shift()).map((header) => header.toLowerCase());
  for (const required of ['date', 'open', 'high', 'low', 'close']) if (!headers.includes(required)) throw new Error(`CSV缺少表头：${required}`);
  if (headers.includes('session_count')) {
    const countIndex = headers.indexOf('session_count');
    if (lines.some((line) => Number(split(line)[countIndex]) > 1)) throw new Error('此文件已经合成多日K线。请导入原始日线，避免重复合成；可先切到日周期导出。');
  }
  const bars = new Map();
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const cells = split(line), row = Object.fromEntries(headers.map((header, i) => [header, cells[i]]));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date || '')) throw new Error(`第${index + 2}行日期应为YYYY-MM-DD`);
    const timestamp = Date.parse(`${row.date}T00:00:00Z`);
    if (!Number.isFinite(timestamp) || dateText(timestamp) !== row.date) throw new Error(`第${index + 2}行日期无效`);
    const bar = { timestamp, ...Object.fromEntries(['open', 'high', 'low', 'close'].map((key) => [key, row[key] === '' || row[key] == null ? NaN : Number(row[key])])), volume: Number(row.volume || 0) };
    if (Object.values(bar).some((value) => !Number.isFinite(value)) || Math.min(bar.open, bar.high, bar.low, bar.close) <= 0 || bar.volume < 0 || bar.high < Math.max(bar.open, bar.close, bar.low) || bar.low > Math.min(bar.open, bar.close)) throw new Error(`第${index + 2}行OHLC或成交量无效`);
    if (bars.has(timestamp)) throw new Error(`第${index + 2}行日期重复：${row.date}`);
    bars.set(timestamp, bar);
  });
  if (bars.size < 2) throw new Error('CSV至少需要两根有效日线');
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}
function parsePeriod(period) {
  const match = /^(\d*)([mhWM]?)$/.exec(String(period));
  if (!match || (!match[1] && !match[2])) throw new Error('无效周期');
  const unit = match[2] || 'D', size = Number(match[1] || 1), maximum = { m: 240, h: 12, D: 250, W: 52, M: 120 }[unit];
  if (!Number.isInteger(size) || size < 1 || size > maximum) throw new Error(`周期范围：1–240分、1–12时、1–250日、1–52周、1–120月`);
  return { unit, size, key: unit === 'D' ? String(size) : (unit === 'm' || unit === 'h' ? `${size}${unit}` : `${size === 1 ? '' : size}${unit}`) };
}
function periodLabel(period) { const { unit, size } = parsePeriod(period); return `${size}${{ m: '分', h: '时', D: '日', W: '周', M: '月' }[unit]}`; }
function aggregateCsv(bars, period, anchor) {
  const { unit, size } = parsePeriod(period), anchorTime = Date.parse(`${anchor}T00:00:00Z`);
  if (!bars.length) return [];
  if (unit === 'm' || unit === 'h') throw new Error('日线 CSV 无法合成分钟线或小时线');
  if (unit === 'D' && size > 1 && (!Number.isFinite(anchorTime) || anchorTime < bars[0].timestamp || anchorTime > bars.at(-1).timestamp)) throw new Error('对齐日期不在CSV数据范围内，请在周期设置里调整');
  const anchorIndex = bars.findIndex((bar) => bar.timestamp >= anchorTime), groups = new Map();
  bars.forEach((bar, index) => {
    const date = new Date(bar.timestamp); let key;
    if (unit === 'M') key = Math.floor(((date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth()) / size);
    else if (unit === 'W') key = Math.floor((bar.timestamp - Date.UTC(1970, 0, 5)) / (size * 7 * 86400000));
    else key = Math.floor((index - anchorIndex) / size);
    if (!groups.has(key)) groups.set(key, { ...bar, count: 1, endTimestamp: bar.timestamp });
    else { const out = groups.get(key); Object.assign(out, { high: Math.max(out.high, bar.high), low: Math.min(out.low, bar.low), close: bar.close, volume: out.volume + bar.volume, count: out.count + 1, endTimestamp: bar.timestamp }); }
  });
  return [...groups.values()];
}

// Timestamp convention matches market.py: exchange wall time stored as UTC.
// A quote is an observation, not an additional historical bar or volume delta.
function liveCandle(last, quote, market, period) {
  if (!last || !quote || market === 'csv' || !Number.isFinite(quote.price) ||
      quote.price <= 0 || !Number.isSafeInteger(quote.tick)) return null;
  const {unit, size} = parsePeriod(period);
  const minute = 60000, day = 86400000;
  const date = Math.floor(quote.tick / day) * day;
  const clock = Math.floor((quote.tick - date) / minute);
  const price = quote.price;
  const stock = market === 'cn' || market === 'us';
  if (stock && (clock < 570 || [0,6].includes(new Date(date).getUTCDay()))) return null;
  if (unit === 'm' || unit === 'h') {
    const width = size * (unit === 'h' ? 60 : 1);
    let offset = clock, endMinute = clock + 1;
    if (stock) {
      const cn = market === 'cn';
      const close = cn ? 900 : (quote.sessionEnd || 960);
      if (clock > close || (cn && clock > 690 && clock < 780)) return null;
      // Lunch and closing prints belong to the last tradable minute.
      if (clock === close || (cn && clock === 690)) { offset--; endMinute--; }
      offset -= 570 + (cn && clock >= 780 ? 90 : 0);
    }
    let start = Math.floor(offset / width) * width;
    if (stock) start += 570 + (market === 'cn' && start >= 120 ? 90 : 0);
    const timestamp = date + start * minute;
    if (timestamp < last.timestamp) return null;
    const end = date + endMinute * minute;
    if (timestamp > last.timestamp) {
      return {timestamp, endTimestamp:end, open:price, high:price, low:price, close:price,
              count:1, volume:0};
    }
    // Full intraday volume comes only from the native interval feed.
    return {...last, high:Math.max(last.high,price), low:Math.min(last.low,price), close:price};
  }
  const previousDay = last.endTimestamp ?? last.timestamp;
  if (date < previousDay) return null;
  const fresh = date > previousDay;
  const bucket = t => {
    if (unit === 'W') return Math.floor((t - Date.UTC(1970,0,5)) / (7 * day * size));
    const d = new Date(t);
    return Math.floor(((d.getUTCFullYear()-1970)*12 + d.getUTCMonth()) / size);
  };
  const next = fresh && (unit === 'D' ? (last.count || 1) >= size : bucket(date) !== bucket(previousDay));
  const dayVolume = quote.dayVolume ?? (fresh ? 0 : last.dayVolume);
  const high = Math.max(quote.high ?? price, price), low = Math.min(quote.low ?? price, price);
  if (next) return {timestamp:date,endTimestamp:date,open:quote.open ?? price,high,low,
                    close:price,volume:dayVolume ?? 0,dayVolume,count:1};
  const before = fresh ? last.volume : Math.max(0, last.volume - (last.dayVolume ?? last.volume));
  return {...last, endTimestamp:date, count:(last.count || 1) + Number(fresh),
          high:Math.max(last.high,high), low:Math.min(last.low,low), close:price,
          dayVolume, volume:dayVolume == null ? last.volume : before + dayVolume};
}

const api = { liveCandle, parseCsv, aggregateCsv, parsePeriod, periodLabel };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.MarketData = api;
})(globalThis);
