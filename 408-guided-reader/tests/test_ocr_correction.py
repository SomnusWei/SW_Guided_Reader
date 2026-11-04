from __future__ import annotations

import json
from pathlib import Path

import pytest

from reader_service.foundation.ocr_correction import (
    CONFUSIONS,
    REJECTED,
    BigramTable,
    ConfusionPair,
    CorrectionConfig,
    OcrCorrector,
    normalize_bigram,
)

DATA = Path(__file__).resolve().parents[1] / "src" / "reader_service" / "foundation" / "data" / "ocr_bigrams.json"


def table(counts: dict[str, int]) -> BigramTable:
    return BigramTable({normalize_bigram(key): value for key, value in counts.items()})


# ---- 基本行为 --------------------------------------------------------------


def test_empty_table_means_no_correction():
    corrector = OcrCorrector(BigramTable(), CorrectionConfig())
    assert corrector.enabled is False
    text, fixes = corrector.correct("纳差便唐")
    assert (text, fixes) == ("纳差便唐", [])


def test_disabled_switch_keeps_text():
    corrector = OcrCorrector(table({"便溏": 500, "纳差": 40}), CorrectionConfig(enabled=False))
    text, fixes = corrector.correct("纳差便唐")
    assert text == "纳差便唐"
    assert fixes == []


def test_rare_wrong_char_is_repaired_with_dominance():
    corrector = OcrCorrector(table({"便溏": 500, "溏薄": 40, "便唐": 0, "唐薄": 0}))
    text, fixes = corrector.correct("大便塘薄")
    assert text == "大便溏薄"
    assert fixes[0].wrong == "塘" and fixes[0].right == "溏"


def test_sparse_evidence_is_not_enough():
    corrector = OcrCorrector(table({"便溏": 2}))
    text, _ = corrector.correct("便唐")
    assert text == "便唐"  # 只有 2 次证据，不到默认 min_evidence=3


def test_correct_text_is_left_alone():
    corrector = OcrCorrector(table({"便溏": 500, "溏薄": 40}))
    assert corrector.correct("大便溏薄")[0] == "大便溏薄"


def test_short_text_without_context_is_left_alone():
    corrector = OcrCorrector(table({"溏": 9999}))
    text, fixes = corrector.correct("唐")
    assert text == "唐"
    assert fixes == []


# ---- 高频字：占比判据 ------------------------------------------------------


def test_high_frequency_char_uses_share_rule():
    """「日/曰」这类字在语料里两边都很多，倍数判据永远不成立。"""
    corrector = OcrCorrector(table({"名曰": 1844, "名日": 1107, "曰清": 10, "日清": 40}))
    text, fixes = corrector.correct("名曰清")
    assert text == "名曰清"  # 本来就对

    text, fixes = corrector.correct("名日厥")
    assert text == "名曰厥"
    assert fixes[0].right == "曰"


def test_share_rule_protects_real_day_meanings():
    corrector = OcrCorrector(table({"日三": 900, "曰三": 0, "三服": 700, "三曰": 0}))
    assert corrector.correct("日三服")[0] == "日三服"


def test_share_rule_requires_a_majority():
    corrector = OcrCorrector(table({"名曰": 70, "名日": 60}))
    assert corrector.correct("名日")[0] == "名日"  # 70/(70+60)=0.54 < 0.6


# ---- 上下文的边角 ----------------------------------------------------------


def test_punctuation_side_does_not_inflate_the_baseline():
    """「怔中，」的「中，」不能把基线拉满，否则永远修不动。"""
    corrector = OcrCorrector(table({"怔忡": 800, "忡，": 5, "怔中": 2, "中，": 9000}))
    text, fixes = corrector.correct("心悸怔中，失眠")
    assert text == "心悸怔忡，失眠"
    assert fixes[0].right == "忡"


def test_punctuation_variants_are_folded():
    assert normalize_bigram("曰∶") == normalize_bigram("曰：")
    assert normalize_bigram("，日") == normalize_bigram(",日")
    # 顿号是独立标点，不能并进逗号——并了会污染并列结构的统计
    assert normalize_bigram("、责") != normalize_bigram("，责")


def test_multiple_candidates_pick_the_best_supported():
    corrector = OcrCorrector(table({"贲门": 300, "贵门": 0, "责门": 0}))
    assert corrector.correct("食道、贵门")[0] == "食道、贲门"
    assert corrector.correct("食道、责门")[0] == "食道、贲门"


def test_two_errors_in_one_line():
    corrector = OcrCorrector(table({"便溏": 500, "贲门": 300, "便唐": 0, "责门": 0}))
    text, fixes = corrector.correct("责门不通，纳差便唐")
    assert text == "贲门不通，纳差便溏"
    assert len(fixes) == 2


def test_fix_records_position_and_evidence():
    corrector = OcrCorrector(table({"便溏": 500, "便唐": 0}))
    _, fixes = corrector.correct("纳差便唐")
    fix = fixes[0]
    assert (fix.index, fix.wrong, fix.right) == (3, "唐", "溏")
    assert fix.evidence == 500 and fix.baseline == 0


# ---- 表本身 ----------------------------------------------------------------


def test_table_round_trips_through_json(tmp_path):
    path = tmp_path / "t.json"
    path.write_text(json.dumps({
        "bigrams": {"便溏": 10, "，日": 3},
    }, ensure_ascii=False), encoding="utf-8")
    loaded = BigramTable.load(path)
    assert loaded.count("便溏") == 10
    assert loaded.count(",日") == 3  # 查的时候也会折叠标点
    assert len(loaded) == 2


def test_missing_or_broken_table_degrades_to_empty(tmp_path):
    assert len(BigramTable.load(tmp_path / "nope.json")) == 0
    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    assert len(BigramTable.load(broken)) == 0
    wrong_shape = tmp_path / "shape.json"
    wrong_shape.write_text('{"bigrams": [1, 2]}', encoding="utf-8")
    assert len(BigramTable.load(wrong_shape)) == 0


def test_rejected_pairs_are_never_applied():
    """被否掉的对（通→畅 之类）不允许出现在启用表里。"""
    enabled = {(pair.wrong, pair.right) for pair in CONFUSIONS}
    assert enabled.isdisjoint({(wrong, right) for wrong, right in REJECTED.items()})


def test_confusion_pairs_are_single_chars():
    for pair in CONFUSIONS:
        assert len(pair.wrong) == 1 and len(pair.right) == 1
        assert pair.wrong != pair.right


# ---- 随包数据回归（数据文件不在时跳过） ------------------------------------


@pytest.mark.skipif(not DATA.is_file(), reason="随包 bigram 表未生成")
def test_shipped_table_fixes_real_scan_errors():
    """真实扫描件上出现过的错字，用随包表必须能修回来。"""
    corrector = OcrCorrector(BigramTable.load())
    assert corrector.enabled
    cases = {
        "纳差便唐": "纳差便溏",
        "而成壹膈": "而成噎膈",
        "阻隔于食道、责门": "阻隔于食道、贲门",
        "《金匮要略·疤病脉证并治》": "《金匮要略·疟病脉证并治》",
        "自觉心中季动不安": "自觉心中悸动不安",
        "蝉蜕9g，葛蒲9g": "蝉蜕9g，菖蒲9g",
        "心烦渡赤": "心烦溲赤",
        "山茱黄、丝子": "山茱萸、丝子",
    }
    for wrong, right in cases.items():
        assert corrector.correct(wrong)[0] == right


@pytest.mark.skipif(not DATA.is_file(), reason="随包 bigram 表未生成")
def test_shipped_table_leaves_correct_text_alone():
    corrector = OcrCorrector(BigramTable.load())
    for text in (
        "日三服，三日而愈",
        "出入于脑",
        "人迎脉",
        "煎服，日二次",
        "大便溏薄",
        "名曰厥逆",
        "怔忡不安",
    ):
        assert corrector.correct(text)[0] == text
