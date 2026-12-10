# -*- coding: utf-8 -*-
"""卡片导图（migration 35）：节点上的 kind / back / tags 与排序语义。

覆盖四件容易回退的事：
  1. 旧数据默认仍是 NODE，不能因为加列把老导图变成卡片；
  2. 卡片的背面与标签能存、能改、能在整图快照（撤销/重做）里活下来；
  3. 拖放排序：after_id="" 插到最前、after_id=<兄弟> 插到它后面；
  4. Markdown 导出把卡片标出来，背面与标签一并带走。
"""

from __future__ import annotations

import uuid

import pytest

from reader_service.library.database import Database
from reader_service.mindmap import MindMapService

REVISION_ID = "3c2d4e5f-6071-4829-ab3c-456789abcdef"


@pytest.fixture()
def database(tmp_path):
    instance = Database(tmp_path / "state.sqlite3")
    instance.initialize()
    with instance.connect() as connection:
        book_id = str(uuid.uuid4())
        connection.execute(
            "INSERT INTO books (id, title, created_at) VALUES (?, ?, '2026-01-01T00:00:00')",
            (book_id, "针灸学"),
        )
        connection.execute(
            """
            INSERT INTO book_source_revisions (
                id, book_id, blob_sha256, byte_size, page_count,
                page_geometry_json, label, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', '2026-01-01T00:00:00')
            """,
            (REVISION_ID, book_id, "a" * 64, 1024, 300, "[]", "v1"),
        )
    return instance


@pytest.fixture()
def mindmaps(database):
    return MindMapService(database)


@pytest.fixture()
def graph(mindmaps):
    return mindmaps.create(
        title="卡片导图", book_source_revision_id=REVISION_ID
    )["graph"]


def _nodes(payload):
    return payload["nodes"]


def _by_text(payload, text):
    return next(node for node in payload["nodes"] if node["text"] == text)


# --------------------------------------------------------------- 迁移与默认值

def test_migration_adds_card_columns_with_safe_defaults(database):
    with database.connect() as connection:
        columns = {
            row["name"]: row
            for row in connection.execute("PRAGMA table_info(mindmap_nodes)")
        }
    for name in ("kind", "back", "tags"):
        assert name in columns
        assert columns[name]["dflt_value"] in ("'NODE'", "''")
    with database.connect() as connection:
        indexes = {row[1] for row in connection.execute("PRAGMA index_list(mindmap_nodes)")}
    assert "ix_mindmap_nodes_kind" in indexes


def test_plain_node_stays_plain(mindmaps, graph):
    payload = mindmaps.create_node(graph["id"], text="普通分支")
    node = _nodes(payload)[0]
    assert node["kind"] == "NODE"
    assert node["back"] == ""
    assert node["tags"] == ""


def test_card_fields_round_trip(mindmaps, graph):
    payload = mindmaps.create_node(
        graph["id"],
        text="> 足三里，膝下三寸",
        kind="card",
        back="胃之下合穴，调理脾胃",
        tags=["重点", "经络", "重点"],
    )
    node = _nodes(payload)[0]
    assert node["kind"] == "CARD"
    assert node["back"] == "胃之下合穴，调理脾胃"
    assert node["tags"] == "重点,经络"  # 去重且保序


def test_tags_are_capped_and_normalized(mindmaps, graph):
    payload = mindmaps.create_node(
        graph["id"], text="卡片", kind="CARD",
        tags="甲，乙;丙, 甲 ,丁,戊,己,庚,辛,壬,癸",
    )
    tags = _nodes(payload)[0]["tags"].split(",")
    assert len(tags) == 8
    assert tags[0] == "甲"
    assert len(set(tags)) == 8
    assert all(len(tag) <= 24 for tag in tags)


def test_unknown_kind_is_rejected(mindmaps, graph):
    with pytest.raises(ValueError):
        mindmaps.create_node(graph["id"], text="卡片", kind="NOTE")


# --------------------------------------------------------------- 编辑 / 快照

def test_update_card_back_and_tags(mindmaps, graph):
    payload = mindmaps.create_node(graph["id"], text="卡片", kind="CARD")
    node_id = _nodes(payload)[0]["id"]
    updated = mindmaps.update_node(
        graph["id"], node_id, back="自己的理解", tags="重点,待查"
    )
    node = _by_text(updated, "卡片")
    assert node["kind"] == "CARD"
    assert node["back"] == "自己的理解"
    assert node["tags"] == "重点,待查"
    assert updated["graph"]["rev"] == payload["graph"]["rev"] + 1


def test_restore_snapshot_keeps_card_fields(mindmaps, graph):
    card = mindmaps.create_node(
        graph["id"], text="> 原文", kind="CARD", back="理解", tags="重点"
    )
    ordinary = mindmaps.create_node(graph["id"], text="分支")
    # create_node 回吐的是整图，取最后一次的 nodes 就是完整且不重复的一帧
    assert card["nodes"][0]["kind"] == "CARD"
    frame = [
        {
            "id": node["id"], "parent_id": node["parent_id"],
            "order_index": node["order_index"], "text": node["text"],
            "collapsed": node["collapsed"], "color": node["color"],
            "kind": node["kind"], "back": node["back"], "tags": node["tags"],
        }
        for node in ordinary["nodes"]
    ]
    restored = mindmaps.restore(graph["id"], nodes=frame)
    by_text = {node["text"]: node for node in restored["nodes"]}
    assert by_text["> 原文"]["back"] == "理解"
    assert by_text["> 原文"]["tags"] == "重点"
    assert by_text["分支"]["kind"] == "NODE"


def test_export_markdown_marks_cards(mindmaps, graph):
    mindmaps.create_node(
        graph["id"], text="> 足三里", kind="CARD", back="胃经要穴", tags="重点"
    )
    content, _filename = mindmaps.export_markdown(graph["id"])
    assert "[卡片]" in content
    assert "背面：胃经要穴" in content
    assert "标签：重点" in content


# --------------------------------------------------------------- 拖放排序

def _order(payload):
    return [node["text"] for node in sorted(
        payload["nodes"], key=lambda item: item["order_index"]
    )]


def test_reorder_after_a_sibling(mindmaps, graph):
    a = mindmaps.create_node(graph["id"], text="甲")
    mindmaps.create_node(graph["id"], text="乙")
    c = mindmaps.create_node(graph["id"], text="丙")
    c_id = _nodes(c)[-1]["id"]
    a_id = _nodes(a)[0]["id"]
    moved = mindmaps.update_node(
        graph["id"], c_id, parent_id=None, after_id=a_id
    )
    assert _order(moved) == ["甲", "丙", "乙"]


def test_empty_after_id_inserts_at_front(mindmaps, graph):
    mindmaps.create_node(graph["id"], text="甲")
    mindmaps.create_node(graph["id"], text="乙")
    c = mindmaps.create_node(graph["id"], text="丙")
    c_id = _nodes(c)[-1]["id"]
    moved = mindmaps.update_node(graph["id"], c_id, parent_id=None, after_id="")
    assert _order(moved) == ["丙", "甲", "乙"]


def test_omitted_after_id_still_appends(mindmaps, graph):
    a = mindmaps.create_node(graph["id"], text="甲")
    mindmaps.create_node(graph["id"], text="乙")
    a_id = _nodes(a)[0]["id"]
    moved = mindmaps.update_node(graph["id"], a_id, parent_id=None)
    assert _order(moved) == ["乙", "甲"]
