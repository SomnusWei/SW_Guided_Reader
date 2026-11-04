from __future__ import annotations

import pytest

from reader_service.foundation.contracts import DetectedLine
from reader_service.foundation.running_heads import (
    RunningHeadConfig,
    RunningHeadFilter,
    margin_lines,
)


def line(text: str, y0: float, y1: float, *, x0: float = 0.1, x1: float = 0.9) -> DetectedLine:
    """构造一条占据 [y0, y1] 高度带的行（坐标已归一化）。"""
    quad = ((x0, y0), (x1, y0), (x1, y1), (x0, y1))
    cells = tuple(
        (x0 + (x1 - x0) * index / len(text), x0 + (x1 - x0) * (index + 1) / len(text),
         index, index + 1)
        for index in range(len(text))
    )
    return DetectedLine(quad=quad, text=text, confidence=0.9, cells=cells)


def body(text: str = "余的缘故。这种人虽有生育能力，但男子一般不超过六十四岁，") -> DetectedLine:
    return line(text, 0.30, 0.34)


def run_pages(filt: RunningHeadFilter, pages: dict[int, list[DetectedLine]], revision="rev-1"):
    """按页号顺序喂进去，返回每页过滤后的行文本。"""
    out = {}
    for index in sorted(pages):
        kept = filt.filter_page(revision, index, pages[index])
        out[index] = [item.text for item in kept]
    return out


def test_repeated_header_is_dropped_from_the_third_page():
    filt = RunningHeadFilter(RunningHeadConfig())
    pages = {
        0: [line("第四章肺系病证 53", 0.02, 0.05), body()],
        1: [line("第四章肺系病证 54", 0.02, 0.05), body()],
        2: [line("第四章肺系病证 55", 0.02, 0.05), body()],
        3: [line("第四章肺系病证 56", 0.02, 0.05), body()],
    }
    kept = run_pages(filt, pages)

    # 前两页必须留着：这时候还没有「重复」的证据，宁可漏杀不可错杀
    assert "第四章肺系病证 53" in kept[0]
    assert "第四章肺系病证 54" in kept[1]
    assert kept[2] == [body().text]
    assert kept[3] == [body().text]


def test_page_numbers_are_compared_after_masking_digits():
    filt = RunningHeadFilter(RunningHeadConfig())
    pages = {
        0: [body(), line("10", 0.95, 0.97)],
        1: [body(), line("11", 0.95, 0.97)],
        2: [body(), line("12", 0.95, 0.97)],
    }
    kept = run_pages(filt, pages)
    assert kept[0][-1] == "10"
    assert kept[2] == [body().text]


def test_body_text_never_participates_even_at_the_top():
    """正文首行常常顶到页面 6%~8%，长行不该被当页眉。"""
    long_body = body("这一行是正文首行，长度明显超过页眉页脚的长度上限，应当始终保留。")
    filt = RunningHeadFilter(RunningHeadConfig())
    pages = {index: [long_body, body()] for index in range(4)}
    kept = run_pages(filt, pages)
    assert all(kept[index] == [long_body.text, body().text] for index in range(4))


def test_middle_of_page_is_ignored():
    middle = line("12", 0.5, 0.52)
    filt = RunningHeadFilter(RunningHeadConfig())
    pages = {index: [middle, body()] for index in range(4)}
    kept = run_pages(filt, pages)
    assert all("12" in kept[index] for index in range(4))


def test_band_edges_are_respected():
    config = RunningHeadConfig(top_band=0.08, bottom_band=0.08)
    filt = RunningHeadFilter(config)
    # 0.05 属于顶部带；0.12 不属于
    inside = line("页眉A", 0.03, 0.05)
    outside = line("页眉B", 0.10, 0.12)
    pages = {index: [inside, outside, body()] for index in range(4)}
    kept = run_pages(filt, pages)
    assert "页眉A" not in kept[3]
    assert "页眉B" in kept[3]


def test_two_pages_are_not_enough():
    filt = RunningHeadFilter(RunningHeadConfig(min_pages=3))
    pages = {0: [line("页眉", 0.02, 0.04)], 1: [line("页眉", 0.02, 0.04)]}
    kept = run_pages(filt, pages)
    assert kept[0] == ["页眉"]
    assert kept[1] == ["页眉"]
    assert filt.confirmed_markers("rev-1") == set()


def test_revisions_are_tracked_separately():
    filt = RunningHeadFilter(RunningHeadConfig(min_pages=3))
    header = [line("页眉", 0.02, 0.04), body()]
    for index in range(3):
        filt.filter_page("rev-a", index, header)
    # rev-b 只有 1 页，不该沾上 rev-a 的证据
    kept = filt.filter_page("rev-b", 0, header)
    assert [item.text for item in kept] == ["页眉", body().text]


def test_disabled_filter_keeps_everything():
    filt = RunningHeadFilter(RunningHeadConfig(enabled=False))
    header = [line("页眉", 0.02, 0.04)]
    for index in range(5):
        kept = filt.filter_page("rev-1", index, header)
        assert [item.text for item in kept] == ["页眉"]


def test_blank_and_overlong_margin_lines_are_ignored():
    filt = RunningHeadFilter(RunningHeadConfig(max_chars=10))
    pages = {
        index: [
            line("   ", 0.02, 0.04),
            line("这是一个特别特别长的页边距行用来测试长度上限", 0.05, 0.07),
            body(),
        ]
        for index in range(4)
    }
    kept = run_pages(filt, pages)
    assert all(len(kept[index]) == 3 for index in range(4))
    assert filt.confirmed_markers("rev-1") == set()


def test_fullwidth_digits_and_spaces_normalize():
    from reader_service.foundation.running_heads import _fingerprint

    assert _fingerprint("第 １０ 页") == _fingerprint("第10页")
    assert _fingerprint("肺系 病证53") == _fingerprint("肺系病证54")
    assert _fingerprint("肺系病证53") != _fingerprint("肺系病证")


def test_forget_clears_learned_markers():
    filt = RunningHeadFilter(RunningHeadConfig(min_pages=2))
    header = [line("页眉", 0.02, 0.04)]
    filt.filter_page("rev-1", 0, header)
    filt.filter_page("rev-1", 1, header)
    assert filt.confirmed_markers("rev-1")
    filt.forget("rev-1")
    assert filt.confirmed_markers("rev-1") == set()
    kept = filt.filter_page("rev-1", 2, header)
    assert [item.text for item in kept] == ["页眉"]


def test_margin_lines_reports_bands_for_diagnostics():
    lines = [line("页眉", 0.02, 0.04), body(), line("10", 0.95, 0.97)]
    bands = list(margin_lines(lines, RunningHeadConfig()))
    assert [band for band, _ in bands] == ["top", "bottom"]
    assert [item.text for _, item in bands] == ["页眉", "10"]


def test_ordering_of_input_lines_is_preserved():
    filt = RunningHeadFilter(RunningHeadConfig(min_pages=1))
    pages = [body(), line("页眉", 0.02, 0.04), body("第二段")]
    kept = filt.filter_page("rev-1", 0, pages)
    assert [item.text for item in kept] == [body().text, "第二段"]
