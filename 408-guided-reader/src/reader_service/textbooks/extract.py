"""编码探测、古籍清洗、书名与类目提取。

这里**不 import 用户资料目录里的 `scripts/text_utils.py`**（方案 §13.13 #6）：
资料目录对用户可写，import 它就等于开放代码执行点。逻辑沿用它的判定顺序
（严格 UTF-8 → 严格 GB18030 → 容错 GB18030），但代码在本包内自成一体。
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from hashlib import sha1
from pathlib import Path

# 严格 UTF-8 优先：UTF-8 文本被误当 GB18030 解出来的都是乱码，反向则立刻抛错。
CANDIDATE_ENCODINGS = ("utf-8", "gb18030")
BOM = b"\xef\xbb\xbf"

# <篇名>xxx —— 古籍语料最常见的结构锚点（《神农本草经》单文件 379 个）
PIAN_RE = re.compile(r"^\s*[<＜]篇名[>＞]\s*(.*?)\s*$")
MULU_RE = re.compile(r"^\s*[<＜]目录[>＞]\s*$")
ANGLE_TAG_RE = re.compile(r"^\s*[<＜]([^>＞]{1,12})[>＞]\s*(.*?)\s*$")

# 卷/章/节/回 标题：只认行首且整行较短的形式，避免把正文里的"第一卷"当标题
VOLUME_RE = re.compile(r"^(卷[一二三四五六七八九十百千零〇\d]{1,6}|第[一二三四五六七八九十百千零〇\d]{1,6}[章节回篇])")
BOOK_TITLE_RE = re.compile(r"^《[^》]{1,24}》$")

# 页眉页脚式重复行：同文件出现 ≥ 5 次的**页码型**短行
REPEAT_LINE_MIN_COUNT = 5
REPEAT_LINE_MAX_CHARS = 20
# 只认页码/纯数字这类噪声。曾经按"短行重复 ≥5 次"一刀切，结果本草类
# 每条药名（"甘草"）重复出现时被当成页眉删掉——宁可留噪声也不能删正文。
PAGE_NOISE_RE = re.compile(
    r"^(第?\s*\d{1,4}\s*页?|[-—–\s]*\d{1,4}[-—–\s]*|[Pp]age\s*\d{1,4}|共\s*\d+\s*页)$"
)
MAX_HEADING_CHARS = 40

HTTP_PREFIXES = ("http://", "https://", "www.")

CATEGORY_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("辞典", ("辞典", "词典", "大辞典")),
    ("经典", ("黄帝内经", "素问", "灵枢", "伤寒", "金匮", "难经", "神农本草经", "温病", "脉经", "十二经脉")),
    ("本草", ("本草", "药性", "药材", "食治", "食疗", "救荒", "汤液")),
    ("方书", ("方", "汤液", "处方", "局方")),
    ("针灸", ("针灸", "针经", "灸", "穴", "经络", "针法", "流注")),
    ("诊法", ("脉", "诊", "望", "舌", "按腹")),
    ("医案", ("医案", "医话", "经验", "临证", "医论", "笔录", "医镜", "心法", "心悟")),
    ("妇科儿科", ("妇", "女科", "产", "儿科", "幼", "痘", "疹", "胎")),
    ("外科五官", ("外科", "疮", "疡", "目", "喉", "口齿", "伤科", "正骨")),
    ("基础理论", ("基础理论", "中基", "诊断学", "讲稿", "评讲", "新论", "全书", "大成")),
)

# 类目加权（§13.5）：现代教材权重最高，医案多为个体经验
CATEGORY_WEIGHTS = {
    "现代教材": 1.25,
    "辞典": 1.15,
    "经典": 1.15,
    "本草": 1.05,
    "方书": 1.1,
    "针灸": 1.1,
    "诊法": 1.05,
    "基础理论": 1.1,
    "妇科儿科": 1.0,
    "外科五官": 1.0,
    "医案": 0.9,
    "其他": 0.95,
}


@dataclass(slots=True)
class Heading:
    offset: int
    level: int
    title: str


@dataclass(slots=True)
class CleanedDocument:
    text: str
    headings: list[Heading] = field(default_factory=list)
    dropped_lines: int = 0
    encoding: str = ""
    bad_chars: int = 0
    sha1: str = ""

    def heading_path(self, offset: int) -> str:
        """某个字符偏移处所处的标题路径（章节 > 篇名）。"""
        volume = ""
        leaf = ""
        for heading in self.headings:
            if heading.offset > offset:
                break
            if heading.level <= 2:
                volume = heading.title
                leaf = ""
            else:
                leaf = heading.title
        parts = [part for part in (volume, leaf) if part]
        return " > ".join(parts)


def detect_encoding_bytes(data: bytes) -> str:
    if data.startswith(BOM):
        return "utf-8-sig"
    for encoding in CANDIDATE_ENCODINGS:
        try:
            data.decode(encoding)
            return encoding
        except (UnicodeDecodeError, ValueError):
            continue
    return "gb18030"


def read_text(path: Path | str) -> tuple[str, str, int]:
    """读取文本，返回 (文本, 编码名, 坏字节替换数)。永不抛解码异常。"""
    data = Path(path).read_bytes()
    encoding = detect_encoding_bytes(data)
    try:
        return data.decode(encoding), encoding, 0
    except (UnicodeDecodeError, ValueError):
        text = data.decode("gb18030", errors="replace")
        return text, "gb18030", text.count("\ufffd")


def detect_encoding(path: Path | str) -> str:
    return detect_encoding_bytes(Path(path).read_bytes())


def split_filename(path: Path | str) -> tuple[str, bool]:
    """`001-伤寒论.txt` → ("伤寒论", True)；`中医内科学.txt` → ("中医内科学", False)。

    第二个返回值表示"古籍"（文件名以编号开头）。古籍与现代教材的切片策略不同：
    古籍靠 <篇名> 锚点，现代教材靠"第X章/第X节"标题。
    """
    stem = Path(path).stem.strip()
    match = re.match(r"^(\d+)[\-_.．、]\s*(.+)$", stem)
    ancient = match is not None
    if match:
        stem = match.group(2).strip()
    stem = stem.strip("《》 ")
    stem = re.sub(r"\(第\d版\)|（第\d版）|_第\d版", "", stem).strip()
    return stem or Path(path).stem, ancient


def classify(path: Path | str, title: str | None = None) -> str:
    """按书名关键词粗分类（索引里只用于加权与设置页统计）。"""
    name = title or split_filename(path)[0]
    if not re.match(r"^\d", Path(path).name) and name:
        # 无编号的 23 个文件基本都是现代教材/讲稿/辞典
        if "辞典" in name or "词典" in name:
            return "辞典"
        if any(key in name for key in ("讲稿", "评讲", "新论", "内科学", "诊断学", "基础理论", "方剂学", "中药学", "针灸治疗", "经络腧穴", "功效学")):
            return "现代教材"
    for label, keys in CATEGORY_RULES:
        if any(key in name for key in keys):
            return label
    return "其他"


def _drop_repeated_short_lines(lines: list[str]) -> set[str]:
    counts: dict[str, int] = {}
    for line in lines:
        stripped = line.strip()
        if 0 < len(stripped) <= REPEAT_LINE_MAX_CHARS and PAGE_NOISE_RE.match(stripped):
            counts[stripped] = counts.get(stripped, 0) + 1
    return {
        line for line, count in counts.items()
        if count >= REPEAT_LINE_MIN_COUNT and not _is_heading_text(line)
    }


def _is_heading_text(text: str) -> bool:
    stripped = text.strip()
    if not stripped or len(stripped) > MAX_HEADING_CHARS:
        return False
    if VOLUME_RE.match(stripped):
        return True
    return bool(BOOK_TITLE_RE.match(stripped))


def clean_document(raw: str) -> CleanedDocument:
    """把原始文本清洗成"可切片正文 + 标题锚点"。

    规则（§13.4）：去 BOM / 统一换行 / 去 http 行 / 去重复短行 / `<篇名>` 行转标题 /
    `<目录>` 行转标题 / 连续空行压缩 / 去首尾空白。

    `<篇名>` 的值进 heading，`<篇名>` 这一行本身不进正文——所以"可逆性"是对
    **清洗后正文**成立（chunk 拼回 = cleaned.text），不是对原始文件成立。
    """
    text = raw.replace("\r\n", "\n").replace("\r", "\n")
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.split("\n")
    repeated = _drop_repeated_short_lines(lines)

    out_parts: list[str] = []
    headings: list[Heading] = []
    offset = 0
    dropped = 0
    pending_blank = False

    for line in lines:
        stripped = line.strip()
        if stripped in repeated:
            dropped += 1
            continue
        lowered = stripped.lower()
        if lowered.startswith(HTTP_PREFIXES) or "http://" in lowered or "https://" in lowered:
            dropped += 1
            continue

        pian = PIAN_RE.match(line)
        if pian:
            title = pian.group(1).strip("【】[] <>＜＞　")
            if title:
                headings.append(Heading(offset, 3, title))
            continue
        if MULU_RE.match(line):
            # 空标题 = "新的大节开始"，只清空 heading 路径，不覆盖上一层卷名。
            # 曾把 <目录> 当 level-2 标题（title="目录"），结果所有篇名都变成
            # "目录 > 辨太阳病脉证并治上"，出处标注全错。
            headings.append(Heading(offset, 2, ""))
            continue

        if not stripped:
            if out_parts and not pending_blank:
                out_parts.append("\n")
                offset += 1
                pending_blank = True
            continue

        if _is_heading_text(stripped):
            headings.append(Heading(offset, 2, stripped.strip("《》")))
            # 标题也进正文：检索时命中"辨太阳病脉证并治"是有用的，出处的篇名另存
            out_parts.append(stripped)
            out_parts.append("\n")
            offset += len(stripped) + 1
            pending_blank = False
            continue

        out_parts.append(stripped)
        out_parts.append("\n")
        offset += len(stripped) + 1
        pending_blank = False

    body = "".join(out_parts).strip()
    # 去掉首尾空白后偏移要同步左移
    lead = len("".join(out_parts)) - len("".join(out_parts).lstrip())
    if lead:
        headings = [Heading(max(0, heading.offset - lead), heading.level, heading.title) for heading in headings]
    return CleanedDocument(
        text=body,
        headings=[heading for heading in headings if 0 <= heading.offset <= len(body)],
        dropped_lines=dropped,
        sha1=sha1(body.encode("utf-8")).hexdigest(),
    )
