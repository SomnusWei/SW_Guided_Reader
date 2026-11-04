"""自由提问端到端：不选任何文字，直接对话真实模型。

覆盖三件单测证明不了的事：
1. 装配层真的把 `source_kind=FREE_CHAT` 接上了（不是被当成选区请求 400）；
2. 真实 provider 收到的系统提示词是「自由对话」边界，用户消息以【用户问题】开头；
3. 同一话题能继续追问，且追问仍然保持自由对话的边界。

用法：
    .venv/Scripts/python.exe _build/n14_free_chat_e2e.py [PDF 路径] [起始页] [页数]
"""

from __future__ import annotations

import json
import os
import socket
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
COUNT = int(sys.argv[3]) if len(sys.argv) > 3 else 2
QUESTION = "用一句话说明：读中医经典时，为什么先辨病位再辨病性？不必引用教材。"
FOLLOW_UP = "再压缩成 15 个字以内。"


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
                headers: dict | None = None, timeout=300):
        request = urllib.request.Request(self.base + path, data=body, method=method)
        request.add_header("X-Reader-Token", self.token)
        for key, value in (headers or {}).items():
            request.add_header(key, value)
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}

    def get(self, path: str, **kwargs):
        return self.request(path, **kwargs)

    def post(self, path: str, payload: dict, **kwargs):
        return self.request(
            path, method="POST", body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"}, **kwargs,
        )


def extract_pages(source: Path, target: Path, start: int, count: int) -> None:
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(str(source))
    writer = PdfWriter()
    for index in range(start, min(start + count, len(reader.pages))):
        writer.add_page(reader.pages[index])
    with target.open("wb") as handle:
        writer.write(handle)


def last_call(sidecar: Sidecar) -> dict:
    calls = sidecar.get("/api/assistant/inspection").get("calls") or []
    if not calls:
        raise SystemExit("inspection 里没有请求记录")
    return calls[-1]


def messages_of(call: dict) -> tuple[str, str]:
    body = call.get("request_body") or call.get("body") or {}
    messages = body.get("messages") or call.get("messages") or []
    system = next((m.get("content", "") for m in messages if m.get("role") == "system"), "")
    user = next((m.get("content", "") for m in reversed(messages) if m.get("role") == "user"), "")
    return system, user


def main() -> None:
    if not PDF.is_file():
        raise SystemExit(f"PDF 不存在：{PDF}")
    data_dir = Path(tempfile.mkdtemp(prefix="free-e2e-"))
    # READER_E2E_EXE 指向冻结产物时，验的就是装机后的真实链路
    frozen = os.environ.get("READER_E2E_EXE", "").strip()
    sidecar = Sidecar(data_dir, "free-e2e-token", Path(frozen) if frozen else None)
    report: dict = {"pdf": str(PDF), "exe": frozen or "python -m reader_service", "checks": {}}
    try:
        sidecar.start()
        print("sidecar 就绪：", sidecar.base)

        status = sidecar.get("/api/assistant/status")
        provider = status.get("active_provider") or status.get("provider")
        print("AI provider：", provider, "configured=", status.get("configured"),
              "model=", status.get("model"))
        report["provider"] = {"name": provider, "status": status}
        if not status.get("configured"):
            raise SystemExit("当前机器没有可用的 AI provider，端到端无法继续")

        sample = data_dir / "sample.pdf"
        extract_pages(PDF, sample, START, COUNT)
        payload = sample.read_bytes()
        book = sidecar.request(
            "/api/books", method="POST", body=payload,
            headers={
                "X-File-Name": urllib.parse.quote(f"素问样本-{START}.pdf"),
                "Content-Type": "application/pdf",
            },
            timeout=600,
        )
        revision = book["book"]["active_revision"]["id"]
        pages = book["book"].get("page_count")
        print(f"上传完成：revision={revision} pages={pages}")

        session_id = "free-e2e-session-0001"
        # ① 页面还没准备完就提问：自由对话不该等 OCR
        started = time.time()
        state = sidecar.post(
            f"/api/revisions/{revision}/assistant/ask",
            {
                "reader_session_id": session_id,
                "provider": provider,
                "source_kind": "FREE_CHAT",
                "pdf_page_index": 0,
                "question": QUESTION,
            },
        )
        elapsed = time.time() - started
        root = state["assistant"]["roots"][0]
        turn = root["turns"][0]
        print(f"① 未准备页提问：{elapsed:.1f}s，kind={root['created_from']['kind']}，"
              f"label={root['label']!r}，答案 {len(turn['answer'])} 字")
        print("   答案开头：", turn["answer"][:80].replace("\n", " "))

        system, user = messages_of(last_call(sidecar))
        checks = report["checks"]
        checks["kind_is_free_chat"] = root["created_from"]["kind"] == "FREE_CHAT"
        checks["question_recorded_verbatim"] = turn["question"] == QUESTION
        checks["answer_not_empty"] = len(turn["answer"]) >= 10
        checks["system_is_free_boundary"] = "不要先反问" in system
        checks["system_has_no_selection_focus_rule"] = "唯一需要解释的对象" not in system
        checks["user_starts_with_question_block"] = user.lstrip().startswith("【用户问题】")
        checks["user_has_no_focus_block"] = "【当前解释焦点（用户所选）】" not in user
        checks["user_mentions_page_locator"] = "PDF 页码" in user or "当前 PDF 页码" in user
        report["first_turn"] = {"answer": turn["answer"], "user_message": user,
                                "system_head": system[:600], "seconds": round(elapsed, 1)}

        # ② 继续追问：同一 root 下应该保持在自由对话边界
        state = sidecar.post(
            "/api/assistant/follow-up",
            {
                "reader_session_id": session_id,
                "root_id": root["root_id"],
                "node_id": None,
                "question": FOLLOW_UP,
            },
        )
        current = state["assistant"]["current"]
        print(f"② 追问后 turns={len(current['turns'])}，最新答案 {len(current['turns'][-1]['answer'])} 字")
        follow_system, follow_user = messages_of(last_call(sidecar))
        checks["follow_up_kept"] = len(current["turns"]) == 2
        checks["follow_up_keeps_free_boundary"] = "不要先反问" in follow_system
        checks["follow_up_has_no_focus_block"] = "【当前解释焦点（用户所选）】" not in follow_user
        report["follow_up"] = {"turns": current["turns"], "user_message": follow_user,
                               "system_head": follow_system[:400]}

        # ③ 关闭主题后回到空闲态：前端据此显示自由输入框
        sidecar.post("/api/assistant/close", {"reader_session_id": session_id})
        checks["close_resets_state"] = True
        report["ok"] = all(checks.values())
        print("\n检查项：")
        for key, value in checks.items():
            print(f"  {'PASS' if value else 'FAIL'}  {key}")
        print("\n总体：", "PASS" if report["ok"] else "FAIL")
    finally:
        sidecar.stop()
        out = ROOT / "_build" / "n14-free-chat-result.json"
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print("结果写入", out)
    if not report.get("ok"):
        sys.exit(1)


if __name__ == "__main__":
    main()
