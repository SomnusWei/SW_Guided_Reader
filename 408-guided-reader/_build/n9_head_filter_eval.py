"""页眉滤除的真实书验证：跑 N 页扫描件，列出被丢弃的行，人工核对有没有误杀。

判定标准不是「丢得越多越好」，而是「丢掉的全是页眉页码、正文一行不少」。
所以脚本把每页的「过滤前/后行数」和被丢文本逐条打出来，供人工过一遍。
"""

from __future__ import annotations

import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service.foundation.rapid_ocr import (  # noqa: E402
    RapidOcrClient,
    RapidOcrConfig,
    RapidOcrEngine,
)
from reader_service.foundation.running_heads import (  # noqa: E402
    RunningHeadConfig,
    RunningHeadFilter,
)

PDF = Path(sys.argv[1] if len(sys.argv) > 1 else r"D:\system\Downloads\《黄帝内经素问》校释 第二版 上册.pdf")
START = int(sys.argv[2]) if len(sys.argv) > 2 else 20
COUNT = int(sys.argv[3]) if len(sys.argv) > 3 else 24
DPI = 300


def main() -> None:
    import pypdfium2 as pdfium

    ocr = RapidOcrClient(RapidOcrConfig.from_environment())
    engine = RapidOcrEngine(ocr)
    filt = RunningHeadFilter(RunningHeadConfig())
    revision = "eval"

    dropped: list[tuple[int, str, float]] = []
    before = after = 0
    with pdfium.PdfDocument(PDF) as document:
        for page_index in range(START, min(START + COUNT, len(document))):
            page = document[page_index]
            bitmap = page.render(scale=DPI / 72)
            image = bitmap.to_numpy()
            lines = engine.prepare_page(image, (image.shape[1], image.shape[0]))
            kept = filt.filter_page(revision, page_index, lines)
            before += len(lines)
            after += len(kept)
            kept_ids = {id(item) for item in kept}
            for item in lines:
                if id(item) not in kept_ids:
                    dropped.append((page_index, item.text, item.confidence))
            print(f"p{page_index}: {len(lines)} -> {len(kept)}")
    ocr.close()

    print(f"\n合计 {before} 行 -> {after} 行，丢弃 {len(dropped)} 行")
    print("确认的页眉标记：")
    for band, fingerprint in sorted(filt.confirmed_markers(revision)):
        print(f"  [{band}] {fingerprint}")
    print("\n被丢弃的行：")
    for page_index, text, score in dropped:
        print(f"  p{page_index} [{score:.3f}] {text}")
    print("\n丢弃文本频次：")
    for text, count in Counter(text for _, text, _ in dropped).most_common(12):
        print(f"  {count:>3} × {text}")


if __name__ == "__main__":
    main()
