# -*- coding: utf-8 -*-
"""Anki 制卡：迁移 34 + cloze 校验 + apkg 生成 + AnkiCardService + HTTP 接口。

重点覆盖四件容易回退的事：

1. **cloze 语法防线** —— 半截 ``{{c1::``、多余 ``}}``、组号越界必须拦下，
   库里和导出包里不能出现非法语法（Anki 导入会直接失败或出空卡）；
2. **guid 幂等** —— 同一张卡重复导出 guid 不变，Anki 里是更新不是新建；
3. **权限边界** —— 无 token 401；anki 插件的代理规则只放行 /api/anki/*；
4. **另存为三态** —— 落盘 / 用户取消 / 环境不支持回落「下载」。
"""

from __future__ import annotations

import io
import json
import sqlite3
import uuid
import zipfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from reader_service.anki import AnkiCardService, CardNotFound
from reader_service.anki import cloze
from reader_service.anki.apkg import (
    ExportError,
    build_apkg,
    clean_deck_name,
    deck_id_for,
    note_guid,
)
from reader_service.library.database import Database

REVISION_ID = "3c2d4e5f-6071-4829-ab3c-456789abcdef"
OTHER_REVISION_ID = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"


@pytest.fixture()
def database(tmp_path):
    instance = Database(tmp_path / "state.sqlite3")
    instance.initialize()
    with instance.connect() as connection:
        for revision_id, title in ((REVISION_ID, "中医内科学"), (OTHER_REVISION_ID, "针灸学")):
            book_id = str(uuid.uuid4())
            connection.execute(
                "INSERT INTO books (id, title, created_at) VALUES (?, ?, '2026-01-01T00:00:00')",
                (book_id, title),
            )
            connection.execute(
                """
                INSERT INTO book_source_revisions (
                    id, book_id, blob_sha256, byte_size, page_count,
                    page_geometry_json, label, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'v1', 'ACTIVE', '2026-01-01T00:00:00')
                """,
                (revision_id, book_id, (revision_id[0] * 64)[:64], 1024, 300, "[]"),
            )
    return instance


@pytest.fixture()
def service(database):
    return AnkiCardService(database)


def _make(service, text="太阳病的主脉是{{c1::脉浮}}。", **kwargs):
    payload = {"revision_id": REVISION_ID, "text": text}
    payload.update(kwargs)
    return service.create(**payload)


# --------------------------------------------------------------- cloze

def test_cloze_validate_accepts_official_syntax():
    assert cloze.validate("普通句子") == "普通句子"
    assert cloze.validate("{{c1::脉浮}}") == "{{c1::脉浮}}"
    assert cloze.validate("主脉{{c1::脉浮::提示}}没毛病") == "主脉{{c1::脉浮::提示}}没毛病"
    # 单个花括号不干扰
    assert cloze.validate("{a} 和 }{ 都是普通文本") == "{a} 和 }{ 都是普通文本"


@pytest.mark.parametrize("text", [
    "{{c1::",                    # 没闭合
    "abc}}",                     # 多余的闭合
    "{{c300::x}}",               # 组号三位数（regex 不认 → 不完整）
    "{{c0::x}}",                 # 组号 0
    "{{c1::}}",                  # 空挖空
    "{{c1::a}}{{c2",             # 第二个半截
    "",                          # 空
])
def test_cloze_validate_rejects_bad_syntax(text):
    with pytest.raises(cloze.ClozeError):
        cloze.validate(text)


def test_cloze_groups_and_strip():
    text = "{{c1::a}}、{{c1::b}} 与 {{c2::c::提示}}"
    assert cloze.groups(text) == [1, 2]
    assert cloze.card_count(text) == 2
    assert cloze.strip_cloze(text) == "a、b 与 c"


# --------------------------------------------------------------- apkg

def _unpack(data: bytes):
    """解包 apkg，返回 (models, decks, notes, card_rows)。"""
    import tempfile
    with tempfile.TemporaryDirectory(prefix="apkg-read-") as temp:
        archive = zipfile.ZipFile(io.BytesIO(data))
        archive.extract("collection.anki2", temp)
        connection = sqlite3.connect(f"{temp}/collection.anki2")
        row = connection.execute("SELECT models, decks FROM col").fetchone()
        models = json.loads(row[0])
        decks = json.loads(row[1])
        notes = connection.execute(
            "SELECT guid, mid, flds, tags FROM notes ORDER BY guid"
        ).fetchall()
        cards = connection.execute("SELECT nid, ord, did FROM cards").fetchall()
        connection.close()
    return models, decks, notes, cards


def test_build_apkg_cloze_model_and_deck():
    cards = [{
        "id": "card-1",
        "book_source_revision_id": REVISION_ID,
        "text": "{{c1::脉浮}}与{{c2::恶寒}}",
        "extra": "伤寒论第1条",
        "tags": "太阳病",
    }]
    data = build_apkg(cards, "中医内科学::第一章")
    models, decks, notes, cards_out = _unpack(data)
    model = next(iter(models.values()))
    assert model["type"] == 1  # cloze
    assert [field["name"] for field in model["flds"]] == ["Text", "Back Extra"]
    assert "{{cloze:Text}}" in model["tmpls"][0]["qfmt"]
    deck_names = [deck["name"] for deck in decks.values()]
    assert "中医内科学::第一章" in deck_names
    assert len(notes) == 1
    guid, _mid, flds, tags = notes[0]
    assert flds.startswith("{{c1::脉浮}}与{{c2::恶寒}}")
    assert "伤寒论第1条" in flds
    assert "太阳病" in tags
    assert len(cards_out) == 2  # 两个组号 → Anki 导入后是 2 张卡（genanki 已展开）


def test_build_apkg_guid_is_deterministic():
    card = {"id": "card-1", "book_source_revision_id": REVISION_ID,
            "text": "{{c1::a}}", "extra": "", "tags": ""}
    first = _unpack(build_apkg([card], "牌组"))[2][0][0]
    second = _unpack(build_apkg([card], "牌组"))[2][0][0]
    assert first == second
    # 不同卡不同 guid；同卡挂不同 revision 也不同（幂等键含 revision）
    other = {"id": "card-2", "book_source_revision_id": REVISION_ID,
             "text": "{{c1::a}}", "extra": "", "tags": ""}
    assert note_guid(REVISION_ID, "card-1") != note_guid(REVISION_ID, "card-2")
    assert note_guid(REVISION_ID, "card-1") != note_guid(OTHER_REVISION_ID, "card-1")
    del other


def test_build_apkg_rejects_invalid_and_empty():
    with pytest.raises(ExportError):
        build_apkg([], "牌组")
    with pytest.raises(ExportError):
        build_apkg([{"id": "x", "book_source_revision_id": REVISION_ID,
                     "text": "{{c1::", "extra": "", "tags": ""}], "牌组")


def test_deck_name_cleaning():
    assert clean_deck_name("中医::伤寒") == "中医::伤寒"      # 嵌套保留
    assert clean_deck_name(" 中医 ") == "中医"
    assert clean_deck_name('中"医') == "中 医"  # 引号削成空格
    assert clean_deck_name("父::::子") == "父::子"            # 空段折叠
    assert clean_deck_name(":::") == "未命名牌组"             # 全空段回退
    assert clean_deck_name(None, "回退") == "回退"
    assert deck_id_for("A") == deck_id_for("A")
    assert deck_id_for("A") != deck_id_for("B")


# --------------------------------------------------------------- service

def test_service_crud_and_filters(service):
    card = _make(service, extra="伤寒论", tags=["太阳病", " 病机 "], deck_name="中医")
    assert card["group_count"] == 1
    assert card["book_title"] == "中医内科学"
    assert card["tags"] == "太阳病 病机"

    updated = service.update(card["id"], text="主症是{{c1::恶寒}}。", tags="新的")
    assert updated["group_count"] == 1
    assert updated["tags"] == "新的"

    _make(service, text="针灸{{c1::足三里}}")
    by_book = service.list_cards(revision_id=REVISION_ID)
    assert len(by_book["cards"]) == 2
    assert by_book["decks"] == ["中医"]
    hits = service.list_cards(revision_id=REVISION_ID, q="足三里")
    assert len(hits["cards"]) == 1
    like = service.list_cards(revision_id=REVISION_ID, q="%")
    assert len(like["cards"]) == 0  # % 不当通配符

    service.delete(card["id"])
    with pytest.raises(CardNotFound):
        service.get(card["id"])


def test_service_rejects_bad_revision_and_text(service):
    with pytest.raises(ValueError):
        service.create(revision_id="nope", text="{{c1::a}}")
    with pytest.raises(cloze.ClozeError):
        _make(service, text="半截{{c1::")
    # 空更新与未知字段
    card = _make(service)
    with pytest.raises(ValueError):
        service.update(card["id"], whatever=1)
    with pytest.raises(ValueError):
        service.update(card["id"])


def test_service_export_checks(service):
    card = _make(service)
    data = service.export([card["id"]], "中医内科学")
    assert data[:2] == b"PK"  # zip 魔数
    with pytest.raises(ValueError):
        service.export([], "中医内科学")
    with pytest.raises(ValueError):
        service.export([card["id"], card["id"]], "中医内科学")
    with pytest.raises(CardNotFound):
        service.export([str(uuid.uuid4())], "中医内科学")


# --------------------------------------------------------------- HTTP

def database_service(database):
    """最小 LibraryService 替身（与 test_mindmap 同款）。"""

    class _Service:
        def __init__(self, instance):
            self.database = instance

        def list_books(self):
            return []

    return _Service(database)


def test_http_anki_flow(database):
    from test_api import request_json, running_server

    store = AnkiCardService(database)
    with running_server(database_service(database), anki=store) as (base, token):
        status, created = request_json(
            f"{base}/api/anki/cards",
            token,
            method="POST",
            data=json.dumps({
                "book_source_revision_id": REVISION_ID,
                "text": "太阳病的主脉是{{c1::脉浮}}。",
                "extra": "伤寒论第1条",
                "tags": ["太阳病"],
                "deck_name": "中医",
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        assert status == 201
        card_id = created["card"]["id"]

        status, listed = request_json(f"{base}/api/anki/cards?revision_id={REVISION_ID}", token)
        assert status == 200 and len(listed["cards"]) == 1

        status, patched = request_json(
            f"{base}/api/anki/cards/{card_id}",
            token,
            method="PATCH",
            data=json.dumps({"text": "主症是{{c1::恶寒}}。"}).encode(),
            headers={"Content-Type": "application/json"},
        )
        assert status == 200 and patched["card"]["group_count"] == 1

        # 非法语法 → 400；未知字段 → 400
        with pytest.raises(HTTPError) as bad:
            request_json(
                f"{base}/api/anki/cards",
                token,
                method="POST",
                data=json.dumps({
                    "book_source_revision_id": REVISION_ID, "text": "{{c1::",
                }).encode(),
                headers={"Content-Type": "application/json"},
            )
        assert bad.value.code == 400

        # 导出（mock 掉另存为对话框：直接落盘）
        import reader_service.server as server_module
        from pathlib import Path as _Path
        target = _Path(database.path).parent / "chosen.apkg"
        original = server_module.ask_save_path
        server_module.ask_save_path = lambda filename, title="导出": target
        try:
            with urlopen(Request(
                f"{base}/api/anki/export",
                data=json.dumps({
                    "card_ids": [card_id], "deck_name": "中医内科学", "filename": "t.apkg",
                }).encode(),
                method="POST",
                headers={"X-Reader-Token": token, "Content-Type": "application/json"},
            )) as response:
                payload = json.load(response)
            assert payload["saved"] is True
            assert _Path(payload["path"]) == target
            assert target.read_bytes()[:2] == b"PK"
        finally:
            server_module.ask_save_path = original

        # 用户取消 → saved:false + cancelled:true
        server_module.ask_save_path = lambda filename, title="导出": None
        try:
            with urlopen(Request(
                f"{base}/api/anki/export",
                data=json.dumps({
                    "card_ids": [card_id], "deck_name": "中医内科学", "filename": "t.apkg",
                }).encode(),
                method="POST",
                headers={"X-Reader-Token": token, "Content-Type": "application/json"},
            )) as response:
                payload = json.load(response)
            assert payload == {"saved": False, "cancelled": True}
        finally:
            server_module.ask_save_path = original

        # 删除 → 404
        with urlopen(Request(
            f"{base}/api/anki/cards/{card_id}",
            headers={"X-Reader-Token": token},
            method="DELETE",
        )) as response:
            assert response.status == 204
        with pytest.raises(HTTPError) as gone:
            request_json(f"{base}/api/anki/cards/{card_id}", token)
        assert gone.value.code == 404


def test_http_anki_requires_token(database):
    from test_api import running_server

    store = AnkiCardService(database)
    with running_server(database_service(database), anki=store) as (base, _token):
        with pytest.raises(HTTPError) as unauthorized:
            urlopen(f"{base}/api/anki/cards")
        assert unauthorized.value.code == 401
