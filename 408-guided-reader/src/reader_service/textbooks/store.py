"""`index-<hash>.sqlite3` 的唯一读写入口。

为什么不塞进 `state.sqlite3`（方案 §13.3）：教材索引 0.2–0.9GB，放主库会让
备份、迁移、`integrity_check` 全部变慢；独立文件还能"换挂载目录 = 换一个索引"，
删索引不影响任何用户数据。

表结构见 `SCHEMA_SQL`。关键一行是 `chunks_fts`：`seg` 存的是**bigram 预切分串**
而不是原文，原文只在 `chunks.text` 存一份。
"""
from __future__ import annotations

import sqlite3
import time
from dataclasses import dataclass
from hashlib import sha1
from pathlib import Path

from .chunker import Chunk, bigram

SCHEMA_VERSION = "2"
BIGRAM_VERSION = "1"
INDEX_DIRNAME = "library"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    encoding TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    mtime REAL NOT NULL DEFAULT 0,
    chars INTEGER NOT NULL DEFAULT 0,
    sha1 TEXT NOT NULL DEFAULT '',
    indexed_at REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY,
    doc_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    char_start INTEGER NOT NULL,
    char_end INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    seg,
    heading_seg,
    tokenize='unicode61',
    detail=none,
    columnsize=0
);
"""


@dataclass(frozen=True, slots=True)
class DocumentState:
    id: int
    path: str
    mtime: float
    size: int
    chars: int


def index_filename(root: Path) -> str:
    digest = sha1(str(root).lower().encode("utf-8")).hexdigest()[:8]
    return f"index-{digest}.sqlite3"


class IndexStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._conn: sqlite3.Connection | None = None

    # ---------- 连接 ----------

    @property
    def exists(self) -> bool:
        return self.path.is_file()

    def connect(self, *, create: bool = False) -> sqlite3.Connection:
        if self._conn is not None:
            return self._conn
        if not create and not self.path.is_file():
            raise FileNotFoundError(str(self.path))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), timeout=30, isolation_level=None)
        conn.row_factory = sqlite3.Row
        if create:
            conn.executescript(SCHEMA_SQL)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=OFF")
            conn.execute("PRAGMA cache_size=-200000")
        else:
            conn.execute("PRAGMA query_only=ON")
        self._conn = conn
        return conn

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    def __enter__(self) -> "IndexStore":
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()

    # ---------- meta ----------

    def meta(self, key: str, default: str | None = None) -> str | None:
        row = self.connect().execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row["value"] if row else default

    def set_meta(self, key: str, value: str) -> None:
        self.connect(create=True).execute(
            "INSERT INTO meta(key, value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, str(value)),
        )

    def meta_all(self) -> dict:
        return {row["key"]: row["value"] for row in self.connect().execute("SELECT key, value FROM meta")}

    def schema_ok(self) -> bool:
        try:
            return self.meta("schema_version") == SCHEMA_VERSION and self.meta("bigram_version") == BIGRAM_VERSION
        except sqlite3.DatabaseError:
            return False

    # ---------- 文档 ----------

    def document_states(self) -> dict[str, DocumentState]:
        rows = self.connect().execute("SELECT id, path, mtime, size, chars FROM documents")
        return {
            row["path"]: DocumentState(row["id"], row["path"], row["mtime"], row["size"], row["chars"])
            for row in rows
        }

    def documents(self) -> list[dict]:
        rows = self.connect().execute(
            "SELECT d.*, (SELECT COUNT(*) FROM chunks c WHERE c.doc_id=d.id) AS chunks "
            "FROM documents d ORDER BY d.id"
        )
        return [dict(row) for row in rows]

    def upsert_document(self, *, path: str, title: str, category: str, encoding: str,
                        size: int, mtime: float, chars: int, digest: str) -> int:
        conn = self.connect(create=True)
        now = time.time()
        conn.execute(
            "INSERT INTO documents(path, title, category, encoding, size, mtime, chars, sha1, indexed_at) "
            "VALUES(?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(path) DO UPDATE SET title=excluded.title, category=excluded.category, "
            "encoding=excluded.encoding, size=excluded.size, mtime=excluded.mtime, "
            "chars=excluded.chars, sha1=excluded.sha1, indexed_at=excluded.indexed_at",
            (path, title, category, encoding, size, mtime, chars, digest, now),
        )
        row = conn.execute("SELECT id FROM documents WHERE path=?", (path,)).fetchone()
        return int(row["id"])

    def replace_chunks(self, doc_id: int, chunks: list[Chunk]) -> None:
        conn = self.connect(create=True)
        conn.execute("BEGIN")
        try:
            self._delete_chunks_for(conn, doc_id)
            for chunk in chunks:
                cursor = conn.execute(
                    "INSERT INTO chunks(doc_id, seq, heading, text, char_start, char_end) "
                    "VALUES(?,?,?,?,?,?)",
                    (doc_id, chunk.seq, chunk.heading, chunk.text, chunk.char_start, chunk.char_end),
                )
                conn.execute(
                    "INSERT INTO chunks_fts(rowid, seg, heading_seg) VALUES(?,?,?)",
                    (int(cursor.lastrowid), bigram(chunk.text), bigram(chunk.heading)),
                )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise

    @staticmethod
    def _delete_chunks_for(conn: sqlite3.Connection, doc_id: int) -> None:
        conn.execute(
            "DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE doc_id=?)", (doc_id,)
        )
        conn.execute("DELETE FROM chunks WHERE doc_id=?", (doc_id,))

    def delete_document(self, doc_id: int) -> None:
        conn = self.connect(create=True)
        self._delete_chunks_for(conn, doc_id)
        conn.execute("DELETE FROM documents WHERE id=?", (doc_id,))

    # ---------- 查询 ----------

    def match(self, query_seg: str, limit: int = 60) -> list[tuple[int, float]]:
        """FTS5 候选召回。`query_seg` 必须是已 bigram 切分的串（空格分隔 = 隐式 AND）。"""
        if not query_seg.strip():
            return []
        try:
            rows = self.connect().execute(
                "SELECT rowid AS id, bm25(chunks_fts, 1.0, 0.55) AS score FROM chunks_fts "
                "WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?",
                (query_seg, limit),
            )
        except sqlite3.OperationalError:
            return []
        return [(int(row["id"]), float(row["score"])) for row in rows]

    def fetch_chunks(self, chunk_ids: list[int]) -> dict[int, dict]:
        if not chunk_ids:
            return {}
        placeholders = ",".join("?" * len(chunk_ids))
        rows = self.connect().execute(
            f"SELECT c.id, c.doc_id, c.seq, c.heading, c.text, c.char_start, c.char_end, "
            f"d.path, d.title, d.category, d.chars AS doc_chars "
            f"FROM chunks c JOIN documents d ON d.id=c.doc_id WHERE c.id IN ({placeholders})",
            chunk_ids,
        )
        return {int(row["id"]): dict(row) for row in rows}

    def get_chunk(self, chunk_id: int) -> dict | None:
        found = self.fetch_chunks([chunk_id])
        return found.get(int(chunk_id))

    def neighbour_chunks(self, doc_id: int, seq: int, radius: int = 0) -> list[dict]:
        rows = self.connect().execute(
            "SELECT c.id, c.seq, c.heading, c.text, c.char_start, c.char_end FROM chunks c "
            "WHERE c.doc_id=? AND c.seq BETWEEN ? AND ? ORDER BY c.seq",
            (doc_id, seq - radius, seq + radius),
        )
        return [dict(row) for row in rows]

    # ---------- 统计 ----------

    def stats(self) -> dict:
        if not self.exists:
            return {"built": False}
        try:
            conn = self.connect()
            docs = conn.execute("SELECT COUNT(*) AS n, COALESCE(SUM(chars),0) AS chars FROM documents").fetchone()
            chunks = conn.execute("SELECT COUNT(*) AS n FROM chunks").fetchone()
            return {
                "built": True,
                "path": str(self.path),
                "documents": int(docs["n"]),
                "chars": int(docs["chars"]),
                "chunks": int(chunks["n"]),
                "bytes": self.path.stat().st_size,
                "bytes_wal": self.path.with_suffix(self.path.suffix + "-wal").stat().st_size
                if self.path.with_suffix(self.path.suffix + "-wal").exists() else 0,
                "scope": self.meta("scope", ""),
                "built_at": float(self.meta("built_at", "0") or 0),
                "schema_version": self.meta("schema_version", ""),
                "bigram_version": self.meta("bigram_version", ""),
                "root": self.meta("root", ""),
            }
        except sqlite3.DatabaseError:
            return {"built": False, "error": "索引文件损坏"}

    def optimize(self) -> None:
        """构建收尾：合并 FTS 段、收缩文件、关 WAL。"""
        conn = self.connect(create=True)
        try:
            conn.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('optimize')")
        except sqlite3.OperationalError:
            pass
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("PRAGMA journal_mode=DELETE")
