"""等源码服务就绪后，用 Edge 以独立窗口（--app）打开。

为什么单独一个脚本：
  启动脚本里的服务必须在前台跑（否则窗口一关就被连带杀掉，用户那边
  表现成"无法打开 PDF"）。但等服务和开浏览器又是一前一后两件事，
  放同一个批处理里只能靠 start /b 或嵌套 cmd，这两条路都有坑。

  于是拆开：批处理负责前台跑服务，本脚本负责等端口 + 拉浏览器。
  两者是独立进程，服务不会因为浏览器那边出错而受影响。

用法：
  python open_when_ready.py --port 8899 [--log 日志路径]
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_edge() -> str | None:
    for path in EDGE_CANDIDATES:
        if Path(path).exists():
            return path
    return None


def read_ready_url(log_path: Path, timeout: float) -> str | None:
    """从服务日志里找 READY 那一行的地址（带 token）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            text = log_path.read_text(encoding="utf-8", errors="ignore")
            match = re.search(r"^READY\s+(\S+)", text, re.MULTILINE)
            if match:
                return match.group(1)
        except FileNotFoundError:
            pass
        time.sleep(0.5)
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8899)
    parser.add_argument("--log", type=Path, default=None)
    parser.add_argument("--timeout", type=float, default=45.0)
    parser.add_argument("--width", default="1600,1000")
    args = parser.parse_args()

    url = None

    # 优先从日志抓带 token 的地址；没给日志就退化成不带 token 的根地址
    if args.log:
        url = read_ready_url(args.log, args.timeout)

    if not url:
        # 退路：等端口起监听，直接开根地址（服务端会自己补 token 引导页）
        import socket

        deadline = time.time() + args.timeout
        while time.time() < deadline:
            with socket.socket() as sock:
                sock.settimeout(0.5)
                if sock.connect_ex(("127.0.0.1", args.port)) == 0:
                    break
            time.sleep(0.5)
        else:
            print("[打开器] 等待服务超时，放弃打开浏览器。", file=sys.stderr)
            return 1
        url = f"http://127.0.0.1:{args.port}/"

    edge = find_edge()
    if edge:
        subprocess.Popen(
            [edge, f"--app={url}", f"--window-size={args.width}"],
            start_new_session=True,
        )
        print(f"[打开器] 已用 Edge 独立窗口打开：{url[:60]}...")
    else:
        os.startfile(url)  # type: ignore[attr-defined]
        print(f"[打开器] 已用系统浏览器打开：{url[:60]}...")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
