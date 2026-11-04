"""OCR 后端的选型与探测。

Reader 支持两条路：
- ``rapid``：随安装包分发的 RapidOCR-json（默认，无需任何外部准备）
- ``umi``  ：用户在本地自己跑的 Umi-OCR（老流程，服务化、可换语言/模型）

用 ``GUIDED_READER_OCR_BACKEND`` 环境变量在 ``auto``（默认）/``rapid``/``umi``
之间切换。``auto`` 先查随包引擎的**文件**是否齐备（纯路径检查、零成本），
齐全就用它；不全再看 Umi-OCR 的端口通不通——这样「更新包只换代码没带引擎」
或者「用户更信任自己配的 Umi-OCR」两种情况下都不会把 OCR 卡死。

这里只做选择，不缓存引擎实例：FoundationService 每个 worker 线程各自持有一个
引擎，进程级共享一个引擎会让多线程推理排队堆到一处。
"""

from __future__ import annotations

import os

from .contracts import OcrEngine
from .rapid_ocr import RapidOcrClient, RapidOcrConfig, RapidOcrEngine, rapid_availability
from .umi_ocr import UmiOcrClient, UmiOcrConfig, UmiOcrEngine, umi_availability

BACKEND_ENV = "GUIDED_READER_OCR_BACKEND"
_CHOICES = ("auto", "rapid", "umi")


def selected_backend() -> str:
    value = (os.environ.get(BACKEND_ENV, "auto").strip() or "auto").lower()
    return value if value in _CHOICES else "auto"


def _rapid_ready() -> bool:
    try:
        return bool(rapid_availability().get("available"))
    except Exception:
        return False


def _umi_ready() -> bool:
    try:
        return bool(umi_availability().get("available"))
    except Exception:
        return False


def resolve_backend() -> str:
    """把 ``auto`` 解析成实际后端名：``rapid`` 或 ``umi``。"""
    choice = selected_backend()
    if choice != "auto":
        return choice
    if _rapid_ready():
        return "rapid"
    if _umi_ready():
        return "umi"
    # 两边都没有：仍然返回内置引擎，让失败原因落在「引擎文件缺失」上，
    # 而不是让页面报一个含糊的 OCR_UNAVAILABLE。
    return "rapid"


def build_engine() -> OcrEngine:
    """按配置造一个引擎实例（每次调用都是新的，供 worker 线程独占）。"""
    if resolve_backend() == "umi":
        return UmiOcrEngine(UmiOcrClient(UmiOcrConfig.from_environment()))
    return RapidOcrEngine(RapidOcrClient(RapidOcrConfig.from_environment()))


def ocr_availability() -> dict:
    """状态端点用：报告实际选了谁、为什么、以及另一条路能不能用。"""
    choice = selected_backend()
    rapid = rapid_availability()
    umi = None
    if choice == "umi" or not rapid.get("available"):
        try:
            umi = umi_availability()
        except Exception as exc:  # 探测失败不该让设置页打不开
            umi = {"backend": "umi-ocr", "available": False, "error": str(exc)}
    chosen = resolve_backend()
    detail = rapid if chosen == "rapid" else (umi or {})
    return {
        "backend": "rapid-ocr-json" if chosen == "rapid" else "umi-ocr",
        "available": bool(detail.get("available")),
        "selected": chosen,
        "preference": choice,
        "detail": detail,
        "engines": {"rapid": rapid, "umi": umi},
    }
