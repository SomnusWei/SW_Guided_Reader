"""手工验证对话框属主/前置：不打包也能看效果。

原理：真 sidecar 靠 `_ancestor_pids()` 找 Reader 窗口，本脚本的父进程是终端，
所以直接把祖先链替换成 Reader 的 PID（模拟 sidecar 的位置），再调 ask_save_path。
另起线程弹框（模态阻塞），主线程枚举桌面检查 owner 与前台状态，最后 WM_CLOSE。

用法：python _build/n5_dialog_manual.py --reader-pid 1234
"""

from __future__ import annotations

import argparse
import ctypes
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service import native_dialog as nd  # noqa: E402

_WM_CLOSE = 0x0010
_GW_OWNER = 4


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
        if "导出笔记" in title.value and user32.IsWindowVisible(hwnd):
            found.append(hwnd)
        return 1

    user32.EnumWindows(collect, None)
    return found[0] if found else None


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--reader-pid", type=int, required=True)
    args = parser.parse_args(argv[1:])

    windows = nd._visible_windows(args.reader_pid)
    print(f"Reader 窗口: {windows}")
    if not windows:
        print("没找到 Reader 主窗口")
        return 2
    main_window = windows[0]

    nd._ancestor_pids = lambda *a, **k: [args.reader_pid]  # type: ignore[assignment]

    result: dict = {}

    def show():
        try:
            result["chosen"] = nd.ask_save_path("对话框验证.md", "导出笔记")
        except Exception as exc:  # noqa: BLE001
            result["error"] = f"{type(exc).__name__}: {exc}"

    worker = threading.Thread(target=show, daemon=True)
    worker.start()

    dialog = None
    for _ in range(40):
        time.sleep(0.25)
        dialog = _find_dialog()
        if dialog:
            break
    if not dialog:
        print("✗ 没等到对话框")
        return 1

    time.sleep(0.8)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    user32.GetWindow.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    user32.GetWindow.restype = ctypes.c_void_p
    user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    user32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p]

    owner = user32.GetWindow(dialog, _GW_OWNER)
    foreground = user32.GetForegroundWindow()
    title = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(dialog, title, 256)
    print(f"对话框 hwnd={dialog} 标题={title.value!r}")
    print(f"  owner      = {owner}  (期望 {main_window})  命中={owner == main_window}")
    print(f"  前台窗口   = {foreground}  对话框在前台={foreground == dialog}")

    user32.PostMessageW(dialog, _WM_CLOSE, None, None)
    worker.join(timeout=20)
    print("调用结果:", result)
    ok = owner == main_window and foreground == dialog
    print("结论:", "通过" if ok else "不通过")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
