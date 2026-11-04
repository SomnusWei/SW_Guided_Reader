"""教材检索门面：语料定位、索引构建任务、设置、查询入口。

被 `server.py` 与 `assistant/service.py` 共用。所有后台任务都是本进程内的
daemon 线程 + 内存进度（方案 §13.8：复用轮询，不新增长连接）。
"""
from __future__ import annotations

import os
import threading
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path

from reader_service.settings_store import ReaderSettings, SettingsError
from reader_service.skills.library import LibraryMount

from .chunker import chunk_document
from .extract import classify, clean_document, read_text, split_filename
from .retriever import Retriever, SearchHit
from .store import BIGRAM_VERSION, INDEX_DIRNAME, SCHEMA_VERSION, IndexStore, index_filename

SCOPES = ("slim", "standard", "custom")

# 「精简」档：现代教材 21 部 + 核心原典与常用参考 15 部（方案 §13.8 的"约 60 部"
# 按实际语料收敛到 36 部 / 52.6MB——多出来的都是同一部书的注本与发挥本，对
# 日常辨证/方剂问题没有增量价值，却要占 3 倍索引体积）。
SLIM_STEMS = (
    # 现代教材与讲稿
    "黄帝内经", "中医内科学", "中医内科学评讲", "中医基础理论", "中医大辞典", "中医诊断学",
    "中药功效学", "中药学", "中药学讲稿", "印会河中医内科新论", "名老中医之路",
    "实用中医内科学", "方剂学", "石学敏针灸全集", "经络腧穴学", "谦斋中医处方学",
    "谦斋医学讲稿", "谦斋四大经典简释", "赵绍琴内科学", "邓中甲方剂学讲稿", "针灸治疗学",
    # 核心原典
    "神农本草经", "黄帝内经素问", "针灸甲乙经", "伤寒论", "金匮要略方论", "脉经",
    "温病条辨", "八十一难经",
    # 常用参考（方书 / 本草 / 综合）
    "本草纲目", "医宗金鉴", "太平惠民和剂局方", "丹溪心法", "景岳全书",
    "备急千金要方", "外台秘要",
)
# 文件名里出现这些词但不在白名单的，精简档也不收（都是注本/发挥本，体积大且高度重复）
ANCIENT_SKIP_HINTS = ("集注", "直解", "识", "翼", "钩玄", "心要", "绪论")

SKIP_DIR_NAMES = {"__pycache__", "node_modules", ".git", "trash"}
MAX_FILE_BYTES = 120 * 1024 * 1024


@dataclass(slots=True)
class BuildProgress:
    state: str = "idle"          # idle | running | done | error | cancelled
    total: int = 0
    done: int = 0
    skipped: int = 0
    current: str = ""
    chunks: int = 0
    chars: int = 0
    files_failed: int = 0
    errors: list[str] = field(default_factory=list)
    started_at: float = 0.0
    finished_at: float = 0.0
    scope: str = "slim"

    def public(self) -> dict:
        elapsed = (self.finished_at or time.time()) - self.started_at if self.started_at else 0
        return {
            "state": self.state,
            "total": self.total,
            "done": self.done,
            "skipped": self.skipped,
            "current": self.current,
            "chunks": self.chunks,
            "chars": self.chars,
            "files_failed": self.files_failed,
            "errors": self.errors[-10:],
            "elapsed": round(elapsed, 1),
            "scope": self.scope,
            "percent": round(self.done / self.total * 100, 1) if self.total else 0.0,
        }


def normalize_stem(name: str) -> str:
    stem, _ = split_filename(Path(name))
    return stem.replace(" ", "")


class TextbookService:
    def __init__(self, data_dir: Path, settings: ReaderSettings | None = None,
                 mount: LibraryMount | None = None, root: Path | str | None = None):
        self.data_dir = Path(data_dir)
        self.settings = settings or ReaderSettings(self.data_dir)
        self.mount = mount or LibraryMount(self.data_dir)
        # CLI 与测试可以直接指定语料根，不必先写 library.json
        self._root_override = Path(root) if root else None
        self._reader: IndexStore | None = None
        self._retriever: Retriever | None = None
        self._retriever_key: tuple | None = None
        self._progress = BuildProgress()
        self._thread: threading.Thread | None = None
        self._cancel = threading.Event()
        self._lock = threading.Lock()

    # ---------------- 语料定位 ----------------

    def mount_entry(self) -> dict | None:
        entries = self.mount.load()
        for entry in entries.values():
            if isinstance(entry, dict) and entry.get("path"):
                return entry
        return None

    def corpus_root(self) -> Path | None:
        """语料根：优先 `<挂载>/中医教材`，其次挂载目录本身（用户直接挂了教材目录）。"""
        if self._root_override is not None:
            root = self._root_override
            if not root.is_dir():
                return None
            for name in ("中医教材", "西医教材"):
                if (root / name).is_dir():
                    return root / name
            return root
        entry = self.mount_entry()
        if not entry:
            return None
        root = Path(entry["path"])
        if not root.is_dir():
            return None
        declared = entry.get("textbook_dirs") or []
        for name in ("中医教材", "西医教材", *declared):
            candidate = root / name
            if candidate.is_dir():
                return candidate
        if any(root.glob("*.txt")):
            return root
        for name in declared:
            candidate = root / name
            if candidate.is_dir():
                return candidate
        return None

    def index_path(self) -> Path | None:
        root = self.corpus_root()
        if root is None:
            return None
        return self.data_dir / INDEX_DIRNAME / index_filename(root)

    # ---------------- 设置 ----------------

    def options(self) -> dict:
        return {**ReaderSettings.textbook_defaults(), **(self.settings.load().get("textbook_search") or {})}

    def update_settings(self, payload: dict) -> dict:
        return self.settings.set_textbook_settings(payload)

    # ---------------- 文件清单 ----------------

    def list_files(self, scope: str = "slim", custom_files: list[str] | None = None) -> list[Path]:
        root = self.corpus_root()
        if root is None:
            return []
        everything = sorted(
            (
                path for path in root.rglob("*")
                if path.is_file() and path.suffix.lower() == ".txt"
                and not any(part in SKIP_DIR_NAMES for part in path.parts)
                and path.stat().st_size <= MAX_FILE_BYTES
            ),
            key=lambda path: path.name,
        )
        if scope == "standard":
            return everything
        if scope == "custom":
            wanted = {str(name).replace("/", os.sep) for name in (custom_files or [])}
            return [path for path in everything
                    if path.name in wanted or str(path.relative_to(root)) in wanted]
        slim = [path for path in everything if normalize_stem(path.name) in SLIM_STEMS]
        # 用户语料不合白名单时（只有几本书）退化为"现代教材 + 经典"，不让精简档变空
        if len(slim) < 5:
            slim = [
                path for path in everything
                if not path.name[0].isdigit()
                or any(hint in path.name for hint in ("伤寒", "金匮", "内经", "素问", "灵枢", "本草", "难经"))
            ]
        return slim

    def candidates(self) -> dict:
        root = self.corpus_root()
        if root is None:
            return {"mounted": False, "root": None, "standard": [], "slim": [], "bytes": {}}
        standard = self.list_files("standard")
        slim = self.list_files("slim")
        return {
            "mounted": True,
            "root": str(root),
            "standard": [path.name for path in standard],
            "slim": [path.name for path in slim],
            "counts": {"standard": len(standard), "slim": len(slim)},
            "bytes": {
                "standard": sum(path.stat().st_size for path in standard),
                "slim": sum(path.stat().st_size for path in slim),
            },
        }

    # ---------------- 构建 ----------------

    def _open_writer(self, rebuild: bool) -> IndexStore:
        path = self.index_path()
        if path is None:
            raise SettingsError("未挂载资料库，无法建立索引。")
        path.parent.mkdir(parents=True, exist_ok=True)
        store = IndexStore(path)
        if rebuild or not path.exists():
            if path.exists():
                # 查询连接必须先释放，Windows 上文件被占用时 unlink 会失败
                self._close_reader()
                for suffix in ("", "-wal", "-shm"):
                    candidate = Path(str(path) + suffix)
                    if candidate.exists():
                        try:
                            candidate.unlink()
                        except OSError:
                            pass
            store.connect(create=True)
            store.set_meta("schema_version", SCHEMA_VERSION)
            store.set_meta("bigram_version", BIGRAM_VERSION)
        else:
            store.connect(create=True)
            if not store.schema_ok():
                store.close()
                return self._open_writer(rebuild=True)
        return store

    def build(self, scope: str = "slim", custom_files: list[str] | None = None,
              incremental: bool = True, progress: BuildProgress | None = None) -> dict:
        state = progress or self._progress
        root = self.corpus_root()
        if root is None:
            raise SettingsError("未挂载资料库，无法建立索引。")
        files = self.list_files(scope, custom_files)
        if not files:
            raise SettingsError("所选范围里没有可索引的 txt 文件。")

        state.state = "running"
        state.scope = scope
        state.started_at = time.time()
        state.finished_at = 0.0
        state.total = len(files)
        state.done = state.skipped = state.chunks = state.chars = state.files_failed = 0
        state.errors = []

        store = self._open_writer(rebuild=not incremental)
        try:
            existing = {} if not incremental else store.document_states()
            keep: set[str] = set()
            for path in files:
                if self._cancel.is_set():
                    state.state = "cancelled"
                    break
                state.current = path.name
                key = str(path)
                keep.add(key)
                try:
                    stat = path.stat()
                    previous = existing.get(key)
                    if (incremental and previous is not None
                            and abs(previous.mtime - stat.st_mtime) < 1e-6
                            and previous.size == stat.st_size
                            and previous.chars > 0):
                        state.skipped += 1
                        state.done += 1
                        continue
                    raw, encoding, bad = read_text(path)
                    document = clean_document(raw)
                    title, _ancient = split_filename(path)
                    chunks = chunk_document(document.text, document.headings)
                    doc_id = store.upsert_document(
                        path=key,
                        title=title,
                        category=classify(path, title),
                        encoding=encoding,
                        size=stat.st_size,
                        mtime=stat.st_mtime,
                        chars=len(document.text),
                        digest=document.sha1,
                    )
                    store.replace_chunks(doc_id, chunks)
                    state.chunks += len(chunks)
                    state.chars += len(document.text)
                except Exception as exc:  # 单文件失败不中断整体（§13.8）
                    state.files_failed += 1
                    state.errors.append(f"{path.name}: {exc}")
                finally:
                    state.done += 1
            if state.state == "running":
                # 文件被删/换范围：级联删除（§13.8 增量）
                for key, doc in existing.items():
                    if key not in keep and self._is_under(key, root):
                        store.delete_document(doc.id)
                store.set_meta("root", str(root))
                store.set_meta("scope", scope)
                store.set_meta("chunk_chars", "500")
                store.set_meta("overlap", "60")
                store.set_meta("built_at", str(time.time()))
                store.optimize()
                state.state = "done"
        except Exception as exc:
            state.state = "error"
            state.errors.append(f"{type(exc).__name__}: {exc}\n{traceback.format_exc(limit=2)}")
        finally:
            state.finished_at = time.time()
            state.current = ""
            store.close()
            self._close_reader()
        return state.public()

    @staticmethod
    def _is_under(path: str, root: Path) -> bool:
        try:
            Path(path).resolve().relative_to(root)
            return True
        except (OSError, ValueError):
            return False

    def start_build(self, scope: str = "slim", custom_files: list[str] | None = None,
                    incremental: bool = True) -> dict:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return {"started": False, "reason": "已有建索引任务在运行", "progress": self._progress.public()}
            self._cancel.clear()
            self._progress = BuildProgress()
            self._progress.state = "running"
            self._progress.scope = scope
            self._thread = threading.Thread(
                target=self._run_build, args=(scope, custom_files, incremental),
                name="textbook-index-build", daemon=True,
            )
            self._thread.start()
        return {"started": True, "progress": self._progress.public()}

    def _run_build(self, scope: str, custom_files: list[str] | None, incremental: bool) -> None:
        try:
            self.build(scope, custom_files, incremental, self._progress)
        except Exception as exc:
            self._progress.state = "error"
            self._progress.errors.append(str(exc))
            self._progress.finished_at = time.time()

    def cancel_build(self) -> dict:
        self._cancel.set()
        return {"cancelling": True, "progress": self._progress.public()}

    def build_status(self) -> dict:
        running = self._thread is not None and self._thread.is_alive()
        payload = self._progress.public()
        payload["running"] = running
        return payload

    # ---------------- 查询 ----------------

    def _close_reader(self) -> None:
        if self._reader is not None:
            self._reader.close()
            self._reader = None
        self._retriever = None
        self._retriever_key = None

    def retriever(self) -> tuple[Retriever | None, str]:
        """返回 (检索器, 不可用原因)。原因码给前端做提示文案。"""
        options = self.options()
        if not options.get("enabled", True):
            return None, "disabled"
        if self.corpus_root() is None:
            return None, "not_mounted"
        path = self.index_path()
        if path is None or not path.exists():
            return None, "not_indexed"
        if self._thread is not None and self._thread.is_alive():
            return None, "building"
        key = (str(path), path.stat().st_mtime, path.stat().st_size)
        if self._retriever is not None and self._retriever_key == key:
            return self._retriever, ""
        try:
            self._close_reader()
            self._reader = IndexStore(path)
            self._reader.connect()
            if not self._reader.schema_ok():
                return None, "schema_mismatch"
            self._retriever = Retriever(self._reader, options=options)
            self._retriever_key = key
            return self._retriever, ""
        except Exception:
            self._close_reader()
            return None, "index_broken"

    def search(self, query: str, top_k: int = 5) -> tuple[list[SearchHit], str]:
        engine, reason = self.retriever()
        if engine is None:
            return [], reason
        try:
            return engine.search(query, top_k=top_k), ""
        except Exception:
            return [], "search_failed"

    def stats(self) -> dict:
        options = self.options()
        path = self.index_path()
        root = self.corpus_root()
        payload = {
            "mounted": root is not None,
            "root": str(root) if root else None,
            "enabled": options.get("enabled", True),
            "scope": options.get("scope", "slim"),
            "custom_files": options.get("custom_files", []),
            "index_path": str(path) if path else None,
            "building": self._thread is not None and self._thread.is_alive(),
            "progress": self._progress.public(),
            "scopes": list(SCOPES),
        }
        if path is not None and path.exists():
            store = IndexStore(path)
            try:
                payload["index"] = store.stats()
            finally:
                store.close()
        else:
            payload["index"] = {"built": False}
        return payload

    def clean(self) -> dict:
        """清理索引文件（不动任何教材原文）。换过挂载目录的旧索引一并收走。"""
        self._close_reader()
        index_dir = self.data_dir / INDEX_DIRNAME
        removed: list[dict] = []
        if index_dir.is_dir():
            for candidate in sorted(index_dir.glob("index-*.sqlite3*")):
                try:
                    size = candidate.stat().st_size
                    candidate.unlink()
                    removed.append({"name": candidate.name, "bytes": size})
                except OSError:
                    continue
        return {"cleaned": True, "index_dir": str(index_dir), "files": removed}

    def chunk_detail(self, chunk_id: int) -> dict:
        """出处面板按需取原文。回答里只带元数据，500 字正文在这里取。"""
        path = self.index_path()
        if path is None or not path.exists():
            raise SettingsError("索引不存在。")
        store = IndexStore(path)
        try:
            store.connect()
            chunk = store.get_chunk(int(chunk_id))
            if not chunk:
                raise LookupError("片段不存在（索引可能已重建）。")
            return {
                "chunk_id": int(chunk["id"]),
                "doc_id": int(chunk["doc_id"]),
                "title": chunk["title"],
                "category": chunk["category"],
                "heading": chunk["heading"],
                "text": chunk["text"],
                "char_start": int(chunk["char_start"]),
                "char_end": int(chunk["char_end"]),
                "path": chunk["path"],
                "page_hint": "",
                "exists": Path(chunk["path"]).is_file(),
            }
        finally:
            store.close()

    def open_original(self, chunk_id: int) -> dict:
        """出处面板「在资料库中打开」：返回文件路径与定位信息，由调用方决定是否 startfile。"""
        path = self.index_path()
        if path is None or not path.exists():
            raise SettingsError("索引不存在。")
        store = IndexStore(path)
        try:
            store.connect()
            chunk = store.get_chunk(chunk_id)
            if not chunk:
                raise SettingsError("片段不存在（索引可能已重建）。")
            document_text = ""
            try:
                raw, _encoding, _bad = read_text(Path(chunk["path"]))
                document_text = clean_document(raw).text
            except OSError:
                document_text = ""
            line = document_text.count("\n", 0, min(chunk["char_start"], len(document_text))) + 1 if document_text else 0
            return {
                "path": chunk["path"],
                "title": chunk["title"],
                "heading": chunk["heading"],
                "line": line,
                "char_start": chunk["char_start"],
                "exists": Path(chunk["path"]).is_file(),
            }
        finally:
            store.close()
