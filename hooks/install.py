#!/usr/bin/env python3
"""
把 wbm 的 PreToolUse hook 装进 WorkBuddy/CodeBuddy 的 settings.json。

用法：
    python hooks/install.py                 # 预览要写入的内容，不落盘
    python hooks/install.py --write         # 写入用户级 settings.json
    python hooks/install.py --write --scope project
    python hooks/install.py --write --strict   # 严格模式（daemon 挂了也拦截）
    python hooks/install.py --uninstall     # 移除 wbm 的 hook

只增删 wbm 自己那一条，不碰其他 hooks。写入前会备份成 settings.json.bak。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

HOOK_SCRIPT = Path(__file__).resolve().parent / "wbm_hook.py"
# 第二个钩子：把待裁决注入 Manager 会话的上下文，让它不用被提醒就看得见队列
MANAGER_SCRIPT = Path(__file__).resolve().parent / "wbm_manager_hook.py"
MARKER = "wbm_hook.py"          # 用它识别"这条是我们加的"
MANAGER_MARKER = "wbm_manager_hook.py"

MATCHER = "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Agent|Task"


def settings_path(scope: str) -> Path:
    if scope == "project":
        return Path(os.environ.get("CODEBUDDY_PROJECT_DIR") or os.getcwd()) / \
            ".codebuddy" / "settings.json"
    return Path(os.environ.get("WORKBUDDY_HOME") or (Path.home() / ".workbuddy")) / "settings.json"


def load(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"读取 {path} 失败：{exc}", file=sys.stderr)
        sys.exit(1)


def is_ours(entry: dict) -> bool:
    for h in entry.get("hooks") or []:
        cmd = str(h.get("command") or "")
        if MARKER in cmd or MANAGER_MARKER in cmd:
            return True
    return False


def build_entry(strict: bool) -> dict:
    # 路径含空格时引号包住；Windows 下反斜杠会被 JSON 正确转义
    cmd = f'python "{HOOK_SCRIPT}"'
    if strict:
        cmd += " --strict"
    return {
        "matcher": MATCHER,
        "hooks": [{"type": "command", "command": cmd}],
    }


def build_manager_entry() -> dict:
    """UserPromptSubmit 钩子：无 matcher（该事件没有工具维度）。"""
    return {
        "hooks": [{"type": "command", "command": f'python "{MANAGER_SCRIPT}"'}],
    }


def main() -> int:
    args = sys.argv[1:]
    write = "--write" in args
    uninstall = "--uninstall" in args
    strict = "--strict" in args
    scope = "user"
    if "--scope" in args:
        i = args.index("--scope")
        if i + 1 < len(args):
            scope = args[i + 1]

    path = settings_path(scope)
    cfg = load(path)

    hooks = cfg.setdefault("hooks", {})
    pre = hooks.get("PreToolUse")
    if not isinstance(pre, list):
        pre = []
    ups = hooks.get("UserPromptSubmit")
    if not isinstance(ups, list):
        ups = []

    # 先摘掉旧的 wbm 条目，保证幂等
    pre = [e for e in pre if not is_ours(e)]
    ups = [e for e in ups if not is_ours(e)]

    if uninstall:
        if pre:
            hooks["PreToolUse"] = pre
        else:
            hooks.pop("PreToolUse", None)
        if ups:
            hooks["UserPromptSubmit"] = ups
        else:
            hooks.pop("UserPromptSubmit", None)
        if not hooks:
            cfg.pop("hooks", None)
        action = "移除"
    else:
        pre.append(build_entry(strict))
        hooks["PreToolUse"] = pre
        ups.append(build_manager_entry())
        hooks["UserPromptSubmit"] = ups
        action = "安装"

    pretty = json.dumps(cfg, ensure_ascii=False, indent=2)

    print(f"目标文件：{path}")
    print(f"模式：{action}" + ("（严格）" if strict and not uninstall else ""))
    print(f"hook 脚本：{HOOK_SCRIPT}")
    print(f"注入脚本：{MANAGER_SCRIPT}")
    print()
    print("--- 变更后的 hooks 段 ---")
    print(json.dumps(cfg.get("hooks") or {}, ensure_ascii=False, indent=2))

    if not write:
        print()
        print("这是预览，没有落盘。确认无误后加 --write 执行。")
        return 0

    if path.exists():
        bak = path.with_suffix(".json.bak")
        shutil.copy2(path, bak)
        print(f"\n已备份：{bak}")

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(pretty, encoding="utf-8")
    print(f"已写入：{path}")
    print()
    print("注意：settings.json 的变更通常需要重启会话（或重新打开任务）才生效。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
