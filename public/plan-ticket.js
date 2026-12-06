'use strict';
window.BoardPlanTicket = {
  mount(chart, getState, useCursor) {
    const $ = selector => document.querySelector(selector);
    const bar = $('#position-bar'), layer = $('#plan-layer'), opener = $('#plan-open');
    const dialog = $('#plan-ticket'), form = $('#plan-form');
    const keys = ['entry','stop','target'];
    const handles = Object.fromEntries(keys.map(k=>[k,layer.querySelector('[data-level="'+k+'"]')]));
    const names = {entry:'入场价',stop:'止损价',target:'止盈价'};
    const colors = {entry:'#456276',stop:'#c5525b',target:'#198668'};
    const max = 10n ** 20n - 1n;
    let levels = null, side = 'long', overlayId = null, drag = null, symbolName = '', precision = 2;
    function scaled(text) {
      if (!/^\d{1,12}(?:\.\d{1,8})?$/.test(text)) return 0n;
      const [whole,fraction=''] = text.split('.');
      return BigInt(whole + fraction.padEnd(8,'0'));
    }
    function decimal(v) {
      const digits = v.toString().padStart(9,'0');
      const fraction = digits.slice(-8).replace(/0+$/,'');
      return digits.slice(0,-8)+(fraction ? '.'+fraction : '');
    }
    function bounds(v,lo,hi) { return v<lo ? lo : v>hi ? hi : v; }
    function span(values, direction) {
      const sign = direction === 'long' ? 1n : -1n;
      return {risk:(values.entry-values.stop)*sign,reward:(values.target-values.entry)*sign};
    }
    function ratioText(risk,reward) {
      const cents = (reward*100n + risk/2n)/risk;
      return cents === 0n ? '< 0.01 : 1' : cents/100n+'.'+String(cents%100n).padStart(2,'0')+' : 1';
    }
    const pane = () => chart.getDom('candle_pane','main');
    function sizeLayer() {
      if (!levels) return;
      const r=pane().getBoundingClientRect(), host=layer.parentElement.getBoundingClientRect();
      Object.assign(layer.style,{left:r.left-host.left+'px',top:r.top-host.top+'px',width:r.width+'px',height:r.height+'px'});
    }
    new ResizeObserver(sizeLayer).observe(pane());
    function pixelPrice(y) {
      return chart.convertFromPixel({x:0,y},{paneId:'candle_pane'})?.value;
    }
    function screenUnits(price, digits=precision) {
      if (!Number.isFinite(price) || price<=0) return 1n;
      if (price>=1e12) return max;
      return scaled(price.toFixed(digits)) || 1n;
    }

    klinecharts.registerOverlay({
      name:'tradePlanPosition',totalStep:2,
      createPointFigures({bounding,yAxis}) {
        if (!levels) return [];
        const {width,height}=bounding;
        const y=Object.fromEntries(keys.map(k=>[k,yAxis.convertToPixel(Number(decimal(levels[k])))]));
        const left=width*(width<440?.025:.32),right=width*(width<440?.975:.94);
        const band=(key,color)=>({type:'rect',ignoreEvent:true,attrs:{x:left,y:Math.min(y.entry,y[key]),width:right-left,height:Math.abs(y.entry-y[key])},styles:{style:'fill',color}});
        const figures=[band('target','#23a77d3d'),band('stop','#df5e663d')];
        const lanes={stop:.16,entry:.50,target:.84};
        for(const k of keys) {
          const handle=handles[k], margin=Math.min(20,height/2);
          handle.style.left=left+(right-left)*lanes[k]+'px';
          handle.style.top=Math.max(margin,Math.min(height-margin,y[k]))+'px';
          handle.querySelector('span').textContent=(y[k]<0?'↑':y[k]>height?'↓':'')+names[k].slice(0,2);
          figures.push({type:'line',ignoreEvent:true,attrs:{coordinates:[{x:left,y:y[k]},{x:right,y:y[k]}]},styles:{size:1,color:colors[k]}});
        }
        return figures;
      }
    });
    function redraw() {
      const {risk,reward}=span(levels,side);
      $('#position-ratio').textContent=ratioText(risk,reward);
      for(const k of keys) {
        const price=decimal(levels[k]);
        handles[k].querySelector('b').textContent=price;
        handles[k].setAttribute('aria-label', names[k]+' '+price+'，拖动或按上下方向键调整');
      }
      for(const btn of bar.querySelectorAll('[data-side]')) btn.setAttribute('aria-pressed',String(btn.dataset.side===side));
      // Updating the entry point and payload invalidates the overlay even when only an exit moves.
      const extendData=Object.fromEntries(keys.map(k=>[k,decimal(levels[k])]));
      if (overlayId) chart.overrideOverlay({id:overlayId,extendData});
      else overlayId=chart.createOverlay({name:'tradePlanPosition',lock:true,points:[{timestamp:getState().data.at(-1).timestamp,value:Number(extendData.entry)}],extendData},'candle_pane');
    }
    function stopDrag(undo=false) {
      if (!drag) return;
      const {id,key,initial}=drag;drag=null;
      if (handles[key].hasPointerCapture(id)) handles[key].releasePointerCapture(id);
      if(undo && levels) {levels[key]=initial;redraw();}
    }
    function close() {
      stopDrag();levels=null;
      if(overlayId) chart.removeOverlay(overlayId);
      overlayId=null;
      if(dialog.open) dialog.close();
      layer.hidden=bar.hidden=true;
      opener.setAttribute('aria-pressed','false');
    }
    function setLevel(key,value) {
      const increment=10n ** BigInt(8-precision);
      let lo=1n,hi=max;
      if(key==='entry'){
        lo=(side==='long'?levels.stop:levels.target)+1n;
        hi=(side==='long'?levels.target:levels.stop)-1n;
      } else if ((key==='target') === (side==='long')) lo=levels.entry+1n;
      else hi=levels.entry-1n;
      // Prefer a display-precision price when stopping against a neighbouring line.
      const gridLo=((lo+increment-1n)/increment)*increment,gridHi=hi/increment*increment;
      levels[key]=gridLo<=gridHi ? bounds(value,gridLo,gridHi) : bounds(value,lo,hi);
      redraw();
    }
    for(const k of keys) {
      const handle=handles[k];
      function move(e) {
        if(!drag || drag.id!==e.pointerId || drag.key!==k || drag.lastY===e.clientY) return;
        const r=pane().getBoundingClientRect();
        const y=Math.max(0,Math.min(r.height,e.clientY-r.top-drag.offset));
        drag.lastY=e.clientY;setLevel(k,screenUnits(pixelPrice(y)));
      }
      handle.addEventListener('pointerdown',e=>{
        if(!levels || drag || !e.isPrimary || e.button!==0) return;
        e.preventDefault();
        const r=handle.getBoundingClientRect(),paneRect=pane().getBoundingClientRect();
        const y=chart.convertToPixel({value:Number(decimal(levels[k]))},{paneId:'candle_pane'}).y;
        const center=paneRect.top+y;
        drag={id:e.pointerId,key:k,initial:levels[k],lastY:e.clientY,offset:e.clientY-(y<0||y>paneRect.height ? r.top+r.height/2 : center)};
        handle.setPointerCapture(e.pointerId);
      });
      handle.addEventListener('pointermove',move);
      handle.addEventListener('pointerup',e=>{if(drag?.id===e.pointerId){move(e);stopDrag();}});
      handle.addEventListener('lostpointercapture',e=>{if(drag?.id===e.pointerId) stopDrag(true);});
      handle.addEventListener('pointercancel',e=>{if(drag?.id===e.pointerId) stopDrag(true);});
      handle.addEventListener('keydown',e=>{
        if(!['ArrowUp','ArrowDown'].includes(e.key)) return;
        e.preventDefault();e.stopPropagation();
        const step=10n**BigInt(8-precision)*(e.shiftKey?10n:1n);
        setLevel(k,levels[k]+(e.key==='ArrowUp'?step:-step));
      });
    }
    opener.onclick=()=>{
      if(levels){close();return;}
      const state=getState(),last=state.data.at(-1);
      if(!last) return;
      useCursor();
      const {to}=chart.getVisibleRange();
      const selected=state.data[Math.max(0,Math.min(state.data.length-1,Math.ceil(to)-1))] || last;
      const top=pixelPrice(0),bottom=pixelPrice(pane().clientHeight);
      const fallback=Number.isFinite(top)&&Number.isFinite(bottom)&&
        (selected.close<Math.min(top,bottom)||selected.close>Math.max(top,bottom));
      const anchor=fallback ? pixelPrice(pane().clientHeight/2) : selected.close;
      precision=Math.min(8,Math.max(chart.getPriceVolumePrecision().price,anchor<1?6:2));
      const entry=bounds(screenUnits(anchor,8),2n,max-1n);
      const range=Math.abs(top-bottom);
      const space=Math.min(Number.isFinite(range)&&range>0 ? range*.10 : anchor*.01,anchor*.20);
      const risk=bounds(screenUnits(space),1n,entry-1n);
      levels={entry,stop:entry-risk,target:bounds(entry+2n*risk,entry+1n,max)};
      symbolName=(state.meta?.name && state.meta.name!==state.symbol ? state.symbol+' · '+state.meta.name : state.symbol).slice(0,100);
      side='long';bar.hidden=layer.hidden=false;opener.setAttribute('aria-pressed','true');
      sizeLayer();redraw();
    };
    for(const btn of bar.querySelectorAll('[data-side]')) btn.onclick=()=>{
      if(btn.dataset.side===side) return;
      stopDrag();
      const {risk,reward}=span(levels,side), entry=levels.entry;
      side=btn.dataset.side;
      levels.stop=side==='long'?bounds(entry-risk,1n,entry-1n):bounds(entry+risk,entry+1n,max);
      levels.target=side==='long'?bounds(entry+reward,entry+1n,max):bounds(entry-reward,1n,entry-1n);
      redraw();
    };
    $('#position-edit').onclick=()=>{
      keys.forEach(k=>form.elements[k].value=decimal(levels[k]));
      $('#plan-error').hidden=true;dialog.showModal();
    };
    $('#plan-close').onclick=()=>dialog.close();
    form.onsubmit=e=>{
      e.preventDefault();
      const next=Object.fromEntries(keys.map(k=>[k,scaled(form.elements[k].value.trim())]));
      const {risk,reward}=span(next,side);
      if(keys.some(k=>next[k]<=0n) || risk<=0n || reward<=0n){
        $('#plan-error').textContent=(side==='long'?'做多：止损 < 入场 < 止盈。':'做空：止盈 < 入场 < 止损。')+'价格须为正数，最多 12 位整数、8 位小数。';
        $('#plan-error').hidden=false;return;
      }
      levels=next;redraw();dialog.close();
    };
    $('#position-close').onclick=close;
    $('#position-send').onclick=()=>{
      const prices=Object.fromEntries(keys.map(k=>[k,decimal(levels[k])]));
      const url=new URL('/m/trade-plans/',location.origin);url.port='8002';
      url.hash=new URLSearchParams({from:'stock-board',name:symbolName,side,...prices}).toString();
      location.assign(url.href);
    };
    return {close,reset(){close();opener.disabled=true;}};
  }
};
