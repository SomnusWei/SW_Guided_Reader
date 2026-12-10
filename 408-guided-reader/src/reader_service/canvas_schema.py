"""白板画布：自由坐标、独立连线与分组（迁移 36）。

为什么推翻「坐标不入库」的旧约定：
    migration 33 的注释写着「只存结构，坐标是布局算法的输出」。树状导图确实该
    这样，但 Obsidian 白板式画布里**位置本身就是用户创作的一部分**，改父级
    不该把卡片弹回自动排版。所以坐标改成可空列：

    * layout_mode  TREE = 旧的自动树布局；CANVAS = 白板自由布局（按图切换）
    * x/y/w/h      可空 = 还没手动摆过；首次切到 CANVAS 时由前端烘一次树坐标
    * group_id     所属分组（不强建外键，删组时由服务层置空）

边与分组只对 graph_id 建级联外键，**不对节点 id 建**：
    restore()（撤销/重做）会 `DELETE FROM mindmap_nodes WHERE graph_id = ?`
    再按原 id 重建，若边建了节点级联外键，一次撤销就会把用户连好的线全部清空。
    删除节点时由服务层显式 DELETE 相关边，删组时显式置空 group_id。

迁移只做 ADD COLUMN + CREATE TABLE，不改写已有行；旧库打开后所有图仍是 TREE。
"""

CANVAS_SCHEMA = """
ALTER TABLE mindmap_graphs ADD COLUMN layout_mode TEXT NOT NULL DEFAULT 'TREE'
    CHECK (layout_mode IN ('TREE', 'CANVAS'));

ALTER TABLE mindmap_nodes ADD COLUMN x REAL;
ALTER TABLE mindmap_nodes ADD COLUMN y REAL;
ALTER TABLE mindmap_nodes ADD COLUMN w REAL;
ALTER TABLE mindmap_nodes ADD COLUMN h REAL;

CREATE TABLE mindmap_edges (
    id          TEXT PRIMARY KEY,
    graph_id    TEXT NOT NULL REFERENCES mindmap_graphs(id) ON DELETE CASCADE,
    from_id     TEXT NOT NULL,
    to_id       TEXT NOT NULL,
    from_side   TEXT NOT NULL DEFAULT 'right'
                CHECK (from_side IN ('top', 'right', 'bottom', 'left')),
    to_side     TEXT NOT NULL DEFAULT 'left'
                CHECK (to_side IN ('top', 'right', 'bottom', 'left')),
    label       TEXT NOT NULL DEFAULT '',
    color       TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    CHECK (from_id <> to_id)
);
CREATE INDEX ix_mindmap_edges_graph ON mindmap_edges(graph_id);

CREATE TABLE mindmap_groups (
    id          TEXT PRIMARY KEY,
    graph_id    TEXT NOT NULL REFERENCES mindmap_graphs(id) ON DELETE CASCADE,
    title       TEXT NOT NULL DEFAULT '分组',
    x           REAL NOT NULL DEFAULT 0,
    y           REAL NOT NULL DEFAULT 0,
    w           REAL NOT NULL DEFAULT 320,
    h           REAL NOT NULL DEFAULT 220,
    color       TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX ix_mindmap_groups_graph ON mindmap_groups(graph_id);

ALTER TABLE mindmap_nodes ADD COLUMN group_id TEXT;
CREATE INDEX ix_mindmap_nodes_group ON mindmap_nodes(graph_id, group_id);
"""

__all__ = ["CANVAS_SCHEMA"]
