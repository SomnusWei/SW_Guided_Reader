"""从「OCR 输出 vs PDF 文字层」的对齐里挖出真实的形近字替换对。

为什么不用手编混淆表
--------------------
手编只能覆盖「我以为 OCR 会错的字」，但真实错误分布跟直觉差得很远——实测
就出现过「腠→滕」（竖排偏旁误认）这类只有对齐才看得见的对。这里用 40 张
有文字层标准答案的页面做字符级对齐，让数据告诉我们该修哪些字。

输出是**字级**对（错字 → 正字）加出现次数，随后人工挑选、组成词级混淆表。
"""

from __future__ import annotations

import difflib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from reader_service.foundation.rapid_ocr import (  # noqa: E402
    RapidOcrClient,
    RapidOcrConfig,
    RapidOcrEngine,
)

PAGES = Path(r"E:\ocr-ab\pages")
OUT = Path(r"E:\ocr-ab\huangdi\char_pairs.json")

CJK = lambda ch: "\u4e00" <= ch <= "\u9fff"


def load_gt(path: Path) -> str:
    return "".join(path.read_text(encoding="utf-8").split())


def ocr_text(engine, image_path: Path) -> str:
    import pypdfium2 as pdfium  # 占位，实际用 PIL 读图

    from PIL import Image

    import numpy as np

    with Image.open(image_path) as handle:
        array = np.array(handle.convert("RGB"))
    bgr = array[:, :, ::-1].copy()  # encode_png 期望 BGR
    lines = engine.prepare_page(bgr, (bgr.shape[1], bgr.shape[0]))
    return "".join(line.text.replace(" ", "") for line in lines)


def collect():
    ocr = RapidOcrClient(RapidOcrConfig.from_environment())
    engine = RapidOcrEngine(ocr)
    pairs: Counter[tuple[str, str]] = Counter()
    contexts: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    per_page = {}

    for gt_path in sorted(PAGES.glob("p*.gt.txt")):
        stem = gt_path.name.split(".")[0]
        image = PAGES / f"{stem}.png"
        if not image.exists():
            continue
        gt = load_gt(gt_path)
        got = ocr_text(engine, image)
        matcher = difflib.SequenceMatcher(None, gt, got, autojunk=False)
        found = 0
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag != "replace":
                continue
            if (i2 - i1) != (j2 - j1) or (i2 - i1) > 2:
                continue
            for offset in range(i2 - i1):
                right = gt[i1 + offset]
                wrong = got[j1 + offset]
                if right == wrong or not (CJK(right) and CJK(wrong)):
                    continue
                pairs[(wrong, right)] += 1
                window = gt[max(0, i1 - 1): min(len(gt), i2 + 1)]
                contexts[(wrong, right)][window] += 1
                found += 1
        per_page[stem] = {"gt_chars": len(gt), "ocr_chars": len(got), "pairs": found}
        print(f"{stem}: gt={len(gt)} ocr={len(got)} 字对={found}")
    ocr.close()
    return pairs, contexts, per_page


def main() -> None:
    pairs, contexts, per_page = collect()
    print(f"\n共 {len(pairs)} 种字对，{sum(pairs.values())} 次")
    print(f"{'错字':<4}{'正字':<4}{'次数':>4}   典型上下文（正确写法）")
    for (wrong, right), count in pairs.most_common(60):
        samples = "、".join(word for word, _ in contexts[(wrong, right)].most_common(3))
        print(f"{wrong:<4}{right:<4}{count:>4}   {samples}")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "pairs": [
            {
                "wrong": wrong,
                "right": right,
                "count": count,
                "contexts": dict(contexts[(wrong, right)].most_common(8)),
            }
            for (wrong, right), count in pairs.most_common()
        ],
        "pages": per_page,
    }
    OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\n明细写入 {OUT}")


if __name__ == "__main__":
    main()
