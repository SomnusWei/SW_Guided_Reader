from __future__ import annotations

import sys
import threading
import time
from pathlib import Path

import numpy as np
import pytest

from reader_service.foundation.contracts import PagePreparationError
from reader_service.foundation.rapid_ocr import (
    RapidOcrClient,
    RapidOcrConfig,
    RapidOcrEngine,
    RapidOcrError,
    RapidOcrProtocolError,
    default_engine_dir,
    rapid_availability,
)

FAKE = Path(__file__).parent / "fixtures" / "fake_rapid_engine.py"
REPO_ENGINE = Path(__file__).resolve().parents[1] / "ocr-engine"


class FakeClient(RapidOcrClient):
    """用假引擎脚本顶替 16MB 的 ONNX 可执行文件，其余逻辑全部走真代码。"""

    def __init__(self, mode: str = "normal", *, marker: Path | None = None, **config):
        self.mode = mode
        self.marker = marker
        super().__init__(RapidOcrConfig(**config))

    def command(self) -> tuple[Path, list[str]]:
        argv = [sys.executable, "-u", str(FAKE), self.mode]
        if self.marker is not None:
            argv.append(str(self.marker))
        return Path(sys.executable).parent, argv


def png(size=(60, 400)) -> bytes:
    height, width = size
    return b"\x89PNG\r\n\x1a\n" + bytes(height * width)


def client(mode: str = "normal", **config) -> FakeClient:
    return FakeClient(mode, **config)


# ---- 识别与解析 ------------------------------------------------------------


def test_recognize_png_returns_blocks():
    ocr = client()
    try:
        blocks = ocr.recognize_png(png())
    finally:
        ocr.close()
    assert [block["text"] for block in blocks] == ["第五章 保险市场引论", "5.1 风险与保险"]
    assert blocks[0]["box"] == [[10.0, 20.0], [300.0, 20.0], [300.0, 40.0], [10.0, 40.0]]
    assert blocks[0]["score"] == 0.97


def test_engine_log_lines_do_not_break_parsing():
    """启动时打的两行提示（版本号 + init completed）不该被当成结果。"""
    ocr = client()
    try:
        assert len(ocr.recognize_png(png())) == 2
        assert len(ocr.recognize_png(png())) == 2
    finally:
        ocr.close()


def test_payload_carries_the_whole_png():
    """base64 走 JSON 时不能被转义坏，也不能只发前一段。"""
    ocr = client("echo-size")
    raw = png((120, 800))
    try:
        blocks = ocr.recognize_png(raw)
    finally:
        ocr.close()
    assert blocks[0]["text"] == f"bytes={len(raw)}"
    import hashlib

    assert blocks[1]["text"] == hashlib.sha256(raw).hexdigest()[:8]


def test_empty_page_reports_no_blocks():
    ocr = client("empty")
    try:
        assert ocr.recognize_png(png()) == []
    finally:
        ocr.close()


def test_malformed_records_are_filtered():
    ocr = client("dirty")
    try:
        blocks = ocr.recognize_png(png())
    finally:
        ocr.close()
    texts = [block["text"] for block in blocks]
    assert texts == ["第五章 保险市场引论", "5.1 风险与保险", "分数越界"]
    assert blocks[-1]["score"] == 1.0  # 5.0 被 clamp 回 0..1


def test_protocol_error_is_not_retried():
    ocr = client("error300")
    try:
        with pytest.raises(RapidOcrProtocolError):
            ocr.recognize_png(png())
        assert ocr._start_count == 1
    finally:
        ocr.close()


# ---- 崩溃与超时恢复 --------------------------------------------------------


def test_timeout_restarts_the_engine():
    ocr = client("hang", timeout_seconds=0.4)
    try:
        started = time.time()
        with pytest.raises(RapidOcrError):
            ocr.recognize_png(png())
        assert time.time() - started < 10
        assert ocr._start_count == 2  # 超时后重启了一次才放弃
    finally:
        ocr.close()


def test_engine_crash_is_recovered_by_restart(tmp_path):
    ocr = client("crash_once", marker=tmp_path / "crashed.flag")
    try:
        assert len(ocr.recognize_png(png())) == 2
        assert ocr._start_count == 2
    finally:
        ocr.close()


def test_next_call_restarts_after_engine_died():
    ocr = client()
    try:
        assert len(ocr.recognize_png(png())) == 2
        ocr._proc.kill()
        ocr._proc.wait(timeout=10)
        assert len(ocr.recognize_png(png())) == 2
        assert ocr._start_count == 2
    finally:
        ocr.close()


def test_requests_are_serialized():
    ocr = client()
    state = {"active": 0, "peak": 0}
    original = ocr._ask

    def counted(payload):
        state["active"] += 1
        state["peak"] = max(state["peak"], state["active"])
        try:
            return original(payload)
        finally:
            state["active"] -= 1

    ocr._ask = counted
    threads = [threading.Thread(target=ocr.recognize_png, args=(png(),)) for _ in range(4)]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
    finally:
        ocr.close()
    assert state["peak"] == 1


# ---- 配置与路径 ------------------------------------------------------------


def test_disabled_engine_never_starts_a_process():
    ocr = client(disabled=True)
    engine = RapidOcrEngine(ocr)
    image = np.zeros((20, 20, 3), dtype=np.uint8)
    try:
        with pytest.raises(PagePreparationError) as excinfo:
            engine.prepare_page(image, (20, 20))
        assert excinfo.value.code == "OCR_UNAVAILABLE"
        assert ocr._start_count == 0
        assert ocr._proc is None
    finally:
        ocr.close()


def test_profile_names_the_model():
    assert RapidOcrEngine(client()).profile == "rapid-ocr-json:v4"
    assert RapidOcrEngine(client(model="v3")).profile == "rapid-ocr-json:v3"


def test_command_points_at_v4_weights():
    ocr = RapidOcrClient(RapidOcrConfig(engine_dir=REPO_ENGINE))
    cwd, argv = ocr.command()
    assert Path(argv[0]).name == "RapidOCR-json.exe"
    assert cwd == REPO_ENGINE / "RapidOCR-json"
    assert "--det" in argv and "ch_PP-OCRv4_det_infer.onnx" in argv
    assert "rec_ch_PP-OCRv4_infer.onnx" in argv
    assert "ppocr_keys_v1.txt" in argv


def test_missing_engine_directory_is_reported(tmp_path):
    ocr = RapidOcrClient(RapidOcrConfig(engine_dir=tmp_path))
    with pytest.raises(RapidOcrError) as excinfo:
        ocr.command()
    assert "RapidOCR-json.exe" in str(excinfo.value)


def test_missing_model_files_are_named(tmp_path):
    (tmp_path / "RapidOCR-json.exe").write_bytes(b"MZ")
    (tmp_path / "models").mkdir()
    ocr = RapidOcrClient(RapidOcrConfig(engine_dir=tmp_path))
    with pytest.raises(RapidOcrError) as excinfo:
        ocr.command()
    assert "ch_PP-OCRv4_det_infer.onnx" in str(excinfo.value)


def test_engine_dir_can_hide_one_level_deep(tmp_path):
    inner = tmp_path / "RapidOCR-json"
    inner.mkdir()
    (inner / "RapidOCR-json.exe").write_bytes(b"MZ")
    models = inner / "models"
    models.mkdir()
    for name in (
        "ch_PP-OCRv4_det_infer.onnx",
        "ch_ppocr_mobile_v2.0_cls_infer.onnx",
        "rec_ch_PP-OCRv4_infer.onnx",
        "ppocr_keys_v1.txt",
    ):
        (models / name).write_bytes(b"x")
    ocr = RapidOcrClient(RapidOcrConfig(engine_dir=tmp_path))
    cwd, argv = ocr.command()
    assert cwd == inner
    assert argv[0] == str(inner / "RapidOCR-json.exe")


def test_config_from_environment(monkeypatch, tmp_path):
    monkeypatch.setenv("GUIDED_READER_OCR_ENGINE_DIR", str(tmp_path))
    monkeypatch.setenv("GUIDED_READER_OCR_DISABLED", "1")
    monkeypatch.setenv("GUIDED_READER_OCR_MODEL", "v3")
    monkeypatch.setenv("GUIDED_READER_OCR_TIMEOUT_SECONDS", "42")
    config = RapidOcrConfig.from_environment()
    assert config.engine_dir == tmp_path
    assert config.disabled is True
    assert config.model == "v3"
    assert config.timeout_seconds == 42.0


def test_config_defaults(monkeypatch):
    for name in (
        "GUIDED_READER_OCR_ENGINE_DIR",
        "GUIDED_READER_OCR_DISABLED",
        "GUIDED_READER_OCR_MODEL",
        "GUIDED_READER_OCR_TIMEOUT_SECONDS",
        "GUIDED_READER_OCR_STARTUP_TIMEOUT_SECONDS",
    ):
        monkeypatch.delenv(name, raising=False)
    config = RapidOcrConfig.from_environment()
    assert config.engine_dir is None
    assert config.disabled is False
    assert config.model == "v4"
    assert config.timeout_seconds == 180.0
    assert default_engine_dir() is not None


def test_unknown_model_falls_back_to_v4(monkeypatch):
    monkeypatch.setenv("GUIDED_READER_OCR_MODEL", "v9")
    assert RapidOcrConfig.from_environment().model == "v4"


def test_availability_report():
    config = RapidOcrConfig(engine_dir=REPO_ENGINE)
    report = rapid_availability(config)
    assert report["backend"] == "rapid-ocr-json"
    assert report["available"] is True
    assert report["model"] == "PP-OCRv4"

    missing = rapid_availability(RapidOcrConfig(engine_dir=Path("Z:/nowhere")))
    assert missing["available"] is False
    assert missing["reason"] == "engine-missing"


# ---- Foundation 边界 -------------------------------------------------------


def test_prepare_page_translates_blocks_into_lines():
    ocr = client()
    engine = RapidOcrEngine(ocr)
    image = np.full((100, 400, 3), 255, dtype=np.uint8)
    try:
        lines = engine.prepare_page(image, (400, 100))
    finally:
        ocr.close()
    first = lines[0]
    assert first.text == "第五章 保险市场引论"
    assert first.confidence == 0.97
    assert first.quad == (
        (10 / 400, 20 / 100),
        (300 / 400, 20 / 100),
        (300 / 400, 40 / 100),
        (10 / 400, 40 / 100),
    )
    assert [cell[2:] for cell in first.cells] == [
        (index, index + 1) for index in range(len(first.text))
    ]


def test_odd_image_shape_fails_the_page():
    ocr = client()
    engine = RapidOcrEngine(ocr)
    try:
        with pytest.raises(PagePreparationError) as excinfo:
            engine.prepare_page(np.zeros(4, dtype=np.uint8), (4, 4))
        assert excinfo.value.code == "OCR_FAILED"
        assert ocr._start_count == 0
    finally:
        ocr.close()


# ---- 真实引擎冒烟（引擎不在仓库时跳过） ------------------------------------


@pytest.mark.skipif(
    not (REPO_ENGINE / "RapidOCR-json" / "RapidOCR-json.exe").is_file(),
    reason="随包 OCR 引擎未就位",
)
def test_real_engine_starts_and_answers():
    """真引擎跑一张空白图：验证启动、管道、PNG 编码三件事都通。

    空白页没有文字，正常结果是 code=101 → 空列表；只要不抛异常就说明
    整条链路（含 base64 传输）成立。
    """
    ocr = RapidOcrClient(RapidOcrConfig(engine_dir=REPO_ENGINE, timeout_seconds=120))
    try:
        image = np.full((300, 500, 3), 255, dtype=np.uint8)
        blocks = ocr.recognize_png(_encode(image))
        assert blocks == []
        assert ocr._start_count == 1
    finally:
        ocr.close()


def _encode(image) -> bytes:
    from reader_service.foundation.ocr_boxes import encode_png

    return encode_png(image)
