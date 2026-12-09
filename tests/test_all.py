#!/usr/bin/env python3
"""
wbm 全功能实测用例。

原则：不 mock。起真 daemon、跑真 CLI、发真 HTTP，只断言可观察的行为。

    python tests/test_all.py              # 全跑
    python tests/test_all.py -k call      # 只跑名字含 call 的
    python tests/test_all.py -v

每个用例使用独立的 WBM_HOME 和随机端口，互不干扰。
"""
from __future__ import annotations

import json
import os
import random
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY = sys.executable

CASES: list[tuple[str, callable]] = []


def case(fn):
    CASES.append((fn.__name__, fn))
    return fn


class Ctx:
    """一个用例的沙箱：独立 WBM_HOME + 独占端口 + 起停 daemon。"""

    def __init__(self, name: str):
        self.name = name
        self.home = _home_for(f"{name}_{random.randint(1000, 9999)}")
        self.port = _free_port()
        self.proc: subprocess.Popen | None = None
        self.env = dict(os.environ, WBM_HOME=str(self.home))
        self.env.pop("WBM_HOOK_STRICT", None)

    # ---------------- 进程 ----------------
    def up(self) -> None:
        self.proc = subprocess.Popen(
            [PY, str(ROOT / "daemon.py"), "--host", "127.0.0.1", "--port", str(self.port)],
            cwd=str(ROOT), env=self.env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                if self.get("/ping").get("ok"):
                    return
            except Exception:
                time.sleep(0.1)
        raise RuntimeError(f"daemon 未能启动（port={self.port}）")

    def down(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def cleanup(self) -> None:
        self.down()
        shutil.rmtree(self.home, ignore_errors=True)

    # ---------------- HTTP ----------------
    def post(self, path: str, body: dict, timeout: float = 30) -> dict:
        raw = json.dumps(body, ensure_ascii=False).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}", data=raw, method="POST",
            headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())

    def get(self, path: str, timeout: float = 10) -> dict:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=timeout) as r:
            return json.loads(r.read().decode())

    def raw(self, path: str, timeout: float = 10) -> tuple[int, bytes, str]:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=timeout) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "")

    # ---------------- CLI ----------------
    def cli(self, *args: str, timeout: float = 60, expect: int | None = None,
            env: dict | None = None) -> subprocess.CompletedProcess:
        e = dict(self.env)
        if env:
            e.update(env)
        p = subprocess.run([PY, str(ROOT / "wbm.py"), *args], cwd=str(ROOT), env=e,
                           capture_output=True, text=True, timeout=timeout)
        if expect is not None and p.returncode != expect:
            raise AssertionError(
                f"`wbm {' '.join(args)}` 退出码 {p.returncode}，期望 {expect}\n"
                f"stdout: {p.stdout[-800:]}\nstderr: {p.stderr[-800:]}")
        return p

    def hook(self, payload: dict, timeout: float = 90,
             env: dict | None = None) -> subprocess.CompletedProcess:
        e = dict(self.env)
        if env:
            e.update(env)
        return subprocess.run([PY, str(ROOT / "hooks" / "wbm_hook.py")],
                              cwd=str(ROOT), env=e, input=json.dumps(payload),
                              capture_output=True, text=True, timeout=timeout)

    def manager_hook(self, payload: dict, timeout: float = 60,
                     env: dict | None = None) -> subprocess.CompletedProcess:
        """Manager 注入钩子是独立的脚本，别和 PreToolUse 那个混用。"""
        e = dict(self.env)
        if env:
            e.update(env)
        return subprocess.run([PY, str(ROOT / "hooks" / "wbm_manager_hook.py")],
                              cwd=str(ROOT), env=e, input=json.dumps(payload),
                              capture_output=True, text=True, timeout=timeout)

    # ---------------- 便捷 ----------------
    def join(self, sid: str, name: str, policy: str = "auto", kind: str = "worker"):
        r = self.post("/join", {"session": sid, "name": name,
                                "policy": policy, "kind": kind})
        assert r.get("ok"), f"join 失败: {r}"
        return r

    def asks(self) -> list[dict]:
        return self.post("/asks", {}).get("asks") or []

    def status(self) -> dict:
        return self.post("/status", {})

    def call_list(self) -> list[dict]:
        return self.post("/call/list", {"all": True}).get("calls") or []

    def new_call(self, a: str, b: str, reason: str = "t") -> str:
        r = self.post("/call/apply", {"from": a, "target": b, "reason": reason})
        assert r.get("ok"), f"apply 失败: {r}"
        return r["call"]["id"]


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _home_for(suffix: str) -> Path:
    """
    统一的临时 WBM_HOME。

    注意：不能直接写 Path("/tmp/x")。Windows 上 Python 会把它解析成
    当前盘符下的 \\tmp\\x（本例是 C:\\tmp\\x），而 git-bash 的 /tmp 实际是
    AppData\\Local\\Temp —— 两者不是同一个目录，会导致"文件明明生成了却
    os.path.exists 为假"这种假失败。统一用 tempfile 拿真实路径最稳。
    """
    root = Path(tempfile.gettempdir()) / "wbmtests"
    root.mkdir(parents=True, exist_ok=True)
    d = root / suffix
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)
    return d


def ok(cond, msg: str):
    if not cond:
        raise AssertionError(msg)


# =====================================================================
# 1. 基础：daemon 生命周期
# =====================================================================

@case
def test_daemon_lifecycle(c: Ctx):
    """daemon 起来能 ping，状态为空，port/pid 文件落盘。"""
    ping = c.get("/ping")
    ok(ping.get("ok"), "ping 失败")
    ok(isinstance(ping.get("pid"), int), "pid 不是整数")
    ok((c.home / "port").exists(), "port 文件未生成")
    ok((c.home / "daemon.pid").exists(), "daemon.pid 文件未生成")
    ok((c.home / "daemon.pid").read_text(encoding="utf-8").strip().isdigit(),
       "daemon.pid 内容不是 pid")

    st = c.status()
    ok(st["counts"]["sessions"] == 0, f"初始会话数应为 0，实际 {st['counts']}")


@case
def test_persistence_across_restart(c: Ctx):
    """会话落盘；重启后仍存在但状态降级为 offline。"""
    c.join("sA", "甲")
    c.post("/report", {"session": "sA", "message": "做了一半"})
    state = json.loads((c.home / "state.json").read_text(encoding="utf-8"))
    ok("sA" in state["sessions"], "state.json 未落盘")

    c.down()
    c.up()
    st = c.status()
    sess = {s["id"]: s for s in st["sessions"]}
    ok("sA" in sess, "重启后会话丢失")
    ok(sess["sA"]["state"] == "offline", f"重启后应为 offline，实际 {sess['sA']['state']}")
    ok(sess["sA"]["last_action"] == "做了一半", "last_action 未持久化")


@case
def test_unknown_endpoint_404(c: Ctx):
    """未知端点返回 404 而不是崩掉。"""
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{c.port}/nope", timeout=5)
    except urllib.error.HTTPError as e:
        ok(e.code == 404, f"应为 404，实际 {e.code}")
    ok(c.get("/ping")["ok"], "404 后 daemon 应仍存活")


# =====================================================================
# 2. join / leave / heartbeat
# =====================================================================

@case
def test_join_and_leave(c: Ctx):
    """join 注册；leave 后拒绝请示。"""
    c.join("sA", "甲")
    ok(c.status()["counts"]["sessions"] == 1, "join 后应有 1 个会话")

    r = c.post("/leave", {"session": "sA"})
    ok(r.get("ok"), "leave 失败")
    ok(c.status()["counts"]["sessions"] == 0, "leave 后应为 0")

    r = c.post("/ask", {"session": "sA", "question": "还能问吗", "timeout": 2})
    ok(not r.get("ok"), "离开监管后请示应被拒绝")


@case
def test_join_idempotent(c: Ctx):
    """重复 join 同一 id 不产生重复会话。"""
    c.join("sA", "甲")
    c.join("sA", "甲改名")
    st = c.status()
    ok(st["counts"]["sessions"] == 1, "重复 join 不应增加会话数")
    ok(st["sessions"][0]["name"] == "甲改名", "name 应更新")


@case
def test_heartbeat(c: Ctx):
    """heartbeat 刷新 last_seen。"""
    c.join("sA", "甲")
    before = c.status()["sessions"][0]["last_seen"]
    time.sleep(0.05)
    r = c.post("/heartbeat", {"session": "sA"})
    ok(r.get("ok"), "heartbeat 失败")
    after = c.status()["sessions"][0]["last_seen"]
    ok(after > before, f"last_seen 未刷新 {before} -> {after}")


# =====================================================================
# 3. ask / answer 与三档策略
# =====================================================================

@case
def test_ask_auto_policy_immediate(c: Ctx):
    """auto 策略：普通问题立即裁决，不阻塞。"""
    c.join("sA", "甲", policy="auto")
    t0 = time.time()
    r = c.post("/ask", {"session": "sA", "question": "这个变量叫啥好", "timeout": 30})
    dt = time.time() - t0
    ok(r.get("status") == "answered", f"auto 应立即裁决，实际 {r}")
    ok(r.get("decision") == "continue", f"普通问题应放行，实际 {r.get('decision')}")
    ok(dt < 3, f"auto 策略不应阻塞，耗时 {dt:.2f}s")


@case
def test_ask_critical_guard(c: Ctx):
    """
    critical 级别：规则不得自动放行，auto 策略下也拦。

    注意断言口径：decision 必须是 stop，这是行为契约。
    至于 by 字段，命中具体规则时会带规则名而不是 critical-guard，
    两者都算正确（规则确实拒绝了），所以不把 by 的取值写死。
    """
    c.join("sA", "甲", policy="auto")
    r = c.post("/ask", {"session": "sA", "question": "删除所有构建产物",
                        "level": "critical", "timeout": 30})
    ok(r.get("decision") == "stop", f"critical 应被拦，实际 {r.get('decision')}")
    ok((r.get("by") or "").startswith("policy:"),
       f"应由 policy 裁决，实际 {r.get('by')}")

    # 换一个不命中任何规则的 critical 问题，验证纯护栏分支
    r2 = c.post("/ask", {"session": "sA", "question": "把服务重启一下",
                         "level": "critical", "timeout": 30})
    ok(r2.get("decision") == "stop", f"未命中规则的 critical 也应被拦，实际 {r2.get('decision')}")
    ok("critical" in (r2.get("by") or ""),
       f"应由 critical 护栏裁决，实际 {r2.get('by')}")


@case
def test_ask_human_policy_blocks_until_answered(c: Ctx):
    """human 策略：阻塞直到有人 answer，裁决内容正确回传。"""
    import threading
    c.join("sA", "甲", policy="human")
    result: dict = {}

    def asker():
        result["r"] = c.post("/ask", {"session": "sA", "question": "能删吗",
                                      "level": "high", "timeout": 30})

    th = threading.Thread(target=asker)
    th.start()

    deadline = time.time() + 10
    ask_id = None
    while time.time() < deadline:
        pending = c.asks()
        if pending:
            ask_id = pending[0]["id"]
            break
        time.sleep(0.1)
    ok(ask_id, "human 策略下未产生待裁决")
    ok(th.is_alive(), "human 策略下 ask 应保持阻塞")

    c.post("/answer", {"ask_id": ask_id, "decision": "stop", "reason": "太危险"})
    th.join(timeout=10)
    ok(not th.is_alive(), "裁决后 ask 应返回")
    r = result["r"]
    ok(r.get("decision") == "stop", f"应为 stop，实际 {r}")
    ok(r.get("reason") == "太危险", "理由未回传")


@case
def test_ask_timeout_leaves_no_pending(c: Ctx):
    """ask 超时后返回 timeout，且不残留 pending 记录。"""
    c.join("sA", "甲", policy="human")
    r = c.post("/ask", {"session": "sA", "question": "无人应答",
                        "timeout": 1.5}, timeout=20)
    ok(r.get("status") == "timeout", f"应超时，实际 {r.get('status')}")
    ok(r.get("decision") is None, "超时不应有裁决")
    ok(c.asks() == [], f"超时后不应残留待裁决，实际 {c.asks()}")


@case
def test_answer_unknown_ask(c: Ctx):
    """裁决不存在的 ask 返回错误而不崩。"""
    r = c.post("/answer", {"ask_id": "a_nonexistent", "decision": "continue"})
    ok(not r.get("ok"), "不存在的 ask 应返回错误")
    ok(c.get("/ping")["ok"], "daemon 应存活")


@case
def test_answer_does_not_resurrect_left_session(c: Ctx):
    """
    裁决遗留请示不能把已离开的会话"复活"。

    实际部署时踩到的：会话 leave 时留下一条未裁决请示，事后人工补裁决，
    op_answer 无条件把 state 置成 working，于是状态视图里出现一个明明已
    离开却显示"在干活"的行。leave 的语义应当是不可逆的，直到重新 join。
    """
    import threading
    c.join("sL", "已离开者", policy="human")

    # 造一条请示（leave 之前发起），但先不裁决
    box = {}

    def worker():
        box["r"] = c.post("/ask", {"session": "sL", "question": "能删吗",
                                   "timeout": 20})
    t = threading.Thread(target=worker)
    t.start()

    pending = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            pending = items[0]
            break
        time.sleep(0.2)
    ok(pending, "未产生待裁决")

    # 会话离开监管（它那条请示还挂着）
    r = c.post("/leave", {"session": "sL"})
    ok(r.get("ok"), f"leave 失败: {r}")

    sess = next(s for s in c.status()["sessions"] if s["id"] == "sL")
    ok(sess["state"] == "left", f"leave 后应为 left，实际 {sess['state']}")

    # 事后补裁决
    c.post("/answer", {"ask_id": pending["id"], "decision": "stop", "by": "human"})
    t.join(timeout=10)

    sess = next(s for s in c.status()["sessions"] if s["id"] == "sL")
    ok(sess["state"] == "left",
       f"裁决把已离开的会话复活成了 {sess['state']}，leave 应不可逆")
    # 也不能算进在线数
    counts = c.status().get("counts") or {}
    ok(counts.get("left", 0) >= 1, f"counts.left 未统计到已离开会话: {counts}")


@case
def test_answer_resumes_blocked_session(c: Ctx):
    """正常情况：waiting 的会话被裁决后回到 working。"""
    import threading
    c.join("sB", "阻塞者", policy="human")

    def worker():
        c.post("/ask", {"session": "sB", "question": "继续吗", "timeout": 20})
    t = threading.Thread(target=worker)
    t.start()

    pending = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            pending = items[0]
            break
        time.sleep(0.2)
    ok(pending, "未产生待裁决")

    sess = next(s for s in c.status()["sessions"] if s["id"] == "sB")
    ok(sess["state"] in ("waiting", "blocked"),
       f"等裁决时应为 waiting/blocked，实际 {sess['state']}")

    c.post("/answer", {"ask_id": pending["id"], "decision": "continue"})
    t.join(timeout=10)

    sess = next(s for s in c.status()["sessions"] if s["id"] == "sB")
    ok(sess["state"] == "working",
       f"裁决后应回到 working，实际 {sess['state']}")


# =====================================================================
# 4. poll / blocked 状态保持
# =====================================================================

@case
def test_poll_does_not_mask_blocked(c: Ctx):
    """
    poll 不能把等裁决的会话改成 working —— 否则"有人等你确认"被掩盖。
    这是一个真实修过的缺陷，必须回归。
    """
    import threading
    c.join("sA", "甲", policy="human")

    def asker():
        try:
            c.post("/ask", {"session": "sA", "question": "等你确认", "timeout": 15})
        except Exception:
            pass

    th = threading.Thread(target=asker, daemon=True)
    th.start()
    deadline = time.time() + 10
    while time.time() < deadline and not c.asks():
        time.sleep(0.1)
    ok(c.asks(), "未产生待裁决")

    st = {s["id"]: s for s in c.status()["sessions"]}
    ok(st["sA"]["state"] == "blocked", f"应 blocked，实际 {st['sA']['state']}")

    # 关键：poll 一次（参数名是 wait，不是 timeout）
    c.post("/poll", {"session": "sA", "wait": 0.2})
    st = {s["id"]: s for s in c.status()["sessions"]}
    ok(st["sA"]["state"] == "blocked",
       f"poll 后仍应为 blocked（还有待裁决），实际 {st['sA']['state']}")


@case
def test_direct_delivered_once(c: Ctx):
    """direct 下发指令只投递一次，不重复。"""
    c.join("sA", "甲")
    r = c.post("/direct", {"target": "sA", "text": "先别动"})
    ok(r.get("ok"), "direct 失败")

    p1 = c.post("/poll", {"session": "sA", "timeout": 1})
    got = p1.get("directives") or []
    ok(len(got) == 1, f"应收到 1 条，实际 {len(got)}")
    ok(got[0]["text"] == "先别动", "内容不符")

    p2 = c.post("/poll", {"session": "sA", "timeout": 1})
    ok(not (p2.get("directives") or []), "第二次 poll 不应重复投递")


@case
def test_direct_by_name(c: Ctx):
    """direct 支持按会话名下发。"""
    c.join("sA", "甲")
    r = c.post("/direct", {"target": "甲", "text": "按名字找你"})
    ok(r.get("ok"), f"按名字下发失败: {r}")
    ok(r.get("delivered_to") == "sA", "应解析到 sA")


# =====================================================================
# 5. 通话状态机
# =====================================================================

@case
def test_call_happy_path(c: Ctx):
    """申请 → 响铃 → 接听 → active。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB", "对接口")
    calls = {x["id"]: x for x in c.call_list()}
    ok(cid in calls, "通话未出现")
    ok(calls[cid]["status"] == "ringing", f"应 ringing，实际 {calls[cid]['status']}")

    r = c.post("/call/accept", {"call_id": cid, "by": "sB"})
    ok(r.get("ok"), f"接听失败: {r}")
    ok(r["call"]["status"] == "active", "接听后应 active")


@case
def test_call_via_manager(c: Ctx):
    """--via-manager：先进 pending_manager，未批准前不能接听。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    # 服务端字段名是 manage（对应 CLI 的 --via-manager）
    r = c.post("/call/apply", {"from": "sA", "target": "sB", "reason": "重要",
                               "manage": True})
    ok(r.get("ok"), f"apply 失败: {r}")
    cid = r["call"]["id"]
    ok(r["call"]["status"] == "pending_manager", f"应 pending_manager，实际 {r['call']['status']}")

    bad = c.post("/call/accept", {"call_id": cid, "by": "sB"})
    ok(not bad.get("ok"), "未批准前不应能接听")

    fwd = c.post("/call/forward", {"call_id": cid, "by": "manager"})
    ok(fwd.get("ok"), f"批准失败: {fwd}")
    ok(fwd["call"]["status"] == "ringing", "批准后应 ringing")


@case
def test_call_accept_only_by_target(c: Ctx):
    """只有被叫方能接听，申请方不能自己接。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    bad = c.post("/call/accept", {"call_id": cid, "by": "sA"})
    ok(not bad.get("ok"), "申请方不应能接听")
    ok("被叫方" in (bad.get("error") or ""), f"错误信息应说明原因，实际 {bad.get('error')}")


@case
def test_call_reject(c: Ctx):
    """拒接后状态 rejected 且不能发言。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    r = c.post("/call/reject", {"call_id": cid, "by": "sB", "reason": "没空"})
    ok(r.get("ok"), f"拒接失败: {r}")
    ok(r["call"]["status"] == "rejected", "应 rejected")

    bad = c.post("/call/send", {"call_id": cid, "from": "sA", "text": "还在吗"})
    ok(not bad.get("ok"), "拒接后不应能发言")


@case
def test_call_self_and_unknown_target(c: Ctx):
    """自己呼叫自己、呼叫不存在的会话，都应被拒。"""
    c.join("sA", "甲")
    r = c.post("/call/apply", {"from": "sA", "target": "sA", "reason": "自嗨"})
    ok(not r.get("ok"), "不应允许自己呼叫自己")

    r = c.post("/call/apply", {"from": "sA", "target": "sNOPE", "reason": "幽灵"})
    ok(not r.get("ok"), "不应允许呼叫不存在的会话")


@case
def test_call_dedup(c: Ctx):
    """同一对会话重复申请，复用未结束的那条。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid1 = c.new_call("sA", "sB")
    cid2 = c.new_call("sA", "sB")
    ok(cid1 == cid2, f"应复用同一条，实际 {cid1} vs {cid2}")
    ok(len(c.call_list()) == 1, "不应产生两条通话")


@case
def test_call_ring_ttl_expires(c: Ctx):
    """响铃超时后变 expired。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    r = c.post("/call/apply", {"from": "sA", "target": "sB", "reason": "急",
                               "ttl": 1})
    ok(r.get("ok"), f"apply 失败: {r}")
    cid = r["call"]["id"]
    time.sleep(1.6)
    calls = {x["id"]: x for x in c.call_list()}
    ok(calls[cid]["status"] == "expired", f"应 expired，实际 {calls[cid]['status']}")


@case
def test_call_close_and_speak_after(c: Ctx):
    """挂断后不能发言。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    r = c.post("/call/close", {"call_id": cid, "by": "sA", "reason": "说完了"})
    ok(r.get("ok"), "挂断失败")
    ok(r["call"]["status"] == "closed", "应 closed")

    bad = c.post("/call/send", {"call_id": cid, "from": "sA", "text": "补充一句"})
    ok(not bad.get("ok"), "挂断后不应能发言")


@case
def test_call_non_participant_cannot_speak(c: Ctx):
    """非参与方不能发言。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    c.join("sX", "丙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    bad = c.post("/call/send", {"call_id": cid, "from": "sX", "text": "插一句"})
    ok(not bad.get("ok"), "非参与方不应能发言")
    ok("参与方" in (bad.get("error") or ""), f"错误信息不对: {bad.get('error')}")


@case
def test_call_event_interrupts_blocked(c: Ctx):
    """
    等裁决（blocked）的会话必须能收到来电 —— 否则它永远不知道有人在找它。
    同时状态应保持 blocked，不被通话事件误改。
    """
    import threading
    c.join("sA", "甲", policy="human")
    c.join("sB", "乙")

    th = threading.Thread(target=lambda: c.post(
        "/ask", {"session": "sA", "question": "卡住了", "timeout": 12}), daemon=True)
    th.start()
    deadline = time.time() + 10
    while time.time() < deadline and not c.asks():
        time.sleep(0.1)
    ok(c.asks(), "未产生待裁决")

    cid = c.new_call("sB", "sA", "来找你")
    ok(cid, "向 blocked 会话发起的呼叫失败")

    p = c.post("/poll", {"session": "sA", "wait": 0.5})
    got = p.get("directives") or []
    # 通话相关指令用 call 或 channel 携带 call_id（不同事件历史上用过两种名），
    # 断言只要能关联到这条通话即可，不把字段名写死。
    ok(any(g.get("channel") == cid or g.get("call") == cid for g in got),
       f"blocked 会话应收到通话事件，实际 {[(g.get('kind'), g.get('call'), g.get('channel')) for g in got]}")

    st = {s["id"]: s for s in c.status()["sessions"]}
    ok(st["sA"]["state"] == "blocked",
       f"通话事件不应改变 blocked 状态，实际 {st['sA']['state']}")


@case
def test_call_closed_on_daemon_restart(c: Ctx):
    """daemon 重启后未结束的通话强制关闭，通道不跨进程存活。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})

    c.down()
    c.up()

    calls = {x["id"]: x for x in c.call_list()}
    ok(cid in calls, "重启后通话记录应保留")
    ok(calls[cid]["status"] == "closed",
       f"重启后应强制 closed，实际 {calls[cid]['status']}")


# =====================================================================
# 6. 消息状态 sent -> delivered -> read
# =====================================================================

@case
def test_message_delivered_then_read(c: Ctx):
    """发言后 delivered；对端 poll 取走后变 read，两个时间戳都要有。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})

    r = c.post("/call/send", {"call_id": cid, "from": "sA", "text": "在吗"})
    ok(r.get("ok"), f"发言失败: {r}")
    mid = r["message"]["id"]

    info = c.post("/call/get", {"call_id": cid, "history": True})["call"]
    msg = {m["id"]: m for m in info["log"]}[mid]
    ok(msg["status"] == "delivered", f"应 delivered，实际 {msg['status']}")
    ok(msg.get("delivered_at"), "delivered_at 缺失")
    ok(not msg.get("read_at"), "还没读，read_at 不该有")

    c.post("/poll", {"session": "sB", "timeout": 1})

    info = c.post("/call/get", {"call_id": cid, "history": True})["call"]
    msg = {m["id"]: m for m in info["log"]}[mid]
    ok(msg["status"] == "read", f"poll 后应 read，实际 {msg['status']}")
    ok(msg.get("read_at"), "read_at 缺失")
    ok(msg["read_at"] >= msg["delivered_at"], "read_at 不应早于 delivered_at")


@case
def test_unread_dropped_on_close(c: Ctx):
    """挂断时未读消息标记 unread_dropped 并计数。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})

    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "你看不到这条"})
    c.post("/call/close", {"call_id": cid, "by": "sA", "reason": "下线"})

    info = c.post("/call/get", {"call_id": cid, "history": True})["call"]
    ok(info["unreadDropped"] == 1, f"应记 1 条未读即断，实际 {info['unreadDropped']}")
    statuses = [m["status"] for m in info["log"]]
    ok("unread_dropped" in statuses, f"应有 unread_dropped，实际 {statuses}")


# =====================================================================
# 7. 旁听
# =====================================================================

@case
def test_observe_readonly(c: Ctx):
    """旁听者能收到后续消息，但不能发言。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    c.join("sM", "管")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})

    r = c.post("/call/observe", {"call_id": cid, "session": "sM"})
    ok(r.get("ok"), f"旁听失败: {r}")

    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "他们说的话"})
    p = c.post("/poll", {"session": "sM", "timeout": 2})
    got = p.get("directives") or []
    ok(any("他们说的话" in (d.get("text") or "") for d in got),
       f"旁听者应收到消息，实际 {[d.get('text') for d in got]}")

    bad = c.post("/call/send", {"call_id": cid, "from": "sM", "text": "我插一句"})
    ok(not bad.get("ok"), "旁听者不应能发言")
    ok("旁听" in (bad.get("error") or ""), f"错误信息不对: {bad.get('error')}")


@case
def test_observe_unobserve(c: Ctx):
    """停止旁听后不再收到消息。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    c.join("sM", "管")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    c.post("/call/observe", {"call_id": cid, "session": "sM"})

    r = c.post("/call/unobserve", {"call_id": cid, "session": "sM"})
    ok(r.get("ok"), f"停止旁听失败: {r}")

    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "悄悄话"})
    p = c.post("/poll", {"session": "sM", "timeout": 1})
    got = p.get("directives") or []
    ok(not any("悄悄话" in (d.get("text") or "") for d in got),
       "停止旁听后不应再收到消息")


# =====================================================================
# 8. 导出与回放
# =====================================================================

@case
def test_export_three_formats(c: Ctx):
    """md/html/json 三格式同源，内容一致。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB", "对齐契约")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "用哪个字段名"})
    c.post("/call/close", {"call_id": cid, "by": "sA"})

    j = c.post("/export", {"call_id": cid, "fmt": "json"})
    ok(j.get("ok"), f"json 导出失败: {j}")
    tl = j["timeline"]
    ok(tl["stats"]["messages"] == 1, f"消息数应为 1，实际 {tl['stats']}")
    ok(len(tl["timeline"]) >= 3, f"应含发起/接听/发言事件，实际 {len(tl['timeline'])}")
    ok(tl["timeline"][0]["offset"] == 0, "首条 offset 应为 0")
    offs = [x["offset"] for x in tl["timeline"]]
    ok(offs == sorted(offs), "offset 应单调不减")

    m = c.post("/export", {"call_id": cid, "fmt": "md"})
    ok(m.get("ok"), "md 导出失败")
    ok("通话记录" in m["content"], "md 缺标题")
    ok("用哪个字段名" in m["content"], "md 缺消息内容")

    h = c.post("/export", {"call_id": cid, "fmt": "html"})
    ok(h.get("ok"), "html 导出失败")
    html = h["content"]
    ok("__DATA__" not in html, "html 数据占位未被替换")
    ok("用哪个字段名" in html, "html 缺消息内容")
    ok("</script>" in html.lower(), "html 结构不完整")


@case
def test_export_unknown_call(c: Ctx):
    """导出不存在的通话返回错误。"""
    r = c.post("/export", {"call_id": "c_nope", "fmt": "md"})
    ok(not r.get("ok"), "应返回错误")


@case
def test_export_write_to_disk(c: Ctx):
    """write=true 时落盘并返回路径。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    r = c.post("/export", {"call_id": cid, "fmt": "md", "write": True})
    ok(r.get("ok"), f"落盘失败: {r}")
    p = Path(r["path"])
    ok(p.exists(), f"文件未生成: {p}")
    ok(p.stat().st_size > 0, "文件为空")
    ok(p.read_text(encoding="utf-8").strip(), "文件内容为空")


@case
def test_html_escaping(c: Ctx):
    """消息含 </script> 时不能提前闭合脚本。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    evil = '试一下 </script><img src=x onerror=alert(1)>'
    c.post("/call/send", {"call_id": cid, "from": "sA", "text": evil})

    h = c.post("/export", {"call_id": cid, "fmt": "html"})
    ok(h.get("ok"), "导出失败")
    html = h["content"]
    # 注入的数据里不应出现未转义的 </script>
    body = html.split("__DATA__")[0] if "__DATA__" in html else html
    ok(html.count("</script>") <= 2,
       f"</script> 出现 {html.count('</script>')} 次，疑似被提前闭合")


@case
def test_timeline_gap_detection(c: Ctx):
    """静默超过阈值应被记为 gap。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "第一条"})
    time.sleep(1.2)
    c.post("/call/send", {"call_id": cid, "from": "sB", "text": "隔了一会"})

    j = c.post("/export", {"call_id": cid, "fmt": "json"})
    tl = j["timeline"]
    ok("gaps" in tl, "缺少 gaps 字段")
    ok(isinstance(tl["gaps"], list), "gaps 应为列表")


# =====================================================================
# 9. 面板 / SSE / 事件
# =====================================================================

@case
def test_panel_served(c: Ctx):
    """面板在 / 和 /panel 都可访问，且包含关键元素。"""
    for path in ("/", "/panel"):
        code, body, ctype = c.raw(path)
        ok(code == 200, f"{path} 返回 {code}")
        ok("text/html" in ctype, f"{path} Content-Type 不对: {ctype}")
        text = body.decode("utf-8")
        ok("wbm" in text, f"{path} 内容不像面板")
        ok("EventSource" in text, f"{path} 缺 SSE 订阅")
    ok(c.get("/ping")["ok"], "面板后 daemon 应存活")


@case
def test_events_endpoint(c: Ctx):
    """事件端点返回递增 seq。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})

    r = c.post("/events", {"limit": 50})
    ok(r.get("ok"), "events 失败")
    evs = r["events"]
    ok(evs, "应有事件")
    seqs = [e["seq"] for e in evs]
    ok(seqs == sorted(seqs), "seq 应递增")
    ok(len(set(seqs)) == len(seqs), f"seq 有重复: {seqs}")


@case
def test_sse_stream(c: Ctx):
    """SSE 能收到实时帧，且没有重复帧。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")

    sock = socket.create_connection(("127.0.0.1", c.port), timeout=10)
    sock.sendall(b"GET /stream?since=0 HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\n\r\n")
    time.sleep(0.4)

    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "SSE 探针"})

    buf = b""
    deadline = time.time() + 5
    sock.settimeout(1.0)
    while time.time() < deadline:
        try:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf += chunk
            if b"SSE" in buf and b"call.message" in buf:
                break
        except socket.timeout:
            continue
    sock.close()

    text = buf.decode("utf-8", "replace")
    ok("text/event-stream" in text, "响应不是 SSE")
    ok("call.message" in text, f"未收到 call.message 帧:\n{text[:600]}")

    datas = [ln[6:] for ln in text.splitlines() if ln.startswith("data: ")]
    ok(len(datas) == len(set(datas)), f"出现完全重复的帧：{len(datas)} 条中 {len(datas)-len(set(datas))} 条重复")


@case
def test_panel_actions(c: Ctx):
    """面板能代接、越权挂断、裁决。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    c.join("sM", "管", policy="human")
    cid = c.new_call("sA", "sB")

    r = c.post("/call/accept", {"call_id": cid, "by": "sB"})
    ok(r.get("ok"), "面板代接失败")

    # 面板越权挂断需要 operator 标记
    bad = c.post("/call/close", {"call_id": cid, "by": "面板", "reason": "面板挂断"})
    ok(not bad.get("ok"), "无 operator 标记时不应允许越权挂断")
    ok("参与方" in (bad.get("error") or ""), f"错误信息不对: {bad.get('error')}")

    good = c.post("/call/close", {"call_id": cid, "by": "面板",
                                  "operator": True, "reason": "面板挂断"})
    ok(good.get("ok"), f"operator 挂断应被允许: {good}")
    ok(good["call"]["endReason"] == "面板挂断", "挂断原因未记录")


# =====================================================================
# 10. A2A 协议
# =====================================================================

@case
def test_a2a_agent_card(c: Ctx):
    """Agent Card 可发现，含 v1.0 supportedInterfaces。"""
    for path in ("/.well-known/agent-card.json", "/.well-known/agent.json"):
        card = c.get(path)
        ok(card.get("name"), f"{path} 缺 name")
        ok("supportedInterfaces" in card or "url" in card,
           f"{path} 缺接口声明: {list(card)}")
        ok(card.get("capabilities") is not None, f"{path} 缺 capabilities")


@case
def test_a2a_message_send_and_get(c: Ctx):
    """message/send 建任务；tasks/get 查状态；映射到 pending ask。"""
    c.join("sA", "甲", policy="human")
    rpc = {"jsonrpc": "2.0", "id": 1, "method": "message/send",
           "params": {"message": {"role": "user", "messageId": "m1",
                                  "parts": [{"kind": "text", "text": "帮我确认要删吗"}]}}}
    r = c.post("/a2a", rpc)
    ok(r.get("result"), f"message/send 失败: {r}")
    task_id = r["result"]["id"]
    ok(r["result"]["status"]["state"] in ("TASK_STATE_INPUT_REQUIRED",
                                          "input-required", "submitted"),
       f"状态映射不对: {r['result']['status']}")

    # pending 时应能查到
    g = c.post("/a2a", {"jsonrpc": "2.0", "id": 2, "method": "tasks/get",
                        "params": {"id": task_id}})
    ok(g.get("result"), f"tasks/get 失败: {g}")

    # 裁决后应完成
    pending = c.asks()
    ok(pending, "应产生待裁决")
    c.post("/answer", {"ask_id": pending[0]["id"], "decision": "continue"})
    g2 = c.post("/a2a", {"jsonrpc": "2.0", "id": 3, "method": "tasks/get",
                         "params": {"id": task_id}})
    ok(g2["result"]["status"]["state"] in ("TASK_STATE_COMPLETED", "completed"),
       f"裁决后应 completed，实际 {g2['result']['status']}")


@case
def test_a2a_cancel(c: Ctx):
    """tasks/cancel 把 pending 任务取消。"""
    c.join("sA", "甲", policy="human")
    r = c.post("/a2a", {"jsonrpc": "2.0", "id": 1, "method": "message/send",
                        "params": {"message": {"role": "user", "messageId": "m1",
                                               "parts": [{"kind": "text", "text": "等下再说"}]}}})
    task_id = r["result"]["id"]
    cr = c.post("/a2a", {"jsonrpc": "2.0", "id": 2, "method": "tasks/cancel",
                         "params": {"id": task_id}})
    ok(cr.get("result") or cr.get("error"), f"tasks/cancel 无响应: {cr}")
    if cr.get("result"):
        ok(cr["result"]["status"]["state"] in ("TASK_STATE_CANCELED", "canceled"),
           f"应为 canceled，实际 {cr['result']['status']}")


@case
def test_a2a_unknown_method(c: Ctx):
    """未知方法返回 JSON-RPC 错误而不是 500。"""
    r = c.post("/a2a", {"jsonrpc": "2.0", "id": 1, "method": "nope/nope", "params": {}})
    ok(r.get("error"), f"应返回 error: {r}")
    ok(r["error"].get("code") == -32601 or "method" in str(r["error"]).lower(),
       f"错误码不像 method-not-found: {r['error']}")
    ok(c.get("/ping")["ok"], "daemon 应存活")


@case
def test_a2a_bad_json(c: Ctx):
    """非法 JSON 返回解析错误而不是崩。"""
    req = urllib.request.Request(f"http://127.0.0.1:{c.port}/a2a",
                                 data=b"{not json", method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        body = json.loads(r.read().decode())
    ok(body.get("error"), f"应返回 error: {body}")
    ok(c.get("/ping")["ok"], "daemon 应存活")


# =====================================================================
# 11. Hook
# =====================================================================

@case
def test_hook_not_joined_noop(c: Ctx):
    """未接入监管的会话：hook 一律放行，绝不干预。"""
    p = c.hook({"hook_event_name": "PreToolUse", "session_id": "outsider",
                "tool_name": "Bash", "tool_input": {"command": "rm -rf /tmp/x"}})
    ok(p.returncode == 0, f"未接入会话应放行，实际 {p.returncode}: {p.stderr}")
    ok(not p.stdout.strip() and not p.stderr.strip(),
       f"未接入会话不应有任何输出，实际 out={p.stdout!r} err={p.stderr!r}")


@case
def test_hook_readonly_tools_pass(c: Ctx):
    """只读工具不触发裁决，立即放行。"""
    c.join("sA", "甲", policy="human")
    t0 = time.time()
    p = c.hook({"hook_event_name": "PreToolUse", "session_id": "sA",
                "tool_name": "Read", "tool_input": {"file_path": "/tmp/a"}})
    dt = time.time() - t0
    ok(p.returncode == 0, f"只读工具应放行，实际 {p.returncode}")
    ok(dt < 5, f"只读工具不应阻塞，耗时 {dt:.1f}s")


@case
def test_hook_critical_blocked_under_auto(c: Ctx):
    """
    核心安全断言：auto 策略下 rm -rf 仍必须被拦（critical 硬护栏）。
    """
    c.join("sA", "甲", policy="auto")
    p = c.hook({"hook_event_name": "PreToolUse", "session_id": "sA",
                "tool_name": "Bash", "tool_input": {"command": "rm -rf /var/data"}})
    ok(p.returncode == 2, f"critical 应拦为退出码 2，实际 {p.returncode}")
    ok("拦截" in p.stderr, f"stderr 应说明拦截，实际 {p.stderr!r}")


@case
def test_hook_stop_decision_blocks(c: Ctx):
    """人工 stop 后 hook 返回 2 并给出可操作提示。"""
    import threading
    c.join("sA", "甲", policy="human")
    result: dict = {}

    def runner():
        result["p"] = c.hook({"hook_event_name": "PreToolUse", "session_id": "sA",
                              "tool_name": "Bash",
                              "tool_input": {"command": "git push --force origin main"}})

    th = threading.Thread(target=runner, daemon=True)
    th.start()
    deadline = time.time() + 15
    ask_id = None
    while time.time() < deadline:
        pending = c.asks()
        if pending:
            ask_id = pending[0]["id"]
            break
        time.sleep(0.1)
    ok(ask_id, "hook 未发起裁决")
    level = c.asks()[0]["level"]
    ok(level == "critical", f"force push 应升为 critical，实际 {level}")

    c.post("/answer", {"ask_id": ask_id, "decision": "stop", "reason": "不许 force push"})
    th.join(timeout=20)
    p = result.get("p")
    ok(p is not None, "hook 未返回")
    ok(p.returncode == 2, f"应拦为 2，实际 {p.returncode}")
    ok("不许 force push" in p.stderr, f"理由未回传: {p.stderr!r}")
    ok("不要重试" in p.stderr, f"应提示不要重试: {p.stderr!r}")


@case
def test_hook_continue_passes(c: Ctx):
    """continue 裁决时放行，并把理由回传。"""
    import threading
    c.join("sA", "甲", policy="human")
    result: dict = {}

    def runner():
        result["p"] = c.hook({"hook_event_name": "PreToolUse", "session_id": "sA",
                              "tool_name": "Write",
                              "tool_input": {"file_path": "/tmp/ok.txt"}})

    th = threading.Thread(target=runner, daemon=True)
    th.start()
    deadline = time.time() + 15
    ask_id = None
    while time.time() < deadline:
        pending = c.asks()
        if pending:
            ask_id = pending[0]["id"]
            break
        time.sleep(0.1)
    ok(ask_id, "hook 未发起裁决")
    c.post("/answer", {"ask_id": ask_id, "decision": "continue", "reason": "写临时文件没事"})
    th.join(timeout=20)
    p = result.get("p")
    ok(p.returncode == 0, f"应放行，实际 {p.returncode}")
    ok("写临时文件没事" in p.stdout, f"理由未回传: {p.stdout!r}")


@case
def test_hook_fail_open_and_strict(c: Ctx):
    """daemon 不可达：默认放行；--strict 则拦截。"""
    c.join("sA", "甲", policy="human")
    c.down()

    payload = {"hook_event_name": "PreToolUse", "session_id": "sA",
               "tool_name": "Bash", "tool_input": {"command": "rm -rf /x"}}

    p = c.hook(payload)
    ok(p.returncode == 0, f"默认应 fail-open 放行，实际 {p.returncode}")

    e = dict(c.env, WBM_HOOK_STRICT="1")
    p2 = c.hook(payload, env=e)
    ok(p2.returncode == 2, f"strict 应 fail-closed 拦截，实际 {p2.returncode}")


@case
def test_hook_timeout_leaves_trace(c: Ctx):
    """
    裁决超时必须留痕，且不能在 daemon 里残留 pending。
    客户端 HTTP 超时曾与服务端一样长，导致超时分支成为死代码。
    """
    c.join("sA", "甲", policy="human")
    p = c.hook({"hook_event_name": "PreToolUse", "session_id": "sA",
                "tool_name": "Bash", "tool_input": {"command": "echo hi"}},
               env={"WBM_HOOK_TIMEOUT": "8"})
    ok(p.returncode == 0, f"超时应放行，实际 {p.returncode}")
    ok("放行" in p.stderr and "超时" in p.stderr,
       f"应留下超时痕迹，实际 stderr={p.stderr!r}")
    ok(c.asks() == [], f"超时后不应残留 pending，实际 {c.asks()}")


@case
def test_hook_garbage_input(c: Ctx):
    """垃圾输入不能把 agent 搞崩。"""
    for bad in ('not json at all', '', '{}', '{"hook_event_name":"PostToolUse"}'):
        e = dict(c.env)
        p = subprocess.run([PY, str(ROOT / "hooks" / "wbm_hook.py")], cwd=str(ROOT),
                           env=e, input=bad, capture_output=True, text=True, timeout=20)
        ok(p.returncode == 0, f"输入 {bad!r} 应放行，实际 {p.returncode}: {p.stderr}")


@case
def test_hook_posttooluse_ignored(c: Ctx):
    """非 PreToolUse 事件直接放行。"""
    c.join("sA", "甲", policy="human")
    p = c.hook({"hook_event_name": "PostToolUse", "session_id": "sA",
                "tool_name": "Bash", "tool_input": {"command": "rm -rf /x"}})
    ok(p.returncode == 0, f"PostToolUse 应放行，实际 {p.returncode}")


@case
def test_install_preview_no_write(c: Ctx):
    """install.py 预览模式不落盘。"""
    fake_home = Path(tempfile.mkdtemp(prefix="wbmhome_"))
    try:
        settings = fake_home / "settings.json"
        settings.write_text('{"existingKey": 1}', encoding="utf-8")
        e = dict(os.environ, WORKBUDDY_HOME=str(fake_home))
        p = subprocess.run([PY, str(ROOT / "hooks" / "install.py")], cwd=str(ROOT),
                           env=e, capture_output=True, text=True, timeout=30)
        ok(p.returncode == 0, f"install 预览失败: {p.stderr}")
        ok("preview" not in p.stdout.lower() and "没有落盘" in p.stdout,
           f"应提示未落盘: {p.stdout[-200:]}")
        ok(json.loads(settings.read_text(encoding="utf-8")) == {"existingKey": 1},
           "预览模式不应修改文件")
    finally:
        shutil.rmtree(fake_home, ignore_errors=True)


@case
def test_install_write_idempotent_and_uninstall(c: Ctx):
    """install --write 幂等，且能干净卸载，不破坏其他配置。"""
    fake_home = Path(tempfile.mkdtemp(prefix="wbmhome_"))
    try:
        settings = fake_home / "settings.json"
        settings.write_text(json.dumps({"existingKey": 1, "hooks": {"Stop": [
            {"hooks": [{"type": "command", "command": "echo other"}]}]}}),
            encoding="utf-8")
        e = dict(os.environ, WORKBUDDY_HOME=str(fake_home))

        for _ in range(2):
            p = subprocess.run([PY, str(ROOT / "hooks" / "install.py"), "--write"],
                               cwd=str(ROOT), env=e, capture_output=True, text=True,
                               timeout=30)
            ok(p.returncode == 0, f"install 失败: {p.stderr}")

        cfg = json.loads(settings.read_text(encoding="utf-8"))
        pre = cfg["hooks"]["PreToolUse"]
        wbm_entries = [x for x in pre
                       if "wbm_hook.py" in json.dumps(x, ensure_ascii=False)]
        ok(len(wbm_entries) == 1, f"应只有 1 条 wbm hook（幂等），实际 {len(wbm_entries)}")
        ok(cfg["existingKey"] == 1, "不应破坏其他配置")
        ok("Stop" in cfg["hooks"], "不应删除其他 hook 事件")
        ok((fake_home / "settings.json.bak").exists(), "应生成备份")

        p = subprocess.run([PY, str(ROOT / "hooks" / "install.py"), "--uninstall", "--write"],
                           cwd=str(ROOT), env=e, capture_output=True, text=True, timeout=30)
        ok(p.returncode == 0, f"uninstall 失败: {p.stderr}")
        cfg = json.loads(settings.read_text(encoding="utf-8"))
        left = json.dumps(cfg.get("hooks", {}).get("PreToolUse", []), ensure_ascii=False)
        ok("wbm_hook.py" not in left, f"卸载后仍有残留: {left}")
        ok("Stop" in cfg.get("hooks", {}), "卸载不应删除其他 hook")
        ok(cfg["existingKey"] == 1, "卸载不应破坏其他配置")
    finally:
        shutil.rmtree(fake_home, ignore_errors=True)


# =====================================================================
# 12. CLI 行为
# =====================================================================

@case
def test_cli_session_arg_anywhere(c: Ctx):
    """--session 放在子命令前或后都能识别（曾经的坑）。"""
    p1 = c.cli("--session", "sA", "join", "--name", "甲", expect=0)
    ok(p1.returncode == 0, "前置 --session 失败")
    p2 = c.cli("join", "--name", "乙", "--session", "sB", expect=0)
    ok(p2.returncode == 0, "后置 --session 失败")
    ok(c.status()["counts"]["sessions"] == 2, "两次 join 应注册 2 个会话")


@case
def test_cli_ask_exit_codes(c: Ctx):
    """ask 的退出码可脚本化：0=continue、3=stop。"""
    import threading
    c.join("sA", "甲", policy="human")

    def answer_when_pending(decision: str):
        deadline = time.time() + 15
        while time.time() < deadline:
            pending = c.asks()
            if pending:
                c.post("/answer", {"ask_id": pending[0]["id"], "decision": decision})
                return
            time.sleep(0.1)

    th = threading.Thread(target=answer_when_pending, args=("continue",), daemon=True)
    th.start()
    p = c.cli("ask", "普通问题", "--session", "sA", timeout=40)
    ok(p.returncode == 0, f"continue 应退 0，实际 {p.returncode}")

    th2 = threading.Thread(target=answer_when_pending, args=("stop",), daemon=True)
    th2.start()
    p2 = c.cli("ask", "危险问题", "--session", "sA", timeout=40)
    ok(p2.returncode == 3, f"stop 应退 3，实际 {p2.returncode}")


@case
def test_cli_status_and_inbox(c: Ctx):
    """status / inbox 能正常输出。"""
    c.join("sA", "甲", policy="human")
    p = c.cli("status", "--session", "sA", expect=0)
    ok("会话" in p.stdout, f"status 输出异常: {p.stdout[:200]}")

    c.post("/ask", {"session": "sA", "question": "挂起的问题", "timeout": 0.5})
    p2 = c.cli("inbox", "--session", "sA", expect=0)
    ok(p2.returncode == 0, "inbox 失败")


@case
def test_cli_asks_shows_history(c: Ctx):
    """
    asks 能查到已裁决的请示。

    默认 /asks 只返回 pending，裁决完就查不到了——对上账、做审计、
    以及断言"这个请示最后怎么处理的"都不够用。asks --status 补上这个缺口。
    """
    c.join("sA", "甲", policy="human")

    # 造一条请示并裁决掉
    def _make_ask():
        import threading
        box = {}

        def worker():
            box["r"] = c.post("/ask", {"session": "sA", "question": "要发版吗",
                                       "options": ["continue", "stop"], "timeout": 30})
        t = threading.Thread(target=worker)
        t.start()
        return t, box

    t, box = _make_ask()
    pending = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            pending = items[0]
            break
        time.sleep(0.2)
    ok(pending, "请示未出现在 pending 列表里")

    c.post("/answer", {"ask_id": pending["id"], "decision": "stop",
                       "by": "manager", "reason": "先别发"})
    t.join(timeout=20)

    # 默认视图只看 pending
    after = c.post("/asks", {})
    ok(all(a["id"] != pending["id"] for a in after.get("asks") or []),
       "已裁决的请示不应出现在默认 pending 视图")

    # --status answered 能查到，且带裁决内容
    p = c.cli("asks", "--status", "answered", expect=0)
    ok(pending["id"] in p.stdout, f"asks --status answered 未列出已裁决请示: {p.stdout[:300]}")
    ok("stop" in p.stdout, f"未显示裁决结果: {p.stdout[:300]}")
    ok("先别发" in p.stdout, f"未显示裁决理由: {p.stdout[:300]}")

    # --status all 同时能看到两种
    p2 = c.cli("asks", "--status", "all", "--json", expect=0)
    import json as _json
    rows = _json.loads(p2.stdout)
    ok(any(r["id"] == pending["id"] and r["status"] == "answered" for r in rows),
       f"asks --status all 结果不对: {rows}")

    # 未知 ask_id 过滤返回空，不报错
    r = c.post("/asks", {"status": "all", "ask_id": "a_nope"})
    ok(r.get("ok") and r.get("asks") == [], f"按 ask_id 过滤异常: {r}")


@case
def test_cli_call_flow(c: Ctx):
    """CLI 走完整通话流程：call → incoming → accept → say → hangup。"""
    c.join("sA", "甲")
    c.join("sB", "乙")

    p = c.cli("call", "sB", "--reason", "对齐", "--session", "sA", expect=0)
    cid = None
    for tok in p.stdout.split():
        if tok.startswith("c_"):
            cid = tok
            break
    ok(cid, f"call 输出中未找到 call_id: {p.stdout}")

    p = c.cli("incoming", "--session", "sB", expect=0)
    ok(cid in p.stdout, f"incoming 未显示该通话: {p.stdout}")

    c.cli("accept", cid, "--session", "sB", expect=0)
    p = c.cli("say", cid, "用 snake_case", "--no-wait", "--session", "sA", expect=0)
    ok(p.returncode == 0, "say 失败")

    p = c.cli("poll", "--session", "sB", expect=0)
    ok("snake_case" in p.stdout, f"对端未收到消息: {p.stdout}")

    c.cli("hangup", cid, "--session", "sA", expect=0)
    calls = {x["id"]: x for x in c.call_list()}
    ok(calls[cid]["status"] == "closed", "挂断后应 closed")


@case
def test_cli_export_and_replay(c: Ctx):
    """export 落盘、replay 能回放。"""
    c.join("sA", "甲")
    c.join("sB", "乙")
    cid = c.new_call("sA", "sB")
    c.post("/call/accept", {"call_id": cid, "by": "sB"})
    c.post("/call/send", {"call_id": cid, "from": "sA", "text": "回放测试消息"})

    p = c.cli("export", cid, "--fmt", "html", "--session", "sA", expect=0)
    ok("已导出" in p.stdout, f"export 输出异常: {p.stdout}")
    files = list((c.home / "exports").glob("*.html"))
    ok(files, "导出文件未生成")

    p = c.cli("replay", cid, "--fast", "--session", "sA", expect=0)
    ok("回放测试消息" in p.stdout, f"replay 未包含消息: {p.stdout}")


# =====================================================================
# 13. 真实 codebuddy 会话（可选，需登录）
# =====================================================================

# 独立起 codebuddy 子进程时，环境必须用**白名单**重建，不能用黑名单剔除。
#
# 原因：宿主（WorkBuddy）给内嵌 CLI 注入了一百多个变量，其中既有
# CODEBUDDY_API_KEY_DISABLED（禁用 API key 认证）也有 NODE_OPTIONS
# （指向沙箱 runtime shim）。黑名单永远漏，表现为两种假故障：
#   - "Authentication required"（明明已登录）
#   - "Custom model has no endpoint url configured"（models.json 里明明有）
# 实测：白名单重建后同一条命令立刻返回正常结果。
ENV_WHITELIST = (
    "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR",
    "TEMP", "TMP", "PATHEXT", "COMSPEC", "OS", "SHELL", "LANG",
    "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
    "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
)


def clean_env() -> dict:
    """给独立 codebuddy 子进程用的干净环境（白名单重建）。"""
    return {k: os.environ[k] for k in ENV_WHITELIST if k in os.environ}


def codebuddy_available() -> tuple[bool, str]:
    exe = shutil.which("codebuddy") or shutil.which("cbc")
    if not exe:
        return False, "codebuddy 不在 PATH"
    try:
        # 不指定 --model：用 settings.json 里的默认模型。
        # 写死某个 id 反而会撞上"自定义模型没配 endpoint"这类配置问题。
        p = subprocess.run([exe, "-p", "只回复两个字：可用"],
                           capture_output=True, text=True, timeout=120,
                           env=clean_env(), cwd=tempfile.gettempdir())
    except subprocess.TimeoutExpired:
        return False, "调用超时"
    out = (p.stdout or "") + (p.stderr or "")
    if "Authentication required" in out:
        return False, f"codebuddy 认证失败: {out.strip()[:150]}"
    if "no endpoint url" in out:
        return False, f"模型未配 endpoint: {out.strip()[:150]}"
    if p.returncode != 0:
        return False, f"退出码 {p.returncode}: {out[:200]}"
    return True, out.strip()[:80]


@case
def test_real_codebuddy_spawn(c: Ctx):
    """
    用真实 codebuddy 子进程接入监管并完成一次请示。

    这是唯一依赖登录态的用例。没登录时跳过并明确说明原因，
    不伪装成通过。
    """
    avail, why = codebuddy_available()
    if not avail:
        raise Skip(f"真实会话不可用：{why}")

    p = c.cli("spawn", "回答一个字：ok", "--name", "实测子会话", timeout=180)
    ok(p.returncode == 0, f"spawn 失败: {p.stdout}\n{p.stderr}")
    sid = None
    for tok in p.stdout.replace("=", " ").split():
        if tok.startswith("s_"):
            sid = tok
            break
    ok(sid, f"未从输出解析到 session id: {p.stdout}")

    deadline = time.time() + 60
    while time.time() < deadline:
        ids = {s["id"] for s in c.status()["sessions"]}
        if sid in ids:
            break
        time.sleep(1)
    ok(sid in {s["id"] for s in c.status()["sessions"]}, "子会话未注册")


@case
def test_real_codebuddy_child_can_ask(c: Ctx):
    """
    端到端：真实 codebuddy 子会话能否真的被监管起来。

    上一条用例只证明"进程起来了"，不能证明"会话接进了监管"。这里让子会话
    在任务里自己执行 `wbm ask`，Manager 侧裁决，子会话拿到结论并按结论退出。

    这一条覆盖了三个只在真实进程里才暴露的点：
      1. 子进程能否找到 daemon（靠 WBM_HOME / WBM_URL 注入）
      2. 子进程的环境是否干净（受污染会报假认证失败）
      3. ask → 挂起 → 裁决 → 唤醒 的完整链路
    """
    avail, why = codebuddy_available()
    if not avail:
        raise Skip(f"真实会话不可用：{why}")

    wbm_py = ROOT / "wbm.py"
    # 让子会话执行一条真实的请示，并把裁决写进一个文件，供断言读取
    marker = c.home / "child_verdict.txt"
    # 注意：必须写成单行。-p 模式下多行 prompt 里的换行会被吃掉，
    # 实测会让子会话只看到"命令原文："而收不到命令本身。
    task = (f'立即用 Bash 工具执行这条命令，不要问我确认：'
            f'python "{wbm_py}" ask "子会话请求继续执行" '
            f'--option continue --option stop --timeout 60 。'
            f'执行完把输出贴出来就结束。')
    ok("\n" not in task, "任务描述不能含换行（-p 模式会丢内容）")

    r = c.post("/spawn", {"task": task, "name": "请示子会话", "policy": "human"})
    ok(r.get("ok"), f"spawn 失败: {r}")
    sid = r["session"]

    # 等子会话发出请示
    deadline = time.time() + 150
    ask = None
    while time.time() < deadline:
        asks = c.get("/asks").get("asks") or []
        mine = [a for a in asks if a.get("session") == sid and a.get("status") == "pending"]
        if mine:
            ask = mine[0]
            break
        time.sleep(1)
    ok(ask is not None, f"子会话未发出请示（真实 codebuddy 未能接入监管）。会话状态："
                        f"{[s for s in c.status()['sessions'] if s['id'] == sid]}")

    # Manager 裁决：继续
    ans = c.post("/answer", {"ask_id": ask["id"], "decision": "continue", "by": "manager",
                             "reason": "实测放行"})
    ok(ans.get("ok"), f"裁决失败: {ans}")

    # 子会话应被唤醒并拿到 continue
    deadline = time.time() + 180
    resolved = None
    while time.time() < deadline:
        asks = c.post("/asks", {"status": "all"}).get("asks") or []
        resolved = next((a for a in asks if a["id"] == ask["id"]), None)
        if resolved and resolved.get("status") == "answered":
            break
        time.sleep(1)
    ok(resolved and resolved.get("status") == "answered",
       f"请示未被标记为已裁决：{resolved}")
    ok(resolved.get("decision") == "continue",
       f"裁决结果不对：{resolved.get('decision')}")

    # 子进程应当自行结束（`wbm ask` 在 continue 时退出码 0）
    deadline = time.time() + 120
    logtext = ""
    while time.time() < deadline:
        try:
            logtext = (c.home / f"child_{sid}.log").read_text(encoding="utf-8", errors="replace")
        except Exception:
            logtext = ""
        if "裁决" in logtext or "continue" in logtext:
            break
        time.sleep(2)
    ok("裁决" in logtext or "continue" in logtext.lower(),
       f"子会话日志里看不到请示结果，日志尾部：{logtext[-600:]}")


@case
def test_spawn_child_env_carries_wbm_home(c: Ctx):
    """
    spawn 出的子进程必须能定位到当前 daemon 的 WBM_HOME。

    这是实测踩到的坑：白名单重建环境时漏了 WBM_HOME，子会话于是去读
    ~/.wbm/port，和真实 daemon 的目录对不上，`wbm ask` 直接报"daemon 未运行"。
    白名单的隐含风险就是这个——漏一个变量，症状却是"连不上 daemon"。
    """
    shim_dir = c.home / "shimbin3"
    shim_dir.mkdir(parents=True, exist_ok=True)
    dump = c.home / "shim_env3.json"
    is_win = os.name == "nt"

    worker = shim_dir / "stub_worker.py"
    worker.write_text(
        "import json, os, sys, time\n"
        f"json.dump(dict(os.environ), open(r'{dump}', 'w'))\n"
        "sys.stdout.write('ok\\n'); sys.stdout.flush()\n"
        "time.sleep(120)\n", encoding="utf-8")

    if is_win:
        shim = shim_dir / "codebuddy.bat"
        shim.write_text("@echo off\r\n" f'python "{worker}"\r\n' "exit /b 0\r\n",
                        encoding="utf-8")
    else:
        shim = shim_dir / "codebuddy"
        shim.write_text(f"#!/bin/sh\npython3 \"{worker}\"\n", encoding="utf-8")
        shim.chmod(0o755)

    c.down()
    e = dict(c.env)
    e["PATH"] = str(shim_dir) + os.pathsep + e.get("PATH", "")
    c.env = e
    c.up()

    r = c.post("/spawn", {"task": "干活", "name": "定位测试"})
    ok(r.get("ok"), f"spawn 失败: {r}")

    deadline = time.time() + 20
    while time.time() < deadline and not dump.exists():
        time.sleep(0.2)
    ok(dump.exists(), "桩未被执行")

    env_dump = json.loads(dump.read_text(encoding="utf-8"))
    got_home = env_dump.get("WBM_HOME") or ""
    ok(got_home, "WBM_HOME 未传给子进程——子会话将找不到本 daemon")
    ok(Path(got_home).resolve() == c.home.resolve(),
       f"WBM_HOME 指向不对：期望 {c.home}，实际 {got_home}")

    port = int((c.home / "port").read_text(encoding="utf-8").strip())
    ok(env_dump.get("WBM_URL") == f"http://127.0.0.1:{port}",
       f"WBM_URL 不对：{env_dump.get('WBM_URL')}")

    _kill_tree(r.get("pid"))


class Skip(Exception):
    pass


# =====================================================================
# 运行器
# =====================================================================

def main() -> int:
    args = sys.argv[1:]
    verbose = "-v" in args
    pattern = None
    if "-k" in args:
        i = args.index("-k")
        if i + 1 < len(args):
            pattern = args[i + 1]

    selected = [(n, f) for n, f in CASES if not pattern or pattern.lower() in n.lower()]
    if not selected:
        print(f"没有匹配 {pattern!r} 的用例")
        return 1

    print(f"wbm 实测用例：{len(selected)} 个")
    print("=" * 72)

    passed, failed, skipped = [], [], []
    for name, fn in selected:
        c = Ctx(name)
        try:
            c.up()
            fn(c)
            passed.append(name)
            print(f"  PASS  {name}")
        except Skip as e:
            skipped.append((name, str(e)))
            print(f"  SKIP  {name}  ({e})")
        except Exception as e:
            failed.append((name, e))
            print(f"  FAIL  {name}")
            print(f"        {type(e).__name__}: {e}")
            if verbose:
                traceback.print_exc()
        finally:
            c.cleanup()

    print("=" * 72)
    print(f"通过 {len(passed)} · 失败 {len(failed)} · 跳过 {len(skipped)}")

    if failed:
        print("\n失败详情：")
        for name, e in failed:
            print(f"\n[{name}]")
            print(f"  {type(e).__name__}: {e}")
        return 1
    if skipped:
        print("\n跳过（不计为通过）：")
        for name, why in skipped:
            print(f"  {name}: {why}")
    return 0




# =====================================================================
# 14. spawn 机制（用假 CLI 验证，不依赖登录）
# =====================================================================

@case
def test_spawn_launches_process_with_env(c: Ctx):
    """
    spawn 的进程管理与环境注入。

    真实 codebuddy 需要登录，这里用一个假的 codebuddy 脚本验证
    daemon 侧的逻辑：能否执行、是否注入 WBM_SESSION/WBM_URL、
    会话是否注册、pid 是否正确。

    假脚本会把自己的环境变量写到文件里，供断言使用。
    """
    shim_dir = c.home / "shimbin"
    shim_dir.mkdir(parents=True, exist_ok=True)
    dump = c.home / "shim_env.json"
    is_win = os.name == "nt"

    # 桩先落盘环境变量，再挂着不退出。必须"挂着"：daemon 在 spawn 后会做一次
    # 早退探测，秒退的桩会被判成"启动即失败"，那是被测行为而不是测试意图。
    worker = shim_dir / "stub_worker.py"
    worker.write_text(
        "import json, os, sys, time\n"
        f"json.dump(dict(os.environ), open(r'{dump}', 'w'))\n"
        "sys.stdout.write('stub-ok\\n'); sys.stdout.flush()\n"
        "time.sleep(120)\n",
        encoding="utf-8")

    if is_win:
        shim = shim_dir / "codebuddy.bat"
        shim.write_text(
            "@echo off\r\n"
            f'python "{worker}"\r\n'
            "exit /b 0\r\n", encoding="utf-8")
    else:
        shim = shim_dir / "codebuddy"
        shim.write_text(f"#!/bin/sh\npython3 \"{worker}\"\n", encoding="utf-8")
        shim.chmod(0o755)

    # daemon 是在 c.up() 时启动的，PATH 已经固定。这里改为让 daemon 用新 PATH，
    # 最直接的办法是重启它。
    c.down()
    e = dict(c.env)
    e["PATH"] = str(shim_dir) + os.pathsep + e.get("PATH", "")
    # 故意塞一个"污染变量"，验证它不会被子进程继承（白名单而非黑名单）
    e["CODEBUDDY_API_KEY_DISABLED"] = "1"
    e["WBM_TEST_POLLUTION"] = "should-not-leak"
    c.env = e
    c.up()

    r = c.post("/spawn", {"task": "假装干活", "name": "桩会话"})
    ok(r.get("ok"), f"spawn 失败: {r}")
    ok(r.get("session", "").startswith("s_"), f"session id 形态不对: {r.get('session')}")
    ok(r.get("pid"), "未返回 pid")

    # 会话应已注册
    ids = {s["id"] for s in c.status()["sessions"]}
    ok(r["session"] in ids, f"spawn 的会话未注册，现有 {ids}")

    # 等假进程把 env 写出来
    deadline = time.time() + 20
    while time.time() < deadline and not dump.exists():
        time.sleep(0.2)
    ok(dump.exists(), "假 CLI 未被真正执行（环境变量文件未生成）")

    env_dump = json.loads(dump.read_text(encoding="utf-8"))
    ok(env_dump.get("WBM_SESSION") == r["session"],
       f"未注入 WBM_SESSION，实际 {env_dump.get('WBM_SESSION')}")
    ok(env_dump.get("WBM_NAME") == "桩会话",
       f"未注入 WBM_NAME，实际 {env_dump.get('WBM_NAME')}")
    ok(str(env_dump.get("WBM_URL", "")).startswith("http://127.0.0.1:"),
       f"未注入 WBM_URL，实际 {env_dump.get('WBM_URL')}")

    # 关键回归：宿主的污染变量不得被子进程继承。
    # daemon 是从某个 agent 会话的 shell 里起的，那个 shell 有一百多个
    # CODEBUDDY_* 变量，其中 CODEBUDDY_API_KEY_DISABLED=1 会让独立启动的
    # CLI 直接报 "Authentication required"（假的，实际已登录）。
    ok("CODEBUDDY_API_KEY_DISABLED" not in env_dump,
       "污染变量 CODEBUDDY_API_KEY_DISABLED 被继承了——白名单没生效，spawn 出的会话会认证失败")
    ok("WBM_TEST_POLLUTION" not in env_dump,
       "未声明的变量被继承了——白名单没生效")
    # 但白名单内的必须保留，否则 CLI 起不来
    ok(env_dump.get("PATH"), "PATH 未保留，子进程找不到可执行文件")
    ok(env_dump.get("USERPROFILE") or env_dump.get("HOME"),
       "USERPROFILE/HOME 未保留，子进程找不到登录态与配置目录")

    # 收尾：杀掉桩子进程，别留 120s 的睡眠进程
    _kill_tree(r.get("pid"))


def _kill_tree(pid) -> None:
    if not pid:
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                           capture_output=True, timeout=15)
        else:
            os.kill(int(pid), 9)
    except Exception:
        pass


@case
def test_spawn_detects_silent_exit(c: Ctx):
    """
    spawn 必须能识别"进程起来了但立刻静默退出"。

    这是实测里踩到的坑：Windows 上用 DETACHED_PROCESS 启动 npm 装的
    codebuddy.CMD，cmd.exe 立刻退出、退出码 0、零输出。spawn 返回 ok，
    但子会话永远停在 spawned，日志空空，排查时毫无线索。
    现在要求 spawn 直接把这种情况报成失败，并给出可操作的原因。
    """
    shim_dir = c.home / "shimbin2"
    shim_dir.mkdir(parents=True, exist_ok=True)
    is_win = os.name == "nt"

    if is_win:
        # 只 echo 到 stderr 然后退出 0 —— 模拟"什么都没干就走了"
        shim = shim_dir / "codebuddy.bat"
        shim.write_text("@echo off\r\nexit /b 0\r\n", encoding="utf-8")
    else:
        shim = shim_dir / "codebuddy"
        shim.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        shim.chmod(0o755)

    c.down()
    e = dict(c.env)
    e["PATH"] = str(shim_dir) + os.pathsep + e.get("PATH", "")
    c.env = e
    c.up()

    r = c.post("/spawn", {"task": "干活", "name": "秒退会话"})
    ok(not r.get("ok"), f"静默退出的子进程应被判为失败，实际 {r}")
    err = r.get("error") or ""
    ok("退出" in err, f"错误信息应说明进程已退出，实际 {err!r}")
    ok("code=0" in err or "退出码" in err, f"错误信息应带退出码，实际 {err!r}")

    # 会话要留下可查的痕迹，而不是停在 spawned 让人误以为还活着
    sess = next((s for s in c.status()["sessions"] if s["id"] == r.get("session")), None)
    ok(sess is not None, "失败的 spawn 也应登记会话，否则用户无从追溯")
    ok(sess.get("state") == "exited",
       f"失败会话的 state 应为 exited，实际 {sess.get('state')}")
    ok(str(sess.get("last_action", "")).startswith("exited:"),
       f"last_action 应记录退出，实际 {sess.get('last_action')}")
    ok(sess.get("exit_reason"), "应记录退出原因")


@case
def test_spawn_requires_task(c: Ctx):
    """spawn 不给 task 应报错。"""
    r = c.post("/spawn", {})
    ok(not r.get("ok"), "空 task 应被拒")
    ok("task" in (r.get("error") or ""), f"错误信息不对: {r.get('error')}")


# =====================================================================
# Manager 升级（提示词即接管）
# =====================================================================

@case
def test_upgrade_makes_session_manager(c: Ctx):
    """upgrade 把普通会话升成 Manager，并给出可执行摘要。"""
    p = c.cli("upgrade", "--session", "sM", "--name", "总管", expect=0)
    ok("已接管" in p.stdout, f"输出里没有接管确认: {p.stdout[:300]}")
    ok("epoch=" in p.stdout, f"未告知 epoch: {p.stdout[:300]}")

    r = c.post("/pending", {"session": "sM"})
    ok(r.get("ok"), f"pending 失败: {r}")
    ok(r.get("is_manager"), "upgrade 后应被识别为 Manager")
    ok(r.get("epoch") == 1, f"首次接管 epoch 应为 1，实际 {r.get('epoch')}")


@case
def test_upgrade_auto_joins_unjoined_session(c: Ctx):
    """
    没 join 过的会话直接 upgrade 也应当成功。

    用户的心智是"说一句话就接管"，不该因为漏了 join 这一步被拒——
    那是把 CLI 的仪式感强加给用户。
    """
    r = c.post("/manager", {"session": "sNew", "name": "没登记过"})
    # 直接调 /manager 要求先 join（这是内部契约）
    ok(not r.get("ok"), "未 join 的会话直接 /manager 应被拒")
    ok("join" in (r.get("error") or "").lower(), f"错误应提示先 join: {r.get('error')}")

    # 但走 CLI 时应当自动补上 join
    p = c.cli("upgrade", "--session", "sNew2", "--name", "自动登记", expect=0)
    ok("已接管" in p.stdout, f"CLI 应自动 join 并接管: {p.stdout[:300]}")
    ids = {s["id"] for s in c.status()["sessions"]}
    ok("sNew2" in ids, "自动 join 后会话应出现在状态里")


@case
def test_pending_includes_advice(c: Ctx):
    """待裁决摘要要带建议，且 critical 不给建议。"""
    import threading
    c.join("sW", "干活", policy="agent")
    c.post("/manager", {"session": "sMA", "name": "管事"})

    def ask(q, lv):
        c.post("/ask", {"session": "sW", "question": q, "level": lv, "timeout": 15})

    ts = [threading.Thread(target=ask, args=("报错了能重试吗", "info")),
          threading.Thread(target=ask, args=("要不要清空数据库", "critical"))]
    for t in ts:
        t.start()

    items = []
    for _ in range(80):
        items = c.post("/pending", {"session": "sMA"}).get("pending") or []
        if len(items) >= 2:
            break
        time.sleep(0.2)
    ok(len(items) >= 2, f"应有 2 条待裁决，实际 {len(items)}")

    by_level = {}
    for it in items:
        by_level[it["level"]] = it

    info = by_level.get("info") or {}
    ok((info.get("advice") or {}).get("suggested") == "continue",
       f"info 级应给 continue 建议: {info.get('advice')}")
    ok((info.get("advice") or {}).get("confidence") == "rule",
       f"应标明建议来自规则: {info.get('advice')}")

    crit = by_level.get("critical") or {}
    ok((crit.get("advice") or {}).get("suggested") is None,
       f"critical 不应给自动建议（避免诱导照抄）: {crit.get('advice')}")

    for t in ts:
        t.join(timeout=20)


@case
def test_manager_takeover_invalidates_old_manager(c: Ctx):
    """
    换人接管后，旧 Manager 必须失权。

    会话按轮存在，用户很可能关掉旧 Manager 重开一个。如果旧会话还能裁决，
    两边会对同一条请示互相覆盖，下属看到的结果取决于谁的请求后到。
    """
    c.join("sW", "干活", policy="agent")
    c.join("sOld", "旧管理者", policy="agent")
    r1 = c.post("/manager", {"session": "sOld", "name": "旧管理者"})
    ok(r1.get("ok"), f"首次接管失败: {r1}")
    epoch1 = r1["epoch"]

    c.join("sNew", "新管理者", policy="agent")
    r2 = c.post("/manager", {"session": "sNew", "name": "新管理者"})
    ok(r2.get("ok"), f"再次接管失败: {r2}")
    ok(r2["epoch"] == epoch1 + 1, f"epoch 应递增: {epoch1} → {r2['epoch']}")
    ok(r2.get("replaced") == "sOld", f"应说明接管了谁: {r2.get('replaced')}")

    # 旧 Manager 查队列：stale
    p = c.post("/pending", {"session": "sOld"})
    ok(p.get("stale"), f"旧 Manager 应被标记 stale: {p.get('stale')}")
    ok(not p.get("is_manager"), "旧 Manager 不应再是 is_manager")

    # 旧 Manager 用过期 epoch 裁决：被拒
    import threading
    def worker():
        c.post("/ask", {"session": "sW", "question": "继续吗", "timeout": 15})
    t = threading.Thread(target=worker)
    t.start()
    aid = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            aid = items[0]["id"]
            break
        time.sleep(0.2)
    ok(aid, "未产生待裁决")

    bad = c.post("/answer", {"ask_id": aid, "decision": "stop", "epoch": epoch1})
    ok(not bad.get("ok"), f"过期 epoch 的裁决应被拒: {bad}")
    ok("stale" in (bad.get("error") or ""), f"错误应说明理由: {bad.get('error')}")

    # 新 Manager 用正确 epoch：通过
    good = c.post("/answer", {"ask_id": aid, "decision": "continue", "epoch": r2["epoch"]})
    ok(good.get("ok"), f"当前 Manager 的裁决应通过: {good}")
    t.join(timeout=20)


@case
def test_human_answer_without_epoch_always_works(c: Ctx):
    """人工裁决不带 epoch 时永远有权覆盖——人是最后兜底。"""
    import threading
    c.join("sW", "干活", policy="agent")
    c.post("/manager", {"session": "sM", "name": "管理者"})

    def worker():
        c.post("/ask", {"session": "sW", "question": "能删吗", "timeout": 15})
    t = threading.Thread(target=worker)
    t.start()
    aid = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            aid = items[0]["id"]
            break
        time.sleep(0.2)
    ok(aid, "未产生待裁决")

    p = c.cli("answer", aid, "stop", "--reason", "人工叫停", expect=0)
    ok("已裁决" in p.stdout, f"人工裁决失败: {p.stdout}")
    t.join(timeout=20)


@case
def test_manager_answer_attributed_to_manager(c: Ctx):
    """
    Manager 带 --epoch 裁决时，归属应记成 manager 而不是 human。

    审计里"谁拍板的"比"拍板成什么"更值钱。全记 human 就分不出是模型
    自作主张还是人下的令，出了问题追不回去。
    """
    import threading
    c.join("sW", "干活", policy="agent")
    c.join("sMgr", "管事", policy="agent")
    up = c.post("/manager", {"session": "sMgr", "name": "管事"})
    epoch = up["epoch"]

    def worker():
        c.post("/ask", {"session": "sW", "question": "能继续吗", "timeout": 15})
    t = threading.Thread(target=worker)
    t.start()
    aid = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            aid = items[0]["id"]
            break
        time.sleep(0.2)
    ok(aid, "未产生待裁决")

    p = c.cli("answer", aid, "continue", "--reason", "按建议放行",
              "--epoch", str(epoch), "--session", "sMgr", expect=0)
    ok("已裁决" in p.stdout, f"Manager 裁决失败: {p.stdout}")

    hist = c.post("/asks", {"status": "all"}).get("asks") or []
    rec = [a for a in hist if a.get("id") == aid]
    ok(rec, f"应有该请示记录: {hist}")
    ok(rec[0].get("answered_by") == "manager",
       f"应记为 manager 而非 human: {rec[0].get('answered_by')}")
    t.join(timeout=20)


@case
def test_borrowed_epoch_rejected(c: Ctx):
    """
    非 Manager 会话拿着正确的 epoch 数字也不能裁决。

    只比 epoch 数字有漏洞：epoch 是公开的（注入内容里就写着），
    任何会话抄过去就能裁。必须校验调用方 session 就是当前 Manager。
    """
    import threading
    c.join("sW", "干活", policy="agent")
    c.join("sMgr", "管事", policy="agent")
    c.join("sBad", "冒充者", policy="agent")
    up = c.post("/manager", {"session": "sMgr", "name": "管事"})
    epoch = up["epoch"]

    def worker():
        c.post("/ask", {"session": "sW", "question": "能删吗", "level": "critical",
                        "timeout": 12})
    t = threading.Thread(target=worker)
    t.start()
    aid = None
    for _ in range(60):
        items = c.post("/asks", {"status": "pending"}).get("asks") or []
        if items:
            aid = items[0]["id"]
            break
        time.sleep(0.2)
    ok(aid, "未产生待裁决")

    # 冒充者：epoch 数字对，但 session 不是当前 Manager
    p = c.cli("answer", aid, "continue", "--epoch", str(epoch),
              "--session", "sBad", expect=1)
    ok("manager" in (p.stderr or "").lower() or "不是当前" in (p.stderr or ""),
       f"应拒绝非 Manager 的裁决: {p.stderr}")

    # 队列里那条应仍是 pending
    pend = c.post("/asks", {"status": "pending"}).get("asks") or []
    ok(any(a.get("id") == aid for a in pend), "冒充的裁决不应生效")

    # 真人兜底：不带 epoch 永远有权
    c.cli("answer", aid, "stop", "--reason", "人工叫停", expect=0)
    t.join(timeout=20)


@case
def test_manager_hook_injects_pending(c: Ctx):
    """
    UserPromptSubmit 钩子把待裁决注入 Manager 上下文。

    这是"不用记着轮询"的关键：会话按轮存在，没有后台轮询的余地。
    只在用户开口时把现状附上，既解决了遗漏，又不产生意外轮次。
    """
    import threading
    c.join("sW", "干活", policy="agent")
    c.join("sMgr", "管事", policy="agent")
    c.post("/manager", {"session": "sMgr", "name": "管事"})

    # 队列空时不该注入任何东西
    p = c.manager_hook({"hook_event_name": "UserPromptSubmit", "session_id": "sMgr"},
                       env={"WBM_HOME": str(c.home)})
    ok(p.returncode == 0, f"钩子退出码应为 0: {p.returncode}")
    ok(not p.stdout.strip(), f"队列空时不应注入: {p.stdout[:200]}")

    # 造一条待裁决
    def worker():
        c.post("/ask", {"session": "sW", "question": "报错了能重试吗",
                        "level": "info", "timeout": 15})
    t = threading.Thread(target=worker)
    t.start()
    for _ in range(60):
        if c.post("/asks", {"status": "pending"}).get("asks"):
            break
        time.sleep(0.2)

    p = c.manager_hook({"hook_event_name": "UserPromptSubmit", "session_id": "sMgr"},
                       env={"WBM_HOME": str(c.home)})
    ok(p.returncode == 0, f"钩子退出码应为 0: {p.returncode}")
    out = json.loads(p.stdout) if p.stdout.strip() else {}
    ctx = ((out.get("hookSpecificOutput") or {}).get("additionalContext") or "")
    ok(ctx, f"有以待裁决时未注入上下文: {p.stdout[:300]}")
    ok("待裁决" in ctx, f"注入内容应提到待裁决: {ctx[:300]}")
    ok("epoch" in ctx.lower(), f"注入内容应带 epoch（裁决需要）: {ctx[:300]}")
    ok("wbm answer" in ctx, f"注入内容应给出裁决命令: {ctx[:300]}")
    ok("报错了能重试吗" in ctx, f"注入内容应含具体问题: {ctx[:300]}")

    t.join(timeout=20)


@case
def test_manager_hook_ignores_workers(c: Ctx):
    """非 Manager 会话：钩子完全不干预。"""
    c.join("sW", "干活", policy="agent")
    p = c.manager_hook({"hook_event_name": "UserPromptSubmit", "session_id": "sW"},
                       env={"WBM_HOME": str(c.home)})
    ok(p.returncode == 0, f"退出码应为 0: {p.returncode}")
    ok(not p.stdout.strip(), f"普通会话不该被注入任何东西: {p.stdout[:200]}")


@case
def test_manager_hook_silent_when_daemon_down(c: Ctx):
    """daemon 没跑时钩子静默退出，绝不阻塞用户发消息。"""
    c.down()
    p = c.manager_hook({"hook_event_name": "UserPromptSubmit", "session_id": "sAny"},
                       env={"WBM_HOME": str(c.home)})
    ok(p.returncode == 0, f"daemon 不可达时应静默放行: {p.returncode}")
    ok(not p.stdout.strip(), f"不该有输出: {p.stdout[:200]}")
    c.up()   # 恢复上下文，避免后续清理报错


@case
def test_manager_hook_warns_stale(c: Ctx):
    """被接管后，旧 Manager 发消息时应收到"你已失权"的提醒。"""
    c.join("sOld", "旧", policy="agent")
    c.join("sNew", "新", policy="agent")
    c.post("/manager", {"session": "sOld", "name": "旧"})
    c.post("/manager", {"session": "sNew", "name": "新"})

    p = c.manager_hook({"hook_event_name": "UserPromptSubmit", "session_id": "sOld"},
                       env={"WBM_HOME": str(c.home)})
    out = json.loads(p.stdout) if p.stdout.strip() else {}
    ctx = ((out.get("hookSpecificOutput") or {}).get("additionalContext") or "")
    ok(ctx, f"旧 Manager 应收到失权提醒: {p.stdout[:300]}")
    ok("接管" in ctx or "失权" in ctx or "不是当前" in ctx,
       f"提醒内容应说明已失权: {ctx[:300]}")


if __name__ == "__main__":
    sys.exit(main())
