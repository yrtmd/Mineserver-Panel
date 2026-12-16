/**
 * HTML-виджет (Bot API 10.4 sendWidget): живые SVG-графики CPU/RAM/игроков.
 * Данные — через chat_data (<=1024 байт JSON), обновление —
 * editMessageWidgetData из monitorTick и по тапу «Обновить» (widget_query).
 */
const { config } = require('./config');

/** chat_data: компактные данные истории (проверено: <=600 байт худший случай). */
function widgetDataFrom(history, stats, query) {
  const N = 40;
  const step = Math.max(1, Math.ceil(history.length / N));
  const pts = [];
  for (let i = history.length - 1; i >= 0 && pts.length < N * 3; i -= step) {
    const p = history[i];
    pts.push(Math.round(p.cpu ?? 0), p.memPct ?? 0, p.players ?? 0);
  }
  pts.reverse();
  const last = stats ? {
    cpu: Math.round(stats.cpu ?? 0),
    mp: stats.memLimit ? Math.round((stats.memUsed / stats.memLimit) * 100) : 0,
    dp: stats.diskLimit ? Math.round((stats.diskUsed / stats.diskLimit) * 100) : 0,
    mu: Math.round((stats.memUsed ?? 0) / 1048576),   // MB
    ml: Math.round((stats.memLimit ?? 0) / 1048576),  // MB
    pl: query?.players ?? stats.players ?? 0,
    mpn: query?.maxPlayers ?? stats.maxPlayers ?? 0,
    st: stats.state ?? 'unknown',
    up: stats.uptimeSec ?? stats.uptime ?? 0,
  } : null;
  return JSON.stringify({ r: Date.now(), pts, last });
}

/** HTML виджета (~4 КБ, лимит 32 КБ). */
function widgetHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  :root { color-scheme: dark; }
  body { margin:0; padding:10px 12px; font:12px -apple-system,'Segoe UI',Roboto,sans-serif;
         background:#17212b; color:#dbe4ee; }
  .head { display:flex; justify-content:space-between; align-items:baseline; }
  .state { font-weight:600; }
  .on { color:#4cd137; } .off { color:#e84118; } .mid { color:#fbc531; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:6px 14px; margin-top:6px; }
  .k { color:#8fa3b8; } .v { text-align:right; font-variant-numeric:tabular-nums; }
  svg { width:100%; height:54px; display:block; margin-top:8px; }
  .lbl { font-size:10px; color:#8fa3b8; margin-top:10px; }
  button { margin-top:10px; width:100%; padding:7px 0; border:0; border-radius:8px;
           background:#2f9ce0; color:#fff; font:600 13px inherit; }
  button:active { filter:brightness(.9); }
</style></head><body>
<div class="head"><b>Сервер Minecraft</b> <span class="state" id="st">—</span></div>
<div class="grid">
  <span class="k">CPU</span><span class="v" id="cpu">—</span>
  <span class="k">RAM</span><span class="v" id="ram">—</span>
  <span class="k">Диск</span><span class="v" id="disk">—</span>
  <span class="k">Игроки</span><span class="v" id="pl">—</span>
  <span class="k">Аптайм</span><span class="v" id="up">—</span>
</div>
<div class="lbl">CPU %</div><svg id="g1" viewBox="0 0 100 30" preserveAspectRatio="none"></svg>
<div class="lbl">RAM %</div><svg id="g2" viewBox="0 0 100 30" preserveAspectRatio="none"></svg>
<div class="lbl">Игроки</div><svg id="g3" viewBox="0 0 100 30" preserveAspectRatio="none"></svg>
<button id="b">Обновить</button>
<script>
var W = window.TelegramWidget;
function fB(mb){if(!mb||mb<=0)return'0 B';var u=['MB','GB','TB'],i=0,v=mb;
 while(v>=1024&&i<2){v/=1024;i++;}return (v>=100?Math.round(v):v.toFixed(1))+' '+u[i];}
function fU(s){if(!s)return'—';var d=(s/86400)|0,h=((s%86400)/3600)|0,m=((s%3600)/60)|0,
 out=[];if(d)out.push(d+'д');if(h)out.push(h+'ч');if(m||!out.length)out.push(m+'м');return out.join(' ');}
function path(pts,max,color){var n=pts.length;if(n<2)return'';
 var s='';for(var i=0;i<n;i++){var x=(i/(n-1))*100,y=28-(Math.min(pts[i],max)/max)*26;
  s+=(i?'L':'M')+x.toFixed(2)+' '+y.toFixed(2);}
 return '<path d="'+s+'" fill="none" stroke="'+color+'" stroke-width="1.6" '+
  'stroke-linejoin="round"/>'; }
function fill(pts,max,color){var n=pts.length;if(n<2)return'';
 var s='M0 30 ';for(var i=0;i<n;i++){var x=(i/(n-1))*100,y=28-(Math.min(pts[i],max)/max)*26;
  s+='L'+x.toFixed(2)+' '+y.toFixed(2)+' ';}s+='L100 30 Z';
 return '<path d="'+s+'" fill="'+color+'" opacity="0.15"/>'; }
function draw(id,pts,max,color){document.getElementById(id).innerHTML=
 pts.length>1?fill(pts,max,color)+path(pts,max,color):'';}
function render(){
 var d=null;try{d=JSON.parse(W.chatData);}catch(e){}
 if(!d||!d.last){document.getElementById('st').textContent='нет данных';return;}
 var L=d.last,cls=(L.st==='running')?'on':(L.st==='offline'?'off':'mid');
 var st=document.getElementById('st');
 st.textContent=({running:'Запущен',offline:'Остановлен',starting:'Запускается',
   stopping:'Останавливается'})[L.st]||L.st; st.className='state '+cls;
 document.getElementById('cpu').textContent=L.cpu+'%';
 document.getElementById('ram').textContent=fB(L.mu)+' / '+fB(L.ml)+' ('+L.mp+'%)';
 document.getElementById('disk').textContent=L.dp+'%';
 document.getElementById('pl').textContent=L.pl+'/'+L.mpn;
 document.getElementById('up').textContent=fU(L.up);
 var cpu=[],ram=[],pl=[];
 for(var i=0;i<d.pts.length;i+=3){cpu.push(d.pts[i]);ram.push(d.pts[i+1]);pl.push(d.pts[i+2]);}
 draw('g1',cpu,100,'#2f9ce0');draw('g2',ram,100,'#a55eea');draw('g3',pl,10,'#4cd137');
}
W.onEvent('chatDataChanged',render);
render();
document.getElementById('b').addEventListener('click',function(){
 W.request('refresh').then(function(){},function(e){
  document.getElementById('st').textContent='ошибка: '+e.code;});
});
</script></body></html>`;
}

module.exports = { widgetDataFrom, widgetHtml };
