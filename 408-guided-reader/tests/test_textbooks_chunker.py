from __future__ import annotations

from pathlib import Path

import pytest

from reader_service.textbooks.chunker import (
    bigram,
    chunk_document,
    coverage_gaps,
    locate_line,
    reassemble,
)
from reader_service.textbooks.extract import (
    Heading,
    classify,
    clean_document,
    detect_encoding,
    read_text,
    split_filename,
)

CORPUS = (
    "伤寒论\n\n"
    "<篇名>辨太阳病脉证并治上\n\n"
    "1．太阳之为病，脉浮，头项强痛而恶寒。\n\n"
    "2．太阳病，发热，汗出，恶风，脉缓者，名为中风。\n\n"
    "3．太阳病，或已发热，或未发热，必恶寒，体痛，呕逆，脉阴阳俱紧者，名为伤寒。\n\n"
    "4．伤寒一日，太阳受之，脉若静者，为不传；颇欲吐，若躁烦，脉数急者，为传也。\n\n"
    "5．伤寒二三日，阳明、少阳证不见者，为不传也。\n\n"
    "<篇名>辨太阳病脉证并治中\n\n"
    "31．太阳病，项背强几几，无汗，恶风，葛根汤主之。\n\n"
    "32．太阳与阳明合病者，必自下利，葛根汤主之。\n"
)


def test_split_filename_handles_numbered_and_plain():
    assert split_filename(Path("457-伤寒论.txt")) == ("伤寒论", True)
    assert split_filename(Path("中医大辞典(第2版).txt")) == ("中医大辞典", False)
    assert split_filename(Path("《黄帝内经》.txt")) == ("黄帝内经", False)


def test_classify_prefers_modern_textbook_for_unnumbered_files():
    assert classify(Path("中医内科学.txt")) == "现代教材"
    assert classify(Path("中医大辞典(第2版).txt")) == "辞典"
    assert classify(Path("457-伤寒论.txt")) == "经典"
    assert classify(Path("532-备急千金要方.txt")) == "方书"


def test_clean_document_turns_angle_tags_into_headings_and_drops_them():
    document = clean_document(CORPUS)
    assert "<篇名>" not in document.text
    titles = [heading.title for heading in document.headings]
    assert "辨太阳病脉证并治上" in titles
    assert "辨太阳病脉证并治中" in titles
    # <篇名> 行不进正文，所以正文里不该残留篇名
    assert "辨太阳病脉证并治上" not in document.text


def test_clean_document_keeps_drug_names_that_repeat_many_times():
    """页脚清理只认页码：本草里重复出现的药名不能被当成页眉删掉。"""
    body = "甘草\n甘平，无毒。\n\n" * 6
    document = clean_document(body)
    assert document.text.count("甘草") == 6


def test_clean_document_drops_page_numbers_and_http_lines():
    body = "正文一\n\n第 12 页\n\nhttps://example.com/x\n\n正文二\n\n第 12 页\n\n第 12 页\n\n第 12 页\n\n第 12 页\n"
    document = clean_document(body)
    assert "第 12 页" not in document.text
    assert "https://" not in document.text
    assert "正文一" in document.text and "正文二" in document.text


def test_detect_encoding_reads_gb18030_and_utf8(tmp_path):
    gb = tmp_path / "gb.txt"
    gb.write_bytes("桂枝汤".encode("gb18030"))
    assert detect_encoding(gb) == "gb18030"
    utf = tmp_path / "utf.txt"
    utf.write_bytes("\ufeff桂枝汤".encode("utf-8"))
    assert detect_encoding(utf) == "utf-8-sig"
    text, encoding, bad = read_text(utf)
    assert text.startswith("桂枝汤") and bad == 0


def test_read_text_survives_truncated_multibyte(tmp_path):
    path = tmp_path / "broken.txt"
    path.write_bytes("桂枝汤".encode("gb18030")[:-1])
    text, _encoding, bad = read_text(path)
    assert isinstance(text, str)
    assert bad >= 0


def test_bigram_splits_two_char_terms():
    assert bigram("太阳中风") == "太阳 阳中 中风"
    # 2 字词必须留下 token——trigram 分词器在这类词上会 0 命中
    assert bigram("桂枝") == "桂枝"
    assert bigram("足三里") == "足三 三里"
    assert bigram("HT-7 穴位") == "ht 7 穴位"


def test_bigram_keeps_single_cjk_and_latin_tokens():
    assert bigram("脉") == "脉"
    assert bigram("H1N1") == "h1n1"
    assert bigram("，" ) == ""


def test_chunk_document_is_reversible_and_covers_every_char():
    document = clean_document(CORPUS)
    chunks = chunk_document(document.text, document.headings)
    assert chunks
    assert coverage_gaps(chunks, len(document.text)) == []
    assert reassemble(chunks, document.text) == document.text


def test_chunk_document_attaches_heading_path():
    document = clean_document(CORPUS)
    chunks = chunk_document(document.text, document.headings)
    in_upper = [chunk for chunk in chunks if "太阳之为病" in chunk.text]
    assert in_upper and in_upper[0].heading == "辨太阳病脉证并治上"


def test_chunk_document_respects_sentence_boundary():
    long_body = "太阳病，发热汗出。" * 80
    chunks = chunk_document(long_body, [])
    assert len(chunks) > 1
    for chunk in chunks[:-1]:
        assert chunk.text.rstrip()[-1] in "。！？；"


def test_chunk_document_merges_tiny_sections():
    # 总长 540：切 500，下一段从 440（overlap 60）开始只剩 100 字，
    # 不足 120 字 → 并进上一段，最终只剩一段
    tiny = "甲。\n\n" + "乙" * 536
    headings = [Heading(0, 2, "小结"), Heading(4, 2, "大段")]
    chunks = chunk_document(tiny, headings)
    assert len(chunks) == 1
    assert chunks[0].heading == "大段"
    assert reassemble(chunks, tiny) == tiny


def test_chunk_document_skips_content_without_chinese_and_too_short():
    assert chunk_document("12345", []) == []


def test_locate_line_counts_from_one():
    assert locate_line("a\nb\nc", 0) == 1
    assert locate_line("a\nb\nc", 2) == 2
