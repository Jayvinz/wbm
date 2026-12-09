#!/usr/bin/env python3
"""
wbm hook —— 把 WorkBuddy/CodeBuddy 的 PreToolUse 事件接到 wbm 监管上。

这是「硬约束」那一层：Skill 只让 agent 知道有 wbm，Hook 才能在它真要动手时拦住。

事件来源（stdin，一行 JSON）：
    {"hook_event_name":"PreToolUse","session_id":"...","tool_name":"Bash",
     "tool_input":{...},"transcript_path":"..."}

输出约定（CodeBuddy hooks）：
    exit 0  放行（stdout 作为附加信息展示）
    exit 2  拦截，stderr 回给模型作为拒绝理由

失败姿态：daemon 不可达时**默认放行**（fail-open）。理由是监管进程挂掉
不应该让整个 agent 一起瘫掉；需要严格模式时加 --strict 或设
WBM_HOOK_STRICT=1，此时 fail-closed。
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

HOME = Path(os.environ.get("WBM_HOME") or (Path.home() / ".wbm"))

# 这些工具才需要过监管，其余（Read/Glob/Grep 等只读）直接放行。
GATED_TOOLS = {
    "Bash", "BashOutput", "Write", "Edit", "MultiEdit", "NotebookEdit",
    "WebFetch", "WebSearch", "Agent", "Task",
}

# 高危命令模式：命中即升到 critical，policy 的 critical 硬护栏不放行，
# 必须由人显式 answer 才能继续。
CRITICAL_PATTERNS = [
    r"rm\s+-[a-z]*[rf]",
    r"rmdir\s+/s",
    r"git\s+push\s+.*--force",
    r"git\s+reset\s+--hard",
    r"git\s+clean\s+-[a-z]*f",
    r"drop\s+(table|database)",
    r"truncate\s+table",
    r"mkfs\.",
    r"dd\s+if=.*of=/dev/",
    r":\(\)\s*\{.*\};:",          # fork bomb
    r"chmod\s+-R\s+777\s+/",
    r"format\s+[a-z]:",
]

# 会写文件系统的敏感目标：命中则至少 high。
SENSITIVE_PATHS = [
    r"/etc/", r"/boot/", r"/sys/", r"/proc/",
    r"\.ssh/", r"\.aws/", r"\.gnupg/", r"\.git/config$",
    r"AppData[/\\]Roaming[/\\]npm",
    r"\.workbuddy[/\\]settings\.json",
]


def _port() -> int | None:
    # WBM_URL 优先，理由同 wbm.py：daemon spawn 时显式注入，不依赖文件可读。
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


def _post(path: str, body: dict, timeout: float) -> dict | None:
    port = _port()
    if not port:
        return None
    url = f"http://127.0.0.1:{port}{path}"
    raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=raw, method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError):
        return None


def _session_id(payload: dict) -> str:
    """优先 env（daemon 用 spawn 起子进程时会注入），否则用 hook 事件里的。"""
    for k in ("WBM_SESSION",):
        if os.environ.get(k):
            return os.environ[k]
    sid = payload.get("session_id") or ""
    if sid:
        return sid
    return os.environ.get("CODEBUDDY_SESSION_ID") or ""


def _describe(tool: str, ti: dict) -> tuple[str, str, str]:
    """返回 (摘要, 待匹配文本, 级别)。级别默认 info，命中高危升 high/critical。"""
    if tool == "Bash":
        cmd = ti.get("command") or ""
        if isinstance(cmd, list):
            cmd = " ".join(map(str, cmd))
        text = f"Bash 命令：{cmd}"
        level = "info"
        for pat in CRITICAL_PATTERNS:
            if re.search(pat, cmd, re.IGNORECASE):
                level = "critical"
                break
        else:
            if re.search(r"\b(mv|cp|chmod|chown|tee|xargs)\b", cmd):
                level = "high"
        return f"执行命令 {cmd[:200]}", text, level

    if tool in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        path = ti.get("file_path") or ti.get("path") or ti.get("notebook_path") or ""
        text = f"写入文件：{path}"
        level = "high" if re.search(r"(^|[/\\])(\.env|\.npmrc|\.gitconfig|id_rsa)", path) else "info"
        for pat in SENSITIVE_PATHS:
            if re.search(pat, path, re.IGNORECASE):
                level = "high"
                break
        return f"写入 {path}", text, level

    if tool in ("WebFetch",):
        url = ti.get("url") or ""
        return f"抓取 {url}", f"外发请求：{url}", "high"

    if tool in ("Agent", "Task"):
        desc = ti.get("description") or ti.get("prompt") or ""
        return f"派生子任务 {str(desc)[:120]}", f"派生 agent：{desc[:200]}", "high"

    return f"调用 {tool}", json.dumps(ti, ensure_ascii=False)[:400], "info"


def main() -> int:
    strict = "--strict" in sys.argv or os.environ.get("WBM_HOOK_STRICT") == "1"
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        return 0  # 读不懂就不拦

    if payload.get("hook_event_name") not in (None, "", "PreToolUse"):
        return 0

    tool = payload.get("tool_name") or ""
    if tool and tool not in GATED_TOOLS:
        return 0

    sid = _session_id(payload)
    if not sid:
        return 0

    # 没接入监管的会话不干预——hook 是全局装的，不能影响别人的正常使用
    st = _post("/status", {}, timeout=2.0)
    if st is None:
        if strict:
            sys.stderr.write("[wbm] 监管进程不可达，严格模式下拦截本次操作\n")
            return 2
        return 0
    names = {s.get("id") for s in (st.get("sessions") or [])}
    if sid not in names:
        return 0

    summary, text, level = _describe(tool, payload.get("tool_input") or {})

    timeout = float(os.environ.get("WBM_HOOK_TIMEOUT") or 45)
    # 关键：把服务端的裁决超时设得比客户端 HTTP 超时**更短**，
    # 这样 daemon 会先返回 status=timeout，hook 能拿到明确结果并留痕；
    # 否则客户端先断，超时分支永远走不到（曾经真的踩过）。
    ask_timeout = max(2.0, timeout - 3.0)
    r = _post("/ask", {
        "session": sid,
        "question": text,
        "level": level,
        "timeout": ask_timeout,
        "context": f"由 PreToolUse hook 自动发起：{summary}",
    }, timeout=timeout)

    if r is None:
        # status 探测刚才还成功，说明 daemon 活着 —— 这次是裁决没回来
        if strict:
            sys.stderr.write("[wbm] 裁决请求未返回，严格模式下拦截\n")
            return 2
        sys.stderr.write(
            f"[wbm] 裁决未返回（超时），本次放行但已记录：{summary}\n")
        return 0

    if not r.get("ok"):
        return 0

    decision = r.get("decision")
    reason = r.get("reason") or ""
    by = r.get("by") or ""

    if decision == "continue":
        # 放行，并把裁决理由告诉模型，让它知道有人看着
        print(f"[wbm] 放行（{by}）：{reason}")
        return 0

    if decision == "stop":
        sys.stderr.write(
            f"[wbm] 已拦截：{reason or 'Manager 要求停止'}\n"
            f"被拦操作：{summary}\n"
            f"不要重试同一操作。若确实必要，先向 Manager 说明理由："
            f"wbm ask \"为什么要做这件事\" --level high\n")
        return 2

    if decision == "escalate":
        sys.stderr.write(
            f"[wbm] 需人工确认（{by}）：{reason}\n"
            f"被拦操作：{summary}\n"
            f"请先停下来，等待人工裁决后再继续。\n")
        return 2

    if decision is None or r.get("status") == "timeout":
        # 无人裁决。默认放行避免卡死，但要留痕。
        sys.stderr.write(
            f"[wbm] 无人裁决（{reason or '超时'}），本次放行但已记录：{summary}\n")
        return 0

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # hook 自身绝不能把 agent 搞崩
        sys.stderr.write(f"[wbm] hook 内部错误，放行：{exc}\n")
        sys.exit(0)
