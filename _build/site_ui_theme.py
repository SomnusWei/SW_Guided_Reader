# -*- coding: utf-8 -*-
"""生成 static/site-ui.css：把整个 app 的界面统一到 DailyRead 主页设计语言。

来源：https://dailyread.sonnusww.top/css/style.css
  --primary #1976D2 / --primary-dark #1565C0 / --primary-light #42A5F5
  --text #1a1a2e / --text-secondary #666 / --text-muted #999
  --bg #fff / --bg-alt #f8f9fa / --border #e0e0e0 / --border-light #f0f0f0
  --radius 12px / --radius-sm 8px / --radius-lg 16px
  字体：-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', ...

做法（与 _build/m5_theme.py 同样的「逐值令牌 + 亮度保序」思路，可重复执行）：
  1. 读 theme.css 里 :root 的亮色 --t-* 令牌与 html[data-theme=dark] 的暗色令牌；
  2. 亮色：中性/米色按亮度吸附到站点蓝灰白色阶，暖金/蓝强调吸附到站点蓝色系；
     **批注语义色（黄高亮 / 黄便签 / 绿蓝红紫各 tone）按白名单保留 theme.css 原值**，
     不参与强调色吸附——高亮该黄就黄，便签该黄就黄；
  3. 暗色：按亮度吸附到 **Obsidian 默认夜间主题** 灰阶（#161616 / #1e1e1e /
     #2a2a2a / #333 / #666 / #999 / #dcddde），强调色换成 Obsidian 紫
     （#7f6df2 / #a88bfa / #8875ff）；批注语义色同样保留原值；
  4. 附一层组件规则：字体、圆角、阴影、按钮、卡片、弹窗、滚动条、焦点环、
     插件页语义变量。只改外观，不动布局与交互。

为什么只重映射而不重写组件 CSS：现有 550+ 个颜色字面量已全部走 --t-* 令牌，
换掉令牌值就能让书库 / 阅读器 / 设置 / 问 AI / 笔记 / 导图同时换肤。
PDF 纸面完全不参与换肤：既不反色，也不压暗（显式覆盖 theme.css 的
--page-dim 滤镜），高亮 / 便签颜色保留各自本色。

用法：python _build/site_ui_theme.py
"""
from __future__ import annotations

import colorsys
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC = HERE.parent / "408-guided-reader" / "src" / "reader_service" / "static"
THEME = STATIC / "theme.css"
TARGET = STATIC / "site-ui.css"

TOKEN = re.compile(r"--t-([0-9a-f]{6,8})\s*:\s*#([0-9a-f]{6,8})\s*;")

# 批注语义色白名单：高亮 / 便签 / 各 tone 的本色不能被主题吸附掉。
# 用户要求「高亮该黄就黄、便签该黄就黄」，所以这批令牌一律沿用 theme.css 原值，
# 既不吸到 DailyRead 蓝，也不吸到 Obsidian 紫。只列真正用于批注的彩色令牌；
# 中性文字 / 边框色（如 --t-33302a）继续参与灰阶吸附。
ANNOTATION_TOKENS = {
    # 黄色高亮与黄便签（问题核心）
    "ffff00", "cccc00", "fff9e2", "aa7e13", "d6b254", "e0b84d",
    "f7ebc4", "edca7f", "e5be55", "d8a72a", "f4cb49", "e4bd69",
    # 绿色高亮 / 便签
    "5bbe77", "2e8248", "67bd7b", "f0faf0", "dbf5d5", "4d9f63", "64ad75", "304d3e",
    # 蓝色高亮 / 便签
    "529ce6", "2b68a9", "5b9ddd", "3f83c4", "417ed3", "4f7fb6", "5793ce", "f0f6fd", "d2e9fc",
    # 红色高亮 / 便签
    "e2635a", "b03a33", "fcd8d4", "fdf3f2",
    # 紫色高亮 / 便签 / 搜索命中
    "a07ad6", "7452a8", "eee0fb", "f8f4fd", "6f5aa0", "5a478a",
    "7659a6", "8462b8", "b589e2", "7e4eae", "ac77e0", "4b3a6e",
}

# 站点亮色色阶（蓝灰白，来自主页 --text / --border / --bg-alt / --bg）
LIGHT_STOPS = [
    (0.00, "#12172b"), (0.16, "#1a1a2e"), (0.32, "#3c4250"),
    (0.48, "#666666"), (0.62, "#8a9099"), (0.76, "#c8cdd4"),
    (0.86, "#e0e0e0"), (0.93, "#f0f0f0"), (0.975, "#f8f9fa"),
    (1.00, "#ffffff"),
]
# Obsidian 默认夜间主题灰阶
DARK_STOPS = [
    (0.00, "#0f0f0f"), (0.10, "#161616"), (0.16, "#1e1e1e"),
    (0.22, "#2a2a2a"), (0.30, "#333333"), (0.45, "#666666"),
    (0.62, "#999999"), (0.80, "#b8b8b8"), (1.00, "#dcddde"),
]


def parse_theme(text: str) -> tuple[dict[str, str], dict[str, str]]:
    """按块解析，避免把 :root 与 html[data-theme=dark] 的值混在一起。"""
    light: dict[str, str] = {}
    dark: dict[str, str] = {}
    for match in re.finditer(r'(:root|html\[data-theme="dark"\])\s*\{', text):
        start, depth, i = match.end(), 1, match.end()
        while depth and i < len(text):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
            i += 1
        bucket = light if match.group(1) == ":root" else dark
        for token in TOKEN.finditer(text[start:i - 1]):
            bucket[token.group(1)] = token.group(2)
    return light, dark


def rgb(hex6: str) -> tuple[float, float, float]:
    value = hex6.lstrip("#")
    return tuple(int(value[i:i + 2], 16) / 255 for i in (0, 2, 4))  # type: ignore[return-value]


def hls(hex6: str) -> tuple[float, float, float]:
    return colorsys.rgb_to_hls(*rgb(hex6))


def to_hex(h: float, l: float, s: float) -> str:
    r, g, b = colorsys.hls_to_rgb(h, max(0.0, min(1.0, l)), max(0.0, min(1.0, s)))
    return "#%02x%02x%02x" % (round(r * 255), round(g * 255), round(b * 255))


def ramp(l: float, stops: list[tuple[float, str]]) -> str:
    """在色阶相邻两档之间线性插值：吸附到目标色板，同时保留原有层次。"""
    if l <= stops[0][0]:
        return stops[0][1]
    for (x0, c0), (x1, c1) in zip(stops, stops[1:]):
        if l <= x1:
            t = 0.0 if x1 == x0 else (l - x0) / (x1 - x0)
            a, b = rgb(c0), rgb(c1)
            return "#%02x%02x%02x" % tuple(
                round((a[i] + (b[i] - a[i]) * t) * 255) for i in range(3)
            )
    return stops[-1][1]


def classify(hex6: str) -> str:
    r, g, b = rgb(hex6)
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    hd, spread = h * 360, max(r, g, b) - min(r, g, b)
    # 原主题是「纸—墨」暖色阶，大量低饱和棕只承担明暗层次；
    # 先按 spread / 饱和度归为中性，否则暗色会残留一片棕色，不像 Obsidian。
    if spread < 0.075 or s < 0.17:
        return "neutral"
    if 78 <= hd <= 175 and s >= 0.17:
        return "green"         # 成功 / 掌握状态，保留绿语义
    if 18 <= hd <= 65 and s >= 0.27:
        # 暖色只在"中亮度"才算强调金（原主题的主按钮）。
        # 2026-12-11 修：两端极值都被误判成 gold，深色模式下统统变成紫色 #6a58d8 ——
        #   · 很亮的米白 #fbf8f1（AI 解答卡片底）→ 整块发紫，字看不清
        #   · 很暗的深棕 #221c0c（深色主题里的卡片底）→ 同样发紫
        # 这两种其实都是"底色"，一个是纸一个是夜，都该走中性色阶。
        if 0.30 <= l <= 0.88:
            return "gold"      # 原主题的主按钮 / 强调金
        return "neutral"
    if 175 < hd < 265 and s >= 0.22:
        return "blue"          # 链接 / 选区蓝，统一到站点蓝
    return "chroma"            # 红 / 紫 / 黄等高亮与批注色，原样保留


def light_value(hex6: str) -> str:
    kind, (h, l, s) = classify(hex6), hls(hex6)
    if kind == "neutral":
        return ramp(l, LIGHT_STOPS)
    if kind in ("gold", "blue"):
        if l >= 0.75:
            return "#e3f2fd"
        if l >= 0.40:
            return "#1976d2"
        return "#0d47a1"
    if kind == "green":
        if l >= 0.72:
            return "#e8f5e9"
        return "#4caf50" if l >= 0.45 else "#2e7d32"
    return hex6


def dark_value(hex6: str) -> str:
    kind, (h, l, s) = classify(hex6), hls(hex6)
    if kind == "neutral" or s < 0.16:
        # 这里拿到的已经是 theme.css 在 html[data-theme="dark"] 块里写的**深色值**，
        # 它们本身就表达了明暗关系：底色是暗的（#221c0c），文字是亮的（#dcddde）。
        # 所以按原亮度正序吸附到 DARK_STOPS 即可，**不要翻转** ——
        # 翻转会把暗底变亮灰、亮字变暗灰，整块面板糊成一片。
        #
        # 2026-12-11：真正要修的是 classify 把深棕 #221c0c 判成了 gold，
        # 于是被映射成紫色 #6a58d8，AI 解答卡片整块发紫、字看不清。
        # 那个已经在 classify 里按亮度限定修掉了。
        return ramp(l, DARK_STOPS)
    if kind in ("gold", "blue"):
        if l >= 0.72:
            return "#a88bfa"
        if l >= 0.38:
            return "#7f6df2"
        return "#6a58d8"
    if kind == "green":
        return to_hex(140 / 360, min(max(l, 0.28), 0.72), min(s, 0.42))
    # Obsidian 夜间下语义彩色保持色相，只把过亮的压到可读范围
    return to_hex(h, min(l, 0.78), min(s, 0.72))


COMPONENTS = """/* ===========================================================================
   3. 组件统一层：只改外观（字体 / 圆角 / 阴影 / 配色），不动布局与交互。
      亮色 = DailyRead 主页；暗色 = Obsidian 默认夜间。
   =========================================================================== */
:root {
  --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
             "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --font-editorial: var(--font-ui);
}
body, button, input, select, textarea { font-family: var(--font-ui); }
a, a:visited { color: var(--ui-primary); }
::selection { background: color-mix(in srgb, var(--ui-primary) 22%, transparent); }

/* 顶栏：主页 .nav 的白底毛玻璃 + 细分隔线 */
.toolbar, .home-toolbar, .notes-toolbar, .mm-bar, .bar {
  background: color-mix(in srgb, var(--ui-surface) 94%, transparent);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--ui-border-light);
}

/* 卡片：12px 圆角 + 三档阴影 + 轻微抬升 */
.book-card, .feature-card, .settings-section, .plugin-card, .anki-card {
  background: var(--ui-surface);
  border: 1px solid var(--ui-border-light);
  border-radius: var(--ui-radius);
  box-shadow: var(--ui-shadow-sm);
  transition: transform var(--ui-transition), box-shadow var(--ui-transition),
              border-color var(--ui-transition);
}
.book-card:hover, .feature-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--ui-shadow-lg);
  border-color: transparent;
}

/* 书库首页：主页 hero 的蓝→紫渐变标题、蓝色品牌块与标签 */
@supports (-webkit-background-clip: text) {
  .home-intro h1 {
    background: linear-gradient(135deg, var(--ui-primary) 0%, #764ba2 100%);
    -webkit-background-clip: text; background-clip: text;
    -webkit-text-fill-color: transparent; color: transparent;
  }
}
.brand-mark, .continue-cover, .book-spine { background: var(--ui-primary); }
.home-intro .eyebrow, .section-tag { color: var(--ui-primary); }

/* 主页主色令牌：screens.css 把 --green 当作整站强调色，统一指向站点蓝。
   下面几条用与 screens.css 相同（或更高）的特异性，压住它的 ID 级选择器。 */
:root { --green: var(--ui-primary); }
.home-toolbar .brand-mark { color: var(--ui-primary); }
:is(#library-home,#book-overview,#learning-memory) .home-toolbar .brand strong {
  color: var(--ui-text);
}
:is(#library-home,#book-overview,#learning-memory) .home-toolbar .space-navigation button[aria-current="page"] {
  color: var(--ui-primary);
}
/* 当前项的下划线其实是 ::after 伪元素，不是 border-bottom */
:is(#library-home,#book-overview,#learning-memory) .home-toolbar .space-navigation button[aria-current="page"]::after,
#learning-memory .space-navigation button[aria-current="page"]::after {
  background: var(--ui-primary);
}
.home-toolbar .space-navigation button[aria-current="page"] {
  border-bottom-color: var(--ui-primary);
}
:is(#library-home,#book-overview,#learning-memory) .home-toolbar > button.primary-action,
:is(#library-home,#book-overview,#learning-memory) .home-toolbar > .import-button {
  background: var(--ui-primary); border-color: var(--ui-primary);
  color: var(--ui-on-accent); border-radius: var(--ui-radius-sm);
}
:is(#library-home,#book-overview,#learning-memory) .home-toolbar > button.primary-action:hover,
:is(#library-home,#book-overview,#learning-memory) .home-toolbar > .import-button:hover {
  background: var(--ui-primary-dark); border-color: var(--ui-primary-dark);
  color: var(--ui-on-accent);
}

/* 主按钮：站点蓝（暗色下自动变 Obsidian 紫） */
.primary-action, .import-button, button.primary, .btn-primary,
#save-highlight, #save-note, .settings-primary,
button[type="submit"].primary {
  background: var(--ui-primary);
  border-color: var(--ui-primary);
  color: var(--ui-on-accent);
  border-radius: var(--ui-radius-sm);
  font-weight: 600;
  transition: background var(--ui-transition), box-shadow var(--ui-transition),
              transform var(--ui-transition);
}
.primary-action:hover, .import-button:hover, button.primary:hover,
.btn-primary:hover, #save-highlight:hover, #save-note:hover {
  background: var(--ui-primary-dark);
  border-color: var(--ui-primary-dark);
  box-shadow: var(--ui-shadow);
}
/* 通用控件：统一边框与圆角，不碰 padding / 尺寸 / display */
button, input, select, textarea {
  border-color: var(--ui-border);
  border-radius: var(--ui-radius-sm);
  transition: border-color var(--ui-transition), background var(--ui-transition),
              box-shadow var(--ui-transition);
}
button:hover, input:hover, select:hover, textarea:hover { border-color: var(--ui-primary-light); }
:is(button, input, select, textarea, a, [tabindex]):focus-visible {
  outline: 2px solid color-mix(in srgb, var(--ui-primary) 72%, transparent);
  outline-offset: 2px;
}
dialog:not(.panel-mode) {
  border: 1px solid var(--ui-border-light);
  border-radius: var(--ui-radius-lg);
  box-shadow: var(--ui-shadow-lg);
}
dialog:not(.panel-mode)::backdrop { background: rgb(15 23 42 / 42%); }
* { scrollbar-color: var(--ui-border) transparent; scrollbar-width: thin; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb {
  background: var(--ui-border); border: 2px solid transparent;
  background-clip: content-box; border-radius: 999px;
}

/* PDF 纸面在任何主题下都保持原样：不反色、不压暗、不加 sepia。
   显式覆盖 theme.css 夜间对 canvas / 封面 / 柔和纸色的 brightness 滤镜。 */
.page canvas, .page > .page-preview { background: #fff; }
html[data-theme="dark"] .page canvas,
html[data-theme="dark"] .page > .page-preview,
html[data-theme="dark"] .reader.soft-paper .page :is(canvas, .page-preview),
html[data-theme="dark"] .book-cover img,
html[data-theme="dark"] .cover img { filter: none !important; }

/* 插件页（思维导图 / Anki 制卡）语义变量：与 app 同一套色板。
   site-ui.css 只在这两个页面引入，其余浮层插件保留自己的深色外观。 */
:root {
  --bg: var(--ui-bg-alt); --panel: var(--ui-surface); --line: var(--ui-border);
  --ink: var(--ui-text); --muted: var(--ui-text-muted);
  --accent: var(--ui-primary);
  --accent-soft: color-mix(in srgb, var(--ui-primary) 10%, var(--ui-surface));
  --danger: var(--ui-error); --node: var(--ui-surface);
  --node-border: var(--ui-border); --edge: var(--ui-border);
  --chip: var(--ui-bg-alt);
  --mark: color-mix(in srgb, var(--ui-primary) 18%, var(--ui-surface));
}
[data-theme="dark"] {
  --bg: #161616; --panel: #1e1e1e; --line: #333333;
  --ink: #dcddde; --muted: #999999;
  --accent: #7f6df2; --accent-soft: #2a2340;
  --danger: #e06c75; --node: #202020; --node-border: #333333;
  --edge: #3a3a3a; --chip: #252525;
  --mark: #2d2350;
}
html[data-theme="dark"] body { color-scheme: dark; }

/* 夜间关键表面：原主题靠「亮度反相」实现暗色，个别深底标题栏会被翻成浅灰。
   这里强制把工具栏 / 弹窗 / 侧栏 / 输入框压回 Obsidian 深底浅字。 */
html[data-theme="dark"] body,
html[data-theme="dark"] .library-home,
html[data-theme="dark"] #reader.reader {
  background: var(--ui-bg); color: var(--ui-text);
}
html[data-theme="dark"] .toolbar,
html[data-theme="dark"] .home-toolbar,
html[data-theme="dark"] .notes-toolbar,
html[data-theme="dark"] .plugin-dialog-bar,
html[data-theme="dark"] .citation-dialog-bar,
html[data-theme="dark"] .mm-bar,
html[data-theme="dark"] .bar,
html[data-theme="dark"] .assistant-panel,
html[data-theme="dark"] .settings-panel,
html[data-theme="dark"] dialog:not(.panel-mode) {
  background: var(--ui-surface);
  border-color: var(--ui-border);
  color: var(--ui-text);
}
html[data-theme="dark"] .icon-button,
html[data-theme="dark"] .cardmap-bar-tools button,
html[data-theme="dark"] .plugin-dialog-close,
html[data-theme="dark"] .citation-dialog-close,
html[data-theme="dark"] .marks-toggle,
html[data-theme="dark"] .reader-controls {
  color: var(--ui-text-secondary);
}
html[data-theme="dark"] input,
html[data-theme="dark"] select,
html[data-theme="dark"] textarea {
  background: var(--ui-bg); color: var(--ui-text);
  border-color: var(--ui-border);
}
html[data-theme="dark"] .book-card,
html[data-theme="dark"] .feature-card {
  background: var(--ui-surface); color: var(--ui-text);
}
"""

LIGHT_TOKENS = """  --ui-primary: #1976d2;
  --ui-primary-dark: #1565c0;
  --ui-primary-light: #42a5f5;
  --ui-text: #1a1a2e;
  --ui-text-secondary: #666666;
  --ui-text-muted: #999999;
  --ui-bg: #ffffff;
  --ui-bg-alt: #f8f9fa;
  --ui-surface: #ffffff;
  --ui-border: #e0e0e0;
  --ui-border-light: #f0f0f0;
  --ui-on-accent: #ffffff;
  --ui-success: #4caf50;
  --ui-error: #f44336;
  --ui-warning: #ffc107;
  --ui-radius: 12px;
  --ui-radius-sm: 8px;
  --ui-radius-lg: 16px;
  --ui-shadow-sm: 0 1px 3px rgb(0 0 0 / 8%);
  --ui-shadow: 0 2px 8px rgb(0 0 0 / 10%);
  --ui-shadow-lg: 0 4px 24px rgb(0 0 0 / 12%);
  --ui-transition: .2s ease;"""

DARK_TOKENS = """  --ui-primary: #7f6df2;
  --ui-primary-dark: #6a58d8;
  --ui-primary-light: #a88bfa;
  --ui-text: #dcddde;
  --ui-text-secondary: #b3b3b3;
  --ui-text-muted: #999999;
  --ui-bg: #1e1e1e;
  --ui-bg-alt: #161616;
  --ui-surface: #202020;
  --ui-border: #333333;
  --ui-border-light: #2a2a2a;
  --ui-on-accent: #ffffff;
  --ui-success: #6bbf7b;
  --ui-error: #e06c75;
  --ui-warning: #d9b45c;
  --ui-shadow-sm: 0 1px 3px rgb(0 0 0 / 40%);
  --ui-shadow: 0 2px 8px rgb(0 0 0 / 48%);
  --ui-shadow-lg: 0 8px 28px rgb(0 0 0 / 55%);"""

HEADER = """/* ===========================================================================
   site-ui.css —— 全站界面统一层（由 _build/site_ui_theme.py 生成，不要手改）
   ---------------------------------------------------------------------------
   亮色：DailyRead 主页设计语言（https://dailyread.sonnusww.top/css/style.css）
   暗色：Obsidian 默认夜间模式配色
   重新生成：python _build/site_ui_theme.py
   在所有原有样式表之后引入；PDF 纸面不反色。
   =========================================================================== */
"""

ALPHA_NOTE = "/* 8 位带 alpha 的令牌保持原值，避免破坏半透明叠加关系 */"


def main() -> None:
    light, dark = parse_theme(THEME.read_text(encoding="utf-8"))
    if not light or not dark:
        raise SystemExit("theme.css 解析失败：没有找到 --t-* 令牌")

    def mapped_value(name: str, value: str, mapper) -> str:
        # 8 位带 alpha 的令牌保持原值，批注语义色保持 theme.css 本色，
        # 其余参与主题吸附。统一补回 # —— parse_theme 捕获组不带 #，
        # 而 mapper 的 chroma 分支也原样返回不带 # 的值，历史版本因此
        # 生成过 71 条无效 CSS 声明（如 --t-fcd8d4: fcd8d4）。
        if len(value) == 8 or name in ANNOTATION_TOKENS:
            return "#" + value
        mapped = mapper(value)
        return mapped if mapped.startswith("#") else "#" + mapped

    lines = [HEADER, ":root {", LIGHT_TOKENS, "}", "",
             "/* 1. 亮色 --t-* 令牌 → 站点蓝灰白色阶；批注语义色保留本色 */", ":root {"]
    for name, value in light.items():
        lines.append(f"  --t-{name}: {mapped_value(name, value, light_value)};")
    lines += ["}", "", "/* 2. 暗色 --t-* 令牌 → Obsidian 默认夜间灰阶 + 紫色强调；批注语义色保留本色 */",
              'html[data-theme="dark"] {', DARK_TOKENS, "}",
              'html[data-theme="dark"] {']
    for name, value in dark.items():
        lines.append(f"  --t-{name}: {mapped_value(name, value, dark_value)};")
    lines += ["}", "", ALPHA_NOTE, "", COMPONENTS]

    css = "\n".join(lines)
    # 项目工作树统一 CRLF
    TARGET.write_bytes(css.replace("\r\n", "\n").replace("\n", "\r\n").encode("utf-8"))
    print(f"已生成 {TARGET.name}：亮色 {len(light)} 项 / 暗色 {len(dark)} 项，"
          f"共 {len(TARGET.read_bytes())} 字节")


if __name__ == "__main__":
    main()
