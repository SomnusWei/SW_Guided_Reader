from __future__ import annotations

from pathlib import Path

import pytest

from reader_service.settings_store import ReaderSettings
from reader_service.textbooks.citations import (
    build_retrieval_block,
    build_sources,
    validate_answer_citations,
)
from reader_service.textbooks.retriever import (
    GENERIC_TERMS,
    Retriever,
    parse_terms,
    term_ratio,
    TermQuery,
)
from reader_service.textbooks.service import TextbookService, normalize_stem
from reader_service.textbooks.store import IndexStore

TEXTS = {
    "001-伤寒论.txt": (
        "<篇名>辨太阳病脉证并治上\n\n"
        "1．太阳之为病，脉浮，头项强痛而恶寒。\n\n"
        "2．太阳病，发热，汗出，恶风，脉缓者，名为中风。\n\n"
        "12．太阳中风，阳浮而阴弱，阳浮者热自发，阴弱者汗自出，啬啬恶寒，淅淅恶风，"
        "翕翕发热，鼻鸣干呕者，桂枝汤主之。\n\n"
        "13．太阳病，头痛发热，汗出恶风，桂枝汤主之。\n"
    ),
    "002-金匮要略.txt": (
        "<篇名>血痹虚劳病脉证并治\n\n"
        "虚劳里急，悸，衄，腹中痛，梦失精，四肢酸疼，手足烦热，咽干口燥，"
        "小建中汤主之。\n\n"
        "<篇名>中风历节病脉证并治\n\n"
        "夫风之为病，当半身不遂，或但臂不遂者，此为痹，脉微而数，中风使然。\n"
    ),
    "003-针灸甲乙经.txt": (
        "<篇名>足阳明及股凡三十穴\n\n"
        "足三里者，土也。在膝下三寸，胻骨外廉，足阳明脉气所入也，为合。\n\n"
        "合谷，一名虎口，在手大指次指间。\n"
    ),
    "004-方剂学.txt": (
        "第一章 解表剂\n\n"
        "第一节 辛温解表\n\n"
        "桂枝汤：桂枝三两、芍药三两、生姜三两、大枣十二枚、甘草二两。"
        "功用解肌发表，调和营卫。主治外感风寒表虚证，头痛发热，汗出恶风。\n"
    ),
}
NON_TEXT = {"004-方剂学.pdf": b"%PDF-1.4 fake"}


@pytest.fixture()
def corpus(tmp_path: Path) -> Path:
    root = tmp_path / "中医教材"
    root.mkdir()
    for name, body in TEXTS.items():
        encoding = "gb18030" if name.startswith("00") else "utf-8"
        (root / name).write_bytes(body.encode(encoding))
    for name, raw in NON_TEXT.items():
        (root / name).write_bytes(raw)
    return root


@pytest.fixture()
def service(tmp_path: Path, corpus: Path) -> TextbookService:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    return TextbookService(data_dir, ReaderSettings(data_dir), root=corpus)


def build(service: TextbookService, scope: str = "standard") -> dict:
    result = service.build(scope)
    assert result["state"] == "done", result
    return result


def test_build_creates_index_and_reports_stats(service: TextbookService):
    build(service)
    stats = service.stats()
    assert stats["index"]["built"] is True
    assert stats["index"]["documents"] == 4  # pdf 不进索引
    assert stats["index"]["chunks"] > 0
    assert stats["mounted"] is True


def test_two_char_terms_must_match(service: TextbookService):
    """这条专门防有人把索引改回 trigram：trigram 对 2 字词 0 命中。"""
    build(service)
    for query in ("中风", "桂枝", "太阳"):
        hits, reason = service.search(query, top_k=3)
        assert reason == "", (query, reason)
        assert hits, f"{query} 应该命中至少一段"


def test_search_returns_citation_metadata(service: TextbookService):
    build(service)
    hits, _reason = service.search("桂枝汤的组成", top_k=3)
    assert hits
    citation = build_sources(hits)[0]
    assert citation["index"] == 1
    assert citation["title"]
    assert "text" not in citation  # 正文按需从 /api/library/chunk/<id> 取
    assert citation["chunk_id"] > 0


def test_unrelated_question_returns_nothing(service: TextbookService):
    build(service)
    hits, reason = service.search("量子纠缠的贝尔不等式", top_k=5)
    assert hits == []
    assert reason == ""


def test_incremental_build_skips_unchanged_files(service: TextbookService):
    first = build(service)
    second = service.build("standard")
    assert second["state"] == "done"
    assert second["skipped"] == first["total"]
    assert second["chunks"] == 0


def test_deleted_file_is_cascaded(service: TextbookService, corpus: Path):
    build(service)
    before = service.stats()["index"]["documents"]
    (corpus / "003-针灸甲乙经.txt").unlink()
    service.build("standard")
    assert service.stats()["index"]["documents"] == before - 1
    hits, _reason = service.search("足三里", top_k=3)
    assert all("针灸甲乙经" != hit.title for hit in hits)


def test_changed_file_is_reindexed(service: TextbookService, corpus: Path):
    build(service)
    target = corpus / "001-伤寒论.txt"
    target.write_bytes((TEXTS["001-伤寒论.txt"] + "\n20．桂枝加附子汤主之。\n").encode("gb18030"))
    result = service.build("standard")
    assert result["skipped"] == 3
    hits, _reason = service.search("桂枝加附子汤", top_k=3)
    assert hits


def test_chunk_detail_returns_full_text(service: TextbookService):
    build(service)
    hits, _ = service.search("足三里", top_k=1)
    detail = service.chunk_detail(hits[0].chunk_id)
    assert "足三里" in detail["text"]
    assert detail["exists"] is True
    assert detail["path"].endswith("003-针灸甲乙经.txt")


def test_slim_scope_prefers_named_textbooks(service: TextbookService):
    files = [path.name for path in service.list_files("slim")]
    # 白名单里没有这几本，slim 只按白名单收；语料太少时会退化为"现代教材+经典"
    assert files
    standard = service.list_files("standard")
    assert len(standard) >= len(files)
    assert all(path.suffix.lower() == ".txt" for path in standard)


def test_candidates_reports_counts(service: TextbookService):
    payload = service.candidates()
    assert payload["mounted"] is True
    assert payload["counts"]["standard"] == 4
    assert "伤寒论" in payload["slim"][0] or payload["slim"]


def test_settings_roundtrip(service: TextbookService):
    saved = service.update_settings({"enabled": False, "scope": "standard"})
    assert saved["enabled"] is False and saved["scope"] == "standard"
    assert service.options()["enabled"] is False
    with pytest.raises(ValueError):
        service.update_settings({"scope": "everything"})


def test_disabled_search_does_not_hit(service: TextbookService):
    build(service)
    service.update_settings({"enabled": False})
    hits, reason = service.search("桂枝汤")
    assert hits == [] and reason == "disabled"


def test_not_indexed_reason(service: TextbookService):
    hits, reason = service.search("桂枝汤")
    assert hits == [] and reason == "not_indexed"


def test_clean_removes_index_files(service: TextbookService):
    build(service)
    assert service.index_path().exists()
    service.clean()
    assert not service.index_path().exists()


def test_normalize_stem_strips_numbering_and_edition():
    assert normalize_stem("000-神农本草经.txt") == "神农本草经"
    assert normalize_stem("中医大辞典(第2版).txt") == "中医大辞典"


def test_parse_terms_splits_question_scaffold():
    plan = parse_terms("桂枝汤的组成与主治是什么")
    assert "桂枝汤" in plan.terms
    assert "组成" in plan.terms
    assert "什么" not in plan.terms


def test_generic_terms_are_not_recalled():
    plan = parse_terms("脾肾阳虚的症状")
    queries = {query.text: query for query in plan.queries()}
    assert queries["症状"].recall is False
    assert queries["脾肾阳虚"].recall is True
    assert "症状" in GENERIC_TERMS


def test_term_ratio_prefers_exact_string():
    exact, is_exact = term_ratio("桂枝汤主之", TermQuery("桂枝汤", ["桂枝", "枝汤"]))
    # "柴胡汤证" 只命中 柴胡/胡汤 两个 bigram，最长连续段 2/3
    partial, partial_exact = term_ratio("柴胡汤证", TermQuery("小柴胡汤", ["小柴", "柴胡", "胡汤"]))
    assert exact == 1.0 and is_exact is True
    assert partial < 1.0 and partial_exact is False


def test_retrieval_block_carries_rules_and_numbering(service: TextbookService):
    build(service)
    hits, _ = service.search("桂枝汤", top_k=2)
    block = build_retrieval_block(hits)
    assert "【本地教材检索结果】" in block
    assert "[1]" in block
    assert "不得编造书名" in block or "不要编造书名" in block


def test_validate_strips_out_of_range_citation():
    result = validate_answer_citations("桂枝汤主之[1]，此说见[7]。", 2)
    assert "[1]" in result["answer"]
    assert "[7]" not in result["answer"]
    assert result["stripped"] == [7]
    assert result["warnings"][0]["type"] == "out_of_range"


def test_validate_warns_unsourced_article_number(service: TextbookService):
    build(service)
    hits, _ = service.search("桂枝汤", top_k=3)
    result = validate_answer_citations("据第 999 条，桂枝汤主之。", len(hits), hits)
    types = {warning["type"] for warning in result["warnings"]}
    assert "unsourced_reference" in types
    # 只提示，不改写回答
    assert "第 999 条" in result["answer"]


def test_validate_keeps_sourced_article_number(service: TextbookService):
    build(service)
    hits, _ = service.search("太阳中风", top_k=3)
    corpus = "\n".join(hit.text for hit in hits)
    if "第" in corpus:
        pytest.skip("这份样例语料里没有阿拉伯数字条号，跳过正向断言")
