# SW_Guided_Reader

面向个人学习的 Windows 桌面 PDF 引导阅读器：一边读教材、一边批注提问、一边把知识整理成卡片与笔记，全部学习痕迹可以写回 PDF 原书。

项目由 **Tauri 2 桌面外壳（Reader.exe）** 与 **Python 阅读后端（reader-service）** 组成，安装包完全自包含，目标电脑无需预装任何运行库。

## 功能总览

### 阅读

- **整书 / 单页双视图**，文字层选句引导、页面内搜索、书签大纲、阅读进度自动记录。
- **内置 OCR**：扫描件走随包 RapidOCR-json + PP-OCRv4 权重，纯本地离线，识别后同样支持选字、搜索与批注锚定，无需另装 Umi-OCR。
- **工具栏自适应**：窗口变窄或高 DPI（125% / 150%）下，按钮按优先级收进「···」，不会挤压重叠。

### 批注

- 六类批注：**高亮 / 下划线 / 文本框 / 区域高亮 / 便签 / AI 问答**，预设色 + 自定义取色盘（`#RRGGBB`）。
- 点击批注弹出操作气泡，可**改色、删除**；区域高亮在框内右下角有 `⋯` 角标，点开同样是改色 / 删除。
- 全书批注面板支持**按颜色筛选**（多选取并集）、跳转页码、编辑正文。
- 右侧**抽屉式面板**：批注 / 标记 / 搜索 / AI 四格竖排标签，同一时刻只开一个。

### 卡片导图（2.3 新增）

MarginNote 式知识整理，随包插件形态。

- **批注池拖拽成树**：把批注拖到画布上变成卡片，卡片之间可建父子关系。
- **弱引用批注**：编辑卡片文字不影响原文，按 `@{uuid|文本}` 记录；批注被删除后，引用处显示 `MISSING` 而不是丢内容。
- **树状 ⇄ 白板双模式**：每张图独立切换。白板模式支持自由拖放、拉伸手柄、连线（可加标签）、框选批量移动。
- **卡片成组**：按 Obsidian Canvas 的 `group` 语义——可命名的矩形容器，拖入 / 拖出自动归组，删组只解散不删卡片。
- **面板三形态**：分屏停靠（左右可切、比例 20%~80% 可拖）、悬浮窗、独立窗口；关闭按钮在最右，左边是分屏切换。
- **导出**：整图 PNG、Markdown（含白板关联附录）、快照与撤销重做。
- **与批注实时同步**：在 PDF 里增删改批注，导图侧栏自动刷新，无需重开面板。

### AI 助手

- 针对当前页 / 所选内容提问，支持追问链与多轮上下文。
- **多技能体系**：内置助手 + 自定义技能（`default-skills/` 种子，首启补种到数据目录）。
- **「所选内容存为笔记」**：把选中的渲染内容反向序列化为 Markdown 保存为 AI 批注；PDF 上以 `#00f91a` 绿色高亮标出，点高亮即弹出「保存的 AI 解答」卡片（标题 + 提问 + 回答 + 出处）。
- **保存的 AI 解答会进全书批注列表和卡片导图批注池**，显示的是回答正文（剥掉 Markdown 标记），不是那句提问。
- 模型余额查询、Markdown 渲染（代码高亮 / 表格 / 公式）。

### 笔记

- **两种形态**：Reader 内可拖动 / 缩放 / 置顶的浮层，以及 OS 级置顶的独立小窗。
- **CodeMirror 6 内核**：源码高亮、成对包裹、Enter 自动续行与补闭合、片段补全、工具栏。
- **实时预览**：代码高亮 / mermaid（带向导）/ LaTeX / 任务清单（预览内点勾直接回写源码）/ 表格 / 引用块。
- 自动保存 500ms；导出 `.md`（系统「另存为」自选位置）。

### 教材检索（2.1 新增）

- 把教材 txt 建成本地索引（三档范围，精简档约 250MB），提问时先检索原文片段再作答。
- 回答里的 `[1][2]` 可点开看《书名》· 篇名与原文；没检索到时明确说「本地教材中未检索到相关内容」，不编造书名页码。
- 索引与检索全在本机，只有片段随提问发给你自己配置的模型。

### PDF 注释回写

- 全部批注可写回 PDF 原书成为标准 PDF 注释（AI 笔记生成便签）。
- **镜像语义**：删除 / 修改批注后再次回写，PDF 中的注释同步删除 / 更新；其他工具写入的注释永不动。
- **增量写回**（2.2.9 起）：按批注 id 精确增改删，连续操作 500ms 合并，开书后首次写回前备份一次。
- 也可选择只导出「库内批注副本」，不改原文件。

### 随包插件（5 个）

| 插件 | 能力 |
| --- | --- |
| 中医学词典 | 划词查询 |
| 拼音标注 | 给汉字标拼音 |
| 卡片导图 | 见上文 |
| 阅读尺 | 横向聚焦当前行，滑轨默认贴 PDF 右侧（可切左） |
| Anki 制卡 | 选区制卡 → `Alt+Q` 挖空 → 导出 `.apkg`（guid 幂等，重复导入是更新） |

插件可装可卸可停用；网络请求统一走宿主代理 + 权限白名单（默认拒绝）。第三方可按 `插件开发文档.md` 自行开发并打包分发。

### 界面

- **亮色**对齐 DailyRead 主页（`#1976d2` 蓝白 + 12/8/16px 圆角）。
- **深色**采用 Obsidian 默认夜间配色（`#1e1e1e` 底 / `#dcddde` 字 / `#7f6df2` 紫强调）；PDF 白纸只压暗不反色。
- 主题令牌由 `_build/site_ui_theme.py` 生成 `static/site-ui.css`，**不要手改**。
- 快捷键可自定义（设置 → 快捷键），支持目录 / 高亮 / 下划线 / 笔记 / 问 AI / 文本框 / 区域高亮 / 批注面板 / 笔记抽屉九项，配置存 `shortcuts.json`。

### 数据安全

教材、批注、笔记、AI 对话全部保存在本机；API Key 由使用者在设置页自行填写，只存于 Windows 凭据管理器或环境变量。安装包为空配置、不含任何密钥。

## 安装与升级

- **全新安装**：下载 `SW_Guided_Reader-<版本>-安装包.exe` 双击安装。内置离线 WebView2 与 Python 运行时，无需预装环境；默认装到 `D:\LearningTools`（沿用历史目录以保留既有数据，向导中可改，D 盘不可用时自动回退）。
- **启动**：安装后通过开始菜单或安装目录下的 **Reader.exe** 启动。
- **升级**：下载 `SW_Guided_Reader-<版本>-更新包.zip`，解压后双击「安装更新.cmd」，自动完成关闭程序、覆盖升级与重启。数据目录 `<安装目录>\Reader` 在升级与卸载时均保留。
- **静默安装 / 升级**：安装包支持 `/S`（静默）与 `/UPDATE /S`（原地静默升级）。

> 注意：NSIS 对**同版本号**会跳过 `/UPDATE /S` 静默升级。重新打包同一版本号供他人升级时，需交互式安装（选择「重新安装」），或先升版本号再发。

> GitHub Release 上的资产名会被规整为 ASCII（GitHub 会静默剥离中文），因此下载页显示为 `SW_Guided_Reader-<版本>.exe` 与 `SW_Guided_Reader-<版本>-Update.zip`。

## 系统架构

```
SW_Guided_Reader/
├─ app/                  # Tauri 2 桌面外壳（产物 Reader.exe）
│  └─ src-tauri/
│     ├─ src/            # 外壳：窗口、sidecar 拉起、单实例、数据目录策略
│     ├─ nsis/           # NSIS 安装包模板
│     ├─ binaries/       # 构建时放入 reader-service 后端
│     └─ dist/           # 启动页（由 构建外壳.py 生成）
├─ 408-guided-reader/    # 阅读后端 reader-service（Python）
│  ├─ src/reader_service/# HTTP 服务 + 静态前端（原生 JS）+ 各业务模块
│  ├─ sidecar/           # PyInstaller 打包入口与 spec
│  ├─ default-skills/    # 技能种子（首启补种到数据目录）
│  ├─ plugins/           # 随包插件（dict / pinyin / mindmap / reading-ruler / anki）
│  ├─ ocr-engine/        # 内置 OCR 引擎（RapidOCR-json + PP-OCRv4，约 32MB）
│  ├─ tools/             # 前端 vendor 构建、插件打包脚本
│  └─ tests/ tests-js/ tests-e2e/   # pytest / node --test / Playwright e2e
├─ _build/               # 资源构建脚本（主题令牌生成、技能种子等）
├─ tools/                # 插件源数据 + 插件分包脚本（打包插件包.ps1）
├─ 构建外壳.py            # 启动页母本 index.html → app/dist/index.html
├─ 发布安装版.ps1         # 一键打包：后端 PyInstaller + Tauri + NSIS + 更新包
├─ 发布增量包.ps1         # 基于 git 基线的增量更新包生成
└─ gh_release.py         # 用系统凭据创建 GitHub Release 并流式上传安装包
```

运行时的调用链：**Reader.exe（Tauri）→ 拉起 reader-service.exe（PyInstaller sidecar，随机端口）→ WebView2 加载服务端 Web UI**。后端把带 token 的访问地址写入数据目录 `reader-launch.json`，外壳读到 READY 后跳转；后端进程随主窗口退出。

### 关键模块

| 模块 | 说明 |
| --- | --- |
| `annotation-ui.js` | PDF 上的批注渲染与点击交互（高亮 / 区域 / 便签 / AI 笔记） |
| `annotation-panel.js` | 全书批注列表、改色删除气泡、颜色筛选 |
| `annotation-display.js` | 批注的展示口径（徽标、正文预览，AI 解答取回答而非提问） |
| `cardmap-panel.js` / `cardmap-layout.js` | 卡片导图面板的停靠 / 悬浮 / 分屏与偏好 |
| `plugins/mindmap/canvas.js` | 导图画布：树状布局、白板模式、批注池、详情栏 |
| `assistant-layout.js` | 问 AI 面板的停靠 / 浮层 / 置顶偏好 |
| `plugin-host.js` / `plugin-overlay.js` | 插件宿主：iframe 隔离、请求代理、权限白名单、浮层定位 |
| `settings-ui.js` | 设置面板（通用 / 插件 / 技能 / AI / 快捷键 / 关于） |
| `toolbar-fit.js` | 工具栏自适应折叠 |

## 从源码构建

依赖：Node.js 22+、Rust（stable，MSVC）、Python 3.12（建议用 `408-guided-reader/.venv` 并安装其 `pyproject.toml` 依赖）。

```powershell
# 1) 生成启动页（app/dist/index.html）
python 构建外壳.py

# 2) 前端 vendor（CodeMirror 6 / highlight.js / mermaid 单文件 ESM，改动前端依赖后重跑）
#    在 408-guided-reader/ 内
node tools/build-editor-vendor.mjs
#    新增的 vendor 文件必须登记到 server.py 的 /vendor/ 白名单，否则 503

# 3) 主题令牌（改过 theme.css 或 _build/site_ui_theme.py 后重跑）
408-guided-reader\.venv\Scripts\python.exe _build\site_ui_theme.py

# 4) 一键打包（后端 PyInstaller → Tauri/NSIS → 成品\安装版\）
powershell -ExecutionPolicy Bypass -File .\发布安装版.ps1
#    沿用当前版本号；升版本用 -Version 2.3.4
#    只改前端可加 -SkipSidecar 跳过 Python 重建

# 产物：
#   成品\安装版\SW_Guided_Reader-<版本>-安装包.exe
#   成品\安装版\SW_Guided_Reader-<版本>-更新包.zip
```

插件单独打包分发（产物在 `成品\插件包\`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\打包插件包.ps1                 # 全部
powershell -ExecutionPolicy Bypass -File .\tools\打包插件包.ps1 -Only anki      # 指定
```

内置 OCR 引擎源码在 `408-guided-reader/ocr-engine/RapidOCR-json/`（约 32MB，含模型权重），打包时整目录带入 `_internal/ocr-engine/`；来源与许可见该目录下 `来源与许可证.md`。

发布到 GitHub Release（使用 Windows 凭据管理器中的 GitHub 凭据，token 不落盘）：

```powershell
408-guided-reader\.venv\Scripts\python.exe gh_release.py
```

## 开发与测试

```powershell
# 后端（在 408-guided-reader/ 内）
.venv\Scripts\python.exe -m pytest tests/ -q --basetemp=E:/pt-tmp

# 前端逻辑（node --test）
node --test tests-js/*.test.js

# e2e（Playwright）。自带 static server 与 API 桩、无需书库的几条：
node tests-e2e/cardmap-panel.mjs
node tests-e2e/cardmap-features.mjs
node tests-e2e/cardmap-board.mjs
node tests-e2e/ruler-page-edge.mjs
node tests-e2e/assistant-panel-layout.mjs

# 真机链路：先起服务，再用浏览器打开带 token 的地址
.venv\Scripts\python.exe -m reader_service --port 8899 --data-dir D:/LearningTools/Reader --no-open
# → 终端输出 READY http://127.0.0.1:8899/?token=...

# 前端外壳（在 app/ 内）
npm run tauri dev
npm run tauri build
```

### 本地调试的两个坑

1. **端口双监听**：反复启停服务后，旧进程可能没退干净，`8899` 上有两个进程同时 LISTENING，请求随机落到旧实例，表现为 `401 Unauthorized` 或页面白屏。排查：`netstat -ano | findstr :8899`，只应有一行。
2. **插件资源缓存**：代码类（`.js/.mjs/.css/.html`）走 `no-store`，改完普通刷新即生效；数据类（`.json`/字体/图片）缓存 1 小时。改插件代码却看不见变化时，先确认服务是否真的返回了新内容。

## 数据与隐私

| 内容 | 位置 |
| --- | --- |
| 教材、批注、笔记、AI 归档、进度 | `<安装目录>\Reader\`（升级与卸载保留） |
| 教材检索索引 | `<安装目录>\Reader\library\index-<hash>.sqlite3`（精简档约 250MB，设置页可一键清理，不动教材原文） |
| 随包插件状态 | `<数据目录>\plugins-state.json` |
| 快捷键配置 | `<数据目录>\shortcuts.json` |
| AI 服务凭据 | Windows 凭据管理器 / 环境变量（可选 `.env`） |

本机数据不上传任何服务器；AI 请求直接发往使用者自己配置的模型服务。

## 版本

当前版本 **2.3.3**。

- **2.3.3** — 卡片导图四项能力补全：选中卡片成组与整组移动、分屏比例 20%~80% 可拖、Markdown 预览支持 `[[]]` 双向链接与插图、白板导出 PNG。
- **2.3.2** — 界面统一：亮色对齐 DailyRead 主页、深色改为 Obsidian 默认夜间；文字层高亮 / 便签在深色下保持原色，PDF 只压暗不反色；工具栏改为流式布局 + 自适应折叠，修复高 DPI 下文字挤压重叠。
- **2.3.1** — 白板画布：树状 ⇄ 白板双模式、独立关联边、连线标签、空白落点新建、卡片自由拉伸、框选批量移动、Obsidian Canvas 式分组。
- **2.3.0** — 卡片导图插件：批注池拖拽成树、弱引用批注（删除后显示 MISSING）、快照与撤销重做、面板分屏 / 悬浮 / 独立窗口三形态。
- **2.2.11** — 深色模式下笔记编辑器光标改纯白。
- **2.2.10** — Markdown 笔记编辑器重做：CodeMirror 6 源码编辑器 + 独立预览（代码高亮 / mermaid / LaTeX / 任务清单点勾回写），主形态改为可拖动 / 缩放 / 置顶的浮层，独立小窗新增 OS 级置顶。
- **2.2.9** — 批注写回改为增量（按批注 id 精确增改删，500ms 合并，开书后首次写回前备份一次）。
- **2.2.8** — 新增 Anki 制卡插件。
- **2.2.7** — 五个随包插件可独立打包分发，新增 `插件开发文档.md`。
- **2.2.6** — 新增思维导图插件。
- **2.2.0 – 2.2.5** — 插件宿主打磨：窗口 / 选区 / 浮层三种形态、宿主请求代理与权限白名单、安装卸载停用、深色兼容。
- **2.1.0** — 教材检索（SQLite FTS5 + 中文 bigram、三档构建粒度、带页码注入 AI 上下文）。
- **2.0.0** — Tauri 单一应用架构（外壳 + Python sidecar）、批注全类型写回 PDF、AI 助手与 Markdown 笔记、词典 / 拼音插件、完全自包含安装包。

更早的独立平台版本已停止维护，本仓库自 2.0.0 起以全新历史维护。
