"""源码测试服务的启动器。

为什么不用批处理直接起服务：
  批处理里 `start "" /min python -m reader_service > 日志` 这种写法，
  重定向实际作用在 start 自身，被启动的程序拿不到输出，日志是空的；
  而用 start /b 又会让服务成为同组子进程，窗口一关就被连带杀掉
  （用户那边表现成"无法打开 PDF"）。

所以拆成这个 Python 启动器，它负责三件互相独立的事：
  1. 用独立进程组起服务，并把 stdout 写进日志文件；
  2. 等日志里出现 READY 行，拿到带 token 的地址；
  3. 用 Edge 的 --app 模式打开（独立窗口，无地址栏）。

服务进程用 DETACHED_PROCESS 启动，本脚本退出不会影响它。
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]

# Windows 进程创建标志：让子进程脱离当前控制台，父进程退出不受影响
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_NO_WINDOW = 0x08000000


def log(message: str) -> None:
    print(f"[启动器] {message}", flush=True)


def find_edge() -> str | None:
    for path in EDGE_CANDIDATES:
        if Path(path).exists():
            return path
    return None


def port_in_use(port: int) -> bool:
    import socket

    with socket.socket() as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def kill_port(port: int) -> None:
    """结束占用端口的进程（仅本机测试端口，不碰其他）。"""
    try:
        out = subprocess.run(
            ["netstat", "-ano"], capture_output=True, text=True, timeout=10
        ).stdout
    except Exception:
        return

    pids = set()
    for line in out.splitlines():
        if f":{port}" in line and "LISTENING" in line:
            parts = line.split()
            if parts:
                pids.add(parts[-1])

    for pid in pids:
        subprocess.run(["taskkill", "/PID", pid, "/F"],
                       capture_output=True, timeout=10)
        log(f"已结束旧进程 PID {pid}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", required=True, help="venv 里的 python.exe")
    parser.add_argument("--root", required=True, help="408-guided-reader 根目录")
    parser.add_argument("--data", required=True, help="书库数据目录")
    parser.add_argument("--port", type=int, default=8899)
    parser.add_argument("--log", help="日志路径（默认放临时目录）")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    if port_in_use(args.port):
        log(f"端口 {args.port} 已被占用，先结束旧进程")
        kill_port(args.port)
        time.sleep(1.5)

    log_path = Path(args.log) if args.log else Path(
        os.environ.get("TEMP", ".")) / f"reader-src-{args.port}.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text("", encoding="utf-8")

    cmd = [
        args.python, "-m", "reader_service",
        "--data-dir", args.data,
        "--port", str(args.port),
        "--no-open",
    ]

    log(f"启动服务：端口 {args.port}")
    log(f"数据目录：{args.data}")
    log(f"日志文件：{log_path}")

    # 独立进程组 + 无控制台窗口：本脚本退出后服务继续运行
    with open(log_path, "w", encoding="utf-8", buffering=1) as log_file:
        proc = subprocess.Popen(
            cmd,
            cwd=args.root,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
        )

    log(f"服务进程 PID {proc.pid}")

    # 等 READY（带 token 的地址）
    url = None
    deadline = time.time() + 60
    while time.time() < deadline:
        try:
            text = log_path.read_text(encoding="utf-8", errors="ignore")
            match = re.search(r"^READY\s+(\S+)", text, re.MULTILINE)
            if match:
                url = match.group(1)
                break
        except FileNotFoundError:
            pass

        if proc.poll() is not None:
            log("服务进程提前退出，日志最后 20 行：")
            try:
                tail = log_path.read_text(encoding="utf-8", errors="ignore").splitlines()[-20:]
                for line in tail:
                    print("   ", line)
            except Exception:
                pass
            return 1
        time.sleep(0.4)

    if not url:
        log("等待超时，未拿到访问地址。")
        return 1

    log("服务已就绪")

    if not args.no_browser:
        edge = find_edge()
        if edge:
            subprocess.Popen([edge, f"--app={url}", "--window-size=1600,1000"],
                             creationflags=DETACHED_PROCESS)
            log("已用 Edge 独立窗口打开")
        else:
            os.startfile(url)  # type: ignore[attr-defined]
            log("已用系统浏览器打开")

    print()
    print(f"  访问地址：{url}")
    print(f"  停止服务：运行「停止测试服务.bat」，或结束 PID {proc.pid}")
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
