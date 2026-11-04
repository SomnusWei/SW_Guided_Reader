"""Anki 填空语法（``{{c1::文字::提示}}``）的解析与校验。

这里实现的是**服务端最后防线**：插件端 JS 有一份同口径的解析（编辑器
toggle、预览渲染），但存库和导出前必须再过一遍——插件页是同源 iframe，
绕过它直接 POST 的请求也会被这里拦下。

Anki 官方 Cloze 语义（实测示例包提取）：

* ``{{c1::a}}`` —— 组号 1 的挖空；
* ``{{c1::a::b}}`` —— ``b`` 是提示，正面挖空处显示提示而非省略号；
* 同一 ``cN`` 出现多次 = 同一张卡的多个空；不同 ``cN`` = 多张卡；
* 组号 1–99（Anki 界面允许更大，但没意义，收紧）；
* 语法外允许出现任意普通文本（包括单个 ``{`` 或 ``}``，Anki 只认成对
  双花括号）。
"""
from __future__ import annotations

import re

TEXT_LIMIT = 20000
MAX_GROUPS = 99

# 一条完整的挖空标记：组号 1–2 位。body 必须懒匹配——贪婪会把「::提示」吞进
# 正文；正文里不允许出现 { 或 }（嵌套直接拒绝）。
_CLOZE = re.compile(
    r"\{\{c(?P<group>\d{1,2})::(?P<body>[^{}]*?)(?:::(?P<hint>[^{}]*))?\}\}"
)
# 疑似挖空但没闭合/没配对的花括号对，用来给用户定位错误
_ANY_OPEN = "{{"
_ANY_CLOSE = "}}"


class ClozeError(ValueError):
    """挖空语法不合法。``position`` 是出错片段在原文中的下标（尽力给出）。"""

    def __init__(self, message: str, position: int | None = None):
        super().__init__(message)
        self.position = position


def validate(text: str) -> str:
    """校验挖空正文；不合法抛 :class:`ClozeError`，合法原样返回。"""
    if not isinstance(text, str):
        raise ClozeError("卡片正文必须是文本。")
    if len(text) > TEXT_LIMIT:
        raise ClozeError(f"卡片正文最多 {TEXT_LIMIT:,} 字符。")
    if not text.strip():
        raise ClozeError("卡片正文不能为空。")

    index = 0
    while True:
        start = text.find(_ANY_OPEN, index)
        close_probe = text.find(_ANY_CLOSE, index)
        # 裸露的 "}}"（前面没有对应的 "{{"）也是错
        if close_probe != -1 and (start == -1 or close_probe < start):
            raise ClozeError(
                f"第 {close_probe + 1} 个字符附近有多余的“}}”。", close_probe
            )
        if start == -1:
            break
        match = _CLOZE.match(text, start)
        if match is None:
            raise ClozeError(
                f"第 {start + 1} 个字符附近的挖空标记不完整，"
                "正确写法：{{c1::文字::提示}}（提示可省略）。",
                start,
            )
        group = int(match.group("group"))
        if not 1 <= group <= MAX_GROUPS:
            raise ClozeError(
                f"挖空组号 {group} 超出范围（1–{MAX_GROUPS}）。", start
            )
        if not match.group("body").strip():
            raise ClozeError("挖空内容不能为空。", start)
        index = match.end()
    return text


def groups(text: str) -> list[int]:
    """返回正文里出现的组号，升序去重。``[]`` 表示没有挖空。"""
    if not isinstance(text, str):
        return []
    return sorted({int(m.group("group")) for m in _CLOZE.finditer(text)})


def card_count(text: str) -> int:
    """导入 Anki 后这张笔记会派生成几张卡（= 不同组号个数）。"""
    result = len(groups(text))
    return result


def strip_cloze(text: str) -> str:
    """把挖空标记剥成纯文本（列表摘要用）：``{{c1::a::b}}`` → ``a``。"""
    if not isinstance(text, str):
        return ""
    return _CLOZE.sub(lambda m: m.group("body"), text)
