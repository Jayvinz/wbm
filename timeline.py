#!/usr/bin/env python3
"""
timeline —— 通话记录导出与可回放时间线。

为什么要"可回放"
----------------
静态的消息记录只能看出说了什么，看不出"节奏"：谁先沉默、谁秒回、
在哪一句上卡了半天。回放把时间轴还原出来，这些信息才可读。

输出三种形态：
  md     人读的文档
  html   自包含播放器（无外部依赖，双击可看，带进度/调速）
  json   机器读，便于二次分析
"""
from __future__ import annotations

import html
import json
import time

MSG_STATUS_LABEL = {
    "sent": "已发出",
    "delivered": "已送达",
    "read": "已读",
    "unread_dropped": "未读即断开",
}


def _fmt(ts: float | None) -> str:
    if not ts:
        return "-"
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))


def _dur(a: float | None, b: float | None) -> str:
    if not a or not b:
        return "-"
    d = max(0.0, b - a)
    if d < 60:
        return f"{d:.1f}s"
    m, s = divmod(int(d), 60)
    if m < 60:
        return f"{m}m{s}s"
    h, m = divmod(m, 60)
    return f"{h}h{m}m"


def build(call: dict, events: list[dict] | None = None) -> dict:
    """把一条通话整理成带相对时间轴的结构。"""
    log = call.get("log") or []
    t0 = call.get("created_at") or (log[0]["at"] if log else time.time())

    timeline = []

    def add(at, kind, who, text, **extra):
        timeline.append({
            "at": at,
            "offset": round(max(0.0, at - t0), 3),
            "kind": kind,
            "who": who,
            "text": text,
            **extra,
        })

    add(t0, "apply", call.get("requester_name") or call.get("requester"),
        call.get("reason") or "发起通话")
    if call.get("status") in ("pending_manager", "ringing", "active", "closed", "rejected") \
            and call.get("mediated_by"):
        pass
    if call.get("accepted_at"):
        add(call["accepted_at"], "accept", call.get("target_name") or call.get("target"), "接听")
    for m in log:
        add(m["at"], "message", m.get("from") or "?", m.get("text") or "",
            status=m.get("status"), msgId=m.get("id"),
            delivered_at=m.get("delivered_at"), read_at=m.get("read_at"),
            isObserver=bool(m.get("observer")))
    if call.get("ended_at"):
        add(call["ended_at"], "end", "system", call.get("end_reason") or "通话结束")

    timeline.sort(key=lambda x: x["at"])

    gaps = []
    for a, b in zip(timeline, timeline[1:]):
        gap = round(b["at"] - a["at"], 3)
        if gap >= 30:
            gaps.append({"after": a["at"], "seconds": gap})

    read_cnt = sum(1 for m in log if m.get("status") == "read")
    drop_cnt = sum(1 for m in log if m.get("status") == "unread_dropped")

    return {
        "id": call["id"],
        "status": call.get("status"),
        "requester": call.get("requester_name"),
        "target": call.get("target_name"),
        "reason": call.get("reason"),
        "observers": [o.get("name") for o in call.get("observers") or []],
        "startedAt": t0,
        "acceptedAt": call.get("accepted_at"),
        "endedAt": call.get("ended_at"),
        "endReason": call.get("end_reason"),
        "duration": round((call.get("ended_at") or time.time()) - t0, 3),
        "ringDuration": round((call["accepted_at"] - t0), 3) if call.get("accepted_at") else None,
        "stats": {
            "messages": len(log),
            "read": read_cnt,
            "unreadDropped": drop_cnt,
            "longestGap": max(gaps, key=lambda g: g["seconds"])["seconds"] if gaps else 0,
        },
        "gaps": gaps,
        "timeline": timeline,
    }


# ------------------------------------------------------------------ Markdown

def to_markdown(tl: dict) -> str:
    lines = []
    lines.append(f"# 通话记录 {tl['id']}")
    lines.append("")
    lines.append(f"- 参与：{tl['requester']} → {tl['target']}")
    lines.append(f"- 状态：{tl['status']}")
    if tl.get("observers"):
        lines.append(f"- 旁听：{', '.join(tl['observers'])}")
    lines.append(f"- 事由：{tl.get('reason') or '-'}")
    lines.append(f"- 开始：{_fmt(tl['startedAt'])}")
    lines.append(f"- 接听：{_fmt(tl.get('acceptedAt'))}（振铃 {_dur(tl['startedAt'], tl.get('acceptedAt'))}）")
    lines.append(f"- 结束：{_fmt(tl.get('endedAt'))}　总时长 {_dur(tl['startedAt'], tl.get('endedAt'))}")
    if tl.get("endReason"):
        lines.append(f"- 结束原因：{tl['endReason']}")
    lines.append("")
    s = tl["stats"]
    lines.append(f"消息 {s['messages']} 条 · 已读 {s['read']} · 未读即断 {s['unreadDropped']} · "
                 f"最长静默 {s['longestGap']}s")
    lines.append("")
    lines.append("| 相对时间 | 类型 | 发起 | 内容 | 状态 |")
    lines.append("|---:|---|---|---|---|")
    for e in tl["timeline"]:
        off = f"+{e['offset']:.1f}s"
        kind = {"apply": "发起", "accept": "接听", "end": "结束",
                "message": "发言"}.get(e["kind"], e["kind"])
        st = MSG_STATUS_LABEL.get(e.get("status") or "", "-") if e["kind"] == "message" else "-"
        txt = (e["text"] or "").replace("|", "\\|").replace("\n", " ")
        lines.append(f"| {off} | {kind} | {e['who']} | {txt} | {st} |")
    if tl.get("gaps"):
        lines.append("")
        lines.append("## 静默区间（≥30s）")
        for g in tl["gaps"]:
            lines.append(f"- 在 {_fmt(g['after'])} 之后静默 {g['seconds']:.1f}s")
    lines.append("")
    return "\n".join(lines)


# ------------------------------------------------------------------ HTML 播放器

_HTML = """<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>通话回放 __ID__</title>
<style>
*{box-sizing:border-box}
body{margin:0;font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
background:#f6f7f9;color:#1a1d21}
.wrap{max-width:860px;margin:0 auto;padding:28px 20px 80px}
h1{font-size:19px;font-weight:600;margin:0 0 4px}
.sub{color:#6b7280;font-size:13px;margin-bottom:20px}
.meta{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;
margin-bottom:16px;font-size:13px;color:#4b5563}
.meta b{color:#111827;font-weight:500}
.bar{position:sticky;top:0;background:#f6f7f9;padding:12px 0;z-index:5;
border-bottom:1px solid #e5e7eb;margin-bottom:18px}
.ctrl{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
button{font:inherit;padding:6px 14px;border-radius:7px;border:1px solid #d1d5db;
background:#fff;cursor:pointer;color:#111827}
button:hover{background:#f3f4f6}
button.primary{background:#111827;color:#fff;border-color:#111827}
button.primary:hover{background:#374151}
input[type=range]{flex:1;min-width:160px;accent-color:#111827}
.clock{font-variant-numeric:tabular-nums;color:#6b7280;font-size:13px;min-width:112px;text-align:right}
.ev{display:flex;gap:12px;padding:10px 0;opacity:0;transform:translateY(6px);
transition:opacity .3s,transform .3s}
.ev.on{opacity:1;transform:none}
.ev .t{font-variant-numeric:tabular-nums;color:#9ca3af;font-size:12px;
min-width:56px;padding-top:4px;text-align:right}
.bub{flex:1;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:10px 14px}
.bub .who{font-size:12px;color:#6b7280;margin-bottom:2px;display:flex;
justify-content:space-between;gap:8px}
.bub .txt{white-space:pre-wrap;word-break:break-word}
.ev.sys .bub{background:transparent;border-style:dashed;color:#6b7280;font-size:13px}
.pill{font-size:11px;padding:1px 7px;border-radius:20px;background:#f3f4f6;color:#6b7280}
.pill.read{background:#dcfce7;color:#166534}
.pill.delivered{background:#dbeafe;color:#1e40af}
.pill.unread_dropped{background:#fee2e2;color:#991b1b}
.gap{text-align:center;color:#9ca3af;font-size:12px;padding:8px 0}
.gap span{background:#eceef1;padding:3px 12px;border-radius:20px}
</style></head><body><div class="wrap">
<h1>通话回放</h1>
<div class="sub" id="sub"></div>
<div class="meta" id="meta"></div>
<div class="bar"><div class="ctrl">
<button class="primary" id="play">播放</button>
<button id="prev">上一条</button>
<button id="next">下一条</button>
<input type="range" id="seek" min="0" max="100" value="0">
<span class="clock" id="clock">0.0s / 0.0s</span>
<select id="speed">
<option value="0.5">0.5x</option><option value="1" selected>1x</option>
<option value="2">2x</option><option value="4">4x</option><option value="8">8x</option>
</select>
</div></div>
<div id="list"></div></div>
<script>
const TL=__DATA__;
const list=document.getElementById('list'),seek=document.getElementById('seek'),
clock=document.getElementById('clock'),btn=document.getElementById('play'),
speed=document.getElementById('speed');
const total=Math.max(1,TL.duration);
document.getElementById('sub').textContent=TL.requester+' → '+TL.target;
document.getElementById('meta').innerHTML=
  '<b>事由</b> '+(TL.reason||'-')+'<br>'+
  '<b>状态</b> '+TL.status+'　<b>消息</b> '+TL.stats.messages+
  '　<b>已读</b> '+TL.stats.read+'　<b>未读即断</b> '+TL.stats.unreadDropped+
  '　<b>最长静默</b> '+TL.stats.longestGap+'s'+
  (TL.observers.length?'<br><b>旁听</b> '+TL.observers.join('、'):'')+
  (TL.endReason?'<br><b>结束</b> '+TL.endReason:'');
let nodes=[];
TL.timeline.forEach(e=>{
  const d=document.createElement('div');
  d.className='ev'+(e.kind==='message'?'':' sys');
  const pill=e.kind==='message'
    ? '<span class="pill '+(e.status||'')+'">'+({sent:'已发出',delivered:'已送达',
       read:'已读',unread_dropped:'未读即断'}[e.status]||'-')+'</span>':'';
  d.innerHTML='<div class="t">+'+e.offset.toFixed(1)+'s</div>'+
    '<div class="bub"><div class="who"><span>'+esc(e.who)+
    (e.kind==='message'?'':' · '+e.kind)+'</span>'+pill+'</div>'+
    '<div class="txt">'+esc(e.text)+'</div></div>';
  list.appendChild(d);
  nodes.push({el:d,at:e.offset});
});
TL.gaps.forEach(g=>{
  const d=document.createElement('div');
  d.className='gap';
  d.innerHTML='<span>静默 '+g.seconds.toFixed(0)+'s</span>';
  d.dataset.at=g.after-TL.startedAt;
  d.style.display='none';
  list.appendChild(d);
  nodes.push({el:d,at:d.dataset.at*1,gap:true});
});
nodes.sort((a,b)=>a.at-b.at);
function esc(s){const d=document.createElement('div');d.textContent=s==null?'':s;return d.innerHTML}
let t=0,playing=false,last=0;
function render(){
  nodes.forEach(n=>{
    const on=n.at<=t;
    if(n.gap){n.el.style.display=on?'block':'none';}
    else{n.el.classList.toggle('on',on);}
  });
  seek.value=Math.round(t/total*1000);
  clock.textContent=t.toFixed(1)+'s / '+total.toFixed(1)+'s';
}
function tick(ts){
  if(!playing)return;
  if(!last)last=ts;
  t+=(ts-last)/1000*speed.value*1;last=ts;
  if(t>=total){t=total;playing=false;btn.textContent='重播';btn.classList.remove('primary');}
  render();if(playing)requestAnimationFrame(tick);
}
btn.onclick=()=>{
  if(t>=total)t=0;
  playing=!playing;last=0;btn.textContent=playing?'暂停':'播放';
  btn.classList.toggle('primary',!playing?false:true);
  if(playing)requestAnimationFrame(tick);else render();
};
seek.oninput=e=>{t=e.target.value/1000*total;render();};
document.getElementById('prev').onclick=()=>{
  const p=nodes.filter(n=>!n.gap&&n.at<t-0.01).pop();
  t=p?p.at:0;playing=false;btn.textContent='播放';render();
};
document.getElementById('next').onclick=()=>{
  const n=nodes.find(x=>!x.gap&&x.at>t+0.01);
  t=n?n.at:total;playing=false;btn.textContent='播放';render();
};
render();
</script></body></html>"""


def to_html(tl: dict) -> str:
    data = json.dumps(tl, ensure_ascii=False)
    # 防止 </script> 提前闭合
    data = data.replace("</", "<\\/")
    return _HTML.replace("__DATA__", data).replace("__ID__", html.escape(tl["id"]))


def _to_json(tl: dict) -> str:
    return json.dumps(tl, ensure_ascii=False, indent=2)


DUMPS = {"md": to_markdown, "html": to_html, "json": _to_json}
