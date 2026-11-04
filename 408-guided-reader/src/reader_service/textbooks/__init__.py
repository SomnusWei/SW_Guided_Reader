"""教材检索（2.1 / 方案 §13）。

注意命名：本包叫 `textbooks`，不是方案草稿里的 `library`——`reader_service/library/`
已经是 PDF 书库（books / blobs / revisions）的领域模块，两个"library"并存会天天
写错 import。教材检索的对外身份是 `TextbookService`。

层次（对照 §13.3）：

    extract.py    编码探测、古籍清洗、书名与类目提取      —— 纯 IO + 纯函数
    chunker.py    正文 → 片段（bigram 切分也在这里）      —— 纯函数，可单测
    store.py      index-<hash>.sqlite3 的读写与增量        —— 唯一碰 SQL 的地方
    retriever.py  查询构造 / BM25 / 类目加权 / 去重        —— 只读 store
    citations.py  检索块拼装、回答编号校验                 —— 无 IO
    service.py    门面：构建任务、进度、开关、清理          —— 唯一被 server 调用
"""
from __future__ import annotations

from .citations import build_retrieval_block, validate_answer_citations
from .chunker import Chunk, bigram, chunk_document, reassemble
from .extract import CleanedDocument, classify, clean_document, detect_encoding, read_text, split_filename
from .retriever import Retriever, SearchHit
from .service import TextbookService
from .store import IndexStore

__all__ = [
    "Chunk",
    "CleanedDocument",
    "IndexStore",
    "Retriever",
    "SearchHit",
    "TextbookService",
    "bigram",
    "build_retrieval_block",
    "chunk_document",
    "classify",
    "clean_document",
    "detect_encoding",
    "read_text",
    "reassemble",
    "split_filename",
    "validate_answer_citations",
]
