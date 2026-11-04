"""Anki 制卡服务（迁移 34）。

分工与 ``mindmap/service.py`` 一致：数据库只在本地 ``state.sqlite3``。

三条不变量：

1. **一行 = 一条填空笔记**。挖空组号由 Anki 导入时派生成多张卡，这里只存
   原文；``text`` 入库前后都过 :mod:`.cloze` 校验，库里永远是合法语法。
2. **卡片挂在书 revision 上**（与批注同口径）。书重传产生新 revision 后旧卡
   留在旧 revision，列表 join 出书名；不做跨 revision 迁移。
3. **导出是纯函数**。选中 id → 拉行 → genanki 打包 → 返回字节；「另存为」
   对话框和落盘由 server 层负责（与思维导图/笔记导出同一分层），无头环境
   的回落策略也在那里。
"""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime
from uuid import uuid4

from . import apkg, cloze

TEXT_LIMIT = cloze.TEXT_LIMIT
EXTRA_LIMIT = cloze.TEXT_LIMIT
TAGS_LIMIT = 500
DECK_NAME_LIMIT = 250
MAX_CARDS_PER_REVISION = 5000
MAX_EXPORT_CARDS = 2000


class CardNotFound(LookupError):
    """卡片不存在。"""


def _now() -> str:
    return datetime.now(UTC).isoformat()


class AnkiCardService:
    """SQLite-backed Anki cloze notes bound to a book revision."""

    def __init__(self, database):
        self.database = database

    # -- 行转换 -------------------------------------------------------------

    @staticmethod
    def _row(row) -> dict:
        return {
            "id": row["id"],
            "book_source_revision_id": row["book_source_revision_id"],
            "book_title": row["book_title"] if "book_title" in row.keys() else None,
            "deck_name": row["deck_name"],
            "text": row["text"],
            "extra": row["extra"],
            "tags": row["tags"],
            "group_count": len(cloze.groups(row["text"])),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    # -- 内部工具 -----------------------------------------------------------

    @staticmethod
    def _fetch(connection, card_id: str):
        row = connection.execute(
            "SELECT * FROM anki_cards WHERE id = ?", (str(card_id),)
        ).fetchone()
        if row is None:
            raise CardNotFound("这张卡片不存在或已被删除。")
        return row

    def _clean_revision(self, connection, revision_id) -> str:
        if not isinstance(revision_id, str) or not revision_id.strip():
            raise ValueError("缺少所属教材。")
        row = connection.execute(
            """
            SELECT r.id FROM book_source_revisions r
            JOIN books b ON b.id = r.book_id
            WHERE r.id = ?
            """,
            (revision_id.strip(),),
        ).fetchone()
        if row is None:
            raise ValueError("所属教材不存在或已被删除。")
        return row["id"]

    @staticmethod
    def _clean_text(value) -> str:
        return cloze.validate(value if isinstance(value, str) else "")

    @staticmethod
    def _clean_extra(value) -> str:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("背面补充必须是文本。")
        text = value.replace("\r\n", "\n").replace("\r", "\n")
        if len(text) > EXTRA_LIMIT:
            raise ValueError(f"背面补充最多 {EXTRA_LIMIT:,} 字符。")
        return text

    @staticmethod
    def _clean_tags(value) -> str:
        if value in (None, ""):
            return ""
        if isinstance(value, str):
            parts = value
        elif isinstance(value, list) and all(isinstance(item, str) for item in value):
            parts = " ".join(value)
        else:
            raise ValueError("标签必须是文本或字符串数组。")
        # 空格分隔（Anki 惯例）；标签里不允许再带空格，靠 split/join 归一
        tags = " ".join(parts.split())[:TAGS_LIMIT].strip()
        if len(tags) > TAGS_LIMIT:
            raise ValueError(f"标签合计最多 {TAGS_LIMIT} 字符。")
        return tags

    @staticmethod
    def _clean_deck_name(value) -> str:
        if value in (None, ""):
            return ""
        if not isinstance(value, str):
            raise ValueError("牌组名必须是文本。")
        return apkg.clean_deck_name(value, default="")[:DECK_NAME_LIMIT]

    # -- 查询 ---------------------------------------------------------------

    def list_cards(
        self,
        revision_id: str | None = None,
        q: str | None = None,
        deck: str | None = None,
    ) -> dict:
        with self.database.connect() as connection:
            where = []
            params: list = []
            if revision_id:
                where.append("c.book_source_revision_id = ?")
                params.append(str(revision_id))
            if q:
                # LIKE 转义：用户搜索内容里有 %/_ 不该变成通配符
                needle = str(q).replace("\\", "\\\\").replace("%", r"\%").replace("_", r"\_")
                where.append(
                    "(c.text LIKE ? ESCAPE '\\' OR c.extra LIKE ? ESCAPE '\\'"
                    " OR b.title LIKE ? ESCAPE '\\')"
                )
                like = f"%{needle}%"
                params.extend([like, like, like])
            if deck:
                where.append("c.deck_name = ?")
                params.append(str(deck))
            clause = f" WHERE {' AND '.join(where)}" if where else ""
            rows = connection.execute(
                f"""
                SELECT c.*, b.title AS book_title
                FROM anki_cards c
                JOIN book_source_revisions r ON r.id = c.book_source_revision_id
                JOIN books b ON b.id = r.book_id
                {clause}
                ORDER BY c.updated_at DESC, c.rowid DESC
                """,
                tuple(params),
            ).fetchall()
            decks = [
                row["deck_name"]
                for row in connection.execute(
                    """
                    SELECT DISTINCT c.deck_name
                    FROM anki_cards c
                    JOIN book_source_revisions r ON r.id = c.book_source_revision_id
                    JOIN books b ON b.id = r.book_id
                    ORDER BY c.deck_name
                    """
                ).fetchall()
                if row["deck_name"]
            ]
        return {
            "cards": [self._row(row) for row in rows],
            "decks": decks,
        }

    def get(self, card_id: str) -> dict:
        with self.database.connect() as connection:
            row = connection.execute(
                """
                SELECT c.*, b.title AS book_title
                FROM anki_cards c
                JOIN book_source_revisions r ON r.id = c.book_source_revision_id
                JOIN books b ON b.id = r.book_id
                WHERE c.id = ?
                """,
                (str(card_id),),
            ).fetchone()
            if row is None:
                raise CardNotFound("这张卡片不存在或已被删除。")
            return self._row(row)

    # -- 写 -----------------------------------------------------------------

    def create(
        self,
        revision_id,
        text,
        extra=None,
        tags=None,
        deck_name=None,
    ) -> dict:
        with self.database.connect() as connection:
            clean_revision = self._clean_revision(connection, revision_id)
            count = connection.execute(
                "SELECT COUNT(*) FROM anki_cards WHERE book_source_revision_id = ?",
                (clean_revision,),
            ).fetchone()[0]
            if count >= MAX_CARDS_PER_REVISION:
                raise ValueError(
                    f"这本书的卡片已达上限（{MAX_CARDS_PER_REVISION:,} 张）。"
                )
            clean_text = self._clean_text(text)
            clean_extra = self._clean_extra(extra)
            clean_tags = self._clean_tags(tags)
            clean_deck = self._clean_deck_name(deck_name)
            card_id = str(uuid4())
            now = _now()
            connection.execute(
                """
                INSERT INTO anki_cards (
                    id, book_source_revision_id, deck_name, text, extra, tags,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    card_id, clean_revision, clean_deck, clean_text, clean_extra,
                    clean_tags, now, now,
                ),
            )
        return self.get(card_id)

    def update(self, card_id: str, **changes) -> dict:
        allowed = {"text", "extra", "tags", "deck_name"}
        unknown = set(changes) - allowed
        if unknown:
            raise ValueError(f"卡片不包含这些字段：{', '.join(sorted(unknown))}。")
        if not changes:
            raise ValueError("没有可更新的字段。")
        with self.database.connect() as connection:
            self._fetch(connection, card_id)
            assignments = {"updated_at": _now()}
            if "text" in changes:
                assignments["text"] = self._clean_text(changes["text"])
            if "extra" in changes:
                assignments["extra"] = self._clean_extra(changes["extra"])
            if "tags" in changes:
                assignments["tags"] = self._clean_tags(changes["tags"])
            if "deck_name" in changes:
                assignments["deck_name"] = self._clean_deck_name(changes["deck_name"])
            connection.execute(
                f"""
                UPDATE anki_cards SET
                    {', '.join(f'{key} = ?' for key in assignments)}
                WHERE id = ?
                """,
                (*assignments.values(), str(card_id)),
            )
        return self.get(card_id)

    def delete(self, card_id: str) -> None:
        """硬删（拍板口径）：卡片可再生成本低，回收站是过度设计。"""
        with self.database.connect() as connection:
            self._fetch(connection, card_id)
            connection.execute("DELETE FROM anki_cards WHERE id = ?", (str(card_id),))

    # -- 导出 ---------------------------------------------------------------

    def export(self, card_ids, deck_name) -> bytes:
        """把选中的卡片打成 .apkg 字节。落盘与另存为对话框在 server 层。"""
        if not isinstance(card_ids, list) or not card_ids:
            raise ValueError("请先勾选要导出的卡片。")
        if len(card_ids) > MAX_EXPORT_CARDS:
            raise ValueError(f"单次最多导出 {MAX_EXPORT_CARDS:,} 张卡片。")
        ids = []
        for item in card_ids:
            if not isinstance(item, str) or not item.strip():
                raise ValueError("卡片 id 不合法。")
            ids.append(item.strip())
        if len(set(ids)) != len(ids):
            raise ValueError("导出列表里有重复的卡片。")
        with self.database.connect() as connection:
            placeholders = ", ".join("?" for _ in ids)
            rows = connection.execute(
                f"""
                SELECT c.*, b.title AS book_title
                FROM anki_cards c
                JOIN book_source_revisions r ON r.id = c.book_source_revision_id
                JOIN books b ON b.id = r.book_id
                WHERE c.id IN ({placeholders})
                """,
                tuple(ids),
            ).fetchall()
        found = {row["id"] for row in rows}
        missing = [card_id for card_id in ids if card_id not in found]
        if missing:
            raise CardNotFound(f"{len(missing)} 张卡片已不存在，请刷新列表。")
        cards = [self._row(row) for row in rows]
        return apkg.build_apkg(cards, deck_name)


__all__ = ["AnkiCardService", "CardNotFound", "ExportError", "cloze"]
