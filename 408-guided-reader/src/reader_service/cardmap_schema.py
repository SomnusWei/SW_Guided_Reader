"""卡片导图：把导图节点升级为「卡片」形态（迁移 35）。

为什么不新建一张卡片表：
    卡片 = 批注（原文 + 锚点）+ 导图节点（结构 + 自己的理解）+ mindmap_refs（出处）。
    三者都已存在，再加一张表只会让「批注删了引用降级」「自动写回」「整图快照」
    各维护一份。所以只在 mindmap_nodes 上加三列：

    * kind  NODE = 普通节点（旧数据默认值），CARD = 摘录卡
    * back  卡片背面（自己的理解 / 笔记）；普通节点恒为空
    * tags  逗号分隔的标签，最多 8 个、每个 24 字

迁移只做 ADD COLUMN，不改写已有行；旧库打开后所有节点自动是 NODE，
导出 Markdown / 撤销重做 / refs 解析的行为都不变。
"""

CARDMAP_SCHEMA = """
ALTER TABLE mindmap_nodes ADD COLUMN kind TEXT NOT NULL DEFAULT 'NODE'
    CHECK (kind IN ('NODE', 'CARD'));
ALTER TABLE mindmap_nodes ADD COLUMN back TEXT NOT NULL DEFAULT '';
ALTER TABLE mindmap_nodes ADD COLUMN tags TEXT NOT NULL DEFAULT '';
CREATE INDEX ix_mindmap_nodes_kind ON mindmap_nodes(graph_id, kind);
"""

__all__ = ["CARDMAP_SCHEMA"]
