'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const d = require('../public/drawings.js');
global.MarketData = require('../public/data.js');
const ms = 86400000;
const days = Array.from({length:15}, (_,i)=>({timestamp:Date.UTC(2026,0,5)+(i+2*Math.floor(i/5))*ms}));
const weeks = [0,5,10].map(i=>({timestamp:days[i].timestamp,endTimestamp:days[i+4].timestamp}));
test('a weekly price edit preserves two distinct daily anchors on the same bar',()=>{
  const row = {id:'r',name:'rect',points:[{timestamp:days[6].timestamp,value:10},{timestamp:days[8].timestamp,value:12}]};
  const overlay = d.project(row,weeks,'W');
  assert.deepEqual(overlay.points.map(p=>p.dataIndex),[1,1]);
  overlay.points[0].value=9;
  assert.deepEqual(d.capture(overlay,row,weeks,'W').points,[{...row.points[0],value:9},row.points[1]]);
  overlay.points[1]={dataIndex:2,value:11};
  assert.equal(d.capture(overlay,row,weeks,'W').points[1].timestamp,weeks[2].timestamp);
});
test('out-of-range anchors can be drawn and revisited on their source scale',()=>{
  for(const i of [-5,16,35]) assert.equal(d.indexAt(d.timeAt(i,days,'1'),days,'1'),i);
});
test('period-specific copies repair missing timestamps without duplicating a line',async()=>{
  const row={id:'r',name:'segment',points:[{dataIndex:0,value:8},{dataIndex:1,value:10}]};
  const found=new Map([['r',[{row,period:null},{period:'W',anchor:'2025-01-01',row:{...row,points:[{timestamp:days[2].timestamp,value:8},row.points[1]]}}]]]);
  const migrated=await d.migrate(found,async(period)=>{assert.equal(period,'W');return weeks;});
  assert.deepEqual(migrated[0].points,[{timestamp:days[2].timestamp,value:8},{timestamp:weeks[1].timestamp,value:10}]);
});
test('aliases share a board and different exchanges keep independent boards',()=>{
  assert.equal(d.symbolCode('cn','000001'),'SZ000001'); assert.notEqual(d.symbolCode('cn','sh000001'),'SZ000001');
  assert.equal(d.symbolCode('cn','600519'),'SH600519'); assert.equal(d.symbolCode('crypto','BTC/USDT'),'BTCUSDT');
  assert.equal(d.symbolCode('us','NDX'),d.symbolCode('us','.NDX'));
});

const utc = date => Date.parse(date + 'T00:00:00Z');
test('a future daily anchor remains in its open calendar week or month',()=>{
  const bars = [{timestamp:utc('2026-11-30'),endTimestamp:utc('2026-12-01')}];
  assert.equal(d.indexAt(utc('2026-12-03'),bars,'W'),0);
  assert.equal(d.indexAt(utc('2026-12-07'),bars,'W'),1);
  const months=[{timestamp:utc('2026-11-02')},{timestamp:utc('2026-12-01')}];
  assert.equal(d.indexAt(utc('2026-12-30'),months,'M'),1);
  assert.equal(d.indexAt(utc('2027-01-02'),months,'M'),2);
  assert.equal(d.indexAt(utc('2026-11-01'),months,'M'),0);
  assert.equal(d.indexAt(utc('2026-12-03'),[{timestamp:utc('2026-10-01'),endTimestamp:utc('2026-12-01')}],'3M'),0);
});
test('calendar anchors retain their period even on holidays and in blank space',()=>{
  const weeks=[{timestamp:utc('2026-09-01')},{timestamp:utc('2026-09-08')}];
  assert.equal(d.indexAt(utc('2026-09-07'),weeks,'W'),1);
  for(const period of ['W','2W','M','3M']){
    const bars=[{timestamp:utc('2026-12-01')}];
    for(const i of [-3,-1,1,3])assert.equal(d.indexAt(d.timeAt(i,bars,period),bars,period),i);
  }
  const daily=[{timestamp:utc('2026-12-01')}];
  assert.equal(d.indexAt(utc('2026-12-01')+12*3600000,daily,'1'),0);
});
test('intraday estimates saved by an earlier build return to the same empty daily slot',()=>{
  const bars = ['2026-11-24','2026-11-25','2026-11-27','2026-11-30','2026-12-01'].map(date=>({timestamp:utc(date)}));
  const spacing=(bars.at(-1).timestamp-bars[0].timestamp)/(bars.length-1);
  const oldTime=bars.at(-1).timestamp+2*spacing;
  assert.equal(d.indexAt(oldTime,bars,'1'),bars.length+1);
  assert.equal(d.indexAt(d.timeAt(bars.length+1,bars,'1'),bars,'1'),bars.length+1);
});
