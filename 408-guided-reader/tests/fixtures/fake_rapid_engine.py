"""测试用的假 RapidOCR-json 引擎。

真引擎是 16MB 的 ONNX 可执行文件，不能进测试依赖。这个脚本复刻它的可观察
行为：启动打两行提示、逐行读 stdin、按 ``image_base64`` 回 JSON。行为开关
由第一个命令行参数决定，方便测超时、崩溃恢复、协议错误这些分支。

真实引擎的行为记录见 _build/n7_rapid_probe.py。
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
import time
from pathlib import Path

MODE = sys.argv[1] if len(sys.argv) > 1 else "normal"
# crash_once 用「标记文件」判断是不是第一次启动：只用进程内计数的话，
# 重启后的新进程会再次算作第一次，测不出恢复能力。
MARKER = Path(sys.argv[2]) if len(sys.argv) > 2 else None

BLOCKS = [
    {
        "text": "第五章 保险市场引论",
        "box": [[10, 20], [300, 20], [300, 40], [10, 40]],
        "score": 0.97,
    },
    {
        "text": "5.1 风险与保险",
        "box": [[10, 60], [200, 60], [200, 80], [10, 80]],
        "score": 0.88,
    },
]


def main() -> None:
    print("FakeRapidOCR-json v0.0.0", flush=True)
    print("OCR init completed.", flush=True)
    served = 0
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            print(json.dumps({"code": 400, "data": "bad request"}), flush=True)
            continue
        image = base64.b64decode(payload.get("image_base64") or "")
        if MODE == "hang":
            time.sleep(30)
            continue
        if MODE == "crash_once":
            if MARKER is None or not MARKER.exists():
                if MARKER is not None:
                    MARKER.write_text("crashed", encoding="utf-8")
                sys.exit(3)
        if MODE == "error300":
            print(json.dumps({"code": 300, "data": "Base64 decode failed."}), flush=True)
            continue
        if MODE == "empty":
            print(json.dumps({"code": 101, "data": None}), flush=True)
            continue
        if MODE == "echo-size":
            # 用块文本回报收到多少字节，测试据此验证 base64 没被截断
            print(json.dumps({
                "code": 100,
                "data": [{
                    "text": f"bytes={len(image)}",
                    "box": [[0, 0], [100, 0], [100, 10], [0, 10]],
                    "score": 1.0,
                }, {
                    "text": hashlib.sha256(image).hexdigest()[:8],
                    "box": [[0, 20], [100, 20], [100, 30], [0, 30]],
                    "score": 1.0,
                }],
            }), flush=True)
            served += 1
            continue
        if MODE == "dirty":
            data = list(BLOCKS) + [
                {"text": "", "box": [[0, 0], [1, 0], [1, 1], [0, 1]], "score": 1.0},
                {"text": "缺坐标"},
                {"text": "三点框", "box": [[0, 0], [1, 0], [1, 1]], "score": 1.0},
                "不是字典",
                {"text": "分数越界", "box": [[0, 0], [9, 0], [9, 9], [0, 9]], "score": 5},
            ]
            print(json.dumps({"code": 100, "data": data}), flush=True)
            served += 1
            continue
        print(json.dumps({"code": 100, "data": BLOCKS}), flush=True)
        served += 1


if __name__ == "__main__":
    main()
