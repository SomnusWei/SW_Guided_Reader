"""正文 → 检索片段。全部是纯函数，不碰 IO，方便单测。

切片优先级（方案 §13.4）：结构锚点 > 句子边界 > 字数窗口。

    1. 按 heading 锚点切成 section（古籍 <篇名>、现代教材 第X章/第X节）
    2. section 内滑窗：默认 500 字、overlap 60 字
    3. 切点回退到最近的 。！？；\\n 之后，回退超过 120 字则放弃（防长句死循环）
    4. 不足 120 字的 section 向后合并，不产生碎片段
    5. 末段过短时并入上一段

**可逆性**：`reassemble(chunks)` 必须等于清洗后正文——因为片段之间有 60 字重叠，
拼接时要按 char_start 去重（`reassemble` 负责这件事，测试里用它做断言）。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .extract import Heading

DEFAULT_CHUNK_CHARS = 500
DEFAULT_OVERLAP = 60
MIN_SECTION_CHARS = 120
MAX_SNAP_BACK = 120
# 一句话结束符：切点落在这之后，语义最完整
SENTENCE_ENDS = "。！？；!?;\n"
MIN_DOCUMENT_CHARS = 40

CJK_RANGES = ((0x3400, 0x4DBF), (0x4E00, 0x9FFF), (0xF900, 0xFAFF))


@dataclass(frozen=True, slots=True)
class Chunk:
    seq: int
    heading: str
    text: str
    char_start: int
    char_end: int

    def as_dict(self) -> dict:
        return {
            "seq": self.seq,
            "heading": self.heading,
            "text": self.text,
            "char_start": self.char_start,
            "char_end": self.char_end,
        }


def is_cjk(char: str) -> bool:
    code = ord(char)
    return any(low <= code <= high for low, high in CJK_RANGES)


def has_cjk(text: str) -> bool:
    return any(is_cjk(char) for char in text)


def bigram(text: str) -> str:
    """字级 bigram 预切分：`太阳中风` → `太阳 阳中 中风`。

    为什么要它（方案 §13.2 实测）：FTS5 的 `trigram` 分词器对 2 字词
    （中风 / 桂枝 / 太阳）**全部 0 命中**，而中医术语以 2 字为主；`unicode61`
    自己不会分词，所以由我们在写入前切好，查询时同样切一遍，走隐式 AND。

    单字 CJK 保留为单 token（"脉"这类单字术语仍可查）；拉丁字母/数字连续段
    整体小写作为一个 token；标点与空白只作分隔。
    """
    tokens: list[str] = []
    buffer: list[str] = []
    word: list[str] = []

    def flush_cjk() -> None:
        if not buffer:
            return
        if len(buffer) == 1:
            tokens.append(buffer[0])
        else:
            tokens.extend("".join(buffer[index:index + 2]) for index in range(len(buffer) - 1))
        buffer.clear()

    def flush_word() -> None:
        if word:
            tokens.append("".join(word).lower())
            word.clear()

    for char in text:
        if is_cjk(char):
            flush_word()
            buffer.append(char)
        elif char.isalnum():
            flush_cjk()
            word.append(char)
        else:
            flush_cjk()
            flush_word()
    flush_cjk()
    flush_word()
    return " ".join(tokens)


def _snap_back(text: str, start: int, end: int) -> int:
    """把切点从 end 回退到最近的句末之后；回退太远就放弃回退。"""
    limit = max(start + 1, end - MAX_SNAP_BACK)
    for index in range(end - 1, limit - 1, -1):
        if text[index] in SENTENCE_ENDS:
            return index + 1
    return end


def _join(volume: str, leaf: str) -> str:
    return " > ".join(part for part in (volume, leaf) if part)


def _sections(text: str, headings: list[Heading]) -> list[tuple[int, int, str]]:
    """按标题锚点切 section，并合并过短的 section（向后并）。"""
    length = len(text)
    bounds = sorted(
        (heading for heading in headings if 0 <= heading.offset < length),
        key=lambda heading: heading.offset,
    )
    raw: list[tuple[int, int, str]] = []
    volume = ""
    leaf = ""
    cursor = 0
    for heading in bounds:
        if heading.offset > cursor:
            raw.append((cursor, heading.offset, _join(volume, leaf)))
        if heading.level <= 2:
            volume = heading.title
            leaf = ""
        else:
            leaf = heading.title
        cursor = heading.offset
    if cursor < length:
        raw.append((cursor, length, _join(volume, leaf)))

    merged: list[tuple[int, int, str]] = []
    pending: tuple[int, int, str] | None = None
    for start, end, path in raw:
        if end <= start:
            continue
        if pending is not None:
            start = min(start, pending[0])
            path = path or pending[2]
            pending = None
        if end - start < MIN_SECTION_CHARS:
            pending = (start, end, path)
            continue
        merged.append((start, end, path))
    if pending is not None:
        if merged:
            last_start, last_end, last_path = merged[-1]
            merged[-1] = (last_start, max(last_end, pending[1]), last_path)
        else:
            merged.append(pending)
    return merged


def chunk_document(
    text: str,
    headings: list[Heading] | None = None,
    *,
    chunk_chars: int = DEFAULT_CHUNK_CHARS,
    overlap: int = DEFAULT_OVERLAP,
) -> list[Chunk]:
    """正文 → 片段列表。整篇过短且不含中文时返回空（视为无可索引内容）。"""
    if len(text) < MIN_DOCUMENT_CHARS and not has_cjk(text):
        return []

    chunks: list[Chunk] = []
    for start, end, path in _sections(text, headings or []):
        position = start
        span_chunks: list[tuple[int, int]] = []
        while position < end:
            window_end = min(position + chunk_chars, end)
            if window_end < end:
                window_end = _snap_back(text, position, window_end)
            span_chunks.append((position, window_end))
            if window_end >= end:
                break
            position = max(window_end - overlap, position + 1)
        # 末段太短就并进上一段（避免"一个片段只有半句话"）
        if len(span_chunks) >= 2 and span_chunks[-1][1] - span_chunks[-1][0] < MIN_SECTION_CHARS:
            span_chunks[-2] = (span_chunks[-2][0], span_chunks[-1][1])
            span_chunks.pop()
        for chunk_start, chunk_end in span_chunks:
            body = text[chunk_start:chunk_end].strip()
            if not body:
                continue
            chunks.append(
                Chunk(
                    seq=len(chunks),
                    heading=path,
                    text=body,
                    char_start=chunk_start,
                    char_end=chunk_end,
                )
            )
    return chunks


def reassemble(chunks: list[Chunk] | list[dict], source: str | None = None) -> str:
    """把片段区间拼回全文（重叠只取一次）。

    传 `source`（清洗后正文）时按 char 区间精确重建，结果必须与 `source` 逐字相等；
    不传则退回用片段文本拼接——此时片段首尾空白已被 strip，只能做到"去空白后相等"。
    """
    ordered = sorted(
        chunks,
        key=lambda chunk: chunk["char_start"] if isinstance(chunk, dict) else chunk.char_start,
    )
    parts: list[str] = []
    covered = 0
    for chunk in ordered:
        if isinstance(chunk, dict):
            start, end, body = chunk["char_start"], chunk["char_end"], chunk["text"]
        else:
            start, end, body = chunk.char_start, chunk.char_end, chunk.text
        if source is not None:
            if start > covered:
                # 空洞不该存在（切片漏字），但为了能看出差异，用原文补齐并在
                # coverage_gaps() 里单独暴露，不在这里静默吞掉
                parts.append(source[covered:start])
            if end <= covered:
                continue
            parts.append(source[max(covered, start):end])
            covered = max(covered, end)
            continue
        skip = max(0, covered - start)
        parts.append(body[skip:])
        covered = max(covered, end)
    return "".join(parts)


def locate_line(text: str, offset: int) -> int:
    """字符偏移 → 1 起始行号（出处面板"已打开原文件"用）。"""
    offset = max(0, min(offset, len(text)))
    return text.count("\n", 0, offset) + 1


def coverage_gaps(chunks: list[Chunk] | list[dict], total: int) -> list[tuple[int, int]]:
    """片段区间没覆盖到的字符区间。空列表 = 切片没丢字（单测的硬断言）。"""
    ordered = sorted(
        chunks,
        key=lambda chunk: chunk["char_start"] if isinstance(chunk, dict) else chunk.char_start,
    )
    gaps: list[tuple[int, int]] = []
    covered = 0
    for chunk in ordered:
        if isinstance(chunk, dict):
            start, end = chunk["char_start"], chunk["char_end"]
        else:
            start, end = chunk.char_start, chunk.char_end
        if start > covered:
            gaps.append((covered, start))
        covered = max(covered, end)
    if covered < total:
        gaps.append((covered, total))
    return gaps


def strip_heading_noise(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()
