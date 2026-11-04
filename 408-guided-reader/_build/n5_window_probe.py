"""验证 Win32 窗口枚举：对指定 PID 找可见顶层窗口，并打印 owner/前台关系。

用法：python _build/n5_window_probe.py <pid> [pid...]
"""

from __future__ import annotations

import ctypes
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service import native_dialog as nd  # noqa: E402


def title(hwnd: int) -> str:
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    buffer = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(hwnd, buffer, 256)
    return buffer.value


def main(argv: list[str]) -> int:
    pids = [int(arg) for arg in argv[1:]]
    if not pids:
        print("用法：python n5_window_probe.py <pid> [pid...]")
        return 2
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    foreground = user32.GetForegroundWindow()
    print(f"前台窗口 hwnd={foreground}")
    for pid in pids:
        windows = nd._visible_windows(pid)
        print(f"pid={pid} 可见顶层窗口 {len(windows)} 个")
        for hwnd in windows[:5]:
            print(f"   hwnd={hwnd} title={title(hwnd)!r} is_foreground={hwnd == foreground}")
    print("_owner_window() ->", nd._owner_window())
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
