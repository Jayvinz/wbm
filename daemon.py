#!/usr/bin/env python3
"""
wbm daemon —— 常驻的会话编排服务。

设计要点
--------
1. daemon 是唯一常驻主体，其他会话都是它的客户端。
2. 会话无法互相发消息，只能通过 daemon 中转。
3. 会话"加入监管"的唯一实质动作是：每步操作前调用 /ask 阻塞等待裁决。

HTTP + JSON，仅用标准库。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import a2a
import calls as calls_mod
import events as events_mod
import panel as panel_mod
import policy as policy_mod
import timeline as timeline_mod

BUS = events_mod.BUS

HOME = Path(os.environ.get("WBM_HOME") or (Path.home() / ".wbm"))
STATE_FILE = HOME / "state.json"
PORT_FILE = HOME / "port"
LOG_FILE = HOME / "events.log"
PID_FILE = HOME / "daemon.pid"

DEFAULT_ASK_TIMEOUT = 300.0
DEFAULT_POLL_TIMEOUT = 25.0

# 给 spawn 出的子进程用的环境变量白名单。
#
# 为什么是白名单而不是黑名单：daemon 通常由某个 agent 会话里启动，那个 shell
# 被宿主注入了上百个 CODEBUDDY_* / NODE_OPTIONS 变量。其中
# CODEBUDDY_API_KEY_DISABLED=1 会让独立启动的 codebuddy CLI 直接报
# "Authentication required"（假的，实际已登录），NODE_OPTIONS 指向宿主沙箱
# shim 会让它加载不到依赖。这类变量还会随宿主版本增加，黑名单永远漏，
# 所以只保留进程跑起来必需的系统变量，其余一律不带。
CHILD_ENV_WHITELIST = (
    # 可执行文件查找与动态库加载
    "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR",
    # 用户身份与用户级配置目录（codebuddy 的登录态、settings.json 在这里）
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN",
    "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
    # 临时目录与 locale
    "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "SHELL", "OS",
    # 机器信息（部分 CLI 会读）
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
)


def child_env() -> dict:
    """重建一份干净的子进程环境。

    额外透传通过 `WBM_CHILD_ENV_PASSTHROUGH` 显式声明（逗号分隔的变量名）。
    只有写在这里的变量才会被带过去，包括代理设置——需要代理时由调用方自己
    显式声明，不做隐式继承。
    """
    env = {k: os.environ[k] for k in CHILD_ENV_WHITELIST if k in os.environ}
    # WBM_HOME 是 wbm 自己的定位依据，必须带过去，否则 spawn 出的子会话
    # 会去找 ~/.wbm 而不是当前 daemon 的目录，`wbm ask` 直接连不上。
    if os.environ.get("WBM_HOME"):
        env["WBM_HOME"] = os.environ["WBM_HOME"]
    extra = os.environ.get("WBM_CHILD_ENV_PASSTHROUGH", "")
    for key in (x.strip() for x in extra.split(",")):
        if key and key in os.environ:
            env[key] = os.environ[key]
    return env


def now() -> float:
    return time.time()


def log_event(kind: str, payload: dict) -> None:
    try:
        HOME.mkdir(parents=True, exist_ok=True)
        line = json.dumps({"ts": now(), "kind": kind, **payload}, ensure_ascii=False)
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass
    # 同一份事件双写：文件用于事后审计，总线用于实时推送
    try:
        BUS.publish(kind, **payload)
    except Exception:
        pass


class Store:
    """进程内状态 + 原子落盘。所有可变状态都在 self.lock 保护下。"""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.conds: dict[str, threading.Condition] = {}
        self.ask_cond = threading.Condition(self.lock)
        self.sessions: dict[str, dict] = {}
        self.asks: dict[str, dict] = {}
        self.calls: dict[str, dict] = {}
        # 当前 Manager（单一持有）。会话按轮存在，重启后 Manager 大概率已经
        # 不是同一个进程了，所以 load() 里会清空，由新会话重新接管。
        self.manager: dict = {}
        self.load()

    def cond(self, sid: str) -> threading.Condition:
        c = self.conds.get(sid)
        if c is None:
            c = threading.Condition(self.lock)
            self.conds[sid] = c
        return c

    def load(self) -> None:
        if not STATE_FILE.exists():
            return
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return
        self.sessions = data.get("sessions", {}) or {}
        self.asks = data.get("asks", {}) or {}
        self.calls = data.get("calls", {}) or {}
        # Manager 持有权刻意不跨重启继承：daemon 重启后那个会话的进程
        # 很可能已经不在了，继续认为它是 Manager 只会让队列无人处理。
        # epoch 保留下来，用于让旧会话的迟到操作能被识别为过期。
        prev_mgr = data.get("manager") or {}
        self.manager = {"epoch": prev_mgr.get("epoch") or 0, "session": None,
                        "name": None, "since": None, "seen_at": None}
        for s in self.sessions.values():
            # 重启后一律视为离线，避免幽灵活跃
            if s.get("state") not in ("left", "exited"):
                s["state"] = "offline"
        # 重启后仍是 active 的通话一律挂断，通道无法跨进程存活
        for c in self.calls.values():
            if c.get("status") in ("pending_manager", "ringing", "active"):
                c["status"] = "closed"
                c["end_reason"] = c.get("end_reason") or "daemon 重启，通道失效"

    def persist(self) -> None:
        HOME.mkdir(parents=True, exist_ok=True)
        tmp = STATE_FILE.with_suffix(".tmp")
        payload = {"sessions": self.sessions, "asks": self.asks,
                   "calls": self.calls, "manager": self.manager, "saved_at": now()}
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, STATE_FILE)


STORE = Store()


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


# ---------------------------------------------------------------- 会话操作

def op_join(body: dict) -> dict:
    name = (body.get("name") or "").strip()
    sid = (body.get("session") or "").strip() or new_id("s")
    with STORE.lock:
        old = STORE.sessions.get(sid)
        # kind 不进 body 时沿用旧值。这点很关键：Manager 每轮都可能重新 join
        # 一次（比如会话重启后），如果无条件回落成 worker，它会把自己降级，
        # 而 state 里 manager 的持有权还在它身上 —— 变成"名义上是管理者、
        # kind 却是下属"的分裂状态，注入钩子也会跟着判断错。
        kind = body.get("kind") or (old or {}).get("kind") or "worker"
        s = {
            "id": sid,
            "name": name or (old or {}).get("name") or sid,
            "kind": kind,
            "state": "idle",
            "policy": body.get("policy") or (old or {}).get("policy") or "auto",
            "cwd": body.get("cwd") or "",
            "pid": body.get("pid") or 0,
            "joined_at": (old or {}).get("joined_at") or now(),
            "last_seen": now(),
            "last_action": "",
            "asks_total": (old or {}).get("asks_total", 0),
            "pending": (old or {}).get("pending", []),
        }
        STORE.sessions[sid] = s
        STORE.persist()
        STORE.cond(sid).notify_all()
    log_event("join", {"session": sid, "name": s["name"], "kind": kind})
    rules = policy_mod.describe(s["policy"])
    return {"ok": True, "session": sid, "name": s["name"], "policy": s["policy"], "policy_summary": rules}


def op_leave(body: dict) -> dict:
    sid = body.get("session")
    with STORE.lock:
        s = STORE.sessions.get(sid)
        if not s:
            return {"ok": False, "error": "unknown session"}
        s["state"] = "left"
        s["last_seen"] = now()
        STORE.persist()
        STORE.cond(sid).notify_all()
    log_event("leave", {"session": sid})
    return {"ok": True}


def op_manager(body: dict) -> dict:
    """把一个已 join 的会话升级为 Manager。

    设计动机：用户希望"在会话里说一句话就接管"，而不是去终端敲命令。
    升级本身只是把会话标成 kind=manager 并记进 state，真正的接管动作
    由会话自己通过 /pending + /answer 完成。

    epoch 的用途：会话是按轮存在的，用户很可能关掉旧的 Manager 重新开一个。
    旧会话如果还能发 /answer，就会和新 Manager 打架。所以每次升级 epoch+1，
    旧 Manager 带着过期的 epoch 来操作时会拿到 replaced 标志，自己闭嘴。
    """
    sid = (body.get("session") or "").strip()
    if not sid:
        return {"ok": False, "error": "session required"}
    with STORE.lock:
        s = STORE.sessions.get(sid)
        if not s:
            return {"ok": False, "error": "unknown session, join first"}
        if s.get("state") == "left":
            return {"ok": False, "error": "session has left; rejoin first"}

        prev = STORE.manager or {}
        # 已经是 Manager 就只续期，不涨 epoch——否则它自己每轮刷新都会把自己作废
        if prev.get("session") == sid:
            epoch = prev.get("epoch") or 1
        else:
            epoch = (prev.get("epoch") or 0) + 1

        s["kind"] = "manager"
        s["name"] = (body.get("name") or s.get("name") or sid).strip()
        s["state"] = "working"
        s["last_seen"] = now()
        s["last_action"] = "接管为 Manager"
        STORE.manager = {
            "session": sid, "name": s["name"], "epoch": epoch,
            "since": prev.get("since") if prev.get("session") == sid else now(),
            "seen_at": now(),
        }
        STORE.persist()
        pending = [a for a in STORE.asks.values() if a["status"] == "pending"]
        sessions = [x for x in STORE.sessions.values()
                    if x.get("state") not in ("left", "exited")]
        replaced = prev.get("session") if prev.get("session") and prev["session"] != sid else None
        payload = _manager_view(pending, sessions, epoch, sid)
    log_event("manager.takeover", {"session": sid, "epoch": epoch,
                                   "replaced": replaced, "pending": len(pending)})
    return {"ok": True, "epoch": epoch, "replaced": replaced, **payload}


def _manager_view(pending: list, sessions: list, epoch: int, sid: str) -> dict:
    """Manager 需要的全景：待裁决（带建议）、下属状态、通话。"""
    items = []
    for a in sorted(pending, key=lambda x: x.get("created_at") or 0):
        owner = STORE.sessions.get(a.get("session")) or {}
        items.append(policy_mod.summary_for_manager(owner, a))
    return {
        "pending": items,
        "pending_count": len(items),
        "sessions": [
            {"id": x["id"], "name": x.get("name"), "kind": x.get("kind"),
             "state": x.get("state"), "policy": x.get("policy"),
             "last_action": (x.get("last_action") or "")[:100],
             "asks_total": x.get("asks_total", 0)}
            for x in sorted(sessions, key=lambda y: y.get("last_seen", 0), reverse=True)
        ],
        "calls": [calls_mod.public(c) for c in STORE.calls.values()
                  if c["status"] not in calls_mod.TERMINAL],
        "epoch": epoch,
    }


def op_pending(body: dict) -> dict:
    """待裁决队列 + 建议。Manager 每轮取一次，替代人工 inbox。"""
    sid = (body.get("session") or "").strip()
    with STORE.lock:
        cur = STORE.manager or {}
        if cur.get("session") == sid:
            STORE.manager["seen_at"] = now()
            STORE.persist()
        stale = bool(sid and cur.get("session") and cur["session"] != sid
                     and cur.get("epoch"))
        epoch = cur.get("epoch") or 0
        pending = [a for a in STORE.asks.values() if a["status"] == "pending"]
        sessions = [x for x in STORE.sessions.values()
                    if x.get("state") not in ("left", "exited")]
        view = _manager_view(pending, sessions, epoch, sid)
    return {"ok": True, "is_manager": cur.get("session") == sid,
            "stale": stale, **view}


def op_heartbeat(body: dict) -> dict:
    sid = body.get("session")
    with STORE.lock:
        s = STORE.sessions.get(sid)
        if not s:
            return {"ok": False, "error": "unknown session, please join first"}
        s["last_seen"] = now()
        if body.get("state") and s["state"] != "left":
            s["state"] = body["state"]
        if body.get("action"):
            s["last_action"] = body["action"]
        STORE.persist()
    return {"ok": True}


def op_poll(body: dict) -> dict:
    """长轮询：拿到发给本会话的指令。"""
    sid = body.get("session")
    timeout = float(body.get("wait") or DEFAULT_POLL_TIMEOUT)
    timeout = max(0.0, min(timeout, 120.0))
    with STORE.lock:
        s = STORE.sessions.get(sid)
        if not s:
            return {"ok": False, "error": "unknown session, please join first"}
        cond = STORE.cond(sid)
        deadline = now() + timeout
        while not s.get("pending"):
            remain = deadline - now()
            if remain <= 0:
                break
            cond.wait(remain)
            s = STORE.sessions.get(sid) or {}
            if not s or s.get("state") == "left":
                break
        out = s.get("pending", [])
        s["pending"] = []
        s["last_seen"] = now()
        # 不能在 poll 时无脑改成 working：会话可能仍卡在等裁决，
        # 那样会掩盖"有人等你确认"这个事实。
        if s.get("state") not in ("left", "exited"):
            still_pending = any(
                a.get("session") == sid and a.get("status") == "pending"
                for a in STORE.asks.values()
            )
            s["state"] = "blocked" if still_pending else "working"
        # 取走消息即视为已读，回写通话消息状态
        if out:
            calls_mod.mark_read(STORE, sid, out)
        STORE.persist()
    if out:
        # log_event 内部已经 BUS.publish，这里不能再发一次，否则面板收到重复帧
        log_event("poll.deliver", {"session": sid, "count": len(out)})
    return {"ok": True, "directives": out}


def op_direct(body: dict) -> dict:
    """Manager 向某个会话下发指令。"""
    target = body.get("target")
    text = (body.get("text") or "").strip()
    if not target or not text:
        return {"ok": False, "error": "target and text required"}
    with STORE.lock:
        s = STORE.sessions.get(target)
        if not s:
            # 允许按名字下发
            for cand in STORE.sessions.values():
                if cand.get("name") == target:
                    s = cand
                    target = cand["id"]
                    break
        if not s:
            return {"ok": False, "error": f"no such session: {target}"}
        # 给已离开的会话下发指令没有意义，投递了也没人 poll，只会积压
        if s.get("state") in ("left", "exited"):
            return {"ok": False, "error": f"会话 {s.get('name') or target} 已离开监管"}
        item = {
            "id": new_id("d"),
            "text": text,
            "from": body.get("from") or "manager",
            "at": now(),
        }
        s.setdefault("pending", []).append(item)
        STORE.persist()
        STORE.cond(target).notify_all()
    log_event("direct", {"target": target, "text": text[:200]})
    return {"ok": True, "delivered_to": target, "directive": item}


def op_ask(body: dict) -> dict:
    """
    核心端点：会话遇到问题/想停下来时调用，阻塞等待 Manager 裁决。

    policy=auto  -> daemon 内规则引擎立即裁决（真正无人值守）
    policy=agent -> 排队等 Manager 会话调用 /watch + /answer
    policy=human -> 排队等人工 wb answer
    """
    sid = body.get("session")
    question = (body.get("question") or "").strip()
    if not question:
        return {"ok": False, "error": "question required"}
    timeout = float(body.get("timeout") or DEFAULT_ASK_TIMEOUT)
    with STORE.lock:
        s = STORE.sessions.get(sid)
        if not s:
            return {"ok": False, "error": "unknown session, please join first"}
        # 已离开监管的会话不能再请示 —— 否则 leave 形同虚设
        if s.get("state") in ("left", "exited"):
            return {"ok": False,
                    "error": "已离开监管，请先重新 join 后再请示"}
        ask = {
            "id": new_id("a"),
            "session": sid,
            "session_name": s.get("name"),
            "question": question,
            "options": body.get("options") or [],
            "context": body.get("context") or "",
            "level": body.get("level") or "info",
            "status": "pending",
            "decision": None,
            "reason": None,
            "created_at": now(),
            "answered_at": None,
            "answered_by": None,
        }
        STORE.asks[ask["id"]] = ask
        s["asks_total"] = s.get("asks_total", 0) + 1
        s["state"] = "blocked"
        s["last_action"] = question[:120]
        STORE.persist()
        STORE.ask_cond.notify_all()

        decision, reason, by = policy_mod.decide(s, ask)
        if decision:
            ask.update(status="answered", decision=decision, reason=reason,
                       answered_by=by, answered_at=now())
            s["state"] = "working"
            STORE.persist()
            log_event("ask.auto", {"ask": ask["id"], "session": sid,
                                   "decision": decision, "reason": reason})
            return {"ok": True, "ask_id": ask["id"], "decision": decision,
                    "reason": reason, "status": "answered", "by": by}

        deadline = now() + timeout
        cond = STORE.ask_cond
        while ask["status"] == "pending":
            remain = deadline - now()
            if remain <= 0:
                break
            cond.wait(remain)
        if ask["status"] == "answered":
            # 同样不能无条件置 working：等裁决期间会话可能已经 leave。
            # 这里才是"复活"的真正入口——op_answer 里那一处只改一次，
            # 但被唤醒的 ask 线程会紧接着把状态又刷回 working。
            if s.get("state") not in ("left", "exited"):
                s["state"] = "working"
            STORE.persist()
            return {"ok": True, "ask_id": ask["id"], "decision": ask["decision"],
                    "reason": ask["reason"], "status": "answered",
                    "by": ask["answered_by"]}
        ask["status"] = "timeout"
        s["state"] = "blocked"
        STORE.persist()
        log_event("ask.timeout", {"ask": ask["id"], "session": sid})
        return {"ok": True, "ask_id": ask["id"], "decision": None,
                "reason": "manager 未在超时前裁决", "status": "timeout"}


def op_answer(body: dict) -> dict:
    ask_id = body.get("ask_id")
    decision = (body.get("decision") or "").strip()
    if not ask_id or not decision:
        return {"ok": False, "error": "ask_id and decision required"}
    with STORE.lock:
        # 代际校验：带 epoch 的调用方必须与当前 Manager 同代。
        # 用户关掉旧 Manager 重开一个之后，旧会话手里的 epoch 就过期了；
        # 不拦的话两边会对着同一条待裁决互相覆盖，下属看到的结果随机。
        # 不带 epoch 的调用（人工 wbm answer）不校验，人永远有权覆盖。
        req_epoch = body.get("epoch")
        cur = STORE.manager or {}
        if req_epoch is not None and cur.get("epoch") and int(req_epoch) != int(cur["epoch"]):
            return {"ok": False, "error": "stale manager epoch",
                    "current_epoch": cur.get("epoch"),
                    "current_manager": cur.get("session")}
        # 光比 epoch 还不够：任意会话只要抄走当前 epoch 的数字就能裁决。
        # 调用方自报的 session 必须就是当前 Manager 本人。
        caller = (body.get("session") or "").strip()
        if req_epoch is not None and caller and cur.get("session") \
                and caller != cur["session"]:
            return {"ok": False, "error": "not the current manager",
                    "current_epoch": cur.get("epoch"),
                    "current_manager": cur.get("session")}
        ask = STORE.asks.get(ask_id)
        if not ask:
            return {"ok": False, "error": "unknown ask"}
        if ask["status"] == "answered":
            return {"ok": True, "already": True, "decision": ask["decision"]}
        ask.update(status="answered", decision=decision,
                   reason=body.get("reason") or "",
                   answered_by=body.get("by") or "manager",
                   answered_at=now())
        s = STORE.sessions.get(ask["session"])
        if s:
            # 只把"仍在监管中"的会话唤醒回 working。
            #
            # 不能无条件置 working：会话可能已经 leave（甚至 exited），
            # 此时它留下一条未裁决请示，人工事后补裁决会把它"复活"成
            # working，状态视图里就出现一个明明已离开却显示在干活的行。
            if s.get("state") not in ("left", "exited"):
                s["state"] = "working"
        STORE.persist()
        STORE.ask_cond.notify_all()
    log_event("ask.answer", {"ask": ask_id, "decision": decision})
    return {"ok": True}


def op_report(body: dict) -> dict:
    sid = body.get("session")
    with STORE.lock:
        s = STORE.sessions.get(sid)
        if s:
            s["last_seen"] = now()
            s["last_action"] = (body.get("message") or "")[:200]
            STORE.persist()
    log_event("report", {"session": sid, "level": body.get("level") or "info",
                         "message": body.get("message") or ""})
    return {"ok": True}


def op_asks(body: dict) -> dict:
    """列出请示。

    默认只返回 pending——这是 Manager 的"待办清单"。但裁决完就查不到了，
    对账/审计/测试都无法确认某个请示最后怎么处理的，所以支持 body["status"]
    显式指定：pending / answered / all。
    """
    with STORE.lock:
        want = (body.get("status") or "pending").strip()
        if want == "all":
            items = list(STORE.asks.values())
        else:
            items = [a for a in STORE.asks.values() if a["status"] == want]
        if body.get("session"):
            items = [a for a in items if a["session"] == body["session"]]
        if body.get("ask_id"):
            items = [a for a in items if a["id"] == body["ask_id"]]
        items.sort(key=lambda a: a["created_at"])
        return {"ok": True, "asks": items}


def op_status(body: dict) -> dict:
    with STORE.lock:
        sessions = sorted(STORE.sessions.values(), key=lambda s: s.get("last_seen", 0), reverse=True)
        pending = [a for a in STORE.asks.values() if a["status"] == "pending"]
        calls_mod._sweep(STORE)
        live_calls = [calls_mod.public(c) for c in STORE.calls.values()
                      if c["status"] not in calls_mod.TERMINAL]
        return {
            "ok": True,
            "sessions": sessions,
            "pending_asks": pending,
            "calls": live_calls,
            "counts": {
                # sessions 只算在册（非 left/exited）的会话。
                # 离开的会话保留在 store 里供事后查，但不该计入在线数，
                # 否则 status 第一行的"会话 N"会把已离开的一直算进去。
                "sessions": sum(1 for s in sessions
                                if s.get("state") not in ("left", "exited")),
                "active": sum(1 for s in sessions if s.get("state") in ("idle", "working", "blocked")),
                "blocked": sum(1 for s in sessions if s.get("state") == "blocked"),
                "left": sum(1 for s in sessions if s.get("state") == "left"),
                "pending_asks": len(pending),
                "calls": len(live_calls),
            },
        }


def op_spawn(body: dict) -> dict:
    """Manager 启动一个新会话（headless codebuddy 进程）。"""
    task = (body.get("task") or "").strip()
    if not task:
        return {"ok": False, "error": "task required"}
    exe = shutil.which("codebuddy") or shutil.which("cbc")
    if not exe:
        return {"ok": False, "error": "codebuddy CLI not found on PATH"}
    sid = new_id("s")
    name = (body.get("name") or sid).strip()
    cwd = body.get("cwd") or os.getcwd()
    logfile = HOME / f"child_{sid}.log"
    env = child_env()
    env["WBM_SESSION"] = sid
    env["WBM_NAME"] = name
    port = _read_port()
    if port:
        env["WBM_URL"] = f"http://127.0.0.1:{port}"
    cmd = [exe, "-p", task, "--session-id", sid]
    if body.get("model"):
        cmd += ["--model", body["model"]]
    # 权限模式必须显式给，默认值在 headless 下会让子会话什么都干不了。
    #
    # headless（-p）没有终端，任何需要审批的工具调用（Bash/Write…）都会被
    # 直接拒掉，报 "requires approval but permission prompts are not available
    # in non-interactive mode"。而 wbm 的整个设计前提就是"子会话动手前先 ask"，
    # 它连动手都动不了，ask 自然不会发生——表面上会话活着，实际空转。
    #
    # 这里默认 bypassPermissions 是安全的：子会话的每一次工具调用都已经由
    # PreToolUse hook 送到 daemon 裁决，这一层比 CLI 自带的交互式审批更严格，
    # 而且可以被 auto/human 策略和 critical 硬护栏拦住。调用方仍可显式覆盖。
    mode = body.get("permission_mode") or "bypassPermissions"
    cmd += ["--permission-mode", mode]
    # Windows 上如果 CLI 是 .cmd/.bat（npm 全局安装的典型形态），显式交给
    # cmd.exe 执行，不要让 CreateProcess 自己猜。
    if os.name == "nt" and Path(exe).suffix.lower() in (".cmd", ".bat"):
        comspec = env.get("COMSPEC") or os.environ.get("COMSPEC") or r"C:\Windows\System32\cmd.exe"
        cmd = [comspec, "/c", *cmd]
    try:
        HOME.mkdir(parents=True, exist_ok=True)
        fh = logfile.open("w", encoding="utf-8")
        flags = 0
        if os.name == "nt":
            # 只用 CREATE_NO_WINDOW，不能用 DETACHED_PROCESS。
            #
            # npm 在 Windows 上把 codebuddy 装成 codebuddy.CMD（批处理包装器），
            # which() 返回的就是它。批处理必须挂在 console 上才能跑，
            # DETACHED_PROCESS(0x8) 把它和 console 断开后 cmd.exe 会立刻退出、
            # 退出码 0、零输出——表面 spawn 成功，实际子进程什么都没干。
            # CREATE_NEW_PROCESS_GROUP 让子进程不接收 daemon 的 Ctrl+C。
            flags = (getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                     | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000))
        # stdin 必须显式给 DEVNULL：不给的话子进程继承 daemon 的 stdin，
        # 而 daemon 常驻后这个句柄可能已经失效，CLI 读 stdin 时会行为异常。
        proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=fh, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, creationflags=flags)
    except Exception as exc:
        return {"ok": False, "error": f"spawn failed: {exc}"}
    # 文件句柄交给子进程后由 OS 持有，父进程立刻关掉自己这份引用。
    try:
        fh.close()
    except Exception:
        pass
    with STORE.lock:
        STORE.sessions[sid] = {
            "id": sid, "name": name, "kind": "worker", "state": "working",
            "policy": body.get("policy") or "auto", "cwd": cwd, "pid": proc.pid,
            "joined_at": now(), "last_seen": now(), "last_action": "spawned",
            "asks_total": 0, "pending": [], "parent": body.get("from") or "manager",
            "log": str(logfile),
        }
        STORE.persist()
    log_event("spawn", {"session": sid, "name": name, "pid": proc.pid, "task": task[:200]})

    # 立刻做一次早退探测。进程"起来了但马上死了"是最难排查的失败形态：
    # spawn 报成功，子会话却永远停在 spawned。这里把可观测性补上。
    early = _spawn_early_exit(proc, logfile)
    if early:
        # 留一份现场：code=5(ACCESS_DENIED) 且零输出这种事，不看 argv 判不出来
        # 是哪个环节被拒。
        diag = {"argv": cmd, "cwd": cwd,
                "argv0_exists": os.path.exists(cmd[0]),
                "cwd_exists": os.path.isdir(cwd)}
        with STORE.lock:
            sess = STORE.sessions.get(sid)
            if sess is not None:
                sess["state"] = "exited"
                sess["last_action"] = f"exited:{early['code']}"
                sess["exit_reason"] = early["reason"]
                STORE.persist()
        log_event("spawn_failed", {"session": sid, "code": early["code"],
                                   "reason": early["reason"][:300], **diag})
        return {"ok": False, "session": sid, "pid": proc.pid, "log": str(logfile),
                "error": f"子进程启动后立即退出（code={early['code']}）：{early['reason']}",
                "diag": diag}

    return {"ok": True, "session": sid, "name": name, "pid": proc.pid, "log": str(logfile),
            "alive": True}


def _spawn_early_exit(proc: subprocess.Popen, logfile: Path,
                      wait: float = 1.5) -> dict | None:
    """spawn 后短暂等一下，判断子进程是不是一启动就退了。

    返回 None 表示还活着；否则返回 {"code": 退出码, "reason": 日志尾部}。
    退出码 0 + 空日志是最典型的"批处理被 DETACHED 干掉"，要单独说明，
    否则用户只会看到一句毫无信息量的 code=0。
    """
    try:
        code = proc.wait(timeout=wait)
    except subprocess.TimeoutExpired:
        return None
    except Exception:
        return None
    try:
        tail = logfile.read_text(encoding="utf-8", errors="replace").strip()
    except Exception:
        tail = ""
    if code == 0 and not tail:
        reason = ("进程退出码 0 但没有任何输出：通常是 CLI 包装脚本（.cmd/.bat）"
                  "没能正常执行，或 CLI 自身静默退出。检查 PATH 上的 codebuddy "
                  "是否可执行：`codebuddy -p 你好`")
    elif not tail and code in (5, 1920, 0xC0000142 - 2 ** 32):
        # 零输出 + ACCESS_DENIED 的经典组合：daemon 自己没有可用的 console，
        # 于是连 `cmd /c echo` 这种命令都起不来。这不是命令写错了。
        reason = (f"无法创建子进程（code={code}, ACCESS_DENIED）：daemon 运行在没有 "
                  f"console 的受限环境里，禁止它再派生子进程。\n"
                  f"三种解法：\n"
                  f"  1. 用 `wbm run <task>` 让当前终端直接托管会话，不经过 daemon 派生\n"
                  f"  2. 在前台终端里跑 `python daemon.py`（有 console，可正常派生子进程）\n"
                  f"  3. 在真实机器/容器里部署，避开沙箱对后台进程的派生限制")
    else:
        reason = tail[-400:] or "(无输出)"
    return {"code": code, "reason": reason}


ROUTES = {
    "/join": op_join,
    "/leave": op_leave,
    "/heartbeat": op_heartbeat,
    "/poll": op_poll,
    "/direct": op_direct,
    "/ask": op_ask,
    "/answer": op_answer,
    "/report": op_report,
    "/asks": op_asks,
    "/status": op_status,
    "/spawn": op_spawn,
    "/manager": op_manager,
    "/pending": op_pending,
}


def _calls_wrap(fn):
    """通话路由：注入 STORE，并把返回里的 _event 转发到总线。"""
    def inner(body: dict) -> dict:
        r = fn(STORE, body)
        ev = r.pop("_event", None) if isinstance(r, dict) else None
        if ev:
            kind = ev.pop("kind", "call")
            BUS.publish(kind, **ev)
        return r
    return inner


# 通话通道：需要注入 STORE，单独包一层
for _path, _fn in calls_mod.ROUTES_SUFFIX.items():
    ROUTES[_path] = _calls_wrap(_fn)


def op_export(body: dict) -> dict:
    """导出通话时间线。fmt = md / html / json；write=true 时落盘并返回路径。"""
    with STORE.lock:
        calls_mod._sweep(STORE)
        call = STORE.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        tl = timeline_mod.build(call)
    fmt = (body.get("fmt") or "md").lower()
    if fmt not in timeline_mod.DUMPS:
        return {"ok": False, "error": f"不支持的格式: {fmt}"}
    content = timeline_mod.DUMPS[fmt](tl)
    if not body.get("write"):
        return {"ok": True, "fmt": fmt, "content": content, "timeline": tl}
    outdir = Path(body.get("outdir") or (HOME / "exports"))
    outdir.mkdir(parents=True, exist_ok=True)
    ext = {"md": "md", "html": "html", "json": "json"}[fmt]
    path = outdir / f"call_{call['id']}.{ext}"
    path.write_text(content, encoding="utf-8")
    log_event("export", {"call": call["id"], "fmt": fmt, "path": str(path)})
    return {"ok": True, "fmt": fmt, "path": str(path), "bytes": len(content.encode("utf-8")),
            "timeline": tl}


def op_events(body: dict) -> dict:
    """取最近事件，供面板首屏填充和断线重连补偿。"""
    since = int(body.get("since") or 0)
    evs = BUS.since(since) if since else BUS.tail(int(body.get("limit") or 200))
    return {"ok": True, "events": evs, "cursor": evs[-1]["seq"] if evs else since}


ROUTES["/export"] = op_export
ROUTES["/events"] = op_events


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "wbm/0.1"

    def log_message(self, fmt, *args):  # 静音
        pass

    def _send(self, code: int, obj: dict) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except Exception:
            pass

    def _send_text(self, code: int, text: str, ctype: str = "text/plain; charset=utf-8",
                   extra: dict | None = None) -> None:
        raw = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(raw)
        except Exception:
            pass

    def _stream(self, since: int) -> None:
        """SSE 长连接。每个订阅者一个生成器，daemon 线程不阻塞主服务。"""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        try:
            self.wfile.write(b"retry: 2000\n\n")
            self.wfile.flush()
        except Exception:
            return
        try:
            for ev in BUS.stream(since):
                self.wfile.write(events_mod.sse_format(ev))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(parsed.query).items()}

        if parsed.path == "/ping":
            return self._send(200, {"ok": True, "pid": os.getpid()})
        if parsed.path in ("/.well-known/agent-card.json", "/.well-known/agent.json"):
            base = f"http://{self.headers.get('Host') or '127.0.0.1'}"
            return self._send(200, a2a.build_agent_card(base))
        if parsed.path in ("/", "/panel"):
            return self._send_text(200, panel_mod.PANEL_HTML, "text/html; charset=utf-8")
        if parsed.path == "/stream":
            since = int(self.headers.get("Last-Event-ID") or q.get("since") or 0)
            return self._stream(since)
        if parsed.path.startswith("/export/"):
            cid = parsed.path.rsplit("/", 1)[-1]
            r = op_export({"call_id": cid, "fmt": q.get("fmt") or "html"})
            if not r.get("ok"):
                return self._send_text(404, r.get("error") or "not found")
            ctype = {"html": "text/html; charset=utf-8",
                     "md": "text/markdown; charset=utf-8",
                     "json": "application/json; charset=utf-8"}[r["fmt"]]
            ext = r["fmt"]
            return self._send_text(200, r["content"], ctype,
                                   {"Content-Disposition":
                                    f'inline; filename="call_{cid}.{ext}"'})
        if parsed.path.startswith("/events/stream"):
            return self._stream(int(q.get("since") or 0))

        fn = ROUTES.get(parsed.path)
        if not fn:
            return self._send(404, {"ok": False, "error": "not found"})
        try:
            self._send(200, fn(q))
        except Exception as exc:
            traceback.print_exc()
            self._send(500, {"ok": False, "error": str(exc)})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"

        if parsed.path == "/a2a":
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
            except Exception:
                return self._send(200, {"jsonrpc": "2.0", "id": None,
                                        "error": {"code": a2a.ERR_PARSE,
                                                  "message": "invalid json"}})
            base = f"http://{self.headers.get('Host') or '127.0.0.1'}"
            if isinstance(payload, list):
                return self._send(200, [a2a.handle_rpc(p, STORE, base) for p in payload])
            return self._send(200, a2a.handle_rpc(payload, STORE, base))

        fn = ROUTES.get(parsed.path)
        if not fn:
            return self._send(404, {"ok": False, "error": "not found"})
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            return self._send(400, {"ok": False, "error": "invalid json"})
        try:
            self._send(200, fn(body))
        except Exception as exc:
            traceback.print_exc()
            self._send(500, {"ok": False, "error": str(exc)})


def _read_port() -> int | None:
    try:
        return int(PORT_FILE.read_text(encoding="utf-8").strip())
    except Exception:
        return None


def serve(host: str = "127.0.0.1", port: int = 0) -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    actual = httpd.server_address[1]
    PORT_FILE.write_text(str(actual), encoding="utf-8")
    PID_FILE.write_text(str(os.getpid()), encoding="utf-8")
    log_event("daemon.start", {"port": actual, "pid": os.getpid()})
    print(f"wbm daemon listening on http://{host}:{actual}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        log_event("daemon.stop", {"port": actual})
        try:
            PORT_FILE.unlink(missing_ok=True)
            PID_FILE.unlink(missing_ok=True)
        except Exception:
            pass


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="wbm 常驻编排守护进程")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=0)
    a = ap.parse_args()
    serve(a.host, a.port)
