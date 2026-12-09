#!/usr/bin/env python3
"""
panel —— 单页实时监控面板。

不引入前端框架：整个面板是一个字符串，通过 /panel 返回。理由是这个项目
的运行环境是"用户自己电脑上的 daemon"，多一个构建步骤就多一个坏掉的地方。

实时靠 SSE：daemon 是事件源，浏览器断开自动重连，并用 Last-Event-ID 补齐。
"""
from __future__ import annotations

PANEL_HTML = r"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>wbm 控制台</title>
<style>
*{box-sizing:border-box}
body{margin:0;font:13px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
background:#f6f7f9;color:#1a1d21}
.top{position:sticky;top:0;z-index:10;background:#fff;border-bottom:1px solid #e5e7eb;
padding:10px 18px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.top h1{font-size:15px;font-weight:600;margin:0}
.stat{display:flex;gap:14px;font-size:12px;color:#6b7280;margin-left:auto;flex-wrap:wrap}
.stat b{color:#111827;font-weight:600;font-variant-numeric:tabular-nums}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;margin-right:5px;
background:#9ca3af}
.dot.ok{background:#16a34a}.dot.bad{background:#dc2626}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;padding:14px 18px 40px;
max-width:1400px;margin:0 auto}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden}
.card h2{font-size:13px;font-weight:600;margin:0;padding:10px 14px;
border-bottom:1px solid #f0f1f3;display:flex;align-items:center;gap:8px}
.card h2 .n{color:#9ca3af;font-weight:400;font-size:12px}
.card .body{padding:6px 0;max-height:340px;overflow:auto}
.full{grid-column:1/-1}
.row{display:flex;align-items:center;gap:10px;padding:7px 14px;font-size:13px;
border-bottom:1px solid #fafafa}
.row:last-child{border-bottom:none}
.row:hover{background:#fafbfc}
.row .grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;
color:#9ca3af}
.tag{font-size:11px;padding:1px 7px;border-radius:20px;background:#f3f4f6;color:#6b7280;
white-space:nowrap}
.tag.working,.tag.active{background:#dcfce7;color:#166534}
.tag.blocked,.tag.ringing,.tag.pending_manager{background:#fef3c7;color:#92400e}
.tag.offline,.tag.left,.tag.closed,.tag.rejected,.tag.expired{background:#f3f4f6;color:#9ca3af}
.tag.critical{background:#fee2e2;color:#991b1b}
.tag.high{background:#ffedd5;color:#9a3412}
button{font:inherit;font-size:12px;padding:3px 10px;border-radius:6px;
border:1px solid #d1d5db;background:#fff;cursor:pointer;color:#111827;white-space:nowrap}
button:hover{background:#f3f4f6}
button.pri{background:#111827;color:#fff;border-color:#111827}
button.pri:hover{background:#374151}
button.danger{color:#b91c1c;border-color:#fca5a5}
button.danger:hover{background:#fef2f2}
.empty{padding:18px 14px;color:#9ca3af;font-size:12.5px;text-align:center}
#log .row{gap:8px;padding:5px 14px;font-size:12.5px}
#log .t{color:#9ca3af;font-variant-numeric:tabular-nums;min-width:58px;font-size:11.5px}
.k{font-family:ui-monospace,Consolas,monospace;color:#4b5563}
.selbar{padding:10px 14px;border-bottom:1px solid #f0f1f3;display:flex;gap:8px;
align-items:center;flex-wrap:wrap}
input[type=text],select{font:inherit;font-size:12px;padding:4px 8px;border-radius:6px;
border:1px solid #d1d5db;background:#fff}
.badge{font-size:11px;background:#eef2ff;color:#3730a3;padding:1px 7px;border-radius:20px}
</style></head><body>
<div class="top">
  <h1>wbm 控制台</h1>
  <span class="mono" id="conn"><span class="dot"></span>连接中</span>
  <div class="stat">
    <span>会话 <b id="c-sess">0</b></span>
    <span>活跃 <b id="c-act">0</b></span>
    <span>阻塞 <b id="c-blk">0</b></span>
    <span>待裁决 <b id="c-ask">0</b></span>
    <span>通话 <b id="c-call">0</b></span>
  </div>
</div>
<div class="grid">
  <div class="card">
    <h2>会话 <span class="n" id="n-sess"></span></h2>
    <div class="body" id="sessions"><div class="empty">加载中…</div></div>
  </div>
  <div class="card">
    <h2>通话 <span class="n" id="n-call"></span></h2>
    <div class="body" id="calls"><div class="empty">加载中…</div></div>
  </div>
  <div class="card">
    <h2>待裁决 <span class="n" id="n-ask"></span></h2>
    <div class="body" id="asks"><div class="empty">加载中…</div></div>
  </div>
  <div class="card">
    <h2>下发指令</h2>
    <div class="selbar">
      <select id="d-target"></select>
      <input type="text" id="d-text" placeholder="指令内容" style="flex:1;min-width:120px">
      <button class="pri" onclick="sendDirect()">发送</button>
    </div>
    <div class="body"><div class="empty" style="padding:12px">向任一受管会话下发指令</div></div>
  </div>
  <div class="card full">
    <h2>实时事件流 <span class="n">最近 300 条</span></h2>
    <div class="body" id="log"><div class="empty">等待事件…</div></div>
  </div>
</div>
<script>
const $=id=>document.getElementById(id);
const esc=s=>{const d=document.createElement('div');d.textContent=s==null?'':s;return d.innerHTML};
function fmt(ts){const d=new Date(ts*1000);return d.toTimeString().slice(0,8)}
function ago(ts){const s=Math.max(0,Math.floor(Date.now()/1000-ts));
if(s<60)return s+'s';if(s<3600)return Math.floor(s/60)+'m';return Math.floor(s/3600)+'h'}

let cursor=0, events=[], state={sessions:[],calls:[],asks:[]};

async function api(path,body){
  const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body||{})});
  return r.json();
}

async function refresh(){
  const s=await api('/status');
  if(!s.ok)return;
  state.sessions=s.sessions||[]; state.calls=s.calls||[]; state.asks=s.pending_asks||[];
  $('c-sess').textContent=s.counts.sessions;
  $('c-act').textContent=s.counts.active;
  $('c-blk').textContent=s.counts.blocked;
  $('c-ask').textContent=s.counts.pending_asks;
  $('c-call').textContent=s.counts.calls||0;
  renderSessions(); renderCalls(); renderAsks(); renderTargets();
}

function renderSessions(){
  const el=$('sessions');
  $('n-sess').textContent=state.sessions.length?state.sessions.length+' 个':'';
  if(!state.sessions.length){el.innerHTML='<div class="empty">暂无会话</div>';return}
  el.innerHTML=state.sessions.map(s=>{
    const st=s.state||'?';
    return `<div class="row">
      <span class="tag ${st}">${st}</span>
      <span class="grow"><b>${esc(s.name)}</b>
        ${s.kind==='manager'?'<span class="badge">manager</span>':''}
        <span class="mono">${esc(s.id)}</span></span>
      <span class="mono">asks ${s.asks_total||0}</span>
      <span class="mono">${ago(s.last_seen||0)}前</span>
    </div>
    ${s.last_action?`<div class="row" style="padding-top:0;padding-bottom:8px">
      <span class="grow mono" style="color:#6b7280">└ ${esc(s.last_action)}</span></div>`:''}`;
  }).join('');
}

function renderCalls(){
  const el=$('calls');
  $('n-call').textContent=state.calls.length?state.calls.length+' 进行中':'';
  if(!state.calls.length){el.innerHTML='<div class="empty">暂无进行中的通话</div>';return}
  el.innerHTML=state.calls.map(c=>{
    const obs=(c.observers||[]).map(o=>o.name).join('、');
    return `<div class="row">
      <span class="tag ${c.status}">${c.status}</span>
      <span class="grow">${esc(c.requesterName)} → ${esc(c.targetName)}
        ${c.reason?`<span class="mono">· ${esc(c.reason)}</span>`:''}
        ${obs?`<span class="badge">旁听 ${esc(obs)}</span>`:''}</span>
      <span class="mono">${c.messages}条</span>
      ${c.status==='active'?`<button onclick="observe('${c.id}')">旁听</button>
        <button class="danger" onclick="hangup('${c.id}')">挂断</button>`:''}
      ${c.status==='ringing'?`<button class="pri" onclick="accept('${c.id}')">代接</button>`:''}
      ${c.status==='pending_manager'?`<button class="pri" onclick="forward('${c.id}')">批准</button>`:''}
      <a href="/export/${c.id}?fmt=html" target="_blank" style="font-size:12px;color:#3730a3">回放</a>
    </div>`;
  }).join('');
}

function renderAsks(){
  const el=$('asks');
  $('n-ask').textContent=state.asks.length?state.asks.length+' 条':'';
  if(!state.asks.length){el.innerHTML='<div class="empty">没有待裁决</div>';return}
  el.innerHTML=state.asks.map(a=>`<div class="row">
    <span class="tag ${a.level}">${esc(a.level)}</span>
    <span class="grow"><b>${esc(a.session_name)}</b>：${esc(a.question)}
      <span class="mono">${esc(a.id)}</span></span>
    <button class="pri" onclick="answer('${a.id}','continue')">放行</button>
    <button class="danger" onclick="answer('${a.id}','stop')">停止</button>
    <button onclick="answer('${a.id}','escalate')">升级</button>
  </div>`).join('');
}

function renderTargets(){
  const sel=$('d-target'), cur=sel.value;
  const opts=state.sessions.map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  if(sel.dataset.sig!==opts){sel.innerHTML=opts||'<option value="">无会话</option>';
    sel.dataset.sig=opts; if(cur)sel.value=cur;}
}

function pushEvent(ev){
  if(ev.kind==='ping')return;
  events.push(ev); if(events.length>300)events.shift();
  const el=$('log');
  el.innerHTML=events.slice().reverse().map(e=>{
    const {seq,ts,kind,...rest}=e;
    const detail=Object.entries(rest).map(([k,v])=>
      `<span class="k">${esc(k)}</span>=${esc(typeof v==='object'?JSON.stringify(v):v)}`).join(' ');
    return `<div class="row"><span class="t">${fmt(ts)}</span>
      <span class="tag">${esc(kind)}</span>
      <span class="grow mono">${detail}</span></div>`;
  }).join('');
}

async function sendDirect(){
  const t=$('d-target').value, x=$('d-text').value.trim();
  if(!t||!x)return;
  const r=await api('/direct',{target:t,text:x,from:'panel'});
  if(r.ok){$('d-text').value='';pushEvent({ts:Date.now()/1000,kind:'panel.direct',
    target:t,text:x})}
}
async function answer(id,d){
  await api('/answer',{ask_id:id,decision:d,by:'panel'});
  await refresh();
}
async function accept(id){
  const c=state.calls.find(x=>x.id===id)||{};
  await api('/call/accept',{call_id:id,by:c.target});await refresh()}
async function hangup(id){
  await api('/call/close',{call_id:id,by:'面板',operator:true,reason:'面板挂断'});await refresh()}
async function forward(id){await api('/call/forward',{call_id:id,by:'panel'});await refresh()}
async function observe(id){
  const mgr=state.sessions.find(s=>s.kind==='manager')||state.sessions[0];
  if(!mgr){alert('没有可用会话作为旁听者');return}
  const r=await api('/call/observe',{call_id:id,session:mgr.id});
  if(!r.ok)alert(r.error||'旁听失败'); await refresh();
}

function connect(){
  const es=new EventSource('/stream?since='+cursor);
  es.onopen=()=>{$('conn').innerHTML='<span class="dot ok"></span>实时'};
  es.onerror=()=>{$('conn').innerHTML='<span class="dot bad"></span>已断开，重连中'};
  es.onmessage=e=>{try{const ev=JSON.parse(e.data);cursor=ev.seq;pushEvent(ev);
    if(ev.kind!=='ping'&&!/^poll/.test(ev.kind))refresh()}catch(_){}};
}

(async function(){
  await refresh(); connect();
  setInterval(refresh,4000);  // 兜底轮询，防止 SSE 静默失效
})();
</script></body></html>"""
