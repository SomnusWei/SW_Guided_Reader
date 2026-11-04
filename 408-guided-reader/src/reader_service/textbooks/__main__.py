"""CLI：建索引 / 查索引 / 看统计。装成 exe 后不会用到，但开发和排障全靠它。

    python -m reader_service.textbooks build  --root <语料根> --data-dir <目录> --scope slim
    python -m reader_service.textbooks search --index <sqlite 路径> --query "桂枝汤的组成"
    python -m reader_service.textbooks stats  --index <sqlite 路径>
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .retriever import Retriever
from .service import SCOPES, TextbookService
from .store import IndexStore


def _cmd_build(args) -> int:
    service = TextbookService(args.data_dir, root=args.root)
    started = time.time()
    last = {"done": -1}

    def progress(state) -> None:
        if state.done != last["done"] and (state.done % 20 == 0 or state.done == state.total):
            last["done"] = state.done
            print(f"  [{state.done}/{state.total}] {state.current} … {state.chunks} 段", flush=True)

    # build 是同步的，进度靠轮询 progress 对象
    import threading

    stop = threading.Event()

    def poll() -> None:
        while not stop.is_set():
            progress(service._progress)
            stop.wait(0.5)

    poller = threading.Thread(target=poll, daemon=True)
    if not args.quiet:
        poller.start()
    result = service.build(args.scope, incremental=not args.rebuild)
    stop.set()
    print(json.dumps({**result, "elapsed": round(time.time() - started, 1)}, ensure_ascii=False, indent=2))
    return 0 if result.get("state") == "done" else 1


def _cmd_search(args) -> int:
    store = IndexStore(Path(args.index))
    store.connect()
    try:
        retriever = Retriever(store)
        hits = retriever.search(args.query, top_k=args.top_k)
        if not hits:
            print(f"未命中：{args.query}")
            return 1
        for index, hit in enumerate(hits, start=1):
            print(f"[{index}] {hit.score:.3f}  《{hit.title}》 · {hit.heading}")
            print(f"    {hit.path}  char={hit.char_start}")
            print(f"    {hit.text[:160]}…")
            print(f"    命中词：{hit.matched_terms}")
        return 0
    finally:
        store.close()


def _cmd_stats(args) -> int:
    store = IndexStore(Path(args.index))
    try:
        print(json.dumps(store.stats(), ensure_ascii=False, indent=2))
    finally:
        store.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="reader_service.textbooks")
    sub = parser.add_subparsers(dest="command", required=True)

    build = sub.add_parser("build", help="建立/更新索引")
    build.add_argument("--root", required=True)
    build.add_argument("--data-dir", required=True)
    build.add_argument("--scope", choices=SCOPES, default="slim")
    build.add_argument("--rebuild", action="store_true", help="丢弃旧索引从头建")
    build.add_argument("--quiet", action="store_true")
    build.set_defaults(func=_cmd_build)

    search = sub.add_parser("search", help="检索")
    search.add_argument("--index", required=True)
    search.add_argument("--query", required=True)
    search.add_argument("--top-k", type=int, default=5)
    search.set_defaults(func=_cmd_search)

    stats = sub.add_parser("stats", help="索引统计")
    stats.add_argument("--index", required=True)
    stats.set_defaults(func=_cmd_stats)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
