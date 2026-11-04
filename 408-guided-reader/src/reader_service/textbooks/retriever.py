"""查询构造 + BM25 + 类目加权 + 去重截断（方案 §13.5）。

2.1 只做词法检索，不做向量：向量要么依赖本地模型（几百 MB + 首启加载），要么
依赖用户 AI 密钥联网 embedding（失败即无检索），两者都会让"能不能用"取决于环境。

召回走 FTS5（bigram 预切分，隐式 AND），排序在 Python 里自己算——因为要叠加
"命中片段数 / 类目权重 / 术语直接命中"这三项，FTS 的 bm25 单独排不出来。
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from hashlib import sha1
from pathlib import Path

from .chunker import bigram
from .extract import CATEGORY_WEIGHTS
from .store import IndexStore

# 问句里没有检索价值的高频词。不做通用停用词表，只收"问句骨架"，
# 避免把"虚实""寒热"这类真术语误当停用词删掉。
STOPWORDS = (
    "请问", "想问", "请教", "麻烦", "帮我", "帮忙", "告诉我",
    "是什么", "有什么", "有哪些", "为什么", "怎么样", "怎么办", "怎么", "怎样", "如何",
    "多少", "哪些", "哪个", "什么", "是否", "能否", "可以", "需要",
    "一下", "介绍", "解释", "说明", "分析", "总结", "区别", "关系",
    "我", "你", "他", "她", "它", "我们", "它们", "的", "了", "吗", "呢", "吧", "啊",
    "和", "与", "及", "以及", "或", "或者", "在", "有", "没有", "是", "就是",
    "这", "那", "这个", "那个", "这段", "这里", "前面", "上面",
)
STOPWORD_RE = re.compile("|".join(sorted((re.escape(word) for word in STOPWORDS), key=len, reverse=True)))
PUNCT_RE = re.compile(r"[^\w\u3400-\u9fff]+", re.UNICODE)
CJK_RE = re.compile(r"[\u3400-\u9fff]")

MAX_QUERY_CHARS = 200
MAX_TERMS = 8
CANDIDATES_PER_TERM = 80
# 精算上限：候选池可以有几百条，但"逐 bigram 扫描 500 字正文"只对前 160 条做，
# 否则 8 个检索词 × 500 字 × 640 候选会把 p95 拖到 400ms 以上（实测）。
PRESCORE_LIMIT = 160
MAX_PER_DOC = 2
MIN_SCORE = 0.24
MAX_CHUNK_CHARS = 500
# 长词（>3 个 bigram）改用 OR 召回：整串 AND 会把"温病条辨上焦"这种复合
# 查询直接打成 0 命中（没有哪个片段同时含"温病条辨"和"上焦"）。
OR_RECALL_BIGRAMS = 3

# 通用词：几乎每段教材都有，权重压到 0.3，否则"组成/主治"会把真正含术语的
# 片段挤下去（实测"桂枝汤的组成与主治"top1 一度是麻黄汤的鉴别段）。
GENERIC_TERMS = {
    "组成", "主治", "功效", "功用", "作用", "治疗", "临床表现", "症状", "病因", "病机",
    "辨证", "方法", "原则", "部位", "定位", "区别", "关系", "意义", "特点", "应用",
    "用法", "禁忌", "注意事项", "诊断", "表现", "概念", "定义", "分类", "代表方",
    "提纲", "原文", "记载", "论述", "条文", "内容", "含义", "出处", "来源",
}

SYNONYMS_PATH = Path(__file__).with_name("data").joinpath("synonyms.json")


@dataclass(slots=True)
class TermQuery:
    text: str
    bigrams: list[str]
    weight: float = 1.0
    # 通用词（组成/症状/治疗…）只参与打分，不参与 FTS 召回：它们命中几万段，
    # 排序要扫全量 doclist（实测"脾肾阳虚 + 症状"一次 363ms），而主词已经
    # 把需要的片段召回来了。
    recall: bool = True

    def fts_query(self) -> str:
        if len(self.bigrams) <= OR_RECALL_BIGRAMS:
            return " ".join(self.bigrams)
        # 长词：相邻两个 bigram 的 AND 作为一个分支，分支之间 OR。
        # 直接 `a OR b OR c OR …` 会命中海量文档，FTS 排序要扫全量 doclist
        # （实测 5 个 bigram 的纯 OR 要 200ms）；用 "两个 bigram 成对 AND" 后，
        # 每个分支仍是近短语匹配，候选量降一个量级，召回基本不变。
        # 注意：不能写成 `("a b")`——带引号是短语查询，要求 FTS5 存 token 位置，
        # 而 detail=none 的索引不存位置，短语查询会直接返回 0 命中（实测）。
        return " OR ".join(
            f"({self.bigrams[index]} {self.bigrams[index + 1]})"
            for index in range(len(self.bigrams) - 1)
        )


@dataclass(slots=True)
class QueryPlan:
    raw: str
    terms: list[str] = field(default_factory=list)
    expansions: list[str] = field(default_factory=list)

    def empty(self) -> bool:
        return not any(len(term) >= 2 and CJK_RE.search(term) for term in self.terms)

    def queries(self) -> list[TermQuery]:
        built: list[TermQuery] = []
        for term in self.terms:
            grams = bigram(term).split()
            if not grams:
                continue
            generic = term in GENERIC_TERMS
            built.append(TermQuery(term, grams, 0.3 if generic else 1.0, recall=not generic))
        for term in self.expansions:
            grams = bigram(term).split()
            if grams:
                built.append(TermQuery(term, grams, 0.35))
        return built


@dataclass(slots=True)
class SearchHit:
    chunk_id: int
    doc_id: int
    doc_path: str
    title: str
    category: str
    heading: str
    text: str
    seq: int
    char_start: int
    char_end: int
    score: float
    matched_terms: list[str] = field(default_factory=list)

    def as_citation(self, index: int) -> dict:
        """给前端的出处元数据。**不带正文**——正文按需从 /api/library/chunk/<id> 取，
        否则每个 turn 的 payload 都要多背 5×500 字。"""
        return {
            "index": index,
            "chunk_id": self.chunk_id,
            "title": self.title,
            "category": self.category,
            "heading": self.heading,
            "path": self.doc_path,
            "char_start": self.char_start,
            "score": round(self.score, 4),
        }


def parse_terms(question: str) -> QueryPlan:
    """问题 → 检索词。

    不做中文分词：按标点切开、再按问句停用词切开，剩下的 ≥2 字片段就是检索词。
    "桂枝汤的组成与主治是什么" → ["桂枝汤", "组成", "主治"]。
    """
    text = (question or "").strip()[:MAX_QUERY_CHARS]
    plan = QueryPlan(raw=text)
    if not text:
        return plan
    spaced = PUNCT_RE.sub(" ", text)
    for chunk in spaced.split():
        for piece in STOPWORD_RE.split(chunk):
            piece = piece.strip()
            if len(piece) >= 2 and CJK_RE.search(piece):
                plan.terms.append(piece)
            elif len(piece) >= 2 and piece.isascii():
                plan.terms.append(piece.lower())
    # 去重保序，最多 8 个（再多就等于把整句塞进 AND）
    seen: set[str] = set()
    unique: list[str] = []
    for term in plan.terms:
        if term not in seen:
            seen.add(term)
            unique.append(term)
    plan.terms = unique[:MAX_TERMS]
    return plan


def load_synonyms(path: Path = SYNONYMS_PATH) -> dict[str, list[str]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {
        str(key): [str(item) for item in value]
        for key, value in raw.items()
        if isinstance(value, list)
    }


def _excerpt(text: str, terms: list[str], limit: int = MAX_CHUNK_CHARS) -> str:
    """超长片段取命中位置前后各 250 字，不用段首（段首经常是上一个话题的尾巴）。"""
    if len(text) <= limit:
        return text
    position = -1
    for term in terms:
        found = text.find(term)
        if found >= 0 and (position < 0 or found < position):
            position = found
    if position < 0:
        return text[:limit]
    half = limit // 2
    start = max(0, min(position - half, len(text) - limit))
    return text[start:start + limit]


def _overlap_ratio(left: str, right: str) -> float:
    if not left or not right:
        return 0.0
    window = 60
    head = right[:window]
    return 1.0 if head and head in left[-window * 2:] else 0.0


class Retriever:
    def __init__(self, store: IndexStore, options: dict | None = None,
                 synonyms: dict[str, list[str]] | None = None):
        self.store = store
        self.options = options or {}
        self.synonyms = synonyms if synonyms is not None else load_synonyms()

    def plan(self, question: str) -> QueryPlan:
        plan = parse_terms(question)
        for term in list(plan.terms):
            # 中医问"XX病的提纲/表现"时，原文句式是"XX之为病……"。
            # 这一条把"阳明病"扩成"阳明之为病"，否则只按"阳明病"召回，
            # 全是零散提及，真正的提纲条文排不进 top-3（实测 2/30 漏召）。
            if term.endswith("病") and len(term) >= 3:
                pattern = term[:-1] + "之为病"
                if pattern not in plan.expansions:
                    plan.expansions.append(pattern)
            for alias in self.synonyms.get(term, ())[:3]:
                if len(alias) >= 2 and alias not in plan.terms and alias not in plan.expansions:
                    plan.expansions.append(alias)
        plan.expansions = plan.expansions[:4]
        return plan

    def search(self, question: str, top_k: int = 5) -> list[SearchHit]:
        plan = self.plan(question)
        if plan.empty():
            return []
        queries = plan.queries()
        if not queries:
            return []

        candidates: dict[int, dict] = {}
        for query in queries:
            if not query.recall:
                continue
            for chunk_id, bm25 in self.store.match(query.fts_query(), CANDIDATES_PER_TERM):
                entry = candidates.setdefault(chunk_id, {"bm25": bm25, "terms": set()})
                entry["bm25"] = min(entry["bm25"], bm25)
                entry["terms"].add(query.text)
        if not candidates:
            return []

        # 粗排：命中多个检索词的片段优先，其余按 bm25 补足上限
        multi = [item for item in candidates.items() if len(item[1]["terms"]) >= 2]
        single = sorted(
            (item for item in candidates.items() if len(item[1]["terms"]) < 2),
            key=lambda item: item[1]["bm25"],
        )
        ranked = multi + single[: max(0, PRESCORE_LIMIT - len(multi))]
        ranked = sorted(ranked, key=lambda item: item[1]["bm25"])[:PRESCORE_LIMIT]

        rows = self.store.fetch_chunks([chunk_id for chunk_id, _ in ranked])
        scored: list[SearchHit] = []
        for chunk_id, _entry in ranked:
            row = rows.get(chunk_id)
            if not row:
                continue
            text = row["text"]
            per_term: list[tuple[float, float, bool]] = []
            matched: list[str] = []
            for query in queries:
                if not query.bigrams:
                    continue
                ratio, exact = term_ratio(text, query)
                if ratio > 0:
                    matched.append(query.text)
                per_term.append((ratio, query.weight, exact))
            if not matched or not per_term:
                continue
            weight_sum = sum(weight for _ratio, weight, _exact in per_term) or 1.0
            base = sum(ratio * weight for ratio, weight, _exact in per_term) / weight_sum
            exact_ratio = sum(weight for _ratio, weight, exact in per_term if exact) / weight_sum
            covered = sum(1 for ratio, _weight, _exact in per_term if ratio >= 0.55) / len(per_term)
            bm25_score = 1.0 / (1.0 + abs(candidates[chunk_id]["bm25"]))
            category = float(CATEGORY_WEIGHTS.get(row["category"], 0.95))
            score = (
                0.40 * base
                + 0.30 * exact_ratio
                + 0.15 * covered
                + 0.15 * bm25_score
            ) * (0.95 + 0.05 * min(1.0, category / 1.25))
            scored.append(
                SearchHit(
                    chunk_id=chunk_id,
                    doc_id=int(row["doc_id"]),
                    doc_path=row["path"],
                    title=row["title"],
                    category=row["category"],
                    heading=row["heading"],
                    text=text,
                    seq=int(row["seq"]),
                    char_start=int(row["char_start"]),
                    char_end=int(row["char_end"]),
                    score=score,
                    matched_terms=matched,
                )
            )
        if not scored:
            return []
        scored.sort(key=lambda hit: -hit.score)
        if scored[0].score < MIN_SCORE:
            return []

        picked: list[SearchHit] = []
        per_doc: dict[int, int] = {}
        for hit in scored:
            if len(picked) >= top_k:
                break
            if per_doc.get(hit.doc_id, 0) >= MAX_PER_DOC:
                continue
            duplicate = next(
                (other for other in picked
                 if other.doc_id == hit.doc_id and abs(other.seq - hit.seq) <= 1
                 and _overlap_ratio(other.text, hit.text) > 0.5),
                None,
            )
            if duplicate is not None:
                continue
            per_doc[hit.doc_id] = per_doc.get(hit.doc_id, 0) + 1
            hit.text = _excerpt(hit.text, hit.matched_terms)
            picked.append(hit)
        return picked


def _longest_run(flags: list[int]) -> int:
    best = current = 0
    for flag in flags:
        current = current + 1 if flag else 0
        best = max(best, current)
    return best


def term_ratio(text: str, query: TermQuery) -> tuple[float, bool]:
    """(匹配度 0–1, 是否完整命中原串)。

    用**最长连续 bigram 段**而不是"命中数量/总数"：查"小柴胡汤"时，只含
    "柴胡汤"的片段命中 2/3 个 bigram，按数量算是 0.67——和完整命中几乎一样高，
    排序就废了；按连续段算同样是 0.67，但"完整命中"会直接给 1.0，再靠 exact
    项拉开差距。查"温病条辨上焦"时，只含"上焦"的片段最长段是 1/5 = 0.2，
    不会被误当相关。
    """
    if query.text in text:
        return 1.0, True
    if not query.bigrams:
        return 0.0, False
    flags = [1 if gram in text else 0 for gram in query.bigrams]
    return _longest_run(flags) / len(flags), False


def cache_key(question: str, top_k: int) -> str:
    return sha1(f"{question}|{top_k}".encode("utf-8")).hexdigest()[:16]
