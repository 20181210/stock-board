'use strict';
(function () {
  function outline(key, points) {
    return {key, type:'line', attrs:{coordinates:[...points, points[0]]}};
  }
  function corners(a,b) {
    return [a,{x:b.x,y:a.y},b,{x:a.x,y:b.y}];
  }
  const rulerPriceFormats = new Map();
  function rulerPriceFormat(digits) {
    if (!rulerPriceFormats.has(digits)) {
      rulerPriceFormats.set(digits, new Intl.NumberFormat('en-US', {minimumFractionDigits:digits, maximumFractionDigits:digits}));
    }
    return rulerPriceFormats.get(digits).format;
  }
  const volumeFormat = new Intl.NumberFormat('en-US', {notation:'compact', maximumFractionDigits:2});
  const rangeColor = points => points[1].value < points[0].value ? '#f23645' : '#2962ff';
  const figure = (type, attrs, styles) => ({type, attrs, styles, ignoreEvent:true});
  function rangeArrow(a, b, color) {
    const line = [a, b], length = Math.hypot(b.x-a.x, b.y-a.y);
    if (length > 12) {
      const dx = (b.x-a.x)/length, dy = (b.y-a.y)/length;
      line.push({x:b.x-6*dx+3*dy,y:b.y-6*dy-3*dx}, b, {x:b.x-6*dx-3*dy,y:b.y-6*dy+3*dx});
    }
    return figure('line',{coordinates:line},{color,size:1});
  }
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  function axisFigures({overlay,coordinates,bounding,precision}, horizontal) {
    if (coordinates.length < 2) return [];
    const color = rangeColor(overlay.points), {width,height} = bounding;
    const positions = coordinates.map(p=>horizontal ? p.x : p.y);
    const size = horizontal ? width : height;
    const lo = clamp(Math.min(...positions),0,size), hi = clamp(Math.max(...positions),0,size);
    if (hi <= 0 || lo >= size) return [];
    const attrs = horizontal ? {x:lo,y:0,width:hi-lo,height:20} : {x:0,y:lo,width,height:hi-lo};
    const figures = [figure('rect',attrs,{color:color+'30',style:'fill'})];
    const labels = overlay.points.map(p=>horizontal
      ? (Number.isFinite(p.timestamp) ? new Date(p.timestamp).toISOString().slice(0,10) : '')
      : rulerPriceFormat(precision.price)(p.value));
    const eligible = positions.map((pos,i)=>({pos,text:labels[i]})).filter(v=>v.pos>=0 && v.pos<=size && v.text);
    // Keep the end label readable when the two anchors are close together.
    let endBox;
    for (const {pos,text} of eligible.reverse()) {
      const w = Math.min(width, klinecharts.utils.calcTextWidth(text,11,'normal','sans-serif')+8), h = Math.min(18,height);
      const x = horizontal ? clamp(pos-w/2,0,width-w) : 0, y = horizontal ? 0 : clamp(pos-h/2,0,height-h);
      if (endBox && x<endBox.x+endBox.w && x+w>endBox.x && y<endBox.y+endBox.h && y+h>endBox.y) continue;
      figures.push(figure('rect',{x,y,width:w,height:h},{style:'fill',color}));
      figures.push(figure('text',{x:x+w/2,y:y+h/2,text,align:'center',baseline:'middle'},{size:11,family:'sans-serif',color:'#fff'}));
      endBox = {x,y,w,h};
    }
    return figures;
  }
  klinecharts.registerOverlay({
    name:'rangeMeasure', totalStep:3,
    createPointFigures({overlay,coordinates,bounding,precision}) {
      if (coordinates.length < 2) return [];
      const [a,b] = coordinates, [first,last] = overlay.points, color = rangeColor(overlay.points);
      const left = Math.min(a.x,b.x), top = Math.min(a.y,b.y);
      const midX = (a.x+b.x)/2, midY = (a.y+b.y)/2;
      const {width,height} = bounding;
      if (left>width || Math.max(a.x,b.x)<0 || top>height || Math.max(a.y,b.y)<0) return [];
      const figures = [figure('rect',{x:left,y:top,width:Math.abs(b.x-a.x),height:Math.abs(b.y-a.y)},{style:'fill',color:color+'33'}),
        rangeArrow({x:a.x,y:midY},{x:b.x,y:midY},color),rangeArrow({x:midX,y:a.y},{x:midX,y:b.y},color)];
      if (overlay.extendData.tracking) {
        const guide = {color:'#788493',size:1,style:'dashed',dashedValue:[3,4]};
        figures.push(figure('line',{coordinates:[{x:b.x,y:0},{x:b.x,y:height}]},guide),
          figure('line',{coordinates:[{x:0,y:b.y},{x:width,y:b.y}]},guide));
      }
      const {difference,percentage} = ChartStudies.measureRange(first,last);
      const price = rulerPriceFormat(precision.price);
      const elapsed = (last.timestamp-first.timestamp)/86400000;
      const tick = overlay.extendData.tickSize;
      const tickText = Number.isFinite(tick) && tick > 0 ? '，'+Math.round(difference/tick).toLocaleString('en-US') : '';
      const lines = [price(difference)+' ('+(percentage == null ? '—' : percentage.toFixed(2)+'%')+')'+tickText,
        (last.dataIndex-first.dataIndex)+' 根 K 线'+(Number.isFinite(elapsed) ? '，'+Number(elapsed.toFixed(2))+' 天' : '')];
      if (overlay.extendData.volume != null) lines.push('成交量 '+volumeFormat.format(overlay.extendData.volume));
      const w = Math.min(width-4,Math.max(...lines.map(t=>klinecharts.utils.calcTextWidth(t,12,'normal','sans-serif')))+18);
      const h = lines.length*16+8;
      const x = clamp(midX-w/2,2,width-w-2);
      const bottom = Math.max(a.y,b.y);
      const above = top-h-6, below = bottom+6;
      const y = clamp(b.y<=a.y ? (above>=2 ? above : below) : (below+h<=height-2 ? below : above),2,height-h-2);
      figures.push(figure('rect',{x,y,width:w,height:h},{style:'fill',borderRadius:4,color}));
      lines.forEach((text,i)=>figures.push(figure('text',{x:x+w/2,y:y+12+i*16,text,align:'center',baseline:'middle'},
        {size:12,family:'sans-serif',color:'#fff'})));
      return figures;
    },
    createXAxisFigures:context=>axisFigures(context,true),
    createYAxisFigures:context=>axisFigures(context,false),
  });
  klinecharts.registerOverlay({ name: 'measurementRuler', totalStep: 3,
    needDefaultPointFigure: true, needDefaultXAxisFigure: true, needDefaultYAxisFigure: true,
    createPointFigures({ coordinates, overlay, bounding, precision, xAxis }) {
      if (coordinates.length < 2) return [];
      const [start, end] = coordinates;
      const points = overlay.points.map((point, i) => {
        const dataIndex = Math.round(xAxis.convertFromPixel(coordinates[i].x));
        return { ...point, dataIndex, timestamp: dataIndex === point.measuredIndex ? point.measuredAt : point.timestamp };
      });
      const {difference, percentage, bars, days} = ChartStudies.measureRange(...points);
      const colors = document.documentElement.style;
      const color = difference === 0 ? '#66768a' : difference > 0
        ? colors.getPropertyValue('--up') || '#13957e' : colors.getPropertyValue('--down') || '#d95769';
      const left = Math.min(start.x,end.x), right = Math.max(start.x,end.x);
      const top = Math.min(start.y,end.y), bottom = Math.max(start.y,end.y);
      if (right < 0 || left > bounding.width || bottom < 0 || top > bounding.height) return [];
      const dot = (key, point, radius) => ({key, type:'circle', ignoreEvent:true,
        attrs:{...point,r:radius}, styles:{style:'stroke_fill',color:'#fff',borderColor:color,borderSize:2}});
      const length = Math.hypot(end.x-start.x,end.y-start.y);
      const figures = [
        {key:'range', type:'rect', ignoreEvent:true, attrs:{x:left,y:top,width:right-left,height:bottom-top},
          styles:{style:'stroke_fill',color:color+'10',borderColor:color+'66',borderStyle:'dashed',borderSize:1}},
        {key:'direction', type:'line', attrs:{coordinates:[start,end]},styles:{color,size:1.6}},
        dot('origin',start,3.5),
      ];
      if (length >= 16) {
        const dx = (end.x-start.x)/length, dy = (end.y-start.y)/length;
        const wings = [-1,1].map(side => ({x:end.x-9*dx+side*4*dy, y:end.y-9*dy-side*4*dx}));
        figures.push({key:'arrow',type:'line',attrs:{coordinates:[wings[0],end,wings[1]]},styles:{color,size:1.8}});
      } else figures.push(dot('end',end,2.5));

      const price = rulerPriceFormat(precision.price);
      const signed = v => v > 0 ? '+' : '';
      const lines = [
        {text:(percentage === null ? '—' : signed(percentage)+percentage.toFixed(2)+'%')+'   价差 '+signed(difference)+price(difference), size:13,weight:'bold',color:'#203246'},
        {text:price(points[0].value)+' → '+price(points[1].value),size:11,color:'#44566a'},
        {text:bars+' 根 K 线间隔 · '+(days == null ? '—' : Number(days.toFixed(2)))+' 自然日',size:11,color:'#546779'},
      ];
      const width = Math.min(bounding.width-8, Math.max(...lines.map(line =>
        klinecharts.utils.calcTextWidth(line.text,line.size,line.weight,'sans-serif')))+22);
      const height = 58;
      const x = Math.max(4,Math.min(bounding.width-width-4,(start.x+end.x-width)/2));
      const y = Math.max(3,Math.min(bounding.height-height-3,top >= height+9 ? top-height-7 : bottom+7));
      figures.push({key:'card',type:'rect',ignoreEvent:true,attrs:{x,y,width,height},
        styles:{style:'stroke_fill',borderRadius:5,color:'#fffffff5',borderColor:color+'80',borderSize:1}});
      figures.push(...lines.map((line,i)=>({key:'readout'+i,type:'text',ignoreEvent:true,
        attrs:{text:line.text,x:x+10,y:y+12+i*17,baseline:'middle'},
        styles:{family:'sans-serif',size:line.size,weight:line.weight||'normal',color:line.color}})));
      return figures;
    },
  });
  klinecharts.registerOverlay({
    name: 'rect', totalStep: 3, needDefaultPointFigure: true,
    createPointFigures({coordinates}) {
      if (coordinates.length < 2) return [];
      const [a,b] = coordinates;
      return [outline('border', corners(a,b)), {key:'box', ignoreEvent:true, type:'rect', attrs:{x:Math.min(a.x,b.x), y:Math.min(a.y,b.y),
        width:Math.max(1,Math.abs(a.x-b.x)), height:Math.max(1,Math.abs(a.y-b.y))},
        styles:{style:'stroke_fill', borderSize:1.5}}];
    },
  });
  klinecharts.registerOverlay({
    name: 'convergingTriangle', totalStep: 4, needDefaultPointFigure: true,
    createPointFigures({coordinates}) {
      if (coordinates.length < 2) return [];
      const [upper, lower, apex] = coordinates;
      if (!apex) return [{key:'base', type:'line', attrs:{coordinates:[upper,lower]}, styles:{style:'dashed'}}];
      return [outline('border',[upper,apex,lower]), {key:'triangle', ignoreEvent:true, type:'polygon', attrs:{coordinates:[upper,apex,lower]},
        styles:{style:'stroke_fill', borderSize:1.5}}];
    },
  });
  const palette = ['#808994', '#e25563', '#f09736', '#ccac35', '#50a16d', '#20a9b7', '#6d88a8', '#ec9a2f', '#e75b67', '#9d6bba', '#727ab2', '#5e8d99'];
  for (const extension of [false, true]) {
    klinecharts.registerOverlay({ name: extension ? 'fibExtension' : 'fibRetracement', totalStep: extension ? 4 : 3,
      needDefaultPointFigure: true, needDefaultXAxisFigure: true, needDefaultYAxisFigure: true,
      createPointFigures({ coordinates, overlay, bounding, yAxis, precision }) {
        const configured = overlay.extendData?.levels || ChartStudies.defaultFibonacciConfig().levels;
        const levels = ChartStudies.fibonacciLevels(overlay.points, extension, configured.filter((level) => level.enabled !== false).map((level) => typeof level === 'number' ? level : level.ratio));
        const figures = [];
        if (coordinates.length > 1) figures.push({ key: 'anchors', type: 'line', attrs: { coordinates }, styles: { color: '#8993a1', style: 'dashed', dashedValue: [5, 5], size: 1 } });
        if (!levels.length || !yAxis) return figures;
        const startX = Math.max(0, Math.min(...coordinates.map((point) => point.x))), endX = bounding.width;
        levels.forEach(({ ratio, value }, index) => {
          const rawLevel = configured.filter((level) => level.enabled !== false)[index];
          const color = rawLevel?.color || palette[index % palette.length], y = yAxis.convertToPixel(value);
          if (!Number.isFinite(y)) return;
          const next = levels[index + 1];
          if (next && overlay.extendData?.fill !== false) {
            const nextY = yAxis.convertToPixel(next.value);
            figures.push({ key: `fill${index}`, type: 'rect', ignoreEvent: true, attrs: { x: startX, y: Math.min(y, nextY), width: Math.max(0, endX - startX), height: Math.abs(nextY - y) }, styles: { color: `${color}15`, style: 'fill' } });
          }
          figures.push({ key: `level${index}`, type: 'line', attrs: { coordinates: [{ x: startX, y }, { x: endX, y }] }, styles: { color, size: 1 } });
          figures.push({ key: `label${index}`, type: 'text', ignoreEvent: true, attrs: { x: endX - 5, y: y - 3, text: `${ratio} (${value.toFixed(Math.min(5, precision.price))})`, align: 'right', baseline: 'bottom' }, styles: { color, size: 10, backgroundColor: '#ffffffb0' } });
        });
        return figures;
      },
    });
  }
  klinecharts.registerIndicator({ name: 'PMA', shortName: 'PMA', series: 'price', precision: 2, shouldOhlc: true,
    calcParams: [], figures: [], calc: (data, indicator) => ChartStudies.calculate(data, indicator.extendData),
    createTooltipDataSource({ indicator, crosshair }) {
      const config = indicator.extendData, current = indicator.result[crosshair.dataIndex] || {};
      return { name: `PMA ${config.defaultType}`, calcParamsText: '', icons: [], values: config.lines.flatMap((line, index) => line.enabled ? [{ title: { text: `${line.type === 'default' ? config.defaultType : line.type}${line.period}: `, color: line.color }, value: { text: Number.isFinite(current[`ma${index}`]) ? current[`ma${index}`].toFixed(indicator.precision) : '—', color: line.color } }] : []) };
    },
    draw({ ctx, indicator, visibleRange, xAxis, yAxis }) {
      if (!indicator.extendData?.fill) return false;
      const { result, extendData: config } = indicator;
      ctx.save();
      for (const [first, second] of [[1, 2], [5, 6]]) {
        if (!config.lines[first].enabled || !config.lines[second].enabled) continue;
        for (let i = Math.max(1, visibleRange.from); i < Math.min(result.length, visibleRange.to); i++) {
          const prev = result[i - 1], current = result[i], a = `ma${first}`, b = `ma${second}`;
          if (![prev[a], prev[b], current[a], current[b]].every(Number.isFinite)) continue;
          ctx.fillStyle = `${config.lines[first].color}35`;
          ctx.beginPath(); ctx.moveTo(xAxis.convertToPixel(i - 1), yAxis.convertToPixel(prev[a])); ctx.lineTo(xAxis.convertToPixel(i), yAxis.convertToPixel(current[a])); ctx.lineTo(xAxis.convertToPixel(i), yAxis.convertToPixel(current[b])); ctx.lineTo(xAxis.convertToPixel(i - 1), yAxis.convertToPixel(prev[b])); ctx.closePath(); ctx.fill();
        }
      }
      ctx.restore(); return false;
    },
  });
})();
