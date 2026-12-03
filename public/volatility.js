'use strict';
window.CnVolatility = (() => {
  const get = id => document.getElementById('vol-' + id);
  const dialog = get('dialog'), open = get('open');
  const pct = x => (x > 0 ? '+' : '') + x.toFixed(2) + '%';
  let symbol = '', quote, mode, controller;
  function setInstrument(market, raw) {
    const code = market === 'cn' ? BoardDrawings.symbolCode(market,raw) : '';
    open.hidden = !/^(SH(60\d{4}|688\d{3})|SZ(00\d{4}|30\d{4})|BJ(92|4\d|8\d)\d{4})$/.test(code);
    if (code !== symbol && dialog.open) dialog.close();
    symbol = code;
  }
  function optionalNumber(id) {
    const field = get(id);
    return field.value !== '' && field.validity.valid ? field.valueAsNumber : null;
  }
  function distance(margin, unit) {
    if (Math.abs(margin) < 1e-9) return '刚好达到';
    const size = Math.abs(margin);
    const amount = size < 0.005 ? '不足0.01' : Number(size.toFixed(2)).toString();
    return (margin < 0 ? '还差 ' : '已超过 ') + amount + ' ' + unit;
  }
  function addText(parent, text, className) {
    const node = document.createElement('div');
    if (className) node.className = className;
    node.textContent = text; parent.append(node);
  }
  function renderAutomatic(next) {
    const date = quote.rows.at(-1).date;
    const report = quote.automatic?.disclosures?.[next ? 'next' : 'close'];
    const counts = get('counts'); counts.replaceChildren();
    get('record-link').href = 'https://data.eastmoney.com/stock/lhb,'+quote.symbol.slice(2)+'.html';
    if (report) {
      const start = e => e ? (e.start || '下一个有成交交易日') + ' 起算（披露日 ' + e.event + '）' : '本次测算前未查到已生效的重算记录';
      get('reset-summary').textContent = '普通异动：' + start(report.ordinary) + '；严重异动：' + start(report.serious);
      const uncertain = report.counts.unsigned || !report.complete;
      for (const [side,title] of [['up','向上'],['down','向下']]) {
        const count=report.counts[side];
        addText(counts,title+' '+count+' / '+quote.repeats+' 次 · '+(uncertain && count < quote.repeats ? '待核实完整次数' : distance(count-quote.repeats,'次')));
      }
      if (report.counts.unsigned) addText(counts,'另有 '+report.counts.unsigned+' 次已披露价格异动，方向尚待核实。');
      const today=report.today || [];
      if (today.length && !next) addText(counts,'本日披露：'+today.map(t=>({up:'向上价格异动',down:'向下价格异动',unsigned:'价格异动',turnover:'换手率异动',serious:'严重异动'})[t]).join('、')+'。本日保留触发区间，次一成交日重算。');
      get('record-source').textContent = '交易公开信息（东方财富汇总）截至 '+report.coverage+'。'+
        (next ? '次数按模拟日的10日窗口移入，只计已披露记录。' : '同向次数分别统计近10个交易日已披露的普通价格异动。')+
        (report.complete ? '' : '测算日的披露数据尚未齐备。');
    } else {
      get('reset-summary').textContent='交易公开信息暂不可用，重新起算日和已公告次数待核实。';
      get('record-source').textContent='可查看交易公开记录。';
    }
    get('turn').hidden = !quote.turnover;
    if (!quote.turnover) return report;
    const t = quote.automatic?.turnover, el = get('turn-result'); el.replaceChildren();
    if (!t) {
      addText(el,'缺少连续8个交易日的有效换手率，暂不能判定。');
      get('turn-source').textContent='搜狐历史行情 · 截至 '+date;
      return report;
    }
    const closeReport = quote.automatic.disclosures?.close;
    const resetInside = closeReport?.ordinary?.event >= t.recentStart;
    const ratio = t.ratio, enough = ratio !== null && ratio >= 30-1e-9 && t.total >= 20-1e-9;
    addText(el,'近3日累计 '+t.total.toFixed(2)+'% · 对20%门槛'+distance(t.total-20,'个百分点'));
    addText(el,ratio===null ? '此前5日日均值为零，倍数无法计算。' : '日均比值 '+ratio.toFixed(2)+' 倍 · 对30倍门槛'+distance(ratio-30,'倍'));
    addText(el,resetInside ? '距上次普通异动重算不足3个交易日。' :
      !closeReport?.complete ? '公告重置尚待核实。' :
      ratio===null ? '倍数条件待核实。' : enough ? '两项换手率条件均已达到。' : '两项换手率条件尚未同时达到。');
    get('turn-source').textContent='搜狐历史行情 · '+t.start+' 至 '+t.end+' · 此前5日日均 '+t.prior.toFixed(3)+'%。'+(next?'此项显示已收盘实绩。':'');
    return report;
  }

  function render() {
    if (!quote) return;
    const next = mode === 'next', rows = quote.rows.slice(), last = rows.at(-1);
    get('scenario').hidden = !next;
    dialog.querySelectorAll('[data-vol-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.volMode === mode)));
    const results = get('results');
    results.replaceChildren();
    const report = renderAutomatic(next);
    if (next) {
      const stock = optionalNumber('price'), move = optionalNumber('index');
      if (!(stock > 0) || move === null || move <= -100) {
        results.textContent = '请输入正收盘价和大于 −100% 的指数涨跌幅。'; return;
      }
      if (!quote.nextEligible) { results.textContent = '下一交易日仍在首次上市不限价期内。'; return; }
      const low = Math.round(last.stock * (100 - quote.dailyLimit)) / 100;
      const high = Math.round(last.stock * (100 + quote.dailyLimit)) / 100;
      if (stock < low || stock > high) {
        results.textContent = '假设次日为普通限价交易日且无除权除息，可模拟的收盘价为 ' + low.toFixed(2) + ' 至 ' + high.toFixed(2) + ' 元。'; return;
      }
      rows.push({stock,index:last.index*(1+move/100),date:null,eligible:true});
    }
    for (const rule of quote.rules) {
      const [limit,up,down] = rule, reset = limit === 3 ? report?.ordinary : report?.serious;
      const metric = CnVolatilityMath.measure(rows,rule,null,reset?.event);
      const card = document.createElement('section');
      card.className = 'vol-card' + (metric?.hit ? ' hit' : '');
      const head = document.createElement('header'), title = document.createElement('strong'), value = document.createElement('b');
      title.textContent = limit + '日内 · ' + (limit === 3 ? '普通异动' : '严重异动');
      value.textContent = metric ? pct(metric.value) : '—'; head.append(title,value); card.append(head);
      function line(text) { const el = document.createElement('small'); el.textContent=text;card.append(el); }
      line('偏离阈值 +' + up + '% / ' + down + '%');
      if (metric) {
        const end = next ? '模拟日' : last.date;
        const gap = (title,margin,start) => addText(card,title + distance(margin,'个百分点') + '（' + (start || end) + '起）',
          'vol-gap' + (margin >= -1e-9 ? ' reached' : ''));
        if (!report?.complete) line('公告尚未核全，差额仅为行情暂估。');
        gap('上行',metric.upperMargin,metric.upperStart);
        gap('下行',metric.lowerMargin,metric.lowerStart);
        line((metric.hit ? '达到价格阈值' : '已测区间未触及') + ' · ' + (metric.start || end) + ' 至 ' + end + '（' + metric.n + ' 个交易日）');
        line('个股 ' + pct(metric.stockPct) + '　指数 ' + pct(metric.indexPct) + '　已检查 ' + metric.covered + ' 个区间');
        if (next) line('按假设指数，上行触发价 ≥ ' + metric.upPrice.toFixed(2) + ' 元' + (metric.downPrice > 0 ? ' · 下行 ≤ ' + metric.downPrice.toFixed(2) + ' 元' : ' · 正价格范围内无下行触发价'));
      } else line('当前起算区间缺少可参与计算的交易日或前收盘价。');
      results.append(card);
    }

  }
  async function load() {
    controller?.abort();
    const req = new AbortController(); controller = req;
    quote = null; mode = 'close';
    get('symbol').textContent = symbol; get('message').textContent = '正在对齐个股与基准指数的收盘日线…';
    get('body').hidden = true; get('retry').hidden = true;
    try {
      const res = await fetch('/api/cn-volatility?symbol='+encodeURIComponent(symbol), {signal:req.signal});
      const data = await res.json();
      if (!res.ok) throw Error(data.error || '数据读取失败');
      if (req.signal.aborted) return;
      quote = data;
      const last = data.rows.at(-1);
      get('symbol').textContent = data.name + ' · ' + data.symbol + ' · ' + data.board;
      get('meta').textContent = '截至 ' + last.date + ' 收盘　个股 ' + last.stock.toFixed(2) + ' 元　基准 ' + data.indexName + '（' + data.indexCode + '）' + last.index.toFixed(2) + ' 点';
      get('notes').textContent = ['个股采用' + data.adjustment + '。',...data.notes].join(' ');
      get('price').value = last.stock.toFixed(2); get('index').value = 0;
      get('source').href = data.source;
      get('message').textContent=''; get('body').hidden=false; render();
    } catch (e) {
      if (!req.signal.aborted) { get('message').textContent=e.message;get('retry').hidden=false; }
    }
  }
  open.addEventListener('click',()=>{if (!open.hidden) {dialog.showModal();load();}});
  get('retry').onclick = load; get('close').onclick = ()=>dialog.close();
  dialog.addEventListener('close',()=>controller?.abort());
  dialog.addEventListener('input',render);
  dialog.querySelectorAll('[data-vol-mode]').forEach(b=>b.onclick=()=>{mode=b.dataset.volMode;render();});
  return {setInstrument};
})();
