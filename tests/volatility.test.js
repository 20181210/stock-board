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
