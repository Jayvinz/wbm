#!/usr/bin/env python3
"""
events —— 进程内事件总线。

为什么需要它
------------
Web 面板要"实时"，就不能靠轮询整个状态。做法是：所有状态变更都往总线
发一条事件，SSE 端点把事件推给浏览器。轮询只能看到结果，事件流能看到过程。

同时事件流天然就是回放素材：一条通话从 ringing 到 closed 的每一步都在里面。
"""
from __future__ import annotations

import json
import threading
import time
from collections import deque

MAX_EVENTS = 2000  # 环形缓冲，防止长期运行吃满内存


class Bus:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._seq = 0
        self._events: deque[dict] = deque(maxlen=MAX_EVENTS)
        self._subs: list[threading.Condition] = []

    def publish(self, kind: str, **payload) -> dict:
        with self._lock:
            self._seq += 1
            ev = {"seq": self._seq, "ts": time.time(), "kind": kind, **payload}
            self._events.append(ev)
            subs = list(self._subs)
        for cond in subs:
            try:
                with cond:
                    cond.notify_all()
            except Exception:
                pass
        return ev

    def since(self, seq: int) -> list[dict]:
        with self._lock:
            return [e for e in self._events if e["seq"] > seq]

    def tail(self, n: int = 100) -> list[dict]:
        with self._lock:
            items = list(self._events)
        return items[-n:]

    def subscribe(self) -> threading.Condition:
        cond = threading.Condition()
        with self._lock:
            self._subs.append(cond)
        return cond

    def unsubscribe(self, cond: threading.Condition) -> None:
        with self._lock:
            try:
                self._subs.remove(cond)
            except ValueError:
                pass

    def stream(self, start_seq: int, stop_event: threading.Event | None = None):
        """生成器：从 start_seq 之后开始，持续产出事件。供 SSE 使用。"""
        cond = self.subscribe()
        cursor = start_seq
        try:
            while True:
                if stop_event is not None and stop_event.is_set():
                    break
                batch = self.since(cursor)
                if batch:
                    for ev in batch:
                        cursor = ev["seq"]
                        yield ev
                    continue
                with cond:
                    cond.wait(timeout=15.0)
                if not self.since(cursor):
                    yield {"seq": cursor, "ts": time.time(), "kind": "ping"}
        finally:
            self.unsubscribe(cond)


BUS = Bus()


def sse_format(ev: dict) -> bytes:
    """SSE 帧格式。"""
    etype = ev.get("kind") or "message"
    data = json.dumps(ev, ensure_ascii=False)
    return f"id: {ev.get('seq', 0)}\nevent: {etype}\ndata: {data}\n\n".encode("utf-8")
