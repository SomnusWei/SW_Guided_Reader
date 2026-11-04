#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""N0 语料普查（方案 §13.10）：只读扫描资料库，产出可核对的事实表。

用法：
    python _build/n0_corpus_survey.py [语料根目录]

默认语料根 = %USERPROFILE%/.workbuddy/skills/yixue-zonghe/中医教材
输出：_build/语料普查-2.1.md + _build/语料普查-2.1.json

刻意不做的事：不写任何文件到语料目录、不改 mtime、不做索引。
"""
from __future__ import annotations

import collections
import json
import os
import re
import sys
from pathlib import Path

CANDIDATE_ENCODINGS = ("utf-8", "gb18030")
TXT_SUFFIXES = {".txt"}
OTHER_SUFFIXES = {".pdf", ".epub", ".doc", ".docx", ".md"}


def detect_encoding(path: Path) -> str:
    data = path.read_bytes()
    if data.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    for enc in CANDIDATE_ENCODINGS:
        try:
            data.decode(enc)
            return enc
        except (UnicodeDecodeError, ValueError):
            continue
    return "gb18030"


def read_text(path: Path) -> tuple[str, str, int]:
    enc = detect_encoding(path)
    raw = path.read_bytes()
    try:
        text = raw.decode(enc)
        bad = 0
    except (UnicodeDecodeError, ValueError):
        text = raw.decode("gb18030", errors="replace")
        bad = text.count("\ufffd")
    return text, enc, bad


def survey(root: Path) -> dict:
    files = sorted(p for p in root.iterdir() if p.is_file())
    encs = collections.Counter()
    rows = []
    other = []
    total_chars = 0
    total_bytes = 0
    with_pianming = 0
    bad_files = []

    for path in files:
        suffix = path.suffix.lower()
        if suffix in OTHER_SUFFIXES and suffix not in TXT_SUFFIXES:
            other.append({"name": path.name, "suffix": suffix, "bytes": path.stat().st_size})
            continue
        if suffix not in TXT_SUFFIXES:
            other.append({"name": path.name, "suffix": suffix or "(无扩展名)", "bytes": path.stat().st_size})
            continue

        text, enc, bad = read_text(path)
        encs[enc] += 1
        chars = len(text)
        total_chars += chars
        total_bytes += path.stat().st_size
        pian = text.count("<篇名>")
        mulu = text.count("<目录>")
        if pian:
            with_pianming += 1
        line_count = text.count("\n") + 1
        http_lines = sum(1 for line in text.splitlines() if line.strip().lower().startswith("http"))
        row = {
            "name": path.name,
            "bytes": path.stat().st_size,
            "encoding": enc,
            "chars": chars,
            "lines": line_count,
            "pianming": pian,
            "mulu": mulu,
            "http_lines": http_lines,
            "bad_bytes": bad,
            # 500 字段长 / 60 重叠 → 每段净增 440 字
            "est_chunks": max(1, round(chars / 440)) if chars else 0,
        }
        rows.append(row)
        if bad or chars < 500:
            bad_files.append({"name": path.name, "chars": chars, "bad_bytes": bad})

    rows.sort(key=lambda r: (-r["chars"], r["name"]))
    return {
        "root": str(root),
        "txt_files": len(rows),
        "other_files": len(other),
        "encodings": dict(encs),
        "total_chars": total_chars,
        "total_bytes": total_bytes,
        "files_with_pianming": with_pianming,
        "est_chunks": sum(r["est_chunks"] for r in rows),
        "rows": rows,
        "other": sorted(other, key=lambda r: -r["bytes"]),
        "suspect": bad_files,
    }


def category_of(name: str) -> str:
    """粗分类，仅用于普查报告与"精简档"白名单设计。"""
    stem = re.sub(r"^\d+[\.\-_]", "", name.rsplit(".", 1)[0])
    rules = [
        ("辞典", ("辞典", "词典", "大辞典")),
        ("经典", ("黄帝内经", "素问", "灵枢", "伤寒论", "金匮", "难经", "神农本草经", "温病", "脉经")),
        ("本草", ("本草", "药性", "药材", "神农", "食", "救荒")),
        ("方书", ("方", "汤液", "医方", "处方")),
        ("针灸", ("针灸", "针经", "灸", "穴", "经络", "针法")),
        ("诊法", ("脉", "诊", "望", "舌")),
        ("医案", ("医案", "医话", "经验", "临证", "医论", "笔录")),
        ("妇科儿科", ("妇", "女科", "产", "儿科", "幼", "痘", "疹")),
        ("外科五官", ("外科", "疮", "疡", "目", "喉", "口齿", "伤科")),
    ]
    for label, keys in rules:
        if any(key in stem for key in keys):
            return label
    return "其他"


def main() -> int:
    default_root = Path(os.path.expanduser("~")) / ".workbuddy" / "skills" / "yixue-zonghe" / "中医教材"
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else default_root
    if not root.is_dir():
        print(f"语料目录不存在：{root}")
        return 2

    data = survey(root)
    data["categories"] = dict(collections.Counter(category_of(r["name"]) for r in data["rows"]))

    out_dir = Path(__file__).resolve().parent
    (out_dir / "语料普查-2.1.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    cats = collections.defaultdict(lambda: {"files": 0, "chars": 0})
    for row in data["rows"]:
        cat = category_of(row["name"])
        cats[cat]["files"] += 1
        cats[cat]["chars"] += row["chars"]

    lines = [
        "# 语料普查 2.1（N0 实测）",
        "",
        f"- 语料根：`{data['root']}`",
        f"- txt 文件：**{data['txt_files']}** 个；非 txt：{data['other_files']} 个",
        f"- 总字节：{data['total_bytes'] / 1024 / 1024:.1f} MB；总字符：**{data['total_chars']:,}**",
        f"- 估算片段数（500 字 / 60 重叠）：**{data['est_chunks']:,}**",
        f"- 含 `<篇名>` 的文件：{data['files_with_pianming']} / {data['txt_files']}"
        f"（覆盖率 {data['files_with_pianming'] / max(1, data['txt_files']) * 100:.0f}%）",
        f"- 编码分布：{data['encodings']}",
        "",
        "## 类目分布（按书名关键词粗分）",
        "",
        "| 类目 | 文件数 | 字符数 |",
        "|---|---|---|",
    ]
    for cat, stat in sorted(cats.items(), key=lambda kv: -kv[1]["chars"]):
        lines.append(f"| {cat} | {stat['files']} | {stat['chars']:,} |")

    lines += ["", "## 非 txt 文件（2.1 不索引）", "", "| 文件 | 大小 |", "|---|---|"]
    for item in data["other"][:30]:
        lines.append(f"| {item['name']} | {item['bytes'] / 1024 / 1024:.1f} MB |")

    lines += ["", "## 可疑文件（解码有坏字节或字符数 < 500）", "", "| 文件 | 字符 | 坏字节 |", "|---|---|---|"]
    for item in data["suspect"][:30]:
        lines.append(f"| {item['name']} | {item['chars']} | {item['bad_bytes']} |")

    lines += ["", "## 最大的 15 个文件", "", "| 文件 | 字符 | 篇名数 | 估算片段 |", "|---|---|---|---|"]
    for row in data["rows"][:15]:
        lines.append(
            f"| {row['name']} | {row['chars']:,} | {row['pianming']} | {row['est_chunks']:,} |"
        )

    (out_dir / "语料普查-2.1.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines[:18]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
