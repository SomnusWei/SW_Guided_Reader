#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""N2 golden set：30 问 top-3 命中率（方案 §13.10 N2 验收：≥ 80%）。

判定口径刻意宽松但可证伪：top-3 片段的正文里出现"期望关键词"之一即算命中。
关键词都取原文里必然出现的实词（药名/穴名/条文首句），不是同义改写。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from reader_service.textbooks.retriever import Retriever  # noqa: E402
from reader_service.textbooks.store import IndexStore  # noqa: E402

GOLDEN = [
    ("桂枝汤的组成", ["桂枝", "芍药", "大枣"]),
    ("麻黄汤的组成", ["麻黄", "杏仁", "桂枝"]),
    ("小柴胡汤的组成", ["柴胡", "黄芩", "半夏"]),
    ("四君子汤的组成", ["人参", "白术", "茯苓"]),
    ("六味地黄丸的组成", ["熟地黄", "山药", "山茱萸"]),
    ("补中益气汤的组成", ["黄芪", "升麻", "柴胡"]),
    ("足三里穴的定位", ["足三里", "犊鼻", "膝下"]),
    ("合谷穴的定位", ["合谷", "虎口", "手背"]),
    ("内关穴的定位", ["内关", "腕横纹", "掌长肌腱"]),
    ("关元穴的定位", ["关元", "脐下三寸"]),
    ("太阳病的提纲", ["太阳之为病", "头项强痛", "脉浮"]),
    ("阳明病的提纲", ["阳明之为病", "胃家实"]),
    ("少阳病的提纲", ["少阳之为病", "口苦", "咽干"]),
    ("太阴病的提纲", ["太阴之为病", "腹满", "自利益甚"]),
    ("少阴病的提纲", ["少阴之为病", "脉微细", "但欲寐"]),
    ("厥阴病的提纲", ["厥阴之为病", "消渴", "气上撞心"]),
    ("十八反的内容", ["十八反", "相反", "甘草反"]),
    ("妊娠用药禁忌", ["妊娠", "禁忌", "半夏"]),
    ("肝气郁结的病机", ["肝气郁结", "疏肝", "条达"]),
    ("脾肾阳虚的表现", ["脾肾阳虚", "五更泻", "温补脾肾"]),
    ("气虚证的临床表现", ["气虚", "少气懒言", "自汗"]),
    ("血瘀证的表现", ["血瘀", "瘀血", "舌质紫"]),
    ("麻黄汤的主治", ["麻黄汤", "外感风寒", "无汗而喘"]),
    ("白虎汤的主治", ["白虎汤", "壮热", "大汗"]),
    ("温病卫分证的表现", ["卫分", "微恶风寒", "发热"]),
    ("三焦辨证的内容", ["三焦", "上焦", "中焦"]),
    ("针刺得气的表现", ["得气", "针感", "酸麻重胀"]),
    ("八纲辨证的内容", ["八纲", "阴阳", "表里"]),
    ("活血化瘀法的应用", ["活血化瘀", "瘀血", "桃仁"]),
    ("中药的四气五味", ["四气", "五味", "寒热温凉"]),
]


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: python _build/n2_golden.py <index.sqlite3> [top_k]")
        return 2
    top_k = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    store = IndexStore(Path(sys.argv[1]))
    store.connect()
    retriever = Retriever(store)
    hits_count = 0
    rows = []
    for question, keywords in GOLDEN:
        hits = retriever.search(question, top_k=top_k)
        corpus = "\n".join(hit.text for hit in hits)
        matched = [keyword for keyword in keywords if keyword in corpus]
        ok = bool(matched)
        hits_count += 1 if ok else 0
        rows.append({
            "question": question,
            "ok": ok,
            "matched": matched,
            "top": [f"{hit.title}|{hit.heading[:20]}|{hit.score:.2f}" for hit in hits[:top_k]],
        })
        print(("  OK " if ok else "MISS ") + question + ("" if ok else "  关键词：" + "/".join(keywords)))
        if not ok:
            for hit in hits:
                print(f"        {hit.score:.3f} 《{hit.title}》 {hit.heading[:24]} | {hit.text[:50]}")
    rate = hits_count / len(GOLDEN) * 100
    print(f"\ntop-{top_k} 命中率：{hits_count}/{len(GOLDEN)} = {rate:.1f}%")
    out = Path(__file__).resolve().parent / "n2-golden-result.json"
    out.write_text(json.dumps({"rate": rate, "rows": rows}, ensure_ascii=False, indent=2), encoding="utf-8")
    store.close()
    return 0 if rate >= 80 else 1


if __name__ == "__main__":
    raise SystemExit(main())
