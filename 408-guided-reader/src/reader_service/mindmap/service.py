"""思维导图（迁移 33）。

分工与 ``notes.py`` 一致：数据库只在本地 ``state.sqlite3``，不经过任何外部服务。

三条不变量，改代码前先读：

1. **结构即真相**。节点只存 ``parent_id`` + ``order_index``，坐标是布局算法的
   产物，不入库。改父级之后不会有"陈旧坐标"这种脏数据。
2. **写操作走 rev 乐观锁**。整图一个版本号，``UPDATE ... WHERE rev = ?`` 就是
   CAS；命中 0 行说明另一个窗口先改了，抛 :class:`MindMapConflict` 并回吐当前
   图，让前端决定覆盖还是重载。
3. **引用是弱引用**。正文里的 ``@{uuid|文本}`` 由服务端解析成 ``mindmap_refs``
   行；批注被删（或 PDF 重传导致 revision 级联删除）后引用降级成 ``MISSING``，
   快照仍可读。绝不因为批注消失而删掉用户写的节点。
"""

from __future__ import annotations

import math
import re
from datetime import UTC, datetime
from uuid import uuid4

TITLE_LIMIT = 120
TEXT_LIMIT = 8000
QUOTE_SNAPSHOT_LIMIT = 200
CHAPTER_KEY_LIMIT = 200
MAX_NODES_PER_GRAPH = 5000
MAX_BATCH_NODES = 500
SCOPES = ("BOOK", "CHAPTER")
ORDER_STEP = 1024

# @{uuid|显示文案} —— 只认标准 uuid，避免正文里随手写的 @{...} 被误当引用
_REF = re.compile(r"@\{([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}"
                  r"-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\|([^}\r\n]{0,200})\}")
_NODE_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_HEX_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
_UNSET = object()
# 文件名里不能出现的字符（Windows 比 POSIX 严，按严的来）
_UNSAFE_NAME = re.compile(r'[\\/:*?"<>|\r\n\t]+')


def _clean_snapshot(value) -> list[dict]:
    """校验「整图快照」——撤销/重做把前端栈里的一帧整体写回。

    要求 id 完整（撤销后节点 id 不变，refs 与选中态才不会乱跳）、父子关系
    闭合且无环。顺序不做要求：写入时先全部挂空再回填父级，父先子后由两遍
    写解决。
    """
    if not isinstance(value, list):
        raise ValueError("快照格式不对：nodes 必须是数组。")
    if len(value) > MAX_NODES_PER_GRAPH:
        raise ValueError(f"单张导图最多 {MAX_NODES_PER_GRAPH:,} 个节点。")
    cleaned: list[dict] = []
    seen: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, dict):
            raise ValueError(f"第 {index + 1} 个快照节点格式不对。")
        node_id = str(item.get("id") or "").strip().lower()
        if not _NODE_ID.match(node_id):
            raise ValueError(f"第 {index + 1} 个快照节点的 id 无效。")
        if node_id in seen:
            raise ValueError("快照里有重复节点。")
        seen.add(node_id)
        parent = item.get("parent_id")
        if parent in (None, ""):
            parent = None
        else:
            parent = str(parent).strip().lower()
            if parent == node_id:
                raise ValueError("快照里的父子关系不成立。")
        order = item.get("order_index")
        if isinstance(order, bool) or not isinstance(order, int) or order < 0:
            order = (index + 1) * ORDER_STEP
        cleaned.append({
            "id": node_id,
            "parent_id": parent,
            "order_index": order,
            "text": _clean_text(item.get("text")),
            "collapsed": 0 if item.get("collapsed") is None
            else _clean_collapsed(item.get("collapsed")),
            "color": _clean_color(item.get("color")),
            "kind": _clean_kind(item.get("kind")),
            "back": _clean_back(item.get("back")),
            "tags": _clean_tags(item.get("tags")),
            "x": _clean_coord(item.get("x")),
            "y": _clean_coord(item.get("y")),
            "w": _clean_coord(item.get("w"), minimum=160, maximum=560),
            "h": _clean_coord(item.get("h"), minimum=40, maximum=600),
            "group_id": str(item.get("group_id") or "").strip().lower() or None,
        })
    parents = {item["id"]: item["parent_id"] for item in cleaned}
    for item in cleaned:
        cursor = item["parent_id"]
        if cursor is not None and cursor not in seen:
            raise ValueError("快照里的父子关系不成立。")
        path = {item["id"]}
        while cursor is not None:
            if cursor in path:
                raise ValueError("快照里的父子关系成环，已拒绝。")
            path.add(cursor)
            cursor = parents.get(cursor)
    return cleaned


def _safe_name(value: str, default: str = "思维导图") -> str:
    text = _UNSAFE_NAME.sub(" ", str(value or "")).strip()
    return text[:80] or default


class MindMapNotFound(LookupError):
    """图或节点不存在（含越权访问别的图里的节点）。"""


class MindMapConflict(Exception):
    """乐观锁冲突。``current`` 是最新整图，供前端提示"另一个窗口改过了"。"""

    def __init__(self, message: str, current: dict | None = None):
        super().__init__(message)
        self.current = current


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _clean_title(value, default: str = "思维导图") -> str:
    if value is None:
        return default
    if not isinstance(value, str):
        raise ValueError("导图标题必须是文本。")
    text = " ".join(value.split())
    return text[:TITLE_LIMIT] or default


def _clean_scope(value) -> str:
    if value is None:
        return "BOOK"
    if not isinstance(value, str) or value.strip().upper() not in SCOPES:
        raise ValueError("导图范围只能是 BOOK（全书）或 CHAPTER（章节）。")
    return value.strip().upper()


def _clean_text(value) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("节点内容必须是文本。")
    text = value.replace("\r\n", "\n").replace("\r", "\n")
    if len(text) > TEXT_LIMIT:
        raise ValueError(f"单个节点最多 {TEXT_LIMIT:,} 字符。")
    return text


def _clean_color(value):
    if value in (None, ""):
        return None
    if not isinstance(value, str) or not _HEX_COLOR.match(value.strip()):
        raise ValueError("节点颜色必须是 #RRGGBB。")
    return value.strip().upper()


def _clean_kind(value) -> str:
    """节点类型：NODE 普通节点 / CARD 摘录卡。旧数据统一回落成 NODE。"""
    if value in (None, ""):
        return "NODE"
    if not isinstance(value, str) or value.strip().upper() not in ("NODE", "CARD"):
        raise ValueError("节点类型只能是 NODE 或 CARD。")
    return value.strip().upper()


def _clean_back(value) -> str:
    """卡片背面（自己的理解）。复用正文长度限制，普通节点传空串。"""
    return _clean_text(value or "")


def _clean_tags(value) -> str:
    """标签：接受数组或逗号分隔字符串，去重、限长、最多 8 个。"""
    if value in (None, ""):
        return ""
    items = [str(item) for item in value] if isinstance(value, (list, tuple)) \
        else re.split(r"[,，;；]", str(value))
    cleaned = []
    for item in items:
        tag = item.strip()[:24]
        if tag and tag not in cleaned:
            cleaned.append(tag)
    return ",".join(cleaned[:8])


def _clean_collapsed(value) -> int:
    if isinstance(value, bool):
        return 1 if value else 0
    if isinstance(value, int) and value in (0, 1):
        return value
    raise ValueError("折叠状态无效。")


def _clean_chapter_key(value):
    if value in (None, ""):
        return None
    if not isinstance(value, str):
        raise ValueError("章节标识必须是文本。")
    return value.strip()[:CHAPTER_KEY_LIMIT] or None


def _clean_coord(value, *, minimum=None, maximum=None):
    """白板坐标：None 表示还没手动摆过；数字必须是有限值并夹在范围内。"""
    if value in (None, ""):
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("坐标必须是数字。")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("坐标必须是有限数字。")
    if minimum is not None:
        number = max(number, minimum)
    if maximum is not None:
        number = min(number, maximum)
    return round(number, 2)


def _clean_side(value, default="right") -> str:
    if value in (None, ""):
        return default
    if not isinstance(value, str) or value.strip().lower() not in ("top", "right", "bottom", "left"):
        raise ValueError("连线端点方向无效。")
    return value.strip().lower()


def _clean_layout_mode(value) -> str:
    if value in (None, ""):
        return "TREE"
    if not isinstance(value, str) or value.strip().upper() not in ("TREE", "CANVAS"):
        raise ValueError("布局模式只能是 TREE 或 CANVAS。")
    return value.strip().upper()


def _clean_label(value) -> str:
    return _clean_text(value or "")[:200]


def _clean_edge_snapshot(value) -> list[dict]:
    if not isinstance(value, list):
        raise ValueError("连线快照必须是数组。")
    cleaned, seen = [], set()
    for index, item in enumerate(value):
        if not isinstance(item, dict):
            raise ValueError(f"第 {index + 1} 条连线格式不对。")
        edge_id = str(item.get("id") or "").strip().lower()
        if not _NODE_ID.match(edge_id) or edge_id in seen:
            raise ValueError("连线快照里有无效或重复的 id。")
        seen.add(edge_id)
        cleaned.append({
            "id": edge_id,
            "from_id": str(item.get("from_id") or "").strip().lower(),
            "to_id": str(item.get("to_id") or "").strip().lower(),
            "from_side": _clean_side(item.get("from_side"), "right"),
            "to_side": _clean_side(item.get("to_side"), "left"),
            "label": _clean_label(item.get("label")),
            "color": _clean_color(item.get("color")),
        })
    return cleaned


def _clean_group_snapshot(value) -> list[dict]:
    if not isinstance(value, list):
        raise ValueError("分组快照必须是数组。")
    cleaned, seen = [], set()
    for index, item in enumerate(value):
        if not isinstance(item, dict):
            raise ValueError(f"第 {index + 1} 个分组格式不对。")
        group_id = str(item.get("id") or "").strip().lower()
        if not _NODE_ID.match(group_id) or group_id in seen:
            raise ValueError("分组快照里有无效或重复的 id。")
        seen.add(group_id)
        cleaned.append({
            "id": group_id,
            "title": _clean_title(item.get("title"), "分组"),
            "x": _clean_coord(item.get("x")) or 0,
            "y": _clean_coord(item.get("y")) or 0,
            "w": _clean_coord(item.get("w"), minimum=160, maximum=4000) or 320,
            "h": _clean_coord(item.get("h"), minimum=100, maximum=4000) or 220,
            "color": _clean_color(item.get("color")),
        })
    return cleaned


def _clean_rev(value):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("版本号无效。")
    return value


class MindMapService:
    """SQLite-backed mind maps bound to a book revision (optionally a chapter)."""

    def __init__(self, database):
        self.database = database

    # -- 行转换 -------------------------------------------------------------

    @staticmethod
    def _graph_row(row) -> dict:
        return {
            "id": row["id"],
            "title": row["title"],
            "scope": row["scope"],
            "book_source_revision_id": row["book_source_revision_id"],
            "book_title_snapshot": row["book_title_snapshot"],
            "chapter_key": row["chapter_key"],
            "chapter_title_snapshot": row["chapter_title_snapshot"],
            "layout_mode": row["layout_mode"] if "layout_mode" in row.keys() else "TREE",
            "rev": row["rev"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _node_row(row) -> dict:
        return {
            "id": row["id"],
            "graph_id": row["graph_id"],
            "parent_id": row["parent_id"],
            "order_index": row["order_index"],
            "text": row["text"],
            "collapsed": bool(row["collapsed"]),
            "color": row["color"],
            "kind": row["kind"] if "kind" in row.keys() else "NODE",
            "back": row["back"] if "back" in row.keys() else "",
            "tags": row["tags"] if "tags" in row.keys() else "",
            "x": row["x"] if "x" in row.keys() else None,
            "y": row["y"] if "y" in row.keys() else None,
            "w": row["w"] if "w" in row.keys() else None,
            "h": row["h"] if "h" in row.keys() else None,
            "group_id": row["group_id"] if "group_id" in row.keys() else None,
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _ref_row(row) -> dict:
        return {
            "id": row["id"],
            "node_id": row["node_id"],
            "annotation_id": row["annotation_id"],
            "quote_snapshot": row["quote_snapshot"],
            "page_index": row["page_index"],
            "book_title_snapshot": row["book_title_snapshot"],
            "anchor_state": row["anchor_state"],
        }

    @staticmethod
    def _edge_row(row) -> dict:
        return {
            "id": row["id"], "graph_id": row["graph_id"],
            "from_id": row["from_id"], "to_id": row["to_id"],
            "from_side": row["from_side"], "to_side": row["to_side"],
            "label": row["label"], "color": row["color"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
        }

    @staticmethod
    def _group_row(row) -> dict:
        return {
            "id": row["id"], "graph_id": row["graph_id"],
            "title": row["title"], "x": row["x"], "y": row["y"],
            "w": row["w"], "h": row["h"], "color": row["color"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
        }

    # -- 内部工具 -----------------------------------------------------------

    @staticmethod
    def _resolve_book(connection, revision_id):
        if revision_id in (None, ""):
            return None, None
        if not isinstance(revision_id, str):
            raise ValueError("关联教材无效。")
        row = connection.execute(
            """
            SELECT r.id, b.title
            FROM book_source_revisions r
            JOIN books b ON b.id = r.book_id
            WHERE r.id = ?
            """,
            (revision_id,),
        ).fetchone()
        if row is None:
            raise ValueError("关联的教材不存在或已被删除。")
        return row["id"], row["title"]

    @staticmethod
    def _fetch_graph(connection, graph_id: str):
        row = connection.execute(
            "SELECT * FROM mindmap_graphs WHERE id = ?", (str(graph_id),)
        ).fetchone()
        if row is None:
            raise MindMapNotFound("这张导图不存在或已被删除。")
        return row

    @staticmethod
    def _fetch_node(connection, graph_id: str, node_id: str):
        row = connection.execute(
            "SELECT * FROM mindmap_nodes WHERE id = ? AND graph_id = ?",
            (str(node_id), str(graph_id)),
        ).fetchone()
        if row is None:
            raise MindMapNotFound("这个节点不存在或已被删除。")
        return row

    def _bump(self, connection, graph_id: str, expected_rev) -> None:
        """CAS 抬版本号；命中 0 行即冲突（或图已不存在）。"""
        now = _now()
        if expected_rev is None:
            cursor = connection.execute(
                "UPDATE mindmap_graphs SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, str(graph_id)),
            )
        else:
            cursor = connection.execute(
                "UPDATE mindmap_graphs SET rev = rev + 1, updated_at = ? "
                "WHERE id = ? AND rev = ?",
                (now, str(graph_id), expected_rev),
            )
        if cursor.rowcount == 1:
            return
        row = connection.execute(
            "SELECT rev FROM mindmap_graphs WHERE id = ?", (str(graph_id),)
        ).fetchone()
        if row is None:
            raise MindMapNotFound("这张导图不存在或已被删除。")
        raise MindMapConflict("这张导图在别处被修改过，请重新载入。", self._load(connection, graph_id))

    @staticmethod
    def _siblings(connection, graph_id: str, parent_id) -> list:
        if parent_id is None:
            rows = connection.execute(
                "SELECT id, order_index FROM mindmap_nodes "
                "WHERE graph_id = ? AND parent_id IS NULL ORDER BY order_index, created_at",
                (str(graph_id),),
            ).fetchall()
        else:
            rows = connection.execute(
                "SELECT id, order_index FROM mindmap_nodes "
                "WHERE graph_id = ? AND parent_id = ? ORDER BY order_index, created_at",
                (str(graph_id), str(parent_id)),
            ).fetchall()
        return [dict(row) for row in rows]

    @staticmethod
    def _renumber(connection, siblings: list) -> None:
        for index, item in enumerate(siblings, start=1):
            connection.execute(
                "UPDATE mindmap_nodes SET order_index = ? WHERE id = ?",
                (index * ORDER_STEP, item["id"]),
            )

    @staticmethod
    def _descendant_ids(connection, graph_id: str, node_id: str) -> list[str]:
        rows = connection.execute(
            """
            WITH RECURSIVE sub(id) AS (
                SELECT id FROM mindmap_nodes WHERE id = ? AND graph_id = ?
                UNION ALL
                SELECT n.id FROM mindmap_nodes n
                JOIN sub ON n.parent_id = sub.id
                WHERE n.graph_id = ?
            )
            SELECT id FROM sub
            """,
            (str(node_id), str(graph_id), str(graph_id)),
        ).fetchall()
        return [row["id"] for row in rows]

    @staticmethod
    def _node_count(connection, graph_id: str) -> int:
        return connection.execute(
            "SELECT COUNT(*) FROM mindmap_nodes WHERE graph_id = ?", (str(graph_id),)
        ).fetchone()[0]

    # -- 引用（@{uuid|文本}） ------------------------------------------------

    @staticmethod
    def parse_refs(text: str) -> list[tuple[str, str]]:
        """从节点正文里提取 ``(annotation_id, 显示文案)``，去重且保序。"""
        if not text or "@{" not in text:
            return []
        found: list[tuple[str, str]] = []
        seen: set[str] = set()
        for match in _REF.finditer(text):
            annotation_id = match.group(1).lower()
            if annotation_id in seen:
                continue
            seen.add(annotation_id)
            found.append((annotation_id, match.group(2).strip()))
        return found

    def _annotation_index(self, connection, revision_id, annotation_ids: list[str]) -> dict:
        """批量查批注，返回 ``{id: row}``；查不到的就是失效引用。"""
        if not annotation_ids:
            return {}
        marks = ", ".join("?" for _ in annotation_ids)
        sql = f"SELECT id, quote, body, pdf_page_index, kind FROM annotations WHERE id IN ({marks})"
        params: list = list(annotation_ids)
        if revision_id:
            sql += " AND book_source_revision_id = ?"
            params.append(revision_id)
        return {row["id"]: dict(row) for row in connection.execute(sql, tuple(params))}

    def _sync_refs(self, connection, graph_row, node_id: str, text: str,
                   existed: bool) -> None:
        """让 refs 表与正文里的 @ 标记对齐（增/删/降级）。"""
        parsed = self.parse_refs(text)
        wanted = {annotation_id for annotation_id, _ in parsed}
        current = {
            row["annotation_id"]
            for row in connection.execute(
                "SELECT annotation_id FROM mindmap_refs WHERE node_id = ?", (str(node_id),)
            )
        }
        stale = current - wanted
        if stale:
            marks = ", ".join("?" for _ in stale)
            connection.execute(
                f"DELETE FROM mindmap_refs WHERE node_id = ? AND annotation_id IN ({marks})",
                (str(node_id), *stale),
            )
        fresh = [(annotation_id, label) for annotation_id, label in parsed
                 if annotation_id not in current]
        if not fresh:
            return
        index = self._annotation_index(
            connection, graph_row["book_source_revision_id"], [item[0] for item in fresh]
        )
        book_title = graph_row["book_title_snapshot"]
        now = _now()
        for annotation_id, label in fresh:
            annotation = index.get(annotation_id)
            if annotation is None:
                snapshot = label[:QUOTE_SNAPSHOT_LIMIT]
                page_index = None
                state = "MISSING"
            else:
                quote = (annotation.get("quote") or "").strip()
                if not quote:
                    quote = (annotation.get("body") or "").strip()
                snapshot = (quote or label)[:QUOTE_SNAPSHOT_LIMIT]
                page_index = annotation.get("pdf_page_index")
                state = "LIVE"
            connection.execute(
                """
                INSERT INTO mindmap_refs
                    (id, graph_id, node_id, annotation_id, quote_snapshot,
                     page_index, book_title_snapshot, anchor_state, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(node_id, annotation_id) DO NOTHING
                """,
                (
                    str(uuid4()),
                    graph_row["id"],
                    str(node_id),
                    annotation_id,
                    snapshot,
                    page_index,
                    book_title,
                    state,
                    now,
                ),
            )

    def _refresh_anchor_states(self, connection, graph_row) -> None:
        """打开图时批量校验：批注没了就把引用降级成 MISSING（不删行）。"""
        refs = connection.execute(
            "SELECT id, annotation_id, anchor_state FROM mindmap_refs WHERE graph_id = ?",
            (graph_row["id"],),
        ).fetchall()
        if not refs:
            return
        ids = sorted({row["annotation_id"] for row in refs})
        alive = set(self._annotation_index(
            connection, graph_row["book_source_revision_id"], ids
        ))
        for row in refs:
            state = "LIVE" if row["annotation_id"] in alive else "MISSING"
            if state != row["anchor_state"]:
                connection.execute(
                    "UPDATE mindmap_refs SET anchor_state = ? WHERE id = ?",
                    (state, row["id"]),
                )

    # -- 读 -----------------------------------------------------------------

    def _load(self, connection, graph_id: str) -> dict:
        graph = self._fetch_graph(connection, graph_id)
        nodes = connection.execute(
            "SELECT * FROM mindmap_nodes WHERE graph_id = ? "
            "ORDER BY parent_id, order_index, created_at",
            (graph["id"],),
        ).fetchall()
        refs = connection.execute(
            "SELECT * FROM mindmap_refs WHERE graph_id = ? ORDER BY created_at",
            (graph["id"],),
        ).fetchall()
        edges = connection.execute(
            "SELECT * FROM mindmap_edges WHERE graph_id = ? ORDER BY created_at",
            (graph["id"],),
        ).fetchall()
        groups = connection.execute(
            "SELECT * FROM mindmap_groups WHERE graph_id = ? ORDER BY created_at",
            (graph["id"],),
        ).fetchall()
        return {
            "graph": self._graph_row(graph),
            "nodes": [self._node_row(row) for row in nodes],
            "refs": [self._ref_row(row) for row in refs],
            "edges": [self._edge_row(row) for row in edges],
            "groups": [self._group_row(row) for row in groups],
        }

    def list_graphs(self, revision_id: str | None = None) -> dict:
        with self.database.connect() as connection:
            where = ""
            params: tuple = ()
            if revision_id:
                where = " WHERE g.book_source_revision_id = ?"
                params = (str(revision_id),)
            rows = connection.execute(
                f"""
                SELECT g.*,
                       (SELECT COUNT(*) FROM mindmap_nodes n WHERE n.graph_id = g.id) AS node_count,
                       (SELECT COUNT(*) FROM mindmap_refs r WHERE r.graph_id = g.id) AS ref_count
                FROM mindmap_graphs g{where}
                ORDER BY g.updated_at DESC, g.rowid DESC
                """,
                params,
            ).fetchall()
        graphs = []
        for row in rows:
            item = self._graph_row(row)
            item["node_count"] = row["node_count"]
            item["ref_count"] = row["ref_count"]
            graphs.append(item)
        return {"graphs": graphs}

    def get(self, graph_id: str) -> dict:
        with self.database.connect() as connection:
            row = self._fetch_graph(connection, graph_id)
            self._refresh_anchor_states(connection, row)
            return self._load(connection, graph_id)

    # -- 图 -----------------------------------------------------------------

    def create(
        self,
        *,
        title=None,
        scope=None,
        book_source_revision_id=None,
        chapter_key=None,
        chapter_title=None,
        layout_mode=None,
    ) -> dict:
        clean_scope = _clean_scope(scope)
        clean_layout = _clean_layout_mode(layout_mode)
        clean_chapter_key = _clean_chapter_key(chapter_key)
        clean_chapter_title = None
        if chapter_title is not None:
            if not isinstance(chapter_title, str):
                raise ValueError("章节标题必须是文本。")
            clean_chapter_title = " ".join(chapter_title.split())[:TITLE_LIMIT] or None
        default_title = "章节总结" if clean_scope == "CHAPTER" else "全书总结"
        clean_title = _clean_title(title, default_title)
        if clean_scope == "CHAPTER" and clean_title == default_title \
                and clean_chapter_title:
            clean_title = clean_chapter_title
        graph_id = str(uuid4())
        now = _now()
        with self.database.connect() as connection:
            revision_id, book_title = self._resolve_book(connection, book_source_revision_id)
            connection.execute(
                """
                INSERT INTO mindmap_graphs
                    (id, title, scope, book_source_revision_id, book_title_snapshot,
                     chapter_key, chapter_title_snapshot, layout_mode, rev,
                     created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                """,
                (
                    graph_id,
                    clean_title,
                    clean_scope,
                    revision_id,
                    book_title,
                    clean_chapter_key,
                    clean_chapter_title,
                    clean_layout,
                    now,
                    now,
                ),
            )
            return self._load(connection, graph_id)

    def update(
        self,
        graph_id: str,
        *,
        expected_rev=None,
        title=_UNSET,
        scope=_UNSET,
        book_source_revision_id=_UNSET,
        chapter_key=_UNSET,
        chapter_title=_UNSET,
        layout_mode=_UNSET,
    ) -> dict:
        changes: dict = {}
        with self.database.connect() as connection:
            row = self._fetch_graph(connection, graph_id)
            if layout_mode is not _UNSET:
                changes["layout_mode"] = _clean_layout_mode(layout_mode)
            if title is not _UNSET:
                changes["title"] = _clean_title(title, row["title"])
            if scope is not _UNSET:
                changes["scope"] = _clean_scope(scope)
            if book_source_revision_id is not _UNSET:
                revision_id, book_title = self._resolve_book(
                    connection, book_source_revision_id
                )
                changes["book_source_revision_id"] = revision_id
                changes["book_title_snapshot"] = book_title
            if chapter_key is not _UNSET:
                changes["chapter_key"] = _clean_chapter_key(chapter_key)
            if chapter_title is not _UNSET:
                if chapter_title in (None, ""):
                    changes["chapter_title_snapshot"] = None
                elif not isinstance(chapter_title, str):
                    raise ValueError("章节标题必须是文本。")
                else:
                    changes["chapter_title_snapshot"] = (
                        " ".join(chapter_title.split())[:TITLE_LIMIT] or None
                    )
            if not changes:
                raise ValueError("没有可更新的导图字段。")
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            assignments = ", ".join(f"{name} = ?" for name in changes)
            connection.execute(
                f"UPDATE mindmap_graphs SET {assignments} WHERE id = ?",
                (*changes.values(), str(graph_id)),
            )
            return self._load(connection, graph_id)

    def delete(self, graph_id: str) -> None:
        with self.database.connect() as connection:
            cursor = connection.execute(
                "DELETE FROM mindmap_graphs WHERE id = ?", (str(graph_id),)
            )
            if cursor.rowcount == 0:
                raise MindMapNotFound("这张导图不存在或已被删除。")

    # -- 节点 ---------------------------------------------------------------

    def create_node(
        self,
        graph_id: str,
        *,
        parent_id=None,
        after_id=None,
        text=None,
        color=None,
        collapsed=None,
        kind=None,
        back=None,
        tags=None,
        x=None,
        y=None,
        w=None,
        h=None,
        group_id=None,
        expected_rev=None,
    ) -> dict:
        clean_text = _clean_text(text)
        clean_kind = _clean_kind(kind)
        clean_back = _clean_back(back)
        clean_tags = _clean_tags(tags)
        with self.database.connect() as connection:
            graph = self._fetch_graph(connection, graph_id)
            if self._node_count(connection, graph_id) >= MAX_NODES_PER_GRAPH:
                raise ValueError(f"单张导图最多 {MAX_NODES_PER_GRAPH:,} 个节点。")
            if parent_id not in (None, ""):
                self._fetch_node(connection, graph_id, parent_id)
            else:
                parent_id = None
            siblings = self._siblings(connection, graph_id, parent_id)
            if after_id not in (None, ""):
                if not any(item["id"] == str(after_id) for item in siblings):
                    after_id = None
            position = len(siblings)
            if after_id:
                position = next(
                    index + 1 for index, item in enumerate(siblings)
                    if item["id"] == str(after_id)
                )
            node_id = str(uuid4())
            now = _now()
            siblings.insert(position, {"id": node_id})
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            connection.execute(
                """
                INSERT INTO mindmap_nodes
                    (id, graph_id, parent_id, order_index, text, collapsed, color,
                     kind, back, tags, x, y, w, h, group_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    node_id,
                    graph["id"],
                    parent_id,
                    (position + 1) * ORDER_STEP,
                    clean_text,
                    0 if collapsed is None else _clean_collapsed(collapsed),
                    _clean_color(color),
                    clean_kind,
                    clean_back,
                    clean_tags,
                    _clean_coord(x),
                    _clean_coord(y),
                    _clean_coord(w, minimum=160, maximum=560),
                    _clean_coord(h, minimum=40, maximum=600),
                    self._check_group(connection, graph_id, group_id),
                    now,
                    now,
                ),
            )
            self._renumber(connection, siblings)
            self._sync_refs(connection, graph, node_id, clean_text, existed=False)
            return {"node_id": node_id, **self._load(connection, graph_id)}

    def update_node(
        self,
        graph_id: str,
        node_id: str,
        *,
        expected_rev=None,
        text=_UNSET,
        collapsed=_UNSET,
        color=_UNSET,
        back=_UNSET,
        tags=_UNSET,
        parent_id=_UNSET,
        after_id=None,
        x=_UNSET,
        y=_UNSET,
        w=_UNSET,
        h=_UNSET,
        group_id=_UNSET,
    ) -> dict:
        with self.database.connect() as connection:
            graph = self._fetch_graph(connection, graph_id)
            row = self._fetch_node(connection, graph_id, node_id)
            changes: dict = {}
            moved = parent_id is not _UNSET or after_id is not None
            target_parent = row["parent_id"]
            if parent_id is not _UNSET:
                target_parent = parent_id if parent_id not in (None, "") else None
                if target_parent is not None and target_parent == str(node_id):
                    raise ValueError("节点不能挂到自己下面。")
                if target_parent is not None:
                    self._fetch_node(connection, graph_id, target_parent)
                    descendants = set(self._descendant_ids(connection, graph_id, node_id))
                    if str(target_parent) in descendants:
                        raise ValueError("节点不能移到自己的子树里。")
                changes["parent_id"] = target_parent
            if collapsed is not _UNSET:
                changes["collapsed"] = _clean_collapsed(collapsed)
            if color is not _UNSET:
                changes["color"] = _clean_color(color)
            if back is not _UNSET:
                changes["back"] = _clean_back(back)
            if tags is not _UNSET:
                changes["tags"] = _clean_tags(tags)
            if x is not _UNSET:
                changes["x"] = _clean_coord(x)
            if y is not _UNSET:
                changes["y"] = _clean_coord(y)
            if w is not _UNSET:
                changes["w"] = _clean_coord(w, minimum=160, maximum=560)
            if h is not _UNSET:
                changes["h"] = _clean_coord(h, minimum=40, maximum=600)
            if group_id is not _UNSET:
                changes["group_id"] = self._check_group(connection, graph_id, group_id)
            clean_text = None
            if text is not _UNSET:
                clean_text = _clean_text(text)
                changes["text"] = clean_text
            if not changes and not moved:
                raise ValueError("没有可更新的节点字段。")

            self._bump(connection, graph_id, _clean_rev(expected_rev))
            now = _now()
            if changes:
                assignments = ", ".join(f"{name} = ?" for name in changes)
                connection.execute(
                    f"UPDATE mindmap_nodes SET {assignments}, updated_at = ? "
                    "WHERE id = ? AND graph_id = ?",
                    (*changes.values(), now, str(node_id), str(graph_id)),
                )
            if moved:
                siblings = [
                    item for item in self._siblings(connection, graph_id, target_parent)
                    if item["id"] != str(node_id)
                ]
                position = len(siblings)
                # PATCH 里显式带 after_id:"" 表示「插到最前面」（拖放到首个兄弟之前）；
                # 省略 after_id 时仍是 None，落到末尾，兼容旧的改父级请求。
                if after_id == "":
                    position = 0
                elif after_id:
                    matches = [index for index, item in enumerate(siblings)
                               if item["id"] == str(after_id)]
                    if matches:
                        position = matches[0] + 1
                siblings.insert(position, {"id": str(node_id)})
                connection.execute(
                    "UPDATE mindmap_nodes SET order_index = ?, updated_at = ? "
                    "WHERE id = ? AND graph_id = ?",
                    ((position + 1) * ORDER_STEP, now, str(node_id), str(graph_id)),
                )
                self._renumber(connection, siblings)
            if clean_text is not None:
                self._sync_refs(connection, graph, node_id, clean_text, existed=True)
            return self._load(connection, graph_id)

    def delete_node(self, graph_id: str, node_id: str, *, expected_rev=None) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            row = self._fetch_node(connection, graph_id, node_id)
            removed = self._descendant_ids(connection, graph_id, node_id)
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            gone = set(removed) | {str(node_id)}
            marks = ",".join("?" for _ in gone)
            connection.execute(
                f"DELETE FROM mindmap_edges WHERE graph_id = ? "
                f"AND (from_id IN ({marks}) OR to_id IN ({marks}))",
                (str(graph_id), *gone, *gone),
            )
            connection.execute(
                "DELETE FROM mindmap_nodes WHERE id = ? AND graph_id = ?",
                (str(node_id), str(graph_id)),
            )
            siblings = self._siblings(connection, graph_id, row["parent_id"])
            self._renumber(connection, siblings)
            return {"removed": removed, **self._load(connection, graph_id)}

    def batch(
        self,
        graph_id: str,
        *,
        nodes: list,
        expected_rev=None,
        replace=False,
    ) -> dict:
        """批量建节点（「把批注摊成导图」用）。

        ``nodes`` 里每项 ``{tmp_id, parent_tmp, text, color?, collapsed?}``，
        数组顺序即创建顺序，``parent_tmp`` 必须指向**前面已出现**的 tmp_id；
        指向根（``None``/"root"）表示一级节点。
        """
        if not isinstance(nodes, list) or not nodes:
            raise ValueError("批量导入至少需要一个节点。")
        if len(nodes) > MAX_BATCH_NODES:
            raise ValueError(f"一次最多导入 {MAX_BATCH_NODES} 个节点。")
        with self.database.connect() as connection:
            graph = self._fetch_graph(connection, graph_id)
            existing = self._node_count(connection, graph_id)
            if existing + len(nodes) > MAX_NODES_PER_GRAPH:
                raise ValueError(f"单张导图最多 {MAX_NODES_PER_GRAPH:,} 个节点。")
            if replace:
                connection.execute(
                    "DELETE FROM mindmap_nodes WHERE graph_id = ?", (graph["id"],)
                )
                existing = 0
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            now = _now()
            mapping: dict[str, str] = {}
            created: list[str] = []
            counters: dict = {}
            for index, item in enumerate(nodes):
                if not isinstance(item, dict):
                    raise ValueError(f"第 {index + 1} 个节点格式不对。")
                tmp_id = str(item.get("tmp_id") or f"t{index}")
                if tmp_id in mapping:
                    raise ValueError(f"批量导入里 tmp_id 重复：{tmp_id}")
                parent_tmp = item.get("parent_tmp")
                if parent_tmp in (None, "", "root"):
                    parent_id = None
                else:
                    parent_id = mapping.get(str(parent_tmp))
                    if parent_id is None:
                        raise ValueError(f"第 {index + 1} 个节点的父节点还没创建。")
                order = counters.get(parent_id, 0) + 1
                counters[parent_id] = order
                node_id = str(uuid4())
                connection.execute(
                    """
                    INSERT INTO mindmap_nodes
                        (id, graph_id, parent_id, order_index, text, collapsed, color,
                         kind, back, tags, x, y, w, h, group_id, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        node_id,
                        graph["id"],
                        parent_id,
                        order * ORDER_STEP,
                        _clean_text(item.get("text")),
                        0 if item.get("collapsed") is None
                        else _clean_collapsed(item.get("collapsed")),
                        _clean_color(item.get("color")),
                        _clean_kind(item.get("kind")),
                        _clean_back(item.get("back")),
                        _clean_tags(item.get("tags")),
                        _clean_coord(item.get("x")),
                        _clean_coord(item.get("y")),
                        _clean_coord(item.get("w"), minimum=160, maximum=560),
                        _clean_coord(item.get("h"), minimum=40, maximum=600),
                        None,
                        now,
                        now,
                    ),
                )
                mapping[tmp_id] = node_id
                created.append(node_id)
            for node_id in created:
                row = connection.execute(
                    "SELECT text FROM mindmap_nodes WHERE id = ?", (node_id,)
                ).fetchone()
                self._sync_refs(connection, graph, node_id, row["text"], existed=False)
            return {"created": created, **self._load(connection, graph_id)}

    def restore(
        self,
        graph_id: str,
        *,
        nodes: list,
        edges=None,
        groups=None,
        expected_rev=None,
    ) -> dict:
        """整图快照恢复（撤销/重做）。

        保留节点 id，所以撤销之后节点身份、选中态和 refs 都还在原位。白板模式下
        前端把 edges / groups 一起塞进快照；**传了才整表重写**，不传则保持原样，
        兼容只改了树结构的旧调用。边与组不建节点级联外键，正是为了这里。
        """
        cleaned = _clean_snapshot(nodes)
        clean_edges = _clean_edge_snapshot(edges) if edges is not None else None
        clean_groups = _clean_group_snapshot(groups) if groups is not None else None
        with self.database.connect() as connection:
            graph = self._fetch_graph(connection, graph_id)
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            connection.execute(
                "DELETE FROM mindmap_nodes WHERE graph_id = ?", (graph["id"],)
            )
            now = _now()
            for item in cleaned:
                connection.execute(
                    """
                    INSERT INTO mindmap_nodes
                        (id, graph_id, parent_id, order_index, text, collapsed, color,
                         kind, back, tags, x, y, w, h, group_id, created_at, updated_at)
                    VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        item["id"], graph["id"], item["order_index"], item["text"],
                        item["collapsed"], item["color"], item["kind"], item["back"],
                        item["tags"], item["x"], item["y"], item["w"], item["h"],
                        item["group_id"], now, now,
                    ),
                )
            for item in cleaned:
                if item["parent_id"] is None:
                    continue
                connection.execute(
                    "UPDATE mindmap_nodes SET parent_id = ? WHERE id = ? AND graph_id = ?",
                    (item["parent_id"], item["id"], graph["id"]),
                )
            if clean_edges is not None:
                connection.execute(
                    "DELETE FROM mindmap_edges WHERE graph_id = ?", (graph["id"],)
                )
                for edge in clean_edges:
                    connection.execute(
                        """
                        INSERT INTO mindmap_edges
                            (id, graph_id, from_id, to_id, from_side, to_side,
                             label, color, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (edge["id"], graph["id"], edge["from_id"], edge["to_id"],
                         edge["from_side"], edge["to_side"], edge["label"],
                         edge["color"], now, now),
                    )
            if clean_groups is not None:
                connection.execute(
                    "DELETE FROM mindmap_groups WHERE graph_id = ?", (graph["id"],)
                )
                for group in clean_groups:
                    connection.execute(
                        """
                        INSERT INTO mindmap_groups
                            (id, graph_id, title, x, y, w, h, color, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (group["id"], graph["id"], group["title"], group["x"],
                         group["y"], group["w"], group["h"], group["color"], now, now),
                    )
            for item in cleaned:
                self._sync_refs(connection, graph, item["id"], item["text"], existed=True)
            return self._load(connection, graph_id)

    # -- 白板：连线 / 分组 / 批量坐标 ---------------------------------------

    @staticmethod
    def _check_group(connection, graph_id, group_id):
        if group_id in (None, ""):
            return None
        value = str(group_id).strip().lower()
        row = connection.execute(
            "SELECT id FROM mindmap_groups WHERE id = ? AND graph_id = ?",
            (value, str(graph_id)),
        ).fetchone()
        if row is None:
            raise ValueError("分组不存在或不属于这张图。")
        return value

    @staticmethod
    def _fetch_edge(connection, graph_id, edge_id):
        row = connection.execute(
            "SELECT * FROM mindmap_edges WHERE id = ? AND graph_id = ?",
            (str(edge_id), str(graph_id)),
        ).fetchone()
        if row is None:
            raise MindMapNotFound("这条连线不存在或已被删除。")
        return row

    @staticmethod
    def _fetch_group(connection, graph_id, group_id):
        row = connection.execute(
            "SELECT * FROM mindmap_groups WHERE id = ? AND graph_id = ?",
            (str(group_id), str(graph_id)),
        ).fetchone()
        if row is None:
            raise MindMapNotFound("这个分组不存在或已被删除。")
        return row

    def create_edge(
        self, graph_id, *, from_id, to_id, from_side="right", to_side="left",
        label=None, color=None, expected_rev=None,
    ) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            source = str(from_id or "").strip().lower()
            target = str(to_id or "").strip().lower()
            if not source or not target or source == target:
                raise ValueError("连线必须连接两张不同的卡片。")
            self._fetch_node(connection, graph_id, source)
            self._fetch_node(connection, graph_id, target)
            edge_id = str(uuid4())
            now = _now()
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            connection.execute(
                """
                INSERT INTO mindmap_edges
                    (id, graph_id, from_id, to_id, from_side, to_side,
                     label, color, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (edge_id, str(graph_id), source, target,
                 _clean_side(from_side, "right"), _clean_side(to_side, "left"),
                 _clean_label(label), _clean_color(color), now, now),
            )
            return {"edge_id": edge_id, **self._load(connection, graph_id)}

    def update_edge(
        self, graph_id, edge_id, *, expected_rev=None,
        label=_UNSET, from_side=_UNSET, to_side=_UNSET, color=_UNSET,
    ) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            self._fetch_edge(connection, graph_id, edge_id)
            changes = {}
            if label is not _UNSET:
                changes["label"] = _clean_label(label)
            if from_side is not _UNSET:
                changes["from_side"] = _clean_side(from_side, "right")
            if to_side is not _UNSET:
                changes["to_side"] = _clean_side(to_side, "left")
            if color is not _UNSET:
                changes["color"] = _clean_color(color)
            if not changes:
                raise ValueError("没有可更新的连线字段。")
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            assignments = ", ".join(f"{name} = ?" for name in changes)
            connection.execute(
                f"UPDATE mindmap_edges SET {assignments}, updated_at = ? "
                "WHERE id = ? AND graph_id = ?",
                (*changes.values(), _now(), str(edge_id), str(graph_id)),
            )
            return self._load(connection, graph_id)

    def delete_edge(self, graph_id, edge_id, *, expected_rev=None) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            self._fetch_edge(connection, graph_id, edge_id)
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            connection.execute(
                "DELETE FROM mindmap_edges WHERE id = ? AND graph_id = ?",
                (str(edge_id), str(graph_id)),
            )
            return self._load(connection, graph_id)

    def create_group(
        self, graph_id, *, title=None, x=0, y=0, w=320, h=220,
        color=None, expected_rev=None,
    ) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            group_id = str(uuid4())
            now = _now()
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            connection.execute(
                """
                INSERT INTO mindmap_groups
                    (id, graph_id, title, x, y, w, h, color, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (group_id, str(graph_id), _clean_title(title, "分组"),
                 _clean_coord(x) or 0, _clean_coord(y) or 0,
                 _clean_coord(w, minimum=160, maximum=4000) or 320,
                 _clean_coord(h, minimum=100, maximum=4000) or 220,
                 _clean_color(color), now, now),
            )
            return {"group_id": group_id, **self._load(connection, graph_id)}

    def update_group(
        self, graph_id, group_id, *, expected_rev=None,
        title=_UNSET, x=_UNSET, y=_UNSET, w=_UNSET, h=_UNSET, color=_UNSET,
    ) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            self._fetch_group(connection, graph_id, group_id)
            changes = {}
            if title is not _UNSET:
                changes["title"] = _clean_title(title, "分组")
            if x is not _UNSET:
                changes["x"] = _clean_coord(x) or 0
            if y is not _UNSET:
                changes["y"] = _clean_coord(y) or 0
            if w is not _UNSET:
                changes["w"] = _clean_coord(w, minimum=160, maximum=4000) or 320
            if h is not _UNSET:
                changes["h"] = _clean_coord(h, minimum=100, maximum=4000) or 220
            if color is not _UNSET:
                changes["color"] = _clean_color(color)
            if not changes:
                raise ValueError("没有可更新的分组字段。")
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            assignments = ", ".join(f"{name} = ?" for name in changes)
            connection.execute(
                f"UPDATE mindmap_groups SET {assignments}, updated_at = ? "
                "WHERE id = ? AND graph_id = ?",
                (*changes.values(), _now(), str(group_id), str(graph_id)),
            )
            return self._load(connection, graph_id)

    def delete_group(self, graph_id, group_id, *, expected_rev=None) -> dict:
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            self._fetch_group(connection, graph_id, group_id)
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            connection.execute(
                "UPDATE mindmap_nodes SET group_id = NULL "
                "WHERE graph_id = ? AND group_id = ?",
                (str(graph_id), str(group_id)),
            )
            connection.execute(
                "DELETE FROM mindmap_groups WHERE id = ? AND graph_id = ?",
                (str(group_id), str(graph_id)),
            )
            return self._load(connection, graph_id)

    def save_board(self, graph_id, *, nodes=None, groups=None, edges=None,
                   expected_rev=None) -> dict:
        """白板一次拖动 / 框选 / 组移动的批量落库（单事务，只 bump 一次 rev）。

        ``edges`` 传了就整表替换，专供「树状 → 白板」时把父子关系一次性转成
        初始连线；不传则连线原样保留。
        """
        if nodes is not None and not isinstance(nodes, list):
            raise ValueError("坐标改动必须是数组。")
        if groups is not None and not isinstance(groups, list):
            raise ValueError("分组改动必须是数组。")
        if edges is not None and not isinstance(edges, list):
            raise ValueError("连线改动必须是数组。")
        if not nodes and not groups and edges is None:
            raise ValueError("没有可保存的画布改动。")
        with self.database.connect() as connection:
            self._fetch_graph(connection, graph_id)
            self._bump(connection, graph_id, _clean_rev(expected_rev))
            now = _now()
            # 分组先落库：节点的 group_id 可能指向这一批里刚新建的分组。
            for item in groups or []:
                if not isinstance(item, dict):
                    raise ValueError("分组改动格式不对。")
                group_id = str(item.get("id") or "").strip().lower()
                if not _NODE_ID.match(group_id):
                    raise ValueError("分组 id 格式不对。")
                changes = {}
                for name, low, high in (
                    ("x", None, None), ("y", None, None),
                    ("w", 160, 4000), ("h", 100, 4000),
                ):
                    if name in item:
                        changes[name] = _clean_coord(
                            item[name], minimum=low, maximum=high
                        ) or 0
                if "title" in item:
                    changes["title"] = _clean_title(item["title"], "分组")
                if not changes:
                    continue
                exists = connection.execute(
                    "SELECT 1 FROM mindmap_groups WHERE id = ? AND graph_id = ?",
                    (group_id, str(graph_id)),
                ).fetchone()
                if not exists:
                    connection.execute(
                        """
                        INSERT INTO mindmap_groups
                            (id, graph_id, title, x, y, w, h, color, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (group_id, str(graph_id), changes.get("title", "分组"),
                         changes.get("x", 0), changes.get("y", 0),
                         changes.get("w", 320), changes.get("h", 220),
                         None, now, now),
                    )
                    continue
                assignments = ", ".join(f"{name} = ?" for name in changes)
                connection.execute(
                    f"UPDATE mindmap_groups SET {assignments}, updated_at = ? "
                    "WHERE id = ? AND graph_id = ?",
                    (*changes.values(), now, group_id, str(graph_id)),
                )
            for item in nodes or []:
                if not isinstance(item, dict):
                    raise ValueError("坐标改动格式不对。")
                node_id = str(item.get("id") or "").strip().lower()
                self._fetch_node(connection, graph_id, node_id)
                changes = {}
                for name, low, high in (
                    ("x", None, None), ("y", None, None),
                    ("w", 160, 560), ("h", 40, 600),
                ):
                    if name in item:
                        changes[name] = _clean_coord(item[name], minimum=low, maximum=high)
                if "group_id" in item:
                    changes["group_id"] = self._check_group(connection, graph_id, item["group_id"])
                if not changes:
                    continue
                assignments = ", ".join(f"{name} = ?" for name in changes)
                connection.execute(
                    f"UPDATE mindmap_nodes SET {assignments}, updated_at = ? "
                    "WHERE id = ? AND graph_id = ?",
                    (*changes.values(), now, node_id, str(graph_id)),
                )
            if edges is not None:
                connection.execute(
                    "DELETE FROM mindmap_edges WHERE graph_id = ?", (str(graph_id),)
                )
                for edge in edges:
                    if not isinstance(edge, dict):
                        raise ValueError("连线改动格式不对。")
                    source = str(edge.get("from_id") or "").strip().lower()
                    target = str(edge.get("to_id") or "").strip().lower()
                    if not source or not target or source == target:
                        raise ValueError("连线必须连接两张不同的卡片。")
                    self._fetch_node(connection, graph_id, source)
                    self._fetch_node(connection, graph_id, target)
                    connection.execute(
                        """
                        INSERT INTO mindmap_edges
                            (id, graph_id, from_id, to_id, from_side, to_side,
                             label, color, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (str(uuid4()), str(graph_id), source, target,
                         _clean_side(edge.get("from_side"), "right"),
                         _clean_side(edge.get("to_side"), "left"),
                         _clean_label(edge.get("label")),
                         _clean_color(edge.get("color")), now, now),
                    )
            return self._load(connection, graph_id)

    def export_markdown(self, graph_id: str) -> tuple[str, str]:
        """导出成 Markdown：层级列表 + 文末关联批注清单。

        节点里的 ``@{uuid|文案}`` 换成「文案」——导出的文件给**人**看，uuid
        对读者没有意义；对应原文统一收到文末，保留页码以便回查。
        """
        payload = self.get(graph_id)
        graph = payload["graph"]
        nodes = payload["nodes"]
        refs = payload["refs"]
        by_id = {node["id"]: node for node in nodes}
        children: dict = {}
        for node in nodes:
            children.setdefault(node["parent_id"], []).append(node)
        for items in children.values():
            items.sort(key=lambda item: (item["order_index"], item["created_at"]))
        roots = children.get(None, [])
        # 父节点不在图里的孤儿（理论上不可能，防御性挂到根）
        for item in nodes:
            if item["parent_id"] is not None and item["parent_id"] not in by_id:
                roots.append(item)

        snapshot_by_annotation = {ref["annotation_id"]: ref for ref in refs}

        def ref_label(raw: str, annotation_id: str) -> str:
            label = raw.strip()
            if len(label) > 2 and label.startswith("「") and label.endswith("」"):
                label = label[1:-1].strip()
            if not label:
                snapshot = snapshot_by_annotation.get(annotation_id) or {}
                label = (snapshot.get("quote_snapshot") or "").strip() or "批注"
            return label

        def render_text(text: str) -> str:
            if not text.strip():
                return "（空节点）"
            rendered = _REF.sub(
                lambda match: f"「{ref_label(match.group(2), match.group(1).lower())}」",
                text,
            )
            return rendered.replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")

        lines: list[str] = [f"# {graph['title']}", ""]
        if graph.get("book_title_snapshot"):
            lines.append(f"> 教材：{graph['book_title_snapshot']}")
        if graph.get("chapter_title_snapshot"):
            lines.append(f"> 章节：{graph['chapter_title_snapshot']}")
        scope_label = "章节总结" if graph.get("scope") == "CHAPTER" else "全书总结"
        lines.append(
            f"> {scope_label} · {len(nodes)} 个节点 · {len(refs)} 条批注引用"
            f" · 导出时间：{datetime.now().strftime('%Y-%m-%d %H:%M')}"
        )
        lines.append("")

        def walk(node: dict, depth: int) -> None:
            indent = "  " * depth
            is_card = node.get("kind") == "CARD"
            chunks = render_text(node["text"] or "").split("\n")
            label = "[卡片] " if is_card else ""
            lines.append(f"{indent}- {label}{chunks[0]}")
            for extra in chunks[1:]:
                lines.append(f"{indent}    {extra}".rstrip())
            if is_card:
                back = render_text(node.get("back") or "").strip()
                if back and back != "（空节点）":
                    for line in back.split("\n"):
                        lines.append(f"{indent}    > 背面：{line}".rstrip())
                if node.get("tags"):
                    lines.append(f"{indent}    > 标签：{node['tags']}".rstrip())
            for child in children.get(node["id"], []):
                walk(child, depth + 1)

        def node_label(node: dict | None) -> str:
            if node is None:
                return "（已删除的卡片）"
            first = render_text(node["text"] or "").split("\n")[0].strip()
            first = first or "（空节点）"
            return first[:40] + "…" if len(first) > 40 else first

        if not roots:
            lines.extend(["（这张导图还没有节点）", ""])
        for root in roots:
            walk(root, 0)

        # 白板连线与分组不强行折成树，作为文末附录原样列出；切换回 TREE 后也保留。
        edges = payload.get("edges") or []
        groups = payload.get("groups") or []
        if groups or edges:
            lines.extend(["", "---", "", "## 白板关联", ""])
            for group in groups:
                members = [
                    node_label(node)
                    for node in nodes if node.get("group_id") == group["id"]
                ]
                lines.append(
                    f"- 分组「{group['title']}」：{'、'.join(members) or '（暂无卡片）'}"
                )
            if edges:
                if groups:
                    lines.append("")
                lines.append("连线：")
                for edge in edges:
                    label = f"（{edge['label']}）" if edge.get("label") else ""
                    lines.append(
                        f"- {node_label(by_id.get(edge['from_id']))} "
                        f"→ {node_label(by_id.get(edge['to_id']))}{label}"
                    )

        if refs:
            lines.extend(["", "---", "", "## 关联批注", ""])
            for ref in sorted(refs, key=lambda item: (item["page_index"] is None,
                                                     item["page_index"] or 0,
                                                     item["id"])):
                page = ref.get("page_index")
                where = f"第 {page + 1} 页" if isinstance(page, int) else "页码未知"
                suffix = "（原批注已删除）" if ref.get("anchor_state") == "MISSING" else ""
                lines.append(f"- {where}：{ref.get('quote_snapshot') or '（无摘录）'}{suffix}")
        lines.append("")

        stamp = datetime.now().strftime("%Y%m%d")
        book = _safe_name(graph.get("book_title_snapshot") or "", "")
        title = _safe_name(graph.get("title") or "思维导图")
        name = f"{book}_{title}_{stamp}.md" if book else f"{title}_{stamp}.md"
        return "\n".join(lines), name

    def refs_state(self, graph_id: str) -> dict:
        """给插件做「失效引用」提示条用；同时顺手刷新库里的 anchor_state。"""
        with self.database.connect() as connection:
            row = self._fetch_graph(connection, graph_id)
            self._refresh_anchor_states(connection, row)
            missing = connection.execute(
                "SELECT id, node_id, annotation_id, quote_snapshot, page_index "
                "FROM mindmap_refs WHERE graph_id = ? AND anchor_state = 'MISSING'",
                (row["id"],),
            ).fetchall()
        return {"missing": [dict(item) for item in missing]}


__all__ = [
    "MindMapService",
    "MindMapNotFound",
    "MindMapConflict",
    "MINDMAP_SCHEMA",
]
