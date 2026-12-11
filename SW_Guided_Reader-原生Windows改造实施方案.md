# SW_Guided_Reader 原生 Windows 改造实施方案

> 本文档是 `SW_Guided_Reader-开发文档-系统架构与原生Windows化.md` 第 8 章「资产盘点与迁移建议」的**决策落地版**。
> 开发文档描述的是 **2026-12-09 工作树（2.3.3）的事实**；本文档描述的是**在这些事实之上、按已拍板决策要怎么做**。
> 开发文档第 8 章的路线对比与「待拍板」清单保留作为历史记录，其结论以本文档为准。

---

## 目录

- [0. 决策基线](#0-决策基线)
- [1. 选型结论](#1-选型结论)
- [2. 目标架构与进程模型](#2-目标架构与进程模型)
- [3. Obsidian 视觉语言规范](#3-obsidian-视觉语言规范)
- [4. 数据零迁移：直读现有 Reader 目录](#4-数据零迁移直读现有-reader-目录)
- [5. 富文本保留方案：mermaid 与 LaTeX](#5-富文本保留方案mermaid-与-latex)
- [6. 插件契约 v2（第一阶段冻结）](#6-插件契约-v2第一阶段冻结)
- [7. 模块迁移映射](#7-模块迁移映射)
- [8. 分阶段实施路线（进程内零 WebView）](#8-分阶段实施路线进程内零-webview)
- [9. 构建、测试与发布](#9-构建测试与发布)
- [10. 风险与成本](#10-风险与成本)
- [11. P0 立即可执行清单](#11-p0-立即可执行清单)
- [附录 A · 决策对照表](#附录-a--决策对照表)
- [附录 B · 关键文件索引](#附录-b--关键文件索引)

---

## 0. 决策基线

### 0.1 六个已拍板决策

| # | 决策点 | 用户拍板 | 本方案落地位置 |
|---|---|---|---|
| 1 | UI 技术栈 | **和 Obsidian 一样的 UI** | §1.1 选型、§3 完整视觉规范、§7 控件映射 |
| 2 | Python 后端去留 | **可保留** | §1.3、§2.2、§4.3 数据所有权 |
| 3 | mermaid / LaTeX | **保留** | §5 语法保留 + 引擎替换 |
| 4 | 插件契约 | **第一阶段就做** | §6 契约 v2 在 P0 冻结、P1 落地 |
| 5 | WebView 过渡岛 | **不要** | §8 全程禁止 WebView2，改为双版本并存 |
| 6 | 数据兼容 | **必须直读 `D:\LearningTools\Reader\`** | §4 实测目录 + 语义等价 + 验收清单 |

### 0.2 两处必须先说清的技术澄清

这两处不是文字游戏，而是会直接改变技术选型的硬约束，写在这里以免实施到一半返工。

**澄清一：「和 Obsidian 一样的 UI」≠ 使用 Electron / WebView**

Obsidian 本身是 **Electron（Chromium）+ HTML/CSS/JS** 应用，它的界面就是网页，插件是 JS、主题是 CSS。若按字面「用 Obsidian 的技术栈」，就与「不再依托 Tauri + Web 套壳」「不要过渡期 WebView 岛」直接冲突。

因此本方案把该决策解释为：**复刻 Obsidian 的视觉语言与交互范式**，具体包括深色配色、无边框自定义标题栏、左侧 ribbon + 侧边栏、中央标签页工作区、可停靠右侧面板、底部状态栏、命令面板、双链 `[[]]`、悬浮预览、可拖拽分屏。实现手段是**原生控件 + 自绘**，不含任何浏览器渲染引擎。

> 项目里已经有现成的 Obsidian 夜间色板（见 §3.1），这不是从零设计，是把已验证的 `site-ui.css` 令牌翻译成原生资源字典。
>
> **若你的本意确实是「换成 Electron」，请立刻指出**——那等于放弃「去 Web 套壳」，本文档 §1、§5、§6、§8 需整体重写。

**澄清二：「mermaid / LaTeX 保留」≠ 保留浏览器 JS 渲染引擎**

`mermaid` 与 `katex` 都是 npm 包，运行依赖 DOM/WebView。零 WebView 环境下不能直接跑。本方案按 **「语法保留、显示效果保留、引擎替换」** 处理：

- 用户写的 ` ```mermaid ` 代码块、`$...$` / `$$...$$` 公式**照常写、照常显示**；
- 渲染改由 **Python 侧的离线富文本渲染服务**输出 SVG，原生 UI 用 SkiaSharp 画矢量；
- **不引入 WebView2 控件，不引入 Electron，不引入带界面的浏览器**；
- 代价是 mermaid 不能保证 100% 语法兼容，§5.7 给出明确的支持子集与不支持清单，这是本决策唯一需要接受的边界。

### 0.3 本方案不做什么

- 不改动现有 2.3.3 工作树的任何业务代码（本次交付是文档，不是代码改动）。
- 不重写 Python 业务层、不新增数据库迁移、不改 36 条迁移 DDL。
- 不做「原生壳 + WebView 岛」的中间版本（决策 5 已否）。
- 不把 `release.json`、README、GitHub 发布纳入本次范围。
- 不替用户决定 mermaid 高级图类型是否必须全兼容（§5.7 列为待确认项，但不阻塞 P0）。

---

## 1. 选型结论

### 1.1 主选：C# / .NET 8 + WPF（XAML）+ SkiaSharp 自绘层

| 层 | 选型 | 理由 |
|---|---|---|
| 窗口 / 控件 | **WPF（.NET 8，XAML）** | `ControlTemplate` / `Style` 可完全重写，自定义窗口 Chrome、无边框深色标题栏、可拖拽分屏、标签页工作区都能 1:1 复刻 Obsidian；这类「高度自定义皮肤」场景 WPF 的自由度高于 WinUI 3 |
| 自绘 | **SkiaSharp + WriteableBitmap / DrawingVisual** | PDF 页面位图、文字层 quad、批注叠层、白板画布、连线路由、SVG 富文本统一走一套渲染管线 |
| PDF 引擎 | **PDFium 原生绑定**（`bblanchon/PDFium` 二进制 + C# P/Invoke 或 `PDFiumSharp`） | 与后端 `pypdfium2` 同源，避免两套引擎渲染差异；后端只负责文字层提取与 PDF 写回 |
| Markdown 解析 | **Markdig**（.NET，支持 GFM 表格 / 任务列表 / 脚注） | 原生侧解析结构，服务端只渲染 mermaid 与公式两类复杂块，职责清晰 |
| 后端 | **保留 Python sidecar**，一期继续 `127.0.0.1 + token + JSON/SSE` | 决策 2；改动最小、风险最低，897 项 pytest 原样作为回归契约 |
| 插件 | **进程外插件 + Named Pipe + JSON-RPC 2.0 + 声明式 UI schema** | 决策 4，见 §6 |
| 富文本 | **Python `rich_content` 服务 → SVG**（Graphviz + mathtext + Pygments） | 决策 3，见 §5 |
| 分发 | **.NET 8 self-contained 单文件 + PyInstaller onedir + NSIS** | 去掉 Tauri 与 WebView2 离线安装器，安装包体积预计显著下降 |

**为什么不是 WinUI 3**：开发文档 §8.4 把 WPF 标为「UI 观感偏旧」，那是默认主题的评价，不是能力上限。本项目要的是 **Obsidian 皮肤而非 Fluent 皮肤**，需要大量控件模板重写；WinUI 3 的默认控件样式覆盖更受限，且要附带 Windows App SDK 运行时。当「复刻第三方深色皮肤」成为首要目标时，WPF 更合适。若后续要求 MSIX 分发或原生 Fluent 动效，可在 P1 结束前切换到 WinUI 3，业务层与 Python 侧无需改动（§2.1 的分层保证这一点）。

**为什么不是 C++ / Rust**：决策 4 要求第一阶段就做插件契约、决策 3 要求保留富文本，两者都需要较快的 UI 迭代与成熟的进程间通信生态；C++/Rust 会把工期从月级推到季度级，且 897 项 Python 回归测试的价值会被稀释。

### 1.2 决策 1 的落地边界

| 复刻项 | 是否复刻 | 说明 |
|---|---|---|
| 深色配色、字体、圆角、阴影、状态栏 | 是 | §3.1 直接取现有令牌 |
| 侧边栏 / ribbon / 标签页 / 命令面板 / 可停靠面板 | 是 | §3.2、§3.3 |
| `[[双向链接]]`、悬浮预览、反向链接 | 是 | 现有 `inline-md.js` 的语义移植到原生 |
| 20~80% 拖拽分屏 | 是 | 现有 `dockRatio` 语义原样保留 |
| **CSS 主题文件、JS 插件、社区主题兼容** | **否** | 这是 Web 扩展机制，与决策 5 冲突；由 §6 的原生插件契约替代 |

### 1.3 决策 2 的落地：Python sidecar 保留

保留 `reader_service` 全部 20+ 服务对象、36 条迁移、FTS5 bigram 检索、OCR 路由、PDF 批注写回、Anki/导图/AI 业务规则，**只去掉它的 `static/` 与 `plugins/` 网页资产**（这两部分不再需要）。

- 一期传输**不动**：仍用 `http.server` + token 鉴权 + JSON/SSE，56 条路由常量原样。原生 UI 只是把「浏览器里的 fetch」换成「.NET 里的 HttpClient」。
- SSE 流（AI 回答、导读流式输出）在 .NET 侧用 `IAsyncEnumerable<string>` / 流式响应读取，语义与现有 `_assistant_stream_event` 一致。
- 二期可选优化：换 Named Pipe + 进程身份校验，去掉明文 token 文件（§2.3）。
- **不采用 pythonnet 进程内嵌入**：会把 Python GIL、OCR 长任务、崩溃域直接耦合进 UI 进程，与「进程外插件崩溃隔离」的设计目标冲突。

### 1.4 决策 3 的落地：新增 `rich_content` 渲染服务

在 Python 侧新增一个**纯函数式渲染模块**（不改现有业务表、不新增迁移）：

```
POST /api/rich-content/render   { "type": "latex" | "mermaid" | "code", "source": "...", "theme": "dark" }
  → 200 { "svg": "<svg .../>", "width": ..., "height": ..., "cache_key": "..." }
```

原生 UI 拿到 SVG 后用 SkiaSharp 光栅化/直接绘制，按 `cache_key` 做内存 + 磁盘缓存。详见 §5。

### 1.5 决策 4 的落地：插件契约在 P0 冻结

插件契约不是 P4 收尾项，而是 **P0 的第一份交付物**：先冻结 `plugin.json` v2、能力清单、JSON-RPC 方法集与 UI schema，再让 P1 的原生骨架按契约实现宿主。这样后续所有 UI 模块从第一天起就长在稳定的扩展点上，不需要二次改造。详见 §6。

---

## 2. 目标架构与进程模型

### 2.1 分层视图

```
┌───────────────────────────────────────────────────────────────────┐
│ Reader.exe  (.NET 8 / WPF，原生窗口，进程内零 WebView)             │
│                                                                   │
│  ┌─────────────┐  ┌──────────────┐  ┌──────────────────────────┐  │
│  │ MainWindow  │  │ NotesWindow  │  │ CardMapPanel / 可停靠面板│  │
│  │ ribbon/侧栏 │  │ 520×720      │  │ dockRatio 0.2~0.8        │  │
│  └──────┬──────┘  └──────┬───────┘  └────────────┬─────────────┘  │
│         └─────────────────┴───────────────────────┘                │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │ 渲染层：SkiaSharp / DrawingVisual                          │   │
│  │  · PdfView（PDFium 位图 + 文字层 quad + 批注叠层）         │   │
│  │  · BoardCanvas（节点 / 连线 / 分组 / 磁吸参考线）           │   │
│  │  · RichBlock（SVG 公式 / mermaid / 高亮代码块）             │   │
│  └────────────────────────────────────────────────────────────┘   │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │ 扩展宿主 ExtensionHost                                     │   │
│  │  · manifest v2 校验 / 能力清单 / 默认拒绝                   │   │
│  │  · Named Pipe + JSON-RPC 2.0 / 崩溃隔离 / Job Object        │   │
│  │  · 声明式 UI schema → 原生控件树                           │   │
│  └────────────────────────────────────────────────────────────┘   │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │ ServiceClient：HttpClient（回环 + token）/ SSE 流式读取      │   │
│  └───────────────────────────┬────────────────────────────────┘   │
└──────────────────────────────┼────────────────────────────────────┘
                               │ 仅 127.0.0.1，不对外监听
                               ▼
┌───────────────────────────────────────────────────────────────────┐
│ reader-service.exe（PyInstaller onedir，无 UI，无 static/plugins） │
│  · 现有 20+ 业务服务对象，规则不变                                │
│  · 【新增】rich_content：mermaid/LaTeX/代码 → SVG                 │
│  · state.sqlite3 / blobs / library / annotated / skills           │
│  · 独占负责 schema 迁移（§4.3）                                  │
└───────────────────────────────┬───────────────────────────────────┘
                                │ Named Pipe + JSON-RPC（与 UI 同机）
                                ▼
┌───────────────────────────────────────────────────────────────────┐
│ 插件子进程（每个插件一个，任意语言：Python / .NET / Node）       │
│  · 不持有窗口句柄，不自己画 UI                                  │
│  · 只通过声明式 UI schema 与宿主交互                           │
└───────────────────────────────────────────────────────────────────┘
```

### 2.2 进程清单与生命周期

| 进程 | 数量 | 启动方 | 退出约束 |
|---|---|---|---|
| `Reader.exe` | 1（单实例） | 用户 | 关闭时先停插件、再停 sidecar；沿用现有 **Job Object kill-on-close** 语义 |
| `reader-service.exe` | 1 | Reader.exe | 随主进程退出；端口与 token 写入 `reader-launch.json` |
| 插件子进程 | 0~N | ExtensionHost 按需拉起 | 独立 Job Object，崩溃不影响主窗；空闲超时自动回收 |

`lib.rs` 里现有的单实例、托盘、窗口尺寸（主窗 1280×860、笔记窗 520×720）、进程清理语义用 Win32 / WPF 等价重写，量很小（原文件约 556 行 Rust）。

### 2.3 传输与握手

一期**完全复用现有握手**，不改 `server.py`：

- sidecar 启动参数沿用 `--port <port> --token <token> --data-dir "D:\LearningTools\Reader" --no-open`；
- 启动成功后写 `D:\LearningTools\Reader\reader-launch.json`，当前实测内容形如：

```json
{
  "url": "http://127.0.0.1:57885/?token=<随机 token>",
  "pid": 48512,
  "ts": 1796795526.5007877
}
```

- 原生 UI 读该文件拿 url + token，`X-Reader-Token` 头鉴权，`_authorized()` / 401 语义原样保留；
- **安全提示**：token 目前明文落盘。一期沿用（避免影响旧版），二期换 Named Pipe + 进程身份校验时一并收紧文件 ACL。

### 2.4 数据所有权边界（关键）

决策 6 说「原生版必须直读现有 `Reader\`」。在保留 Python sidecar 的前提下，正确的落地方式是：

| 数据 | 谁读 | 谁写 | 说明 |
|---|---|---|---|
| `state.sqlite3` 全部业务表 | **仅 Python sidecar** | 仅 Python sidecar | UI 一律走 API，避免双端 SQLite 并发写与迁移竞争 |
| 数据库迁移 | **仅 Python sidecar** | — | 原生版启动**不跑迁移**，见 §4.3 |
| `blobs/**.pdf` 原件 | UI 侧 PDFium 直读 + 后端 pypdf 写回 | 后端 | 文件路径由 API 返回；UI 按 §4.2 的等价规则解析 |
| 图片 / 封面 / `annotated/` | UI 直读显示 | 后端 | 只读，避免双写 |
| 设置 / 快捷键 / config | UI 直读 + API 回写 | 后端 | 保留现有 JSON 结构 |

> 换言之：「直读」= **同一份目录、同一份 SQLite、同一套路径规则、零数据迁移**；不是让两个进程各自打开数据库写。这样既满足决策 6，也避免 §4.3 的 schema 竞争。

---

## 3. Obsidian 视觉语言规范

本节是决策 1 的可执行落地物，直接取项目已验证的 `theme.css` / `_build/site_ui_theme.py` 令牌，不需要重新设计。

### 3.1 色板（两套资源字典）

| 语义 | 亮色（DailyRead 主页） | 深色（**Obsidian 默认夜间**） |
|---|---|---|
| 主强调 | `#1976d2` / `#1565c0` / `#42a5f5` | `#7f6df2`（紫） |
| 窗口底 | 白 / 浅灰 | `#1e1e1e` |
| 面板底 | 浅灰 | `#161616` |
| 卡片 / 输入框底 | 白 | `#202020` |
| 边框 | 浅灰 | `#333333` |
| 正文 | 深灰 | `#dcddde` |
| 次要文字 | 中灰 | `#999999` |
| 圆角 | 12 / 8 / 16 px | 同左 |
| 阴影 | 三档 | 三档（深色下减弱） |
| 字体栈 | `Segoe UI`, `PingFang SC`, `Microsoft YaHei` | 同左 |

**必须保留的三条既有规则**（来自开发文档附录 D）：

1. 主题属性在宿主与子窗口都要镜像（现为 `html[data-theme]` / `body[data-theme]` 双写 → 原生侧改为应用级 `ThemeManager` + 所有窗口订阅）。
2. 深色模式下 **PDF 纸面只压暗、不反色**（现为 `filter: none !important` → 原生侧 PDF 位图不做任何色彩变换）。
3. **批注语义色保持本色**（黄高亮/黄便签不能被主题映射成蓝紫）→ 主题生成器里 `ANNOTATION_TOKENS` 白名单原样移植。

### 3.2 布局骨架

```
┌──┬──────────────┬───────────────────────────────┬──────────────┐
│R │ 左侧栏       │ 标签页工作区                  │ 右侧可停靠   │
│i │ 书架/搜索    │ ┌────┬────┐                    │ AI / 笔记 /  │
│b │ 导图/插件    │ │PDF │    │ ← dockRatio 分屏  │ 卡片导图     │
│b │              │ │    │导图│   20~80% 拖拽     │              │
│o │              │ └────┴────┘                    │              │
│n │              │                               │              │
├──┴──────────────┴───────────────────────────────┴──────────────┤
│ 状态栏：页码 / 缩放 / 书名 / 同步状态 / 主题切换                 │
└────────────────────────────────────────────────────────────────┘
```

- 自定义无边框标题栏（WPF `WindowChrome`），标题栏按钮走原生命中测试；
- `Ctrl+P` 命令面板：命令来源 = 菜单项 + 插件 `contributes.commands` + 设置项；
- 标签页：每本书一个标签，支持中键关闭、拖拽排序（现有「阅读位置」按 revision 保存）；
- 分屏：沿用 `cardmap-layout.js` 的 `dockRatio`（0.2~0.8，步长 0.05，旧 `dockWidth` 像素值按视口迁移），分隔线贯穿全高 + 把手 + 拖动高亮。

### 3.3 交互范式 → 现有功能映射

| Obsidian 范式 | 现有对应 | 迁移方式 |
|---|---|---|
| 文件侧栏 + 搜索 | 书架 + 教材 FTS5 检索 | 侧栏控件 + `/api/books`、FTS 结果列表 |
| 标签页工作区 | 多本书阅读位置 | `TabControl` + revision 状态 |
| 右侧可停靠面板 | 问 AI 浮层（`dock-right/dock-left/float` + 📌 置顶） | `DockPanel` + 布局偏好持久化 |
| 命令面板 | 顶栏「···」折叠代理 / 快捷键 | 统一命令注册表（含插件贡献） |
| `[[双向链接]]` | `inline-md.js` 的 wiki chip + 反向链接 | 原生 `Hyperlink` + 全图扫描 |
| 悬浮预览 | 批注引用回跳、导图节点预览 | 原生 Popup + `focusNodeById()` |
| 图谱 / 白板 | 卡片导图白板 | `BoardCanvas` 自绘 |
| 主题切换 | `theme.css` + `site-ui.css` | `ThemeManager` 切换资源字典 |
| 插件 | 5 个随包插件 | §6 契约 v2 |

### 3.4 569 个 CSS 令牌 → 原生资源字典

现有 `_build/site_ui_theme.py` 做的事是：把 `--t-*` 中性色按亮度吸附到目标色阶、暖金/蓝统一到主色、红绿黄紫批注色保留，再生成 `site-ui.css`。原生化时**改造输出目标，不改造规则**：

```
_build/site_ui_theme.py
   ├─→ static/site-ui.css        （旧版继续用，双版本并存期保留）
   └─→ native/Theme.Obsidian.xaml（新增目标）
        · 569 个令牌 → <Color x:Key="T_..."> / <SolidColorBrush>
        · ANNOTATION_TOKENS 白名单原样输出
        · 亮/暗两套 + 共享尺寸/圆角/阴影资源
```

生成器仍不能手改目标文件；`mapped_value()` 的补 `#` 规则、71 条无效令牌修复逻辑一并保留。

---

## 4. 数据零迁移：直读现有 `D:\LearningTools\Reader\`

### 4.1 实测目录清单（2026-12-09 本机，265 文件 / 1307.6 MB）

| 路径 | 类型 | 实测大小 | 用途 | 原生版处置 |
|---|---|---|---|---|
| `state.sqlite3` | 主库 | 96.8 MB | 36 条迁移后的全部业务表 | **仅 sidecar 读写**，UI 走 API |
| `state.sqlite3-wal` / `-shm` | WAL 伴随 | 12 KB / 32 KB | SQLite WAL | 由 sidecar 独占管理 |
| `state.sqlite3.pre-migration-*.bak` | 备份 | 若干 | 迁移前快照 | 保留不动 |
| `library/index-<hash>.sqlite3` | 教材 FTS5 索引 | 262.3 MB | `unicode61` + bigram 预切分 | 仅 sidecar 读写；**文件名含内容 hash，禁止硬编码**，按目录扫描或读 settings |
| `blobs/<前2位>/<sha256>.pdf` | PDF 原件 | 主体 | SHA-256 去重 | UI 侧 PDFium 直读，后端写回 |
| `annotated/` | 写回后的 PDF | — | `annotation_pdf_sync` 产物 | 直读 |
| `annotation-backups/` | 批注备份 | — | 回滚用 | 保留不动 |
| `covers/` | 封面 | — | 书架缩略图 | UI 直读 |
| `skills/` / `skills-trash/` | 技能包 | — | `default-skills` + 用户装卸 | sidecar 管理 |
| `tmp/` | 上传暂存 | — | `new_upload()` | sidecar 管理 |
| `config.json` | 批注同步配置 | 77 B | `annotation_pdf_sync` / `target` | UI 直读 + API 回写 |
| `settings.json` | 外观/外部书库 | 66 B | `appearance.theme`、`library.root` | 同上 |
| `shortcuts.json` | 快捷键 | 209 B | 用户自定义 | 同上 |
| `reader-launch.json` | 握手 | 138 B | url + token + pid | §2.3 复用 |
| `reader-service.log` | 日志 | 640 KB | 运行日志 | 保留 |
| `_增量备份/` | 本项目热补丁备份 | — | 非业务数据 | 保留不动，不纳入迁移 |

### 4.2 `ManagedPaths` 语义等价实现（必须逐条照搬）

来自 `storage.py`，这四条是数据正确性的核心，漏一条就会「换过书库的用户打开旧书失败」或路径越界：

1. **防越界**：`resolve()` 拒绝绝对路径、拒绝含 `..` 的相对路径，并在 `resolve()` 后再次 `relative_to(root)` 校验（Windows 下 `initialize()` 后要重新 resolve，因为 LocalAppData 虚拟化边界）。
2. **blob 命名**：必须是小写 64 位 SHA-256，落盘为 `<前2位>/<sha256>.pdf` 两级目录；非法摘要直接抛错。
3. **读写不对称（最易踩）**：`blob()` 读路径「**先找外部书库 `library.root`，命中则用；否则回退默认 `blobs/`**」；`blob_target()` 写路径「**只写当前生效的书库**」。换书库目录 = 换「以后新书放哪」，旧书照常打开。
4. **提交去重**：`BlobStore.commit()` 目标已存在就删临时文件并返回 `already_existed=False`；`os.replace` 后 fsync 目录（Windows 下跳过 fsync）。

`settings.json` 当前实测只有 `{"version":1,"appearance":{"theme":"dark"}}`，**没有** `library.root`，说明本机尚未启用外部书库；但代码路径存在，原生版必须等价实现，否则未来启用时会丢书。

### 4.3 SQLite 并发与迁移独占（新增硬约束）

- 原生版 **UI 进程不打开 `state.sqlite3`**，全部业务读写走 sidecar API → 从根上避免双进程写 WAL 的锁竞争。
- **schema 迁移由 sidecar 独占**：原生版启动不执行任何 `MIGRATIONS`，也不新增迁移编号。P0–P4 一律「只读 / 只写现有表」，新字段需求推迟到原生版稳定之后。
- 这样旧 Tauri 版与原生版即便误同时启动，也只是两个 sidecar 进程竞争同一端口（由单实例 + 端口占用检测拦住），不会出现两个进程同时跑 migration 改 `schema_version`。
- 升级/卸载策略沿用 NSIS：`<安装目录>\Reader` **无条件保留**。

### 4.4 验收清单（决策 6 的判定标准）

| # | 验收动作 | 期望 |
|---|---|---|
| 1 | 原生版首次启动，指向现有 `D:\LearningTools\Reader\` | 书架书数、批注数、笔记数、阅读位置与 2.3.3 版**逐项一致** |
| 2 | 打开一本带高亮/便签的书 | 六类批注位置、颜色、锚定页完全一致；PDF 写回文件 `annotated/` 可正常打开 |
| 3 | 教材检索 | FTS5 结果与旧版一致（含中文 bigram 命中） |
| 4 | 卡片导图 | 节点 / 边 / 分组 / `group_id` / 弱引用 MISSING 状态一致 |
| 5 | 外部书库开关（若配置 `library.root`） | 旧书仍能打开、新导入落进新目录（§4.2 第 3 条） |
| 6 | 用旧 2.3.3 安装包覆盖回来 | 数据仍可正常读取（**回退可行**，因为 schema 未变） |

---

## 5. 富文本保留方案：mermaid 与 LaTeX

### 5.1 问题陈述

现有 vendor 清单：`codemirror`、`dompurify`、`highlight`、`katex`、`marked`、`mermaid`、`pdfjs`，全部是浏览器 JS。`server.py` 里还有逐文件白名单专门放行 `/vendor/katex.mjs`、`/vendor/mermaid/mermaid.esm.js`、KaTeX 字体。零 WebView 环境下这些资源既不能加载也不能执行。

### 5.2 「语法保留、引擎替换」架构

```
Markdown 源文本
   │ Markdig（原生侧解析结构）
   ├─ 普通段落/表格/列表/链接 ──→ 原生 RichTextBlock / 控件树
   ├─ fenced code ──────────────→ POST /api/rich-content/render {type:"code"}
   ├─ ```mermaid ───────────────→ POST /api/rich-content/render {type:"mermaid"}
   └─ $...$ / $$...$$ ──────────→ POST /api/rich-content/render {type:"latex"}
                                        │
                                        ▼
                          Python rich_content（离线，无浏览器）
                          · latex   → matplotlib.mathtext → SVG
                          · mermaid → 受限解析 → DOT → Graphviz dot → SVG
                          · code    → Pygments token 流 → SVG/着色指令
                                        │
                                        ▼
                          SVG 文本 + 尺寸 + cache_key
                                        │
                          SkiaSharp（Svg.Skia）→ 原生位图 / 直接绘制
```

**关键点**：整个过程没有任何 WebView2 控件、没有 Electron、没有带界面的浏览器进程；Graphviz `dot` 与 matplotlib 都是原生/纯 Python 组件。

### 5.3 LaTeX → SVG

| 项 | 方案 |
|---|---|
| 引擎 | `matplotlib.mathtext`（纯 Python，输出 SVG path，无需 TeX 发行版） |
| 新增依赖 | `matplotlib`（约 +30 MB 进 PyInstaller 包；若体积敏感，可改用更轻的 `latex2svg` 精简子集，但要打包 TeX 二进制，权衡后选 matplotlib） |
| 覆盖 | KaTeX 常用子集：上下标、分式、根式、求和/积分、矩阵、希腊字母、`\text{}`、`\begin{aligned}` |
| 主题 | `theme=dark` 时用 `#dcddde` 前景；公式色随主题资源字典走，不硬编码 |
| 缓存 | `cache_key = sha256(type + source + theme + font_scale)`，避免每次滚动重排重渲染 |
| 不覆盖 | 需要完整 TeX 宏包的高级语法 → 渲染为「原始公式文本 + 提示」，不静默出错 |

### 5.4 mermaid → DOT → Graphviz SVG

| 项 | 方案 |
|---|---|
| 引擎 | Python 侧自研**受限解析器**把 mermaid 语法翻译成 DOT，`graphviz` 的 `dot.exe` 输出 SVG（原生二进制，随包分发，约几 MB） |
| 新增依赖 | `graphviz` Python 包（仅 wrapper）+ 随包 `dot.exe`；**无 Chromium、无 Node、无 Puppeteer** |
| 主题 | DOT 属性按 §3.1 色板生成（深色底 / 紫强调 / `#333` 边），保证与 Obsidian 观感一致 |
| 交互 | SVG 内节点保留 `data-node-id`，原生侧做命中测试 → 支持点击跳转（对应现有导图引用回跳） |

**支持子集矩阵**：

| 图类型 | P3 首批 | P4 补齐 | 说明 |
|---|---|---|---|
| `flowchart TD/LR`、`graph` | 是 | — | 节点、边标签、子图、样式类 |
| `sequenceDiagram` | 是 | — | 参与者、消息、注释、循环/条件的常用写法 |
| `classDiagram` / `stateDiagram-v2` | — | 是 | 需额外布局适配 |
| `gantt` / `gitGraph` / `sankey` / `pie` / `mindmap` / `timeline` | — | **不承诺** | 见 §5.7 |

### 5.5 其余三项 Web 依赖的替代

| 现有 | 替代 | 备注 |
|---|---|---|
| `marked` | **Markdig**（.NET） | 解析结构在 UI 侧完成，服务端只渲染两类复杂块 |
| `DOMPurify` | **不需要等价物** | 原生侧不渲染 HTML，XSS 面消失；但必须保留「图片只放行同源 `/api/mindmaps/images/`」白名单语义 → 原生 `ImageLoader` 白名单 |
| `highlight.js` | **Pygments**（Python，纯文本 token 流） | 原生 `RichTextBlock` 按 token 着色；或服务端直接出 SVG |
| `CodeMirror 6` | **自研 WPF 编辑器**（`TextBox` + 行号槽 + 语法着色 + 自动保存 500 ms） | 保留现有 500 ms 自动保存、深色光标必须字面 `#ffffff` 的既有修复 |
| `pdf.js` | **PDFium 原生绑定** | 与后端 `pypdfium2` 同源，消除两套渲染差异 |

### 5.6 附带收益

- 白板导出 PNG **不再有 `foreignObject` 污染 canvas 的问题**（现有必须用 `data:` URL 加载 SVG 的坑，见开发文档附录 D 第 2 条）——原生画布直接出图，图片内联逻辑大幅简化。
- 富文本渲染失败不会拖垮 UI 进程：渲染在 sidecar，超时返回占位块即可。

### 5.7 明确边界（本决策唯一需接受的代价）

1. mermaid **不承诺 100% 语法兼容**，§5.4 之外的图类型在首批版本降级为「代码块 + 不支持提示」。
2. LaTeX 覆盖常用子集，不覆盖完整 TeX 宏包。
3. 若你要求 **mermaid 全语法 100% 兼容**，唯一现实路径是 Node + 无头 Chromium 的**离屏渲染 sidecar**（无窗口、无 WebView2 控件、不与 UI 共存），但它会引入 Chromium 二进制与约 150 MB 体积，且精神上接近「还是带了个浏览器」。**本方案默认不走这条路**，需要你单独确认才启用。

---

## 6. 插件契约 v2（第一阶段冻结）

### 6.1 为什么现有契约必须废

现有 5 个插件都是 `index.html` + JS + CSS，靠 `<iframe>` + `postMessage` + `plugin-host.js` 权限白名单运行；`overlay` 类（阅读尺）还依赖宿主 DOM 叠层。零 WebView 环境下 `entry: index.html` 无处加载，`postMessage` 不存在，iframe 沙箱假设不成立。因此插件体系必须换契约，而不是「把网页塞进某个原生容器」。

### 6.2 `plugin.json` v2 字段定义

```json
{
  "schema": 2,
  "id": "reading-ruler",
  "name": "阅读尺",
  "version": "2.0.0",
  "description": "阅读时在正文上浮一条半透明横尺",
  "author": "local",
  "runtime": {
    "kind": "out-of-process",
    "command": "plugins/reading-ruler/runtime.exe",
    "args": ["--pipe", "{pipe_name}"],
    "cwd": "{plugin_dir}",
    "idle_timeout_s": 300
  },
  "surfaces": ["overlay", "window", "selection"],
  "ui": { "mode": "declarative", "schema_version": 1 },
  "capabilities": ["read-own-assets"],
  "contributes": {
    "commands": [
      { "id": "reading-ruler.toggle", "label": "阅读尺：显示/隐藏", "default_shortcut": "Alt+R" }
    ],
    "selection_actions": [],
    "settings": [
      { "key": "reading-ruler-grab-side", "type": "enum",
        "options": ["页面左边", "页面右边"], "default": "页面左边" }
    ]
  },
  "window": { "width": 620, "height": 520, "title": "阅读尺", "resizable": true }
}
```

与 v1 的对照：`entry: index.html` → `runtime.command`；`surface` → `surfaces`；`permissions` → `capabilities`（**取值沿用，见 §6.3**）；新增 `ui.mode`、`contributes`、`runtime`。v1 的 `overlay.grab.left/width`、`selection.actions` 语义保留，改由 `contributes` 与 UI schema 表达。

### 6.3 能力清单（沿用现有权限，不新造概念）

| capability | 现有来源 | 允许范围 |
|---|---|---|
| `annotations:read` | `PERMISSION_RULES` | `GET /api/books`、`GET /api/revisions/<id>/(annotations\|outline\|reading-context)` |
| `outline:read` | 同上 | 目录读取 |
| `mindmap:write` | 同上 | `/api/mindmaps` 全套 GET/POST/PATCH/DELETE |
| `anki:write` | 同上 | `/api/anki/cards` GET/POST/PATCH/DELETE |
| `read-own-assets` | dict/pinyin/reading-ruler | 只读自己插件目录下的资源 |

**三条必须原样保留的语义**（来自 `plugin-host.js`）：

1. **宿主默认拒绝**：规则表没匹配到的一律 `这条接口不对插件开放。`
2. **规则匹配含 query 的完整 path**（正则要留 `(\?|$)` 分支），锚定行尾会漏掉插件拼在 path 里的 `revision_id` 等参数。
3. **方法级校验**：匹配到规则但 HTTP 方法不在 `methods` 里 → 单独报错，不是笼统拒绝。

### 6.4 传输协议

| 项 | 规定 |
|---|---|
| 通道 | Windows **Named Pipe**（`\\.\pipe\learningtools-plugin-<id>-<随机>`），每插件一条 |
| 协议 | **JSON-RPC 2.0**（`request` / `response` / `notification`），UTF-8，单行一帧 |
| 帧上限 | 沿用现有 `_read_json` 语义：默认 64 KB；图片类显式放宽 12 MB（插入）/ 40 MB（导出） |
| 超时 | 请求默认 10 s，长任务（OCR/导出）可声明 `timeout_s`，超时宿主取消并回收子进程 |
| 心跳 | 30 s ping，连续 2 次无响应判定崩溃 |
| 方法集（宿主 → 插件） | `initialize` / `activate` / `deactivate` / `ui.render` / `ui.event` / `selection.action` / `settings.changed` / `shutdown` |
| 方法集（插件 → 宿主） | `host.api`（受 §6.3 能力校验的 API 代理）/ `host.ui.update` / `host.notify` / `host.log` |

### 6.5 UI 呈现：声明式 schema

插件**不持有窗口句柄、不自己画 UI**，只返回控件树描述，宿主渲染成原生控件：

```json
{
  "type": "StackPanel",
  "children": [
    { "type": "TextBlock", "text": "阅读尺", "style": "heading" },
    { "type": "Toggle", "id": "enabled", "label": "显示阅读尺", "bind": "enabled" },
    { "type": "EnumPicker", "id": "side", "bind": "reading-ruler-grab-side",
      "options": ["页面左边", "页面右边"] }
  ]
}
```

- 插件通过 `ui.event` 收到控件事件（`Toggle.changed` 等），由插件决定状态；
- `overlay` 类插件不返回窗口，而是返回**宿主自绘叠层描述**（位置锚点、尺寸、颜色、命中区），由 `PdfView` 的叠层管线统一绘制 —— 这正好复用现有「阅读尺贴 `.page` 真实边界」的修复成果；
- `selection` 类插件通过 `contributes.selection_actions` 贡献右键/选区动作，宿主在选区菜单里生成原生按钮。

### 6.6 安全与隔离

| 机制 | 说明 |
|---|---|
| 最小权限 | manifest 声明 `capabilities`，宿主按 §6.3 逐条校验，默认拒绝 |
| 进程隔离 | 每插件独立 Job Object，崩溃不拖垮主窗；沿用 `lib.rs` 的 kill-on-close |
| 来源校验 | 随包插件只读 `_internal/plugins`；用户插件在 `%APPDATA%\LearningTools\plugins`，同名优先；加载前校验 manifest 签名/哈希 |
| 资源限制 | 子进程内存上限、CPU 时间片、空闲 `idle_timeout_s` 自动回收 |
| 文件访问 | `read-own-assets` 只允许读插件自身目录，宿主做路径 containment（等价 `ManagedPaths.resolve()`） |
| 无脚本执行 | 宿主不解释任何 JS/HTML，声明式 schema 只映射白名单控件类型 |

### 6.7 五个现有插件迁移映射

| 插件 | v1 surface / 权限 | v2 形态 | 可复用资产 |
|---|---|---|---|
| `reading-ruler` | overlay + window / `read-own-assets` | **P1 参考实现**：overlay 叠层描述 + 设置页 | 「页面左/右」开关、`lt-ruler-side-change` 事件语义 |
| `mindmap` | window / 4 项权限 | **P1 参考实现**：window + 声明式工具条 + 原生 `BoardCanvas` | `board-geometry.js` 纯几何、分组/磁吸/双链算法、数据全在 `state.sqlite3` |
| `dict` | window + selection / `read-own-assets` | P4：window + 选区动作 | **273 个词典数据文件全部保留**，只重写查询 UI |
| `pinyin` | window + selection / `read-own-assets` | P4 | 中医术语纠音表、ruby/上标生成逻辑可移植 |
| `anki` | window + selection / `anki:write` | P4 | `genanki` 在 Python 侧已存在，UI 只做表单与 `.apkg` 导出触发 |

### 6.8 P0 / P1 的契约交付物

| 阶段 | 交付 |
|---|---|
| **P0（冻结）** | `plugin-v2.schema.json`（JSON Schema）+ 能力清单 + JSON-RPC 方法集 + UI schema 控件白名单 + 契约测试样例 |
| **P1（落地）** | `ExtensionHost` 实现 + `reading-ruler` / `mindmap` 两个参考插件跑通「启动 → 声明 UI → 事件 → 受控 API 调用 → 退出」全链路 |

---

## 7. 模块迁移映射

| 现有 | 原生对应 | 复用 / 重写 |
|---|---|---|
| `app/src-tauri/src/lib.rs`（556 行） | `App.xaml.cs` + 单实例 + 托盘 + Job Object | 重写（量小） |
| `tauri.conf.json` 窗口 | 主窗 1280×860 / 笔记窗 520×720 / 分屏 | 配置迁移 |
| `构建外壳.py` + `app/dist/index.html` | **删除** | 启动页消失，直接进主窗 |
| `static/index.html` + `app.js` | `MainWindow` + ViewModel 组合根 | 重写（30+ 模块拆分） |
| `pdf-session.js` / `geometry.js` / `reading-display.js` | `PdfView`（PDFium + 页缓存 + 视口） | 算法移植、渲染换引擎 |
| `selection.js` + `foundation.resolve_text_selection` | 原生文本选择控制器 | **最高风险**：竖排判定、quad 命中、跨行合并逐页对比重测 |
| `annotation-*.js` | `AnnotationLayer` 自绘 + 批注面板 | 六类批注 + 写回 marker |
| `assistant-*.js` | `AssistantPanel` + SSE 流式 + 引用回跳 | 布局偏好（dock/float/置顶）保留 |
| `notes-editor.js` / `notes-render.js` | 原生编辑器 + Markdig + RichBlock | 500 ms 自动保存、深色光标 `#ffffff` |
| `cardmap-*.js` / `plugins/mindmap/*` | `CardMapPanel` + `BoardCanvas` | 纯几何算法移植；导出 PNG 直接出图 |
| `inline-md.js` | 原生 `[[]]` 双链 + 反向链接 | 语义移植 |
| `plugin-host.js` + `plugins/registry.py` | `ExtensionHost`（§6） | **契约重做** |
| `theme.css` / `site-ui.css` | `Theme.Obsidian.xaml`（§3.4） | 生成器改输出目标 |
| `server.py` 五个 `do_*` | 原样保留（一期） | 参数校验 / 错误映射全复用 |
| `native_dialog.py` | `IFileSaveDialog`（Win32） | 「另存为 + 取消不留半成品 + 失败回落」语义照搬 |
| `发布安装版.ps1` | 去掉 Tauri / WebView2 离线安装器，保留 PyInstaller + NSIS | 见 §9 |

---

## 8. 分阶段实施路线（进程内零 WebView）

### 8.1 决策 5 的直接后果

开发文档 §8.7 的 P1–P3 曾允许「原生窗口 + 少量 WebView 岛」作为过渡。**决策 5 否决了这一做法**，因此路线改为：

- **按功能垂直切分**：每个模块「做成原生」才上线，未完成的模块在原生版里就是「尚未提供」，而不是「用网页顶着」。
- **双版本并存，而非同进程混用**：旧 Tauri 2.3.3 安装包继续独立维护、独立安装；原生版是另一个安装包。**两个进程之间不共享 WebView2、不互相嵌入**。
- **全程硬禁令**：原生版进程树中不得出现 `msedgewebview2.exe` / WebView2 控件 / Electron / CEF。验收用任务管理器进程树 + 依赖扫描（§9.2）。

### 8.2 阶段表

| 阶段 | 目标 | 交付与验收 | 禁止事项 | 回退 |
|---|---|---|---|---|
| **P0 · 契约冻结** | 导出 56 条路由 + 请求/响应 + SSE 事件 + 错误码为机器可读契约；**冻结插件契约 v2**；冻结数据目录与主题令牌清单 | 契约文档 3 份 + 897 项 pytest 全绿 + `git diff --check` | 不动业务代码 | 纯文档，零风险 |
| **P1 · 原生骨架 + 数据 + 插件** | 原生窗口/托盘/单实例/Job Object；读通现有 `Reader\`；Obsidian 主题资源字典；`ExtensionHost` + 2 个参考插件 | 双击出窗口、退出无残留进程；§4.4 验收 1/6 通过；两个参考插件跑通 §6.8 全链路；任务管理器**无 WebView2** | **不得引入 WebView2** 作为「临时视图」 | 旧 Tauri 包随时装回 |
| **P2 · 核心阅读** | `PdfView`（PDFium + 文字层 quad + 批注叠层）+ 书架 + 阅读位置 + 搜索 + 六类批注写回 | 真实教材导入/翻页/缩放/选字/高亮/写回，与旧版同库逐项对照；§4.4 验收 2/3 通过 | 未迁移模块不塞网页，直接不提供 | 同上 |
| **P3 · 富文本 + 笔记 / AI** | `rich_content` 服务（§5）+ 原生编辑器 + Markdig + `AssistantPanel` SSE | LaTeX/mermaid 首批子集渲染对照通过；笔记双链/自动保存；AI 流式、引用回跳 | 不得用无头浏览器替代 §5 主线（需二次确认） | 同上 |
| **P4 · 导图白板 + 插件全量** | `CardMapPanel` / `BoardCanvas`（分组、磁吸、双链、PNG 导出）+ dict/pinyin/anki 迁移 + 教材检索/导读/练习 | §4.4 全部 6 项通过；5 个插件全跑通；白板导出 PNG 与旧版视觉对照 | 同上 | 同上 |
| **P5 · 打包收尾** | 去 Tauri / WebView2 离线安装器，纯原生 NSIS 包；干净虚拟机装完即用 | 安装 → 直读现有 `Reader\` → 全功能可用；进程树零 WebView2；卸载/升级保留数据 | — | 保留旧版安装包一个版本 |

### 8.3 与开发文档 §8.7 的差异对照

| 项 | 开发文档建议 | 本方案（决策后） |
|---|---|---|
| P1 | 保留 WebView2 作过渡视图 | **禁止**，改为纯原生骨架 + 插件契约 |
| P2/P3 回退 | 未迁移模块走过渡视图 | 未迁移模块**暂不提供**，旧版独立并存 |
| 插件模型 | P4 收尾重写 | **P0 冻结 / P1 落地** |
| 富文本 | 「保留 / 替代 / 降级」待定 | **保留语法、替换引擎**（§5） |
| 过渡岛 | 允许短期共存 | **零容忍** |

---

## 9. 构建、测试与发布

### 9.1 新构建链

```
【去掉】  npm run tauri build / tauri.conf.json / WebView2 离线安装器 / 构建外壳.py
【保留】  PyInstaller onedir（sidecar/reader-service.spec，collect_data_files 不再收 static/plugins）
【新增】  dotnet publish -r win-x64 --self-contained true -p:PublishSingleFile=true
【保留】  NSIS（升级/卸载保留 <安装目录>\Reader）
【新增】  发布安装版.ps1 里增加「检查产物不含 WebView2 / msedgewebview2」的构建门禁
```

`appbase.py` 的 `candidate_bases()` 语义要同步调整：frozen 下 `sys._MEIPASS` 仍指向 `_internal`，但里面不再有 `plugins/`，改为只放 `default-skills/` 与 `rich_content` 所需资源；`find_bundled_dir()` 保留以防回退。

### 9.2 测试策略

| 层 | 策略 |
|---|---|
| Python 后端 | **897 项 pytest 全绿（3 skipped）原样作为回归契约**；新增 `test_rich_content.py`（SVG 输出快照）、`test_plugin_contract_v2.py`（能力校验 / 默认拒绝 / 含 query 的完整 path） |
| 契约一致性 | P0 导出的机器可读契约 ↔ `server.py` 路由常量做自动比对，防止漂移 |
| 文字层 / 选区 | 以 `foundation.overlay()` 的 quad 输出做**黄金数据**，原生侧逐页对比（§7 最高风险项） |
| 数据兼容 | §4.4 六项双端对照（同一 `state.sqlite3`，旧版与原生版分别读） |
| 富文本 | LaTeX/mermaid 样例渲染结果 SVG 快照 + 深色/亮色两套 |
| 主题 | 569 令牌生成结果 ↔ XAML 资源字典逐项比对 |
| **零 WebView 门禁** | 构建后扫描依赖与进程树：`msedgewebview2.exe`、`WebView2Loader.dll`、`electron`、`libcef` 一律失败 |
| E2E | 现有 5 条无需书库的 e2e 作为旧版回归；原生版另建 UI 自动化用例（P2 起） |

pytest 仍走 `408-guided-reader/.venv/Scripts/python.exe -m pytest --basetemp=E:/pt-xxx` 全新短目录（safe-delete 阈值 50 会拦项目内构建目录）。

### 9.3 版本与发布

- 原生版建议从 **3.0.0** 起版（架构代际变更），与 2.3.x 明确区分；`release.json` 仍 v2.2.11，不在本次动。
- 双版本并存期，两份安装包都指向同一 `D:\LearningTools\Reader\`，靠单实例 + 端口占用检测避免同时运行。
- NSIS 升级/卸载保留 `Reader\` 的策略**一字不改**（§4.3）。
- 本次改造未发 GitHub、未改 README、未 commit / push。

---

## 10. 风险与成本

| 风险 | 影响 | 对策 |
|---|---|---|
| **决策 1 理解偏差**（若本意是 Electron） | 整份方案技术选型作废 | §0.2 已明示；动手前再确认一次 |
| **决策 3 的兼容边界** | mermaid 高级图类型显示不全 | §5.4 子集矩阵 + §5.7 明示；要 100% 需单独确认启用离屏 Chromium |
| 文字层 / 选区算法移植 | 扫描件选字、批注锚定、竖排判定全要重测 | quad 黄金数据逐页对比（§9.2） |
| 插件契约第一阶段就做 | 契约若定错，后续所有模块返工 | P0 只冻结不实现，先用 2 个参考插件在 P1 验证再铺开 |
| 零 WebView 导致里程碑颗粒变大 | 首个可用版本比渐进路线晚 | 双版本并存，旧 2.3.3 继续可用；每阶段仍可独立验收 |
| SQLite 双进程 / 迁移竞争 | schema 损坏或旧版回退失败 | §2.4 + §4.3：UI 不开库、sidecar 独占迁移、P0–P4 不新增迁移 |
| 体积 | .NET self-contained + Python + OCR 权重 + matplotlib + Graphviz | self-contained 单文件；OCR 权重按需下载；matplotlib 若超预算可换精简公式渲染器 |
| 工期 | 主体是 37 个 JS（约 15.5k 行）+ 5.4k 行 CSS + 5 个插件 + 富文本栈 | **月级**，按 P1–P5 分阶段验收；对比 2.0 Tauri 化只用 4.5 天，是因为那次前端一行未改 |

**成本构成（相对量级）**：核心阅读视图（PDF + 文字层 + 选区 + 批注）≈ 40%；富文本与笔记 ≈ 20%；卡片导图/白板 ≈ 15%；插件契约与 5 插件 ≈ 15%；骨架/主题/打包 ≈ 10%。Python 业务层 ≈ 0%（决策 2 直接省下最大一块）。

---

## 11. P0 立即可执行清单

纯文档与测试工作，不碰业务代码，可立即开始：

- [ ] 导出 `server.py` 顶部 56 条 `re.compile` 路由常量 → `contracts/http-api.json`（method / path 正则 / 请求体 / 响应体 / 错误码）
- [ ] 导出 SSE 事件清单（AI 流式、导读流式）→ `contracts/sse-events.json`
- [ ] 导出 36 条迁移的表/字段摘要 → `contracts/schema.md`（只读，不新增迁移）
- [ ] 写 `contracts/plugin-v2.schema.json` + 能力清单 + JSON-RPC 方法集 + UI 控件白名单
- [ ] 写 `contracts/data-layout.md`：§4.1 实测目录 + §4.2 四条语义 + §4.3 独占规则
- [ ] 写 `contracts/theme-tokens.md`：569 令牌 + `ANNOTATION_TOKENS` 白名单 + 亮/暗两套
- [ ] 跑基线：`.venv/Scripts/python.exe -m pytest tests -q --basetemp=E:/pt-native-p0`，记录 897 项全绿
- [ ] 建构建门禁脚本骨架：扫描产物中 WebView2 / Electron / CEF 依赖（暂不接入发布流程）
- [ ] **确认 §0.2 两处澄清**、**确认 §5.7 的 mermaid 边界**（这两项确认后 P1 才能开工）

---

## 附录 A · 决策对照表

| 决策 | 直接产物 | 验收方式 |
|---|---|---|
| 1 Obsidian UI | §3 规范 + `Theme.Obsidian.xaml` | 569 令牌比对 + 视觉对照 |
| 2 Python 保留 | §2 分层 + sidecar 不改 | 897 pytest 全绿、56 路由不变 |
| 3 mermaid/LaTeX 保留 | §5 `rich_content` → SVG | 样例快照 + 子集矩阵 |
| 4 插件契约一期 | §6 v2 + P0 冻结 + P1 两参考插件 | 契约测试 + 全链路跑通 |
| 5 零 WebView | §8 硬禁令 + §9.2 门禁 | 进程树 / 依赖扫描零命中 |
| 6 直读 `Reader\` | §4 实测布局 + 语义等价 + 独占规则 | §4.4 六项双端对照 + 旧版回退 |

---

## 附录 B · 关键文件索引

| 用途 | 路径 |
|---|---|
| 现状事实基线 | `SW_Guided_Reader-开发文档-系统架构与原生Windows化.md` |
| 本方案 | `SW_Guided_Reader-原生Windows改造实施方案.md` |
| 后端组合根 | `408-guided-reader/src/reader_service/__main__.py` |
| HTTP 路由 / 静态 / SSE | `408-guided-reader/src/reader_service/server.py`（56 条路由常量） |
| 路径与 blob 规则 | `408-guided-reader/src/reader_service/storage.py` |
| 资源基目录 | `408-guided-reader/src/reader_service/appbase.py` |
| 数据库与 36 条迁移 | `408-guided-reader/src/reader_service/library/database.py` |
| 主题生成器 | `408-guided-reader/_build/site_ui_theme.py` |
| 插件权限规则 | `408-guided-reader/src/reader_service/static/plugin-host.js`（`PERMISSION_RULES`） |
| 插件 manifest v1 | `408-guided-reader/plugins/*/plugin.json` |
| 白板纯几何 | `408-guided-reader/plugins/mindmap/board-geometry.js` |
| 分屏偏好 | `408-guided-reader/src/reader_service/static/cardmap-layout.js` |
| Tauri 外壳 | `app/src-tauri/src/lib.rs`、`app/src-tauri/tauri.conf.json` |
| 打包 | `sidecar/reader-service.spec`、`发布安装版.ps1` |
| 本机实测数据目录 | `D:\LearningTools\Reader\`（265 文件 / 1307.6 MB） |

---

**文档结束**。本方案依据 2026-12-09 的 2.3.3 工作树与用户当日拍板的六项决策撰写；若后续重打包 2.3.4 / 提交 / 发布，请同步核对 §4.1 实测值与 §9.3 版本号策略。
