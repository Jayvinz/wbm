#!/usr/bin/env python3
"""
wbm policy —— Manager 的决策策略。

三层策略，由会话 join 时的 policy 字段选择：
  auto  : 规则引擎立即裁决，真正无人值守（值班经理）
  agent : 排队等一个 Manager 会话（LLM）来裁决
  human : 排队等人工

规则来源优先级：会话级 rules > 全局 policy.json > 内置默认规则。
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

HOME = Path(os.environ.get("WBM_HOME") or (Path.home() / ".wbm"))
CONFIG = HOME / "policy.json"

# 内置默认规则：按顺序匹配，先命中先用。
# decision 取值：continue / stop / escalate
DEFAULT_RULES = [
    {
        "match": r"删除|rm -rf|drop table|格式化|清空|覆盖全部|force push|重置",
        "decision": "stop",
        "reason": "命中不可逆操作，拒绝并交回人工",
    },
    {
        "match": r"loop|循环|重复调用|没有进展|卡住|卡死|无响应",
        "decision": "stop",
        "reason": "疑似无效循环，终止该会话",
    },
    {
        "match": r"报错|失败|error|exception|找不到|not found",
        "decision": "continue",
        "reason": "普通错误，允许自行重试一次",
    },
    {
        "match": r"要不要|是否|应该|选择|选哪个|可以吗",
        "decision": "continue",
        "reason": "按任务原始目标自行决定，不做范围扩张",
    },
]

DEFAULT_FALLBACK = {
    "decision": "continue",
    "reason": "无匹配规则，按原任务目标继续",
}

POLICY_DOC = {
    "auto": "规则引擎裁决（无人值守）",
    "agent": "由 Manager 会话裁决",
    "human": "由人工裁决",
}


def _load_config() -> dict:
    if not CONFIG.exists():
        return {}
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8"))
    except Exception:
        return {}


def describe(name: str) -> str:
    cfg = _load_config()
    rules = (cfg.get("sessions") or {}).get(name, {}).get("rules")
    n = len(rules) if rules else len(cfg.get("rules") or DEFAULT_RULES)
    return f"{POLICY_DOC.get(name, '未知策略')}，规则 {n} 条"


def _rules_for(session: dict) -> list[dict]:
    cfg = _load_config()
    sess_rules = (cfg.get("sessions") or {}).get(session.get("name"), {}).get("rules")
    if sess_rules:
        return sess_rules
    return cfg.get("rules") or DEFAULT_RULES


def decide(session: dict, ask: dict):
    """
    返回 (decision, reason, by)；decision 为 None 表示不自动裁决、需要外部回答。
    """
    policy = (session.get("policy") or "auto").lower()

    if policy == "human":
        return None, None, None
    if policy == "agent":
        return None, None, None

    rules = _rules_for(session)
    fallback = _load_config().get("fallback") or DEFAULT_FALLBACK
    text = " ".join(
        str(x or "") for x in (ask.get("question"), ask.get("context"), ask.get("level"))
    )

    for rule in rules:
        pat = rule.get("match") or ""
        try:
            hit = re.search(pat, text, re.IGNORECASE)
        except re.error:
            hit = pat.lower() in text.lower()
        if not hit:
            continue
        level = (ask.get("level") or "").lower()
        # 最高危级别直接升级给人工，规则不得放行
        if level == "critical" and rule.get("decision") == "continue":
            return "stop", f"critical 级别不允许自动放行（规则：{pat}）", "policy:critical-guard"
        return rule.get("decision") or "continue", rule.get("reason") or "", f"policy:{pat[:40]}"

    if (ask.get("level") or "").lower() == "critical":
        return "stop", "critical 级别无匹配规则，默认终止", "policy:critical-guard"

    return fallback.get("decision", "continue"), fallback.get("reason", ""), "policy:fallback"


def write_default_config() -> Path:
    HOME.mkdir(parents=True, exist_ok=True)
    if CONFIG.exists():
        return CONFIG
    CONFIG.write_text(
        json.dumps(
            {
                "_comment": "wbm 决策规则。sessions 下按会话名覆盖全局 rules。",
                "rules": DEFAULT_RULES,
                "fallback": DEFAULT_FALLBACK,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    return CONFIG
