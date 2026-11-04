"""``.apkg`` 生成：genanki 的薄封装。

关键约定（与 `Anki制卡插件-可行性方案.md` §2 对应，示例包实测提取）：

* **legacy-only 包**：genanki 生成的就是 ``collection.anki2``（ver=11）+
  空 ``media``，Anki 新旧版本都认，不碰 zstd/protobuf。
* **官方 Cloze 模型**：字段 Text / Back Extra，``model type = 1``，
  正面 ``{{cloze:Text}}``、背面 ``{{cloze:Text}}<br>{{Back Extra}}``。
* **幂等**：笔记 guid = ``guid_for(revision_id + "\x1f" + card_id)``。
  同一张卡反复导出/导入，Anki 按 guid 识别为同一条笔记——是**更新**，
  不会越导越多。model/deck id 同样由名字稳定哈希而来，跨机器一致。
* **牌组名**：支持 ``父::子`` 嵌套；清洗规则禁 ``"``、控制字符与首尾空白
  （Anki 导入时对引号处理不一，直接禁掉最稳）。
"""
from __future__ import annotations

import hashlib
import re
import tempfile
from pathlib import Path

import genanki

from . import cloze

# 固定模型/牌组 id：genanki 的 id 就是 Anki 里的 models/decks 键，随机的话
# 每次导出都是"新模型/新牌组"，重复导入会堆一堆副本。用常量 + 名字哈希。
MODEL_ID = 1651447100
MODEL_NAME = "LT 填空卡（Cloze）"

# 注意 **不含** 冒号：``::`` 是 Anki 的层级分隔符，必须保留（嵌套牌组靠它）
_TOP_LEVEL_NAME = re.compile(r'["\\\r\n\t\x00-\x1f]')


class ExportError(ValueError):
    """导出参数不合法。"""


def clean_deck_name(value, default: str = "未命名牌组") -> str:
    """清洗牌组名：允许 ``::`` 嵌套，禁引号/控制字符/首尾空白与空段。"""
    if value is None:
        return default
    if not isinstance(value, str):
        raise ExportError("牌组名必须是文本。")
    text = _TOP_LEVEL_NAME.sub(" ", value).strip()
    # 空段（"父::::子"、首尾 "::"、":::" 切出的孤冒号）会让 Anki 建出层级
    # 错乱的牌组；只含冒号的段一律当空段丢弃
    segments = [seg.strip() for seg in text.split("::")]
    segments = [seg for seg in segments if seg.strip(":")]
    if not segments:
        return default
    cleaned = "::".join(segments)
    return cleaned[:250] or default


def deck_id_for(name: str) -> int:
    """牌组 id 由名字稳定哈希而来：同名永远是同一个 id（63bit 非负）。"""
    digest = hashlib.sha1(name.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") & 0x7FFF_FFFF_FFFF_FFFF


def note_guid(revision_id: str, card_id: str) -> str:
    """笔记 guid：确定性 → 重复导出在 Anki 里是更新不是新建。"""
    return genanki.guid_for(str(revision_id), str(card_id))


def build_apkg(cards: list[dict], deck_name: str) -> bytes:
    """把卡片行（service._row 输出）打成 .apkg，返回字节。

    ``cards`` 至少要有 ``book_source_revision_id`` / ``id`` / ``text`` /
    ``extra`` / ``tags``；导出前正文会再过一遍 :mod:`cloze` 校验。
    """
    if not cards:
        raise ExportError("没有可导出的卡片。")
    deck_name = clean_deck_name(deck_name)
    model = genanki.Model(
        MODEL_ID,
        MODEL_NAME,
        fields=[
            {"name": "Text"},
            {"name": "Back Extra"},
        ],
        templates=[
            {
                "name": "Cloze",
                "qfmt": "{{cloze:Text}}",
                "afmt": "{{cloze:Text}}<br>{{Back Extra}}",
            },
        ],
        model_type=genanki.Model.CLOZE,
        css=(
            ".card{font-family:arial;font-size:20px;text-align:center;"
            "color:#000;background-color:#fff}"
            ".cloze{font-weight:bold;color:#0066cc}"
        ),
    )
    deck = genanki.Deck(deck_id_for(deck_name), deck_name)
    for card in cards:
        text = str(card.get("text") or "")
        try:
            cloze.validate(text)
        except cloze.ClozeError as exc:
            raise ExportError(f"卡片「{cloze.strip_cloze(text)[:30]}…」不可导出：{exc}") from exc
        tags = str(card.get("tags") or "").split()
        deck.add_note(genanki.Note(
            model=model,
            fields=[text, str(card.get("extra") or "")],
            guid=note_guid(card.get("book_source_revision_id") or "", card.get("id") or ""),
            tags=tags,
        ))
    with tempfile.TemporaryDirectory(prefix="apkg-build-") as temp:
        target = Path(temp) / "export.apkg"
        genanki.Package(deck).write_to_file(target)
        return target.read_bytes()
