"""真机验证：系统「另存为」对话框是否属于 Reader 主窗口并激活在前。

做法：先用 notes API 造一条笔记，再在后台线程发 `export?save=1&dialog=1`
（这个请求会阻塞在对话框上），主线程枚举桌面窗口，检查：

  1. 存在标题为「导出笔记」的 #32770 对话框；
  2. 它的 owner（GetWindow GW_OWNER）== Reader 主窗口的 hwnd —— 这条最关键，
     没有 owner 就是"无主窗口"，会被主窗口盖住；
  3. 它是不是当前前台窗口。

检查完用 WM_CLOSE 关掉，请求返回 cancelled，不落盘。

用法：python _build/n6_dialog_probe.py --base http://127.0.0.1:PORT --token XYZ
"""

from __future__ import annotations

import argparse
import ctypes
import json
import sys
import threading
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service import native_dialog as nd  # noqa: E402

_WM_CLOSE = 0x0010
_GW_OWNER = 4


def _api(base: str, token: str, path: str, method: str = "GET", payload=None, timeout=30):
    data = None
    headers = {"X-Reader-Token": token}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(base + path, data=data, method=method, headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as response:
        body = response.read().decode("utf-8")
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        return {"raw": body}


def _reader_pid() -> int | None:
    import subprocess

    result = subprocess.run(
        ["tasklist", "/FI", "IMAGENAME eq Reader.exe", "/FO", "CSV", "/NH"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    for line in result.stdout.splitlines():
        parts = [part.strip('"') for part in line.split('","')]
        if parts and parts[0].strip('"').lower() == "reader.exe":
            return int(parts[1])
    return None


def _find_dialog() -> int | None:
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetClassNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
    found: list[int] = []

    @ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    def collect(hwnd, _param):
        cls = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(hwnd, cls, 64)
        if cls.value != "#32770":
            return 1
        title = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title, 256)
        if "导出" in title.value and user32.IsWindowVisible(hwnd):
            found.append(hwnd)
        return 1

    user32.EnumWindows(collect, None)
    return found[0] if found else None


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--token", required=True)
    args = parser.parse_args(argv[1:])

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    user32.GetWindow.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    user32.GetWindow.restype = ctypes.c_void_p
    user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    user32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p]

    pid = _reader_pid()
    reader_windows = nd._visible_windows(pid) if pid else []
    print(f"Reader pid={pid} 窗口={reader_windows}")
    if not reader_windows:
        print("没有找到 Reader 主窗口，先启动应用再跑本脚本")
        return 2
    main_window = reader_windows[0]

    note = _api(args.base, args.token, "/api/notes", method="POST", payload={
        "title": "对话框验证", "body": "用于验证另存为对话框的属主与前置状态。",
    })
    note_id = (note.get("note") or {}).get("id")
    if not note_id:
        print("创建笔记失败：", note)
        return 2
    print(f"笔记 id={note_id}")

    result: dict = {}

    def export():
        try:
            result["body"] = _api(
                args.base, args.token, f"/api/notes/{note_id}/export?save=1&dialog=1", timeout=120
            )
        except Exception as exc:  # noqa: BLE001
            result["error"] = f"{type(exc).__name__}: {exc}"

    worker = threading.Thread(target=export, daemon=True)
    worker.start()

    dialog = None
    for _ in range(60):
        time.sleep(0.5)
        dialog = _find_dialog()
        if dialog:
            break
    if not dialog:
        print("✗ 3 秒内没等到「导出笔记」对话框")
        worker.join(timeout=5)
        print("请求结果：", result)
        return 1

    time.sleep(0.8)  # 给系统一点时间完成激活
    owner = user32.GetWindow(dialog, _GW_OWNER)
    foreground = user32.GetForegroundWindow()
    title = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(dialog, title, 256)

    print(f"对话框 hwnd={dialog} 标题={title.value!r}")
    print(f"  owner        = {owner}  (Reader 主窗口 {main_window})")
    print(f"  前台窗口     = {foreground}")
    print(f"  owner 命中   = {owner == main_window}")
    print(f"  当前在前台   = {foreground == dialog}")

    user32.PostMessageW(dialog, _WM_CLOSE, None, None)
    worker.join(timeout=30)
    print("请求结果：", result)

    ok = owner == main_window and foreground == dialog
    print("结论：", "通过" if ok else "不通过")
    _api(args.base, args.token, f"/api/notes/{note_id}", method="DELETE")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
