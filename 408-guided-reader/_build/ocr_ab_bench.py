"""两个离线 OCR 引擎的 A/B 基准：PaddleOCR-json vs RapidOCR-json。

设计要点
--------
- **两侧都用 PP-OCRv3**（两个发行包的默认模型）做公平对比；RapidOCR 额外跑一轮 v4。
- **标准答案来自 PDF 文字层**，不是人工抄的，所以能算字符错误率（CER）。
- **两套图**：原始渲染（数字排版，印刷体）与退化图（模拟扫描件：JPEG 压噪 + 轻微旋转
  + 亮度不均），后者才接近用户手里的中医扫描页。
- 归一化只做「去空白 + 全角转半角 + 去页码行」，保留标点——标点错了也是错。

协议
----
两个引擎都是 stdin/stdout 管道：启动后进入循环，逐行喂 `{"image_path": "..."}`，
回一行 `{"code":100,"data":[{"box","score","text"}]}`。初始化提示行（非 JSON）跳过。
"""

from __future__ import annotations

import json
import os
import queue
import re
import statistics
import subprocess
import sys
import threading
import time
import unicodedata
from pathlib import Path

ENGINES = Path(r"E:\ocr-ab\engines")
PAGES = Path(r"E:\ocr-ab\pages")
OUT = Path(r"E:\ocr-ab\results")
OUT.mkdir(parents=True, exist_ok=True)

PADDLE_EXE = ENGINES / "paddle" / "PaddleOCR-json_v1.4.1" / "PaddleOCR-json.exe"
RAPID_EXE = ENGINES / "rapid" / "RapidOCR-json_v0.2.0" / "RapidOCR-json.exe"


class Engine:
    """一个常驻的 OCR 子进程。启动一次，反复喂图。

    **不能靠提示语判断就绪**：PaddleOCR-json 启动时会往 stdout 打几行 mkldnn
    初始化日志（还带 ANSI 色码），RapidOCR-json 打的是 ``OCR init completed.``。
    所以统一用「这一行能否解析成带 code 的 JSON」当判据，日志行一律丢弃。
    """

    def __init__(self, exe: Path, args: list[str] | None = None, name: str = ""):
        self.name = name or exe.stem
        self.exe = exe
        self.args = args or []
        self.proc: subprocess.Popen | None = None
        self.init_seconds = 0.0
        self._lines: queue.Queue[str] = queue.Queue()
        self._stderr: list[str] = []
        self.skipped = 0

    def start(self) -> None:
        t0 = time.time()
        self.proc = subprocess.Popen(
            [str(self.exe), *self.args],
            cwd=str(self.exe.parent),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        # stdout / stderr 都必须异步抽干，否则管道写满会把引擎卡死
        threading.Thread(target=self._pump_stdout, daemon=True).start()
        threading.Thread(target=self._drain_stderr, daemon=True).start()
        self._wait_ready()
        self.init_seconds = time.time() - t0

    def _pump_stdout(self) -> None:
        assert self.proc and self.proc.stdout
        for line in self.proc.stdout:
            self._lines.put(line)
        self._lines.put("")  # 进程结束的哨兵

    def _drain_stderr(self) -> None:
        assert self.proc and self.proc.stderr
        for line in self.proc.stderr:
            self._stderr.append(line.rstrip())

    @staticmethod
    def _parse(line: str) -> dict | None:
        text = line.strip().lstrip("\x1b").strip()
        if not text.startswith("{"):
            return None
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            return None
        return data if isinstance(data, dict) and "code" in data else None

    def _wait_ready(self) -> None:
        """静默 1.2 秒且没攒下结果行，就认为初始化结束。

        用「安静期」而不是固定 sleep：Paddle 解包模型要 0.6~2s，Rapid 0.1s 就绪，
        统一等 2s 会把 Rapid 的初始化耗时记成 2s，后面就没法据实比较了。
        """
        deadline = time.time() + 60
        quiet_since = time.time()
        while time.time() < deadline:
            try:
                line = self._lines.get(timeout=1.2)
            except queue.Empty:
                if time.time() - quiet_since >= 1.2:
                    return
                continue
            if line == "":
                raise RuntimeError(f"{self.name} 启动即退出；stderr={self._stderr[-3:]}")
            quiet_since = time.time()
            if self._parse(line):
                # 初始化阶段不该有结果行；出现了说明已经能干活，塞回去给 run()
                self._lines.put(line)
                return
        raise RuntimeError(f"{self.name} 启动超时；stderr={self._stderr[-3:]}")

    def run(self, image: Path) -> tuple[list[dict], float]:
        assert self.proc and self.proc.stdin
        payload = json.dumps({"image_path": str(image)}, ensure_ascii=True)
        t0 = time.time()
        self.proc.stdin.write(payload + "\n")
        self.proc.stdin.flush()
        deadline = time.time() + 180
        while time.time() < deadline:
            try:
                line = self._lines.get(timeout=max(0.1, deadline - time.time()))
            except queue.Empty:
                break
            if line == "":
                raise RuntimeError(f"{self.name} 中途退出；stderr={self._stderr[-3:]}")
            data = self._parse(line)
            if data is None:
                self.skipped += 1
                continue
            elapsed = time.time() - t0
            if data.get("code") != 100:
                # 101 = 没认出字（正常但这次算失败），其余是真错误
                return [], elapsed
            return data["data"], elapsed
        raise RuntimeError(f"{self.name} 无响应；stderr={self._stderr[-3:]}")

    def stop(self) -> None:
        if not self.proc:
            return
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


# ---- 文本归一化与 CER -------------------------------------------------------

_CJK = re.compile(r"[\u4e00-\u9fff]")
_PAGE_NO = re.compile(r"^\s*(第?\s*\d+\s*页?|\d{1,4})\s*$")


def normalize(text: str) -> str:
    """只去掉排版噪声（空白、页码行），保留标点与字形差异。

    全角转半角只对 ASCII 区做：中文全角标点（，。；：）本身是有效字符，
    换成半角会让"逗号错成句号"这类错误消失，反而掩盖问题。
    """
    lines = []
    for line in text.replace("\r", "\n").split("\n"):
        if _PAGE_NO.match(line):
            continue  # 页码行两边都可能漏识，不该计入错误率
        lines.append(line)
    joined = "".join(lines)
    # NFKC 会把全角字母数字转半角，也会顺手转掉部分中文标点，先剔除标点再比较太宽松；
    # 这里只压缩空白，其他原样保留。
    return re.sub(r"\s+", "", joined)


def cer(truth: str, hyp: str) -> float:
    """字符错误率 = 编辑距离 / 标准答案长度。用 difflib 的近似（够用且快）。"""
    if not truth:
        return 0.0 if not hyp else 1.0
    import difflib

    matcher = difflib.SequenceMatcher(None, truth, hyp, autojunk=False)
    same = sum(block.size for block in matcher.get_matching_blocks())
    return max(0.0, 1.0 - same / len(truth))


def cjk_cer(truth: str, hyp: str) -> float:
    """只看汉字的错误率——用户真正关心的是"字认对没"，标点另算。"""
    t = "".join(_CJK.findall(truth))
    h = "".join(_CJK.findall(hyp))
    if not t:
        return 0.0
    if not h:
        return 1.0
    import difflib

    matcher = difflib.SequenceMatcher(None, t, h, autojunk=False)
    same = sum(block.size for block in matcher.get_matching_blocks())
    return max(0.0, 1.0 - same / len(t))


def bag_accuracy(truth: str, hyp: str) -> float:
    """无序字符准确率：只比较汉字的**多重集合**，不管顺序。

    为什么需要它：教材页里常有流程图/表格，OCR 返回的框顺序与 PDF 文字层的
    顺序天然不同（Reader 的管线本来就会按坐标重排框），把顺序差异算进 CER
    会严重高估"引擎认错字"的比例。这个指标剥离顺序，只回答"字认对没有"。
    """
    from collections import Counter

    t = _CJK.findall(truth)
    h = _CJK.findall(hyp)
    if not t:
        return 1.0
    hit = sum((Counter(t) & Counter(h)).values())
    return hit / len(t)


def diff_errors(truth: str, hyp: str, limit: int = 12) -> list[str]:
    """列出汉字层面的差异片段，便于人工判断错的是不是专业词。

    只取汉字流做比较：标点差异太多噪声，而且 OCR 标点错不影响查词与选字。
    """
    import difflib

    t = "".join(_CJK.findall(truth))
    h = "".join(_CJK.findall(hyp))
    out: list[str] = []
    matcher = difflib.SequenceMatcher(None, t, h, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        # 带一点上下文，才看得出"寒暄/寒喧"这种同音错
        left = t[max(0, i1 - 4):i1]
        right = t[i2:i2 + 4]
        out.append(f"{left}[{t[i1:i2]}→{h[j1:j2]}]{right}")
        if len(out) >= limit:
            break
    return out


def join_hits(hits: list[dict]) -> str:
    return "\n".join(hit.get("text", "") for hit in hits)


def mean_score(hits: list[dict]) -> float:
    scores = [float(hit.get("score") or 0) for hit in hits]
    return statistics.mean(scores) if scores else 0.0


def main() -> int:
    argv = sys.argv[1:]
    suffix = argv[0] if argv else ""  # "" = 原图，"_scan" = 退化图
    only = argv[1] if len(argv) > 1 else "all"

    if suffix:
        images = sorted(PAGES.glob(f"p*{suffix}.png"))
    else:
        images = sorted(p for p in PAGES.glob("p*.png") if "_scan" not in p.name)
    if not images:
        print(f"没找到图片：{PAGES}\\p*{suffix}.png")
        return 2
    print(f"测试集：{len(images)} 页，工况 = {'退化(模拟扫描)' if suffix else '原始渲染'}")

    plan: list[tuple[str, Path, list[str]]] = []
    if only in ("all", "paddle"):
        plan.append(("PaddleOCR-json v1.4.1 (v3)", PADDLE_EXE, []))
    if only in ("all", "rapid"):
        plan.append(("RapidOCR-json v0.2.0 (v3)", RAPID_EXE, []))
    if only in ("all", "rapid4"):
        plan.append((
            "RapidOCR-json v0.2.0 (v4)",
            RAPID_EXE,
            ["--det=ch_PP-OCRv4_det_infer.onnx", "--rec=rec_ch_PP-OCRv4_infer.onnx"],
        ))

    report: dict = {
        "condition": "degraded" if suffix else "clean",
        "pages": len(images),
        "engines": {},
    }

    for label, exe, args in plan:
        if not exe.is_file():
            print(f"跳过 {label}：找不到 {exe}")
            continue
        engine = Engine(exe, args, name=label)
        print(f"\n=== {label} ===")
        try:
            engine.start()
        except Exception as exc:
            print(f"  启动失败：{exc}")
            report["engines"][label] = {"error": str(exc)}
            continue
        print(f"  初始化 {engine.init_seconds:.2f}s")

        rows = []
        for image in images:
            gt_file = PAGES / f"{image.stem.replace(suffix, '')}.gt.txt"
            truth = normalize(gt_file.read_text(encoding="utf-8")) if gt_file.is_file() else ""
            try:
                hits, seconds = engine.run(image)
            except Exception as exc:
                print(f"  {image.stem} 失败：{exc}")
                rows.append({"page": image.stem, "error": str(exc)})
                continue
            hyp = normalize(join_hits(hits))
            row = {
                "page": image.stem,
                "seconds": round(seconds, 3),
                "boxes": len(hits),
                "chars": len(hyp),
                "truth_chars": len(truth),
                "cer": round(cer(truth, hyp), 4),
                "cjk_cer": round(cjk_cer(truth, hyp), 4),
                "bag_acc": round(bag_accuracy(truth, hyp), 4),
                "mean_score": round(mean_score(hits), 4),
                "errors": diff_errors(truth, hyp),
            }
            rows.append(row)
            print(
                f"  {image.stem}  {seconds:5.2f}s  {len(hits):3d} 框  "
                f"CER={row['cer']*100:5.1f}%  汉字CER={row['cjk_cer']*100:5.1f}%  "
                f"字准={row['bag_acc']*100:5.2f}%  "
                f"置信={row['mean_score']:.3f}"
            )
        engine.stop()

        ok = [r for r in rows if "cer" in r]
        if ok:
            summary = {
                "pages_ok": len(ok),
                "cer_mean": round(statistics.mean(r["cer"] for r in ok), 4),
                "cjk_cer_mean": round(statistics.mean(r["cjk_cer"] for r in ok), 4),
                "bag_acc_mean": round(statistics.mean(r["bag_acc"] for r in ok), 4),
                "seconds_mean": round(statistics.mean(r["seconds"] for r in ok), 3),
                "seconds_p95": round(sorted(r["seconds"] for r in ok)[int(len(ok) * 0.95) - 1], 3),
                "score_mean": round(statistics.mean(r["mean_score"] for r in ok), 4),
                "init_seconds": round(engine.init_seconds, 2),
                "rows": rows,
            }
            report["engines"][label] = summary
            print(
                f"  —— 平均 CER {summary['cer_mean']*100:.2f}%  "
                f"汉字 CER {summary['cjk_cer_mean']*100:.2f}%  "
                f"无序字准 {summary['bag_acc_mean']*100:.2f}%  "
                f"单页 {summary['seconds_mean']:.2f}s"
            )

    name = "results" + suffix + ("" if only == "all" else "-" + only) + ".json"
    (OUT / name).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n报告：{OUT / name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
