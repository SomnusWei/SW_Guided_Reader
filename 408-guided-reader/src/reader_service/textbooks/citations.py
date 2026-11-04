"""检索块拼装 + 回答编号校验（方案 §13.6 的两层防幻觉）。

提示层（写在 `RETRIEVAL_RULES` 里，不随 SKILL.md 变动）负责"只能依据片段作答"；
校验层只做**可判定**的两件事：

  * 编号越界（`[7]` 但只给了 5 段）→ 剥离编号、保留文字，记 warning；
  * 回答里出现"第 X 条 / 第 X 页"但检索结果里没有这个字串 → 前端加一句提示。

**不做**"检查是否编造"：文本相似度判定的误报率太高，会把正常改写判成幻觉。
"""
from __future__ import annotations

import re

MAX_BLOCK_CHARS = 2500
MAX_HIT_CHARS = 500

CITATION_RE = re.compile(r"\[(\d{1,2})\]")
REFERENCE_RE = re.compile(r"第\s*([0-9]{1,6}|[一二三四五六七八九十百零]{1,6})\s*([条页])")

RETRIEVAL_RULES = (
    "【本地教材检索结果】以下是本次提问前从用户本地教材库检索到的原文片段，按相关度排序。\n"
    "引用规则：只能使用下列片段中的内容作答；句末标注片段编号（如 [1]）；没有依据的推论必须说明是推论。\n"
    "若下列片段不足以回答，直接回答\"本地教材中未检索到相关内容\"，不要编造书名、篇名、条文号或页码。"
)

EMPTY_HINT = "本地教材中未检索到相关内容"


def _citation_label(hit) -> str:
    heading = (hit.heading or "").replace(" > ", " · ")
    title = f"《{hit.title}》" if hit.title else ""
    return " · ".join(part for part in (title, heading) if part)


def build_retrieval_block(hits, max_chars: int = MAX_BLOCK_CHARS) -> str:
    """把命中片段拼成提示词里的检索块。返回空串表示"这次不注入"。"""
    if not hits:
        return ""
    lines = [RETRIEVAL_RULES, ""]
    used = len(RETRIEVAL_RULES)
    for index, hit in enumerate(hits, start=1):
        body = (hit.text or "").strip()
        if len(body) > MAX_HIT_CHARS:
            body = body[:MAX_HIT_CHARS] + "……"
        entry = f"[{index}] {_citation_label(hit)}\n{body}"
        if used + len(entry) > max_chars and index > 1:
            break
        lines.append(entry)
        lines.append("")
        used += len(entry)
    return "\n".join(lines).strip()


def build_sources(hits) -> list[dict]:
    """给前端的出处数据（与提示词里的编号一一对应）。"""
    return [hit.as_citation(index) for index, hit in enumerate(hits, start=1)]


def _to_int(token: str) -> int:
    if token.isdigit():
        return int(token)
    digits = {"零": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
    if token in digits:
        return digits[token]
    if token == "十":
        return 10
    if token.startswith("十"):
        return 10 + digits.get(token[1:], 0)
    if "十" in token:
        tens, _, ones = token.partition("十")
        return digits.get(tens, 0) * 10 + (digits.get(ones, 0) if ones else 0)
    return 0


def validate_answer_citations(answer: str, max_index: int, hits=None) -> dict:
    """返回 {answer, stripped, warnings, cited}。answer 是清洗后的回答。"""
    if not isinstance(answer, str) or not answer:
        return {"answer": answer or "", "stripped": [], "warnings": [], "cited": []}

    stripped: list[int] = []
    cited: list[int] = []

    def replace(match: re.Match) -> str:
        number = int(match.group(1))
        if number < 1 or number > max_index:
            stripped.append(number)
            return ""
        if number not in cited:
            cited.append(number)
        return match.group(0)

    cleaned = CITATION_RE.sub(replace, answer)
    # 剥离编号后可能留下" 。"这样的空格，收敛一下
    cleaned = re.sub(r"[ \t]+([，。；：！？、])", r"\1", cleaned)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)

    warnings: list[dict] = []
    if stripped:
        warnings.append({
            "type": "out_of_range",
            "message": f"回答里引用了不存在的片段编号 {sorted(set(stripped))}，已自动移除编号。",
        })

    if hits:
        corpus = "\n".join(f"{hit.heading}\n{hit.text}" for hit in hits)
        missing: list[str] = []
        for match in REFERENCE_RE.finditer(answer):
            label = f"第{match.group(1)}{match.group(2)}"
            number = _to_int(match.group(1))
            if label in corpus:
                continue
            if match.group(2) == "条" and number and f"第{number}条" in corpus:
                continue
            if label not in missing:
                missing.append(label)
        if missing:
            warnings.append({
                "type": "unsourced_reference",
                "message": f"回答提到 {'、'.join(missing[:4])}，但检索结果中未出现该条号/页码，请核对。",
            })
    return {"answer": cleaned, "stripped": sorted(set(stripped)), "warnings": warnings, "cited": cited}
