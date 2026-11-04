"""OCR 全链路端到端：起真 sidecar，走 HTTP 把「上传 → 逐页准备 → 取文本」跑一遍。

验证的是装配层：`__main__` 有没有把内置引擎接上、`/api/settings/ocr` 报的是不是
内置引擎、overlay 取出来的正文里页眉页码有没有被剔掉、形近字有没有被修回来。
单测里这些都是假对象，只有这里跑的是真 PDF + 真 ONNX 引擎。

用法：
    .venv/Scripts/python.exe _build/n13_ocr_e2e.py [PDF 路径] [起始页] [页数]
"""

from __future__ import annotations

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
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PYTHON = ROOT / ".venv" / "Scripts" / "python.exe"
PDF = Path(sys.argv[1] if len(sys.argv) > 1 else r"D:\system\Downloads\《黄帝内经素问》校释 第二版 上册.pdf")
START = int(sys.argv[2]) if len(sys.argv) > 2 else 20
COUNT = int(sys.argv[3]) if len(sys.argv) > 3 else 8


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class Sidecar:
    def __init__(self, data_dir: Path, token: str, exe: Path | None = None):
        self.port = free_port()
        self.token = token
        self.data_dir = data_dir
        self.exe = exe
        self.base = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen | None = None

    def start(self) -> None:
        env = dict(os.environ)
        env["PYTHONUTF8"] = "1"
        command = [str(self.exe)] if self.exe else [str(PYTHON), "-m", "reader_service"]
        self.proc = subprocess.Popen(
            [
                *command,
                "--port", str(self.port),
                "--data-dir", str(self.data_dir),
                "--no-open", "--token", self.token,
                "--prepare-workers", "1", "--render-dpi", "200",
            ],
            cwd=str(self.exe.parent if self.exe else ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        deadline = time.time() + 60
        while time.time() < deadline:
            try:
                self.get("/api/health")
                return
            except (urllib.error.URLError, ConnectionError, OSError):
                time.sleep(0.3)
        raise SystemExit("sidecar 没起来")

    def stop(self) -> None:
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def request(self, path: str, *, method="GET", body: bytes | None = None,
                headers: dict | None = None, timeout=180):
        request = urllib.request.Request(self.base + path, data=body, method=method)
        request.add_header("X-Reader-Token", self.token)
        for key, value in (headers or {}).items():
            request.add_header(key, value)
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))

    def get(self, path: str, **kwargs):
        return self.request(path, **kwargs)


def extract_pages(source: Path, target: Path, start: int, count: int) -> None:
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(str(source))
    writer = PdfWriter()
    for index in range(start, min(start + count, len(reader.pages))):
        writer.add_page(reader.pages[index])
    with target.open("wb") as handle:
        writer.write(handle)


def main() -> None:
    if not PDF.is_file():
        raise SystemExit(f"PDF 不存在：{PDF}")
    data_dir = Path(tempfile.mkdtemp(prefix="ocr-e2e-"))
    # READER_E2E_EXE 指向冻结产物时，验的就是装机后的真实链路
    frozen = os.environ.get("READER_E2E_EXE", "").strip()
    sidecar = Sidecar(data_dir, "e2e-token", Path(frozen) if frozen else None)
    report = {"pdf": str(PDF), "exe": frozen or "python -m reader_service", "pages": [], "checks": {}}
    try:
        sidecar.start()
        print("sidecar 就绪：", sidecar.base)

        ocr_status = sidecar.get("/api/settings/ocr")
        print("OCR 状态：", json.dumps(ocr_status, ensure_ascii=False))
        report["ocr_status"] = ocr_status

        # 上传整本会触发全书后台准备（558 页），和这里的按页取样抢 worker。
        # 先抽出一小段做样本 PDF，让「上传即准备」跑完的就是我们要看的那几页。
        sample = data_dir / "sample.pdf"
        extract_pages(PDF, sample, START, COUNT)
        payload = sample.read_bytes()
        started = time.time()
        book = sidecar.request(
            "/api/books",
            method="POST",
            body=payload,
            # HTTP 头只能是 latin-1，中文文件名必须先 percent-encode；服务端会 unquote
            headers={
                "X-File-Name": urllib.parse.quote(f"素问样本-{START}-{START + COUNT - 1}.pdf"),
                "Content-Type": "application/pdf",
            },
            timeout=600,
        )
        revision = book["book"]["active_revision"]["id"]
        print(f"上传完成（{len(payload) / 1e6:.1f}MB，{time.time() - started:.1f}s）"
              f" revision={revision}")

        # 上传即排队全书准备（这里是 8 页样本），等它跑完再取文本
        deadline = time.time() + 600
        statuses = {}
        while time.time() < deadline:
            state = sidecar.get(f"/api/revisions/{revision}/preparation")
            statuses = {
                int(item["pdf_page_index"]): item["status"]
                for item in state.get("pages", [])
                if "pdf_page_index" in item
            }
            ready = sum(1 for value in statuses.values() if value == "READY")
            print(f"  准备中 {ready}/{len(statuses)}", end="\r", flush=True)
            if statuses and all(value in ("READY", "FAILED") for value in statuses.values()):
                break
            time.sleep(1.5)
        print()
        print("页面状态：", statuses)

        for offset in range(COUNT):
            t0 = time.time()
            overlay = sidecar.get(f"/api/revisions/{revision}/overlay?page={offset}")
            elapsed = time.time() - t0
            lines = overlay["page"].get("lines") or []
            texts = [line.get("text", "") for line in lines]
            report["pages"].append({
                "page": START + offset,
                "seconds": round(elapsed, 2),
                "line_count": len(lines),
                "texts": texts,
                "route": overlay["page"].get("route"),
                "engine": overlay["page"].get("engine_profile"),
            })
            print(f"p{START + offset}: {len(lines)} 行 / {elapsed:.1f}s / "
                  f"{overlay['page'].get('route')} / {overlay['page'].get('engine_profile')}")

        # 直接读库，确认落盘的就是过滤+校正之后的内容
        database = data_dir / "state.sqlite3"
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "SELECT pdf_page_index, text FROM ocr_lines "
            "WHERE book_source_revision_id=? ORDER BY pdf_page_index, line_ordinal",
            (revision,),
        ).fetchall()
        connection.close()
        all_text = "\n".join(row["text"] for row in rows)

        # 判定
        page_only_lines = [
            row for row in rows if row["text"].strip().isdigit() and len(row["text"].strip()) <= 4
        ]
        report["checks"]["engine_is_builtin"] = (
            ocr_status.get("backend") == "rapid-ocr-json" and ocr_status.get("available") is True
        )
        report["checks"]["no_page_number_lines"] = len(page_only_lines) == 0
        report["checks"]["page_number_lines"] = [row["text"] for row in page_only_lines]
        report["checks"]["has_body_text"] = len(all_text) > 2000
        report["checks"]["chars"] = len(all_text)
        # 校正生效的证据：正文里出现正确写法、不出现已知错形
        report["checks"]["fixed_forms"] = {
            word: (word in all_text) for word in ("疟疾", "贲门", "噎膈", "便溏", "曰")
        }
        report["checks"]["wrong_forms"] = {
            word: (word in all_text) for word in ("疤疾", "责门", "壹膈", "便唐")
        }
        report["checks"]["avg_seconds"] = round(
            sum(page["seconds"] for page in report["pages"]) / len(report["pages"]), 2
        )

        print("\n检查结果：")
        for key, value in report["checks"].items():
            print(f"  {key}: {value}")
        print("\n正文样本（前 600 字）：")
        print(all_text[:600])
    finally:
        sidecar.stop()
        out = ROOT / "_build" / "n13-ocr-e2e-result.json"
        out.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
        print("\n明细写入", out)
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
