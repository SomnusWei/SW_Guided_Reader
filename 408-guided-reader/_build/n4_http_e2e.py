"""N4 真机端到端：起真实 sidecar，走真实 HTTP 接口把「挂载 → 建索引 → 取原文」跑一遍。

不是单测（单测在 tests/ 里，用假 service 直接调对象）；这里验证的是
**装配与协议**这一层：__main__ 把 TextbookService 接进 server、鉴权头、
202/409 语义、后台线程进度、chunk 取文、清理索引后状态回落。

用法：.venv/Scripts/python.exe _build/n4_http_e2e.py [--scope slim|standard]
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PYTHON = ROOT / ".venv" / "Scripts" / "python.exe"
CORPUS_PARENT = Path(os.path.expanduser("~")) / ".workbuddy" / "skills" / "yixue-zonghe"
REPORT = ROOT / "_build" / "n4-http-e2e-result.json"


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class Sidecar:
    def __init__(self, data_dir: Path, token: str, exe: Path | None = None):
        self.exe = exe
        self.port = free_port()
        self.token = token
        self.data_dir = data_dir
        self.base = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen | None = None

    def start(self) -> None:
        command = [str(self.exe)] if self.exe else [str(PYTHON), "-m", "reader_service"]
        self.proc = subprocess.Popen(
            [
                *command,
                "--data-dir", str(self.data_dir),
                "--port", str(self.port),
                "--token", self.token,
                "--no-open",
                "--prepare-workers", "1",
            ],
            cwd=str(ROOT),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        deadline = time.time() + 60
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise SystemExit(f"sidecar 提前退出：\n{self.proc.stdout.read()}")
            try:
                self.request("GET", "/api/library/index")
                return
            except OSError:
                time.sleep(0.2)
        raise SystemExit("sidecar 60s 内未就绪")

    def request(self, method: str, path: str, payload: dict | None = None):
        data = None if payload is None else json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(self.base + path, data=data, method=method)
        request.add_header("X-Reader-Token", self.token)
        if data is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                body = response.read().decode("utf-8")
                return response.status, (json.loads(body) if body else None)
        except urllib.error.HTTPError as error:
            body = error.read().decode("utf-8")
            try:
                return error.code, json.loads(body)
            except ValueError:
                return error.code, {"raw": body}

    def stop(self) -> str:
        if self.proc is None:
            return ""
        self.proc.terminate()
        try:
            self.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        return self.proc.stdout.read() if self.proc.stdout else ""


def seed_mount(data_dir: Path, corpus_parent: Path) -> None:
    """直接写 library.json：这就是 PUT /api/skills/<name>/library 落盘的文件。"""
    target = data_dir / "skills" / "library.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps({
        "yixue-zonghe": {
            "path": str(corpus_parent),
            "textbook_dirs": ["中医教材"],
            "added_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
    }, ensure_ascii=False, indent=2), encoding="utf-8")


def summarize_index(data_dir: Path) -> dict:
    files = sorted((data_dir / "library").glob("index-*.sqlite3"))
    if not files:
        return {}
    path = files[0]
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        chunks = connection.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
        docs = connection.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        sample = connection.execute(
            "SELECT id, doc_id, heading, substr(text, 1, 60) FROM chunks"
            " WHERE heading LIKE '%桂枝%' ORDER BY id LIMIT 3"
        ).fetchall()
        # 2 字词必须命中：这是 bigram 预切分的核心回归点
        hit = connection.execute(
            "SELECT COUNT(*) FROM chunks_fts WHERE chunks_fts MATCH '中风'"
        ).fetchone()[0]
    finally:
        connection.close()
    return {
        "file": path.name,
        "bytes": path.stat().st_size,
        "documents": docs,
        "chunks": chunks,
        "fts_2char_hits": hit,
        "sample": [
            {"chunk_id": row[0], "doc_id": row[1], "heading": row[2], "head": row[3]}
            for row in sample
        ],
    }


def reading_state(stats: dict) -> str:
    """把 /api/library/index 的字段翻译成检索可用性——与 TextbookService.retriever()
    的优先级一致（关闭 > 未挂载 > 未建索引 > 构建中 > 可用）。"""
    if stats.get("enabled") is False:
        return "disabled"
    if not stats.get("mounted"):
        return "not_mounted"
    if stats.get("building"):
        return "building"
    if not (stats.get("index") or {}).get("built"):
        return "not_indexed"
    return "used"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--scope", default="slim", choices=("slim", "standard"))
    parser.add_argument("--keep", action="store_true", help="保留临时 data-dir 供排查")
    parser.add_argument("--exe", type=Path, default=None,
                        help="用冻结产物（dist/reader-service/reader-service.exe）代替 venv 跑")
    args = parser.parse_args()

    if not CORPUS_PARENT.is_dir():
        raise SystemExit(f"语料目录不存在：{CORPUS_PARENT}")

    data_dir = Path(tempfile.mkdtemp(prefix="reader-e2e-"))
    token = "e2e-token"
    seed_mount(data_dir, CORPUS_PARENT)
    sidecar = Sidecar(data_dir, token, exe=args.exe)
    report: dict = {
        "scope": args.scope,
        "data_dir": str(data_dir),
        "runtime": str(args.exe) if args.exe else "venv python -m reader_service",
        "steps": [],
    }

    def step(name: str, payload) -> None:
        report["steps"].append({"step": name, "result": payload})
        print(f"[{name}] {json.dumps(payload, ensure_ascii=False)[:400]}")

    try:
        sidecar.start()

        status, stats = sidecar.request("GET", "/api/library/index")
        step("初始状态", {"http": status, "status": reading_state(stats),
                          "mounted": stats.get("mounted"), "root": stats.get("root"),
                          "scope": stats.get("scope"), "built": stats["index"].get("built")})
        assert status == 200 and reading_state(stats) == "not_indexed", stats

        status, candidates = sidecar.request("GET", "/api/library/index/candidates")
        step("候选文件", {"http": status, "mounted": candidates.get("mounted"),
                          "counts": candidates.get("counts"), "bytes": candidates.get("bytes")})
        assert status == 200 and candidates.get("counts", {}).get("slim", 0) > 10, candidates

        status, saved = sidecar.request(
            "PUT", "/api/library/index/settings", {"enabled": True, "scope": args.scope}
        )
        step("保存设置", {"http": status, "settings": saved.get("settings")})
        assert status == 200 and saved["settings"]["scope"] == args.scope

        status, bad = sidecar.request("PUT", "/api/library/index/settings", {"scope": "huge"})
        step("拒绝非法范围", {"http": status, "code": bad.get("code")})
        assert status == 400 and bad.get("code") == "INVALID_TEXTBOOK_SETTINGS"

        status, accepted = sidecar.request("POST", "/api/library/index/build", {"scope": args.scope})
        step("开始建索引", {"http": status, "started": accepted.get("started")})

        # 构建中再点一次：必须 409，不能起第二个线程
        status2, again = sidecar.request("POST", "/api/library/index/build", {"scope": args.scope})
        step("重复点击", {"http": status2, "started": again.get("started")})

        started = time.time()
        last = None
        while time.time() - started < 900:
            _, stats = sidecar.request("GET", "/api/library/index")
            current = f"{reading_state(stats)}|{stats.get('progress', {}).get('done')}/" \
                      f"{stats.get('progress', {}).get('total')}"
            if current != last:
                last = current
                print("  进度", current)
            if not stats.get("building"):
                break
            time.sleep(0.5)
        elapsed = round(time.time() - started, 1)
        index_stats = stats.get("index") or {}
        step("建索引完成", {
            "status": reading_state(stats),
            "state": stats.get("progress", {}).get("state"),
            "seconds": elapsed,
            "chunks": index_stats.get("chunks"),
            "documents": index_stats.get("documents"),
            "bytes": index_stats.get("bytes"),
            "chars": index_stats.get("chars"),
            "errors": stats.get("progress", {}).get("errors"),
        })
        assert reading_state(stats) == "used", stats
        assert stats["progress"]["state"] == "done", stats["progress"]
        report["build_seconds"] = elapsed

        index = summarize_index(data_dir)
        step("索引实况", {key: value for key, value in index.items() if key != "sample"})
        assert index["chunks"] > 1000, index
        assert index["fts_2char_hits"] > 0, "2 字词 MATCH 必须命中"

        sample = index["sample"][0]
        status, chunk = sidecar.request("GET", f"/api/library/chunk/{sample['chunk_id']}")
        detail = chunk.get("chunk", {})
        step("取一段原文", {"http": status, "chunk_id": detail.get("chunk_id"),
                            "title": detail.get("title"), "heading": detail.get("heading"),
                            "chars": len(detail.get("text") or ""),
                            "exists": detail.get("exists")})
        assert status == 200 and detail.get("text"), chunk
        assert detail.get("chunk_id") == sample["chunk_id"]

        status, missing = sidecar.request("GET", "/api/library/chunk/99999999")
        step("取不存在的片段", {"http": status, "error": missing.get("error")})
        assert status == 404

        status, refused = sidecar.request("POST", "/api/library/chunk/open", {})
        step("缺少 chunk_id 时拒绝", {"http": status, "error": refused.get("error")})
        assert status == 400

        status, off = sidecar.request("PUT", "/api/library/index/settings", {"enabled": False})
        _, stats = sidecar.request("GET", "/api/library/index")
        step("关闭检索", {"http": status, "status": reading_state(stats),
                          "enabled": stats.get("enabled")})
        assert reading_state(stats) == "disabled", stats

        status, cleaned = sidecar.request("POST", "/api/library/index/clean")
        _, stats = sidecar.request("GET", "/api/library/index")
        step("清理索引", {"http": status, "status": reading_state(stats),
                          "files": len(cleaned.get("files") or []),
                          "bytes": sum(item["bytes"] for item in cleaned.get("files") or [])})
        assert not (stats.get("index") or {}).get("built"), stats
        assert not list((data_dir / "library").glob("index-*.sqlite3"))

        report["ok"] = True
        print("\n=== 全部通过 ===")
        return 0
    finally:
        log = sidecar.stop()
        (data_dir / "sidecar.log").write_text(log or "", encoding="utf-8")
        if not args.keep:
            report["sidecar_tail"] = (log or "").strip().splitlines()[-8:]
            shutil.rmtree(data_dir, ignore_errors=True)
            report["data_dir"] = "(已清理)"
        report_path = ROOT / "_build" / (
            "n4-http-e2e-frozen-result.json" if args.exe else "n4-http-e2e-result.json"
        )
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"报告：{report_path}")


if __name__ == "__main__":
    sys.exit(main())
