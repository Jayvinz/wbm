#!/usr/bin/env python3
"""
a2a —— 把 wbm 的会话编排暴露成标准 A2A v1.0 接口。

为什么要上 A2A
--------------
wbm 原本的 ask/answer 是私有语义。A2A 提供了两个恰好对位的东西：

  TASK_STATE_INPUT_REQUIRED  会话暂停、等待补充输入 —— 就是"卡住要请示"
  Artifact                   裁决结果作为结构化产物返回
  contextId                  天然对应"会话"，同一会话的多轮请示归到一组

于是"任务会话出问题时先问 Manager"不再是我自造的概念，
而是协议里有名字的状态。任何 A2A 客户端都能直接接管。

设计：不新建状态机，用 A2A Task 投影已有的 asks，避免双份真相。
"""
from __future__ import annotations

import json
import time
import uuid

PROTOCOL_VERSION = "1.0"

# A2A v1.0 状态枚举
ST_SUBMITTED = "TASK_STATE_SUBMITTED"
ST_WORKING = "TASK_STATE_WORKING"
ST_INPUT_REQUIRED = "TASK_STATE_INPUT_REQUIRED"
ST_COMPLETED = "TASK_STATE_COMPLETED"
ST_FAILED = "TASK_STATE_FAILED"
ST_CANCELED = "TASK_STATE_CANCELED"
ST_REJECTED = "TASK_STATE_REJECTED"
ST_AUTH_REQUIRED = "TASK_STATE_AUTH_REQUIRED"

DECISION_TO_STATE = {
    "continue": ST_COMPLETED,
    "stop": ST_CANCELED,
    "escalate": ST_AUTH_REQUIRED,
}


def _mid() -> str:
    return f"m_{uuid.uuid4().hex[:12]}"


def _iso(ts: float | None = None) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts or time.time()))


# ------------------------------------------------------------------ Agent Card

def build_agent_card(base_url: str) -> dict:
    """v1.0 的 supportedInterfaces 是数组，可同时声明多个绑定。"""
    return {
        "name": "wbm-session-manager",
        "description": "常驻会话编排器：接管 WorkBuddy 会话，在会话卡住或准备执行不可逆操作时给出裁决。",
        "version": "1.0.0",
        "supportedInterfaces": [
            {
                "url": f"{base_url}/a2a",
                "protocolBinding": "JSONRPC",
                "protocolVersion": PROTOCOL_VERSION,
            },
            {
                "url": f"{base_url}/a2a",
                "protocolBinding": "HTTP+JSON",
                "protocolVersion": PROTOCOL_VERSION,
            },
        ],
        "provider": {"organization": "wbm", "url": base_url},
        "capabilities": {
            "streaming": False,
            "pushNotifications": False,
            "extendedAgentCard": False,
        },
        "defaultInputModes": ["text/plain", "application/json"],
        "defaultOutputModes": ["text/plain", "application/json"],
        "skills": [
            {
                "id": "session_supervision",
                "name": "会话监管裁决",
                "description": "接收受管会话的请示，依据策略裁决 continue / stop / escalate。",
                "tags": ["supervision", "approval", "orchestration"],
                "examples": ['{"question":"要不要删除旧版本目录","level":"high"}'],
                "inputModes": ["application/json"],
                "outputModes": ["application/json"],
            },
            {
                "id": "dispatch_directive",
                "name": "下发指令",
                "description": "向指定受管会话下发指令，投递到其指令队列。",
                "tags": ["dispatch", "control"],
                "examples": ['{"target":"写周报","text":"先停手"}'],
                "inputModes": ["application/json"],
                "outputModes": ["application/json"],
            },
        ],
    }


# ------------------------------------------------------------------ 投影层

def ask_to_task(ask: dict) -> dict:
    """把内部 ask 记录投影成 A2A Task。"""
    status = ask.get("status")
    if status == "pending":
        state = ST_INPUT_REQUIRED
    elif status == "answered":
        state = DECISION_TO_STATE.get(ask.get("decision") or "", ST_COMPLETED)
    else:
        state = ST_FAILED

    status_obj = {
        "state": state,
        "timestamp": _iso(ask.get("answered_at") or ask.get("created_at")),
    }
    if state == ST_INPUT_REQUIRED:
        status_obj["message"] = {
            "messageId": _mid(),
            "taskId": ask["id"],
            "contextId": ask.get("session"),
            "role": "ROLE_AGENT",
            "parts": [{"text": ask.get("question") or ""}],
        }

    task = {
        "id": ask["id"],
        "contextId": ask.get("session"),
        "status": status_obj,
        "history": [],
        "metadata": {
            "sessionName": ask.get("session_name"),
            "level": ask.get("level"),
            "policy": ask.get("policy"),
            "source": ask.get("source") or "cli",
        },
    }

    if state != ST_INPUT_REQUIRED:
        task["history"].append({
            "messageId": _mid(),
            "taskId": ask["id"],
            "contextId": ask.get("session"),
            "role": "ROLE_USER",
            "parts": [{"text": ask.get("question") or ""}],
        })
        task["artifacts"] = [{
            "artifactId": f"art_{ask['id']}",
            "name": "decision",
            "description": "Manager 的裁决结果",
            "parts": [{
                "data": {
                    "decision": ask.get("decision"),
                    "reason": ask.get("reason") or "",
                    "decidedBy": ask.get("answered_by") or "",
                }
            }],
        }]
    return task


def _extract_text(parts) -> str:
    out = []
    for p in parts or []:
        if not isinstance(p, dict):
            continue
        if "text" in p:
            out.append(str(p["text"]))
        elif "data" in p and isinstance(p["data"], dict):
            out.append(str(p["data"].get("question") or json.dumps(p["data"], ensure_ascii=False)))
    return "\n".join(x for x in out if x)


# ------------------------------------------------------------------ JSON-RPC

class A2AError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


ERR_PARSE = -32700
ERR_INVALID_REQUEST = -32600
ERR_METHOD_NOT_FOUND = -32601
ERR_INVALID_PARAMS = -32602
ERR_INTERNAL = -32603
ERR_TASK_NOT_FOUND = -32001
ERR_TASK_NOT_CANCELABLE = -32002
ERR_UNSUPPORTED = -32004


def handle_rpc(payload: dict, store, base_url: str) -> dict:
    """payload 是完整 JSON-RPC 2.0 请求。返回完整 JSON-RPC 响应。"""
    rid = payload.get("id")
    method = payload.get("method") or ""
    params = payload.get("params") or {}

    def ok(result):
        return {"jsonrpc": "2.0", "id": rid, "result": result}

    def err(code, message):
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}

    try:
        if not isinstance(payload, dict) or payload.get("jsonrpc") != "2.0":
            raise A2AError(ERR_INVALID_REQUEST, "需要 JSON-RPC 2.0 请求")

        if method in ("message/send", "tasks/send"):
            return ok(_message_send(params, store))
        if method == "message/stream":
            raise A2AError(ERR_UNSUPPORTED, "本实现未开启 streaming")
        if method in ("tasks/get", "tasks/getById"):
            return ok(_tasks_get(params, store))
        if method == "tasks/cancel":
            return ok(_tasks_cancel(params, store))
        if method == "tasks/list":
            return ok(_tasks_list(params, store))
        if method == "agent/getAuthenticatedExtendedCard":
            return ok(build_agent_card(base_url))
        raise A2AError(ERR_METHOD_NOT_FOUND, f"不支持的方法: {method}")
    except A2AError as exc:
        return err(exc.code, exc.message)
    except Exception as exc:
        return err(ERR_INTERNAL, str(exc))


def _message_send(params: dict, store) -> dict:
    msg = params.get("message") or {}
    parts = msg.get("parts") or []
    text = _extract_text(parts)
    task_id = msg.get("taskId") or params.get("taskId")
    context_id = msg.get("contextId") or params.get("contextId")

    # 情况一：带 taskId 且该任务在等待补充输入 —— 这是"答复"，恢复任务
    if task_id:
        with store.lock:
            ask = store.asks.get(task_id)
            if not ask:
                raise A2AError(ERR_TASK_NOT_FOUND, f"任务不存在: {task_id}")
            if ask["status"] == "pending":
                ask.update(
                    status="answered",
                    decision=_infer_decision(text),
                    reason=text,
                    answered_by="a2a-client",
                    answered_at=time.time(),
                )
                s = store.sessions.get(ask["session"])
                if s:
                    s["state"] = "working"
                store.persist()
                store.ask_cond.notify_all()
            return ask_to_task(ask)

    if not text:
        raise A2AError(ERR_INVALID_PARAMS, "message.parts 里没有可用内容")

    # 情况二：新请示
    question, level, session = _parse_intent(text, context_id)
    import policy as policy_mod

    with store.lock:
        sess = store.sessions.get(session) if session else None
        if sess is None:
            # 未注册的调用方：按受管会话自动登记，便于后续统一查看。
            #
            # 策略必须是 human 而不是 auto：A2A 的语义是"任务挂起，由外部客户端
            # 通过 tasks/get 轮询、用 message/send 带 taskId 答复"。若默认 auto，
            # 规则引擎会立刻放行，message/send 永远返回 COMPLETED，
            # INPUT_REQUIRED 这条 A2A 核心状态在默认路径下不可达。
            sid = session or f"a2a_{uuid.uuid4().hex[:8]}"
            sess = {
                "id": sid, "name": sid, "kind": "worker", "state": "blocked",
                "policy": "human", "cwd": "", "pid": 0,
                "joined_at": time.time(), "last_seen": time.time(),
                "last_action": question[:120], "asks_total": 0, "pending": [],
                "source": "a2a",
            }
            store.sessions[sid] = sess
            session = sid

        ask = {
            "id": f"a_{uuid.uuid4().hex[:10]}",
            "session": session,
            "session_name": sess.get("name"),
            "question": question,
            "options": [],
            "context": "",
            "level": level,
            "policy": sess.get("policy"),
            "source": "a2a",
            "status": "pending",
            "decision": None,
            "reason": None,
            "created_at": time.time(),
            "answered_at": None,
            "answered_by": None,
        }
        store.asks[ask["id"]] = ask
        sess["asks_total"] = sess.get("asks_total", 0) + 1
        sess["state"] = "blocked"
        sess["last_action"] = question[:120]
        store.persist()
        store.ask_cond.notify_all()

        decision, reason, by = policy_mod.decide(sess, ask)
        if decision:
            ask.update(status="answered", decision=decision, reason=reason,
                       answered_by=by, answered_at=time.time())
            sess["state"] = "working"
            store.persist()
        return ask_to_task(ask)


def _parse_intent(text: str, context_id: str | None):
    """允许纯文本，也允许 JSON 结构化提交。"""
    level = "info"
    question = text
    session = context_id
    t = text.strip()
    if t.startswith("{"):
        try:
            obj = json.loads(t)
            question = str(obj.get("question") or text)
            level = str(obj.get("level") or "info")
            session = obj.get("contextId") or obj.get("session") or session
        except Exception:
            pass
    return question, level, session


def _infer_decision(text: str) -> str:
    low = (text or "").lower()
    if any(k in low for k in ("stop", "停止", "终止", "abort", "拒绝", "no")):
        return "stop"
    if any(k in low for k in ("escalate", "升级", "人工")):
        return "escalate"
    return "continue"


def _tasks_get(params: dict, store) -> dict:
    tid = params.get("id") or params.get("taskId")
    with store.lock:
        ask = store.asks.get(tid)
        if not ask:
            raise A2AError(ERR_TASK_NOT_FOUND, f"任务不存在: {tid}")
        return ask_to_task(ask)


def _tasks_cancel(params: dict, store) -> dict:
    tid = params.get("id") or params.get("taskId")
    with store.lock:
        ask = store.asks.get(tid)
        if not ask:
            raise A2AError(ERR_TASK_NOT_FOUND, f"任务不存在: {tid}")
        if ask["status"] != "pending":
            raise A2AError(ERR_TASK_NOT_CANCELABLE, "任务已结束，不可取消")
        ask.update(status="answered", decision="stop", reason="A2A 客户端取消",
                   answered_by="a2a-client", answered_at=time.time())
        s = store.sessions.get(ask["session"])
        if s:
            s["state"] = "idle"
        store.persist()
        store.ask_cond.notify_all()
        return ask_to_task(ask)


def _tasks_list(params: dict, store) -> dict:
    ctx = params.get("contextId")
    with store.lock:
        items = list(store.asks.values())
        if ctx:
            items = [a for a in items if a.get("session") == ctx]
        items.sort(key=lambda a: a.get("created_at", 0), reverse=True)
        limit = int(params.get("pageSize") or 50)
        return {"tasks": [ask_to_task(a) for a in items[:limit]]}


# ------------------------------------------------------------------ 客户端

def card_url(base: str) -> str:
    base = base.rstrip("/")
    return f"{base}/.well-known/agent-card.json"


def rpc(base: str, method: str, params: dict, timeout: float = 30.0) -> dict:
    """最小 A2A 客户端，便于 Manager 反过来调用外部 A2A agent。"""
    import urllib.request

    body = json.dumps(
        {"jsonrpc": "2.0", "id": _mid(), "method": method, "params": params},
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{base.rstrip('/')}/a2a",
        data=body,
        headers={"Content-Type": "application/json", "A2A-Version": PROTOCOL_VERSION},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))
