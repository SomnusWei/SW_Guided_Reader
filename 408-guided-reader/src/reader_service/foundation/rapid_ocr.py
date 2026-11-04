"""内置 OCR 后端：随包的 RapidOCR-json 引擎（ONNX Runtime，PP-OCRv4）。

为什么是「子进程 + 管道」而不是 Python 绑定
--------------------------------------------
RapidOCR-json 是一个自包含的 exe：自带 ONNX Runtime 与模型，启动即读 stdin、
逐行回 JSON，协议与 Umi-OCR 的 ``/api/ocr`` 完全一致（``{"code":100,"data":[…]}"``）。
用它当子进程，等于把「模型加载、线程池、内存管理」全部关在另一个进程里——
OCR 崩了不会带走 Reader 主进程，`close()` 之后 381MB 常驻内存立刻归还系统。
如果改成 Python 绑定（onnxruntime + rapidocr 包），这些都得由我们托管，
并且会把 onnxruntime 拖进 PyInstaller，包体和启动时间都会明显变差。

协议（实测，见 _build/n7_rapid_probe.py）
----------------------------------------
- 入参既认 ``image_path`` 也认 ``image_base64``；两者结果逐字相同，
  所以整条链路不落临时文件，页面图像直接以 base64 走管道。
- ``code=100`` 成功、``code=101`` 未检出文字、``code=200`` 图像路径无效、
  ``code=300`` base64 解码失败。
- 启动时会往 stdout 打两行非 JSON 提示（版本号 + ``OCR init completed.``），
  解析时按「能否解析成带 code 的 JSON」判行，日志行一律丢弃。
"""

from __future__ import annotations

import atexit
import base64
import json
import os
import queue
import subprocess
import sys
import threading
import time
import weakref
from collections import deque
from dataclasses import dataclass
from pathlib import Path

from ..appbase import find_bundled_dir
from .contracts import DetectedLine, PagePreparationError
from .ocr_boxes import OcrImageError, clean_blocks, encode_png, translate_block

# 引擎目录名（与 plugins/、default-skills/ 同级，随安装包分发）
ENGINE_DIR_NAME = "ocr-engine"
ENGINE_EXE_NAME = "RapidOCR-json.exe"

# 只带 PP-OCRv4 一套；v3 留作外部目录覆盖时的可选项，不随包。
_MODEL_FILES = {
    "v4": {
        "det": "ch_PP-OCRv4_det_infer.onnx",
        "cls": "ch_ppocr_mobile_v2.0_cls_infer.onnx",
        "rec": "rec_ch_PP-OCRv4_infer.onnx",
        "keys": "ppocr_keys_v1.txt",
    },
    "v3": {
        "det": "ch_PP-OCRv3_det_infer.onnx",
        "cls": "ch_ppocr_mobile_v2.0_cls_infer.onnx",
        "rec": "ch_PP-OCRv3_rec_infer.onnx",
        "keys": "ppocr_keys_v1.txt",
    },
}

# Windows：子进程不要弹控制台窗口（打包成 GUI 应用后尤其明显）
_CREATE_NO_WINDOW = 0x08000000

_DEAD = "\x00<engine-exited>\x00"


class RapidOcrError(RuntimeError):
    """Transport, protocol or startup failure of the bundled engine."""


class RapidOcrProtocolError(RapidOcrError):
    """引擎明确回了一个错误码——重发同一条请求不可能变好，所以不重试。"""


@dataclass(frozen=True)
class RapidOcrConfig:
    engine_dir: Path | None = None
    disabled: bool = False
    model: str = "v4"
    timeout_seconds: float = 180.0
    startup_timeout_seconds: float = 90.0

    @classmethod
    def from_environment(cls) -> "RapidOcrConfig":
        override = os.environ.get("GUIDED_READER_OCR_ENGINE_DIR", "").strip()
        model = (os.environ.get("GUIDED_READER_OCR_MODEL", "v4").strip() or "v4").lower()
        return cls(
            engine_dir=Path(override) if override else None,
            disabled=os.environ.get("GUIDED_READER_OCR_DISABLED", "").strip() == "1",
            model=model if model in _MODEL_FILES else "v4",
            timeout_seconds=_environment_float("GUIDED_READER_OCR_TIMEOUT_SECONDS", 180.0),
            startup_timeout_seconds=_environment_float(
                "GUIDED_READER_OCR_STARTUP_TIMEOUT_SECONDS", 90.0
            ),
        )


def _environment_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, str(default)))
    except ValueError:
        return default


def default_engine_dir() -> Path | None:
    """随包引擎目录；开发模式与 PyInstaller onedir 布局都覆盖。"""
    override = os.environ.get("GUIDED_READER_OCR_ENGINE_DIR", "").strip()
    if override:
        return Path(override)
    found = find_bundled_dir(ENGINE_DIR_NAME)
    if found is not None:
        return found
    fallback = Path(__file__).resolve().parents[3] / ENGINE_DIR_NAME
    return fallback if fallback.is_dir() else None


def _locate(engine_dir: Path | None) -> tuple[Path, Path]:
    """在目录里找到 (exe, models 目录)。容忍 exe 位于一层子目录里。"""
    if engine_dir is None:
        raise RapidOcrError("未找到随包 OCR 引擎目录（ocr-engine）")
    root = Path(engine_dir)
    exe = root / ENGINE_EXE_NAME
    if not exe.is_file():
        candidates = sorted(root.glob(f"*/{ENGINE_EXE_NAME}"))
        if not candidates:
            raise RapidOcrError(f"OCR 引擎目录里没有 {ENGINE_EXE_NAME}：{root}")
        exe = candidates[0]
    models = exe.parent / "models"
    if not models.is_dir():
        raise RapidOcrError(f"OCR 引擎缺少 models 目录：{exe.parent}")
    return exe, models


def _model_paths(models: Path, model: str) -> dict[str, Path]:
    spec = _MODEL_FILES.get(model) or _MODEL_FILES["v4"]
    resolved = {name: models / filename for name, filename in spec.items()}
    missing = [str(path.name) for path in resolved.values() if not path.is_file()]
    if missing:
        raise RapidOcrError(f"OCR 模型文件缺失（{model}）：{'、'.join(missing)}")
    return resolved


class RapidOcrClient:
    """一个常驻的引擎子进程；所有识别串行通过同一把锁。

    单个引擎进程内部是多线程推理的，多开只会抢 CPU 并成倍吃内存，
    所以这里所有调用排队执行，和 Umi-OCR 客户端的取舍一致。
    """

    def __init__(self, config: RapidOcrConfig | None = None):
        self._config = config or RapidOcrConfig.from_environment()
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue[str] = queue.Queue()
        self._stderr: deque[str] = deque(maxlen=40)
        self._started_at = 0.0
        self._start_count = 0
        _LIVE_CLIENTS.add(self)

    # ---------- 生命周期 ----------

    @property
    def config(self) -> RapidOcrConfig:
        return self._config

    def is_available(self) -> bool:
        """只查文件是否齐备——真跑一发要 300ms+，状态探测不该有副作用。"""
        if self._config.disabled:
            return False
        try:
            exe, models = _locate(self._config.engine_dir or default_engine_dir())
            _model_paths(models, self._config.model)
        except (RapidOcrError, OSError):
            return False
        return exe.is_file()

    def close(self) -> None:
        """结束子进程。

        直接 kill，不做「关 stdin 等它自己退」的优雅收尾：引擎在推理或睡眠时
        根本不读 stdin，温柔等待会白白多耗 5 秒——而超时恢复路径最忌讳拖时间。
        """
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except (OSError, ValueError):
            pass
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass

    # ---------- 识别 ----------

    def recognize_png(self, png_bytes: bytes) -> list[dict]:
        """识别一页 PNG；返回 {"text","box","score"} 记录（原始像素坐标）。"""
        if self._config.disabled:
            raise RapidOcrError("内置 OCR 已被配置禁用")
        payload = base64.b64encode(png_bytes).decode("ascii")
        data, block = self._ask_with_retry({"image_base64": payload})
        return clean_blocks(block) if isinstance(block, list) else []

    def _ask_with_retry(self, payload: dict) -> tuple[int, object]:
        attempts = 2
        with self._lock:
            for attempt in range(1, attempts + 1):
                try:
                    return self._ask(payload)
                except RapidOcrProtocolError:
                    raise  # 引擎说这张图不行，重发也是同样的答案
                except RapidOcrError:
                    # 引擎中途退出/无响应：杀掉重启一次再试。
                    self.close()
                    if attempt == attempts:
                        raise

    def _ask(self, payload: dict) -> tuple[int, object]:
        proc = self._ensure_started()
        assert proc.stdin is not None
        try:
            proc.stdin.write(json.dumps(payload, ensure_ascii=True) + "\n")
            proc.stdin.flush()
        except (BrokenPipeError, OSError, ValueError) as exc:
            raise RapidOcrError(f"OCR 引擎管道已断开：{exc}") from exc
        return self._read_result(proc)

    def _read_result(self, proc: subprocess.Popen) -> tuple[int, object]:
        deadline = time.time() + self._config.timeout_seconds
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise RapidOcrError(f"OCR 引擎 {self._config.timeout_seconds:.0f}s 内无响应")
            try:
                line = self._lines.get(timeout=min(remaining, 1.0))
            except queue.Empty:
                if proc.poll() is not None:
                    raise RapidOcrError(self._exit_message(proc))
                continue
            if line == _DEAD:
                raise RapidOcrError(self._exit_message(proc))
            record = _parse_record(line)
            if record is None:
                continue  # 引擎的日志行
            code = record.get("code")
            data = record.get("data")
            if code == 100:
                if not isinstance(data, list):
                    raise RapidOcrProtocolError(f"OCR 返回结构异常：{record!r}")
                return code, data
            if code == 101:
                return code, []  # 页面上确实没有可识别的文字
            raise RapidOcrProtocolError(f"OCR 引擎返回 code={code}：{str(data)[:200]}")

    # ---------- 子进程 ----------

    def command(self) -> tuple[Path, list[str]]:
        """(工作目录, argv)。抽出来是为了测试能替换成假引擎脚本。"""
        exe, models = _locate(self._config.engine_dir or default_engine_dir())
        paths = _model_paths(models, self._config.model)
        return exe.parent, [
            str(exe),
            "--models", str(models),
            "--det", paths["det"].name,
            "--cls", paths["cls"].name,
            "--rec", paths["rec"].name,
            "--keys", paths["keys"].name,
        ]

    def _ensure_started(self) -> subprocess.Popen:
        proc = self._proc
        if proc is not None and proc.poll() is None:
            return proc
        self.close()
        cwd, command = self.command()
        self._lines = queue.Queue()
        self._stderr.clear()
        try:
            proc = subprocess.Popen(
                command,
                cwd=str(cwd),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=_CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
        except OSError as exc:
            raise RapidOcrError(f"OCR 引擎启动失败：{exc}") from exc
        self._proc = proc
        self._started_at = time.time()
        self._start_count += 1
        # 传队列对象而不是让它读 self._lines：重启时 self._lines 会换新对象，
        # 旧进程的读线程必须继续写旧队列，否则行会串到新进程的结果里。
        lines = self._lines
        threading.Thread(target=self._pump_stdout, args=(proc, lines), daemon=True).start()
        threading.Thread(target=self._drain_stderr, args=(proc,), daemon=True).start()
        self._wait_ready(proc, lines)
        return proc

    def _pump_stdout(self, proc: subprocess.Popen, lines: queue.Queue[str]) -> None:
        stream = proc.stdout
        if stream is not None:
            try:
                for line in stream:
                    lines.put(line)
            except (OSError, ValueError):
                pass
        lines.put(_DEAD)

    def _drain_stderr(self, proc: subprocess.Popen) -> None:
        stream = proc.stderr
        if stream is None:
            return
        try:
            for line in stream:
                self._stderr.append(line.rstrip())
        except (OSError, ValueError):
            pass

    def _wait_ready(self, proc: subprocess.Popen, lines: queue.Queue[str]) -> None:
        """等引擎把模型加载完。

        RapidOCR-json 会打 ``OCR init completed.``，见到它就绪；打不出时退回
        「收到过输出且安静 0.5s」的判定，避免引擎改版换了提示语就卡死。
        """
        deadline = time.time() + self._config.startup_timeout_seconds
        saw_output = False
        while time.time() < deadline:
            try:
                line = lines.get(timeout=0.5)
            except queue.Empty:
                if proc.poll() is not None:
                    raise RapidOcrError(self._exit_message(proc))
                if saw_output or time.time() - self._started_at >= 2.0:
                    return
                continue
            if line == _DEAD:
                raise RapidOcrError(self._exit_message(proc))
            saw_output = True
            if "init completed" in line.lower():
                return
            if _parse_record(line) is not None:
                # 初始化阶段不该有结果行；出现了说明已能干活
                lines.put(line)
                return
        raise RapidOcrError(
            f"OCR 引擎 {self._config.startup_timeout_seconds:.0f}s 内未完成初始化"
        )

    def _exit_message(self, proc: subprocess.Popen) -> str:
        tail = " | ".join(list(self._stderr)[-3:]) or "无输出"
        return f"OCR 引擎已退出（code={proc.returncode}）：{tail}"


def _parse_record(line: str) -> dict | None:
    text = line.strip().lstrip("\x1b").strip()
    if not text.startswith("{"):
        return None
    try:
        record = json.loads(text)
    except json.JSONDecodeError:
        return None
    return record if isinstance(record, dict) and "code" in record else None


class RapidOcrEngine:
    """Foundation OcrEngine backed by the bundled RapidOCR-json process."""

    def __init__(self, client: RapidOcrClient | None = None):
        self._client = client or RapidOcrClient(RapidOcrConfig.from_environment())

    @property
    def profile(self) -> str:
        return f"rapid-ocr-json:{self._client.config.model}"

    def prepare_page(
        self, page_image: object, page_size: tuple[int, int]
    ) -> list[DetectedLine]:
        if self._client.config.disabled:
            raise PagePreparationError("OCR_UNAVAILABLE", "内置 OCR 已被配置禁用")
        width, height = page_size
        try:
            png = encode_png(page_image)
        except OcrImageError as exc:
            raise PagePreparationError("OCR_FAILED", str(exc)) from exc
        try:
            blocks = self._client.recognize_png(png)
        except RapidOcrError as exc:
            raise PagePreparationError("OCR_UNAVAILABLE", str(exc)) from exc
        return [translate_block(block, width, height) for block in blocks]


# ---- 进程退出清理 ----------------------------------------------------------

_LIVE_CLIENTS: "weakref.WeakSet[RapidOcrClient]" = weakref.WeakSet()


def _close_all() -> None:
    for client in list(_LIVE_CLIENTS):
        try:
            client.close()
        except Exception:
            pass


atexit.register(_close_all)


def rapid_availability(config: RapidOcrConfig | None = None) -> dict:
    """探测端点用；不启动引擎，只看文件是否齐备。"""
    resolved = config or RapidOcrConfig.from_environment()
    if resolved.disabled:
        return {"backend": "rapid-ocr-json", "available": False, "reason": "disabled"}
    client = RapidOcrClient(resolved)
    available = client.is_available()
    report = {
        "backend": "rapid-ocr-json",
        "available": available,
        "model": f"PP-OCR{resolved.model}",
        "engine_dir": str(resolved.engine_dir or default_engine_dir() or ""),
    }
    if not available:
        report["reason"] = "engine-missing"
    return report
