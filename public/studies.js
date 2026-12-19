'use strict';
(function (root) {
  const periods = [8, 144, 169, 13, 338, 576, 676];
  const colors = ['#3060ff', '#1bb6c9', '#f2cf35', '#3060ff', '#ff982a', '#4caf58', '#ff5359'];
  const defaultConfig = () => ({ defaultType: 'EMA', fill: true, lines: periods.map((period, index) => ({ enabled: index !== 4, period, color: colors[index], type: 'default', source: 'close', offset: 0, almaOffset: 0.85, sigma: 6 })) });
  function sourceValue(bar, source) {
    if (source === 'hl2') return (bar.high + bar.low) / 2;
    if (source === 'hlc3') return (bar.high + bar.low + bar.close) / 3;
    if (source === 'ohlc4') return (bar.open + bar.high + bar.low + bar.close) / 4;
    return bar[source] ?? bar.close;
  }
  function movingAverage(values, period, type, almaOffset = 0.85, sigma = 6) {
    const output = Array(values.length).fill(null);
    let sum = 0, previous = null;
    const weights = type === 'ALMA' ? Array.from({ length: period }, (_, j) => Math.exp(-((j - almaOffset * (period - 1)) ** 2) / (2 * (period / sigma) ** 2))) : [];
    const weightSum = weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < values.length; i++) {
      sum += values[i]; if (i >= period) sum -= values[i - period];
      if (type === 'EMA') { previous = previous == null ? values[i] : values[i] * (2 / (period + 1)) + previous * (1 - 2 / (period + 1)); output[i] = previous; }
      else if (type === 'RMA') { if (i === period - 1) previous = sum / period; else if (i >= period) previous = (previous * (period - 1) + values[i]) / period; output[i] = previous; }
      else if (i >= period - 1) {
        if (type === 'SMA') output[i] = sum / period;
        else if (type === 'WMA') { let weighted = 0; for (let j = 0; j < period; j++) weighted += values[i - period + 1 + j] * (j + 1); output[i] = weighted / (period * (period + 1) / 2); }
        else if (type === 'ALMA') { let weighted = 0; for (let j = 0; j < period; j++) weighted += values[i - period + 1 + j] * weights[j]; output[i] = weighted / weightSum; }
      }
    }
    return output;
  }
  // Quantify dependence on the seed, not a forecast of price error.
  function historyNotice(count, config) {
    if (!count) return null;
    const short = [], warming = [];
    for (const line of config.lines) {
      if (!line.enabled) continue;
      const n = line.period, type = line.type === 'default' ? config.defaultType : line.type;
      const used = Math.max(0, count - Math.max(0,line.offset || 0));
      const name = type + n;
      if (used < n) short.push(name);
      else if (n > 1 && (type === 'EMA' || type === 'RMA')) {
        const weight = type === 'EMA' ? ((n-1)/(n+1)) ** (used-1) : (1-1/n) ** (used-n);
        if (weight > .01) warming.push(name);
      }
    }
    if (!short.length && !warming.length) return null;
    const message = [`当前共 ${count} 根 K 线。`];
    if (short.length) message.push(short.join('、') + ' 的可用历史不足一个周期。');
    if (warming.length) message.push(warming.join('、') + ' 的初始值权重仍高于 1%。');
    message.push('长均线可能与历史更长的平台有差异。');
    return {label:short.length ? '均线历史不足' : '均线预热中', detail:message.join('')};
  }
  function calculate(data, config) {
    const result = data.map(() => ({}));
    config.lines.forEach((line, index) => {
      if (!line.enabled) return;
      const type = line.type === 'default' ? config.defaultType : line.type;
      const values = movingAverage(data.map((bar) => sourceValue(bar, line.source)), line.period, type, line.almaOffset, line.sigma);
      values.forEach((value, i) => { const target = i + line.offset; if (value != null && target >= 0 && target < result.length) result[target][`ma${index}`] = value; });
    });
    return result;
  }
  function fibonacciLevels(points, extension = false, levels = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.414, 1.618, 2, 2.618]) {
    if (points.length < (extension ? 3 : 2)) return [];
    const difference = points[1].value - points[0].value;
    // Retracement follows the drawing direction: A is 0 and B is 1.
    // Extension retains its conventional C + (B - A) × ratio projection.
    return levels.map((ratio) => ({ ratio, value: extension ? points[2].value + difference * ratio : points[0].value + difference * ratio }));
  }
  const defaultFibonacciConfig = () => ({
    levels: [
      { ratio: 0, enabled: true, color: '#808994' }, { ratio: 0.236, enabled: true, color: '#e25563' },
      { ratio: 0.382, enabled: true, color: '#f09736' }, { ratio: 0.5, enabled: true, color: '#ccac35' },
      { ratio: 0.618, enabled: true, color: '#50a16d' }, { ratio: 0.786, enabled: true, color: '#20a9b7' },
      { ratio: 1, enabled: true, color: '#6d88a8' }, { ratio: 1.272, enabled: true, color: '#ec9a2f' },
      { ratio: 1.414, enabled: true, color: '#e75b67' }, { ratio: 1.618, enabled: true, color: '#9d6bba' },
      { ratio: 2, enabled: true, color: '#727ab2' }, { ratio: 2.618, enabled: true, color: '#5e8d99' },
    ], fill: true,
  });
  function candleChange(current, previous) {
    if (!current || !previous || !Number.isFinite(current.close) || !Number.isFinite(previous.close) || previous.close === 0) return null;
    return (current.close - previous.close) / previous.close * 100;
  }
  function candleAmplitude(current, previous) {
    if (!Number.isFinite(current?.high) || !Number.isFinite(current?.low) || current.high < current.low ||
        !Number.isFinite(previous?.close) || previous.close <= 0) return null;
    const percent = (current.high - current.low) / previous.close * 100;
    return Number.isFinite(percent) ? percent : null;
  }
  function measureRange(first, second) {
    const difference = second.value - first.value;
    return { difference, percentage: first.value === 0 ? null : difference / first.value * 100,
      bars: Number.isFinite(first.dataIndex) && Number.isFinite(second.dataIndex) ? Math.abs(Math.round(second.dataIndex) - Math.round(first.dataIndex)) : null,
      days: Number.isFinite(first.timestamp) && Number.isFinite(second.timestamp) ? Math.abs(second.timestamp - first.timestamp) / 86400000 : null };
  }
  const api = { historyNotice, defaultConfig, movingAverage, sourceValue, calculate, fibonacciLevels, defaultFibonacciConfig, candleChange, candleAmplitude, measureRange };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ChartStudies = api;
})(globalThis);
