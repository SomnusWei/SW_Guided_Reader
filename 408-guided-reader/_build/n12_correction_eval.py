"""校正层验证：同一批有标准答案的页面，校前/校后各算一次字符错误率。

判定标准是双向的：
- CER 必须下降（说明修对了）
- 每一次替换都要能列出「原字→新字 + 证据分数」，逐条人工核对有没有误改
只要出现一条把对的改错，就说明对应那对混淆字门槛太低。
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service.foundation.ocr_correction import (  # noqa: E402
    BigramTable,
    CorrectionConfig,
    OcrCorrector,
)
from reader_service.foundation.rapid_ocr import (  # noqa: E402
    RapidOcrClient,
    RapidOcrConfig,
    RapidOcrEngine,
)

PAGES = Path(r"E:\ocr-ab\pages")


def edit_distance(left: str, right: str) -> int:
    if left == right:
        return 0
    previous = list(range(len(right) + 1))
    for i, lch in enumerate(left, 1):
        current = [i]
        for j, rch in enumerate(right, 1):
            current.append(min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (lch != rch),
            ))
        previous = current
    return previous[-1]


def ocr_text(engine, image_path: Path) -> str:
    import numpy as np
    from PIL import Image

    with Image.open(image_path) as handle:
        array = np.array(handle.convert("RGB"))
    bgr = array[:, :, ::-1].copy()
    lines = engine.prepare_page(bgr, (bgr.shape[1], bgr.shape[0]))
    return "".join(line.text.replace(" ", "") for line in lines)


def main() -> None:
    table = BigramTable.load()
    print(f"bigram 表：{len(table)} 条")
    corrector = OcrCorrector(table, CorrectionConfig())
    print(f"校正启用：{corrector.enabled}")

    ocr = RapidOcrClient(RapidOcrConfig.from_environment())
    engine = RapidOcrEngine(ocr)

    total_chars = before_err = after_err = 0
    all_fixes = []
    rows = []
    for gt_path in sorted(PAGES.glob("p*.gt.txt")):
        stem = gt_path.name.split(".")[0]
        image = PAGES / f"{stem}.png"
        if not image.exists():
            continue
        gt = "".join(gt_path.read_text(encoding="utf-8").split())
        raw = ocr_text(engine, image)
        fixed, fixes = corrector.correct(raw)
        total_chars += len(gt)
        e0 = edit_distance(gt, raw)
        e1 = edit_distance(gt, fixed)
        before_err += e0
        after_err += e1
        rows.append((stem, len(gt), e0, e1, len(fixes)))
        for fix in fixes:
            all_fixes.append((stem, fix, raw[max(0, fix.index - 6):fix.index + 7]))
        print(f"{stem}: 错 {e0} -> {e1}，改 {len(fixes)} 处")
    ocr.close()

    print(f"\n字符准确率：{1 - before_err / total_chars:.4%} -> "
          f"{1 - after_err / total_chars:.4%}（{total_chars} 字）")
    improved = sum(1 for row in rows if row[3] < row[2])
    worsened = sum(1 for row in rows if row[3] > row[2])
    print(f"变好的页 {improved}，变坏的页 {worsened}")

    print(f"\n全部 {len(all_fixes)} 处替换：")
    for stem, fix, context in all_fixes:
        print(f"  {stem} #{fix.index} {fix.wrong}->{fix.right} "
              f"证据{fix.evidence} 基线{fix.baseline}  …{context}…")


if __name__ == "__main__":
    main()
