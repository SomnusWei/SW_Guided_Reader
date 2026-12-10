# -*- coding: utf-8 -*-
"""白板画布（migration 36）：layout_mode、自由坐标、独立关联边与分组。

重点覆盖五件容易回退的事：
  1. 旧图默认 TREE、坐标为空，树状路径零行为变化；
  2. 边与 parent_id 各管各的，restore 删节点重建时不能把边清空；
  3. 删除节点要显式清掉挂在它身上的边，否则画布会留下指向空气的线；
  4. 删除分组只解散，不删卡片；
  5. save_board 单事务批量落库（含 edges 整表替换），rev 只 bump 一次。
"""

from __future__ import annotations

import json
import uuid
from urllib.error import HTTPError

import pytest

from reader_service.library.database import Database
from reader_service.mindmap import MindMapConflict, MindMapService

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
        title="白板测试", book_source_revision_id=REVISION_ID
    )["graph"]


def _nodes(payload):
    return payload["nodes"]


def _make_nodes(mindmaps, graph_id, *texts):
    ids = []
    for text in texts:
        ids.append(mindmaps.create_node(graph_id, text=text)["node_id"])
    return ids


def _frame(payload):
    """把整图回吐裁成撤销栈里的一帧（前端 captureFrame 的形状）。"""
    keys = (
        "id", "parent_id", "order_index", "text", "collapsed", "color",
        "kind", "back", "tags", "x", "y", "w", "h", "group_id",
    )
    nodes = [{key: node[key] for key in keys} for node in payload["nodes"]]
    edges = [
        {"id": edge["id"], "from_id": edge["from_id"], "to_id": edge["to_id"],
         "from_side": edge["from_side"], "to_side": edge["to_side"],
         "label": edge["label"], "color": edge["color"]}
        for edge in payload["edges"]
    ]
    groups = [
        {"id": group["id"], "title": group["title"], "x": group["x"],
         "y": group["y"], "w": group["w"], "h": group["h"],
         "color": group["color"]}
        for group in payload["groups"]
    ]
    return nodes, edges, groups


# --------------------------------------------------------------- 迁移 / 默认值

def test_migration_adds_canvas_tables_and_defaults(database):
    with database.connect() as connection:
        graph_columns = {
            row["name"]: row
            for row in connection.execute("PRAGMA table_info(mindmap_graphs)")
        }
        node_columns = {
            row["name"]: row
            for row in connection.execute("PRAGMA table_info(mindmap_nodes)")
        }
        tables = {
            row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
    assert graph_columns["layout_mode"]["dflt_value"] == "'TREE'"
    for name in ("x", "y", "w", "h", "group_id"):
        assert name in node_columns
        assert node_columns[name]["notnull"] == 0  # 未摆过的卡片保持 NULL
    assert {"mindmap_edges", "mindmap_groups"} <= tables
    with database.connect() as connection:
        edge_indexes = {
            row[1] for row in connection.execute("PRAGMA index_list(mindmap_edges)")
        }
        group_indexes = {
            row[1] for row in connection.execute("PRAGMA index_list(mindmap_groups)")
        }
    assert "ix_mindmap_edges_graph" in edge_indexes
    assert "ix_mindmap_groups_graph" in group_indexes


def test_old_graph_stays_tree_and_can_switch(mindmaps, graph):
    assert graph["layout_mode"] == "TREE"
    payload = mindmaps.update(graph["id"], layout_mode="canvas")
    assert payload["graph"]["layout_mode"] == "CANVAS"
    assert payload["graph"]["rev"] == graph["rev"] + 1
    back = mindmaps.update(graph["id"], layout_mode="TREE")
    assert back["graph"]["layout_mode"] == "TREE"


def test_create_graph_accepts_canvas_mode(mindmaps):
    payload = mindmaps.create(title="从一开始就是白板", layout_mode="CANVAS")
    assert payload["graph"]["layout_mode"] == "CANVAS"
    assert payload["edges"] == [] and payload["groups"] == []


def test_invalid_layout_mode_is_rejected(mindmaps, graph):
    with pytest.raises(ValueError):
        mindmaps.create(title="坏图", layout_mode="FREE")
    with pytest.raises(ValueError):
        mindmaps.update(graph["id"], layout_mode="FREE")


# --------------------------------------------------------------- 坐标

def test_node_coordinates_round_trip(mindmaps, graph):
    created = mindmaps.create_node(
        graph["id"], text="卡片甲", kind="CARD",
        x=120.5, y=-40, w=300, h=96,
    )
    node = _nodes(created)[0]
    assert (node["x"], node["y"], node["w"], node["h"]) == (120.5, -40.0, 300.0, 96.0)
    assert node["group_id"] is None
    patched = mindmaps.update_node(graph["id"], node["id"], x=0, y=0, w=9999, h=1)
    moved = _nodes(patched)[0]
    assert moved["x"] == 0 and moved["y"] == 0
    assert moved["w"] == 560 and moved["h"] == 40  # 夹在服务层的上限/下限


def test_coordinate_validation(mindmaps, graph):
    for bad in ("12", True, float("nan"), float("inf")):
        with pytest.raises(ValueError):
            mindmaps.create_node(graph["id"], text="坏坐标", x=bad)
    with pytest.raises(ValueError):
        mindmaps.create_node(graph["id"], text="坏坐标", w="宽")


# --------------------------------------------------------------- 关联边

def test_edges_are_independent_of_parent(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    payload = mindmaps.create_edge(
        graph["id"], from_id=a, to_id=b, from_side="bottom", to_side="top",
        label="互相印证", color="#ff8800",
    )
    assert len(payload["edges"]) == 1
    edge = payload["edges"][0]
    assert (edge["from_id"], edge["to_id"]) == (a, b)
    assert (edge["from_side"], edge["to_side"]) == ("bottom", "top")
    assert edge["label"] == "互相印证" and edge["color"] == "#FF8800"
    # 关联边不改变树结构：两张卡仍然都是根层节点
    assert all(node["parent_id"] is None for node in payload["nodes"])


def test_edge_rejects_self_loop_unknown_node_and_bad_side(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    with pytest.raises(ValueError):
        mindmaps.create_edge(graph["id"], from_id=a, to_id=a)
    with pytest.raises(LookupError):
        mindmaps.create_edge(graph["id"], from_id=a, to_id=str(uuid.uuid4()))
    with pytest.raises(ValueError):
        mindmaps.create_edge(graph["id"], from_id=a, to_id=b, from_side="斜边")
    with pytest.raises(ValueError):
        mindmaps.create_edge(graph["id"], from_id="", to_id=a)


def test_update_and_delete_edge(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    created = mindmaps.create_edge(graph["id"], from_id=a, to_id=b)
    edge_id = created["edges"][0]["id"]
    updated = mindmaps.update_edge(
        graph["id"], edge_id, label="改为因果", from_side="top", to_side="bottom",
    )
    edge = updated["edges"][0]
    assert edge["label"] == "改为因果"
    assert (edge["from_side"], edge["to_side"]) == ("top", "bottom")
    assert updated["graph"]["rev"] == created["graph"]["rev"] + 1
    with pytest.raises(ValueError):
        mindmaps.update_edge(graph["id"], edge_id)
    deleted = mindmaps.delete_edge(graph["id"], edge_id)
    assert deleted["edges"] == []


def test_delete_node_clears_attached_edges(mindmaps, graph):
    a, b, c = _make_nodes(mindmaps, graph["id"], "甲", "乙", "丙")
    mindmaps.create_edge(graph["id"], from_id=a, to_id=b)
    mindmaps.create_edge(graph["id"], from_id=b, to_id=c)
    mindmaps.create_edge(graph["id"], from_id=a, to_id=c)
    payload = mindmaps.delete_node(graph["id"], b)
    remaining = {(edge["from_id"], edge["to_id"]) for edge in payload["edges"]}
    assert remaining == {(a, c)}


def test_delete_graph_cascades_edges_and_groups(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    mindmaps.create_edge(graph["id"], from_id=a, to_id=b)
    mindmaps.create_group(graph["id"], title="一组")
    mindmaps.delete(graph["id"])
    with mindmaps.database.connect() as connection:
        for table in ("mindmap_edges", "mindmap_groups"):
            count = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            assert count == 0


# --------------------------------------------------------------- 分组

def test_group_membership_and_dissolve_keeps_cards(mindmaps, graph):
    created = mindmaps.create_group(
        graph["id"], title="证候", x=10, y=20, w=400, h=300, color="#00aabb"
    )
    group_id = created["group_id"]
    assert created["groups"][0]["title"] == "证候"
    a, = _make_nodes(mindmaps, graph["id"], "甲")
    joined = mindmaps.update_node(graph["id"], a, group_id=group_id)
    assert next(node for node in joined["nodes"] if node["id"] == a)["group_id"] == group_id
    renamed = mindmaps.update_group(graph["id"], group_id, title="经络", w=9000)
    assert renamed["groups"][0]["title"] == "经络"
    assert renamed["groups"][0]["w"] == 4000
    dissolved = mindmaps.delete_group(graph["id"], group_id)
    assert dissolved["groups"] == []
    assert all(node["group_id"] is None for node in dissolved["nodes"])
    assert [node["text"] for node in dissolved["nodes"]] == ["甲"]


def test_group_must_belong_to_the_same_graph(mindmaps):
    first = mindmaps.create(title="图一")["graph"]["id"]
    second = mindmaps.create(title="图二")["graph"]["id"]
    group_id = mindmaps.create_group(first, title="一组")["group_id"]
    with pytest.raises(ValueError):
        mindmaps.create_node(second, text="跨图归组", group_id=group_id)


def test_group_validation(mindmaps, graph):
    with pytest.raises(LookupError):
        mindmaps.update_group(graph["id"], str(uuid.uuid4()), title="不存在")
    with pytest.raises(ValueError):
        mindmaps.create_group(graph["id"], title="坏宽", w="很宽")


# --------------------------------------------------------------- 批量落库

def test_save_board_batch_bumps_rev_once(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    group_id = mindmaps.create_group(graph["id"], title="一组")["group_id"]
    before = mindmaps.get(graph["id"])["graph"]["rev"]
    payload = mindmaps.save_board(
        graph["id"],
        nodes=[
            {"id": a, "x": 100, "y": 200, "w": 280, "h": 80, "group_id": group_id},
            {"id": b, "x": 500, "y": 200},
        ],
        groups=[{"id": group_id, "x": 50, "y": 150, "title": "改名了"}],
    )
    assert payload["graph"]["rev"] == before + 1
    by_id = {node["id"]: node for node in payload["nodes"]}
    assert (by_id[a]["x"], by_id[a]["y"], by_id[a]["group_id"]) == (100.0, 200.0, group_id)
    assert (by_id[b]["x"], by_id[b]["y"]) == (500.0, 200.0)
    assert payload["groups"][0]["title"] == "改名了"


def test_save_board_replaces_edges_and_clears_them(mindmaps, graph):
    a, b, c = _make_nodes(mindmaps, graph["id"], "甲", "乙", "丙")
    mindmaps.create_edge(graph["id"], from_id=a, to_id=b, label="旧连线")
    # 树 → 白板一次性烘焙：edges 传了就整表替换（此处曾因 graph 未定义抛 NameError）
    baked = mindmaps.save_board(
        graph["id"],
        nodes=[{"id": item, "x": index * 300, "y": 0} for index, item in enumerate((a, b, c))],
        edges=[
            {"from_id": a, "to_id": b, "from_side": "right", "to_side": "left"},
            {"from_id": b, "to_id": c, "from_side": "bottom", "to_side": "top"},
        ],
    )
    assert len(baked["edges"]) == 2
    assert all(edge["label"] == "" for edge in baked["edges"])
    cleared = mindmaps.save_board(graph["id"], edges=[])
    assert cleared["edges"] == []
    assert len(cleared["nodes"]) == 3


def test_save_board_keeps_edges_when_not_supplied(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    mindmaps.create_edge(graph["id"], from_id=a, to_id=b)
    payload = mindmaps.save_board(
        graph["id"], nodes=[{"id": a, "x": 12, "y": 34}]
    )
    assert len(payload["edges"]) == 1


def test_save_board_rejects_bad_payloads(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    with pytest.raises(ValueError):
        mindmaps.save_board(graph["id"])
    with pytest.raises(ValueError):
        mindmaps.save_board(graph["id"], nodes="不是数组")
    with pytest.raises(LookupError):
        mindmaps.save_board(graph["id"], nodes=[{"id": str(uuid.uuid4()), "x": 1}])
    with pytest.raises(ValueError):
        mindmaps.save_board(graph["id"], edges=[{"from_id": a, "to_id": a}])


def test_stale_rev_conflicts_on_board_writes(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    with pytest.raises(MindMapConflict):
        mindmaps.save_board(
            graph["id"], nodes=[{"id": a, "x": 1, "y": 2}], expected_rev=0
        )
    with pytest.raises(MindMapConflict):
        mindmaps.create_edge(graph["id"], from_id=a, to_id=b, expected_rev=0)


# --------------------------------------------------------------- 快照 / 撤销

def test_restore_without_board_payload_preserves_edges_and_groups(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    mindmaps.create_edge(graph["id"], from_id=a, to_id=b, label="保留我")
    mindmaps.create_group(graph["id"], title="保留组")
    payload = mindmaps.get(graph["id"])
    nodes, _edges, _groups = _frame(payload)
    nodes[0]["text"] = "甲（改过）"
    restored = mindmaps.restore(graph["id"], nodes=nodes)  # 旧调用：只传 nodes
    assert next(node for node in restored["nodes"] if node["id"] == a)["text"] == "甲（改过）"
    assert len(restored["edges"]) == 1
    assert restored["edges"][0]["label"] == "保留我"
    assert len(restored["groups"]) == 1


def test_restore_full_board_snapshot(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    group_id = mindmaps.create_group(graph["id"], title="一组")["group_id"]
    mindmaps.save_board(
        graph["id"],
        nodes=[{"id": a, "x": 11, "y": 22, "w": 240, "h": 72, "group_id": group_id},
               {"id": b, "x": 44, "y": 55}],
        edges=[{"from_id": a, "to_id": b, "label": "关联"}],
    )
    payload = mindmaps.get(graph["id"])
    nodes, edges, groups = _frame(payload)
    # 模拟撤销：删掉一条边、挪走一个节点、改组名
    remaining_nodes = [node for node in nodes if node["id"] == a]
    restored = mindmaps.restore(
        graph["id"], nodes=remaining_nodes, edges=[],
        groups=[{**groups[0], "title": "撤销后的组"}],
    )
    assert [node["text"] for node in restored["nodes"]] == ["甲"]
    assert restored["nodes"][0]["x"] == 11.0
    assert restored["nodes"][0]["group_id"] == group_id
    assert restored["edges"] == []
    assert restored["groups"][0]["title"] == "撤销后的组"


def test_export_markdown_lists_board_edges_and_groups(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "足三里", "合谷")
    group_id = mindmaps.create_group(graph["id"], title="腧穴")["group_id"]
    mindmaps.save_board(
        graph["id"],
        nodes=[{"id": a, "x": 10, "y": 20, "group_id": group_id}],
        edges=[{"from_id": a, "to_id": b, "label": "配伍"}],
    )
    content, _ = mindmaps.export_markdown(graph["id"])
    assert "## 白板关联" in content
    assert "分组「腧穴」：足三里" in content
    assert "足三里 → 合谷（配伍）" in content


def test_edge_snapshot_rejects_duplicate_ids(mindmaps, graph):
    a, b = _make_nodes(mindmaps, graph["id"], "甲", "乙")
    edge_id = str(uuid.uuid4())
    with pytest.raises(ValueError):
        mindmaps.restore(
            graph["id"],
            nodes=_frame(mindmaps.get(graph["id"]))[0],
            edges=[
                {"id": edge_id, "from_id": a, "to_id": b},
                {"id": edge_id, "from_id": b, "to_id": a},
            ],
        )


# --------------------------------------------------------------- HTTP

def database_service(database):
    """最小 LibraryService 替身：只需要 database 供 handler 使用。"""

    class _Service:
        def __init__(self, instance):
            self.database = instance

        def list_books(self):
            return []

    return _Service(database)


def test_http_board_flow(database):
    from test_api import request_json, running_server

    store = MindMapService(database)
    with running_server(database_service(database), mindmaps=store) as (base, token):
        def call(path, *, method="GET", payload=None, expect=200):
            kwargs = {"method": method}
            headers = {}
            if payload is not None:
                kwargs["data"] = json.dumps(payload).encode()
                headers["Content-Type"] = "application/json"
            status, body = request_json(
                f"{base}{path}", token, headers=headers, **kwargs
            )
            assert status == expect, (status, body)
            return body

        created = call(
            "/api/mindmaps", method="POST", expect=201,
            payload={"title": "白板", "layout_mode": "CANVAS",
                     "book_source_revision_id": REVISION_ID},
        )
        assert created["graph"]["layout_mode"] == "CANVAS"
        graph_id = created["graph"]["id"]

        a = call(f"/api/mindmaps/{graph_id}/nodes", method="POST", expect=201,
                 payload={"text": "甲", "x": 10, "y": 20, "w": 240, "h": 72})["node_id"]
        b = call(f"/api/mindmaps/{graph_id}/nodes", method="POST", expect=201,
                 payload={"text": "乙", "x": 400, "y": 20})["node_id"]

        edge = call(f"/api/mindmaps/{graph_id}/edges", method="POST", expect=201,
                    payload={"from_id": a, "to_id": b, "label": "相关"})
        edge_id = edge["edges"][0]["id"]
        group_id = call(f"/api/mindmaps/{graph_id}/groups", method="POST", expect=201,
                        payload={"title": "一组", "x": 0, "y": 0})["group_id"]

        board = call(f"/api/mindmaps/{graph_id}/board", method="POST",
                     payload={"nodes": [{"id": a, "x": 88, "y": 99, "group_id": group_id}],
                              "groups": [{"id": group_id, "title": "改名"}]})
        assert next(node for node in board["nodes"] if node["id"] == a)["x"] == 88.0
        assert len(board["edges"]) == 1  # 不传 edges 时连线原样保留

        patched = call(f"/api/mindmaps/{graph_id}/edges/{edge_id}", method="PATCH",
                       payload={"label": "改成因果"})
        assert patched["edges"][0]["label"] == "改成因果"

        grouped = call(f"/api/mindmaps/{graph_id}/groups/{group_id}", method="PATCH",
                       payload={"title": "HTTP 改名"})
        assert grouped["groups"][0]["title"] == "HTTP 改名"

        loaded = call(f"/api/mindmaps/{graph_id}")
        assert loaded["graph"]["layout_mode"] == "CANVAS"
        assert len(loaded["nodes"]) == 2 and len(loaded["edges"]) == 1
        assert len(loaded["groups"]) == 1


def test_http_board_rejects_unknown_fields(database):
    from test_api import request_json, running_server

    store = MindMapService(database)
    with running_server(database_service(database), mindmaps=store) as (base, token):
        graph_id = store.create(title="白板")["graph"]["id"]
        for path in (
            f"/api/mindmaps/{graph_id}/edges",
            f"/api/mindmaps/{graph_id}/groups",
            f"/api/mindmaps/{graph_id}/board",
        ):
            with pytest.raises(HTTPError) as rejected:
                request_json(
                    f"{base}{path}", token, method="POST",
                    data=json.dumps({"evil": True}).encode(),
                    headers={"Content-Type": "application/json"},
                )
            assert rejected.value.code == 400


def test_save_board_upserts_group_with_nodes(mindmaps, graph):
    """选中成组：一笔 /board 同时新建分组并写入两张卡的 group_id。"""
    a, b = _make_nodes(mindmaps, graph["id"], "甲卡片", "乙卡片")
    group_id = str(uuid.uuid4())
    before = mindmaps.get(graph["id"])["graph"]["rev"]
    payload = mindmaps.save_board(
        graph["id"],
        nodes=[{"id": a, "group_id": group_id}, {"id": b, "group_id": group_id}],
        groups=[{"id": group_id, "title": "成组", "x": 10, "y": 20, "w": 400, "h": 200}],
    )
    assert payload["graph"]["rev"] == before + 1
    assert any(item["id"] == group_id for item in payload["groups"])
    by_id = {item["id"]: item for item in payload["nodes"]}
    assert by_id[a]["group_id"] == group_id
    assert by_id[b]["group_id"] == group_id
    # 同 id 再提交一次只更新，不重复建组。
    again = mindmaps.save_board(
        graph["id"], groups=[{"id": group_id, "x": 30, "y": 40}]
    )
    matches = [item for item in again["groups"] if item["id"] == group_id]
    assert len(matches) == 1
    assert matches[0]["x"] == 30.0
    assert matches[0]["title"] == "成组"
