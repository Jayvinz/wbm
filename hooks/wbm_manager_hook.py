#!/usr/bin/env python3
"""
wbm manager hook —— 让 Manager 会话"一开口就看到待办"。

解决的痛点
----------
会话是按轮存在的：用户说一句话，模型跑几轮，然后停下等下一句。
Manager 如果不主动去拉队列，就会一直不知道有人在等它裁决。要求用户
"每次先敲 wbm pending" 等于把 CLI 负担转嫁给用户，和设计初衷相悖。

这个钩子挂在 UserPromptSubmit 上：用户每次发消息时，如果当前会话是
Manager 且队列里有待裁决，就把摘要塞进 hookSpecificOutput.additionalContext。
模型这一轮直接就能看到"有 3 条在等我"，不需要任何人提醒。

为什么不做成后台轮询
--------------------
会话没有"空闲时执行代码"的概念。想在没人说话时主动推消息，只能靠
Stop 钩子把人重新叫醒（会形成自我驱动的循环，容易失控），或者让用户
自己看面板。这里选择最保守的做法：只在用户开口时附上现状。
不占用、不阻塞、不产生意外轮次。

安全边界
--------
- 只对「已升级为 Manager」的会话注入，普通会话完全不受影响
- 只读，不裁决、不修改任何状态（除了标记 Manager 在线时间）
- daemon 不可达时静默退出 0，绝不阻塞用户发消息
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

HOME = Path(os.environ.get("WBM_HOME") or (Path.home() / ".wbm"))

# 注入内容的长度上限。上下文是要花 token 的，队列很长时只报摘要，
# 让模型自己决定要不要拉全量（wbm pending --json）。
MAX_ITEMS = 8
MAX_CHARS = 3000


def _port() -> int | None:
    url = os.environ.get("WBM_URL", "")
    if url:
        try:
            return int(url.rstrip("/").rsplit(":", 1)[1])
        except (IndexError, ValueError):
            pass
    try:
        return int((HOME / "port").read_text(encoding="utf-8").strip())
    except Exception:
        return None


def _post(path: str, body: dict, timeout: float = 3.0) -> dict | None:
    port = _port()
    if not port:
        return None
    raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=raw,
                                 method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError):
        return None


def _sid(payload: dict) -> str:
    return (os.environ.get("WBM_SESSION")
            or payload.get("session_id")
            or os.environ.get("CODEBUDDY_SESSION_ID")
            or "")


def build_context(view: dict) -> str:
    """把 Manager 视图渲染成一段给模型看的简报。"""
    items = view.get("pending") or []
    if not items:
        return ""

    subs = [s for s in (view.get("sessions") or []) if s.get("kind") != "manager"]
    lines = [
        '<system-reminder data-role="wbm-manager">',
        f"你是 wbm 的 Manager，当前有 {len(items)} 条待裁决。",
        f"epoch={view.get('epoch')}（裁决时必须带上，写成 --epoch {view.get('epoch')}）。",
        "",
    ]
    for it in items[:MAX_ITEMS]:
        adv = it.get("advice") or {}
        sug = adv.get("suggested")
        conf = adv.get("confidence")
        hint = {"continue": "建议放行", "stop": "建议终止",
                "escalate": "建议升级"}.get(sug)
        if sug is None:
            hint = "critical，无自动建议，需你自己判断后果"
        elif conf == "fallback":
            # 兜底建议和"规则命中"的可信度差得远：前者只是"没命中任何规则，
            # 按默认继续"，不等于有人验证过这个操作安全。必须让 Manager 看得出区别，
            # 否则它会把默认值当成结论照抄。
            hint += "（无规则命中，仅为默认）"
        line = (f"- {it['ask_id']} [{it.get('level','info')}] "
                f"{it.get('session_name')}: {it.get('question')}")
        if hint:
            line += f"  ← {hint}"
        if adv.get("reason") and conf == "rule":
            line += f"（依据：{adv['reason']}）"
        if it.get("options"):
            line += f" 候选={it['options']}"
        lines.append(line)

    if len(items) > MAX_ITEMS:
        lines.append(f"- …另有 {len(items) - MAX_ITEMS} 条未列出，"
                     f"用 wbm pending --json 看全量")
    if subs:
        brief = "、".join(f"{s['name']}({s.get('state')})" for s in subs[:6])
        lines.append(f"\n下属：{brief}")
    lines += [
        "",
        "裁决方式：wbm answer <ask_id> continue|stop|escalate --reason \"理由\" "
        f"--epoch {view.get('epoch')}",
        "不要逐条问用户要不要放行——你是管理者，常规情况按建议直接裁，"
        "只有 critical 或你看不准的才升级给人。",
        "</system-reminder>",
    ]
    out = "\n".join(lines)
    return out[:MAX_CHARS]


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        return 0

    # 只管 UserPromptSubmit；其他事件不处理（同一脚本可能被多处引用）
    ev = payload.get("hook_event_name") or ""
    if ev and ev != "UserPromptSubmit":
        return 0

    sid = _sid(payload)
    if not sid:
        return 0

    view = _post("/pending", {"session": sid})
    if not view or not view.get("ok"):
        return 0          # daemon 没跑：静默，别拖慢用户

    # 顺序要紧：失权的 Manager 的 is_manager 同样是 False，
    # 若先判 is_manager 就直接 return 了，永远发不出"你已被接管"的提醒，
    # 旧会话会继续按自己的记忆裁决，和新 Manager 对冲。
    if view.get("stale"):
        ctx = ('<system-reminder data-role="wbm-manager">'
               "你之前是 wbm 的 Manager，但已被另一个会话接管（当前 epoch="
               f"{view.get('epoch')}，你手上的已过期）。"
               "停止裁决，不要再发 wbm answer，避免与当前 Manager 对冲。"
               "如果用户要你重新接手，让用户再说一次「你来管着」即可。"
               "</system-reminder>")
    elif not view.get("is_manager"):
        return 0          # 普通会话：完全不干预
    else:
        ctx = build_context(view)
    if not ctx:
        return 0

    out = {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
                                 "additionalContext": ctx}}
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
