from __future__ import annotations

import pytest

from reader_service.foundation import ocr_backend
from reader_service.foundation.ocr_backend import (
    build_engine,
    ocr_availability,
    resolve_backend,
    selected_backend,
)
from reader_service.foundation.rapid_ocr import RapidOcrEngine
from reader_service.foundation.umi_ocr import UmiOcrEngine


@pytest.fixture
def engines(monkeypatch):
    """把两条路的可用性探测换成可编程开关。"""
    state = {"rapid": True, "umi": False}

    def fake_rapid(_config=None):
        return {"backend": "rapid-ocr-json", "available": state["rapid"]}

    def fake_umi(_config=None):
        return {"backend": "umi-ocr", "available": state["umi"]}

    monkeypatch.setattr(ocr_backend, "rapid_availability", fake_rapid)
    monkeypatch.setattr(ocr_backend, "umi_availability", fake_umi)
    return state


def test_default_preference_is_auto(monkeypatch):
    monkeypatch.delenv("GUIDED_READER_OCR_BACKEND", raising=False)
    assert selected_backend() == "auto"


def test_unknown_preference_falls_back_to_auto(monkeypatch):
    monkeypatch.setenv("GUIDED_READER_OCR_BACKEND", "tesseract")
    assert selected_backend() == "auto"


def test_auto_prefers_the_bundled_engine(engines):
    engines.update(rapid=True, umi=True)
    assert resolve_backend() == "rapid"


def test_auto_falls_back_to_umi_when_engine_is_missing(engines):
    engines.update(rapid=False, umi=True)
    assert resolve_backend() == "umi"


def test_auto_without_any_engine_still_picks_rapid(engines):
    """两边都没有时选内置：报错应落在「引擎文件缺失」而不是含糊的 OCR_UNAVAILABLE。"""
    engines.update(rapid=False, umi=False)
    assert resolve_backend() == "rapid"


def test_explicit_choice_wins(monkeypatch, engines):
    monkeypatch.setenv("GUIDED_READER_OCR_BACKEND", "umi")
    engines.update(rapid=True, umi=False)
    assert resolve_backend() == "umi"


def test_build_engine_respects_the_choice(monkeypatch, engines):
    monkeypatch.setenv("GUIDED_READER_OCR_BACKEND", "umi")
    assert isinstance(build_engine(), UmiOcrEngine)
    monkeypatch.setenv("GUIDED_READER_OCR_BACKEND", "rapid")
    assert isinstance(build_engine(), RapidOcrEngine)


def test_availability_reports_what_was_chosen(monkeypatch, engines):
    monkeypatch.setenv("GUIDED_READER_OCR_BACKEND", "rapid")
    engines.update(rapid=True, umi=True)
    report = ocr_availability()
    assert report["selected"] == "rapid"
    assert report["backend"] == "rapid-ocr-json"
    assert report["available"] is True
    assert report["preference"] == "rapid"
    assert report["detail"]["backend"] == "rapid-ocr-json"


def test_availability_reports_probe_failure_without_raising(monkeypatch, engines):
    def explode(_config=None):
        raise OSError("port closed")

    monkeypatch.setenv("GUIDED_READER_OCR_BACKEND", "auto")
    engines.update(rapid=False)
    monkeypatch.setattr(ocr_backend, "umi_availability", explode)
    report = ocr_availability()
    assert report["selected"] == "rapid"
    assert report["available"] is False
