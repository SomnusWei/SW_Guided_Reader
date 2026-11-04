# -*- coding: utf-8 -*-
"""思维导图：迁移 33 + MindMapService + HTTP 接口。

重点覆盖三件容易回退的事：
  1. 乐观锁 —— 旧 rev 必须 409，而不是静默覆盖别人的编辑；
  2. 弱引用 —— 批注被删后引用降级成 MISSING，节点与快照都还在；
  3. 结构 —— 移动节点不能移到自己的子树里（否则整棵树从结果集里消失）。
"""

from __future__ import annotations

import json
import uuid
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from reader_service.library.database import Database
from reader_service.mindmap import MindMapConflict, MindMapNotFound, MindMapService

REVISION_ID = "3c2d4e5f-6071-4829-ab3c-456789abcdef"
OTHER_REVISION_ID = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"
ANNOTATION_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
ANNOTATION_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"
GHOST = "cccccccc-3333-4333-8333-cccccccccccc"


@pytest.fixture()
def database(tmp_path):
    instance = Database(tmp_path / "state.sqlite3")
    instance.initialize()
    with instance.connect() as connection:
        for revision_id, title in ((REVISION_ID, "针灸学"), (OTHER_REVISION_ID, "经络学")):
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
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', '2026-01-01T00:00:00')
                """,
                (revision_id, book_id, (revision_id[0] * 64)[:64], 1024, 300, "[]", "v1"),
            )
        for annotation_id, quote, body, page in (
            (ANNOTATION_A, "足三里，膝下三寸", "胃之下合穴", 63),
            (ANNOTATION_B, "合谷，手大指次指间", "", 88),
        ):
            connection.execute(
                """
                INSERT INTO annotations (
                    id, book_source_revision_id, pdf_page_index, kind, quads_json,
                    quote, context_before, context_after,
                    foundation_version_at_creation, body, highlight_style,
                    source_kind, anchor_state, created_at
                ) VALUES (?, ?, ?, 'HIGHLIGHT', '[]', ?, '', '', 1, ?, 'YELLOW',
                          'USER', 'OK', '2026-01-01T00:00:00')
                """,
                (annotation_id, REVISION_ID, page, quote, body or None),
            )
    return instance


@pytest.fixture()
def mindmaps(database):
    return MindMapService(database)


@pytest.fixture()
def graph(mindmaps):
    return mindmaps.create(
        title="经络总论", book_source_revision_id=REVISION_ID
    )["graph"]


def _add(mindmaps, graph_id, text="", parent_id=None, after_id=None, rev=None):
    return mindmaps.create_node(
        graph_id, parent_id=parent_id, after_id=after_id, text=text, expected_rev=rev
    )


# --------------------------------------------------------------- 图

def test_create_graph_defaults(mindmaps):
    created = mindmaps.create(book_source_revision_id=REVISION_ID)
    assert created["graph"]["rev"] == 1
    assert created["graph"]["scope"] == "BOOK"
    assert created["graph"]["title"] == "全书总结"
    assert created["graph"]["book_title_snapshot"] == "针灸学"
    assert created["nodes"] == [] and created["refs"] == []


def test_create_chapter_graph_takes_chapter_title(mindmaps):
    created = mindmaps.create(
        scope="chapter",
        book_source_revision_id=REVISION_ID,
        chapter_key="outline-3",
        chapter_title="第三章 经络",
    )
    graph = created["graph"]
    assert graph["scope"] == "CHAPTER"
    assert graph["title"] == "第三章 经络"
    assert graph["chapter_key"] == "outline-3"


def test_book_can_hold_several_graphs(mindmaps):
    mindmaps.create(title="全书总结", book_source_revision_id=REVISION_ID)
    mindmaps.create(title="第三章", scope="CHAPTER", book_source_revision_id=REVISION_ID)
    listed = mindmaps.list_graphs(REVISION_ID)["graphs"]
    assert {item["title"] for item in listed} == {"全书总结", "第三章"}
    assert all(item["node_count"] == 0 for item in listed)


def test_graph_rejects_bad_scope_and_book(mindmaps):
    with pytest.raises(ValueError):
        mindmaps.create(scope="PAGE", book_source_revision_id=REVISION_ID)
    with pytest.raises(ValueError):
        mindmaps.create(book_source_revision_id="no-such-revision")


# --------------------------------------------------------------- 节点

def test_create_node_orders_siblings(mindmaps, graph):
    first = _add(mindmaps, graph["id"], "第一条")["node_id"]
    second = _add(mindmaps, graph["id"], "第二条")["node_id"]
    payload = mindmaps.get(graph["id"])
    order = [node["id"] for node in payload["nodes"]]
    assert order.index(first) < order.index(second)
    assert payload["graph"]["rev"] == 3


def test_insert_node_after_given_sibling(mindmaps, graph):
    first = _add(mindmaps, graph["id"], "A")["node_id"]
    _add(mindmaps, graph["id"], "B")
    inserted = _add(mindmaps, graph["id"], "A2", after_id=first)["node_id"]
    payload = mindmaps.get(graph["id"])
    ids = [node["id"] for node in payload["nodes"]]
    assert ids.index(first) < ids.index(inserted) < ids.index(ids[2])


def test_node_text_length_and_color_validated(mindmaps, graph):
    with pytest.raises(ValueError):
        mindmaps.create_node(graph["id"], text="x" * 8001)
    with pytest.raises(ValueError):
        mindmaps.create_node(graph["id"], text="ok", color="red")


def test_node_from_other_graph_is_not_found(mindmaps, graph):
    other = mindmaps.create(book_source_revision_id=REVISION_ID)["graph"]
    stranger = _add(mindmaps, other["id"], "别处的节点")["node_id"]
    with pytest.raises(MindMapNotFound):
        mindmaps.update_node(graph["id"], stranger, text="越权")
    with pytest.raises(MindMapNotFound):
        mindmaps.delete_node(graph["id"], stranger)


# --------------------------------------------------------------- 乐观锁

def test_stale_rev_conflicts_and_returns_current(mindmaps, graph):
    node = _add(mindmaps, graph["id"], "原文")["node_id"]
    current_rev = mindmaps.get(graph["id"])["graph"]["rev"]
    mindmaps.update_node(graph["id"], node, text="别人改的", expected_rev=current_rev)
    with pytest.raises(MindMapConflict) as conflict:
        mindmaps.update_node(graph["id"], node, text="我改的", expected_rev=current_rev)
    assert conflict.value.current["graph"]["rev"] == current_rev + 1
    assert conflict.value.current["nodes"][0]["text"] == "别人改的"


def test_missing_rev_still_works_for_simple_rename(mindmaps, graph):
    updated = mindmaps.update(graph["id"], title="改个名")
    assert updated["graph"]["title"] == "改个名"
    assert updated["graph"]["rev"] == 2


# --------------------------------------------------------------- 引用

def test_inline_ref_creates_live_ref_with_snapshot(mindmaps, graph):
    text = f"> 足三里定位\n\n@{{{ANNOTATION_A}|「足三里，膝下三寸」p.64}}"
    _add(mindmaps, graph["id"], text)
    payload = mindmaps.get(graph["id"])
    assert len(payload["refs"]) == 1
    ref = payload["refs"][0]
    assert ref["annotation_id"] == ANNOTATION_A
    assert ref["anchor_state"] == "LIVE"
    assert ref["quote_snapshot"] == "足三里，膝下三寸"
    assert ref["page_index"] == 63


def test_ref_without_body_uses_quote(mindmaps, graph):
    _add(mindmaps, graph["id"], f"@{{{ANNOTATION_B}|「合谷」}}")
    ref = mindmaps.get(graph["id"])["refs"][0]
    assert ref["quote_snapshot"] == "合谷，手大指次指间"


def test_ref_to_unknown_annotation_stays_missing(mindmaps, graph):
    _add(mindmaps, graph["id"], f"@{{{GHOST}|找不到的批注}}")
    ref = mindmaps.get(graph["id"])["refs"][0]
    assert ref["anchor_state"] == "MISSING"
    assert ref["quote_snapshot"] == "找不到的批注"


def test_deleted_annotation_downgrades_but_keeps_snapshot(mindmaps, graph, database):
    _add(mindmaps, graph["id"], f"@{{{ANNOTATION_A}|「足三里」}}")
    with database.connect() as connection:
        connection.execute("DELETE FROM annotations WHERE id = ?", (ANNOTATION_A,))
    payload = mindmaps.get(graph["id"])
    ref = payload["refs"][0]
    assert ref["anchor_state"] == "MISSING"
    assert ref["quote_snapshot"] == "足三里，膝下三寸"
    assert payload["nodes"][0]["text"]  # 节点正文没有被连带改动
    assert mindmaps.refs_state(graph["id"])["missing"][0]["annotation_id"] == ANNOTATION_A


def test_removing_marker_drops_ref_row(mindmaps, graph):
    node = _add(mindmaps, graph["id"], f"@{{{ANNOTATION_A}|「足三里」}}")["node_id"]
    assert len(mindmaps.get(graph["id"])["refs"]) == 1
    mindmaps.update_node(graph["id"], node, text="不再引用")
    assert mindmaps.get(graph["id"])["refs"] == []


def test_parse_refs_dedupes_and_keeps_order():
    text = (
        f"@{{{ANNOTATION_A}|甲}} @{{{ANNOTATION_B}|乙}} "
        f"@{{{ANNOTATION_A}|甲又出现}} @{{not-a-uuid|忽略}}"
    )
    parsed = MindMapService.parse_refs(text)
    assert [item[0] for item in parsed] == [ANNOTATION_A, ANNOTATION_B]


# --------------------------------------------------------------- 删除与移动

def test_delete_node_removes_whole_subtree(mindmaps, graph):
    root = _add(mindmaps, graph["id"], "根")["node_id"]
    child = _add(mindmaps, graph["id"], "子", parent_id=root)["node_id"]
    grandchild = _add(mindmaps, graph["id"], "孙", parent_id=child)["node_id"]
    result = mindmaps.delete_node(graph["id"], root)
    assert set(result["removed"]) == {root, child, grandchild}
    assert mindmaps.get(graph["id"])["nodes"] == []


def test_move_node_under_new_parent(mindmaps, graph):
    a = _add(mindmaps, graph["id"], "A")["node_id"]
    b = _add(mindmaps, graph["id"], "B")["node_id"]
    payload = mindmaps.update_node(graph["id"], b, parent_id=a)
    by_id = {node["id"]: node for node in payload["nodes"]}
    assert by_id[b]["parent_id"] == a


def test_move_into_own_subtree_is_rejected(mindmaps, graph):
    root = _add(mindmaps, graph["id"], "根")["node_id"]
    child = _add(mindmaps, graph["id"], "子", parent_id=root)["node_id"]
    with pytest.raises(ValueError):
        mindmaps.update_node(graph["id"], root, parent_id=child)
    with pytest.raises(ValueError):
        mindmaps.update_node(graph["id"], root, parent_id=root)


# --------------------------------------------------------------- 批量导入

def test_batch_builds_three_levels_with_refs(mindmaps, graph):
    nodes = [
        {"tmp_id": "book", "parent_tmp": None, "text": "《针灸学》"},
        {"tmp_id": "ch3", "parent_tmp": "book", "text": "第三章 经络"},
        {"tmp_id": "a", "parent_tmp": "ch3",
         "text": f"> 「足三里，膝下三寸」\n\n@{{{ANNOTATION_A}|「足三里」}}"},
        {"tmp_id": "b", "parent_tmp": "ch3", "text": "> 「合谷」"},
    ]
    result = mindmaps.batch(graph["id"], nodes=nodes)
    assert len(result["created"]) == 4
    assert len(result["nodes"]) == 4
    assert len(result["refs"]) == 1
    parent_of = {node["id"]: node["parent_id"] for node in result["nodes"]}
    ids = result["created"]
    assert parent_of[ids[0]] is None
    assert parent_of[ids[1]] == ids[0]
    assert parent_of[ids[2]] == ids[1] and parent_of[ids[3]] == ids[1]


def test_batch_rejects_forward_parent_reference(mindmaps, graph):
    with pytest.raises(ValueError):
        mindmaps.batch(graph["id"], nodes=[
            {"tmp_id": "child", "parent_tmp": "parent", "text": "子"},
            {"tmp_id": "parent", "parent_tmp": None, "text": "父"},
        ])


def test_batch_replace_clears_previous_nodes(mindmaps, graph):
    _add(mindmaps, graph["id"], "旧节点")
    result = mindmaps.batch(
        graph["id"], nodes=[{"tmp_id": "n", "parent_tmp": None, "text": "新节点"}],
        replace=True,
    )
    assert [node["text"] for node in result["nodes"]] == ["新节点"]


def test_delete_graph_cascades_nodes_and_refs(mindmaps, graph, database):
    _add(mindmaps, graph["id"], f"@{{{ANNOTATION_A}|引用}}")
    mindmaps.delete(graph["id"])
    with database.connect() as connection:
        assert connection.execute("SELECT COUNT(*) FROM mindmap_nodes").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM mindmap_refs").fetchone()[0] == 0
    with pytest.raises(MindMapNotFound):
        mindmaps.get(graph["id"])


# --------------------------------------------------------------- 快照恢复（撤销/重做）

def _snapshot(payload):
    return [
        {
            "id": node["id"],
            "parent_id": node["parent_id"],
            "order_index": node["order_index"],
            "text": node["text"],
            "collapsed": node["collapsed"],
            "color": node["color"],
        }
        for node in payload["nodes"]
    ]


def test_restore_puts_back_deleted_subtree_with_same_ids(mindmaps, graph):
    root = _add(mindmaps, graph["id"], "根")["node_id"]
    child = _add(mindmaps, graph["id"],
                 f"@{{{ANNOTATION_A}|「足三里」}}", parent_id=root)["node_id"]
    before = mindmaps.get(graph["id"])
    frame = _snapshot(before)
    rev = before["graph"]["rev"]

    mindmaps.delete_node(graph["id"], root, expected_rev=rev)
    assert mindmaps.get(graph["id"])["nodes"] == []

    restored = mindmaps.restore(graph["id"], nodes=frame, expected_rev=rev + 1)
    assert {node["id"] for node in restored["nodes"]} == {root, child}
    by_id = {node["id"]: node for node in restored["nodes"]}
    assert by_id[child]["parent_id"] == root
    assert restored["refs"][0]["anchor_state"] == "LIVE"
    assert restored["refs"][0]["annotation_id"] == ANNOTATION_A


def test_restore_rewrites_text_and_rebuilds_refs(mindmaps, graph):
    node = _add(mindmaps, graph["id"], "旧文本")["node_id"]
    frame = _snapshot(mindmaps.get(graph["id"]))
    mindmaps.update_node(graph["id"], node, text=f"@{{{ANNOTATION_B}|「合谷」}}")
    assert mindmaps.get(graph["id"])["refs"][0]["annotation_id"] == ANNOTATION_B

    restored = mindmaps.restore(graph["id"], nodes=frame)
    assert restored["nodes"][0]["text"] == "旧文本"
    assert restored["refs"] == []


def test_restore_rejects_unknown_parent_and_cycles(mindmaps, graph):
    orphan = [{
        "id": str(uuid.uuid4()), "parent_id": str(uuid.uuid4()), "text": "孤儿",
    }]
    with pytest.raises(ValueError):
        mindmaps.restore(graph["id"], nodes=orphan)

    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    with pytest.raises(ValueError):
        mindmaps.restore(graph["id"], nodes=[
            {"id": a, "parent_id": b, "text": "甲"},
            {"id": b, "parent_id": a, "text": "乙"},
        ])
    assert mindmaps.get(graph["id"])["nodes"] == []  # 拒绝时不动数据


def test_restore_conflicts_on_stale_rev(mindmaps, graph):
    node = _add(mindmaps, graph["id"], "甲")["node_id"]
    frame = _snapshot(mindmaps.get(graph["id"]))
    rev = mindmaps.get(graph["id"])["graph"]["rev"]
    mindmaps.update_node(graph["id"], node, text="别人改的", expected_rev=rev)
    with pytest.raises(MindMapConflict):
        mindmaps.restore(graph["id"], nodes=frame, expected_rev=rev)


# --------------------------------------------------------------- 导出

def test_export_markdown_keeps_hierarchy_and_refs(mindmaps, graph):
    book = _add(mindmaps, graph["id"], "《针灸学》")["node_id"]
    chapter = _add(mindmaps, graph["id"], "第三章 经络", parent_id=book)["node_id"]
    _add(mindmaps, graph["id"],
         f"> 「足三里，膝下三寸」\n\n**定位**：@{{{ANNOTATION_A}|「足三里」}}",
         parent_id=chapter)
    _add(mindmaps, graph["id"], "第二行\n第三行", parent_id=book)

    content, filename = mindmaps.export_markdown(graph["id"])
    assert filename.endswith(".md") and "针灸学" in filename
    assert content.startswith("# 经络总论")
    assert "- 《针灸学》" in content
    assert "  - 第三章 经络" in content
    assert '    - > 「足三里，膝下三寸」' in content
    assert "**定位**：「足三里」" in content       # @ 标记换成可读文案
    assert "@{" not in content                      # 导出不留内部语法
    assert "## 关联批注" in content
    assert "第 64 页：足三里，膝下三寸" in content


def test_export_markdown_marks_empty_graph(mindmaps, graph):
    content, _ = mindmaps.export_markdown(graph["id"])
    assert "（这张导图还没有节点）" in content


def test_export_markdown_notes_missing_refs(mindmaps, graph, database):
    _add(mindmaps, graph["id"], f"@{{{ANNOTATION_A}|「足三里」}}")
    with database.connect() as connection:
        connection.execute("DELETE FROM annotations WHERE id = ?", (ANNOTATION_A,))
    content, _ = mindmaps.export_markdown(graph["id"])
    assert "（原批注已删除）" in content
    assert "足三里，膝下三寸" in content  # 快照仍在


# --------------------------------------------------------------- HTTP

def test_http_mindmaps_flow(database):
    from test_api import request_json, running_server

    store = MindMapService(database)
    with running_server(database_service(database), mindmaps=store) as (base, token):
        status, created = request_json(
            f"{base}/api/mindmaps",
            token,
            method="POST",
            data=json.dumps({
                "title": "全书总结",
                "book_source_revision_id": REVISION_ID,
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        assert status == 201
        graph_id = created["graph"]["id"]

        status, node_payload = request_json(
            f"{base}/api/mindmaps/{graph_id}/nodes",
            token,
            method="POST",
            data=json.dumps({
                "text": f"@{{{ANNOTATION_A}|「足三里」}}",
                "expected_rev": 1,
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        assert status == 201
        node_id = node_payload["node_id"]
        assert node_payload["refs"][0]["anchor_state"] == "LIVE"

        status, patched = request_json(
            f"{base}/api/mindmaps/{graph_id}/nodes/{node_id}",
            token,
            method="PATCH",
            data=json.dumps({"text": "改过的正文", "expected_rev": 2}).encode(),
            headers={"Content-Type": "application/json"},
        )
        assert status == 200
        assert patched["nodes"][0]["text"] == "改过的正文"
        assert patched["refs"] == []

        with pytest.raises(HTTPError) as conflict:
            request_json(
                f"{base}/api/mindmaps/{graph_id}/nodes/{node_id}",
                token,
                method="PATCH",
                data=json.dumps({"text": "旧版本写入", "expected_rev": 2}).encode(),
                headers={"Content-Type": "application/json"},
            )
        assert conflict.value.code == 409

        status, listed = request_json(
            f"{base}/api/mindmaps?revision_id={REVISION_ID}", token
        )
        assert status == 200 and len(listed["graphs"]) == 1

        with urlopen(Request(
            f"{base}/api/mindmaps/{graph_id}",
            headers={"X-Reader-Token": token},
            method="DELETE",
        )) as response:
            assert response.status == 204

        with pytest.raises(HTTPError) as gone:
            request_json(f"{base}/api/mindmaps/{graph_id}", token)
        assert gone.value.code == 404


def test_http_restore_and_export(database):
    from test_api import request_json, running_server

    store = MindMapService(database)
    with running_server(database_service(database), mindmaps=store) as (base, token):
        _, created = request_json(
            f"{base}/api/mindmaps",
            token,
            method="POST",
            data=json.dumps({
                "title": "全书总结",
                "book_source_revision_id": REVISION_ID,
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        graph_id = created["graph"]["id"]
        _, node_payload = request_json(
            f"{base}/api/mindmaps/{graph_id}/nodes",
            token,
            method="POST",
            data=json.dumps({
                "text": f"@{{{ANNOTATION_A}|「足三里」}}",
                "expected_rev": 1,
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        node_id = node_payload["node_id"]
        frame = _snapshot(node_payload)
        rev = node_payload["graph"]["rev"]

        status, restored = request_json(
            f"{base}/api/mindmaps/{graph_id}/restore",
            token,
            method="POST",
            data=json.dumps({"nodes": frame, "expected_rev": rev}).encode(),
            headers={"Content-Type": "application/json"},
        )
        assert status == 200
        assert [node["id"] for node in restored["nodes"]] == [node_id]

        with pytest.raises(HTTPError) as bad:
            request_json(
                f"{base}/api/mindmaps/{graph_id}/restore",
                token,
                method="POST",
                data=json.dumps({"nodes": [{"id": "oops"}]}).encode(),
                headers={"Content-Type": "application/json"},
            )
        assert bad.value.code == 400

        with urlopen(Request(
            f"{base}/api/mindmaps/{graph_id}/export",
            headers={"X-Reader-Token": token},
        )) as response:
            body = response.read().decode("utf-8")
            disposition = response.headers.get("Content-Disposition", "")
        assert body.startswith("# 全书总结")
        assert "「足三里」" in body
        assert "%" in disposition or ".md" in disposition


def test_http_mindmaps_requires_token(database):
    from test_api import running_server

    store = MindMapService(database)
    with running_server(database_service(database), mindmaps=store) as (base, _token):
        with pytest.raises(HTTPError) as unauthorized:
            urlopen(f"{base}/api/mindmaps")
        assert unauthorized.value.code == 401


def database_service(database):
    """最小 LibraryService 替身：只需要 database 供 handler 使用。"""

    class _Service:
        def __init__(self, instance):
            self.database = instance

        def list_books(self):
            return []

    return _Service(database)
