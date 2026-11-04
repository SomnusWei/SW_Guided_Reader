"""RapidOCR-json 协议探测：确认 base64 入参、exit 行为、错误码语义。

内置引擎要用管道而不是临时文件，先得确认引擎认 `image_base64`。
顺便把「空图 / 不存在路径 / 正常图」三种回包都记下来，供实现里的分支对齐。
"""

from __future__ import annotations

import base64
import json
import queue
import subprocess
import threading
import time
from pathlib import Path

EXE = Path(r"E:\ocr-ab\engines\rapid\RapidOCR-json_v0.2.0\RapidOCR-json.exe")
MODELS = EXE.parent / "models"


class Probe:
    def __init__(self) -> None:
        self.lines: queue.Queue[str] = queue.Queue()
        self.proc = subprocess.Popen(
            [
                str(EXE),
                "--models", str(MODELS),
                "--det", "ch_PP-OCRv4_det_infer.onnx",
                "--cls", "ch_ppocr_mobile_v2.0_cls_infer.onnx",
                "--rec", "rec_ch_PP-OCRv4_infer.onnx",
                "--keys", "ppocr_keys_v1.txt",
            ],
            cwd=str(EXE.parent),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        threading.Thread(target=self._pump, daemon=True).start()
        self._quiet(2.0)

    def _pump(self) -> None:
        assert self.proc.stdout
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put("")

    def _quiet(self, seconds: float) -> None:
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                line = self.lines.get(timeout=0.2)
            except queue.Empty:
                continue
            if line == "":
                raise SystemExit("引擎退出")
            print("  init:", line.strip()[:100])

    def ask(self, payload: dict, timeout: float = 180) -> dict | str:
        assert self.proc.stdin
        self.proc.stdin.write(json.dumps(payload, ensure_ascii=True) + "\n")
        self.proc.stdin.flush()
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                line = self.lines.get(timeout=max(0.1, deadline - time.time()))
            except queue.Empty:
                return "<timeout>"
            if line == "":
                return "<engine exited>"
            text = line.strip().lstrip("\x1b").strip()
            if not text.startswith("{"):
                print("  log:", text[:120])
                continue
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                print("  bad json:", text[:120])
        return "<timeout>"


def main() -> None:
    probe = Probe()
    print("== 1. image_path ==")
    page = Path(r"E:\ocr-ab\pages\p001.png")
    if not page.exists():
        candidates = sorted(Path(r"E:\ocr-ab\pages").glob("*.png"))
        page = candidates[0] if candidates else None
    print("  用图:", page)
    res = probe.ask({"image_path": str(page)})
    _summarize(res)

    print("== 2. image_base64 ==")
    b64 = base64.b64encode(page.read_bytes()).decode("ascii")
    res = probe.ask({"image_base64": b64})
    _summarize(res)

    print("== 3. 不存在路径 ==")
    print("  ->", probe.ask({"image_path": "Z:/nope/none.png"}))

    print("== 4. 空图 base64 ==")
    print("  ->", probe.ask({"image_base64": ""}))

    print("== 5. 引擎是否还活着 ==")
    res = probe.ask({"image_base64": b64})
    _summarize(res)

    try:
        probe.proc.stdin.close()
        probe.proc.wait(timeout=5)
    except Exception:
        probe.proc.kill()


def _summarize(res) -> None:
    if not isinstance(res, dict):
        print("  ->", res)
        return
    data = res.get("data") or []
    print(f"  code={res.get('code')} blocks={len(data)} "
          f"keys={sorted(res.keys())}")
    for item in data[:3]:
        print("   ", item.get("score"), item.get("text")[:40],
              item.get("box"))


if __name__ == "__main__":
    main()
