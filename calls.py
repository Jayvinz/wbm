#!/usr/bin/env python3
"""
calls —— 会话之间的点对点通话通道。

状态机
------
    pending_manager ──forward──> ringing ──accept──> active ──close──> closed
           │                       │                    │
           └──reject/过期─> rejected/expired             └──过期──> closed

消息级确认
----------
每条消息经历 sent -> delivered -> read 三段，和真实通讯软件的语义一致：
  sent       已发出，还在 daemon 队列里
  delivered  已投递到对端收件箱（对端还没取）
  read       对端 poll 取走了
通话结束时仍 delivered 未 read 的消息标成 unread_dropped，便于追责。

旁听（observe）
---------------
Manager 可以挂到任意活跃通话上只读旁听。观察者不能发言，
但会同步收到全部消息——这是审计需要，不是社交需要。
"""
from __future__ import annotations

import time
import uuid

PENDING_MANAGER = "pending_manager"
RINGING = "ringing"
ACTIVE = "active"
CLOSED = "closed"
REJECTED = "rejected"
EXPIRED = "expired"

TERMINAL = {CLOSED, REJECTED, EXPIRED}

MSG_SENT = "sent"
MSG_DELIVERED = "delivered"
MSG_READ = "read"
MSG_DROPPED = "unread_dropped"

DEFAULT_RING_TTL = 120.0
DEFAULT_SESSION_TTL = 3600.0


def _nid(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def find_session(store, key: str | None) -> dict | None:
    if not key:
        return None
    s = store.sessions.get(key)
    if s:
        return s
    for cand in store.sessions.values():
        if cand.get("name") == key:
            return cand
    return None


def _push(store, sid: str, item: dict) -> bool:
    s = store.sessions.get(sid)
    if not s:
        return False
    s.setdefault("pending", []).append(item)
    if item.get("kind") in ("call_request", "call_accepted", "call_closed",
                            "call_message", "call_observe"):
        if s.get("state") == "blocked":
            s["state"] = "working"
    s["last_seen"] = time.time()
    store.cond(sid).notify_all()
    return True


def _sweep(store) -> list[dict]:
    """清理过期通话，返回发生的事件供总线广播。"""
    t = time.time()
    evs = []
    for c in store.calls.values():
        if c["status"] in TERMINAL:
            continue
        if c["status"] in (PENDING_MANAGER, RINGING):
            ttl = c.get("ring_ttl") or DEFAULT_RING_TTL
            if t - c["created_at"] > ttl:
                c["status"] = EXPIRED
                c["ended_at"] = t
                c["end_reason"] = "无人应答，自动挂断"
                _drop_unread(c)
                evs.append({"kind": "call.expired", "call": c["id"]})
        elif c["status"] == ACTIVE:
            if t - c["accepted_at"] > (c.get("session_ttl") or DEFAULT_SESSION_TTL):
                c["status"] = CLOSED
                c["ended_at"] = t
                c["end_reason"] = "超过最长通话时长"
                _drop_unread(c)
                evs.append({"kind": "call.closed", "call": c["id"]})
    if evs:
        store.persist()
    return evs


def _drop_unread(c: dict) -> None:
    for m in c.get("log") or []:
        if m.get("status") == MSG_DELIVERED:
            m["status"] = MSG_DROPPED


def public(c: dict) -> dict:
    log = c.get("log") or []
    unread = sum(1 for m in log if m.get("status") == MSG_DROPPED)
    return {
        "id": c["id"],
        "status": c["status"],
        "requester": c["requester"],
        "requesterName": c.get("requester_name"),
        "target": c["target"],
        "targetName": c.get("target_name"),
        "reason": c.get("reason") or "",
        "channel": c["id"] if c["status"] == ACTIVE else None,
        "createdAt": c["created_at"],
        "acceptedAt": c.get("accepted_at"),
        "endedAt": c.get("ended_at"),
        "endReason": c.get("end_reason"),
        "messages": len(log),
        "unreadDropped": unread,
        "mediatedBy": c.get("mediated_by"),
        "observers": list(c.get("observers") or []),
    }


# ------------------------------------------------------------------ 申请

def apply(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        src = find_session(store, body.get("from"))
        dst = find_session(store, body.get("target"))
        if not src:
            return {"ok": False, "error": f"申请方会话不存在: {body.get('from')}"}
        if not dst:
            return {"ok": False, "error": f"目标会话不存在: {body.get('target')}"}
        if src["id"] == dst["id"]:
            return {"ok": False, "error": "不能与自己通话"}
        if src.get("state") == "left":
            return {"ok": False, "error": "申请方已离开监管，无法发起通话"}
        if dst.get("state") == "left":
            return {"ok": False, "error": "目标会话已离开监管，无法呼叫"}

        for c in store.calls.values():
            if c["status"] in TERMINAL:
                continue
            if {c["requester"], c["target"]} == {src["id"], dst["id"]}:
                return {"ok": True, "already": True, "call": public(c)}

        manage = bool(body.get("manage"))
        t = time.time()
        call = {
            "id": _nid("c"),
            "status": PENDING_MANAGER if manage else RINGING,
            "requester": src["id"],
            "requester_name": src.get("name"),
            "target": dst["id"],
            "target_name": dst.get("name"),
            "reason": (body.get("reason") or "").strip(),
            "created_at": t,
            "accepted_at": None,
            "ended_at": None,
            "end_reason": None,
            "ring_ttl": float(body.get("ttl") or DEFAULT_RING_TTL),
            "session_ttl": float(body.get("session_ttl") or DEFAULT_SESSION_TTL),
            "mediated_by": "manager",
            "observers": [],
            "log": [],
        }
        store.calls[call["id"]] = call
        store.persist()

        if manage:
            for s in store.sessions.values():
                if s.get("kind") == "manager" and s.get("state") != "left":
                    _push(store, s["id"], {
                        "id": _nid("d"), "kind": "call_request",
                        "text": f"{src.get('name')} 申请与 {dst.get('name')} 通话：{call['reason'] or '未说明事由'}",
                        "from": "system", "at": t, "call": call["id"],
                    })
        else:
            _ring(store, call)
        store.persist()
        return {"ok": True, "call": public(call),
                "_event": {"kind": "call.apply", "call": call["id"],
                           "status": call["status"]}}


def _ring(store, call: dict) -> None:
    _push(store, call["target"], {
        "id": _nid("d"), "kind": "call_request",
        "text": f"{call['requester_name']} 请求与你通话：{call['reason'] or '未说明事由'}",
        "from": call["requester_name"], "at": time.time(), "call": call["id"],
    })


def forward(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        if call["status"] != PENDING_MANAGER:
            return {"ok": False, "error": f"当前状态 {call['status']} 不可批准"}
        call["status"] = RINGING
        call["mediated_by"] = body.get("by") or "manager"
        call["created_at"] = time.time()
        _ring(store, call)
        store.persist()
        return {"ok": True, "call": public(call),
                "_event": {"kind": "call.forward", "call": call["id"]}}


# ------------------------------------------------------------------ 接听 / 拒绝 / 挂断

def accept(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        if call["status"] == ACTIVE:
            return {"ok": True, "already": True, "call": public(call)}
        if call["status"] != RINGING:
            return {"ok": False, "error": f"当前状态 {call['status']} 不可接听"}
        by = body.get("by")
        if by and by not in (call["target"], call.get("target_name")):
            return {"ok": False, "error": "只有被叫方可以接听"}

        t = time.time()
        call["status"] = ACTIVE
        call["accepted_at"] = t
        store.persist()

        for sid, other in ((call["requester"], call["target_name"]),
                           (call["target"], call["requester_name"])):
            _push(store, sid, {
                "id": _nid("d"), "kind": "call_accepted",
                "text": f"与 {other} 的通话已建立，channel={call['id']}",
                "from": "system", "at": t, "channel": call["id"],
            })
        store.persist()
        return {"ok": True, "call": public(call),
                "_event": {"kind": "call.accept", "call": call["id"]}}


def reject(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        if call["status"] in TERMINAL:
            return {"ok": True, "already": True, "call": public(call)}
        call["status"] = REJECTED
        call["ended_at"] = time.time()
        call["end_reason"] = body.get("reason") or "对方拒绝"
        _drop_unread(call)
        store.persist()
        _push(store, call["requester"], {
            "id": _nid("d"), "kind": "call_rejected",
            "text": f"{call['target_name']} 拒绝了通话：{call['end_reason']}",
            "from": "system", "at": time.time(), "call": call["id"],
        })
        store.persist()
        return {"ok": True, "call": public(call),
                "_event": {"kind": "call.reject", "call": call["id"]}}


def close(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        if call["status"] in TERMINAL:
            return {"ok": True, "already": True, "call": public(call)}
        by = body.get("by")
        allowed = {call["requester"], call["target"],
                   call.get("requester_name"), call.get("target_name")}
        allowed |= {o.get("id") for o in call.get("observers") or []}
        # operator=true 是控制台/管理端显式越权，不是靠猜某个名字绕过校验
        if by and by not in allowed and not body.get("operator"):
            return {"ok": False, "error": "非通话参与方不能挂断"}
        call["status"] = CLOSED
        call["ended_at"] = time.time()
        call["end_reason"] = body.get("reason") or f"{by or '一方'} 挂断"
        _drop_unread(call)
        store.persist()
        for sid in (call["requester"], call["target"]):
            _push(store, sid, {
                "id": _nid("d"), "kind": "call_closed",
                "text": f"通话已结束：{call['end_reason']}",
                "from": "system", "at": time.time(), "channel": call["id"],
            })
        store.persist()
        return {"ok": True, "call": public(call),
                "_event": {"kind": "call.close", "call": call["id"]}}


# ------------------------------------------------------------------ 对话

def send(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("channel") or body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通道不存在"}
        if call["status"] != ACTIVE:
            return {"ok": False, "error": f"通道已不可用（{call['status']}）"}

        frm = body.get("from")
        if frm in (call["requester"], call.get("requester_name")):
            sender_id, peer_id = call["requester"], call["target"]
            sender_name = call["requester_name"]
        elif frm in (call["target"], call.get("target_name")):
            sender_id, peer_id = call["target"], call["requester"]
            sender_name = call["target_name"]
        else:
            for o in call.get("observers") or []:
                if frm in (o.get("id"), o.get("name")):
                    return {"ok": False, "error": "旁听者不能发言，只能观察"}
            return {"ok": False, "error": "非通话参与方不能发言"}

        text = (body.get("text") or "").strip()
        if not text:
            return {"ok": False, "error": "内容为空"}

        t = time.time()
        mid = _nid("msg")
        msg = {"id": mid, "from": sender_name, "fromId": sender_id,
               "text": text, "at": t, "status": MSG_SENT}
        call.setdefault("log", []).append(msg)

        delivered = _push(store, peer_id, {
            "id": _nid("d"), "kind": "call_message", "msgId": mid,
            "text": text, "from": sender_name, "at": t, "channel": call["id"],
        })
        if delivered:
            msg["status"] = MSG_DELIVERED
            msg["delivered_at"] = time.time()

        for o in call.get("observers") or []:
            _push(store, o["id"], {
                "id": _nid("d"), "kind": "call_observe", "msgId": mid,
                "text": f"[旁听] {sender_name}: {text}",
                "from": sender_name, "at": t, "channel": call["id"],
            })

        store.persist()
        ev = {"kind": "call.message", "call": call["id"], "msgId": mid,
              "from": sender_name, "text": text, "status": msg["status"]}
        return {"ok": True, "channel": call["id"], "delivered_to": peer_id,
                "message": msg, "_event": ev}


def mark_read(store, sid: str, msgs: list[dict]) -> None:
    """会话 poll 取走消息时，把对应 call 消息置为已读。"""
    if not msgs:
        return
    ids = {m.get("msgId") for m in msgs if m.get("msgId")}
    if not ids:
        return
    changed = False
    for c in store.calls.values():
        for m in c.get("log") or []:
            if m.get("id") in ids and m.get("status") in (MSG_SENT, MSG_DELIVERED):
                m["status"] = MSG_READ
                m["read_at"] = time.time()
                changed = True
    if changed:
        store.persist()


# ------------------------------------------------------------------ 旁听

def observe(store, body: dict) -> dict:
    """Manager（或任何有权限者）挂到活跃通话上只读旁听。"""
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        if call["status"] != ACTIVE:
            return {"ok": False, "error": f"只能旁听进行中的通话（当前 {call['status']}）"}
        obs = find_session(store, body.get("session"))
        if not obs:
            return {"ok": False, "error": f"旁听者会话不存在: {body.get('session')}"}
        if obs["id"] in (call["requester"], call["target"]):
            return {"ok": False, "error": "参与方无需旁听"}
        for o in call.get("observers") or []:
            if o["id"] == obs["id"]:
                return {"ok": True, "already": True, "call": public(call)}
        call.setdefault("observers", []).append({
            "id": obs["id"], "name": obs.get("name"), "since": time.time(),
        })
        store.persist()
        return {"ok": True, "call": public(call),
                "_event": {"kind": "call.observe", "call": call["id"],
                           "observer": obs.get("name")}}


def unobserve(store, body: dict) -> dict:
    with store.lock:
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        obs = find_session(store, body.get("session"))
        if not obs:
            return {"ok": False, "error": "旁听者会话不存在"}
        before = len(call.get("observers") or [])
        call["observers"] = [o for o in call.get("observers") or [] if o["id"] != obs["id"]]
        store.persist()
        return {"ok": True, "removed": before - len(call["observers"]),
                "call": public(call),
                "_event": {"kind": "call.unobserve", "call": call["id"],
                           "observer": obs.get("name")}}


# ------------------------------------------------------------------ 查询

def get(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        call = store.calls.get(body.get("call_id") or "")
        if not call:
            return {"ok": False, "error": "通话不存在"}
        out = public(call)
        if body.get("history"):
            out["log"] = call.get("log") or []
        return {"ok": True, "call": out}


def list_calls(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        items = list(store.calls.values())
        who = body.get("session")
        if who:
            items = [c for c in items
                     if who in (c["requester"], c["target"],
                                c.get("requester_name"), c.get("target_name"))]
        if body.get("status"):
            items = [c for c in items if c["status"] == body["status"]]
        items.sort(key=lambda c: c["created_at"], reverse=True)
        limit = int(body.get("limit") or 30)
        return {"ok": True, "calls": [public(c) for c in items[:limit]]}


def inbox(store, body: dict) -> dict:
    with store.lock:
        _sweep(store)
        sid = body.get("session")
        items = [c for c in store.calls.values()
                 if c["status"] == RINGING and c["target"] == sid]
        return {"ok": True, "incoming": [public(c) for c in items]}


ROUTES_SUFFIX = {
    "/call/apply": apply,
    "/call/forward": forward,
    "/call/accept": accept,
    "/call/reject": reject,
    "/call/close": close,
    "/call/send": send,
    "/call/get": get,
    "/call/list": list_calls,
    "/call/inbox": inbox,
    "/call/observe": observe,
    "/call/unobserve": unobserve,
}
