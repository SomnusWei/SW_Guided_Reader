# -*- coding: utf-8 -*-
"""卡片导图白板图片：上传、读取与导出图片的 HTTP 端点。

E2E 用的是 API 桩，这里钉住真实后端三件容易回退的事：
  1. 上传按原始文件名后缀落盘，WebP 不能被误判成 .png；
  2. 读取端点按后缀返回正确 Content-Type，且只允许白名单后缀；
  3. 导出图片经原生保存对话框写盘，取消时不能留半成品文件；
  4. 图片类请求体放宽到 MB 级（默认 64KB 会把真实截图误报成「图片数据不合法」）。
"""

from __future__ import annotations

import base64
import json
import threading
from contextlib import contextmanager
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from reader_service.mindmap import MindMapService
from reader_service.server import ReaderServer, handler_factory

TOKEN = "test-images-token"
PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4"
    "//8/AwAI/AL+X6Z6WQAAAABJRU5ErkJggg=="
)


def _request(url, *, method="GET", payload=None, raw=False):
    body = None if payload is None else json.dumps(payload).encode()
    request = Request(
        url, data=body, method=method,
        headers={"X-Reader-Token": TOKEN, "Content-Type": "application/json"},
    )
    with urlopen(request) as response:
        data = response.read()
        if raw:
            return response.status, data, response.headers.get("Content-Type")
        return response.status, json.loads(data)


def _status(url, *, method="GET", payload=None):
    try:
        return _request(url, method=method, payload=payload)[0]
    except HTTPError as error:
        return error.code


@contextmanager
def _server(service, mindmaps):
    server = ReaderServer(
        ("127.0.0.1", 0),
        handler_factory(service, TOKEN, mindmaps=mindmaps),
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        thread.join(timeout=2)
        server.server_close()


@pytest.fixture()
def wired(service):
    mindmaps = MindMapService(service.database)
    graph = mindmaps.create(title="白板图片测试")["graph"]
    with _server(service, mindmaps) as base:
        yield base, service, graph


def _data_url(blob=PNG_BYTES, mime="image/png"):
    return f"data:{mime};base64," + base64.b64encode(blob).decode("ascii")


def test_upload_then_read_png(wired):
    base, service, graph = wired
    status, result = _request(
        f"{base}/api/mindmaps/{graph['id']}/images",
        method="POST", payload={"data": _data_url(), "name": "截图.png"},
    )
    assert status == 201
    url = result["url"]
    assert url.startswith("/api/mindmaps/images/") and url.endswith(".png")

    status, data, content_type = _request(f"{base}{url}", raw=True)
    assert status == 200
    assert data == PNG_BYTES
    assert content_type == "image/png"
    assert (service.paths.root / "mindmap-images" / url.rsplit("/", 1)[-1]).is_file()


def test_upload_webp_keeps_webp_suffix_and_type(wired):
    """mimetypes.guess_extension('image/webp') 会返回 None，不能回退成 .png。"""
    base, service, graph = wired
    status, result = _request(
        f"{base}/api/mindmaps/{graph['id']}/images",
        method="POST", payload={"data": _data_url(), "name": "贴图.webp"},
    )
    assert status == 201
    assert result["url"].endswith(".webp")
    status, _data, content_type = _request(f"{base}{result['url']}", raw=True)
    assert status == 200
    assert content_type == "image/webp"


def test_upload_rejects_bad_payload_and_unknown_graph(wired):
    base, service, graph = wired
    assert _status(f"{base}/api/mindmaps/{graph['id']}/images",
                   method="POST", payload={"data": "not-base64!!", "name": "x.png"}) == 400
    assert _status(f"{base}/api/mindmaps/{graph['id']}/images",
                   method="POST", payload={"data": "data:image/png;base64,", "name": "x.png"}) == 400
    assert _status(f"{base}/api/mindmaps/00000000-0000-0000-0000-000000000000/images",
                   method="POST", payload={"data": _data_url(), "name": "x.png"}) == 404


def test_image_url_rejects_unknown_suffix(wired):
    base, service, graph = wired
    assert _status(f"{base}/api/mindmaps/images/nope.exe") == 404


def test_export_image_saves_and_cancel_is_clean(wired, tmp_path, monkeypatch):
    base, service, graph = wired
    target = tmp_path / "导出" / "白板.png"
    import reader_service.server as server_module
    monkeypatch.setattr(server_module, "ask_save_path", lambda *_a, **_k: target)

    status, result = _request(
        f"{base}/api/mindmaps/{graph['id']}/export-image",
        method="POST", payload={"data": _data_url(), "filename": "白板.png"},
    )
    assert status == 200
    assert result["saved"] is True
    assert target.read_bytes() == PNG_BYTES

    monkeypatch.setattr(server_module, "ask_save_path", lambda *_a, **_k: None)
    status, result = _request(
        f"{base}/api/mindmaps/{graph['id']}/export-image",
        method="POST", payload={"data": _data_url(), "filename": "白板.png"},
    )
    assert status == 200
    assert result == {"saved": False, "cancelled": True}


def test_export_image_rejects_bad_payload(wired):
    base, service, graph = wired
    assert _status(f"{base}/api/mindmaps/{graph['id']}/export-image",
                   method="POST", payload={"data": "oops!?"}) == 400
    assert _status(f"{base}/api/mindmaps/00000000-0000-0000-0000-000000000000/export-image",
                   method="POST", payload={"data": _data_url()}) == 404


# 真机白板截图编码成 data URL 后动辄几百 KB，远超 _read_json 的默认 64KB。
# 这两条钉住「大请求体」不能被当成非法 JSON 丢回 400「图片数据不合法」。
BIG_BLOB = PNG_BYTES * 4000  # 约 280KB，base64 后约 375KB


def test_upload_accepts_large_image_json(wired):
    base, service, graph = wired
    status, result = _request(
        f"{base}/api/mindmaps/{graph['id']}/images",
        method="POST", payload={"data": _data_url(BIG_BLOB), "name": "大图.png"},
    )
    assert status == 201
    filename = result["url"].rsplit("/", 1)[-1]
    assert (service.paths.root / "mindmap-images" / filename).read_bytes() == BIG_BLOB


def test_export_accepts_large_image_json(wired, tmp_path, monkeypatch):
    base, service, graph = wired
    target = tmp_path / "大图.png"
    import reader_service.server as server_module
    monkeypatch.setattr(server_module, "ask_save_path", lambda *_a, **_k: target)

    status, result = _request(
        f"{base}/api/mindmaps/{graph['id']}/export-image",
        method="POST", payload={"data": _data_url(BIG_BLOB), "filename": "大图.png"},
    )
    assert status == 200
    assert result["saved"] is True
    assert target.read_bytes() == BIG_BLOB
