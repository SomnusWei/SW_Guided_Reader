"""Windows 原生「另存为」对话框（ctypes comdlg32，无第三方依赖）。

桌面外壳下导出笔记时，用户不一定有默认「下载」文件夹（可能被移走或重定向），
所以由本地服务弹一个系统另存为对话框让用户自选保存位置。冻结包里 ctypes
运行时加载 comdlg32.dll，无需 PyInstaller 额外配置。非 Windows 返回 None，
调用方自行回落到「下载」文件夹通道。

**为什么必须指定 owner 窗口**：sidecar 是 Reader.exe 的子进程，自己没有任何
窗口。早期版本 `hwndOwner = None`，对话框就成了"无主"窗口——它虽然能弹出来，
但（1）不模态于 Reader，主窗口仍可点；（2）任务栏上看不到它抢到焦点，实际上
常被 Reader 主窗口盖在下面，用户以为"没反应"。现在按父进程 PID 找到 Reader
的顶层窗口作为 owner，并先把它拉到前台，对话框才会顶着主窗口出现。
"""

from __future__ import annotations

import ctypes
import os
from pathlib import Path

_OFN_OVERWRITEPROMPT = 0x0002
_OFN_HIDEREADONLY = 0x0004
_OFN_NOCHANGEDIR = 0x0008
_OFN_PATHMUSTEXIST = 0x0800
_OFN_FILEMUSTEXIST = 0x1000

_GW_OWNER = 4
_GWL_EXSTYLE = -20
_WS_EX_TOOLWINDOW = 0x00000080
_SW_RESTORE = 9
# 往上找几层父进程：sidecar 直接由 Reader.exe spawn，但安装器/便携启动器
# 中间可能夹一层壳，找 4 层足够，再多就是 explorer 了。
_MAX_ANCESTOR_DEPTH = 4


class _OPENFILENAMEW(ctypes.Structure):
    _fields_ = [
        ("lStructSize", ctypes.c_ulong),
        ("hwndOwner", ctypes.c_void_p),
        ("hInstance", ctypes.c_void_p),
        ("lpstrFilter", ctypes.c_wchar_p),
        ("lpstrCustomFilter", ctypes.c_wchar_p),
        ("nMaxCustFilter", ctypes.c_ulong),
        ("nFilterIndex", ctypes.c_ulong),
        ("lpstrFile", ctypes.c_wchar_p),
        ("nMaxFile", ctypes.c_ulong),
        ("lpstrFileTitle", ctypes.c_wchar_p),
        ("nMaxFileTitle", ctypes.c_ulong),
        ("lpstrInitialDir", ctypes.c_wchar_p),
        ("lpstrTitle", ctypes.c_wchar_p),
        ("Flags", ctypes.c_ulong),
        ("nFileOffset", ctypes.c_ushort),
        ("nFileExtension", ctypes.c_ushort),
        ("lpstrDefExt", ctypes.c_wchar_p),
        ("lCustData", ctypes.c_void_p),
        ("lpfnHook", ctypes.c_void_p),
        ("lpTemplateName", ctypes.c_wchar_p),
        ("pvReserved", ctypes.c_void_p),
        ("dwReserved", ctypes.c_ulong),
        ("FlagsEx", ctypes.c_ulong),
    ]


def _initial_dir() -> str | None:
    """对话框初始目录：优先「下载」，其次用户主目录。"""
    downloads = Path.home() / "Downloads"
    candidate = downloads if downloads.is_dir() else Path.home()
    return str(candidate) if candidate.is_dir() else None


class DialogUnavailable(RuntimeError):
    """当前环境无法弹出「另存为」对话框（非 Windows / 缺 comdlg32）。"""


def _user32():
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    user32.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    user32.GetWindowThreadProcessId.restype = ctypes.c_ulong
    # EnumWindows 的第二个参数是函数指针，别声明成 c_void_p——ctypes 会拒绝转换。
    user32.EnumWindows.restype = ctypes.c_int
    user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
    user32.GetWindowTextLengthW.argtypes = [ctypes.c_void_p]
    user32.GetWindow.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    user32.GetWindow.restype = ctypes.c_void_p
    user32.GetWindowRect.argtypes = [ctypes.c_void_p, ctypes.POINTER(_RECT)]
    user32.IsIconic.argtypes = [ctypes.c_void_p]
    user32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
    user32.BringWindowToTop.argtypes = [ctypes.c_void_p]
    user32.SetForegroundWindow.argtypes = [ctypes.c_void_p]
    user32.AttachThreadInput.argtypes = [ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int]
    return user32


def _current_thread_id() -> int:
    """GetCurrentThreadId 在 kernel32 里，不在 user32（踩过）。"""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentThreadId.restype = ctypes.c_ulong
    return int(kernel32.GetCurrentThreadId())


class _RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


def _parent_pid(pid: int) -> int | None:
    """父进程 PID。`os.getppid()` 在 Windows 上够用，但子进程被中间壳
    （cmd/powershell）接管时它的父进程不是 Reader.exe，所以要能继续往上追。"""
    if pid == os.getpid():
        try:
            parent = os.getppid()
            return parent or None
        except (AttributeError, OSError):
            return None
    if os.name == "nt":
        try:
            import ctypes.wintypes as wintypes

            class _PROCESSENTRY32W(ctypes.Structure):
                _fields_ = [
                    ("dwSize", wintypes.DWORD),
                    ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                    ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", wintypes.DWORD),
                    ("szExeFile", wintypes.WCHAR * 260),
                ]

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
            kernel32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PROCESSENTRY32W)]
            kernel32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PROCESSENTRY32W)]
            kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
            snapshot = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
            if snapshot and snapshot != ctypes.c_void_p(-1).value:
                try:
                    entry = _PROCESSENTRY32W()
                    entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
                    ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
                    while ok:
                        if entry.th32ProcessID == pid:
                            parent = int(entry.th32ParentProcessID)
                            return parent or None
                        ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
                finally:
                    kernel32.CloseHandle(snapshot)
        except (OSError, AttributeError):
            pass
    try:
        parent = os.getppid()
    except (AttributeError, OSError):
        return None
    return parent or None


def _ancestor_pids(start: int | None = None, depth: int = _MAX_ANCESTOR_DEPTH) -> list[int]:
    """从自己往上追的 PID 链（不含自己）。找到有窗口的那一层最可靠：
    冻结产物下 sidecar 常被某个中间进程托管，硬编码 getppid() 会找不到窗口。"""
    pid = start if start is not None else os.getpid()
    chain: list[int] = []
    seen: set[int] = set()
    for _ in range(depth):
        pid = _parent_pid(pid)
        if not pid or pid in seen or pid <= 4:  # 0/4 是 Idle 与 System
            break
        chain.append(pid)
        seen.add(pid)
    return chain


def _visible_windows(pid: int) -> list[int]:
    """某个进程的可见顶层窗口（按面积从大到小）。

    取面积最大的那个：Reader 进程里除了 'Guided Reader' 主窗口，WebView2 还会
    挂出 `com.somnu.swguidedreader-siw` 这类辅助窗口——它们要么带
    WS_EX_TOOLWINDOW（不进任务栏），要么比主窗口小，两种情况都排除掉。
    """
    user32 = _user32()
    user32.GetWindowLongW.argtypes = [ctypes.c_void_p, ctypes.c_int]
    user32.GetWindowLongW.restype = ctypes.c_long
    found: list[tuple[int, int]] = []

    @ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    def collect(hwnd, _param):
        owner_pid = ctypes.c_ulong()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner_pid))
        if owner_pid.value != pid:
            return 1
        if user32.GetWindow(hwnd, _GW_OWNER):  # 只认顶层窗口
            return 1
        if not user32.IsWindowVisible(hwnd) or not user32.GetWindowTextLengthW(hwnd):
            return 1
        if user32.GetWindowLongW(hwnd, _GWL_EXSTYLE) & _WS_EX_TOOLWINDOW:
            return 1
        rect = _RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return 1
        width = rect.right - rect.left
        height = rect.bottom - rect.top
        if width <= 0 or height <= 0:  # 0 尺寸的隐藏宿主窗口
            return 1
        found.append((width * height, hwnd))
        return 1

    user32.EnumWindows(collect, None)
    found.sort(reverse=True)
    return [hwnd for _area, hwnd in found]


def _owner_window() -> int | None:
    """对话框的 owner：优先 Reader 主窗口，退而求其次用当前前台窗口。"""
    for pid in _ancestor_pids():
        windows = _visible_windows(pid)
        if windows:
            return windows[0]
    try:
        foreground = _user32().GetForegroundWindow()
    except (OSError, AttributeError):
        return None
    return int(foreground) if foreground else None


def _bring_to_front(hwnd: int) -> None:
    """把 owner 拉到前台。

    后台进程直接 SetForegroundWindow 会被前台锁拦掉（只闪任务栏），所以先把
    自己的输入队列挂到当前前台线程上，借用它的前台权限，完之后立刻解绑。
    这里的失败一律吞掉：拉不到前台顶多还是老样子，不该让导出失败。
    """
    try:
        user32 = _user32()
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, _SW_RESTORE)
        foreground = user32.GetForegroundWindow()
        if foreground == hwnd:
            return
        current_thread = _current_thread_id()
        foreground_thread = 0
        if foreground:
            foreground_thread = user32.GetWindowThreadProcessId(foreground, None)
        attached = False
        if foreground_thread and foreground_thread != current_thread:
            attached = bool(user32.AttachThreadInput(current_thread, foreground_thread, 1))
        try:
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(current_thread, foreground_thread, 0)
    except (OSError, AttributeError, ValueError):
        pass


def _build_ofn(default_filename: str, title: str, owner: int | None, buffer):
    """组装 OPENFILENAMEW。抽出来是为了能单测「owner 有没有真的传给系统」——
    这正是"对话框跑到主窗口后面"的病根，比弹真窗口更适合回归。"""
    ofn = _OPENFILENAMEW()
    ofn.lStructSize = ctypes.sizeof(_OPENFILENAMEW)
    # owner 非空才是"属于 Reader 的模态窗口"：会顶在主窗口上方、挡掉主窗口交互，
    # 任务栏里也归到 Reader 名下，不会跑到后面去。
    ofn.hwndOwner = owner or None
    ofn.lpstrFilter = "Markdown 文件 (*.md)\0*.md\0所有文件 (*.*)\0*.*\0"
    ofn.nFilterIndex = 1
    ofn.lpstrFile = ctypes.cast(buffer, ctypes.c_wchar_p)
    ofn.nMaxFile = len(buffer)
    ofn.lpstrInitialDir = _initial_dir()
    ofn.lpstrTitle = title
    ofn.lpstrDefExt = "md"
    ofn.Flags = (
        _OFN_OVERWRITEPROMPT | _OFN_HIDEREADONLY | _OFN_NOCHANGEDIR
        | _OFN_PATHMUSTEXIST
    )
    return ofn


def ask_save_path(default_filename: str, title: str = "导出笔记") -> Path | None:
    """弹出系统「另存为」对话框；用户确认返回所选路径，取消返回 None。

    环境不支持时抛 DialogUnavailable，由调用方回落到「下载」文件夹通道。
    返回的是完整选择结果，调用方原样写入即可（除无扩展名时补 .md）。
    """
    if os.name != "nt":
        raise DialogUnavailable("仅 Windows 支持系统另存为对话框")
    try:
        comdlg32 = ctypes.WinDLL("comdlg32", use_last_error=True)
        get_save_file_name = comdlg32.GetSaveFileNameW
    except (OSError, AttributeError) as exc:
        raise DialogUnavailable("加载 comdlg32 失败") from exc

    get_save_file_name.argtypes = [ctypes.POINTER(_OPENFILENAMEW)]
    get_save_file_name.restype = ctypes.c_int

    owner = _owner_window()
    if owner:
        _bring_to_front(owner)

    buffer = ctypes.create_unicode_buffer(1024)
    buffer.value = default_filename
    ofn = _build_ofn(default_filename, title, owner, buffer)
    if not get_save_file_name(ctypes.byref(ofn)):
        return None
    chosen = buffer.value.strip()
    if not chosen:
        return None
    return Path(chosen)
