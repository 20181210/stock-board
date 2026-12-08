'use strict';
(function(root) {
  function measure(rows, rule, reset, after) {
    const [limit, upper, lower] = rule, last = rows.at(-1);
    const candidates = [];
    for (let n = 1; n <= limit && n < rows.length; n++) {
      const first = rows[rows.length - n], base = rows[rows.length - n - 1];
      if (!first.eligible || (first.date && ((reset && first.date < reset) || (after && first.date <= after)))) break;
      const stockPct = 100 * (last.stock / base.stock - 1);
      const indexPct = 100 * (last.index / base.index - 1);
      const value = stockPct - indexPct;
      const upPrice = base.stock * (last.index / base.index + upper / 100);
      const downPrice = base.stock * (last.index / base.index + lower / 100);
      candidates.push({n, start:first.date, value, stockPct, indexPct, upPrice, downPrice,
        score:value >= 0 ? value / upper : value / lower});
    }
    if (!candidates.length) return null;
    const best = candidates.reduce((a,b) => a.score >= b.score ? a : b);
    const highest = candidates.reduce((a,b)=>a.value >= b.value ? a : b);
    const lowest = candidates.reduce((a,b)=>a.value <= b.value ? a : b);
    return {...best, upperMargin:highest.value-upper, lowerMargin:lower-lowest.value,
      upperStart:highest.start, lowerStart:lowest.start, covered:candidates.length, hit:best.score >= 1 - 1e-12,
      upPrice:Math.ceil(Math.min(...candidates.map(x=>x.upPrice))*100-1e-8)/100,
      downPrice:Math.floor(Math.max(...candidates.map(x=>x.downPrice))*100+1e-8)/100};
  }
  // Daily A-share limits use the previous close, rounded to cents, with a one-tick minimum move.
  function limitPrice(close, signedPercent) {
    const cents = Math.round(close * 100);
    const rounded = Math.floor((cents * (100 + signedPercent) + 50) / 100);
    const adjusted = signedPercent > 0 ? Math.max(cents + 1, rounded) : Math.min(cents - 1, rounded);
    return Math.max(1, adjusted) / 100;
  }

  function projectLimitUps(rows, rule, dailyLimit, after) {
    const path = rows.slice(), base = path.at(-1);
    if (!base || !(base.stock > 0 && base.index > 0 && dailyLimit > 0)) return null;
    const current = measure(path, rule, null, after);
    if (current && base.stock >= current.upPrice) return {days:0, trigger:current.upPrice, close:base.stock};
    let nextTrigger;
    for (let day = 1; day <= rule[0]; day++) {
      const stock = limitPrice(path.at(-1).stock, dailyLimit);
      path.push({stock, index:base.index, date:null, eligible:true});
      const metric = measure(path, rule, null, after);
      if (day === 1) nextTrigger = metric.upPrice;
      if (stock >= metric.upPrice) return {days:day, trigger:metric.upPrice, close:stock, nextTrigger};
    }
    return {days:null, nextTrigger};
  }
  const api = {measure, limitPrice, projectLimitUps};
  if (typeof module !== 'undefined') module.exports = api;
  else root.CnVolatilityMath = api;
})(globalThis);
