"""用教材语料的 bigram 统计修正 OCR 形近字。

问题
----
扫描件的错字几乎全是形近误认：腠→滕、溏→唐、贲→责、疟→疤、噎→壹……
实测 20 页 21000 字里错了 103 处（字符准确率 99.5%），全部是这类替换，
没有整句跑飞的情况。换句话说：**错的地方很局部，可以逐字修**。

为什么不能盲替换
----------------
「消炼」在语料里有 2 次真实用法，「鼻沸」有 3 次——把错形直接替换成我们
以为的正形，会把作者本来写的字改掉。所以判据必须是**上下文证据**：
同一个字在「X + 这个字」和「这个字 + Y」里的语料出现次数，改后要明显高于改前。

算法
----
对文本里每个落在混淆表里的字，比较「原字」和「候选正字」的 bigram 得分：

    得分(c) = 语料里「前字+c」的次数 + 语料里「c+后字」的次数

只在 `得分(正字) >= min_evidence` 且 `得分(正字) >= dominance × 得分(原字)`
时替换。原字得分很高（说明它在这个上下文里本来就是对的，例如「日三服」）
就永远换不动——这是防误伤的主要屏障。

表从哪来
--------
- 混淆对：`_build/n10_char_pairs.py` 把 40 页真实扫描件的 OCR 结果与 PDF
  文字层做字符级对齐，自动挖出 46 种真实字对，人工筛出下面这批。
- bigram 计数：`_build/n11_build_ocr_bigrams.py` 扫教材索引（51,493 段 /
  250MB 中医语料）统计「含混淆字的二字组合」，随包分发成一个小 json。
  语料不在手边时表为空，校正自动跳过——不影响出文。
"""

from __future__ import annotations

import json
import os
import unicodedata
from dataclasses import dataclass
from pathlib import Path

DEFAULT_TABLE = Path(__file__).with_name("data") / "ocr_bigrams.json"


@dataclass(frozen=True)
class ConfusionPair:
    """一条「错形 → 正形」的候选。

    ``dominance`` 与 ``share`` 是两套判据，按混淆字有多常用二选一：

    - 低频错字（疤/滕/壹/溏…）：``dominance``。正字证据只要是原字的若干倍
      就够，因为这些字在语料里本来就没多少出场机会。
    - 高频常用字（日/人/中）：``dominance`` 永远达不到——语料里「名日」本身
      就有 1107 次（用户书库里有大量 OCR 出来的文本，同样带着这类错字）。
      改用 ``share``：正字在同上下文里的占比超过这个阈值就算修正。
      「名曰」占 62% → 改；「日三服」占 0% → 不动。
    """

    wrong: str
    right: str
    dominance: float = 8.0  # 正字得分至少要达到原字的这么多倍
    min_evidence: int = 3  # 正字得分至少要有的语料次数
    share: float | None = None  # 给了就用占比判据


# 摘自 40 页真实扫描件 vs 文字层对齐结果（见 _build/n10_char_pairs.py），
# dominance 按「错字本身有多常用」调：日/人/中 这类高频字给更高门槛。
CONFUSIONS: tuple[ConfusionPair, ...] = (
    ConfusionPair("疤", "疟", 6.0, 3),
    ConfusionPair("滕", "腠", 5.0, 2),
    ConfusionPair("责", "贲", 8.0, 3),
    ConfusionPair("贵", "贲", 8.0, 3),
    ConfusionPair("稿", "槁", 8.0, 3),
    ConfusionPair("唐", "溏", 8.0, 3),
    ConfusionPair("塘", "溏", 8.0, 3),
    ConfusionPair("壹", "噎", 8.0, 3),
    ConfusionPair("隔", "膈", 6.0, 3),
    ConfusionPair("呢", "呃", 8.0, 3),
    ConfusionPair("咂", "呃", 8.0, 3),
    ConfusionPair("渡", "溲", 8.0, 3),
    ConfusionPair("瘦", "溲", 8.0, 3),
    ConfusionPair("葛", "菖", 8.0, 3),
    ConfusionPair("季", "悸", 8.0, 3),
    ConfusionPair("室", "窒", 10.0, 3),
    ConfusionPair("票", "禀", 8.0, 3),
    ConfusionPair("膨", "臌", 8.0, 3),
    ConfusionPair("硬", "哽", 8.0, 3),
    ConfusionPair("积", "枳", 10.0, 3),
    ConfusionPair("中", "忡", 10.0, 5, share=0.6),
    ConfusionPair("证", "怔", 10.0, 3),
    ConfusionPair("嗜", "噎", 10.0, 3),
    ConfusionPair("日", "曰", 10.0, 8, share=0.6),
    ConfusionPair("人", "入", 15.0, 8, share=0.65),
    ConfusionPair("黄", "萸", 12.0, 3),
)

# 同样挖出来但**故意不启用**的对：错字本身是高频常用字，bigram 证据也会误伤
# （例："不通气" 里「不通」的语料次数远高于「不畅」，会把对的改错）。
REJECTED = {
    "通": "畅", "出": "绌", "情": "惰", "我": "戕", "转": "抟", "星": "早",
    "生": "主", "阻": "阴", "痫": "痢", "暗": "喑", "咳": "二", "腹": "膻",
    "优": "忧", "鳌": "整", "照": "煦", "泄": "泔",
}

_INDEX: dict[str, tuple[ConfusionPair, ...]] = {}
for _pair in CONFUSIONS:
    _INDEX.setdefault(_pair.wrong, ())
    _INDEX[_pair.wrong] = _INDEX[_pair.wrong] + (_pair,)


# 语料和 OCR 输出的标点体系不一样：教材里是「曰∶」「，」，扫描件模型输出的是
# 「曰：」。不折叠的话，紧邻标点的 bigram 两边都查不到，"曰/日"这类最有价值的
# 对子会全军覆没（实测 16 次「日→曰」一次都没修）。
#
# 只合并**真正等价**的写法（全角/半角/兼容变体），绝不把「、」并进「，」：
# 顿号在中医语料里几乎是并列药名/穴位专用（"黄连、黄芩"），并进去会把「、责门」
# 的计数灌到「，责」上，直接压掉「责→贲」的判断——实测这一合并丢了 4 处正确修复。
_PUNCT_GROUPS = {
    "：": "：:∶﹕",
    "，": "，,﹐",
    "。": "。.．｡",
    "；": "；;﹔",
    "（": "（(﹙",
    "）": "）)﹚",
    "“": "“「『",
    "”": "”」』",
}
_PUNCT_MAP = {
    char: canonical
    for canonical, group in _PUNCT_GROUPS.items()
    for char in group
}


def normalize_bigram(pair: str) -> str:
    """把二字组合里的标点折叠成同一套，其余字符原样保留。"""
    first, _, second = pair[0], "", pair[1] if len(pair) > 1 else ""
    return _PUNCT_MAP.get(first, first) + _PUNCT_MAP.get(second, second)


def _is_punctuation(char: str) -> bool:
    return bool(char) and unicodedata.category(char)[0] in ("P", "Z")


@dataclass(frozen=True)
class CorrectionConfig:
    enabled: bool = True

    @classmethod
    def from_environment(cls) -> "CorrectionConfig":
        return cls(
            enabled=os.environ.get("GUIDED_READER_OCR_CORRECTION_DISABLED", "").strip() != "1"
        )


@dataclass(frozen=True)
class Fix:
    """一次替换的记录，供日志与测试查看。"""

    index: int
    wrong: str
    right: str
    evidence: int
    baseline: int


class BigramTable:
    """只装「含混淆字的二字组合」计数，所以很小。"""

    def __init__(self, counts: dict[str, int] | None = None):
        self._counts = counts or {}

    @classmethod
    def load(cls, path: Path | None = None) -> "BigramTable":
        target = Path(path) if path is not None else DEFAULT_TABLE
        try:
            payload = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return cls()
        counts = payload.get("bigrams") if isinstance(payload, dict) else None
        if not isinstance(counts, dict):
            return cls()
        return cls({str(key): int(value) for key, value in counts.items()})

    def __len__(self) -> int:
        return len(self._counts)

    def count(self, pair: str) -> int:
        return self._counts.get(normalize_bigram(pair), 0)

    def score(self, prev: str, char: str, nxt: str) -> int:
        """前字、后字两侧的语料计数之和。

        标点那一侧不计分：标点后面接什么字几乎不影响统计（「中，」在语料里
        有上万次，会把这个字的得分顶得极高，任何修正都判不进去）。实测
        「怔中，」这种恰好后接标点的错字，就是因为标点侧把基线拉满而漏修。
        """
        total = 0
        if prev and not _is_punctuation(prev):
            total += self.count(prev + char)
        if nxt and not _is_punctuation(nxt):
            total += self.count(char + nxt)
        return total

    def accepts(self, pair: ConfusionPair, baseline: int, evidence: int) -> bool:
        """正字证据够不够格替换。"""
        if evidence < pair.min_evidence:
            return False
        if pair.share is not None:
            return evidence / (evidence + baseline) >= pair.share
        return evidence >= pair.dominance * max(baseline, 1)


class OcrCorrector:
    def __init__(
        self,
        table: BigramTable | None = None,
        config: CorrectionConfig | None = None,
    ):
        self._table = table if table is not None else BigramTable.load()
        self._config = config or CorrectionConfig.from_environment()

    @property
    def table(self) -> BigramTable:
        return self._table

    @property
    def enabled(self) -> bool:
        return self._config.enabled and len(self._table) > 0

    def correct(self, text: str) -> tuple[str, list[Fix]]:
        if not self.enabled or not text:
            return text, []
        chars = list(text)
        fixes: list[Fix] = []
        for index, char in enumerate(chars):
            pairs = _INDEX.get(char)
            if not pairs:
                continue
            prev = chars[index - 1] if index else ""
            nxt = chars[index + 1] if index + 1 < len(chars) else ""
            baseline = self._table.score(prev, char, nxt)
            best_score, best_char = baseline, char
            for pair in pairs:
                evidence = self._table.score(prev, pair.right, nxt)
                if not self._table.accepts(pair, baseline, evidence):
                    continue
                if evidence > best_score:
                    best_score, best_char = evidence, pair.right
            if best_char != char:
                chars[index] = best_char
                fixes.append(Fix(index, char, best_char, best_score, baseline))
        return "".join(chars), fixes


__all__ = [
    "CONFUSIONS",
    "REJECTED",
    "BigramTable",
    "ConfusionPair",
    "CorrectionConfig",
    "Fix",
    "OcrCorrector",
]
