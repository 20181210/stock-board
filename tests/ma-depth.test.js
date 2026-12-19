const test = require('node:test');
const assert = require('node:assert/strict');
const {historyNotice,defaultConfig} = require('../public/studies.js');
test('history warning tracks enabled lines, chart size, seed decay and offsets',()=>{
  const config=defaultConfig();
  assert.match(historyNotice(128,config).detail,/EMA676/);
  assert.equal(historyNotice(1023,config).label,'均线预热中');
  assert.equal(historyNotice(1970,config),null);
  config.defaultType='SMA';
  assert.equal(historyNotice(676,config),null);
  config.lines[6].offset=1;
  assert.equal(historyNotice(676,config).label,'均线历史不足');
  config.lines[6].enabled=false;
  assert.equal(historyNotice(676,config),null);
  config.defaultType='RMA';
  assert.match(historyNotice(676,config).detail,/RMA576/);
});
test('minute and hourly timestamps project to distinct candles and CSV stays daily',()=>{
  const drawing=require('../public/drawings.js');
  global.MarketData=require('../public/data.js');
  const t=Date.UTC(2026,11,14), m=60000;
  const bars=[570,630,780,840,2010].map(q=>({timestamp:t+q*m,endTimestamp:t+(q+60)*m}));
  for(const p of ['1h','60m']) {
    for(let i=-1;i<7;i++) assert.equal(drawing.indexAt(drawing.timeAt(i,bars,p),bars,p),i);
    assert.equal(drawing.indexAt(t+790*m,bars,p),2);
    assert.equal(drawing.indexAt(t+1440*m,bars,p),4);
    assert.throws(()=>MarketData.aggregateCsv(bars,p,'2026-11-30'),/CSV/);
  }
});
