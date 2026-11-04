"""OCR 各后端共用的图像编码与几何换算。

两个后端（Umi-OCR HTTP / RapidOCR-json 子进程）返回的是同一种粗略记录：
``{"text": str, "box": [[x, y] × 4], "score": float}``，且都只给整行的外框、
不给每个字的位置。所以「PNG 编码」「外框归一化」「按字数均分字格」这三件事
属于后端无关的公共设施，放在这里，两边共用一份实现。
"""

from __future__ import annotations

import struct
import zlib

import numpy as np

from .contracts import DetectedLine
from .geometry import clamp, normalize_quad


class OcrImageError(RuntimeError):
    """The page image cannot be encoded for transport."""


def encode_png(image) -> bytes:
    """Encode a numpy page image (BGR/BGRA/gray) as a PNG without Pillow."""
    array = np.asarray(image)
    if array.ndim == 3 and array.shape[2] >= 3:
        array = array[:, :, :3, ...][:, :, ::-1]  # pypdfium2 renders BGR(A); PNG wants RGB
        color_type, channels = 2, 3
    elif array.ndim == 2:
        color_type, channels = 0, 1
    else:
        raise OcrImageError(f"Unsupported page image shape: {array.shape}")
    if array.dtype != np.uint8:
        array = np.clip(array, 0, 255).astype(np.uint8)
    height, width = array.shape[:2]
    array = np.ascontiguousarray(array)
    stride = width * channels
    raw = array.tobytes()
    scanlines = b"".join(
        b"\x00" + raw[offset : offset + stride] for offset in range(0, len(raw), stride)
    )
    compressed = zlib.compress(scanlines, 6)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data)) + tag + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    header = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", compressed)
        + chunk(b"IEND", b"")
    )


def even_cells(box, text: str, width: int):
    """OCR 后端只给整块几何；字格按字数在 x 方向均分。"""
    length = len(text)
    if not length:
        return ()
    xs = [float(point[0]) for point in box]
    x0, x1 = min(xs), max(xs)
    return tuple(
        (
            clamp((x0 + (x1 - x0) * index / length) / width),
            clamp((x0 + (x1 - x0) * (index + 1) / length) / width),
            index,
            index + 1,
        )
        for index in range(length)
    )


def translate_block(block: dict, width: int, height: int) -> DetectedLine:
    """把后端记录翻译成 Foundation 的 DetectedLine。"""
    box = block["box"]
    text = block["text"]
    return DetectedLine(
        quad=normalize_quad(box, width, height),
        text=text,
        confidence=block["score"],
        cells=even_cells(box, text, width),
    )


def clean_blocks(items, *, clamp_confidence=clamp) -> list[dict]:
    """过滤后端返回的原始记录，只留结构完整的块。

    两个后端都会在低质页返回零散脏数据（缺 box、空文本、box 不是 4 点），
    这里是唯一的入口过滤点，后面的代码可以信任 ``box``/``text``/``score``。
    """
    blocks: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text", ""))
        box = item.get("box")
        if not text.strip() or not isinstance(box, list) or len(box) != 4:
            continue
        try:
            points = [[float(point[0]), float(point[1])] for point in box]
        except (TypeError, ValueError, IndexError):
            continue
        blocks.append({
            "text": text,
            "box": points,
            "score": clamp_confidence(item.get("score", 1.0)),
        })
    return blocks
