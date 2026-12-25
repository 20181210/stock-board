'use strict';
(async () => {
const queueKey = 'stock-board:pending-changes';
const pending = JSON.parse(sessionStorage.getItem(queueKey) || '[]');
let syncing = false, retry;
function applyLocal(op) {
  if (op.op === 'set') return localStorage.setItem(op.key, op.value);
  const raw = localStorage.getItem(op.key);
  if (op.op === 'init') {
    if (raw === null) localStorage.setItem(op.key, JSON.stringify(op.rows));
    return;
  }
  const rows = new Map(JSON.parse(raw || '[]').map(row => [row.id, row]));
  if (op.op === 'remove') rows.delete(op.id);
  else if (op.op === 'add' || rows.has(op.id)) rows.set(op.id, op.row);
  localStorage.setItem(op.key, JSON.stringify([...rows.values()]));
}
function queueChange(op) {
  applyLocal(op);
  pending.push(op);
  sessionStorage.setItem(queueKey, JSON.stringify(pending));
  flushChanges();
}
async function flushChanges() {
  if (syncing || !pending.length) return;
  syncing = true;
  try {
    while (pending.length) {
      const body = JSON.stringify(pending[0]);
      const res = await fetch('/api/state-patch', {method:'POST', headers:{'Content-Type':'application/json'}, body, keepalive: new Blob([body]).size < 60000});
      if (!res.ok) throw Error('HTTP ' + res.status);
      pending.shift();
      sessionStorage.setItem(queueKey, JSON.stringify(pending));
    }
    if (state.drawingKey) drawingStatus();
  } catch (e) {
    document.querySelector('#drawing-save').textContent = '尚未同步，将自动重试';
    clearTimeout(retry);
    retry = setTimeout(flushChanges, 4000);
  } finally { syncing = false; }
}
let remoteLoaded = false;
try {
  const res = await fetch('/api/state', {cache:'no-store'});
  if (!res.ok) throw Error('HTTP ' + res.status);
  const {data} = await res.json();
  for (const [key,value] of Object.entries(data)) if (key.startsWith('guanshi:') && typeof value === 'string') localStorage.setItem(key,value);
  remoteLoaded = true;
} catch (e) { console.warn('设置尚未同步', e); }
const legacyRetired = localStorage.getItem('guanshi:legacy-drawings-retired') === 'true';
if (legacyRetired) {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('guanshi:drawings:')) localStorage.removeItem(key);
  }
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].op === 'init' || pending[i].key.startsWith('guanshi:drawings:')) pending.splice(i, 1);
  }
  sessionStorage.setItem(queueKey, JSON.stringify(pending));
}
pending.forEach(applyLocal);
window.addEventListener('online', flushChanges);
const { parseCsv, aggregateCsv, parsePeriod, periodLabel } = MarketData;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(`guanshi:${key}`)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { const name = 'guanshi:' + key, serialized = JSON.stringify(value); if (localStorage.getItem(name) !== serialized) queueChange({op:'set', key:name, value:serialized}); } catch { toast('浏览器存储空间不足，设置或画线未能保存'); } },
};
const drawingLockKey = 'stock-board:drawings-locked';
let drawingsLocked = localStorage.getItem(drawingLockKey) !== 'false';
const defaults = [
  { market: 'us', symbol: 'AAPL', name: '苹果' }, { market: 'us', symbol: 'NVDA', name: '英伟达' },
  { market: 'us', symbol: 'SPY', name: '标普500 ETF' }, { market: 'us', symbol: 'NDX', name: '纳斯达克100指数' },
  { market: 'fx', symbol: 'XAUUSD', name: '现货黄金' }, { market: 'fx', symbol: 'EURUSD', name: '欧元 / 美元' }, { market: 'fx', symbol: 'USDJPY', name: '美元 / 日元' },
  { market: 'cn', symbol: '600519', name: '贵州茅台' }, { market: 'cn', symbol: '000001', name: '平安银行' },
  { market: 'crypto', symbol: 'BTCUSDT', name: '比特币' }, { market: 'crypto', symbol: 'ETHUSDT', name: '以太坊' },
];
const marketNames = { us: '美股', fx: '外汇', cn: 'A股', crypto: '加密货币', csv: 'CSV' };
const marketLabels = { us: 'US EQUITIES', fx: 'FOREIGN EXCHANGE', cn: 'CHINA A-SHARES', crypto: 'CRYPTO SPOT', csv: 'YOUR OWN DATA' };
const session = store.get('session', {});
const state = {
  market: ['us', 'cn', 'fx', 'crypto'].includes(session.market) ? session.market : 'us',
  symbol: session.symbol || 'AAPL', period: session.period || '3', anchor: session.anchor || '2025-01-01',
  data: [], meta: null, watchlist: store.get('watchlist', defaults), filter: 'all', range: '120',
  opinions: [],
  drawings: new Map(), selected: null, drawingId: null, drawingKey: '', restoring: false,
  controller: null, requestId: 0, csv: null, indicators: new Map(),
};
if (!store.get('watchlist-v2', false)) {
  for (const symbol of ['XAUUSD', 'NDX']) { const item = defaults.find((row) => row.symbol === symbol); if (!state.watchlist.some((row) => row.symbol === symbol)) state.watchlist.push(item); }
  store.set('watchlist', state.watchlist); store.set('watchlist-v2', true);
}
let maConfig = store.get('ma-config', ChartStudies.defaultConfig());
let fibConfig = store.get('fib-config', ChartStudies.defaultFibonacciConfig());
if (!fibConfig || !Array.isArray(fibConfig.levels)) fibConfig = ChartStudies.defaultFibonacciConfig();
const savedOpenSymbols = store.get('open-symbols', defaults.slice(0, 4).map(({ market, symbol, name }) => ({ market, symbol, name })));
const openSymbols = Array.isArray(savedOpenSymbols) ? savedOpenSymbols.filter((item) => item && item.market && item.symbol) : defaults.slice(0, 4).map(({ market, symbol, name }) => ({ market, symbol, name }));
let toastTimer;
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4200); }
function dateText(timestamp) { return new Date(timestamp).toISOString().slice(0, 10); }
function label(period = state.period) { return periodLabel(period); }
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
function remember() { if (state.market !== 'csv') store.set('session', { market: state.market, symbol: state.symbol, period: state.period, anchor: state.anchor }); }
function format(value, decimals) { return Number(value).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }); }
const flatColor = '#8490a3';
let palette = store.get('price-palette', 'green-up');
function priceColors() {
  const red = '#e86d79', green = '#33bba0';
  return palette === 'red-up' ? {upColor:red, downColor:green, noChangeColor:flatColor}
    : {upColor:green, downColor:red, noChangeColor:flatColor};
}
function applyPriceColors() {
  const colors = priceColors();
  const {upColor, downColor, noChangeColor} = colors;
  chart.setStyles({
    candle:{bar:{...colors, upBorderColor:upColor, downBorderColor:downColor, noChangeBorderColor:noChangeColor,
      upWickColor:upColor, downWickColor:downColor, noChangeWickColor:noChangeColor}, priceMark:{last:colors}},
    indicator:{bars:[colors],ohlc:colors},
  });
  document.documentElement.style.setProperty('--up',palette === 'red-up' ? '#d95769' : '#13957e');
  document.documentElement.style.setProperty('--down',palette === 'red-up' ? '#13957e' : '#d95769');
}
// Crypto candles use UTC open times. Convert only displayed values, never chart keys.
function beijingTime(timestamp, seconds = false) {
  if (!Number.isFinite(timestamp)) return '—';
  return new Date(timestamp + 8 * 3600000).toISOString().slice(0, seconds ? 19 : 16).replace('T', ' ');
}
function quoteTime(market, q) {
  const original = q.source + ' · ' + q.asOf;
  return market === 'crypto' && Number.isFinite(q.tick)
    ? original + ' · 北京时间 ' + beijingTime(q.tick, true) : original;
}
function chartTime(formatter, timestamp, pattern, type) {
  const original = klinecharts.utils.formatDate(formatter, timestamp, pattern);
  if (state.market !== 'crypto' || type !== klinecharts.FormatDateType.Crosshair ||
      !Number.isFinite(timestamp)) return original;
  const local = beijingTime(timestamp);
  // The tooltip above keeps both full dates. Leave room for the price axis on phones.
  const width = chart.getDom('candle_pane','main')?.clientWidth ?? window.innerWidth;
  if (width < 230) {
    const day = original.slice(0,10) === local.slice(0,10) ? '' : '次日 ';
    return original.slice(-5) + ' UTC · 北京 ' + day + local.slice(-5);
  }
  if (width < 290) return original.slice(5) + ' UTC · 北京 ' + local.slice(5);
  const offset = original.slice(0,4) === local.slice(0,4) ? 5 : 0;
  return original + ' UTC · 北京 ' + local.slice(offset);
}
const chart = klinecharts.init('chart', { locale: 'zh-CN', timezone: 'UTC', customApi: {formatDate: chartTime}, styles: {
  grid: { horizontal: { color: '#edf0f4', style: 'dashed', dashedValue: [2, 4] }, vertical: { color: '#f0f2f5', style: 'dashed', dashedValue: [2, 4] } },
  candle: {
    tooltip: { text: { color: '#526176', size: 11 }, custom: ({ current, prev }) => [
      ...(state.market === 'crypto'
        ? [{title:'UTC ', value:'{time}'}, {title:'北京时间 ', value:beijingTime(current?.timestamp)}]
        : [{title:'时间', value:'{time}'}]),
      { title: '开', value: '{open}' }, { title: '高', value: '{high}' },
      { title: '低', value: '{low}' }, { title: '收', value: '{close}' },
      { title: '涨跌幅', value: { text: percentText(ChartStudies.candleChange(current, prev)), color: changeColor(ChartStudies.candleChange(current, prev)) } },
      { title: '振幅', value: amplitudeText(current, prev) },
    ] }, priceMark: { high: { color: '#66758a' }, low: { color: '#66758a' } } },
  indicator: { tooltip: { text: { color: '#6b7789', size: 10 } }, lines: [{ color: '#dcb875' }, { color: '#81a9ed' }, { color: '#b197da' }] },
  xAxis: { axisLine: { color: '#e2e7ee' }, tickLine: { show: false }, tickText: { color: '#66778c', size: 10 } },
  yAxis: { axisLine: { show: false }, tickLine: { show: false }, tickText: { color: '#66778c', size: 10 } },
  separator: { color: '#e3e8ef', activeBackgroundColor: '#f2f6fc', fill: true },
  crosshair: { horizontal: { line: { color: '#98a5b6' }, text: { backgroundColor: '#596a80' } }, vertical: { line: { color: '#98a5b6' }, text: { backgroundColor: '#596a80' } } },
  overlay: { line: { color: '#66b8ff', size: 1.5 }, polygon: { color: '#66b8ff18', borderColor: '#66b8ff', borderSize: 1 }, rect: { color: '#66b8ff18', borderColor: '#66b8ff', borderSize: 1 } },
} });
applyPriceColors();
const defaultRightGap = 65;
chart.setOffsetRightDistance(defaultRightGap);
new ResizeObserver(() => chart.resize()).observe($('#chart'));
function setSidebarCollapsed(collapsed) {
  $('.workspace').classList.toggle('sidebar-collapsed', collapsed);
  $('#sidebar-toggle').setAttribute('aria-expanded', String(!collapsed));
  $('#sidebar-toggle').textContent = collapsed ? '自选' : '收起';
  store.set('sidebar-collapsed', collapsed);
  setTimeout(() => chart.resize(), 180);
}
// Start at the saved sidebar width before measuring the default candle spacing.
const workspace = $('.workspace');
workspace.style.transition = 'none';
setSidebarCollapsed(store.get('sidebar-collapsed', true));
chart.resize();
void workspace.offsetWidth;
workspace.style.transition = '';
$('#sidebar-toggle').addEventListener('click', () => setSidebarCollapsed(!$('.workspace').classList.contains('sidebar-collapsed')));
function percentText(value) { return value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`; }
function changeColor(value) { const c = priceColors(); return value > 0 ? c.upColor : value < 0 ? c.downColor : c.noChangeColor; }
function amplitudeText(current, previous) {
  const amplitude = ChartStudies.candleAmplitude(current, previous);
  return amplitude == null ? '—' : amplitude.toFixed(2) + '%';
}
function showCandleChange(current, previous) {
  const value = ChartStudies.candleChange(current, previous);
  $('#candle-change').textContent = current ? `${dateText(current.timestamp)} 涨跌幅 ${percentText(value)}` : '';
  $('#candle-change').style.color = changeColor(value);
  $('#candle-amplitude').textContent = current ? '振幅 ' + amplitudeText(current, previous) : '';
}
function direction(value) { return value > 0 ? 'up' : value < 0 ? 'down' : 'flat'; }
function symbolKey(item) { return item.market + ':' + BoardDrawings.symbolCode(item.market,item.symbol); }
function renderSymbolTabs() {
  const active = symbolKey(state);
  $('#symbol-tabs').innerHTML = [...openSymbols, { add: true }].map((item) => item.add
    ? '<button class="symbol-tab-add" id="add-symbol-tab" aria-label="添加品种" title="添加品种">＋</button>'
    : `<div class="symbol-tab ${symbolKey(item) === active ? 'active' : ''}"><button class="symbol-tab-main" data-symbol-tab="${escapeHtml(symbolKey(item))}" title="${escapeHtml(item.name || marketNames[item.market])}"><strong>${escapeHtml(item.symbol)}</strong><span class="tab-quote ${direction(item.lastChange)}">${item.lastPrice == null ? escapeHtml(item.name || marketNames[item.market]) : `${escapeHtml(item.lastPrice)} <b>${percentText(item.lastPct)}</b>`}</span></button><button class="symbol-tab-close" data-close-tab="${escapeHtml(symbolKey(item))}" aria-label="关闭${escapeHtml(item.symbol)}">×</button></div>`).join('');
}
function rememberOpenSymbol() {
  const item = { market: state.market, symbol: state.symbol, name: state.meta?.name || state.symbol };
  const index = openSymbols.findIndex((row) => symbolKey(row) === symbolKey(item));
  if (index >= 0) openSymbols[index] = { ...openSymbols[index], ...item };
  else openSymbols.push(item);
  while (openSymbols.length > 8) openSymbols.shift();
  store.set('open-symbols', openSymbols); renderSymbolTabs();
}
function updateOpenSymbolQuote(last, previous, decimals, live = false) {
  const item = openSymbols.find((row) => symbolKey(row) === symbolKey(state));
  if (!item || !last) return;
  const change = previous ? last.close - previous.close : null;
  item.lastPrice = format(last.close, decimals);
  item.lastChange = change;
  item.lastPct = ChartStudies.candleChange(last, previous);
  // Quotes are transient. Avoid writing board preferences or replacing tabs per tick.
  if (live) {
    const node = $('#symbol-tabs .symbol-tab.active .tab-quote');
    if (node) {
      node.className = 'tab-quote ' + direction(change);
      node.innerHTML = `${item.lastPrice} <b>${percentText(item.lastPct)}</b>`;
    }
    return;
  }
  store.set('open-symbols', openSymbols); renderSymbolTabs();

}
$('#symbol-tabs').addEventListener('click', (event) => {
  const close = event.target.closest('[data-close-tab]');
  if (close) {
    const index = openSymbols.findIndex((item) => symbolKey(item) === close.dataset.closeTab);
    if (index >= 0) openSymbols.splice(index, 1);
    if (!openSymbols.length) openSymbols.push({ market: state.market, symbol: state.symbol, name: state.meta?.name || state.symbol });
    if (close.dataset.closeTab === symbolKey(state)) {
      const next = openSymbols[Math.min(index, openSymbols.length - 1)]; state.market = next.market; state.symbol = next.symbol; syncControls(); load();
    }
    store.set('open-symbols', openSymbols); renderSymbolTabs(); return;
  }
  const tab = event.target.closest('[data-symbol-tab]');
  if (tab) { const item = openSymbols.find((row) => symbolKey(row) === tab.dataset.symbolTab); if (item) { state.market = item.market; state.symbol = item.symbol; syncControls(); load(); } return; }
  if (event.target.closest('#add-symbol-tab')) { $('#symbol').focus(); $('#symbol').select(); toast('输入代码后按 Enter，品种会加入顶部标签栏'); }
});
let hoverTime = null;
chart.subscribeAction('onCrosshairChange', ({ kLineData, dataIndex }) => {
  hoverTime = kLineData?.timestamp ?? null;
  showCandleChange(kLineData, state.data[dataIndex - 1]);
});

const ruler = { armed: false, origin: null, pointer: null, startPixel: null, dragging: false, end: null };
let snapRuler = localStorage.getItem('stock-board:ruler-snap') === 'true';
let touchDrawing = null;
let measureId = null;
let volumeBars, cumulativeVolume, volumeAvailable;
function measureVolume(a, b) {
  if (volumeBars !== state.data) {
    volumeBars = state.data;
    cumulativeVolume = [0];
    volumeAvailable = false;
    for (const bar of volumeBars) {
      if (bar.volume > 0) volumeAvailable = true;
      cumulativeVolume.push(cumulativeVolume.at(-1) + (Number.isFinite(bar.volume) ? bar.volume : 0));
    }
  }
  const from = Math.min(a, b), to = Math.max(a, b);
  if (!volumeAvailable || from < 0 || to >= volumeBars.length) return null;
  return cumulativeVolume[to + 1] - cumulativeVolume[from];
}
function clearMeasure() {
  if (measureId) chart.removeOverlay(measureId);
  measureId = null;
  $('#measurement-readout').hidden = true;
}
function rulerPrices() {
  return [ruler.origin, ruler.end].map(point => snapRuler && state.data[point.dataIndex]
    ? { ...point, value: state.data[point.dataIndex].close }
    : point);
}
function previewRuler(tracking = true) {
  const points = rulerPrices();
  const extendData = {tracking, tickSize:state.meta?.tickSize, volume:measureVolume(points[0].dataIndex, points[1].dataIndex)};
  if (measureId) chart.overrideOverlay({id:measureId, points, extendData});
  else measureId = chart.createOverlay({name:'rangeMeasure', lock:true, points, extendData}, 'candle_pane');
}
$('#ruler-snap').setAttribute('aria-pressed', String(snapRuler));
$('#ruler-snap').addEventListener('click', () => {
  snapRuler = !snapRuler;
  localStorage.setItem('stock-board:ruler-snap', String(snapRuler));
  $('#ruler-snap').setAttribute('aria-pressed', String(snapRuler));
  if (ruler.armed && ruler.origin) previewRuler();
});
$('#ruler-cancel').addEventListener('click', () => selectTool('cursor'));
function sizeRulerSurface() {
  const pane = chart.getDom('candle_pane', 'main');
  if (!pane) return;
  const rect = pane.getBoundingClientRect(), host = $('#chart').getBoundingClientRect();
  Object.assign($('#ruler-surface').style, { left: `${rect.left - host.left}px`, top: `${rect.top - host.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
}
new ResizeObserver(() => { if (ruler.armed || touchDrawing) requestAnimationFrame(sizeRulerSurface); }).observe($('#chart'));
function rulerPoint(event) {
  const rect = $('#ruler-surface').getBoundingClientRect();
  const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
  const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
  const point = chart.convertFromPixel([{ x, y }], { paneId: 'candle_pane' })[0];
  if (!point || !Number.isFinite(point.value)) return null;
  const dataIndex = Math.round(point.dataIndex);
  if (!Number.isFinite(dataIndex) || !state.data.length) return null;
  return { value: point.value, dataIndex, ...(state.data[dataIndex] ? {timestamp:state.data[dataIndex].timestamp} : {}) };
}
function updateMeasurementReadout(first, second) {
  const value = ChartStudies.measureRange(first, second);
  $('#measurement-readout').hidden = false;
  $('#measurement-readout').textContent = `测量：价格差 ${value.difference.toFixed(chart.getPriceVolumePrecision().price)}，涨跌幅 ${percentText(value.percentage)}，${value.bars} 根K线间隔，${value.days ?? '—'} 自然日`;
}
$('#chart').addEventListener('pointerdown', event => {
  const pane = chart.getDom('candle_pane', 'main');
  if (!pane?.contains(event.target) || !event.isPrimary || event.button !== 0) return;
  if (!event.shiftKey || event.pointerType !== 'mouse') { clearMeasure(); return; }
  if (state.drawingId || touchDrawing || !state.drawingKey) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  selectTool('measurementRuler');
  beginMeasurement(event);
}, true);
$('#ruler-surface').addEventListener('pointerdown', (event) => {
  if (touchDrawing && event.button === 0) {
    event.preventDefault();
    touchDrawing.pointer = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    return;
  }
  beginMeasurement(event);
});
function beginMeasurement(event) {
  if (!ruler.armed || !event.isPrimary || ruler.pointer !== null || event.button !== 0) return;
  const point = rulerPoint(event); if (!point) return;
  event.preventDefault(); ruler.pointer = event.pointerId; ruler.startPixel = [event.clientX, event.clientY]; ruler.dragging = false;
  $('#ruler-surface').setPointerCapture(event.pointerId);
  if (!ruler.origin) {
    ruler.origin = point;
    $('#ruler-hint').textContent = '拖至终点或再点一次';
  } else { ruler.dragging = true; }
  ruler.end = point;
  previewRuler();
}
$('#ruler-surface').addEventListener('pointermove', (event) => {
  if (!ruler.armed || !ruler.origin || !event.isPrimary || (ruler.pointer !== null && event.pointerId !== ruler.pointer)) return;
  const point = rulerPoint(event); if (!point) return;
  ruler.end = point;
  if (ruler.pointer != null && Math.hypot(event.clientX - ruler.startPixel[0], event.clientY - ruler.startPixel[1]) > (event.pointerType === 'touch' ? 9 : 4)) ruler.dragging = true;
  previewRuler();
});
$('#ruler-surface').addEventListener('pointerup', (event) => {
  if (touchDrawing && touchDrawing.pointer === event.pointerId) {
    const point = rulerPoint(event);
    if (!point) return;
    touchDrawing.pointer = null;
    touchDrawing.points.push(point);
    const {options,points,count} = touchDrawing;
    if (points.length === count) finishPointerDrawing(options,points);
    else if (state.drawingId) chart.overrideOverlay({id:state.drawingId, points:[...points]});
    else state.drawingId = chart.createOverlay(drawingOptions({...options,points:[...points]}),'candle_pane');
    return;
  }
  if (!ruler.armed || event.pointerId !== ruler.pointer) return;
  ruler.pointer = null;
  if (!ruler.dragging) return;
  ruler.end = rulerPoint(event) || ruler.end;
  const points = rulerPrices();
  previewRuler(false);
  selectTool('cursor', true);
  updateMeasurementReadout(...points);
});
$('#ruler-surface').addEventListener('pointercancel', event => {
  if (event.pointerId === ruler.pointer || event.pointerId === touchDrawing?.pointer) selectTool('cursor');
});

function updateMaDepth() {
  const notice = ChartStudies.historyNotice(state.data.length,maConfig);
  const badge = $('#ma-warm'), info = $('#ma-depth');
  badge.hidden = !notice || !state.indicators.has('PMA');
  badge.textContent = notice?.label || '';
  badge.title = info.textContent = notice?.detail || '';
  info.hidden = !notice;
}
$('#ma-warm').addEventListener('click', () => $('#ma-settings').click());

function applyMovingAverages() {
  const figures = maConfig.lines.flatMap((line, index) => line.enabled ? [{ key: `ma${index}`, title: `${line.type === 'default' ? maConfig.defaultType : line.type}${line.period}: `, type: 'line', styles: () => ({ color: line.color, size: 1.4 }) }] : []);
  const value = { name: 'PMA', shortName: `PMA ${maConfig.defaultType}`, extendData: maConfig, figures, calcParams: [JSON.stringify(maConfig)] };
  if (state.indicators.has('PMA')) chart.overrideIndicator(value, 'candle_pane');
  else { chart.createIndicator(value, true, { id: 'candle_pane' }); state.indicators.set('PMA', 'candle_pane'); }
  updateMaDepth();
  $('[data-indicator="PMA"]').classList.add('active');
  $('[data-indicator="PMA"]').title = maConfig.lines.filter((line) => line.enabled).map((line) => `${line.type === 'default' ? maConfig.defaultType : line.type} ${line.period}`).join(' / ');
}
function renderMaSettings(config) {
  $('#ma-default-type').value = config.defaultType; $('#ma-fill').checked = config.fill;
  const sources = { close: '收盘价', open: '开盘价', high: '最高价', low: '最低价', hl2: 'HL2', hlc3: 'HLC3', ohlc4: 'OHLC4' };
  $('#ma-rows').innerHTML = config.lines.map((line, index) => `<fieldset class="ma-row" data-ma-index="${index}"><div class="ma-main"><label><input type="checkbox" name="enabled" ${line.enabled ? 'checked' : ''}> 均线 ${index + 1}</label><select name="type" aria-label="均线${index + 1}类型">${['default', 'EMA', 'SMA', 'WMA', 'RMA', 'ALMA'].map((type) => `<option value="${type}" ${type === line.type ? 'selected' : ''}>${type}</option>`).join('')}</select><input name="period" type="number" min="1" max="5000" value="${line.period}" aria-label="均线${index + 1}周期" required><input name="color" type="color" value="${line.color}" aria-label="均线${index + 1}颜色"></div><details><summary>价格来源、位移与ALMA参数</summary><div class="ma-extra"><label>价格来源 <select name="source">${Object.entries(sources).map(([key, title]) => `<option value="${key}" ${line.source === key ? 'selected' : ''}>${title}</option>`).join('')}</select></label><label>位移 <input name="offset" type="number" min="-500" max="500" value="${line.offset}" required></label><label>ALMA offset <input name="almaOffset" type="number" min="0" max="1" step="0.01" value="${line.almaOffset}" required></label><label>sigma <input name="sigma" type="number" min="0.1" max="100" step="0.1" value="${line.sigma}" required></label></div></details></fieldset>`).join('');
}
function renderFibSettings(config = fibConfig) {
  $('#fib-fill').checked = config.fill !== false;
  $('#fib-rows').innerHTML = config.levels.map((level, index) => `<label class="fib-row"><input name="enabled" data-fib-index="${index}" type="checkbox" ${level.enabled !== false ? 'checked' : ''}><input name="ratio" data-fib-index="${index}" type="number" step="0.001" value="${level.ratio}" aria-label="斐波那契比例 ${level.ratio}"><input name="color" data-fib-index="${index}" type="color" value="${level.color || '#808994'}" aria-label="斐波那契 ${level.ratio} 颜色"></label>`).join('');
}
function applyFibToSelected() {
  if (drawingsLocked) return;
  const overlay = state.selected && chart.getOverlayById(state.selected);
  if (!overlay || !['fibRetracement', 'fibExtension'].includes(overlay.name)) return toast('请先在图表中选中一条斐波那契线');
  chart.overrideOverlay({ id: overlay.id, extendData: { ...(overlay.extendData || {}), levels: fibConfig.levels, fill: fibConfig.fill } });
  const updated = chart.getOverlayById(overlay.id); if (updated) { recordDrawing(updated); }
}
$('#ma-settings').addEventListener('click', () => { renderMaSettings(maConfig); $('#ma-dialog').showModal(); });
$('#fib-settings').addEventListener('click', () => { renderFibSettings(); $('#fib-dialog').showModal(); });
$('#fib-reset').addEventListener('click', () => renderFibSettings(ChartStudies.defaultFibonacciConfig()));
$('#fib-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const levels = fibConfig.levels.map((level, index) => ({ ratio: Number($(`[name="ratio"][data-fib-index="${index}"]`).value), enabled: $(`[name="enabled"][data-fib-index="${index}"]`).checked, color: $(`[name="color"][data-fib-index="${index}"]`).value }));
  if (levels.some((level) => !Number.isFinite(level.ratio))) return toast('斐波那契比例必须是数字');
  fibConfig = { levels: levels.sort((a, b) => a.ratio - b.ratio), fill: $('#fib-fill').checked };
  store.set('fib-config', fibConfig); applyFibToSelected(); $('#fib-dialog').close(); toast('斐波那契设置已保存，新画线也会使用这些级别');
});
$('#ma-reset').addEventListener('click', () => renderMaSettings(ChartStudies.defaultConfig()));
$('#ma-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const lines = $$('.ma-row').map((row) => {
    const get = (name) => row.querySelector(`[name="${name}"]`);
    return { enabled: get('enabled').checked, period: Number(get('period').value), type: get('type').value, color: get('color').value, source: get('source').value, offset: Number(get('offset').value), almaOffset: Number(get('almaOffset').value), sigma: Number(get('sigma').value) };
  });
  if (lines.some((line) => !Number.isInteger(line.period) || !Number.isInteger(line.offset))) return toast('均线周期和位移必须为整数');
  maConfig = { defaultType: $('#ma-default-type').value, fill: $('#ma-fill').checked, lines };
  store.set('ma-config', maConfig); applyMovingAverages(); $('#ma-dialog').close(); toast('均线设置已保存');
});

function toggleIndicator(name) {
  if (name === 'PMA' && !state.indicators.has(name)) return applyMovingAverages();
  if (state.indicators.has(name)) {
    chart.removeIndicator(state.indicators.get(name), name); state.indicators.delete(name);
  } else {
    const main = ['MA', 'EMA', 'BOLL'].includes(name);
    const pane = chart.createIndicator({ name, ...(name === 'MA' ? { calcParams: [5, 10, 20] } : {}) }, main, main ? { id: 'candle_pane' } : { height: name === 'VOL' ? 95 : 110, minHeight: 65 });
    if (pane) state.indicators.set(name, pane);
  }
  if (name === 'PMA') updateMaDepth();
  $$('[data-indicator]').forEach((button) => button.classList.toggle('active', state.indicators.has(button.dataset.indicator)));
}
applyMovingAverages(); toggleIndicator('VOL');
$$('[data-indicator]').forEach((button) => button.addEventListener('click', () => toggleIndicator(button.dataset.indicator)));

function drawingStatus() {
  const count = state.drawings.size;
  $('#drawing-save').textContent = pending.some(op => op.key === state.drawingKey)
    ? '正在同步画线…' : count ? `已保存 ${count} 笔画线` : '画线自动保存';
}
function recordDrawing(overlay) {
  if (drawingsLocked || state.restoring || !state.drawingKey) return;
  const old = state.drawings.get(overlay.id);
  const row = BoardDrawings.capture(overlay, old, state.data, state.period);
  if (row.name === 'measurementRuler') keepMeasurementDates(overlay, row);
  state.drawings.set(row.id, row);
  queueChange({op:old ? 'edit' : 'add', key:state.drawingKey, id:row.id, row});
  drawingStatus();
}
function forgetDrawing(id) {
  if (state.restoring || !state.drawingKey || !state.drawings.delete(id)) return;
  if (state.selected === id) state.selected = null;
  queueChange({op:'remove', key:state.drawingKey, id});
  drawingStatus();
}
function finishPointerDrawing(options,points) {
  // Supplying all points on creation registers a completed overlay in KLineCharts.
  // Overriding a preview's points alone leaves it in the library's drawing slot.
  if (state.drawingId) chart.removeOverlay(state.drawingId);
  state.drawingId = null;
  const id = chart.createOverlay(drawingOptions({...options,points:[...points]}),'candle_pane');
  const overlay = chart.getOverlayById(id);
  if (overlay) { recordDrawing(overlay); state.selected = id; }
  selectTool('cursor');
}
// Locked figures use the original geometry but yield pointer and touch gestures to the chart.
function lockedDrawingOptions(saved) {
  const name = 'locked-' + saved.name;
  if (!klinecharts.getOverlayClass(name)) {
    const Original = klinecharts.getOverlayClass(saved.name);
    if (!Original) return { ...saved, lock: true };
    const original = new Original();
    const template = { name, totalStep: original.totalStep, styles: original.styles };
    for (const part of ['createPointFigures', 'createXAxisFigures', 'createYAxisFigures']) {
      if (!original[part]) continue;
      template[part] = function (context) {
        const figures = original[part].call(this, context) || [];
        return [].concat(figures).map(figure => ({ ...figure, ignoreEvent: true }));
      };
    }
    klinecharts.registerOverlay(template);
  }
  return { ...saved, name, lock: true };
}
function drawingOptions(saved) {
  if (drawingsLocked) return lockedDrawingOptions(saved);
  return { ...saved,
    onDrawEnd: ({overlay}) => { state.drawingId = null; recordDrawing(overlay); state.selected = overlay.id; selectTool('cursor'); return false; },
    onPressedMoveEnd: ({overlay}) => { recordDrawing(overlay); return false; },
    onRemoved: ({overlay}) => { forgetDrawing(overlay.id); if (overlay.name === 'measurementRuler') $('#measurement-readout').hidden = true; return false; },
    onSelected: ({overlay}) => { state.selected = overlay.id; return false; },
    onDeselected: ({overlay}) => { if (state.selected === overlay.id) state.selected = null; return false; },
  };
}
async function readDrawings(bars, requestId) {
  const {market, symbol, period, anchor} = state;
  const key = 'guanshi:annotations:' + market + ':' + BoardDrawings.symbolCode(market,symbol);
  const saved = localStorage.getItem(key);
  if (saved !== null) return {key, rows:JSON.parse(saved)};
  if (!remoteLoaded) throw Error('未取得服务器画线，请刷新后重试');
  if (legacyRetired) return {key, rows:[]};
  const found = BoardDrawings.legacyRows(localStorage, market, symbol);
  let daily;
  const groups = new Map();
  async function barsFor(sourcePeriod, sourceAnchor) {
    sourceAnchor = sourceAnchor || anchor;
    if (sourcePeriod === period && (period === '1' || sourceAnchor === anchor)) return bars;
    if (!daily) {
      if (market === 'csv') daily = state.csv.bars;
      else if (period === '1') daily = bars;
      else {
        const q = new URLSearchParams({market,symbol,period:'1',anchor,});
        const res = await fetch('/api/history?' + q, {signal:state.controller.signal});
        const result = await res.json();
        if (!res.ok || !result.data?.length) throw Error('无法载入旧画线所需的日线');
        daily = result.data;
      }
    }
    if (sourcePeriod === '1') return daily;
    const id = sourcePeriod + ':' + sourceAnchor;
    if (!groups.has(id)) groups.set(id, aggregateCsv(daily,sourcePeriod,sourceAnchor));
    return groups.get(id);
  }
  const rows = await BoardDrawings.migrate(found, barsFor);
  if (rows.length && requestId === state.requestId) queueChange({op:'init', key, rows});
  return {key, rows};
}
function clearDrawings() {
  $('#measurement-readout').hidden = true;
  state.restoring = true;
  try { selectTool('cursor'); chart.removeOverlay(); state.drawings.clear(); state.selected = null; state.drawingKey = ''; }
  finally { state.restoring = false; }
}
// A saved endpoint can project onto a different bar date on a weekly or monthly chart.
function keepMeasurementDates(projected, saved) {
  projected.points.forEach((point, i) => {
    point.measuredIndex = point.dataIndex;
    point.measuredAt = saved.points[i].timestamp;
  });
}
function restoreDrawings(saved) {
  state.restoring = true;
  try {
    state.drawingKey = saved.key;
    for (const row of saved.rows) {
      state.drawings.set(row.id, row);
      const projected = BoardDrawings.project(row, state.data, state.period);
      if (row.name === 'measurementRuler') keepMeasurementDates(projected, row);
      chart.createOverlay(drawingOptions(projected), 'candle_pane');
    }
  } finally { state.restoring = false; }
  drawingStatus();
}
window.addEventListener('storage', event => {
  if (!state.drawingKey || event.key !== state.drawingKey || !event.newValue) return;
  const key = state.drawingKey;
  clearDrawings();
  restoreDrawings({key, rows:JSON.parse(event.newValue)});
});
function renderDrawingLock() {
  const button = $('#drawing-lock');
  button.setAttribute('aria-pressed', String(drawingsLocked));
  button.title = drawingsLocked ? '画图已锁定，点击解锁' : '画图可编辑，点击锁定';
  for (const control of $$('.drawing-rail [data-tool]:not([data-tool="cursor"]):not([data-tool="measurementRuler"]), #undo-drawing, #delete-drawing, #line-color')) {
    control.disabled = drawingsLocked;
  }
}
function setDrawingLock(locked) {
  if (locked === drawingsLocked) return;
  const saved = {key:state.drawingKey, rows:[...state.drawings.values()]};
  clearDrawings();
  drawingsLocked = locked;
  if (saved.key) restoreDrawings(saved);
  renderDrawingLock();
}
$('#drawing-lock').addEventListener('click', () => {
  setDrawingLock(!drawingsLocked);
  localStorage.setItem(drawingLockKey, String(drawingsLocked));
  toast(drawingsLocked ? '画图已锁定，可拖动查看行情' : '画图已解锁，可新增或调整');
});
window.addEventListener('storage', event => {
  if (event.key === drawingLockKey) setDrawingLock(event.newValue !== 'false');
});
renderDrawingLock();
function deleteDrawing(id) {
  if (!state.drawings.has(id)) return;
  chart.removeOverlay(id);
  forgetDrawing(id);
}
function removeSelected() {
  if (measureId) return selectTool('cursor');
  if (drawingsLocked) return;
  if (!state.drawings.has(state.selected)) return toast('请先点击要删除的画线');
  deleteDrawing(state.selected);
  toast('已删除画线');
}
function selectTool(name, keepMeasure = false) {
  if (drawingsLocked && name !== 'cursor' && name !== 'measurementRuler') return;
  planTicket.close();
  if (!keepMeasure) clearMeasure();
  touchDrawing = null;
  ruler.armed = false; ruler.origin = null; ruler.end = null; ruler.pointer = null;
  $('.chart-subbar').classList.remove('measuring');
  $('#ruler-controls').hidden = true;
  $('#ruler-surface').hidden = true;
  if (state.drawingId) { chart.removeOverlay(state.drawingId); state.drawingId = null; }
  $$('[data-tool]').forEach((button) => button.classList.toggle('active', button.dataset.tool === name));
  if (name !== 'cursor') {
    if (!state.drawingKey || !state.data.length || !$('#error').hidden || !$('#loading').hidden) { selectTool('cursor'); return toast('请先加载行情'); }
    if (name === 'measurementRuler') {
      ruler.armed = true; $('#ruler-surface').hidden = false;
      $('#measurement-readout').hidden = true;
      $('.chart-subbar').classList.add('measuring');
      $('#ruler-hint').textContent = '点击起点或拖动';
      $('#ruler-controls').hidden = false;
      sizeRulerSurface();
      return;
    }
    const color = $('#line-color').value;
    const options = { name, extendData: ['fibRetracement', 'fibExtension'].includes(name) ? fibConfig : { fill: true }, styles: { line: { color, size: 1.5 }, polygon: { color: `${color}18`, borderColor: color }, rect: { color: `${color}18`, borderColor: color }, text: { color } } };
    if (navigator.maxTouchPoints > 0) {
      const count = {horizontalStraightLine:1, parallelStraightLine:3, fibExtension:3, convergingTriangle:3}[name] || 2;
      touchDrawing = {options,points:[],count,pointer:null};
      sizeRulerSurface(); $('#ruler-surface').hidden = false;
    } else state.drawingId = chart.createOverlay(drawingOptions(options));
    toast(name === 'convergingTriangle' ? '依次点击上沿起点、下沿起点、收敛点' : name === 'rect' ? '依次点击矩形的两个对角' : name === 'horizontalStraightLine' ? '在图表上点击落点' : ['parallelStraightLine', 'fibExtension'].includes(name) ? '依次点击三个点：起点、终点、回调点'  : '在图表上依次点击两个点');
  }
}
function undoDrawing() {
  if (measureId) return selectTool('cursor');
  if (drawingsLocked) return;
  if (state.drawingId) return selectTool('cursor');
  const id = [...state.drawings.keys()].pop();
  if (id) deleteDrawing(id); else toast('没有可撤销的画线');
}
$$('[data-tool]').forEach((button) => button.addEventListener('click', () => selectTool(button.dataset.tool)));
$('#delete-drawing').addEventListener('click', removeSelected); $('#undo-drawing').addEventListener('click', undoDrawing);
$('#line-color').addEventListener('input', () => {
  if (drawingsLocked || !state.selected) return;
  const color = $('#line-color').value;
  chart.overrideOverlay({ id: state.selected, styles: { line: { color }, polygon: { color: `${color}18`, borderColor: color }, rect: { color: `${color}18`, borderColor: color }, text: { color } } });
  const overlay = chart.getOverlayById(state.selected); if (overlay) { recordDrawing(overlay); }
});
document.addEventListener('keydown', (event) => {
  if (event.target.matches('input,textarea,select') || $('dialog[open]')) return;
  if (event.key === 'Escape') selectTool('cursor');
  if (event.altKey && event.key.toLowerCase() === 'r') { event.preventDefault(); selectTool('measurementRuler'); }
  if (drawingsLocked || ruler.armed) return;
  if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); removeSelected(); }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); undoDrawing(); }
});

const watchQuotes = new Map();
const unavailableQuotes = new Set();
const quoteJobs = new Map();
const quoteInterval = 1000;
let polledSymbol;

async function runQuotes(job) {
  const {market, codes, query} = job;
  job.running = true;
  const started = performance.now();
  const controller = job.controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  let rows = {};
  try {
    const res = await fetch('/api/watch-quotes?' + query, {signal:controller.signal,cache:'no-store'});
    if (res.ok) rows = (await res.json()).quotes || {};
  } catch { /* Keep the last snapshot on an upstream failure. */ }
  finally { clearTimeout(timeout); job.running = false; }
  if (quoteJobs.get(query) !== job || document.hidden) return;
  try {
    const active = symbolKey(state);
    let success = false;
    for (const code of codes) {
      const key = market + ':' + code, q = rows[code], old = watchQuotes.get(key);
      const valid = q && Number.isFinite(q.price) && q.price > 0 && Number.isFinite(q.pct) &&
                    Number.isSafeInteger(q.tick) && (!old || q.tick >= old.tick);
      if (valid) {
        watchQuotes.set(key,q);
        unavailableQuotes.delete(key);
        success = true;
      } else unavailableQuotes.add(key);
      if (key === active) updateActiveQuote();
    }
    job.failures = success ? 0 : Math.min(5, job.failures + 1);
    // Preserve focus, scroll and pointer targets while prices change.
    for (const button of $$('#watchlist [data-watch]')) {
      const item = state.watchlist[Number(button.dataset.watch)];
      if (!item || item.market !== market) continue;
      const node = button.querySelector('.watch-quote');
      const {html, color, detail} = quoteContents(item);
      if (node.title !== detail) node.title = detail;
      if (node.className !== color) node.className = color;
      if (node.innerHTML !== html) node.innerHTML = html;
    }
  } finally {
    // Independent batches: a slow feed cannot stall another market. No catch-up bursts.
    const delay = quoteInterval * 2 ** job.failures - (performance.now() - started);
    if (quoteJobs.get(query) === job && !document.hidden) {
      job.timer = setTimeout(() => runQuotes(job), Math.max(50, delay));
    }
  }
}

function refreshWatchQuotes(immediate = false) {
  const groups = new Map(), wanted = new Map();
  polledSymbol = symbolKey(state);
  if (!document.hidden && navigator.onLine !== false) {
    for (const item of [state,...state.watchlist]) {
      if (!['cn','us','fx','crypto'].includes(item.market)) continue;
      if (!groups.has(item.market)) groups.set(item.market, new Set());
      groups.get(item.market).add(BoardDrawings.symbolCode(item.market, item.symbol));
    }
    for (const [market, symbols] of groups) {
      const all = [...symbols].sort(), size = market === 'crypto' ? 1 : 40;
      for (let i = 0; i < all.length; i += size) {
        const codes = all.slice(i, i+size);
        const query = new URLSearchParams({market});
        for (const code of codes) query.append('symbol',code);
        wanted.set(query.toString(),{market,codes,query:query.toString(),failures:0});
      }
    }
  }
  for (const [key,job] of quoteJobs) {
    if (wanted.has(key)) continue;
    quoteJobs.delete(key);
    clearTimeout(job.timer);
    job.controller.abort();
  }
  for (const [key,job] of wanted) {
    const existing = quoteJobs.get(key);
    if (existing) {
      if (immediate === true && !existing.running) {
        clearTimeout(existing.timer);
        runQuotes(existing);
      }
      continue;
    }
    quoteJobs.set(key,job);
    runQuotes(job);
  }
}
for (const type of ['offline','online','pageshow']) window.addEventListener(type,refreshWatchQuotes);
document.addEventListener('visibilitychange', refreshWatchQuotes);

function priceDigits(item,price) {
  return item.market === 'fx' ? (item.symbol === 'XAUUSD' ? 2 : item.symbol.includes('JPY') ? 3 : 5) : price < 1 ? 6 : 2;
}
function quoteContents(item) {
  const key = symbolKey(item), q = watchQuotes.get(key), failed = unavailableQuotes.has(key);
  const digits = priceDigits(item,q?.price);
  const detail = q ? quoteTime(item.market, q) + (failed ? ' · 本轮未更新' : '') : failed ? '报价暂不可用，将自动重试' : '正在获取报价';
  const quoteHtml = q ? `<b>${percentText(q.pct)}</b><small>${format(q.price,digits)}${failed ? ' · 旧' : ''}</small>` : `<b>—</b><small>${failed ? '暂无报价' : '获取中'}</small>`;
  return {html:quoteHtml, color:'watch-quote ' + (q ? direction(q.pct) : ''), detail};
}
function renderWatchlist() {
  const visible = state.watchlist.filter((item) => state.filter === 'all' || item.market === state.filter);
  $('#watchlist').innerHTML = visible.map((item) => {
    const index = state.watchlist.indexOf(item);
    const {html, color, detail} = quoteContents(item);
    return `<div class="watch-row ${symbolKey(item) === symbolKey(state) ? 'selected' : ''}"><button class="watch-item" data-watch="${index}" title="查看${escapeHtml(item.name)}"><span class="watch-icon ${item.market}">${escapeHtml(item.market === 'crypto' ? (item.symbol.startsWith('BTC') ? '₿' : 'Ξ') : item.market === 'fx' ? '⇄' : item.symbol.slice(0, 1))}</span><span class="watch-name"><strong>${escapeHtml(item.symbol)}</strong><small>${escapeHtml(item.name)} · ${marketNames[item.market]}</small></span><span class="${color}" title="${escapeHtml(detail)}">${html}</span><span class="watch-arrow">›</span></button><button class="remove-watch" data-remove="${index}" title="移出自选" aria-label="移除${escapeHtml(item.symbol)}">×</button></div>`;
  }).join('') || '<p class="empty-list">还没有自选，点击右上角＋添加当前品种。</p>';
}
function updateWatchlistName() {
  const name = state.meta?.name;
  if (!name || name === state.meta.symbol) return;
  if (state.market !== 'cn' && state.market !== 'us') return;
  let changed = false;
  state.watchlist.forEach((item) => {
    if (item.market !== state.market) return;
    const same = symbolKey(item) === symbolKey(state);
    if (same && item.name !== name) {
      item.name = name; changed = true;
    }
  });
  if (changed) store.set('watchlist', state.watchlist);
}
async function hydrateWatchlistNames() {
  const pending = state.watchlist.filter((item) => {
    if (item.market === 'cn') return /^(?:SH|SZ|BJ)?\d{6}$/i.test(item.name || '') || !item.name;
    if (item.market === 'us') return !item.name || item.name.toUpperCase() === item.symbol.toUpperCase();
    return false;
  });
  if (!pending.length) return;
  const results = await Promise.all(pending.map(async (item) => {
    try {
      const endpoint = item.market === 'cn' ? 'cn-name' : 'us-name';
      const response = await fetch(`/api/${endpoint}?symbol=${encodeURIComponent(item.symbol)}`);
      const result = await response.json();
      return result.name ? { item, name: result.name } : null;
    } catch { return null; }
  }));
  let changed = false;
  results.filter(Boolean).forEach(({ item, name }) => { if (item.name !== name) { item.name = name; changed = true; } });
  if (changed) { store.set('watchlist', state.watchlist); renderWatchlist(); }
}
$('#watchlist').addEventListener('click', (event) => {
  const remove = event.target.closest('[data-remove]');
  if (remove) { state.watchlist.splice(Number(remove.dataset.remove), 1); store.set('watchlist', state.watchlist); renderWatchlist(); refreshWatchQuotes(); return; }
  const button = event.target.closest('[data-watch]');
  if (button) { const item = state.watchlist[Number(button.dataset.watch)]; state.market = item.market; state.symbol = item.symbol; syncControls(); load(); }
});
$('#add-watch').addEventListener('click', () => {
  if (!state.meta || !$('#error').hidden || !$('#loading').hidden) return toast('请先成功加载品种');
  if (state.market === 'csv') return toast('CSV品种请在本次会话使用，不能从行情接口重新加载');
  if (state.watchlist.some((item) => symbolKey(item) === symbolKey(state))) return toast('该品种已在自选列表');
  state.watchlist.push({ market: state.market, symbol: state.symbol, name: state.meta.name }); store.set('watchlist', state.watchlist); renderWatchlist(); refreshWatchQuotes(); toast('已加入自选');
});
$$('[data-filter]').forEach((button) => button.addEventListener('click', () => { state.filter = button.dataset.filter; $$('[data-filter]').forEach((b) => b.classList.toggle('active', b === button)); renderWatchlist(); }));

function renderOpinions() {
  const opinions = Array.isArray(state.opinions) ? state.opinions : [];
  $('#opinion-count').textContent = opinions.filter((item) => !item.voided).length;
  $('#opinion-list').innerHTML = opinions.length ? [...opinions].reverse().map((item) => `<article class="opinion-item ${item.voided ? 'voided' : ''}"><header><strong>${item.voided ? '已作废' : '有效观点'}</strong><time>${escapeHtml(new Date(item.createdAt).toLocaleString('zh-CN'))}</time></header><p>${escapeHtml(item.content).replace(/\n/g, '<br>')}</p><small>来源：${escapeHtml(item.source)}</small><button type="button" class="text-button opinion-void" data-opinion-id="${escapeHtml(item.id)}">${item.voided ? '恢复观点' : '作废观点'}</button></article>`).join('') : '<p class="empty-list">还没有观点。提交第一条，把你的研究沉淀为本地知识库。</p>';
}
async function refreshOpinions() {
  try {
    const response = await fetch('/api/opinions'), result = await response.json();
    if (!response.ok) throw new Error(result.error || '观点库读取失败');
    state.opinions = Array.isArray(result.data) ? result.data : []; renderOpinions();
  } catch (error) { toast(error.message); }
}
async function saveOpinion(path, payload = {}) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || '观点库保存失败');
  return result.data;
}
$('#opinions-button').addEventListener('click', () => { renderOpinions(); $('#opinions-dialog').showModal(); });
$('#opinion-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const content = $('#opinion-content').value.trim(), source = $('#opinion-source').value.trim();
  if (!content || !source) return;
  const submit = event.submitter; submit.disabled = true;
  saveOpinion('/api/opinions', { content, source }).then((opinion) => { state.opinions.push(opinion); renderOpinions(); event.target.reset(); toast('观点已保存到项目知识库'); })
    .catch((error) => toast(error.message)).finally(() => { submit.disabled = false; });
});
$('#opinion-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-opinion-id]'); if (!button) return;
  const item = state.opinions.find((opinion) => opinion.id === button.dataset.opinionId); if (!item) return;
  button.disabled = true;
  saveOpinion(`/api/opinions/${encodeURIComponent(item.id)}/${item.voided ? 'restore' : 'void'}`).then((updated) => {
    Object.assign(item, updated); renderOpinions(); toast(item.voided ? '观点已作废，记录仍保留在知识库中' : '观点已恢复为有效');
  }).catch((error) => toast(error.message)).finally(() => { button.disabled = false; });
});

function syncControls() {
  CnVolatility.setInstrument(state.market,state.symbol);
  hideCnSuggestions();
  $('#market').value = state.market; $('#symbol').value = state.symbol; $('#anchor').value = state.anchor;
  renderPeriods(); $('#period-current').textContent = label();
  $('#period-label').textContent = label(); $('#market-label').textContent = marketLabels[state.market];
  renderWatchlist(); renderSymbolTabs(); remember();
}
function fitRange() {
  if (!state.data.length) return;
  const count = state.range === 'all' ? state.data.length : Math.min(Number(state.range), state.data.length);
  const width = chart.getDom('candle_pane','main').clientWidth;
  chart.setBarSpace(Math.max(1, Math.min(50, (width - defaultRightGap) / count)));
  chart.scrollToRealTime();
}
const planTicket = BoardPlanTicket.mount(chart, () => state, () => selectTool('cursor'));
const barFields = ['timestamp','open','high','low','close','volume','turnover','endTimestamp','count'];
function sameBar(a,b) { return a === b || barFields.every(k => a[k] === b[k]); }
function refreshBars(next) {
  const old = chart.getDataList();
  const last = old.length - 1;
  if (last >= 0 && next.length >= old.length && next.length <= old.length + 1 &&
      old[last].timestamp === next[last].timestamp && old.every((bar,i) => i === last || sameBar(bar,next[i]))) {
    if (!sameBar(old[last],next[last])) chart.updateData(next[last]);
    if (next.length > last + 1) chart.updateData(next[last + 1]);
    return;
  }
  // The feed may revise older candles or shift the history window.
  const range = chart.getVisibleRange();
  const nearLatest = range.to >= old.length;
  const anchor = old[nearLatest ? last : Math.min(last,Math.max(0,range.to - 1))];
  const options = {paneId:'candle_pane'};
  const x = anchor && chart.convertToPixel({timestamp:anchor.timestamp},options).x;
  chart.applyNewData(next.slice(), false);
  if (Number.isFinite(x)) {
    const timestamp = nearLatest ? next.at(-1).timestamp : anchor.timestamp;
    const after = chart.convertToPixel({timestamp},options).x;
    if (Number.isFinite(after)) chart.scrollByDistance(x - after);
  }
  for (const row of state.drawings.values()) {
    const projected = BoardDrawings.project(row,next,state.period);
    if (row.name === 'measurementRuler') keepMeasurementDates(projected,row);
    chart.overrideOverlay({id:row.id,points:projected.points});
  }
}
function showLastPrice(last, prev, decimals, live = false) {
  $('#last-price').textContent = format(last.close, decimals);
  const change = prev ? last.close - prev.close : null;
  $('#last-change').textContent = prev ? `${change > 0 ? '+' : ''}${format(change, decimals)} (${percentText(ChartStudies.candleChange(last, prev))}) · 较上根${label()}K线` : '— · 暂无上根K线';
  $('#last-change').className = direction(change);
  updateOpenSymbolQuote(last, prev, decimals, live);
}
function updateActiveQuote() {
  if (document.hidden || state.market === 'csv' || !state.data.length ||
      displayedKey !== chartQuery(state)) return;
  const key = symbolKey(state), q = watchQuotes.get(key);
  const stale = unavailableQuotes.has(key);
  const title = q ? quoteTime(state.market, q) : '';
  $('#last-price').title = title + (stale ? ' · 报价暂未更新，正在重试' : ' · 前台每秒查询，时间以行情源为准');
  $('#last-price').classList.toggle('quote-stale', stale);
  if (!q || stale) return;
  const last = state.data.at(-1);
  const bar = MarketData.liveCandle(last,q,state.market,state.period);
  if (!bar || sameBar(last,bar)) return;
  const append = bar.timestamp > last.timestamp;
  if (append) state.data.push(bar);
  else state.data[state.data.length - 1] = bar;
  if (append || bar.volume !== last.volume) volumeBars = null;
  chart.updateData(bar);
  const prev = state.data.at(-2);
  if (hoverTime == null || hoverTime === bar.timestamp) showCandleChange(bar,prev);
  const decimals = priceDigits(state,bar.close);
  showLastPrice(bar, prev, decimals, true);
  const endDate = dateText(bar.endTimestamp || bar.timestamp);
  if (state.meta.lastDate !== endDate) {
    state.meta.lastDate = endDate;
    $('#data-time').textContent = `${state.meta.firstDate} — ${endDate}`;
  }
  if (append) {
    updateMaDepth();
    $('#bar-info').textContent = `${state.data.length}根 · 滚轮缩放 · 拖动平移`;
  }
}
function display(result, saved, preserve) {
  state.data = result.data.slice(); state.meta = {...result.meta};
  $('#bar-clock').textContent = state.meta.timeLabel || 'UTC';
  updateMaDepth();
  $('#plan-open').disabled = false;
  updateWatchlistName(); renderWatchlist();
  rememberOpenSymbol();
  const last = state.data.at(-1), prev = state.data.at(-2);
  showCandleChange(last, prev);
  if (!preserve) $('#measurement-readout').hidden = true;
  const decimals = priceDigits(state,last.close);
  chart.setPriceVolumePrecision(decimals, state.market === 'crypto' ? 4 : 0);
  if (preserve) refreshBars(state.data);
  else {
    chart.applyNewData(state.data.slice(), false);
    chart.setStyles({yAxis:{type:chart.getStyles().yAxis.type}});
    fitRange();
  }
  if (saved) restoreDrawings(saved);
  $('#instrument-name').textContent = state.meta.name; $('#instrument-code').textContent = state.meta.symbol;
  showLastPrice(last, prev, decimals);
  const warning = result.warning || (Number(state.period) > 1 && last.count < Number(state.period) ? `最新一根含${last.count}个交易日，未满${state.period}日` : `最新${label()}K线可能尚未收盘`);
  $('#status-dot').className = `status-dot ${result.stale ? 'warn' : 'ok'}`;
  $('#status-text').textContent = `${state.meta.source}${result.stale ? ' · 离线缓存' : result.cached ? ' · 本地缓存' : ''} · ${warning}`;
  $('#status-text').title = $('#status-text').textContent;
  $('#data-time').textContent = `${state.meta.firstDate} — ${state.meta.lastDate}`;
  $('#source-details').textContent = `${state.meta.source} · ${state.meta.currency} · ${state.meta.adjustment}\n${state.meta.notice}\n数据范围 ${state.meta.firstDate} — ${state.meta.lastDate}\n${state.meta.rawCount}根${result.intraday ? '基础' : '日'}线 → ${state.data.length}根${label()}K线\n获取时间 ${new Date(result.fetchedAt * 1000).toLocaleString('zh-CN')}`;
  $('#bar-info').textContent = `${state.data.length}根 · 滚轮缩放 · 拖动平移`;
  $('#anchor').min = state.meta.firstDate; $('#anchor').max = state.meta.lastDate;
}
const recentCharts = new Map(), chartRequests = new Map();
let displayedKey = null, displayedCsv = null;
let activeChartKey = null, nearbyTimer, intentTimer, intradayTimer;
function chartQuery(item) {
  return new URLSearchParams({market:item.market, symbol:item.symbol, period:state.period, anchor:state.anchor}).toString();
}
function recentChart(key) {
  const entry = recentCharts.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expires) return null;
  recentCharts.delete(key);
  recentCharts.set(key,entry);
  return entry.result;
}
function fetchChart(key, force = false) {
  const old = chartRequests.get(key);
  if (old && (!force || old.force) && !old.controller.signal.aborted) return old.promise;
  if (old) old.controller.abort();
  const controller = new AbortController();
  const req = {controller, force};
  req.promise = (async () => {
    const res = await fetch('/api/history?' + key + (force ? '&refresh=1' : ''), {signal:controller.signal});
    const result = await res.json();
    if (!res.ok || !result.data?.length) throw Error(result.error || '未找到有效行情');
    if (chartRequests.get(key) === req) {
      const now = Date.now();
      const expires = result.stale ? now + 5000 : result.intraday ? now + 30000 : Math.min(now + 60000, result.fetchedAt * 1000 + 300000);
      recentCharts.delete(key);
      recentCharts.set(key,{result,expires});
      while (recentCharts.size > 12) recentCharts.delete(recentCharts.keys().next().value);
    }
    return result;
  })().finally(() => { if (chartRequests.get(key) === req) chartRequests.delete(key); });
  chartRequests.set(key,req);
  return req.promise;
}
function warmChart(item) {
  if (!item || item.market === 'csv' || document.hidden || navigator.connection?.saveData) return;
  const key = chartQuery(item);
  if (key === activeChartKey || recentChart(key) || chartRequests.size >= 2) return;
  return fetchChart(key).catch(() => {});
}
function warmNearby(requestId) {
  clearTimeout(nearbyTimer);
  nearbyTimer = setTimeout(async () => {
    if (requestId !== state.requestId || state.market === 'csv' || document.hidden) return;
    const items = state.watchlist.filter(i => state.filter === 'all' || i.market === state.filter);
    const index = items.findIndex(i => symbolKey(i) === symbolKey(state));
    for (let offset=1; offset<=Math.min(2,items.length); offset++) {
      if (requestId !== state.requestId) break;
      await warmChart(items[(index + offset) % items.length]);
    }
  },400);
}
function targetForIntent(target) {
  const button = target.closest('[data-watch],[data-symbol-tab]');
  if (button?.hasAttribute('data-watch')) return state.watchlist[Number(button.dataset.watch)];
  return button && openSymbols.find(i => symbolKey(i) === button.dataset.symbolTab);
}
for (const container of [$('#watchlist'),$('#symbol-tabs')]) {
  container.addEventListener('pointerover', e => {
    clearTimeout(intentTimer);
    const item=targetForIntent(e.target);
    if (item) intentTimer=setTimeout(() => warmChart(item),100);
  });
  container.addEventListener('pointerleave', () => clearTimeout(intentTimer));
  container.addEventListener('pointerdown', e => warmChart(targetForIntent(e.target)), {passive:true});
  container.addEventListener('focusin', e => warmChart(targetForIntent(e.target)));
}
let nightSymbol = '', nightTimer, nightRequest;
const easternFormat = new Intl.DateTimeFormat('zh-CN',{timeZone:'America/New_York',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function refreshNight(force = false) {
  const symbol = state.market === 'us' ? state.symbol : '';
  if (!force && nightSymbol === symbol) return;
  clearTimeout(nightTimer);
  nightRequest?.abort();
  const changed = nightSymbol !== symbol;
  nightSymbol = symbol;
  const box = $('#us-night'), price = $('#us-night-price'), detail = $('#us-night-time');
  box.hidden = !symbol;
  if (!symbol) return;
  if (changed) {price.textContent='查询中…';price.style.color='';detail.textContent='';}
  if (document.hidden) return;
  const request = new AbortController(); nightRequest = request;
  const timeout = setTimeout(()=>request.abort(),15000);
  (async()=>{
    try {
      const res = await fetch('/api/us-overnight?'+new URLSearchParams({symbol}),{signal:request.signal,cache:'no-store'});
      if (!res.ok) throw Error();
      const q=await res.json();
      if (request !== nightRequest || symbol !== nightSymbol) return;
      price.style.color='';
      if (q.state === 'quote') {
        price.textContent = '$'+q.price.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:8})+(q.pct == null ? '' : '  '+percentText(q.pct));
        if(q.pct != null) price.style.color=changeColor(q.pct);
        detail.textContent='Nasdaq · 美东 '+easternFormat.format(new Date(q.asOf))+' 成交'+(q.realTime?'':' · 延时报价');
      } else {
        price.textContent=({closed:'非夜盘时段',unsupported:'指数无夜盘成交价',unavailable:'暂无本时段成交报价'})[q.state] || '暂无报价';
        detail.textContent=q.state==='closed'?'Nasdaq · 美东 21:00–次日 03:55':'';
      }
    } catch {
      if (request===nightRequest && symbol===nightSymbol) {price.style.color='';price.textContent='夜盘报价暂不可用';detail.textContent='';}
    } finally {
      clearTimeout(timeout);
      if (request===nightRequest && symbol===nightSymbol && !document.hidden) nightTimer=setTimeout(()=>refreshNight(true),60000);
    }
  })();
}
document.addEventListener('visibilitychange',()=>refreshNight(true));
const isIntradayPeriod = (period) => { try { const u = parsePeriod(period).unit; return u === 'm' || u === 'h'; } catch { return false; } };
async function load(refresh = false) {
  if (polledSymbol !== symbolKey(state)) refreshWatchQuotes();
  refreshNight(refresh);
  clearTimeout(intradayTimer);
  const requestId = ++state.requestId;
  state.controller?.abort(); state.controller = new AbortController();
  clearTimeout(nearbyTimer);
  const key = state.market === 'csv' ? null : chartQuery(state);
  if (activeChartKey !== key) chartRequests.get(activeChartKey)?.controller.abort();
  activeChartKey = key;
  const viewKey = key || chartQuery(state);
  const sameView = () => displayedKey === viewKey && (key || displayedCsv === state.csv) && state.data.length > 0;
  const hit = !refresh && key ? recentChart(key) : null;
  const preview = !sameView() && key && recentCharts.get(key)?.result;
  if (!sameView()) {
    planTicket.reset();
    clearDrawings();
    displayedKey = null;
    hoverTime = null;
    $('#last-price').title = '';
    $('#last-price').classList.remove('quote-stale');
  }
  $('#loading').hidden = true; $('#error').hidden = true; $('#refresh').disabled = true;
  let loadingTimer;
  if (!sameView() && key) {
    state.data = []; state.meta = null; chart.clearData();
    updateMaDepth(); $('#bar-clock').textContent = '';
    const item = state.watchlist.find(i => symbolKey(i) === symbolKey(state));
    $('#instrument-code').textContent = state.symbol;
    $('#instrument-name').textContent = item?.name || state.symbol;
    $('#last-price').textContent = '—'; $('#last-change').textContent = ''; $('#data-time').textContent = '';
    $('#bar-info').textContent = ''; $('#source-details').textContent = '';
    showCandleChange(null, null);
    $('#measurement-readout').hidden = true;
    $('#status-text').textContent = '正在载入历史 K 线…'; $('#status-dot').className = 'status-dot';
    loadingTimer = setTimeout(() => { if (requestId === state.requestId) $('#loading').hidden = false; },240);
  }
  async function show(result) {
    if (requestId !== state.requestId) return;
    if (!result.data?.length) throw Error('未找到有效行情');
    const preserve = sameView();
    let saved;
    if (!preserve || !state.drawingKey) {
      try { saved = await readDrawings(result.data, requestId); }
      catch (error) {
        if (requestId !== state.requestId) return;
        $('#drawing-save').textContent = '画线未载入'; toast(error.message);
      }
    }
    if (requestId !== state.requestId) return;
    display(result,saved,preserve);
    displayedKey = viewKey;
    updateActiveQuote();
    displayedCsv = state.market === 'csv' ? state.csv : null;
    clearTimeout(loadingTimer);
    $('#loading').hidden = true;
  }
  function updating() {
    $('#status-text').textContent = '正在更新行情，当前显示上次数据…';
    $('#status-dot').className = 'status-dot';
  }
  try {
    if (preview && !hit) await show(preview);
    if (requestId !== state.requestId) return;
    if (sameView() && !hit) updating();
    let result;
    if (state.market === 'csv') {
      if (!state.csv) throw new Error('请先导入CSV文件');
      const data = aggregateCsv(state.csv.bars, state.period, state.anchor);
      result = { data, meta: { name: state.csv.name, symbol: state.symbol, source: '本地CSV', currency: '原始单位', adjustment: '以CSV为准', notice: '用户导入日线；请自行确认复权和数据口径。', firstDate: dateText(state.csv.bars[0].timestamp), lastDate: dateText(state.csv.bars.at(-1).timestamp), rawCount: state.csv.bars.length }, fetchedAt: Date.now() / 1000 };
    } else {
      result = hit || await fetchChart(key, refresh);
    }
    if (requestId !== state.requestId) return;
    await show(result);
    if (requestId === state.requestId) warmNearby(requestId);
  } catch (error) {
    if (error.name === 'AbortError' || requestId !== state.requestId) return;
    if (sameView()) {
      $('#status-text').textContent = '行情更新失败，已保留上次数据 · ' + error.message;
      $('#status-text').title = $('#status-text').textContent;
      $('#status-dot').className = 'status-dot warn';
      return;
    }
    $('#error-text').textContent = error.message; $('#error').hidden = false;
    $('#status-text').textContent = '行情加载失败'; $('#status-dot').className = 'status-dot warn';
    $('#last-price').textContent = '—'; $('#last-change').textContent = '数据未加载'; $('#data-time').textContent = '';
    state.data = []; state.meta = null; chart.clearData();
    updateMaDepth(); $('#bar-clock').textContent = ''; showCandleChange(null,null);
  } finally {
    clearTimeout(loadingTimer);
    if (requestId === state.requestId) { $('#loading').hidden = true; $('#refresh').disabled = false; }
    // Keep intraday charts live while the tab is visible: re-fetch once a minute.
    if (requestId === state.requestId && state.data.length && state.market !== 'csv' && isIntradayPeriod(state.period) && !document.hidden) {
      intradayTimer = setTimeout(() => load(true), 60000);
    }
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(intradayTimer);
  else if (state.market !== 'csv' && isIntradayPeriod(state.period)) load(true);
});
let cnSearchTimer, cnSearchController;
let cnMatches = [], cnShown = 0;
const cnBox = $('#cn-suggestions');
function hideCnSuggestions() {
  clearTimeout(cnSearchTimer);
  cnSearchController?.abort();
  cnBox.hidden = true;
  cnBox.replaceChildren();
  cnMatches = [];
  cnShown = 0;
}
function appendCnMatches() {
  cnBox.querySelector('[data-more]')?.remove();
  for (const row of cnMatches.slice(cnShown, cnShown + 30)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'option';
    button.dataset.symbol = row.symbol;
    button.innerHTML = `<strong>${escapeHtml(row.name)}</strong><span>${escapeHtml(row.exchange)} · ${escapeHtml(row.symbol)}</span>`;
    cnBox.append(button);
    cnShown++;
  }
  if (cnShown < cnMatches.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.dataset.more = '';
    more.textContent = `显示更多（已显示 ${cnShown} / ${cnMatches.length}）`;
    cnBox.append(more);
  }
}
function cnMessage(text) {
  const message = document.createElement('small');
  message.className = 'cn-search-message';
  message.textContent = text;
  cnBox.replaceChildren(message);
  cnBox.hidden = false;
}
async function findCnMatches(query, submit = false) {
  const controller = new AbortController();
  cnSearchController = controller;
  try {
    const response = await fetch(`/api/cn-search?q=${encodeURIComponent(query)}`, {signal: controller.signal});
    if (!response.ok) throw new Error();
    const {data} = await response.json();
    if (controller.signal.aborted) return;
    if (!data.length) return cnMessage('没有找到匹配的 A 股');
    const normalize = (value) => value.normalize('NFKC').replace(/\s/g, '').toLowerCase();
    if (submit && (data.length === 1 || normalize(data[0].name) === normalize(query))) {
      state.market = 'cn'; state.symbol = data[0].symbol;
      syncControls(); load(); return;
    }
    cnMatches = data;
    cnShown = 0;
    cnBox.replaceChildren();
    appendCnMatches();
    cnBox.hidden = false;
  } catch {
    if (!controller.signal.aborted) cnMessage('暂时无法搜索，请稍后重试');
  }
}
$('#symbol').addEventListener('input', () => {
  hideCnSuggestions();
  const query = $('#symbol').value.trim();
  if ($('#market').value === 'cn' && query) {
    cnSearchTimer = setTimeout(() => findCnMatches(query), 180);
  }
});
cnBox.addEventListener('click', (event) => {
  if (event.target.closest('[data-more]')) return appendCnMatches();
  const button = event.target.closest('[data-symbol]');
  if (!button) return;
  state.market = 'cn'; state.symbol = button.dataset.symbol;
  syncControls(); load();
});
document.addEventListener('click', (event) => {
  if (!event.composedPath().includes($('#symbol-form'))) hideCnSuggestions();
});
$('#symbol-form').addEventListener('submit', (event) => {
  event.preventDefault();
  hideCnSuggestions();
  const market = $('#market').value, query = $('#symbol').value.trim();
  if (market === 'cn' && query && !/^(?:(?:sh|sz|bj)?\d{6})$/i.test(query)) {
    findCnMatches(query, true); return;
  }
  state.market = market; state.symbol = market === 'cn' ? query : query.toUpperCase();
  syncControls(); load();
});
$('#market').addEventListener('change', () => { const market = $('#market').value; if (market === 'csv') return $('#csv-file').click(); state.market = market; state.symbol = defaults.find((item) => item.market === market).symbol; syncControls(); load(); });
const standardPeriods = [
  { title: '分', values: ['1m', '5m', '15m', '30m'] },
  { title: '时', values: ['1h', '2h', '4h'] },
  { title: '天', values: ['1', '2', '3', '5', '10'] },
  { title: '周', values: ['W', '2W', '3W'] },
  { title: '月', values: ['M', '3M', '6M', '12M'] },
];
let customPeriods = store.get('custom-periods', []);
customPeriods = (Array.isArray(customPeriods) ? customPeriods : []).flatMap((value) => { try { return [parsePeriod(value).key]; } catch { return []; } });
try { state.period = parsePeriod(state.period).key; } catch { state.period = '3'; }
const isStandardPeriod = (value) => standardPeriods.some((group) => group.values.includes(value));
if (!isStandardPeriod(state.period) && !customPeriods.includes(state.period)) customPeriods.push(state.period);
function renderPeriods() {
  const groups = [...standardPeriods, ...(customPeriods.length ? [{ title: '自定义', values: [...new Set(customPeriods)] }] : [])];
  $('#period-options').innerHTML = groups.map((group) => `<section class="period-group"><h3>${group.title}</h3>${group.values.map((value) => `<div class="period-row"><button data-period="${value}" class="period-option ${state.period === value ? 'active' : ''}" ${state.period === value ? 'aria-current="true"' : ''}>${label(value).replace(/(日|周|月|分|时)$/, ' $1')}<span aria-hidden="true">${state.period === value ? '✓' : ''}</span></button>${group.title === '自定义' ? `<button class="remove-period" data-remove-period="${value}" aria-label="移除${label(value)}自定义周期" title="移除自定义周期">×</button>` : ''}</div>`).join('')}</section>`).join('');
}
function closePeriodMenu(focus = false) {
  $('#period-menu').hidden = true; $('#period-toggle').setAttribute('aria-expanded', 'false');
  if (focus) $('#period-toggle').focus();
}
$('#period-toggle').addEventListener('click', () => {
  const open = $('#period-menu').hidden;
  $('#period-menu').hidden = !open; $('#period-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('#period-menu').scrollTop = 0;
});
document.addEventListener('click', (event) => { if (!event.target.closest('.period-picker')) closePeriodMenu(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('#period-menu').hidden) closePeriodMenu(true); });
$('#period-options').addEventListener('click', (event) => {
  const remove = event.target.closest('[data-remove-period]');
  if (remove) { customPeriods = customPeriods.filter((value) => value !== remove.dataset.removePeriod); store.set('custom-periods', customPeriods); renderPeriods(); $('#add-period').focus(); return; }
  const button = event.target.closest('[data-period]'); if (!button) return;
  if (state.market === 'csv' && isIntradayPeriod(button.dataset.period)) {
    closePeriodMenu(true); return toast('日线 CSV 无法合成分钟线或小时线');
  }
  const changed = state.period !== button.dataset.period;
  state.period = button.dataset.period; closePeriodMenu(true); syncControls(); if (changed) load();
});
$('#add-period').addEventListener('click', () => { closePeriodMenu(); $('#custom-period-dialog').showModal(); $('#custom-count').focus(); $('#custom-count').select(); });
$('#custom-unit').addEventListener('change', () => {
  const unit = $('#custom-unit').value;
  $('#custom-count').max = { m: 240, h: 12, D: 250, W: 52, M: 120 }[unit];
  $('#custom-period-hint').textContent = { m: '1–240 分钟，股票从开盘起算，跳过午休。', h: '1–12 小时，股票按交易时间累加，收盘后不跨日。', D: '1–250个交易日；跳过休市日。', W: '1–52个自然周；每周从周一开始。', M: '1–120个自然月；3月为季度，12月为年线。' }[unit];
});
$('#period-form').addEventListener('submit', (event) => {
  event.preventDefault();
  try {
    const unit = $('#custom-unit').value, count = Number($('#custom-count').value);
    const { key } = parsePeriod(`${count}${unit === 'D' ? '' : unit}`);
    if (state.market === 'csv' && isIntradayPeriod(key)) {
      $('#custom-period-dialog').close(); return toast('日线 CSV 无法合成分钟线或小时线');
    }
    if (!isStandardPeriod(key) && !customPeriods.includes(key)) customPeriods.push(key);
    store.set('custom-periods', customPeriods); state.period = key;
    $('#custom-period-dialog').close(); syncControls(); load(); $('#period-toggle').focus();
  } catch (error) { toast(error.message); }
});
$('#settings-button').addEventListener('click', () => {
  $('#chart-palette').value = palette;
  $('#settings-dialog').showModal();
});
$('#settings-form').addEventListener('submit', event => {
  event.preventDefault();
  palette = $('#chart-palette').value;
  store.set('price-palette',palette); applyPriceColors();
  const anchor = $('#anchor').value;
  $('#settings-dialog').close();
  if (state.anchor !== anchor) { state.anchor = anchor; syncControls(); load(); }
  else showCandleChange(state.data.at(-1), state.data.at(-2));
});
$('#help').addEventListener('click', () => $('#help-dialog').showModal());
$$('.close-dialog').forEach((button) => button.addEventListener('click', () => { button.closest('dialog').close(); $('#anchor').value = state.anchor; }));
$('#refresh').addEventListener('click', () => { refreshWatchQuotes(true); load(true); }); $('#retry').addEventListener('click', () => load(true));
function setRange(range) {
  state.range = range;
  for (const b of $$('[data-range]')) b.classList.toggle('active', b.dataset.range === range);
  fitRange();
}
$$('[data-range]').forEach(b => b.addEventListener('click', () => setRange(b.dataset.range)));
$('#reset-view').addEventListener('click', () => {
  if (!state.data.length) return;
  chart.setStyles({yAxis:{type:chart.getStyles().yAxis.type}});
  chart.setOffsetRightDistance(defaultRightGap);
  setRange('120');
});
$('#latest').addEventListener('click', () => chart.scrollToRealTime(200));
function download(url, name) { const link = document.createElement('a'); link.href = url; link.download = name; link.click(); }
$('#screenshot').addEventListener('click', () => {
  if (!state.data.length) return toast('请先加载行情');
  const picture = chart.getConvertPictureUrl(true, 'png', '#ffffff');
  const bytes = Uint8Array.from(atob(picture.split(',')[1]), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  download(url, `${state.symbol}-${label()}.png`); setTimeout(() => URL.revokeObjectURL(url), 3000);
});
$('#export-csv').addEventListener('click', () => {
  if (!state.data.length) return toast('请先加载行情');
  const stamp = ts => state.meta?.timeBasis === 'open' ? new Date(ts).toISOString().slice(0,16).replace('T',' ') : dateText(ts);
  const text = 'date,open,high,low,close,volume,end_date,session_count\n' + state.data.map((bar) => [stamp(bar.timestamp), bar.open, bar.high, bar.low, bar.close, bar.volume, stamp(bar.endTimestamp), bar.count].join(',')).join('\n');
  const url = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' })); download(url, `${state.symbol}-${label()}.csv`); setTimeout(() => URL.revokeObjectURL(url), 3000);
});

$('#import-button').addEventListener('click', () => $('#csv-file').click());
$('#csv-file').addEventListener('cancel', () => { $('#market').value = state.market; });
$('#csv-file').addEventListener('change', async () => {
  const file = $('#csv-file').files[0]; if (!file) return;
  try {
    if (file.size > 10 * 1024 * 1024) throw new Error('CSV文件请控制在10MB以内');
    const bars = parseCsv(await file.text());
    state.csv = { name: file.name.replace(/\.csv$/i, ''), bars };
    state.market = 'csv'; state.symbol = state.csv.name;
    if (isIntradayPeriod(state.period)) { state.period = '1'; toast('已按 CSV 日线数据切换至日线'); }
    if (state.anchor < dateText(bars[0].timestamp) || state.anchor > dateText(bars.at(-1).timestamp)) state.anchor = dateText(bars[0].timestamp);
    syncControls(); load();
  } catch (error) { toast(error.message); $('#market').value = state.market; }
  $('#csv-file').value = '';
});
flushChanges(); renderOpinions(); refreshOpinions(); syncControls(); hydrateWatchlistNames(); refreshWatchQuotes(); load();
})();
