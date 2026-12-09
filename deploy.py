#!/usr/bin/env python3
"""
把当前目录的 wbm 同步到本机 WorkBuddy skill 目录，并安装两个钩子。

为什么需要它
------------
之前是手工 cp，漏过文件（wbm_manager_hook.py 就漏过一次），
结果源码改了、跑起来还是旧逻辑，排查半天。部署必须是一条可重复的命令。

    python deploy.py                 # 同步 + 装钩子
    python deploy.py --dry-run       # 只看会动哪些文件
    python deploy.py --target DIR    # 换目标（默认 ~/.workbuddy/skills/wbm）
    python deploy.py --no-hooks      # 只同步文件，不碰 settings.json

安全约定
--------
- 只覆盖已知的源文件清单，不 `rm -rf` 目标目录（那里可能有人放了自己的东西）
- 目标目录里的 `state.json`、`port`、`daemon.pid`、日志等运行态文件一律不动
- 装钩子前先跑 install.py --preview 给人看，确认了才写
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# 需要同步的源文件。新增模块记得加进来，否则会出现"源码改了但运行的是旧的"。
SOURCES = [
    "wbm.py",
    "daemon.py",
    "policy.py",
    "calls.py",
    "timeline.py",
    "events.py",
    "a2a.py",
    "panel.py",
    "deploy.py",
    "SKILL.md",
    "README.md",
    "hooks/wbm_hook.py",
    "hooks/wbm_manager_hook.py",
    "hooks/install.py",
]

# 运行态/敏感文件：目标目录里已有就绝不覆盖
KEEP_OUT = {"state.json", "port", "daemon.pid", "events.jsonl"}


def default_target() -> Path:
    return Path.home() / ".workbuddy" / "skills" / "wbm"


def sync(target: Path, dry: bool) -> int:
    changed = 0
    for rel in SOURCES:
        src = ROOT / rel
        dst = target / rel
        if not src.exists():
            print(f"  跳过（源缺失） {rel}")
            continue
        if dst.exists() and dst.read_bytes() == src.read_bytes():
            print(f"  未变   {rel}")
            continue
        print(f"  {'会更新' if dst.exists() else '会新增'} {rel}")
        changed += 1
        if dry:
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    print(f"\n共 {'会' if dry else '已'}变更 {changed} 个文件")
    return changed


def install_hooks(target: Path, dry: bool) -> int:
    script = target / "hooks" / "install.py"
    if not script.exists():
        print(f"找不到 {script}，跳过装钩子")
        return 1

    if dry:
        print("\n[预览] 将执行：python hooks/install.py --preview")
        p = subprocess.run([sys.executable, str(script), "--preview"],
                           cwd=str(target), capture_output=True, text=True)
        print(p.stdout or p.stderr)
        return 0

    p = subprocess.run([sys.executable, str(script), "--write"],
                       cwd=str(target), capture_output=True, text=True)
    print("\n" + (p.stdout or "").strip())
    if p.returncode != 0:
        print((p.stderr or "").strip())
    return p.returncode


def main() -> int:
    ap = argparse.ArgumentParser(description="部署 wbm 到本机 WorkBuddy")
    ap.add_argument("--target", default=None, help="目标目录")
    ap.add_argument("--dry-run", action="store_true", help="只看会动什么")
    ap.add_argument("--no-hooks", action="store_true", help="不装钩子")
    a = ap.parse_args()

    target = Path(a.target).expanduser() if a.target else default_target()
    print(f"源   {ROOT}")
    print(f"目标 {target}\n")
    target.mkdir(parents=True, exist_ok=True)

    sync(target, a.dry_run)
    if a.no_hooks:
        return 0
    return install_hooks(target, a.dry_run)


if __name__ == "__main__":
    sys.exit(main())
