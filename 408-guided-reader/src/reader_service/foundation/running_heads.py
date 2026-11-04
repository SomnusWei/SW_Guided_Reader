"""页眉/页脚的识别与滤除。

问题
----
扫描版教材每页顶部都印着「第四章肺系病证 53」这类书名+页码，底部印页码。
它们会被 OCR 当成正文行，于是每一段检索结果都沾上一点书名页码，段落拼接
也会被这些孤立的短行切断。实测（《黄帝内经素问》校释，300dpi）：

    [0.669] 装第一        ← 竖排书名的误识
    …正文…
    [1.000] 10            ← 页码

为什么用「跨页重复」而不是「固定区域」
--------------------------------------
按区域硬切是行不通的：正文首行经常顶到页面 6%~8% 的高度，一刀切会切掉真内容。
页眉真正与众不同的地方是**它会重复**——同一段文字在页边距带里一页一页地出现。
所以判定条件是「同一个指纹在 ≥3 个不同页的页边距带里出现」，正文永远凑不够。

指纹里的数字会被抹成 ``#``：页眉「第四章肺系病证53」逐页只有页码在变，
页码本身也是「10」「11」这样逐页递增，抹掉数字才能把它们归成一个指纹。
短行 + 页边距 + 只抹数字，三重限制下正文几乎不可能被误判。

代价
----
学习状态放在内存里（按 revision 分桶）。进程重启后要重新累积，代价是一本书
开头 2 页的页眉会漏网；这个量级（500 页里的 2 页）远小于为它改数据库
schema、动 foundation_version 的代价——后者会让所有已保存的标注锚点失效。
"""

from __future__ import annotations

import os
import re
import threading
import unicodedata
from dataclasses import dataclass
from typing import Iterable

from .contracts import DetectedLine

_WHITESPACE = re.compile(r"\s+")
_DIGITS = re.compile(r"\d+")


@dataclass(frozen=True)
class RunningHeadConfig:
    enabled: bool = True
    top_band: float = 0.08  # 页面顶部 8% 以内算页眉候选
    bottom_band: float = 0.08  # 底部 8% 以内算页脚候选
    min_pages: int = 3  # 至少出现在这么多页才算「重复」
    max_chars: int = 24  # 页眉页脚都很短，长行一律不参与

    @classmethod
    def from_environment(cls) -> "RunningHeadConfig":
        return cls(
            enabled=os.environ.get("GUIDED_READER_RUNNING_HEADS_DISABLED", "").strip() != "1"
        )


def _fingerprint(text: str) -> str:
    """归一化成可比较的指纹：去空白、全角转半角、数字抹成 ``#``。"""
    normalized = unicodedata.normalize("NFKC", text)
    return _DIGITS.sub("#", _WHITESPACE.sub("", normalized))


def _band_of(line: DetectedLine, config: RunningHeadConfig) -> str | None:
    xs = [point[0] for point in line.quad]
    ys = [point[1] for point in line.quad]
    top, bottom = min(ys), max(ys)
    if bottom <= config.top_band:
        return "top"
    if top >= 1.0 - config.bottom_band:
        return "bottom"
    return None


class RunningHeadFilter:
    """按 revision 记住页边距带里的重复文本，并在发布前把它们剔掉。"""

    def __init__(self, config: RunningHeadConfig | None = None):
        self._config = config or RunningHeadConfig.from_environment()
        self._lock = threading.Lock()
        # revision_id -> {(band, fingerprint): {page_index, ...}}
        self._seen: dict[str, dict[tuple[str, str], set[int]]] = {}

    @property
    def config(self) -> RunningHeadConfig:
        return self._config

    def filter_page(
        self,
        revision_id: str,
        page_index: int,
        lines: Iterable[DetectedLine],
    ) -> list[DetectedLine]:
        """登记本页的页边距文本，返回去掉已确认页眉/页脚后的行。"""
        items = list(lines)
        if not self._config.enabled or not items:
            return items

        candidates: list[tuple[int, tuple[str, str]]] = []
        for index, line in enumerate(items):
            band = _band_of(line, self._config)
            if band is None:
                continue
            text = line.text.strip()
            if not text or len(text) > self._config.max_chars:
                continue
            candidates.append((index, (band, _fingerprint(text))))

        with self._lock:
            bucket = self._seen.setdefault(revision_id, {})
            for _, key in candidates:
                bucket.setdefault(key, set()).add(page_index)
            confirmed = {
                key for key, pages in bucket.items()
                if len(pages) >= self._config.min_pages
            }

        if not confirmed:
            return items
        drop = {index for index, key in candidates if key in confirmed}
        return [line for index, line in enumerate(items) if index not in drop]

    def confirmed_markers(self, revision_id: str) -> set[tuple[str, str]]:
        """已被判定为页眉/页脚的 (band, 指纹)，供诊断与测试。"""
        with self._lock:
            bucket = self._seen.get(revision_id, {})
            return {
                key for key, pages in bucket.items()
                if len(pages) >= self._config.min_pages
            }

    def forget(self, revision_id: str) -> None:
        with self._lock:
            self._seen.pop(revision_id, None)


def margin_lines(lines: Iterable[DetectedLine], config: RunningHeadConfig | None = None):
    """诊断用：列出所有落在页边距带里的行及其位置。"""
    resolved = config or RunningHeadConfig.from_environment()
    for line in lines:
        band = _band_of(line, resolved)
        if band is not None:
            yield band, line


__all__ = [
    "RunningHeadConfig",
    "RunningHeadFilter",
    "margin_lines",
]
