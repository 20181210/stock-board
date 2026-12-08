'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {measure} = require('../public/volatility-math.js');
function series(s, i=s.map(()=>100)) {
  return s.map((stock,n)=>({stock, index:i[n], date:'2026-11-'+String(10+n).padStart(2,'0'), eligible:true}));
}
test('shorter interval can trigger although the full three days do not',()=>{
  const r=measure(series([110,100,110,121]),[3,20,-20]);
  assert.equal(r.hit,true);assert.equal(r.n,2);assert.equal(r.covered,3);
  assert.ok(Math.abs(r.value-21)<1e-8);
});
test('deviation subtracts benchmark period return and uses inclusive, unrounded thresholds',()=>{
  assert.equal(measure(series([100,130],[100,110]),[3,20,-20]).hit,true);
  assert.equal(measure(series([100,129.999],[100,110]),[3,20,-20]).hit,false);
  const r=measure(series([100,40]),[10,150,-60]);assert.equal(r.hit,true);
  assert.equal(r.upPrice,250);assert.equal(r.downPrice,40);
});
test('announcement reset and ineligible sessions stop the lookback',()=>{
  const rows=series([100,110,121]);
  assert.equal(measure(rows,[3,20,-20],'2026-11-12').hit,false);
  rows[1].eligible=false;
  assert.equal(measure(rows,[3,20,-20]).covered,1);
  rows[2].eligible=false;
  assert.equal(measure(rows,[3,20,-20]),null);
});
test('long rules inspect at most their specified number of sessions',()=>{
  const rows=series(Array(31).fill(100));assert.equal(measure(rows,[10,100,-50]).covered,10);
  assert.equal(measure(rows,[30,200,-70]).covered,30);
});

test('distances use the best eligible window separately for each direction',()=>{
  const rows=series([100,130,90,120]);
  const r=measure(rows,[3,20,-20]);
  assert.ok(Math.abs(r.upperMargin-(120/90*100-120))<1e-9);
  assert.ok(Math.abs(r.lowerMargin-(-20-(120/130-1)*100))<1e-9);
  assert.notEqual(r.upperStart,r.lowerStart);
  assert.ok(Math.abs(measure(series([100,80]),[3,20,-20]).lowerMargin)<1e-9);
});
test('a disclosure on the closing day resets only the simulation period',()=>{
  const rows=series([100,110,121]);
  const r=measure([...rows,{date:null,eligible:true,stock:133.1,index:100}],[3,20,-20],null,rows.at(-1).date);
  assert.equal(r.covered,1);assert.equal(r.hit,false);
});

const {projectLimitUps, limitPrice} = require('../public/volatility-math.js');
test('board prices are compounded and rounded each day, including half cents and one-tick moves',()=>{
  assert.equal(limitPrice(10.05,10),11.06);
  assert.equal(limitPrice(0.03,10),0.04);
  assert.equal(limitPrice(0.01,-10),0.01);
  for (const [rate,rule,days,trigger,close] of [
    [10,[3,20,-20],2,120,121],[20,[3,30,-30],2,130,144],[30,[3,40,-40],2,140,169],
    [10,[10,100,-50],8,200,214.37],[10,[30,200,-70],12,300,313.86]
  ]) {
    const rows=series([100]);
    assert.deepEqual(projectLimitUps(rows,rule,rate),{days,trigger,close,nextTrigger:trigger});
    assert.equal(rows.length,1);
  }
});
test('roll off the oldest low and distinguish hitting the price from closing at limit up',()=>{
  const rows=series([10,12,11.99,11.99]),rule=[3,20,-20];
  assert.equal(measure(rows,rule).upPrice,12);
  assert.deepEqual(projectLimitUps(rows,rule,10),{days:2,trigger:14.39,close:14.51,nextTrigger:14.39});
  assert.equal(projectLimitUps(series([100,80]),rule,10).days,2);
  assert.equal(projectLimitUps(rows,[3,90,-40],10).days,null);
});
test('known reset restarts the count even after a hit; simulated day is already included',()=>{
  const rule=[3,20,-20],rows=series([100,110,121]);
  assert.equal(projectLimitUps(rows,rule,10).days,0);
  const event=rows.at(-1).date;
  assert.equal(projectLimitUps(rows,rule,10,event).days,2);
  const simulated={stock:133.1,index:100,date:null,eligible:true};
  assert.equal(projectLimitUps([...rows,simulated],rule,10,event).days,1);
  assert.equal(projectLimitUps(series([100,110],[100,120]),rule,10).days,2);
});
