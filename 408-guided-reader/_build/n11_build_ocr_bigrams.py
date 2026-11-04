"""统计「含混淆字的二字组合」在教材语料里的出现次数，生成随包 json。

只统计目标字（混淆表里出现过的字，约 50 个）所在的 bigram：全量 1.2 亿个
二字组合里 99% 与校正无关，全收下来 json 会到几十兆。用正则跳到命中位置，
既省时间也省体积。

用法：
    python _build/n11_build_ocr_bigrams.py [教材索引路径]
"""

from __future__ import annotations

import json
import re
import sqlite3
import sys
import time
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "src"))

from reader_service.foundation.ocr_correction import (  # noqa: E402
    CONFUSIONS,
    normalize_bigram,
)

DEFAULT_INDEX = Path(r"D:\LearningTools\Reader\library\index-cc22a475.sqlite3")
OUT = REPO / "src" / "reader_service" / "foundation" / "data" / "ocr_bigrams.json"


def target_chars() -> set[str]:
    chars: set[str] = set()
    for pair in CONFUSIONS:
        chars.add(pair.wrong)
        chars.add(pair.right)
    return chars


def build(index_path: Path, keep_min: int = 1) -> dict:
    chars = target_chars()
    pattern = re.compile("[" + "".join(sorted(chars)) + "]")
    counts: Counter[str] = Counter()
    chunks = total_chars = 0

    connection = sqlite3.connect(f"file:{index_path}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    try:
        cursor = connection.execute("SELECT text FROM chunks")
        started = time.time()
        for row in cursor:
            text = row["text"]
            chunks += 1
            total_chars += len(text)
            for match in pattern.finditer(text):
                position = match.start()
                if position:
                    counts[normalize_bigram(text[position - 1] + text[position])] += 1
                if position + 1 < len(text):
                    counts[normalize_bigram(text[position] + text[position + 1])] += 1
            if chunks % 10000 == 0:
                print(f"  {chunks} 段 / {total_chars / 1e6:.0f}M 字 / "
                      f"{len(counts)} 条 累计 {time.time() - started:.0f}s")
    finally:
        connection.close()

    kept = {key: value for key, value in counts.items() if value >= keep_min}
    return {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "source": str(index_path),
        "chunks": chunks,
        "chars": total_chars,
        "target_chars": "".join(sorted(chars)),
        "kept_min": keep_min,
        "bigrams": dict(sorted(kept.items(), key=lambda item: -item[1])),
    }


def main() -> None:
    index_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_INDEX
    if not index_path.is_file():
        raise SystemExit(f"教材索引不存在：{index_path}")
    payload = build(index_path)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    size = OUT.stat().st_size
    print(f"\n{len(payload['bigrams'])} 条 bigram，{size / 1024:.0f} KB -> {OUT}")
    print("样本：")
    for key, value in list(payload["bigrams"].items())[:15]:
        print(f"  {key} = {value}")


if __name__ == "__main__":
    main()
