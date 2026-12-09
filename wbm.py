#!/usr/bin/env python3
"""
wbm —— 会话接入监管的命令行客户端。

它解决的根本问题：两个会话不能直接说话。
所有会话都通过 wbm 与常驻 daemon 通信，daemon 充当唯一的消息中枢。

典型用法
--------
  wbm up                       启动常驻守护进程（后台）
  wbm down                     停止
  wbm join --name 写周报       加入监管，开始受 Manager 约束
  wbm ask "这步要不要删旧文件"   阻塞等裁决（这是"受管"的实质）
  wbm poll                     Manager 侧：收下属指令
  wbm direct 写周报 "先停手"     Manager 下发指令
  wbm answer a_xxx stop         Manager 裁决某个 ask
  wbm status                   全局视图
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

HOME = Path(os.environ.get("WBM_HOME") or (Path.home() / ".wbm"))
PORT_FILE = HOME / "port"
PID_FILE = HOME / "daemon.pid"
HERE = Path(__file__).resolve().parent

STATE_ICON = {
    "idle": "○",
    "working": "●",
    "blocked": "!",
    "offline": "·",
    "left": "—",
    "exited": "✓",
    "failed": "✗",
}

CALL_ICON = {
    "pending_manager": "?",
    "ringing": "~",
    "active": "=",
    "closed": ".",
    "rejected": "x",
    "expired": "-",
}


# ------------------------------------------------------------------ 传输层

def _port() -> int | None:
    # WBM_URL 优先：daemon spawn 子会话时会显式注入它，这样即使 port 文件
    # 在子进程看来不可读（权限/路径差异），也能连上。
    url = os.environ.get("WBM_URL", "")
    if url:
        try:
            return int(url.rstrip("/").rsplit(":", 1)[1])
        except (IndexError, ValueError):
            pass
    try:
        return int(PORT_FILE.read_text(encoding="utf-8").strip())
    except Exception:
        return None


def _daemon_alive(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.4):
            return True
    except OSError:
        return False


def call(path: str, payload: dict | None = None, timeout: float = 40.0) -> dict:
    port = _port()
    if not port or not _daemon_alive(port):
        return {"ok": False, "error": "daemon 未运行，请先执行 `wbm up`"}
    import urllib.error
    import urllib.request

    data = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as exc:
        return {"ok": False, "error": f"请求失败: {exc}"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def _session_id(args) -> str | None:
    """会话身份优先级：--session > 环境变量 > 隐藏文件。"""
    if getattr(args, "session", None):
        return args.session
    env = os.environ.get("WBM_SESSION")
    if env:
        return env
    f = HOME / "me"
    if f.exists():
        try:
            return f.read_text(encoding="utf-8").strip() or None
        except Exception:
            return None
    return None


# ------------------------------------------------------------------ 子命令

def cmd_up(args) -> int:
    port = _port()
    if port and _daemon_alive(port):
        print(f"已在运行：http://127.0.0.1:{port} (pid {_pid()})")
        return 0
    HOME.mkdir(parents=True, exist_ok=True)
    import policy as policy_mod

    cfg = policy_mod.write_default_config()
    log = HOME / "daemon.log"
    fh = log.open("a", encoding="utf-8")
    py = sys.executable or "python"
    flags = 0
    if os.name == "nt":
        # 用 CREATE_NO_WINDOW，绝对不能用 DETACHED_PROCESS。
        #
        # DETACHED_PROCESS 让 daemon 完全没有 console。daemon 自己不介意，
        # 但它之后要 spawn 子会话，而 npm 装的 codebuddy 是 .cmd 批处理包装器，
        # 批处理想要 console：没有 console 时 CreateProcess 直接 ACCESS_DENIED
        # （退出码 5），零输出、几十毫秒就退——spawn 永远失败，且看不出原因。
        #
        # CREATE_NO_WINDOW 给 daemon 一个隐藏的 console，daemon 自身仍然不弹窗，
        # 但它的子进程能继承到一个可用的 console。CREATE_NEW_PROCESS_GROUP 让它
        # 不接收启动它的那个 shell 的 Ctrl+C。
        flags = 0x08000000 | 0x00000200  # CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    proc = subprocess.Popen(
        [py, str(HERE / "daemon.py"), "--port", str(args.port or 0)],
        stdout=fh, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
        creationflags=flags, close_fds=True, cwd=str(HERE),
    )
    for _ in range(80):
        time.sleep(0.05)
        p = _port()
        if p and _daemon_alive(p):
            print(f"daemon 已启动：http://127.0.0.1:{p} (pid {proc.pid})")
            print(f"规则文件：{cfg}")
            print(f"日志：{log}")
            return 0
    print("daemon 启动超时，请查看", log, file=sys.stderr)
    return 1


def _pid() -> str:
    try:
        return PID_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return "?"


def cmd_down(args) -> int:
    pid = _pid()
    if pid == "?":
        print("daemon 未运行")
        return 0
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", pid, "/F"], capture_output=True)
        else:
            os.kill(int(pid), 15)
    except Exception as exc:
        print(f"停止失败: {exc}", file=sys.stderr)
        return 1
    for _ in range(40):
        time.sleep(0.05)
        if not _daemon_alive(_port() or 0):
            break
    try:
        PORT_FILE.unlink(missing_ok=True)
        PID_FILE.unlink(missing_ok=True)
    except Exception:
        pass
    print("daemon 已停止")
    return 0


def cmd_join(args) -> int:
    body = {
        "session": _session_id(args),
        "name": args.name,
        "kind": args.kind,
        "policy": args.policy,
        "cwd": os.getcwd(),
        "pid": os.getpid(),
    }
    if not body["session"]:
        body["session"] = f"cli_{os.getpid()}_{int(time.time())}"
    r = call("/join", body)
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    HOME.mkdir(parents=True, exist_ok=True)
    (HOME / "me").write_text(r["session"], encoding="utf-8")
    print(f"已接入监管  session={r['session']}  name={r['name']}")
    print(f"策略：{r.get('policy_summary')}")
    print()
    print("接下来你受 Manager 约束。遇到问题或想停下时，用：")
    print('  wbm ask "问题" --level high')
    return 0


def cmd_upgrade(args) -> int:
    """把一个已在监管中的会话升级为 Manager，并打印接管摘要。

    输出刻意写成"可以直接读的交接单"：agent 拿到这段就知道队列里有什么、
    每个该建议怎么处理。不要求用户再去敲 wbm pending / wbm inbox。
    """
    sid = _session_id(args)
    if not sid:
        print("没有会话身份。先在当前会话 join，或用 --session 指定。", file=sys.stderr)
        return 2
    body = {"session": sid, "name": getattr(args, "name", None)}
    # 还没 join 就顺手 join 进去——用户的心智是"说一句话就接管"，
    # 不该因为漏了一步 join 就被拒绝。
    st = call("/status")
    ids = {s["id"] for s in (st.get("sessions") or [])} if st.get("ok") else set()
    if sid not in ids:
        jr = call("/join", {"session": sid,
                            "name": getattr(args, "name", None) or sid,
                            "kind": "manager", "policy": "agent",
                            "cwd": os.getcwd(), "pid": os.getpid()})
        if not jr.get("ok"):
            print(f"接入失败：{jr.get('error')}", file=sys.stderr)
            return 1
        HOME.mkdir(parents=True, exist_ok=True)
        (HOME / "me").write_text(sid, encoding="utf-8")
        body["name"] = jr.get("name")

    r = call("/manager", body)
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1

    epoch = r.get("epoch")
    if getattr(args, "json", False):
        print(json.dumps(r, ensure_ascii=False, indent=2))
        return 0

    print(f"已接管  session={sid}  epoch={epoch}")
    if r.get("replaced"):
        print(f"（此前由 {r['replaced']} 接管，它之后的裁决会被拒绝）")
    print()
    n = r.get("pending_count") or 0
    print(f"待裁决 {n} 条" + ("" if n else "  —— 目前没人等你"))
    for it in r.get("pending") or []:
        adv = it.get("advice") or {}
        sug = adv.get("suggested")
        tag = {"continue": "建议放行", "stop": "建议终止",
               "escalate": "建议升级"}.get(sug, "需你自己判断")
        conf = adv.get("confidence")
        print(f"  [{it['level']}] {it['ask_id']}  {it['session_name']}: {it['question']}")
        print(f"      {tag}" + (f"（依据规则：{adv.get('reason')}）"
                                if adv.get("reason") and conf == "rule" else ""))
        if it.get("options"):
            print(f"      候选：{' / '.join(it['options'])}")
    print()
    subs = [s for s in (r.get("sessions") or []) if s["id"] != sid]
    if subs:
        print(f"下属 {len(subs)} 个：")
        for s in subs:
            print(f"  {s['name']}  {s['state']}  policy={s['policy']}"
                  + (f"  最近：{s['last_action']}" if s.get("last_action") else ""))
    else:
        print("暂无下属会话。")
    print()
    print("接下来这样裁决（epoch 必须带上，防止旧 Manager 的迟到操作生效）：")
    print(f'  wbm answer <ask_id> continue --reason "理由" --epoch {epoch}')
    print("每轮开始前用 wbm pending 刷新队列；详情见 SKILL.md「Manager 工作流」。")
    return 0


def cmd_pending(args) -> int:
    """Manager 视角的待裁决队列（带建议）。"""
    sid = _session_id(args)
    r = call("/pending", {"session": sid})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    if r.get("stale"):
        print("你已不是当前 Manager（有人重新接管了）。停止裁决，避免与它对冲。",
              file=sys.stderr)
        return 4
    items = r.get("pending") or []
    if getattr(args, "json", False):
        print(json.dumps(r, ensure_ascii=False, indent=2))
        return 0
    if not items:
        print("（队列空）")
        return 0
    print(f"待裁决 {len(items)} 条  epoch={r.get('epoch')}")
    for it in items:
        adv = it.get("advice") or {}
        sug = adv.get("suggested")
        tag = {"continue": "→ 继续", "stop": "→ 终止",
               "escalate": "→ 升级"}.get(sug, "→ 需判断")
        print(f"  {it['ask_id']} [{it['level']}] {it['session_name']} "
              f"({it['age_sec']}s): {it['question']}  {tag}")
        if adv.get("reason") and adv.get("confidence") == "rule":
            print(f"      依据：{adv['reason']}")
    return 0


def cmd_leave(args) -> int:
    sid = _session_id(args)
    if not sid:
        print("未找到会话身份，先 join", file=sys.stderr)
        return 1
    r = call("/leave", {"session": sid})
    if r.get("ok"):
        f = HOME / "me"
        f.unlink(missing_ok=True)
        print("已离开监管")
        return 0
    print(r.get("error"), file=sys.stderr)
    return 1


def cmd_ask(args) -> int:
    sid = _session_id(args)
    body = {
        "session": sid,
        "question": args.question,
        "options": args.option or [],
        "context": args.context or "",
        "level": args.level,
        "timeout": args.timeout,
    }
    r = call("/ask", body, timeout=float(args.timeout) + 30)
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 2
    st = r.get("status")
    d = r.get("decision")
    if st == "answered":
        print(f"裁决：{d}")
        if r.get("reason"):
            print(f"理由：{r['reason']}")
        print(f"由：{r.get('by')}")
        return 0 if d == "continue" else (3 if d == "stop" else 4)
    print(f"无裁决（{st}），原因：{r.get('reason')}", file=sys.stderr)
    return 5


def cmd_poll(args) -> int:
    sid = _session_id(args)
    r = call("/poll", {"session": sid, "wait": args.wait}, timeout=float(args.wait) + 30)
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    ds = r.get("directives") or []
    if not ds:
        print("（无新指令）")
        return 0
    for d in ds:
        print(f"[{time.strftime('%H:%M:%S', time.localtime(d['at']))}] {d['from']}: {d['text']}")
    return 0


def cmd_direct(args) -> int:
    body = {"target": args.target, "text": args.text, "from": args.sender or "manager"}
    r = call("/direct", body)
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print(f"已下发给 {r['delivered_to']}")
    return 0


def cmd_answer(args) -> int:
    # 带 --epoch 说明是 Manager 在裁，不带才是人工直接裁。
    # 这个归属要记对：审计时"谁拍板的"比"拍板成什么"更重要，
    # 全记成 human 就分不出到底是模型自作主张还是人下的令。
    has_epoch = getattr(args, "epoch", None) is not None
    body = {
        "ask_id": args.ask_id,
        "decision": args.decision,
        "reason": args.reason or "",
        "by": args.by or ("manager" if has_epoch else "human"),
    }
    # 只有显式给了 --epoch 才做代际校验。人工裁决不带，永远有权覆盖——
    # 人是最后的兜底，不该被"你不是当前 Manager"挡住。
    if has_epoch:
        body["epoch"] = args.epoch
        # 同时报上自己是谁。只比 epoch 数字的话，任何会话抄到当前 epoch
        # 就能裁决；带上 session 才能确认"确实是当前 Manager 本人在裁"。
        body["session"] = _session_id(args)

    r = call("/answer", body)
    if not r.get("ok"):
        err = r.get("error") or ""
        if "stale" in err:
            print(f"裁决被拒：你手里的 epoch 已过期"
                  f"（当前 epoch={r.get('current_epoch')}，"
                  f"Manager={r.get('current_manager')}）。"
                  f"先跑 wbm pending 确认自己是否仍被授权。", file=sys.stderr)
            return 4
        print(err, file=sys.stderr)
        return 1
    print(f"已裁决 {args.ask_id} -> {args.decision}")
    return 0


def cmd_report(args) -> int:
    sid = _session_id(args)
    r = call("/report", {"session": sid, "message": args.message, "level": args.level})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print("已上报")
    return 0


def cmd_asks(args) -> int:
    """查看请示记录。默认只看待裁决，--status answered/all 看历史。"""
    r = call("/asks", {"status": args.status, "session": getattr(args, "session", None)})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    items = r.get("asks") or []
    if getattr(args, "json", False):
        print(json.dumps(items, ensure_ascii=False, indent=2))
        return 0
    if not items:
        print(f"（没有 {args.status} 状态的请示）")
        return 0
    for a in items:
        head = f"{a['id']}  [{a.get('level','info')}] {a.get('session_name','?')}: {a.get('question','')}"
        st = a.get("status")
        if st == "answered":
            head += f"  → {a.get('decision')}（by {a.get('answered_by','?')}）"
            if a.get("reason"):
                head += f" 理由：{a['reason']}"
        else:
            head += "  → 待裁决"
        print(head)
    return 0


def cmd_inbox(args) -> int:
    """Manager 侧：长轮询收集所有待裁决问题。"""
    deadline = time.time() + args.wait
    seen = 0
    while True:
        r = call("/asks", {"session": None})
        asks = r.get("asks") or [] if r.get("ok") else []
        for a in asks:
            print(
                f"{a['id']}  [{a['level']}] {a['session_name']}: {a['question']}"
                + (f"  选项={a['options']}" if a.get("options") else "")
            )
        seen = len(asks)
        if seen or time.time() >= deadline:
            break
        time.sleep(0.5)
    if not seen:
        print("（没有待裁决问题）")
    return 0


def cmd_status(args) -> int:
    r = call("/status", {})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
        return 0
    c = r["counts"]
    print(f"会话 {c['sessions']} · 活跃 {c['active']} · 阻塞 {c['blocked']} · "
          f"待裁决 {c['pending_asks']} · 通话 {c.get('calls', 0)}")
    print("-" * 64)
    for s in r["sessions"]:
        icon = STATE_ICON.get(s.get("state"), "?")
        age = int(time.time() - s.get("last_seen", time.time()))
        print(
            f"{icon} {s['name'][:16]:<16} {s['state']:<8} policy={s.get('policy',''):<5} "
            f"asks={s.get('asks_total',0):<3} {age}s前"
        )
        if s.get("last_action"):
            print(f"    └ {s['last_action'][:70]}")
    if r.get("pending_asks"):
        print()
        print("待裁决：")
        for a in r["pending_asks"]:
            print(f"  {a['id']} [{a['level']}] {a['session_name']}: {a['question'][:60]}")
    if r.get("calls"):
        print()
        print("进行中的通话：")
        for cl in r["calls"]:
            icon = CALL_ICON.get(cl["status"], "?")
            print(f"  {icon} {cl['id']} {cl['status']:<16} {cl['requesterName']} -> {cl['targetName']}")
    return 0


def cmd_wait(args) -> int:
    """会话侧：一步式的"心跳 + 收指令"。便于在长任务里插一行。"""
    sid = _session_id(args)
    r = call("/poll", {"session": sid, "wait": 0}, timeout=30)
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    for d in r.get("directives") or []:
        print(f"{d['from']}: {d['text']}")
    return 0


# ------------------------------------------------------------ A2A 子命令

def _base_url() -> str:
    port = _port()
    if not port:
        return ""
    return f"http://127.0.0.1:{port}"


def _a2a_rpc(method: str, params: dict, timeout: float = 30.0) -> dict:
    import a2a as a2a_mod

    base = _base_url()
    if not base or not _daemon_alive(_port() or 0):
        return {"error": {"message": "daemon 未运行，请先 wbm up"}}
    return a2a_mod.rpc(base, method, params, timeout=timeout)


def cmd_card(args) -> int:
    import urllib.request

    base = _base_url()
    if not base:
        print("daemon 未运行", file=sys.stderr)
        return 1
    with urllib.request.urlopen(f"{base}/.well-known/agent-card.json", timeout=10) as resp:
        card = json.loads(resp.read().decode("utf-8"))
    print(json.dumps(card, ensure_ascii=False, indent=2))
    return 0


def cmd_a2a_ask(args) -> int:
    """用标准 A2A message/send 发起请示。"""
    msg = {
        "messageId": f"m_{int(time.time()*1000)}",
        "role": "ROLE_USER",
        "contextId": args.context or _session_id(args) or "anonymous",
        "parts": [{"data": {"question": args.question, "level": args.level}}],
    }
    r = _a2a_rpc("message/send", {"message": msg})
    if "error" in r:
        print(r["error"].get("message"), file=sys.stderr)
        return 2
    task = r.get("result") or {}
    state = (task.get("status") or {}).get("state")
    print(f"task={task.get('id')}  state={state}")
    arts = task.get("artifacts") or []
    if arts:
        data = (arts[0].get("parts") or [{}])[0].get("data") or {}
        print(f"裁决：{data.get('decision')}  理由：{data.get('reason')}")
        return 0 if data.get("decision") == "continue" else 3
    print("任务停在 INPUT_REQUIRED，等待裁决：")
    print(f"  wbm a2a-answer {task.get('id')} continue")
    return 5


def cmd_a2a_answer(args) -> int:
    """向停在 INPUT_REQUIRED 的 task 追加消息，恢复它。"""
    msg = {
        "messageId": f"m_{int(time.time()*1000)}",
        "role": "ROLE_USER",
        "taskId": args.task_id,
        "parts": [{"text": args.text}],
    }
    r = _a2a_rpc("message/send", {"message": msg})
    if "error" in r:
        print(r["error"].get("message"), file=sys.stderr)
        return 2
    task = r.get("result") or {}
    print(f"state={(task.get('status') or {}).get('state')}")
    return 0


def cmd_a2a_get(args) -> int:
    r = _a2a_rpc("tasks/get", {"id": args.task_id})
    if "error" in r:
        print(r["error"].get("message"), file=sys.stderr)
        return 2
    print(json.dumps(r.get("result"), ensure_ascii=False, indent=2))
    return 0


def cmd_a2a_cancel(args) -> int:
    r = _a2a_rpc("tasks/cancel", {"id": args.task_id})
    if "error" in r:
        print(r["error"].get("message"), file=sys.stderr)
        return 2
    print(f"state={(r.get('result',{}).get('status') or {}).get('state')}")
    return 0


def cmd_a2a_list(args) -> int:
    r = _a2a_rpc("tasks/list", {"contextId": args.context, "pageSize": args.limit})
    if "error" in r:
        print(r["error"].get("message"), file=sys.stderr)
        return 2
    for t in r.get("result", {}).get("tasks", []):
        st = (t.get("status") or {}).get("state", "?")
        md = t.get("metadata") or {}
        print(f"{t['id']}  {st:<32} {md.get('sessionName') or ''}  {(t.get('status',{}).get('message',{}).get('parts') or [{}])[0].get('text','')[:40]}")
    return 0


# ------------------------------------------------------------ 会话间通话

CALL_ICON = {
    "pending_manager": "?",
    "ringing": "~",
    "active": "=",
    "closed": ".",
    "rejected": "x",
    "expired": "-",
}


def cmd_call(args) -> int:
    sid = _session_id(args)
    if not sid:
        print("未找到会话身份，先 join", file=sys.stderr)
        return 1
    r = call("/call/apply", {
        "from": sid, "target": args.target, "reason": args.reason,
        "manage": args.via_manager, "ttl": args.ttl,
    })
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    c = r["call"]
    if r.get("already"):
        print(f"已有未结束的通话：{c['id']}（{c['status']}）")
        return 0
    if c["status"] == "pending_manager":
        print(f"已提交 Manager 审批：call={c['id']}")
        print(f"  Manager 审批：wbm forward {c['id']}")
    else:
        print(f"已响铃：call={c['id']}  目标={c['targetName']}")
        print(f"  对方接听：wbm accept {c['id']}")
    return 0


def cmd_accept(args) -> int:
    sid = _session_id(args)
    r = call("/call/accept", {"call_id": args.call_id, "by": sid})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    c = r["call"]
    print(f"通话已建立 channel={c['id']}")
    print(f"  发言：wbm say {c['id']} \"...\"")
    print(f"  挂断：wbm hangup {c['id']}")
    return 0


def cmd_reject(args) -> int:
    sid = _session_id(args)
    r = call("/call/reject", {"call_id": args.call_id, "by": sid, "reason": args.reason})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print(f"已拒接：{args.call_id}")
    return 0


def cmd_hangup(args) -> int:
    sid = _session_id(args)
    r = call("/call/close", {"call_id": args.call_id, "by": sid, "reason": args.reason})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print(f"已挂断：{args.call_id}")
    return 0


def cmd_say(args) -> int:
    sid = _session_id(args)
    r = call("/call/send", {"channel": args.call_id, "from": sid, "text": args.text})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    m = r.get("message") or {}
    mid = m.get("id") or "?"
    st = m.get("status") or "sent"
    label = {"sent": "已发出", "delivered": "已送达", "read": "已读",
             "unread_dropped": "未读即断"}.get(st, st)
    print(f"{mid}  {label}  -> {r.get('delivered_to')}")
    if st == "delivered" and not args.no_wait:
        # 等一小会儿看对方有没有取走，让"已读"这个状态有意义
        deadline = time.time() + args.wait
        while time.time() < deadline:
            info = call("/call/get", {"call_id": args.call_id, "history": True})
            if info.get("ok"):
                for x in (info["call"].get("log") or []):
                    if x.get("id") == mid:
                        if x.get("status") == "read":
                            print(f"{mid}  已读")
                            return 0
                        break
            time.sleep(0.25)
        print(f"{mid}  仍是已送达（对方未取走）")
    return 0


def cmd_calls(args) -> int:
    sid = _session_id(args) if not args.all else None
    r = call("/call/list", {"session": sid, "status": args.status, "limit": args.limit})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    cs = r.get("calls") or []
    if not cs:
        print("（没有通话记录）")
        return 0
    for c in cs:
        icon = CALL_ICON.get(c["status"], "?")
        print(f"{icon} {c['id']}  {c['status']:<16} "
              f"{c['requesterName']} -> {c['targetName']}  msg={c['messages']}")
        if c.get("reason"):
            print(f"    └ {c['reason'][:60]}")
    return 0


def cmd_call_info(args) -> int:
    r = call("/call/get", {"call_id": args.call_id, "history": True})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    c = r["call"]
    print(f"通话 {c['id']}  {c['status']}")
    print(f"  {c['requesterName']} -> {c['targetName']}")
    if c.get("reason"):
        print(f"  事由：{c['reason']}")
    if c.get("endReason"):
        print(f"  结束：{c['endReason']}")
    log = c.get("log") or []
    if log:
        print("  记录：")
        for m in log:
            ts = time.strftime("%H:%M:%S", time.localtime(m["at"]))
            print(f"    [{ts}] {m['from']}: {m['text']}")
    return 0


def cmd_incoming(args) -> int:
    sid = _session_id(args)
    r = call("/call/inbox", {"session": sid})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    inc = r.get("incoming") or []
    if not inc:
        print("（没有待接听的来电）")
        return 0
    for c in inc:
        print(f"{c['id']}  来自 {c['requesterName']}：{c.get('reason') or '未说明事由'}")
        print(f"  wbm accept {c['id']}   或   wbm reject {c['id']}")
    return 0


def cmd_forward(args) -> int:
    r = call("/call/forward", {"call_id": args.call_id,
                               "by": args.session or "manager"})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print(f"已批准并转达：{args.call_id}")
    return 0


def cmd_observe(args) -> int:
    sid = _session_id(args)
    r = call("/call/observe", {"call_id": args.call_id, "session": sid})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    if r.get("already"):
        print(f"已在旁听 {args.call_id}")
    else:
        print(f"已开始旁听 {args.call_id}（只读，不能发言）")
        print("  收到的消息：wbm poll")
    return 0


def cmd_unobserve(args) -> int:
    sid = _session_id(args)
    r = call("/call/unobserve", {"call_id": args.call_id, "session": sid})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print(f"已停止旁听 {args.call_id}")
    return 0


def cmd_export(args) -> int:
    r = call("/export", {"call_id": args.call_id, "fmt": args.fmt,
                         "write": not args.stdout, "outdir": args.outdir})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    if args.stdout:
        print(r.get("content") or "")
        return 0
    print(f"已导出 {r['fmt']}：{r['path']}  ({r['bytes']} 字节)")
    return 0


def cmd_replay(args) -> int:
    """终端里逐条回放，按相对时间节奏走。"""
    r = call("/export", {"call_id": args.call_id, "fmt": "json"})
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    tl = r["timeline"]
    print(f"通话 {tl['id']}  {tl['requester']} → {tl['target']}")
    print(f"消息 {tl['stats']['messages']} 条 · 总时长 {tl['duration']:.1f}s")
    print("-" * 60)
    prev = 0.0
    for e in tl["timeline"]:
        wait = (e["offset"] - prev) / max(0.1, args.speed)
        if not args.fast and wait > 0:
            time.sleep(min(wait, 5.0))
        prev = e["offset"]
        ts = f"+{e['offset']:.1f}s"
        if e["kind"] == "message":
            st = {"sent": "·", "delivered": "·", "read": "✓",
                  "unread_dropped": "✗"}.get(e.get("status"), " ")
            print(f"{ts:>9}  {st} {e['who']:<12} {e['text']}")
        else:
            label = {"apply": "发起", "accept": "接听", "end": "结束"}.get(e["kind"], e["kind"])
            print(f"{ts:>9}  [{label}] {e['who']}：{e['text']}")
    print("-" * 60)
    print("回放结束")
    return 0


def cmd_panel(args) -> int:
    port = _port()
    if not port or not _daemon_alive(port):
        print("daemon 未运行，请先 wbm up", file=sys.stderr)
        return 1
    url = f"http://127.0.0.1:{port}/panel"
    print(url)
    if not args.no_open:
        try:
            if os.name == "nt":
                os.startfile(url)  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.run(["open", url], check=False)
            else:
                subprocess.run(["xdg-open", url], check=False)
        except Exception:
            pass
    return 0


# ------------------------------------------------------------------ 入口

def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="wbm",
        description="WorkBuddy 多会话编排：让普通会话接入常驻 Manager 的监管",
    )
    ap.add_argument("--session", help="显式指定会话 ID（默认读 env WBM_SESSION 或 ~/.wbm/me）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--session", dest="session_sub", help=argparse.SUPPRESS)

    p = sub.add_parser("up", help="启动常驻守护进程")
    p.add_argument("--port", type=int, default=0)
    p.set_defaults(fn=cmd_up)

    p = sub.add_parser("down", help="停止守护进程")
    p.set_defaults(fn=cmd_down)

    p = sub.add_parser("join", help="接入监管")
    p.add_argument("--name", default="", help="会话名，Manager 用它指代你")
    p.add_argument("--kind", default="worker", choices=["worker", "manager"])
    p.add_argument("--policy", default="auto", choices=["auto", "agent", "human"])
    p.set_defaults(fn=cmd_join)

    p = sub.add_parser("leave", help="离开监管")
    p.set_defaults(fn=cmd_leave)

    p = sub.add_parser("ask", help="向 Manager 请示（阻塞等裁决）")
    p.add_argument("question")
    p.add_argument("--level", default="info", choices=["info", "high", "critical"])
    p.add_argument("--option", action="append", help="候选选项，可多次")
    p.add_argument("--context", default="")
    p.add_argument("--timeout", type=float, default=300)
    p.set_defaults(fn=cmd_ask)

    p = sub.add_parser("poll", help="Manager/会话：收取下发指令")
    p.add_argument("--wait", type=float, default=25)
    p.set_defaults(fn=cmd_poll)

    p = sub.add_parser("direct", help="Manager：向下属下发指令")
    p.add_argument("target")
    p.add_argument("text")
    p.add_argument("--sender", default="manager")
    p.set_defaults(fn=cmd_direct)

    p = sub.add_parser("answer", help="裁决某个请示")
    p.add_argument("ask_id")
    p.add_argument("decision", choices=["continue", "stop", "escalate"])
    p.add_argument("--reason", default="")
    p.add_argument("--by", default=None,
                   help="手动指定归属（manager/human）。默认按有无 --epoch 推断")
    p.add_argument("--epoch", type=int, default=None,
                   help="Manager 用：带上接管时的 epoch，过期会被拒，防止旧 Manager 对冲")
    p.set_defaults(fn=cmd_answer)

    p = sub.add_parser("upgrade", help="把当前会话升级为 Manager（接管）")
    p.add_argument("--name", default=None, help="接管后的显示名")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_upgrade)

    p = sub.add_parser("pending", help="Manager：待裁决队列（带建议）")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_pending)

    p = sub.add_parser("report", help="上报进度")
    p.add_argument("message")
    p.add_argument("--level", default="info")
    p.set_defaults(fn=cmd_report)

    p = sub.add_parser("inbox", help="Manager：查看待裁决")
    p.add_argument("--wait", type=float, default=0)
    p.set_defaults(fn=cmd_inbox)

    p = sub.add_parser("asks", help="查看请示记录（含已裁决，用于对账/审计）")
    p.add_argument("--status", default="pending", choices=["pending", "answered", "all"])
    p.add_argument("--session", default=None)
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_asks)

    p = sub.add_parser("status", help="全局状态")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_status)

    p = sub.add_parser("wait", help="会话：一步心跳+收指令（非阻塞）")
    p.set_defaults(fn=cmd_wait)

    p = sub.add_parser("spawn", help="Manager：启动新会话")
    p.add_argument("task")
    p.add_argument("--name", default="")
    p.add_argument("--cwd", default="")
    p.add_argument("--model", default="")
    p.add_argument("--permission-mode", dest="permission_mode", default="")
    p.add_argument("--policy", default="auto", choices=["auto", "agent", "human"])
    p.set_defaults(fn=lambda a: _spawn(a))

    # ---- A2A ----
    p = sub.add_parser("card", help="A2A：查看 Agent Card")
    p.set_defaults(fn=cmd_card)

    p = sub.add_parser("a2a-ask", help="A2A：用 message/send 发起请示")
    p.add_argument("question")
    p.add_argument("--level", default="info", choices=["info", "high", "critical"])
    p.add_argument("--context", default="")
    p.set_defaults(fn=cmd_a2a_ask)

    p = sub.add_parser("a2a-answer", help="A2A：答复停在 INPUT_REQUIRED 的任务")
    p.add_argument("task_id")
    p.add_argument("text")
    p.set_defaults(fn=cmd_a2a_answer)

    p = sub.add_parser("a2a-get", help="A2A：tasks/get")
    p.add_argument("task_id")
    p.set_defaults(fn=cmd_a2a_get)

    p = sub.add_parser("a2a-cancel", help="A2A：tasks/cancel")
    p.add_argument("task_id")
    p.set_defaults(fn=cmd_a2a_cancel)

    p = sub.add_parser("a2a-list", help="A2A：tasks/list")
    p.add_argument("--context", default=None)
    p.add_argument("--limit", type=int, default=20)
    p.set_defaults(fn=cmd_a2a_list)

    # ---- 会话间通话 ----
    p = sub.add_parser("call", help="申请与其他会话通话")
    p.add_argument("target", help="目标会话 id 或名字")
    p.add_argument("--reason", default="", help="通话事由，会展示给对方")
    p.add_argument("--via-manager", dest="via_manager", action="store_true",
                   help="先由 Manager 审批再转达（默认直接响铃）")
    p.add_argument("--ttl", type=float, default=120, help="响铃超时秒数")
    p.set_defaults(fn=cmd_call)

    p = sub.add_parser("accept", help="接听来电")
    p.add_argument("call_id")
    p.set_defaults(fn=cmd_accept)

    p = sub.add_parser("reject", help="拒接来电")
    p.add_argument("call_id")
    p.add_argument("--reason", default="")
    p.set_defaults(fn=cmd_reject)

    p = sub.add_parser("hangup", help="挂断通话")
    p.add_argument("call_id")
    p.add_argument("--reason", default="")
    p.set_defaults(fn=cmd_hangup)

    p = sub.add_parser("say", help="在通话中发言")
    p.add_argument("call_id")
    p.add_argument("text")
    p.add_argument("--wait", type=float, default=3.0, help="等待已读确认的秒数")
    p.add_argument("--no-wait", dest="no_wait", action="store_true", help="立即返回，不等已读")
    p.set_defaults(fn=cmd_say)

    p = sub.add_parser("calls", help="通话列表")
    p.add_argument("--status", default=None)
    p.add_argument("--limit", type=int, default=20)
    p.add_argument("--all", action="store_true", help="显示全部会话的通话")
    p.set_defaults(fn=cmd_calls)

    p = sub.add_parser("call-info", help="通话详情（含消息记录）")
    p.add_argument("call_id")
    p.set_defaults(fn=cmd_call_info)

    p = sub.add_parser("incoming", help="查看待接听的来电")
    p.set_defaults(fn=cmd_incoming)

    p = sub.add_parser("forward", help="Manager：批准通话申请并转达")
    p.add_argument("call_id")
    p.set_defaults(fn=cmd_forward)

    p = sub.add_parser("observe", help="旁听活跃通话（只读）")
    p.add_argument("call_id")
    p.set_defaults(fn=cmd_observe)

    p = sub.add_parser("unobserve", help="停止旁听")
    p.add_argument("call_id")
    p.set_defaults(fn=cmd_unobserve)

    p = sub.add_parser("export", help="导出通话时间线")
    p.add_argument("call_id")
    p.add_argument("--fmt", default="md", choices=["md", "html", "json"])
    p.add_argument("--stdout", action="store_true", help="打印到标准输出，不落盘")
    p.add_argument("--outdir", default=None)
    p.set_defaults(fn=cmd_export)

    p = sub.add_parser("replay", help="终端里逐条回放通话")
    p.add_argument("call_id")
    p.add_argument("--speed", type=float, default=1.0)
    p.add_argument("--fast", action="store_true", help="不按真实时间间隔停顿")
    p.set_defaults(fn=cmd_replay)

    p = sub.add_parser("panel", help="打开实时监控面板")
    p.add_argument("--no-open", dest="no_open", action="store_true", help="只打印地址")
    p.set_defaults(fn=cmd_panel)

    return ap


def _spawn(args) -> int:
    r = call("/spawn", {
        "task": args.task, "name": args.name, "cwd": args.cwd,
        "model": args.model, "permission_mode": args.permission_mode,
        "policy": args.policy,
    })
    if not r.get("ok"):
        print(r.get("error"), file=sys.stderr)
        return 1
    print(f"已启动 {r['name']}  session={r['session']}  pid={r['pid']}")
    print(f"日志：{r['log']}")
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    # --session 允许出现在任意位置：先摘出来再解析
    forced = None
    cleaned: list[str] = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--session" and i + 1 < len(argv):
            forced = argv[i + 1]
            i += 2
            continue
        if a.startswith("--session="):
            forced = a.split("=", 1)[1]
            i += 1
            continue
        cleaned.append(a)
        i += 1
    args = build_parser().parse_args(cleaned)
    if forced:
        args.session = forced
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
