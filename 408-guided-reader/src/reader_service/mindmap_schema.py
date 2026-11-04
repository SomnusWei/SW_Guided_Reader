"""思维导图表结构（迁移 33）。

与 ``notes_schema`` / ``assistant_history_schema`` 同样的理由独立成模块：
让 ``library.database`` 的迁移机制零依赖导入，避免初始化期间循环导入。

三张表的关系与设计取舍：

* ``mindmap_graphs`` —— 一张图就是一份独立的导图文档。一本书可以有**多张**
  图（全书总结 / 某个章节的总结），所以 ``book_source_revision_id`` 只做弱
  绑定（书被删置空，图不跟着消失），另外用 ``scope + chapter_key`` 记录这张
  图覆盖的范围。
* ``mindmap_nodes`` —— 只存结构（parent_id + order_index）和内容，**不存
  x/y 坐标**：坐标是布局算法的输出，落库之后一旦改父级就会全部变脏。
* ``mindmap_refs`` —— 节点正文里 ``@{uuid|文本}`` 标记的解析结果，故意**不
  建外键**：``annotations`` 随 ``book_source_revision_id`` 级联删除，建了外键
  就等于"重传一次 PDF 就把导图节点带走"，这是不可接受的。改为存快照 +
  ``anchor_state``，批注没了引用会降级成 MISSING，内容仍可读。
"""

MINDMAP_SCHEMA = """
CREATE TABLE mindmap_graphs (
    id                      TEXT PRIMARY KEY,
    title                   TEXT NOT NULL DEFAULT '思维导图',
    scope                   TEXT NOT NULL DEFAULT 'BOOK'
                            CHECK (scope IN ('BOOK', 'CHAPTER')),
    book_source_revision_id TEXT REFERENCES book_source_revisions(id) ON DELETE SET NULL,
    book_title_snapshot     TEXT,
    chapter_key             TEXT,
    chapter_title_snapshot  TEXT,
    rev                     INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
    created_at              TEXT NOT NULL,
    updated_at              TEXT NOT NULL
);
CREATE INDEX ix_mindmap_graphs_revision ON mindmap_graphs(book_source_revision_id);

CREATE TABLE mindmap_nodes (
    id          TEXT PRIMARY KEY,
    graph_id    TEXT NOT NULL REFERENCES mindmap_graphs(id) ON DELETE CASCADE,
    parent_id   TEXT REFERENCES mindmap_nodes(id) ON DELETE CASCADE,
    order_index INTEGER NOT NULL DEFAULT 0,
    text        TEXT NOT NULL DEFAULT '',
    collapsed   INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
    color       TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    CHECK (length(text) <= 8000)
);
CREATE INDEX ix_mindmap_nodes_tree ON mindmap_nodes(graph_id, parent_id, order_index);

CREATE TABLE mindmap_refs (
    id                  TEXT PRIMARY KEY,
    graph_id            TEXT NOT NULL REFERENCES mindmap_graphs(id) ON DELETE CASCADE,
    node_id             TEXT NOT NULL REFERENCES mindmap_nodes(id) ON DELETE CASCADE,
    annotation_id       TEXT NOT NULL,
    quote_snapshot      TEXT NOT NULL DEFAULT '',
    page_index          INTEGER,
    book_title_snapshot TEXT,
    anchor_state        TEXT NOT NULL DEFAULT 'LIVE'
                        CHECK (anchor_state IN ('LIVE', 'MISSING')),
    created_at          TEXT NOT NULL,
    UNIQUE (node_id, annotation_id)
);
CREATE INDEX ix_mindmap_refs_annotation ON mindmap_refs(annotation_id);
CREATE INDEX ix_mindmap_refs_node ON mindmap_refs(node_id);
"""

__all__ = ["MINDMAP_SCHEMA"]
