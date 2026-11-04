"""内置引擎端到端冒烟：真 PDF 渲染 → RapidOcrEngine.prepare_page → 文本。

跑一页素问扫描件（纯扫描、无文字层），确认 PNG→base64→管道→DetectedLine
整条链路在真实页面上成立，并记录耗时与首行文本供人工核对。
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service.foundation.rapid_ocr import (  # noqa: E402
    RapidOcrClient,
    RapidOcrConfig,
    RapidOcrEngine,
)

PDF = Path(sys.argv[1] if len(sys.argv) > 1 else r"D:\system\Downloads\《黄帝内经素问》校释 第二版 上册.pdf")
PAGE = int(sys.argv[2]) if len(sys.argv) > 2 else 40
DPI = int(sys.argv[3]) if len(sys.argv) > 3 else 300


def main() -> None:
    import pypdfium2 as pdfium

    engine = RapidOcrEngine(RapidOcrClient(RapidOcrConfig.from_environment()))
    print("profile:", engine.profile)

    with pdfium.PdfDocument(PDF) as document:
        page = document[PAGE]
        t0 = time.time()
        bitmap = page.render(scale=DPI / 72)
        image = bitmap.to_numpy()
        print(f"渲染 {image.shape} 用时 {time.time() - t0:.2f}s")

        t0 = time.time()
        lines = engine.prepare_page(image, (image.shape[1], image.shape[0]))
        first = time.time() - t0

        t0 = time.time()
        lines2 = engine.prepare_page(image, (image.shape[1], image.shape[0]))
        second = time.time() - t0

    print(f"首行识别 {first:.2f}s（含引擎启动）／第二行 {second:.2f}s")
    print(f"块数 {len(lines)} vs {len(lines2)}")
    print("前 6 行：")
    for line in lines[:6]:
        print(f"  [{line.confidence:.3f}] {line.text}")
    print("末 3 行：")
    for line in lines[-3:]:
        print(f"  [{line.confidence:.3f}] {line.text}")


if __name__ == "__main__":
    main()
