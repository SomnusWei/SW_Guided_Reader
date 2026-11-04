"""Anki 制卡表结构（迁移 34）。

独立成模块的理由与 ``mindmap_schema`` 相同：让 ``library.database`` 的迁移
机制零依赖导入，避免初始化期间循环导入。

设计取舍：

* 一行 = 一条 Anki「填空笔记」。挖空组号（c1…cN）在导入 Anki 后由官方
  Cloze 模型派生成多张卡片，这里只存原文，不按组拆行——拆了反而没法整条
  编辑（Alt+Q 的 toggle 是对原文操作的）。
* ``book_source_revision_id`` 弱绑定的口径与批注一致：书重传产生新 revision
  后旧卡挂旧 revision，列表里靠 join 出书名，不做跨 revision 迁移。
* 时间戳用 ISO 文本（与 mindmap 同一惯例），不用 REAL，避免浮点精度在
  排序上出幺蛾子。
"""

ANKI_SCHEMA = """
CREATE TABLE anki_cards (
    id                      TEXT PRIMARY KEY,
    book_source_revision_id TEXT NOT NULL,
    deck_name               TEXT NOT NULL DEFAULT '',
    text                    TEXT NOT NULL CHECK (length(text) <= 20000),
    extra                   TEXT NOT NULL DEFAULT '' CHECK (length(extra) <= 20000),
    tags                    TEXT NOT NULL DEFAULT '' CHECK (length(tags) <= 500),
    created_at              TEXT NOT NULL,
    updated_at              TEXT NOT NULL
);
CREATE INDEX ix_anki_cards_revision ON anki_cards(book_source_revision_id);
"""

__all__ = ["ANKI_SCHEMA"]
