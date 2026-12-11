# SW_Guided_Reader 开发文档

> **基线版本**：工作树 `2.3.3`（2026-12-09）｜`release.json` 仍指向 `v2.2.11`｜当前分支未 commit / push
> **文档目的**：完整盘点现有系统的**架构、功能、核心代码与运行逻辑**，作为下一步「**从 Web + Tauri 套壳改为原生 Windows 桌面应用**」的重写依据与资产清单。
> **配套文档**：`README.md`（功能总览与安装）、`插件开发文档.md`（插件协议）、`界面统一-说明.md`、`卡片导图-实施方案.md`、`白板画布-实施方案.md`、`Tauri2.0单一应用可行性方案.md`（历史选型）、`408-guided-reader/docs/PRODUCT.md` / `DEVELOPMENT.md`。
> **约定**：文中路径以仓库根 `SW_Guided_Reader/` 为基准；未特别说明时「后端」指 Python `reader-service`，「前端」指 `src/reader_service/static/`，「外壳」指 `app/src-tauri/` 的 Rust/Tauri 程序。

---

## 目录

| 章 | 内容 |
|---|---|
| 0 | 文档说明与版本基线 |
| 1 | 系统总览：架构、进程、启动时序、目录结构 |
| 2 | 功能模块全清单 |
| 3 | 后端核心代码与逻辑 |
| 4 | 前端核心代码与逻辑 |
| 5 | Tauri 外壳核心代码 |
| 6 | 关键数据流与时序 |
| 7 | 构建、测试、发布与运维 |
| 8 | **面向原生 Windows 化的资产盘点与迁移建议** |
| 附录 | API 速查 / 迁移速查 / 文件索引 / 已知约束 |

---

## 0. 文档说明与版本基线

### 0.1 当前代码状态（写文档时的事实）

| 项目 | 状态 |
|---|---|
| 工作树版本号 | `2.3.3`（`app/src-tauri/tauri.conf.json`、`Cargo.toml`、`app/package.json`、`src/reader_service/__init__.py`） |
| 本机已安装 | `D:\LearningTools`，注册表 `DisplayVersion=2.3.3` |
| 已发布 GitHub | 仅到 `v2.2.11`，`release.json` 未改，README 版本段仍写 2.2.11 |
| 未打包的累计改动 | 2.2.12 问 AI + 工具栏、2.3.0 卡片导图、2.3.1 白板画布、2.3.2 界面统一 4 项、2.3.3 卡片导图四项 + 后端 API |
| 今日追加修复 | 「导出图片显示图片数据不合法」：`_read_json` 默认 64KB 上限误拒大 data URL，已改并**只替换本机 `reader-service.exe`**；`成品/安装版/*-2.3.3-*` 安装包内仍是旧后端 |
| 已废弃方向 | `_Sync`（双机共读）、`_Account`（账户模式 / 多端 / 平板）实验副本已冻结，不参与任何设计 |

### 0.2 产品原则（决定了很多架构取舍）

1. **原 PDF 是主体**：OCR、目录、知识点、导读、AI、习题都是叠在原书周围的辅助层；机器生成内容不能替代原文。
2. **本地优先**：教材、批注、笔记、AI 归档、索引全部留在本机；AI Key 只存 Windows 凭据管理器 / 环境变量，安装包为空配置。
3. **AI 失败不阻塞阅读**：没有密钥、模型超时、检索无结果时，原书与已有批注照常可用。
4. **来源可回跳**：回答里的引用、批注、导图节点都能带用户回到原 PDF 的具体页与位置。
5. **最小侵入**：历史上每次改造都刻意压低对既有 Python 后端与 `static/` 的侵入（2.0 Tauri 化时后端 100% 保留，见 `Tauri2.0单一应用可行性方案.md`）。

### 0.3 术语

| 术语 | 含义 |
|---|---|
| `revision` | 一本书的一个 PDF 源版本（`book_source_revisions`），批注、OCR、进度都挂在它下面 |
| `foundation` | 一页的机器层：渲染像素 + OCR 文字行 + quad 几何 + 搜索索引 |
| `blob` | 原 PDF，按 SHA-256 分目录存放在 `blobs/ab/<sha>.pdf`，同书重复导入去重 |
| `sidecar` | 被 Tauri 拉起的 `reader-service.exe` 子进程（PyInstaller onedir） |
| `READY` | 后端启动完成打到 stdout 的 `READY http://127.0.0.1:<port>/?token=...` 行 |
| `surface` | 插件的界面形态：`window` / `selection` / `overlay` |
| `CANVAS` | 卡片导图的白板布局模式（migration 36），区别于树状 `layout_mode` |

---

## 1. 系统总览

### 1.1 当前是「三层 + 一个本地 HTTP 环」

```
┌──────────────────────────────────────────────────────────────┐
│ Reader.exe  — Tauri 2 / Rust / WebView2                       │
│  · 主窗口 main：app/dist/index.html（启动页）                  │
│  · 窗口 reader（1280×860）/ notes（520×720，OS 级置顶可开）   │
│  · 单实例、系统托盘、关闭=隐藏、Job Object 兜底回收子进程      │
│  · 命令：open_reader / reader_url / reader_status /            │
│          open_notes / set_notes_always_on_top                  │
└───────────────────────┬──────────────────────────────────────┘
                        │ ① spawn 子进程，传 --port / --data-dir / --no-open
                        │ ② stdout 逐行读，解析 "READY <url>"（90s 超时）
                        │ ③ 把带 token 的 URL 交给 WebView 导航
                        ▼
┌──────────────────────────────────────────────────────────────┐
│ reader-service.exe — Python 3.12 / 标准库 http.server         │
│  · ThreadingHTTPServer，仅监听 127.0.0.1:<随机端口>           │
│  · handler_factory() 注入 20+ 个业务服务对象                  │
│  · 同一进程同时提供 /api/* JSON、SSE 流、静态资源、插件资源    │
│  · 数据目录：<安装目录>\Reader\（state.sqlite3 + blobs/ + …）  │
└───────────────────────┬──────────────────────────────────────┘
                        │ HTTP + Cookie/Token（同源）
                        ▼
┌──────────────────────────────────────────────────────────────┐
│ WebView2 内的 Web UI — 原生 ES Module，无框架、无运行时构建    │
│  · static/index.html + 37 个 .js（约 15.5k 行）+ CSS（约 5.4k 行）│
│  · pdf.js 渲染 PDF 到 <canvas>，DOM/SVG 叠文字层与批注         │
│  · 5 个随包插件以 <iframe> 加载，postMessage 通信              │
└──────────────────────────────────────────────────────────────┘
```

**关键认知**：当前不是「C/S 应用」而是「**本机浏览器应用被装进桌面板**」。所有业务逻辑在 Python，所有界面与交互在 WebView2，两者之间只有 `http://127.0.0.1` 的 JSON/SSE 与静态文件；Tauri 本身只负责进程、窗口与托盘。这正是用户希望去掉的「套壳」结构。

### 1.2 启动时序（逐步）

| 步 | 位置 | 动作 |
|---|---|---|
| 1 | `app/src-tauri/src/main.rs` → `lib.rs::run()` | 注册 `tauri-plugin-single-instance`、`ReaderState`、5 个 `#[tauri::command]`、托盘、窗口关闭事件 |
| 2 | 启动页 `app/dist/index.html` | 调 `reader_url()`（Tauri invoke），进入 `ensure_reader_running` |
| 3 | `ensure_reader_running` | `start_lock` 串行化；若已有 URL 且端口仍通，直接复用；否则 `kill_stale` |
| 4 | `sidecar_dir()` | 在 `resource_dir()/reader-service/` 找 `reader-service.exe`，开发模式回退 `src-tauri/binaries/` |
| 5 | `free_port()` | Rust 绑定 `127.0.0.1:0` 拿空闲端口（注意：拿到后释放，存在极小竞态） |
| 6 | `pick_data_dir()` | 优先级：环境变量 `GUIDED_READER_DATA_DIR` → exe 旁 `Reader/`（便携） → `%APPDATA%\LearningTools\Reader` |
| 7 | `Command::spawn` | 传 `--port <port> --data-dir <dir> --no-open`；`PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`；`CREATE_NO_WINDOW`；`GUIDED_READER_DEFAULT_SKILLS_DIR` |
| 8 | `bind_kill_on_close_job` | Windows Job Object + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`：主进程被强杀也回收 sidecar |
| 9 | `pump_output` | 两条线程按字节 `read_until(b'\n')` + `String::from_utf8_lossy` 排空 stdout/stderr，写 `Reader/reader-service.log`（>4MB 轮换） |
| 10 | Python `__main__.main()` | 装配 20+ 服务 → 打印 `READY <url>` → 写 `reader-launch.json` → `serve_forever(0.2)` |
| 11 | Rust 收到 READY | 存进 `ReaderState.url`，`open_reader_window()` 用 `WebviewUrl::External` 导航；主窗口启动页自己 `location.replace(url)` |
| 12 | 退出 | `RunEvent::Exit` → `stop_reader()` → kill + wait；托盘「完全退出」才走 `app.exit(0)`，关闭按钮只 `window.hide()` |

**安全边界**：URL 里带一次性 `token`（`secrets.token_urlsafe(32)`），`_authorized()` 校验 `X-Reader-Token` 头或 cookie；匿名裸地址不能创建会话；服务重启后旧会话失效。前端会清理地址栏里的凭证。

### 1.3 目录结构（完整）

```
SW_Guided_Reader/
├─ app/                                  # Tauri 外壳
│  ├─ dist/index.html                    # 由 构建外壳.py 生成的启动页
│  ├─ package.json                       # 仅 tauri CLI + 版本号
│  └─ src-tauri/
│     ├─ src/lib.rs / main.rs            # 全部 Rust 逻辑（约 556 行）
│     ├─ tauri.conf.json                 # 窗口、资源、NSIS、离线 WebView2
│     ├─ Cargo.toml / Cargo.lock
│     ├─ binaries/reader-service/        # 构建时放入 PyInstaller 产物
│     ├─ nsis/installer.nsi              # 默认装 D:\LearningTools、升级保留 Reader/
│     ├─ windows/hooks.nsh
│     └─ capabilities/default.json
├─ 408-guided-reader/                    # 后端 + 前端 + 插件 + 测试
│  ├─ src/reader_service/
│  │  ├─ __main__.py                    # 启动装配、READY、启动文件
│  │  ├─ server.py                      # HTTP 分派（约 3790 行，5 个 do_* 方法）
│  │  ├─ storage.py                     # ManagedPaths / BlobStore / 路径防穿越
│  │  ├─ appbase.py                     # frozen 下 sys._MEIPASS 资源定位
│  │  ├─ settings_store.py              # settings.json
│  │  ├─ native_dialog.py               # Win32 comdlg32 另存为
│  │  ├─ library/                       # 书库：database.py(迁移) / service / repo / projections
│  │  ├─ foundation/                    # PDF 渲染 + OCR + 文字层 + 搜索 + 选区几何
│  │  ├─ annotation/                    # 批注 + PDF 注释增量写回
│  │  ├─ assistant/                     # 上下文 / 历史 / 技能 / 服务
│  │  ├─ knowledge/ learning/ teaching/ outline/ progress/ jobs/ skills/
│  │  ├─ textbooks/                     # FTS5 教材检索（chunker/extract/store/retriever/citations/service）
│  │  ├─ mindmap/  anki/                # 卡片导图 / Anki 制卡 服务
│  │  ├─ plugins/                       # PluginRegistry（manifest 校验、装卸停用）
│  │  ├─ agent_runtime/                 # Provider 适配、凭据、余额、stream
│  │  ├─ notes.py / export_md.py / markdown_repair.py / saved_explanations.py
│  │  ├─ *_schema.py                    # 各特性表的 DDL（12~36 号迁移引用）
│  │  ├─ static/                        # Web UI：index.html / notes.html / 37 js / CSS / vendor
│  │  └─ assistant/skills/              # 内置技能 SKILL.md
│  ├─ plugins/                           # 5 个随包插件（dict 273 文件 / pinyin / mindmap / reading-ruler / anki）
│  ├─ default-skills/                    # 首启补种技能（yixue-zonghe）
│  ├─ ocr-engine/                        # RapidOCR-json + PP-OCRv4 权重（约 32MB）
│  ├─ sidecar/reader-service.spec + entry.py   # PyInstaller onedir 配置
│  ├─ tools/                             # build-editor-vendor.mjs 等
│  ├─ tests/ (54 个 py) / tests-js/ (49) / tests-e2e/ (78)
│  └─ pyproject.toml / package.json
├─ _build/                              # 一次性资源构建脚本（词典、主题生成器 site_ui_theme.py）
├─ tools/                               # 插件源数据 + 打包插件包.ps1
├─ 构建外壳.py                          # index.html → app/dist/index.html
├─ 发布安装版.ps1                       # 一键：版本号 → PyInstaller → Tauri → NSIS → 两个产物
├─ 发布增量包.ps1 / gh_release.py
├─ release.json                         # GitHub Release 清单（仍 v2.2.11）
└─ 成品/安装版/                         # 各版本安装包与更新包（被 git 忽略）
```

---

## 2. 功能模块全清单

### 2.1 书库与 PDF 阅读

| 功能 | 说明 | 主要落点 |
|---|---|---|
| 导入 PDF | 校验 PDF / 页数 / 几何，SHA-256 去重，≤2GB，落 `blobs/ab/<sha>.pdf` | `library/service.py::intake`、`storage.py::BlobStore.commit` |
| 书架 | 书列表、封面（pypdfium2 渲染首屏）、删除（软状态 DELETING/DELETE_FAILED） | `LibraryService.list_books/cover_png/delete_book` |
| 阅读显示 | 适应宽度 / 整页 / 正文 / 柔和纸色、50–400% 缩放、竖屏模式、缩放百分比可直接编辑 | `reading-display.js`、`geometry.js`、`pdf-session.js` |
| PDF 渲染 | 前端 pdf.js（`/vendor/pdf.mjs`）画到 canvas；后端 `pypdfium2` 负责封面、裁图、OCR 取图 | `foundation/service.py::_extract` |
| 文字层与选区 | OCR 行的 quad 几何投影到页面坐标，支持竖排判定、选字、搜索高亮 | `foundation/service.py::resolve_text_selection`、`selection.js` |
| 页面内搜索 | 归一化文本后再匹配（中文兼容），返回页码 + 命中区间 | `FoundationService.search` + `_search_match_ranges` |
| 目录 / 书签 / 页码标签 | 大纲导入 PDF 书签、页标签映射、章节证据修复 | `outline/` |
| 阅读进度 | 每 revision 一条 `reading_positions`，保存页 + 归一化偏移 + zoom | `progress/reading.py`、`LibraryService.save_position` |
| 内置 OCR | RapidOCR-json + PP-OCRv4，纯本地；扫描件也能选字/搜索/批注锚定 | `foundation/rapid_ocr.py`、`ocr_backend.py`、`ocr-engine/` |

### 2.2 批注与 PDF 回写

- 六类：高亮 / 下划线 / 文本框 / 区域高亮 / 便签 / AI 问答批注；预设色 + 自定义 hex 取色盘（`migration 31`）。
- 批注面板：筛选、置顶、跳转；`annotation-ui.js` / `annotation-panel.js` / `annotation-display.js`。
- **增量写回**（2.2.9）：`PdfAnnotationSync.apply_changes(pdf, upserts, deletions)` 按批注 id 精确增删改，**只动带 Reader marker 的注释**，其他工具写的注释永不修改；连续操作 500ms 合并；每次打开书后首次写回前备份一次 PDF（保留最近 3 份）。
- AI 笔记写回 PDF 时生成「AI」徽标便签；镜像语义——库内删除/修改后再次回写会同步删/改。
- 也可只导出「库内批注副本」，不动原文件。

### 2.3 AI 助手与技能

- 问 AI：针对当前页 / 选区 / 视觉框选区域提问，SSE 流式返回，支持追问链；回答按 Markdown 渲染（代码高亮 / mermaid / LaTeX / 任务清单 / 表格 / 引用块）。
- Provider：`deepseek` 与智谱（OpenAI 兼容适配），Key 存凭据管理器；模型列表只列 `configured=true`；余额由 `agent_runtime/balance.py` 提供（Key 不回前端、禁重定向、缓存 300s、best-effort）。
- 技能体系：`skills/registry.py` 扫描 SKILL.md frontmatter、启用开关、首启从 `default-skills/` 补种；`assistant/skill.py` 按触发词装配。
- 教材检索注入：提问前先检索本地教材片段，带《书名》· 页码注入上下文，回答标 `[n]` 可点开原文；无命中明确说「本地教材中未检索到相关内容」，不编造。
- 布局：`assistant-layout.js` 支持 `dock-right/dock-left/float`，浮层可拖缩放 + 📌 置顶；`assistant-history-ui.js` 归档。
- 视觉区域：`visual-selection.js` 在原页框选公式/图表 → 裁图进 Assistant → 松手后清除选框恢复阅读。

### 2.4 教材检索（2.1）

- 把挂载的中医资料目录 txt 建 SQLite FTS5 索引，`unicode61` + bigram 预切分（`detail=none, columnsize=0`），中文两字词可命中。
- 三档构建粒度（精简约 250MB）、增量构建、后台线程、可一键清理；索引落 `Reader/library/index-<hash>.sqlite3`。
- `textbooks/store.py::IndexStore.match/fetch_chunks`、`retriever.py` 命中重排、`citations.py` 出处渲染。

### 2.5 导读 / 知识点 / 学习记忆 / 练习

- Reading Guide（章节导读，SSE 草稿流）、Inline Teaching（原文旁补逻辑）、Knowledge Map / KP、Master 持续学习、Learning Memory（用户明确保留的回答、已保存解释、收藏习题）。
- Practice：按目录 + OCR + 原书答案保守生成同结构教材的 A/B/C/D 单选题，程序对照官方答案判题，Hint 不含答案解析，复盘可进 Master Review。不做自动掌握状态推断。
- 这些是历史主线的能力，代码在 `teaching/`、`knowledge/`、`learning/`、`memory.py`、`jobs/worker.py`。

### 2.6 笔记

- `NotesService`（migration 32）：笔记 CRUD、置顶、按书关联、标题从正文推导、导出单篇 / 全部 `.md`。
- 编辑器：CodeMirror 6（vendor 由 `tools/build-editor-vendor.mjs` 产出）+ 独立预览（marked / DOMPurify / highlight.js / katex / mermaid），预览内点任务清单回写源码，自动保存 500ms。
- 两种形态：Reader 内可拖缩放置顶浮层（`notes-editor.js` / `notes-render.js`），以及 Tauri 独立小窗 `notes.html`（`open_notes` 命令 + OS 级置顶）。深色光标必须字面 `#ffffff`。

### 2.7 卡片导图与白板（2.3.x 主线）

- 入口：顶栏「···」菜单 / 选区 / `Alt+M` / `Alt+C`；面板由 `cardmap-panel.js` + `plugin-host.js::openPanel()` 非模态承载。
- 分屏：`dockRatio` 0.2~0.8（步长 0.05），`--cardmap-width: calc(var(--cardmap-ratio) * 100vw)`，拖分屏线按视口换算；停靠时 `body.cardmap-dock-open/-left` 让 `#reader` 真收窄。
- 成卡：先 `saveAnnotation()` 再建导图节点；弱引用 `@{uuid|文本}`，批注删除后节点显示 MISSING 而不丢；快照 `{nodes,edges,groups}` 支持撤销重做。
- 白板（migration 36）：自由坐标 `x/y/w/h`、独立连线 `mindmap_edges`、分组 `mindmap_groups`；边/组只对 `graph_id` 级联，删节点由 `delete_node()` 显式清边。
- 四项新功能：选中已有卡片成组并整组移动（含连线、不改布局）、20~80% 分屏、Markdown 预览 + `[[标题]]` 双向链接 + 插入图片、白板导出 PNG。
- 导出 PNG：`canvas.js::exportBoardImage()` 序列化 `#canvas`（含 `foreignObject` 卡片）→ 内联 `:root` 变量与 `<style>` → 图片转 data URL → 按内容包围盒裁剪 → 2× 清晰度 → `POST /api/mindmaps/{id}/export-image` 交后端 `ask_save_path()` 写盘。

### 2.8 Anki 制卡

- 选区 → 制卡 → `Alt+Q` 挖空（`{{cN::文字::提示}}`，服务端 `anki/cloze.py` 校验括号配对、组号 1–99、无嵌套）→ 导出 `.apkg`（`genanki`，guid 幂等，重复导入是更新）。
- 权限 `anki:write`；插件 `plugins/anki/`。

### 2.9 插件体系

| 插件 | id | surface | 权限 | 作用 |
|---|---|---|---|---|
| 中医辞典 | `dict` | window + selection | `read-own-assets` | 划词查词典（273 个数据文件，约 161MB） |
| 拼音标注 | `pinyin` | window + selection | `read-own-assets` | 选区注音 |
| 卡片导图 | `mindmap` | window（面板形态） | `annotations:read` / `outline:read` / `mindmap:write` / `anki:write` | 导图 + 白板 |
| 阅读尺 | `reading-ruler` | overlay + window | `read-own-assets` | 页上透明浮层，聚焦当前行 |
| Anki 制卡 | `anki` | window + selection | `anki:write` | 制卡导出 |

- 两个根：`_internal/plugins`（随包只读）与 `%APPDATA%\LearningTools\plugins`（可装卸，同名优先）；状态写 `plugins-state.json`。
- 宿主代理**默认拒绝**：路径命中规则 + 方法合法 + manifest 声明权限三者齐全才放行；规则匹配**含 query 的完整 path**。
- 三种形态：模态/面板窗口、选区动作、正文浮层。协议详见 `插件开发文档.md`。

### 2.10 设置、主题与界面统一

- 设置：AI Key、Provider、快捷键（6 个动作，`shortcuts.json`）、书库目录、OCR、插件、教材索引、批注写回开关。
- 主题：`theme.css` 定义 `--t-*` 令牌；亮色 = DailyRead 蓝（`#1976d2` 系），深色 = Obsidian 夜间（`#1e1e1e` / `#7f6df2`）；PDF 白纸只压暗不反色，批注语义色（黄高亮/黄便签）保留本色。
- `static/site-ui.css` 由 `_build/site_ui_theme.py` **生成**（不要手改），重映射 569 个令牌 + 组件统一层，在 `index.html` / `notes.html` / `mindmap/index.html` / `anki/index.html` 最后引入；dict/pinyin/reading-ruler 三个浮层插件刻意保留原深色。
- `toolbar-fit.js`：顶栏放不下的按钮收进「···」并生成代理按钮，解决缩放后文字挤压。

---

## 3. 后端核心代码与逻辑

### 3.1 启动装配：`src/reader_service/__main__.py`

`main()` 是唯一的组合根（composition root），按顺序：

```text
ManagedPaths(data_dir) → ReaderSettings（外部书库 override）
  → LibraryService(paths)
  → FoundationService(service, FoundationRepository(db), build_engine, render_dpi=200)
  → PageLabelService / OutlineService / AnnotationService
  → ProviderRuntimeSet.from_environment()
  → TeachingService / PreparationCoordinator(worker_count) / TextbookService
  → AssistantService(AssistantContextBuilder, runtime, history, textbooks)
  → SavedExplanationService
  → preparation.start()                       # 后台准备线程
  → seed_default_skills(data_dir, 环境变量)   # 首启补种
  → SkillRegistry / PluginRegistry / AnnotationSyncConfig.load
  → ReaderServer((host, port), handler_factory(上述全部对象))
  → print("READY <url>", flush=True) → write_launch_file() → serve_forever(0.2)
```

命令行参数：`--host`（仅 127.0.0.1/localhost）、`--port`（默认 8765，Tauri 传随机端口）、`--data-dir`、`--no-open`、`--token`、`--prepare-workers`、`--render-dpi`。

**这里决定了原生化的最大红利**：所有业务对象都是纯 Python、只依赖 SQLite / pypdf / pypdfium2 / numpy / genanki，不依赖 WebView、不依赖 Tauri。它们可以原样作为「无 UI 的本地服务」继续存在。

### 3.2 HTTP 层：`server.py`（约 3790 行）

#### 3.2.1 `handler_factory()` 注入清单

签名（含 2.3.3 新增）：

```python
def handler_factory(service, token, *, preparation=None, annotations=None,
                    outline=None, assistant=None, saved_explanations=None,
                    teaching=None, annotation_sync=None, pdf_sync=None,
                    skills=None, exporter=None, notes=None, mindmaps=None,
                    anki=None, plugins=None, seed_source=None,
                    textbooks=None, balance_service=None) -> Callable[..., BaseHTTPRequestHandler]
```

内部用闭包定义 `Handler` 类，所有服务对象通过闭包捕获，避免全局状态。`sync_state = {"config": ...}` 是可被设置接口替换的共享槽。

#### 3.2.2 五个分派器

| 方法 | 行 | 主要职责 |
|---|---|---|
| `do_GET` | 454 | `_reading_request` / `_memory_request` 两个大子分派、导读 SSE、health、阅读上下文、书库/修订/页面资源、大纲、批注、笔记、导图、插件、设置、静态文件、SSE 准备事件 |
| `do_POST` | 1189 | 建图/节点/边/组/board、图片上传、导出图片、Anki、批注、AI 提问、技能、插件安装、笔记、教材索引构建 |
| `do_PUT` | 2344 | 整资源替换（设置、位置等） |
| `do_PATCH` | 2641 | 批注/节点/卡片/插件启用等局部更新 |
| `do_DELETE` | 2848 | 书、批注、笔记、导图节点/边/组、卡片、插件 |

路由全部用模块级 `re.compile` 常量（见附录 A），**没有路由框架、没有装饰器**；每个分支手写 `fullmatch → _authorized → 参数校验 → 调服务 → _json`。

#### 3.2.3 鉴权与请求体

- `_authorized()`：比对 `X-Reader-Token` 头或 cookie 与 `hmac.compare_digest` 后的 token；失败 401。
- `_read_json(limit=64*1024)`：读 `Content-Length`，超限或空直接抛 `ValueError("Invalid JSON request size")` → 业务分支统一回 400。
  - **2026-12-09 修复**：图片类 data URL 远超 64KB，显式放宽为 `MAX_MINDMAP_IMAGE_JSON = 12MB`（插入图片，blob ≤ 8MB）与 `MAX_MINDMAP_EXPORT_JSON = 40MB`（导出，PNG ≤ 24MB）；其它接口仍守 64KB。
- `_read_binary(limit)`：插件 zip 上传（上限 `MAX_PLUGIN_UPLOAD = 300MB`），先判长度再落盘。
- `base64.b64decode(raw.split(",", 1)[-1], validate=True)`：严格 base64；文件名后缀走白名单 `.png/.jpg/.jpeg/.gif/.webp`（不用 `mimetypes.guess_extension`，因 Python 3.12 对 `image/webp` 返回 `None`）。

#### 3.2.4 静态资源

- `_static(path, directory)`：HTML 默认 `no-store`，插件资源 `private, max-age=3600`（所以插件热补丁需要强刷）。
- 按后缀白名单放行 `.js/.css/.html/.svg/...`；`/vendor/` 是**逐文件白名单**，新增 vendor 文件不登记会 503。
- `_file()` 支持 Range 请求（PDF 流式读取）与 Content-Type 判定。
- 插件资源路径 `_PLUGIN_ASSET = ^/plugins/([a-z][a-z0-9-]{1,31})/(.+)$`，`_inside()` 防目录穿越。

#### 3.2.5 流式与错误

- 导读 / AI 回答 / 准备事件走 SSE：`_start_assistant_stream()` 设 `text/event-stream`，`_assistant_stream_event()` 逐条写 `data: {json}\n\n`；断连抛 `StreamConsumerDisconnected`。
- `_mindmap_error()` / `_provider_failure()` / `_assistant_failure()` 把领域异常映射成稳定 HTTP 状态与中文错误文案；前端 `request()` 把非 2xx 转成 `Error.message` 显示在状态条。

### 3.3 数据层

#### 3.3.1 `storage.py`

- `ManagedPaths` 是**唯一允许构造受管目录内路径的边界**：`resolve()` 拒绝绝对路径与 `..`，`resolve` 后再 `relative_to(root)` 防 Windows 路径重定向绕过。
- `BlobStore.commit(temp, sha256)`：按 `sha[:2]/<sha>.pdf` 分目录；已存在则删临时文件返回 `created=False`（去重）；`os.replace` + 目录 fsync（非 Windows）。
- `blob()`（读）先找外部书库 override 再回退默认 `blobs/`；`blob_target()`（写）只落当前生效目录 —— 换书库不动旧书。

#### 3.3.2 `library/database.py` 与迁移

`MIGRATIONS` 分两段：

- 1–11 号内联在文件开头（书、修订、位置、OCR 页/行、jobs、批注、基础索引等）。
- 1061 行再拼 12–36 号：

```python
MIGRATIONS = (*MIGRATIONS,
  (12, LEARNING_SCHEMA), (13, SECTION_SCHEMA), (14, TEACHING_SCHEMA),
  (15, INLINE_TEACHING_SCHEMA), (16, MEMORY_SCHEMA), (17, READING_SCHEMA),
  (18, STABLE_TOPIC_SCHEMA), (19, MASTER_REASONING_SCHEMA),
  (27, PRACTICE_TABLES_DROP_SCHEMA), (28, ANNOTATION_KINDS_SCHEMA),
  (29, ASSISTANT_HISTORY_SCHEMA), (30, ANNOTATION_NOTE_KINDS_SCHEMA),
  (31, ANNOTATION_HEX_COLOR_SCHEMA), (32, NOTES_SCHEMA),
  (33, MINDMAP_SCHEMA), (34, ANKI_SCHEMA), (35, CARDMAP_SCHEMA), (36, CANVAS_SCHEMA))
```

> 编号 **20–26 缺失**（历史废弃跳过），迁移按 `version > user_version` 顺序执行，跳号不影响正确性。

`connect()`：

- `PRAGMA foreign_keys=ON`、`busy_timeout=10000`、`row_factory=sqlite3.Row`；
- `set_authorizer(track)` 记录本次写过的表；
- 有变更时 `projections.commit(connection, written)` 统一刷新派生视图缓存，无变更直接 `commit()`；异常 `rollback()`；
- 关键迁移（如启用 AI 保存解释）会先做**备份 + 完整性校验**再改表。

**对原生化的意义**：`state.sqlite3` 是纯 SQLite、无 ORM、无存储过程，任何语言都能直接读；36 条迁移 DDL 是可直接复用的最值钱资产之一。

### 3.4 各业务服务的职责边界

| 服务 | 关键方法 | 逻辑要点 |
|---|---|---|
| `LibraryService` | `intake` / `revision` / `pdf_path` / `cover_png` / `save_position` / `delete_book` | 导入校验、`ACTIVE` 修订唯一约束、位置持久化、软删除 |
| `FoundationService` | `ensure_revision` / `statuses` / `search` / `overlay` / `resolve_text_selection` / `prepare_page` / `repair_empty_ocr_pages` | 每页机器层；内嵌文字 vs OCR 路由；渲染预算校验；选区按 quad 投影到字符区间（含竖排轴判定） |
| `PreparationCoordinator` | `start` / `schedule_revision` / `cancel_revision` / `retry_page` / `_run` / `_run_map_refresh` | `jobs` 表驱动后台准备，优先级、取消、重试、知识点图刷新 |
| `AnnotationService` | `create` / `create_text` / `list_page` / `update` / `create_ai_saved` / `delete` | provenance、source grounding、颜色/样式清洗；AI 保存解释与批注互锁 |
| `PdfAnnotationSync` | `write_annotations` / `export_annotated_copy` / `apply_changes` / `backup_pdf` / `read_reader_annotations` | marker id 精确增删改、`_prune_by_ids`、AI/便签徽标外观流 |
| `TeachingService` / `OutlineService` / `memory.py` / `learning/` | 导读快照与草稿流、大纲证据修复、学习记忆、KP | 需要教材依据；失败保留原书与已有内容 |
| `AssistantService` + `AgentRuntime` | `complete_with_metadata` / `stream_with_metadata` / `status` / `_read_key` | Provider 适配、PayloadInspector、凭据读取、图片能力探测、错误分类 |
| `TextbookService` / `IndexStore` / `Retriever` | `build` / `start_build` / `search` / `clean` / `chunk_detail` / `open_original` | FTS5 + bigram、增量构建、命中重排、出处回跳 |
| `NotesService` | `list_notes` / `create` / `update` / `export_one` / `export_all` | 标题推导、书关联、安全文件名、Markdown 导出 |
| `MindMapService` | `create` / `nodes` / `edges` / `groups` / `save_board` / `snapshot` / `restore` | 清洗器齐全（`_clean_coord` / `_clean_side` / `_clean_edge_snapshot`…）；`save_board` 的 groups 为 **upsert**；MISSING 弱引用 |
| `AnkiCardService` | `create` / `update` / `export` | cloze 校验、deck 名清洗、genanki guid 幂等 |
| `PluginRegistry` | `_scan_root` / `_record_from_directory` / `install_zip` / `set_enabled` | manifest 严格清洗（id 正则、surface、overlay 尺寸夹取、权限白名单）、两个根、状态持久化 |
| `SkillRegistry` | `scan` / `set_enabled` / `_builtin_record` / `ensure_default_skills` | SKILL.md frontmatter 解析、触发词、启用配置 |

### 3.5 原生对话框与凭据

- `native_dialog.py::ask_save_path()` 用 `ctypes.WinDLL("comdlg32")` 的 `GetSaveFileNameW`，**必须有 owner 窗口**（`_owner_window()` + `_bring_to_front()`）；环境不支持抛 `DialogUnavailable`，调用方回落到「下载」通道或返回 `{"saved": false, "cancelled": true}`。
- 导出图片 / 导出 Markdown / 导出 `.apkg` 都经过它；这也是原生化后最容易直接复用的一块（换成 `IFileSaveDialog` / WinUI `FileSavePicker` 即可）。
- AI Key 由 `agent_runtime/credentials.py` 读写 Windows 凭据管理器，Key 不落盘、不回前端；`balance.py` 查询余额时禁重定向、缓存 300s、best-effort 失败不阻塞。

---

## 4. 前端核心代码与逻辑

### 4.1 技术形态

**原生 ES Module，无框架、无运行时构建、无打包器**。`index.html` 只引两个入口：

```html
<script type="module" src="/app.js"></script>
<script type="module" src="/toolbar-fit.js"></script>
```

`app.js` 用 `import` 把 30+ 个模块组装起来；CSS 由 `theme.css` / `styles.css` / `screens.css` / `site-ui.css` 四层叠成（`site-ui.css` 必须最后引入）。第三方库以**预构建单文件**放 `static/vendor/`：`pdfjs`（`pdf.mjs`）、`codemirror`、`marked`、`dompurify`、`highlight`、`katex`、`mermaid`。新增 vendor 需同时登记 `server.py` 的 `/vendor/` 白名单。

**规模**：`static/` 下 37 个 `.js` 约 15.5k 行、CSS 约 5.4k 行；另有 5 个插件目录（dict 273 文件）。这是评估「去 Web」工作量的基准数字。

### 4.2 `app.js` 的模块图（按 import 顺序）

```
screens.js              顶栏/章节/模型菜单/消息栏的 DOM 构造
assistant-stream.js     SSE 流读取
vendor/pdf.mjs          PDF 渲染引擎
selection.js            文字选区与选区菜单
assistant-render.js     Markdown 回答渲染 + 选区转 Markdown
memory-ui.js / guide-ui.js / assistant-navigator.js
visual-selection.js     视觉框选（公式/图表裁图）
pdf-session.js          页缓存、渲染队列、可见页优先
geometry.js             pageRenderWindow / pageRenderPlan / pageViewportRange
reading-display.js      缩放、竖屏布局、正文适配、缩放编辑器
annotation-ui.js / annotation-panel.js
export-md.js
skills-ui.js / ai-keys-ui.js / shortcuts-ui.js / settings-ui.js
plugins-ui.js / textbook-ui.js / citation-panel.js
assistant-history-ui.js
plugin-host.js / plugin-overlay.js
theme.js / onboarding.js
assistant-layout.js      AI 面板 dock-right/dock-left/float 偏好
cardmap-panel.js         卡片导图分屏面板
```

编排逻辑：启动 → 建立会话（读 URL token）→ 拉书库 → 渲染书架 → 打开书 → `createPdfSession()` 建页缓存 → 挂选区/批注/AI/插件宿主 → 注册快捷键与设置 → `createThemeController()` 应用主题。

### 4.3 PDF 渲染与页面几何

- `pdf-session.js`：维护页缓存与渲染队列，**可见页优先于邻页预读**；离屏 canvas 释放、阅读缓存上限、滚动时同帧合并（详见 `docs/development-reports/READER_CONTINUOUS_PERFORMANCE.md`）。
- `geometry.js`：`pageRenderWindow()` 决定渲染窗口，`pageRenderPlan()` 决定 DPI 与像素预算，`pageViewportRange()` 处理视口范围。
- `reading-display.js`：`canvasContentBounds()` 综合原页像素与已有 OCR，放大并居中完整原页，**不改 PDF 或来源坐标**；缩放 50–400%，百分比可编辑（Enter 应用 / Esc 取消 / 失焦应用有效值）。
- 文字层与批注是叠在 canvas 上的 DOM/SVG，坐标来自后端 `foundation.overlay(page)` 的 quad 数据。

### 4.4 交互子系统

| 子系统 | 文件 | 逻辑要点 |
|---|---|---|
| 选区 | `selection.js`、`visual-selection.js` | 选区菜单按插件 `selection.actions` 动态生成；视觉框选松手后可移动/缩放，Enter 确认才裁图进 AI，Esc 取消 |
| 批注 | `annotation-ui.js`、`annotation-panel.js`、`annotation-display.js` | 六类批注绘制、颜色、面板筛选/置顶/跳转 |
| AI 助手 | `assistant-stream.js`、`assistant-render.js`、`assistant-layout.js`、`assistant-navigator.js`、`assistant-history-ui.js` | SSE 增量渲染、引用 chip 回跳、面板布局偏好、浮层拖缩放置顶 |
| 笔记 | `notes.js`、`notes-editor.js`、`notes-render.js`、`notes.html` | CodeMirror 6 + 预览；浮层与独立小窗双形态；500ms 自动保存 |
| 卡片导图面板 | `cardmap-layout.js`、`cardmap-panel.js` | `dockRatio` 0.2~0.8；`--cardmap-ratio` / `--cardmap-width`；拖线按 `innerWidth` 换算；停靠时给 `body` 加类让 `#reader` 真收窄 |
| 顶栏 | `toolbar-fit.js` | 流式布局 + 折叠代理：放不下的按钮收进「···」，生成代理按钮保持功能不丢 |
| 主题 | `theme.js`、`theme.css`、`site-ui.css` | `html[data-theme]` 与 `body[data-theme]` 需镜像（历史 bug）；深色 PDF 纸面 `filter:none`，批注本色靠生成器白名单 |

### 4.5 插件宿主 `plugin-host.js`（前端安全核心）

```javascript
const PERMISSION_RULES = [
  { pattern: /^\/api\/books$/, methods: ["GET"], need: "annotations:read" },
  { pattern: /^\/api\/revisions\/[0-9a-f-]+\/(annotations|outline|reading-context)(\?|$)/,
    methods: ["GET"], need: "annotations:read" },
  { pattern: /^\/api\/mindmaps(\/|$|\?)/, methods: ["GET","POST","PATCH","DELETE"],
    need: "mindmap:write" },
  { pattern: /^\/api\/anki\/cards(\?|$)/, methods: ["GET","POST"], need: "anki:write" },
  { pattern: /^\/api\/anki\/cards\/[0-9a-f-]+(\?|$)/, methods: ["PATCH","DELETE"],
    need: "anki:write" },
  { pattern: /^\/api\/anki\/export$/, methods: ["POST"], need: "anki:write" },
];
```

- `handleRequest()`：只接受 `event.source === iframe.contentWindow`；路径必须以 `/api/` 开头；`authorize()` 三重校验；通过后由**宿主**用自己的 token 发 `fetch`，结果经 `postMessage({type:"lt-plugin-response", id, ...})` 回传。
- 插件侧 `canvas.js::request()` 用 `lt-plugin-request` + `state.pending` Map 做请求/响应配对，默认 15s 超时；`timeout: 0` 用于导出图片（系统另存为可能停留很久）。
- 反向事件：`lt-plugin-event` 的 `toast` / `search-in-book` / `reveal-page` / `close`；`reveal-page` 在面板模式下**不关面板**（同屏才是意义）。
- 三种形态由 `plugin-overlay.js` 与 manifest 的 `surface` 决定；面板模式 `openPanel()` 是非模态 `show()`。
- 宿主等 `lt-cardmap-ready`、插件等 `lt-plugin-context`，两处暂存缺一不可（历史 bug）。

### 4.6 白板与导出 PNG 的关键逻辑

- `board-geometry.js` 是纯几何模块：`snapBoardMove()`（6px 屏幕阈值 / `scale` 换算，返回 dx/dy/guides）、`groupBoxFromBoxes()`（选中卡片并集 + padding）、`boardMoveChanges()`。
- `canvas.js` 白板分支：多选 ≥2 点「＋ 分组」→ 一笔 `/board` 同时写 `group_id` 与分组；`startGroupMove()` 整组平移卡片与连线，一次落库；背面/标签 400ms 自动保存走 `applyGraphQuiet`（**不能走 `write()`**，会重建输入框丢焦点）。
- **必须记住的坑**：Chromium/WebView2 下用 `blob:` URL 加载含 `<foreignObject>` 的 SVG，`drawImage` 会污染画布，`canvas.toBlob()` 抛 `Tainted canvases may not be exported`；改 `FileReader.readAsDataURL()` 生成 `data:` URL 才正常。SVG 内所有图片/外链都要先内联成 data URL。
- Markdown 编辑器：textarea + `.mm-edit-preview` + 工具栏，`[[标题]]` 由 `inline-md.js` 解析成可点 chip 并全图扫描反向链接；DOMPurify 只放行同源 `/api/mindmaps/images/` 图片。

---

## 5. Tauri 外壳核心代码

### 5.1 `app/src-tauri/src/lib.rs`（约 556 行，全部外壳逻辑）

| 块 | 行 | 职责 |
|---|---|---|
| `ReaderState` | 13–20 | `child: Mutex<Option<Child>>`、`url: Mutex<Option<String>>`、`start_lock: Mutex<()>`。串行锁是关键：启动页、iframe、状态灯、按钮会并发触发启动，多 sidecar 会抢同一数据目录导致失败 |
| `sidecar_dir()` | 27–49 | 生产取 `resource_dir()/reader-service`；开发模式按 cwd 逐级回退找 `binaries/reader-service/reader-service.exe` |
| `pick_data_dir()` | 55–78 | 环境变量 → exe 旁 `Reader/` → `%APPDATA%\LearningTools\Reader` |
| `pick_default_skills_dir()` | 83–98 | 找 `default-skills/SKILL.md` 或 `yixue-zonghe/SKILL.md` |
| `free_port()` / `port_open()` | 100–113 | 绑定 `:0` 取端口；复用旧 URL 前先探活 |
| `open_reader_log()` | 126–140 | `Reader/reader-service.log`，>4MB 轮换；GUI 无控制台时这是唯一诊断来源 |
| `pump_output()` | 148–183 | 按 `read_until(b'\n')` + `from_utf8_lossy` 宽松解码（旧 `lines()` 遇 GBK 字节会 Err 退出，误判成进程死亡）；握手后仍持续排空，否则后端下一次 print 会 BrokenPipe |
| `bind_kill_on_close_job()` | 189–216 | Windows Job Object + `KILL_ON_JOB_CLOSE`，故意不关句柄，主进程强杀也回收 sidecar |
| `ensure_reader_running()` | 219–346 | 完整启动流程：锁 → 复用/清理 → 找 sidecar → 端口 → 数据目录 → spawn（UTF-8 环境变量、`CREATE_NO_WINDOW`）→ 双流泵 → 90s 等 `READY ` 行 → 失败收尸 + 日志提示 |
| `open_reader_window()` / `open_notes_window()` | 371–427 | 已存在则 `location.replace` + show/focus；否则 `WebviewWindowBuilder` 建 `reader`(1280×860) / `notes`(520×720，竖版陪读) |
| `notes_url()` | 399–405 | 把 READY 的 query 原样带到 `/notes.html`，否则新窗口拿不到 token |
| 5 个 `#[tauri::command]` | 391–467 | `reader_url`（iframe 内嵌用，不开窗）、`reader_status`、`open_reader`、`open_notes`、`set_notes_always_on_top` |
| `run()` | 474–556 | 单实例插件（第二次启动唤起 main）、`generate_handler!`、窗口关闭=隐藏、托盘左键唤起/右键「完全退出」、`RunEvent::Exit` → `stop_reader()` |

**要点**：Rust 层没有任何业务逻辑，只做进程/窗口/托盘/握手。这意味着「去 Tauri」时这一层可以整体丢弃，换成原生 Win32 窗口过程 + 进程管理，损失极小。

### 5.2 `tauri.conf.json`

```json
{
  "productName": "Reader", "mainBinaryName": "Reader", "version": "2.3.3",
  "identifier": "com.somnu.swguidedreader",
  "build": { "frontendDist": "../dist" },
  "app": {
    "withGlobalTauri": true,
    "windows": [{ "label": "main", "url": "index.html", "width": 1280, "height": 860,
      "additionalBrowserArgs": "--noerrdialogs --embedded-browser-webview-dpi-awareness=2 ... --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection" }],
    "security": { "csp": null }
  },
  "bundle": {
    "targets": ["nsis"],
    "resources": { "binaries/reader-service/": "reader-service/" },
    "windows": {
      "webviewInstallMode": { "type": "offlineInstaller", "silent": true },
      "nsis": { "template": "./nsis/installer.nsi", "installerHooks": "./windows/hooks.nsh",
                "installMode": "currentUser", "compression": "lzma",
                "languages": ["SimpChinese"], "startMenuFolder": "Reader" }
    }
  }
}
```

要点：离线 WebView2 安装器（目标机不预装也能装）、`currentUser` 安装（不需要管理员）、NSIS 模板定制默认目录 `D:\LearningTools` 与升级/卸载保留 `Reader\`。

### 5.3 启动页 `构建外壳.py` → `app/dist/index.html`

- Tauri 的 HTML 处理管线会**静默吞掉 body 尾部 `<script>`**，所以主脚本以 `type="text/plain"` 存放，由 head 里的引导脚本在 `DOMContentLoaded` 后用 `new Function(...)` 执行，并注册全局 `error` 捕获把异常显示到页面红条。
- 启动页逻辑极薄：调 `reader_url()` → 拿 READY → `location.replace(url)`；同时禁用 WebView2 原生右键菜单（输入控件不拦）。
- 2.0 起工具网格已从启动页移除，主窗口本身就是 Reader。

### 5.4 NSIS 与升级语义

- 全新安装 / 覆盖升级 / 静默 `/S` / 原地静默升级 `/UPDATE /S`；同版本号静默升级会跳过（所以每次升版必须改版本号）。
- 数据目录 `<安装目录>\Reader` 在升级与卸载时均保留；`uninstall.exe` 由 NSIS 生成。
- 更新包 = 安装包 + `安装更新.cmd`（UTF-8 无 BOM + `chcp 65001`，关闭程序 → `/UPDATE /S` → 重启）+ `更新说明.txt`。

---

## 6. 关键数据流与时序

### 6.1 导入并打开一本书

```
用户选 PDF → POST /api/books (multipart/二进制)
  → LibraryService.intake：临时文件 → 校验页数/几何 → SHA-256
  → BlobStore.commit → blobs/ab/<sha>.pdf（已存在则去重）
  → INSERT books + book_source_revisions(ACTIVE) + reading_positions
  → 返回 book/revision
前端打开 → GET /api/revisions/<id>/pdf (Range 流式) → pdf.js 加载
  → FoundationService.ensure_revision → jobs 排入 PAGE_PREPARE
  → PreparationCoordinator 后台逐页：pypdfium2 渲染 → 内嵌文字 / RapidOCR → ocr_lines
  → GET /api/revisions/<id>/overlay?page=N → quad 文字层 + 批注叠到 canvas
  → 阅读位置 → POST /position 自动保存
```

### 6.2 划选 → 问 AI → 存笔记 → 写回 PDF

```
selection.js 选区 → 选区菜单「问 AI」
  → POST /api/revisions/<id>/assistant/ask (SSE)
  → AssistantContextBuilder 收集当前页/章节/OCR 证据
  → TextbookService.search() 注入教材片段与页码
  → AgentRuntime.stream_with_metadata() → SSE data 事件逐条
  → assistant-render.js 用 marked + DOMPurify + katex/mermaid/highlight 渲染，[n] 出处可点
  → 用户「存为笔记」：selectionToMarkdown() 反向序列化 → POST /api/notes
  → 用户「存为批注」：AnnotationService.create_ai_saved → 队列 _queue_annotation_pdf_sync
  → 500ms 合并窗口 → PdfAnnotationSync.apply_changes(pdf, upserts, deletions)
  → 首次写回前 backup_pdf(keep=3)
```

### 6.3 插件请求代理

```
插件 iframe：request('/api/mindmaps/xxx/nodes', {method:'POST', body})
  → parent.postMessage({type:'lt-plugin-request', id, method, path, body})
  → plugin-host.handleRequest：校验 source === iframe.contentWindow
      + path 以 /api/ 开头 + authorize(manifest 权限, method, 完整 path 含 query)
  → 宿主 fetch(带自己的 token) → postMessage({type:'lt-plugin-response', id, ok, data})
  → 插件 state.pending.get(id).resolve(data)
默认拒绝；插件拿不到宿主 token，直连 /api 一律 401。
```

### 6.4 白板导出 PNG

```
exportBoardImage()
  → 收集 nodes/groups/edges 包围盒 + 24px padding
  → cloneNode(#canvas) + xmlns + 内联 :root 变量与页面所有 <style>
  → 内部 <img> 逐个 drawImage 到临时 canvas → toDataURL 内联（失败的 remove）
  → 插背景 rect，设 viewBox / width / height
  → XMLSerializer → FileReader.readAsDataURL → data:image/svg+xml;base64,...
  → new Image().src = dataUrl（不能用 blob:，否则 foreignObject 污染画布）
  → 2× canvas → toBlob('image/png') → data URL
  → POST /api/mindmaps/<id>/export-image {data, filename}
  → 后端 base64 解码（上限 40MB 请求体 / 24MB PNG）→ ask_save_path() → 写盘
```

### 6.5 数据目录与备份语义

```
D:\LearningTools\Reader\
├─ state.sqlite3          全部业务数据（+ -wal / -shm）
├─ blobs/ab/<sha>.pdf     原 PDF（可按 settings.library.root 外部挂载）
├─ library/index-<hash>.sqlite3   教材 FTS5 索引（精简约 250MB，可清理）
├─ mindmap-images/        白板插入的图片
├─ skills/、config.json、shortcuts.json、plugins-state.json
├─ reader-launch.json     本次启动的 READY 地址（退出时删除）
└─ reader-service.log     后端 stdout/stderr（>4MB 轮换）
```

手工备份必须**先完整退出应用**（只关网页不够，sidecar 还在写），同时复制 `state.sqlite3` + `blobs/` + `-wal/-shm`；只复制数据库恢复不了原 PDF。密钥在凭据管理器，不在备份里。

---

## 7. 构建、测试、发布与运维

### 7.1 完整构建链

```
① python 构建外壳.py                       → app/dist/index.html
② node tools/build-editor-vendor.mjs      → static/vendor/*（改前端依赖才需重跑）
③ 发布安装版.ps1 [-Version x.y.z]
   ├─ 同步 4 处版本号（tauri.conf.json / Cargo.toml / package.json / __init__.py）
   ├─ PyInstaller sidecar/reader-service.spec --onedir
   │    · collect_data_files('reader_service') 收集整个 static/
   │    · _include_tree 收 default-skills / plugins / ocr-engine
   │    · collect_dynamic_libs('pypdfium2')
   │    · 防御：没收集到 static 直接 SystemExit（.pth 失效会静默产出坏包）
   │    → dist/reader-service/{reader-service.exe, _internal/}
   ├─ 复制到 app/src-tauri/binaries/reader-service/
   ├─ 发布前密钥体检（sk- / AIza / 智谱 id.secret 三种真实形态）
   ├─ npm run tauri build（Rust 编译约 5m33s）
   ├─ NSIS → Reader_<ver>_x64-setup.exe（约 421MB，内置离线 WebView2）
   └─ 生成 成品/安装版/SW_Guided_Reader-<ver>-安装包.exe 与 -更新包.zip
④ gh_release.py（可选）→ GitHub Release（资产名必须 ASCII）
```

版本号必须四处同步，否则会出现「外壳 2.3.3、后端 `/api/about` 还是 2.0.0」这类事故；`Cargo.lock` 由 cargo 自动同步。

### 7.2 构建环境的已知硬约束（跨会话经验）

| 约束 | 说明 |
|---|---|
| PyInstaller / Tauri 走 **Bash** | PowerShell 5.1 里 `npm` 会解析成被策略禁止的 `npm.ps1`；PowerShell 只做备份/清只读位 |
| 全新临时 `--distpath/--workpath` | 项目内构建目录会被 safe-delete 阈值拦截；统一用 `E:/pt-xxx/dist` / `build` |
| Bash 给 Windows exe 传 `/参数` 必须 `MSYS2_ARG_CONV_EXCL='*'` | 否则 `/UPDATE /S` 被改成 `"D:/.../PortableGit/UPDATE" S:/`，静默标志丢失、NSIS 弹窗卡死 |
| Bash heredoc 会把 `\` 转 `/` | `安装更新.cmd` 必须从 `发布安装版.ps1` 的 `$CmdText` here-string 提取 |
| `.bat` UTF-8 无 BOM + `chcp 65001`；`.ps1` UTF-8 with BOM | 否则中文乱码 / BOM 被当命令 |
| 工作树统一 CRLF | `core.autocrlf=true`，新文件用 LF 会造成整文件 diff |
| **后端改动不能热补丁** | Python 模块编译进 `reader-service.exe`（`_internal` 无 `.py/.pyc/.pyz`）。改 `server.py` / `service.py` 必须重跑 PyInstaller；只改 `static`/`plugins` 可运行中替换文件（static no-store 刷新即生效，插件 1 小时缓存需强刷） |
| 验证后端真进了 exe | 用 `PyInstaller.archive.readers.ZlibArchiveReader(build/reader-service/PYZ-00.pyz).extract('reader_service.server')` 拿 code object，递归遍历 `co_consts` 找路由/常量字符串；明文 grep exe 无效 |

### 7.3 测试基线

| 套件 | 命令 | 现状 |
|---|---|---|
| Python 单测 | `408-guided-reader/.venv/Scripts/python.exe -m pytest tests -q --basetemp=E:/pt-xxx` | 全量全绿（3 skipped；本次 873 项） |
| JS 单测 | `npm test`（`node --test tests-js/*.test.js`，49 个文件） | 326 项：306 过 / **20 失败均为历史遗留**（硬编码 Chrome 路径，本机只有 Edge，可用 `READER_CHROMIUM` 指定；另有一处 vm 注入问题） |
| E2E | `npm run test:e2e:*`（78 个脚本，Playwright-core） | 自带 static server + API 桩、无需书库的几条全绿；需 `READER_DATA_DIR` 的仍需真机 |
| 空白检查 | `git diff --check` | 通过 |

`--basetemp` 必须指向全新短目录，否则 pytest 清理阶段被 safe-delete 拦截。

### 7.4 当前本机运维状态（2026-12-09）

- 本机 `D:\LearningTools` 已装 2.3.3；今日「导出图片数据不合法」修复后，只把**重跑 PyInstaller 得到的 `reader-service.exe`** 覆盖进安装目录（原件备份 `D:\LearningTools\Reader\_增量备份\20261209-1350-导出图片64KB\`），未重打安装包、未升版本号、未 commit/push。
- 用替换后的 exe 独立起服务（端口 55999）冒烟：`/api/about` = 2.3.3 / frozen=true、建图 201、260.4KB 大请求体插入图片 201、大请求体导出通过校验进入保存对话框、非法 base64 仍 400。
- **主服务进程仍是旧 exe，需完全退出 Reader 再打开才生效**；`成品/安装版/*-2.3.3-*` 安装包内仍是旧后端，发给测试用户前必须重打包（建议升 2.3.4）。

---

## 8. 面向原生 Windows 化的资产盘点与迁移建议

> 本章回应「**从基于 Web 改为原生 Win 端应用，不再依托 Tauri + Web 套壳**」的诉求。它只做**盘点、对比与建议**，不代替技术选型拍板；末尾列出需要用户确认的决策点。

### 8.1 「去 Web 套壳」到底要去什么

先把当前架构拆成四个可独立决策的层次，避免把「换窗口」误当成「换应用」：

| 层 | 现在 | 是否属于「套壳」 | 原生化后的处置 |
|---|---|---|---|
| L1 窗口/进程/托盘/单实例 | Tauri 2 + WebView2 + Rust 556 行 | **是（外壳）** | 换成原生 HWND / WinUI Window / 进程管理；Rust 层可整体丢弃 |
| L2 界面与交互 | `static/` 37 个 JS + 5 个 iframe 插件 + CSS | **是（被装进 WebView 的网页）** | **必须重写**，这是工作量主体 |
| L3 业务与数据 | Python `reader_service`（20+ 服务、SQLite、迁移、PDF/OCR/AI） | **否**（纯本地服务，与 Web 无关） | **可 100% 复用**，只是把传输从 HTTP 换成 IPC / 进程内调用 |
| L4 发行 | PyInstaller + Tauri + NSIS | 部分（PyInstaller 可留） | 保留 NSIS/MSIX；PyInstaller 视是否保留 Python 而定 |

**结论**：真正要「去掉」的是 L1 + L2；L3 是这个项目最值钱的资产，不应因为去套壳而重写。最现实的路线是「**原生 UI + 保留无界面的本地 Python 服务**」——界面不再是网页，但业务逻辑不必用 C# 重做一遍。

### 8.2 逐模块的 Web 依赖强度与替代方案

| 现有模块 | 依赖的 Web 技术 | 去 Web 后的替代 | 难度 |
|---|---|---|---|
| PDF 渲染 | pdf.js → `<canvas>` | PDFium（C++/P/Invoke）或 `Windows.Data.Pdf` → Direct2D/Skia 表面 | 高（但后端已有 pypdfium2，可统一到 PDFium） |
| 文字层 / 选区 / 批注叠层 | DOM + SVG + quad 投影 | 自绘命中测试 + 文本选择控制器 + Direct2D 几何 | **最高**（`selection.js` + `foundation.resolve_text_selection` 的算法要移植并重新验证） |
| 阅读显示 / 缩放 / 竖屏 | CSS transform + DOM 布局 | 原生滚动/缩放控件 + 自绘视口 | 中高 |
| 卡片导图 / 白板 | SVG + `foreignObject` + CSS | 自绘画布（Skia/Win2D/Composition）+ 命中测试 + 连线路由 | 高（几何模块 `board-geometry.js` 是纯函数，算法可移植） |
| Markdown 笔记编辑器 | CodeMirror 6 + marked/DOMPurify/KaTeX/mermaid | .NET 编辑器（AvalonEdit/自研）+ Markdown 渲染器；LaTeX/mermaid 需替代或降级 | **最高**（生态缺口最大，mermaid 无成熟原生等价物） |
| AI 回答展示 | DOMPurify + highlight.js + katex | 原生富文本控件 + 自绘代码块/公式；或保留一段受限 HTML 岛 | 高 |
| 插件体系 | `<iframe>` + `postMessage` + 权限白名单 | **重新设计扩展模型**：进程外插件 + 命名管道/JSON-RPC，或 .NET 程序集 + 接口契约 + 沙箱 | **最高**（现有 5 个插件全是网页，要逐个重写） |
| 笔记独立小窗 / 导图分屏 | Tauri `WebviewWindow` + CSS 变量 | 原生 HWND / WinUI 窗口 + 拆分控件 | 中 |
| 主题 | CSS 变量 + `site-ui.css` 生成器 | 原生资源字典 / 主题资源（亮色 DailyRead 蓝、深色 Obsidian 紫） | 中（569 个令牌的映射规则要转成资源表） |
| 设置 / 快捷键 / 文件对话框 | HTML 表单 + `comdlg32` | XAML/WinUI 设置页 + `IFileSaveDialog`（`native_dialog.py` 的语义可直接照搬） | 中 |
| HTTP API | 标准库 `http.server` + JSON/SSE | 保留（本机回环最简单）或换 Named Pipe / gRPC / 进程内 pythonnet | 低（可原样保留） |
| 数据 | SQLite 36 条迁移 | 原样保留 | **零** |

### 8.3 资产三分法

**A. 可直接复用（改动 ≈ 0）**

- `state.sqlite3` 全部表与 36 条迁移 DDL；`library/database.py::connect()` 的投影缓存语义。
- `ManagedPaths` / `BlobStore` 的路径与去重规则（可按新语言等价实现，语义不变）。
- 全部业务服务对象：`LibraryService`、`FoundationService`、`AnnotationService`、`PdfAnnotationSync`、`AssistantService`、`TextbookService`、`MindMapService`、`AnkiCardService`、`NotesService`、`TeachingService`、`OutlineService`、`PluginRegistry` 的**业务规则**。
- 内置 OCR 引擎（RapidOCR-json + PP-OCRv4 权重）、pypdf / pypdfium2 / numpy / genanki 依赖链。
- 54 个 Python 测试文件（可作为新后端的回归契约）。
- `native_dialog.py` 的「另存为 + 取消不留半成品 + 失败回落」语义。
- NSIS 安装脚本的「升级/卸载保留 `Reader\`」策略。

**B. 需适配（改接口不改逻辑）**

- `server.py` 的路由分派：若保留 HTTP 可原样；若换 IPC，需要把 5 个 `do_*` 方法拆成命令处理器（约 3790 行里大部分是参数校验与错误映射，可保留）。
- SSE 流 → 原生事件回调 / `IAsyncEnumerable`。
- `_read_json` 的 64KB 默认 + 图片 12/40MB 上限 → 新传输层的帧大小限制。
- 前端纯逻辑模块（`board-geometry.js`、`geometry.js`、`cardmap-layout.js` 的比例换算、`assistant-layout.js` 偏好）：算法可移植，需换成目标语言。
- 主题令牌映射规则（`_build/site_ui_theme.py`）：从生成 CSS 改成生成原生资源字典。

**C. 必须重写（成本主体）**

- 37 个前端 JS 模块（约 15.5k 行）+ 5.4k 行 CSS + `index.html` / `notes.html` 结构。
- 5 个随包插件（尤其 `dict` 的 273 个数据文件是数据可留，UI 要重写）。
- 插件宿主与权限代理（安全模型要重新设计，不能简单照搬 iframe 沙箱假设）。
- 富文本渲染栈：CodeMirror 6 / marked / DOMPurify / KaTeX / mermaid / highlight.js 在原生侧没有一一对应。
- Tauri `lib.rs` 的进程/窗口/托盘（用 Win32 / WinUI 等价重写，量很小）。

### 8.4 技术路线对比（供拍板，不代表结论）

| 路线 | UI 技术 | 后端 | 优点 | 代价 / 风险 |
|---|---|---|---|---|
| **R1 · C#/.NET 8 + WinUI 3** | Windows App SDK / XAML / Win2D / SkiaSharp | 保留 Python sidecar（HTTP 或 Named Pipe），或 pythonnet 进程内调用 | 生态最全、开发效率最高、原生控件与文件对话框/托盘/通知齐全、可 MSIX 分发 | WinUI3 对自绘 PDF/白板仍需写渲染层；mermaid/KaTeX 缺原生等价物 |
| **R2 · C#/.NET + WPF** | XAML + DrawingVisual / WritableBitmap | 同上 | 成熟稳定、自绘与命中测试资料多、比 WinUI3 上手快 | UI 观感偏旧；高 DPI/暗色需要额外打磨 |
| **R3 · C++ / Win32 + PDFium + Skia** | 纯原生绘制 | C++ 重写或保留 Python sidecar | 性能与体积最佳、无运行时依赖 | 开发周期最长，业务规则重写风险最大 |
| **R4 · Rust + windows-rs + wgpu/Skia** | 原生窗口 + 自绘 | 复用现有 Rust 经验，Python 保留 | 与现有 Tauri 工具链部分延续、内存安全 | UI 生态最弱，富文本/插件几乎全要自研 |
| **R5 · 渐进过渡（推荐先评估）** | 先做**原生窗口 + 原生 PDF 视图 + 原生设置/笔记壳**，暂时保留 Python 服务 | 保留 | 每一步都可验收、数据零迁移、随时可回退 | 中间态会短期存在「原生窗口 + 少量 WebView 岛」，需明确哪些岛最终要消灭 |

> 无论选哪条，**L3（Python 业务层 + SQLite）都不建议一起重写**：它承载 36 条迁移、PDF 注释镜像语义、OCR 路由、FTS5 中文检索等大量已验证规则，重写等于把 873 项 Python 测试全部作废。

### 8.5 建议的目标架构（形态示意，非选型结论）

```
┌────────────────────────────────────────────────────────────┐
│ Reader.exe（原生 Windows 进程）                            │
│  ├─ MainWindow / NotesWindow / CardMapPanel（原生 HWND）  │
│  ├─ PDF 视图：PDFium → Direct2D/Skia 表面 + 自绘文字层    │
│  ├─ 原生控件：批注栏、设置、AI 面板、笔记编辑器、白板画布│
│  ├─ 扩展宿主：进程外插件 + JSON-RPC + 权限清单（新设计） │
│  └─ 本地服务客户端（HTTP 回环 / Named Pipe / 进程内）     │
└──────────────────────┬─────────────────────────────────────┘
                       │ 同一台机器、不对外监听或仅 127.0.0.1
                       ▼
┌────────────────────────────────────────────────────────────┐
│ reader-service（无 UI）                                    │
│  · 现有 20+ Python 服务对象，业务逻辑不变                 │
│  · state.sqlite3 / blobs / library / mindmap-images        │
│  · OCR / PDF 写回 / AI / FTS5 / 导图 / Anki               │
└────────────────────────────────────────────────────────────┘
```

**关键设计原则（由现状推导）**：

1. **数据零迁移**：原生版直接读写同一份 `state.sqlite3` 与 `blobs/`，用户升级不丢批注/笔记/进度；`Reader\` 目录布局保持。
2. **业务规则单一来源**：判题、cloze 校验、批注写回 marker、弱引用 MISSING、FTS5 bigram 等只在 Python 侧实现一次，UI 不复制规则。
3. **传输可先不动**：第一阶段继续用 `127.0.0.1` + token + JSON/SSE，前端从 WebView 换成原生 HTTP 客户端即可，风险最低；后续再视性能换 Named Pipe。
4. **安全边界重做**：现在的「同源 + iframe + postMessage 白名单」在原生进程外插件模型下不成立，需要重新定义：插件能力清单、最小权限、签名/来源校验、崩溃隔离。
5. **AI Key 与凭据**：继续走 Windows 凭据管理器，原生侧可直接用 `CredRead/CredWrite` 或 .NET `ProtectedData`，语义不变。

### 8.6 模块迁移映射表

| 现有 | 原生对应 | 备注 |
|---|---|---|
| `app/src-tauri/src/lib.rs` | `App.xaml.cs` / `WinMain` + 进程管理 + 托盘 + 单实例 | Job Object 的 kill-on-close 语义要保留 |
| `tauri.conf.json` 窗口 | 原生窗口资源 / XAML Window | 主窗 1280×860、笔记窗 520×720、导图分屏 20~80% |
| `构建外壳.py` + `app/dist/index.html` | 不再需要 | 启动页消失，直接进主窗 |
| `static/index.html` + `app.js` | 主窗 XAML/组合根 | 30+ 模块拆成 ViewModel / 控件 |
| `pdf-session.js` / `geometry.js` / `reading-display.js` | `PdfView` 控件 + 页缓存 + 视口计算 | 算法可移植；渲染换 PDFium |
| `selection.js` / `foundation.resolve_text_selection` | 原生文本选择控制器 | 竖排判定、quad 命中、跨行合并要重测 |
| `annotation-*.js` | `AnnotationLayer` 自绘 + 批注面板 | 六类批注的绘制与编辑 |
| `assistant-*.js` | `AssistantPanel` + 富文本渲染 | 流式、引用回跳、布局偏好 |
| `notes-editor.js` / `notes-render.js` | 原生编辑器 + Markdown 渲染 | 需决定 LaTeX/mermaid 是替代还是降级 |
| `cardmap-*.js` / `plugins/mindmap/*` | `CardMapPanel` + `BoardCanvas` 自绘 | `board-geometry.js` 纯几何可移植；导出 PNG 改为直接从原生画布出图（**不再有 foreignObject 污染问题**） |
| `plugin-host.js` + `plugins/registry.py` | 新扩展宿主 + 保留 manifest 校验规则 | 5 个插件 UI 重写；数据文件（词典）可留 |
| `theme.css` / `site-ui.css` | 主题资源字典 | 亮/暗两套，批注语义色保持本色 |
| `server.py` 五个 `do_*` | 保留 HTTP 或拆成 IPC 命令处理器 | 参数校验与错误映射可复用 |
| `发布安装版.ps1` | 保留 NSIS/MSIX；去掉 Tauri 与 WebView2 离线安装器 | 安装包体积可显著下降 |

### 8.7 分阶段路线建议

| 阶段 | 目标 | 交付与验收 | 回退 |
|---|---|---|---|
| **P0 · 冻结契约** | 把 `server.py` 的全部路由、请求/响应结构、SSE 事件、错误码导出成机器可读契约；补齐 API 测试 | 契约文档 + 873 项 Python 测试全绿 | 纯文档，无风险 |
| **P1 · 原生骨架** | 原生窗口 + 托盘 + 单实例 + 进程管理；**先保留 WebView2 作为过渡视图**验证握手与数据目录 | 双击 exe 出窗口、退出无残留进程、`Reader\` 数据原样可读 | 旧 Tauri 包可随时装回 |
| **P2 · 核心阅读视图** | 原生 PDF 视图（PDFium + 自绘文字层/批注层）+ 书架 + 阅读位置 + 搜索；先不接 AI/笔记/插件 | 真实教材可导入、翻页、缩放、选字、高亮、写回 PDF 对照一致 | 保留 WebView 岛跑未迁移模块 |
| **P3 · 功能迁移** | 按使用频率依次接：批注面板 → AI 助手 → 笔记 → 卡片导图/白板 → Anki → 教材检索 → 导读/练习 | 每个模块与旧版做数据对照（同一 `state.sqlite3` 双端读） | 未迁移模块仍走过渡视图 |
| **P4 · 去壳收尾** | 重写插件扩展模型、移除最后一个 WebView、转 MSIX/NSIS 纯原生包 | 任务管理器无 WebView2 子进程；干净虚拟机装完即用；PDF/AI/插件全链路验收 | 旧版安装包保留一个版本 |

> 这个排法的理由：**先拿掉「外壳」再拿掉「网页」**，但每一步都保持数据兼容与可回退；不建议一次性全量重写（15.5k 行前端 + 5 插件 + 富文本栈同时重做，验收面过大）。

### 8.8 风险清单

| 风险 | 影响 | 对策 |
|---|---|---|
| 富文本生态缺口（mermaid / KaTeX / CodeMirror 6） | 笔记与 AI 回答体验明显退化 | 先定「保留 / 替代 / 降级」清单；必要时允许受限的富文本岛并明确最终消灭时间 |
| 文字层与选区算法移植 | 扫描件选字、批注锚定、竖排判定全要重测 | 以 `foundation.overlay()` 的 quad 输出做黄金数据，原生侧做逐页对比测试 |
| 插件模型重做 | 5 个随包插件 + 第三方插件全部失效 | 先只迁移 3 个高频插件；定义稳定 IPC 契约与能力清单后再开放第三方 |
| 双端并存的会话/token 语义 | 原生客户端若继续用 HTTP，token/cookie/401 逻辑要重做 | 保留 `_authorized()` 语义；或换 Named Pipe + 进程身份校验（更安全） |
| 数据兼容 | 迁移若改 schema 会破坏旧版回退 | P0–P3 一律**只读/只写现有表**，不新增迁移；新字段需求推迟到 P4 之后 |
| 体积与分发 | 若同时保留 .NET 运行时 + Python + OCR 权重 | 用 self-contained 单文件发布或 MSIX；OCR 权重按需下载 |
| 工期 | 全量原生化是**月级**而非周级（对比 2.0 Tauri 化只用 4.5 天，因为那次前端一行未改） | 按 P1–P4 分阶段验收，每阶段可独立停用 |

### 8.9 需要拍板的决策点

1. **UI 技术栈**：R1 WinUI 3 / R2 WPF / R3 C++ 原生 / R4 Rust / R5 渐进过渡，选哪条？
2. **Python 后端去留**：继续作为独立 sidecar（HTTP/IPC）／用 pythonnet 嵌入 .NET 进程／逐步用 C# 重写？
3. **富文本降级边界**：mermaid、LaTeX、代码高亮在原生版里是「必须保留」还是「可降级为纯文本 + 图片」？
4. **插件是否保留扩展能力**：先只做 5 个内置能力的原生实现，还是第一阶段就设计第三方插件契约？
5. **是否保留 WebView2 过渡岛**：P1–P3 允许短期共存，还是要求从第一版起就 100% 无 WebView？
6. **数据兼容承诺**：原生版是否必须能直接打开现有 `D:\LearningTools\Reader\`（建议：是）。

> **2026-12-09 更新**：以上 6 点已由用户拍板，本章 §8.4 / §8.7 / §8.9 的「供拍板」表述保留作为历史记录，实际选型与路线以
> `SW_Guided_Reader-原生Windows改造实施方案.md` 为准。关键差异：UI 采用原生控件复刻 Obsidian 视觉语言（非 Electron）；
> Python sidecar 保留；mermaid / LaTeX 保留语法、替换渲染引擎；插件契约提前到 P0 冻结；**全程禁止 WebView2 过渡岛**；
> 原生版直读现有 `Reader\` 目录、零数据迁移。

---

## 附录 A · HTTP 路由速查

> 完整清单以 `src/reader_service/server.py` 顶部的 `re.compile` 常量为准；下表按域归并。

| 域 | 典型路径 | 方法 |
|---|---|---|
| 健康 / 会话 | `/api/health`、`/api/about` | GET |
| 书库 | `/api/books`、`/api/books/<id>` | GET / POST / DELETE |
| 修订与页面 | `/api/revisions/<id>/{pdf,cover,position,preparation,preparation/events,search,outline,page-labels,overlay,reading-context}` | GET / POST / PUT |
| 批注 | `/api/revisions/<id>/annotations[/{aid,sync}]`、`/annotations/import-bookmarks`、`/annotation-review` | GET / POST / PATCH / DELETE |
| AI 助手 | `/api/revisions/<id>/assistant/{ask,save,history,history/<id>}`、`/visual-region`、`/assistant/bakeoff` | GET / POST / DELETE |
| 设置 / 凭据 | `/api/settings/*`、`/api/settings/providers/<name>/key` | GET / PUT / DELETE |
| 技能 / 插件 | `/api/skills[/{name,enabled,library,restore}]`、`/api/plugins[/{id,enabled}]`、`/plugins/<id>/<path>` | GET / POST / PATCH / DELETE |
| 笔记 | `/api/notes`、`/api/notes/<id>`、`/api/notes/export`、`/api/notes/<id>/export` | GET / POST / PATCH / DELETE |
| 导图 / 白板 | `/api/mindmaps[...]`、`/nodes`、`/edges`、`/groups`、`/board`、`/batch`、`/refs/state`、`/restore`、`/export`、`/images`、`/export-image`、`/api/mindmaps/images/<file>` | GET / POST / PATCH / DELETE |
| Anki | `/api/anki/cards[/<id>]`、`/api/anki/export` | GET / POST / PATCH / DELETE |
| 教材检索 | `/api/library/chunk/<id>`、`/api/textbooks/*` | GET / POST |
| 静态资源 | `/`、`/index.html`、`/notes.html`、`/vendor/*`、`/plugins/<id>/*`、`/*.js|css|svg` | GET |

**请求体上限**：默认 `_read_json` 64KB；`POST /api/mindmaps/<id>/images` 12MB；`POST /api/mindmaps/<id>/export-image` 40MB；插件 zip 300MB。

## 附录 B · 数据库迁移速查

| 号 | 内容 |
|---|---|
| 1 | `books` / `book_source_revisions` / `reading_positions` |
| 2 | `foundation_version` / `ocr_pages` / `ocr_lines` / `jobs` |
| 3–11 | 锚点兼容重置、批注、知识点、教学、学习记忆、阅读、练习表等（内联 DDL） |
| 12–19 | `LEARNING` / `SECTION` / `TEACHING` / `INLINE_TEACHING` / `MEMORY` / `READING` / `STABLE_TOPIC` / `MASTER_REASONING` |
| 20–26 | **编号缺失**（历史废弃跳过，非错误） |
| 27 | `PRACTICE_TABLES_DROP` |
| 28 / 30 / 31 | 批注 kinds、note kinds、hex 颜色 |
| 29 | `ASSISTANT_HISTORY` |
| 32 | `NOTES` |
| 33 | `MINDMAP`（三表 + `@{uuid|文本}` 弱引用、删批注→MISSING） |
| 34 | `ANKI` |
| 35 | `CARDMAP`（`kind/back/tags`） |
| 36 | `CANVAS`（`layout_mode`、节点 `x/y/w/h/group_id`、`mindmap_edges`、`mindmap_groups`） |

## 附录 C · 关键文件索引

| 文件 | 职责 |
|---|---|
| `app/src-tauri/src/lib.rs` | 外壳全部逻辑：进程、窗口、托盘、握手、Job Object |
| `构建外壳.py` | 生成 Tauri 启动页（原生化后删除） |
| `发布安装版.ps1` | 一键构建与两个发布产物 |
| `408-guided-reader/sidecar/reader-service.spec` | PyInstaller onedir 资源收集 |
| `src/reader_service/__main__.py` | 组合根、READY、启动文件 |
| `src/reader_service/server.py` | HTTP 分派、鉴权、静态资源、SSE、错误映射 |
| `src/reader_service/library/database.py` | 36 条迁移 + `connect()` 投影缓存 |
| `src/reader_service/storage.py` | 受管路径、blob 去重 |
| `src/reader_service/appbase.py` | frozen 下 `sys._MEIPASS` 资源定位 |
| `src/reader_service/foundation/service.py` | 页渲染、OCR、文字层、搜索、选区投影 |
| `src/reader_service/annotation/pdf_sync.py` | PDF 注释镜像增量写回 |
| `src/reader_service/mindmap/service.py` | 导图/白板数据、弱引用、快照 |
| `src/reader_service/plugins/registry.py` | 插件 manifest 校验与装卸 |
| `src/reader_service/static/app.js` | 前端组合根 |
| `src/reader_service/static/plugin-host.js` | 插件代理与安全白名单 |
| `src/reader_service/static/cardmap-panel.js` / `cardmap-layout.js` | 导图分屏与比例偏好 |
| `plugins/mindmap/canvas.js` / `board-geometry.js` / `inline-md.js` | 白板、几何、Markdown/Wiki 链接 |
| `_build/site_ui_theme.py` | 生成 `static/site-ui.css`（勿手改生成物） |

## 附录 D · 已知约束速查（写给接手者）

1. 后端改 Python 代码 → **必须重跑 PyInstaller**；只改 `static`/`plugins` 可热替换文件（插件缓存 1 小时需强刷）。
2. `blob:` URL 加载含 `foreignObject` 的 SVG 会污染 canvas → 导出 PNG 必须用 `data:` URL，且 SVG 内图片全部内联。
3. `mimetypes.guess_extension("image/webp")` 在 Python 3.12 返回 `None`，图片后缀按文件名白名单判定。
4. `_read_json` 默认 64KB，图片类请求体必须显式放宽。
5. 边/组只对 `graph_id` 级联，**绝不级联节点 id**；删节点要显式清边。
6. `save_board()` 的 groups 是 upsert，否则成组时 `group_id` 悬空。
7. 背面/标签自动保存走 `applyGraphQuiet`，不能走 `write()`（重建输入框丢焦点）。
8. 「卡片导图」菜单按钮不能套 `plugin-menu-entry` 类名（会被 `renderMenuEntries()` 删掉重建）。
9. `native_dialog.py` 的另存为必须有 owner 窗口；无对话框环境返回 `cancelled: true`。
10. Git Bash 给 Windows exe 传 `/参数` 一律加 `MSYS2_ARG_CONV_EXCL='*'`。
11. 工作树 CRLF；`.bat` UTF-8 无 BOM、`chcp 65001`；`.ps1` UTF-8 with BOM；脚本输出用中文。
12. pytest 用 `408-guided-reader/.venv/Scripts/python.exe`，`--basetemp` 指向全新短目录。
13. 插件权限规则匹配**含 query 的完整 path**；宿主默认拒绝。
14. 主题在 `html[data-theme]` 与 `body[data-theme]` 都要镜像；深色 PDF 纸面 `filter:none`，批注语义色保留本色。

---

**文档结束**。本文档描述的是 2026-12-09 的工作树事实；若后续重打包 2.3.4 / 提交 / 发布，请同步更新 §0.1 与 §7.4。
