"""系统「另存为」对话框：owner 窗口解析与容错。

背景（2026-10-31 用户反馈）：导出 MD 时对话框确实弹出来了，但没有被激活到前面，
用户以为点了没反应。根因是 sidecar 弹窗时 `hwndOwner = None`——没有属主的对话框
既不模态于 Reader，也会被主窗口盖住。这里把 owner 解析、前置调用与结构体装配
逐项钉住，避免以后有人"顺手"把 hwndOwner 改回 None。
"""

from __future__ import annotations

import ctypes
import types

import pytest

from reader_service import native_dialog as nd


def test_ofn_carries_owner_window():
    buffer = ctypes.create_unicode_buffer(256)
    ofn = nd._build_ofn("笔记.md", "导出笔记", 0x1A2B3C, buffer)
    assert ofn.hwndOwner == 0x1A2B3C, "owner 必须传给系统，否则对话框无主、会躲到主窗口后面"
    assert ofn.lStructSize == ctypes.sizeof(nd._OPENFILENAMEW)
    assert ofn.nMaxFile == len(buffer)
    assert ofn.lpstrDefExt == "md"


def test_ofn_without_owner_is_null():
    buffer = ctypes.create_unicode_buffer(64)
    ofn = nd._build_ofn("笔记.md", "导出笔记", None, buffer)
    assert not ofn.hwndOwner


def test_ancestor_chain_stops_at_system_pids(monkeypatch):
    table = {100: 200, 200: 4, 4: 0}

    def fake_parent(pid: int):
        return table.get(pid)

    monkeypatch.setattr(nd, "_parent_pid", fake_parent)
    # 200 的父进程是 4（System），必须停下，不能把 4 当成窗口宿主
    assert nd._ancestor_pids(100) == [200]


def test_ancestor_chain_guards_against_cycles(monkeypatch):
    table = {100: 200, 200: 300, 300: 200}

    monkeypatch.setattr(nd, "_parent_pid", lambda pid: table.get(pid))
    assert nd._ancestor_pids(100) == [200, 300], "成环时必须跳出，否则导出会卡死"


def test_ancestor_chain_respects_depth(monkeypatch):
    table = {100: 200, 200: 300, 300: 400, 400: 500, 500: 600, 600: 700}
    monkeypatch.setattr(nd, "_parent_pid", lambda pid: table.get(pid))
    assert len(nd._ancestor_pids(100, depth=2)) == 2


def test_owner_window_prefers_process_window(monkeypatch):
    monkeypatch.setattr(nd, "_ancestor_pids", lambda *a, **k: [111, 222])
    monkeypatch.setattr(nd, "_visible_windows", lambda pid: {111: [], 222: [777]}[pid])
    assert nd._owner_window() == 777


def test_owner_window_falls_back_to_foreground(monkeypatch):
    monkeypatch.setattr(nd, "_ancestor_pids", lambda *a, **k: [111])
    monkeypatch.setattr(nd, "_visible_windows", lambda pid: [])

    class FakeUser32:
        def GetForegroundWindow(self):
            return 999

    monkeypatch.setattr(nd, "_user32", lambda: FakeUser32())
    assert nd._owner_window() == 999


def test_owner_window_returns_none_when_nothing_found(monkeypatch):
    monkeypatch.setattr(nd, "_ancestor_pids", lambda *a, **k: [])
    monkeypatch.setattr(nd, "_user32", lambda: types.SimpleNamespace(GetForegroundWindow=lambda: 0))
    assert nd._owner_window() is None


def test_bring_to_front_swallows_platform_errors(monkeypatch):
    def boom():
        raise OSError("user32 不可用")

    monkeypatch.setattr(nd, "_user32", boom)
    nd._bring_to_front(1234)  # 不该抛：拉不到前台也不该让导出失败


def test_ask_save_path_rejects_non_windows(monkeypatch):
    monkeypatch.setattr(nd, "os", types.SimpleNamespace(name="posix", getpid=lambda: 1))
    with pytest.raises(nd.DialogUnavailable):
        nd.ask_save_path("笔记.md")
