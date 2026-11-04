# Anki 制卡插件 · 可行性方案

状态：**待拍板**
日期：2026-11-02
关联：`插件开发文档.md`（插件协议）、`思维导图插件-可行性方案.md`（migration/权限/另存为先例）

---

## 1. 需求复述与关键决策点

| # | 需求原文 | 方案口径 |
| --- | --- | --- |
| 1 | 选中文本 → 交互菜单「制卡」弹窗 | 走现有 `selection` surface：选区菜单加「制卡」按钮（order 55），点击打开插件窗口并把所选文字预填进编辑器 |
| 2 | 窗口内所选文字按 **Alt+Q** 变 `{{c1::……}}` | 编辑器内选中文字按 Alt+Q：未挖空→包成 `{{c1::选中}}`；已是挖空→解开（toggle）。另有 c1–c5 按钮、编号可选、提示语法 `{{c1::词::提示}}` |
| 3 | 保存在 APP 内 | 服务端 SQLite 落库（migration 34），按书 revision 归属，随用户数据目录走、随更新包升级保留 |
| 4 | 工具栏 Anki 按钮打开卡片列表 | 插件机制**没有**"工具栏图标"能力（工具栏 1024px 下已放不下）。提供：①「···」更多菜单加「Anki 制卡」项（通用小扩展，见 §7）；②设置 → 插件里的「打开」 |
| 5 | 列表管理每张卡（增改删） | 窗口默认视图=卡片列表：复选框、全选/全不选/反选、行内编辑/删除、书与牌组过滤 |
| 6 | 勾选导出 .apkg，需设置牌组名，系统另存为选位置 | `POST /api/anki/export`：服务端用选中卡片生成 apkg → 复用 `ask_save_path()` 原生「另存为」→ 落盘。牌组名在导出时填写（默认书名） |

**需要拍板的点**（§10 汇总）：工具栏入口形态、挖空编号策略、是否允许跨书混选导出、genanki 依赖取舍。

---

## 2. .apkg 格式调研（基于示例 `中医内科学.apkg` 实测）

解开示例包，内部四个文件：

| 文件 | 内容 |
| --- | --- |
| `collection.anki2` | **legacy** SQLite（col/notes/cards/graves 五表），本示例里只有 1 条占位笔记（"请更新至 Anki 的最新版本…"）——新版 Anki 不勾"支持旧版"导出时，这里只是兼容壳 |
| `collection.anki21b` | 新格式：zstd 压缩的 SQLite + protobuf，真数据在这里 |
| `media` | zstd 压缩的 JSON（编号→文件名映射），无媒体时为空 |
| `meta` | 导出元信息（2 字节 protobuf） |

**结论与路线**：

1. **我们生成 legacy-only 包**（`collection.anki2` ver=11 + 空 `media`）。Anki 至今保留 legacy 导入路径（genanki 生态十年如此），新旧版本都能导；不碰 protobuf/zstd，零外部依赖风险。
2. 官方 Cloze 模型约定（从示例包提取，直接沿用）：
   - 字段：`Text`（挖空正文）、`Back Extra`（背面补充）；
   - 正面模板：`{{cloze:Text}}`；背面：`{{cloze:Text}}<br>{{Back Extra}}`；`model type = 1`（cloze）；
   - `{{c1::a::b}}` 中第二个 `::` 后是提示（正面挖空处显示提示而非省略号）；
   - 同一 `cN` 出现多次=同一张卡的多个空；不同 `cN` = 多张卡。
3. 牌组名支持 `父::子` 嵌套（Anki 惯例），导出时按名字建牌组，导入自动归并。

**幂等设计（关键）**：笔记 `guid` 用 `hash(book_revision_id + card_id)` 确定性生成。同一张卡反复导出 → Anki 按 guid 识别为**同一条笔记，更新而非新建**；改了挖空再导出 → Anki 里同步更新。`deck_id`/`model_id` 同理用名字/常量哈希固定。

---

## 3. 技术选型

### 3.1 apkg 生成：引入 genanki（推荐）或手写

| | genanki（锁 `genanki==1.0.0`） | 手写 schema |
| --- | --- | --- |
| 导入兼容性风险 | **归零**（行业标准，十年生产验证） | 中——col.conf/dconf/scm 等字段值需逐一查证，错一处导入即失败，且只有真机 Anki 才能验出来 |
| 依赖 | +5 个纯 Python 包（cached-property / chevron / frozendict / pyyaml，共 ~300KB，无二进制，PyInstaller 免特殊处理） | 零 |
| guid/幂等 | 内建（传 guid 即可） | 自己实现 |
| 维护 | 库已稳定不更新（对我们是优点） | 自己养 |

**推荐 genanki**：本需求核心风险就是"生成的包 Anki 认不认"，这钱值得花。若评审否掉依赖，降级路径是手写（参照 genanki 的 schema 常量抄一份，~200 行），真机导入验收兜底——两版生成器接口一致，可互换。

### 3.2 其余全部沿用既有机制，不引入新框架

| 关注点 | 复用 |
| --- | --- |
| 数据落库 | migration 34（参照 mindmap_schema.py 的写法，注册进 `library/database.py` 的 MIGRATIONS） |
| 插件通信 | `lt-plugin-request` 代理 + `lt-plugin-context`，零新增协议 |
| 系统另存为 | `native_dialog.ask_save_path()`（mindmap 导出同款，owner 窗口链已解决） |
| 卡片归属书 | `book_source_revision_id`，与批注同口径 |

---

## 4. 数据模型（migration 34 草案）

```sql
-- Anki 制卡：每行一张"填空笔记"（一个 Text 字段，多张卡由 cN 组号派生）
CREATE TABLE anki_cards (
    id                   TEXT PRIMARY KEY,      -- uuid4
    book_source_revision_id TEXT NOT NULL,      -- 归属书版本（与批注同口径）
    deck_name            TEXT NOT NULL DEFAULT '',  -- 建议牌组，可空（导出时再填）
    text                 TEXT NOT NULL,          -- 挖空正文，含 {{cN::…}}
    extra                TEXT NOT NULL DEFAULT '',-- 背面补充（Back Extra）
    tags                 TEXT NOT NULL DEFAULT '',-- 空格分隔标签
    created_at           REAL NOT NULL,
    updated_at           REAL NOT NULL
);
CREATE INDEX anki_cards_revision ON anki_cards(book_source_revision_id);
```

要点：

- **一卡=一条笔记**，不是"一个挖空=一条"。挖空组数（c1…cN）在 Anki 里派生成多张卡片，我们存原文。
- `deck_name` 只作"上次用过的牌组"记忆与批量改牌组入口；**导出时的牌组名以导出对话框为准**（可一键"按书名"）。
- 卡片随书版本：书重传产生新 revision 后旧卡挂旧 revision。列表提供"本书（当前版本）/全部"两档视图，"全部"里显示书名列。不做跨 revision 迁移（批注同样不做，保持一致）。

---

## 5. 服务端：模块与端点

### 5.1 新增模块

```
src/reader_service/anki/
├── __init__.py
├── service.py      # CRUD + 导出编排（选卡→genanki→ask_save_path→落盘）
├── apkg.py         # genanki 封装：固定 model_id、guid 规则、Cloze 模板、牌组名清洗
└── cloze.py        # 挖空解析/校验（与插件端 JS 同一口径，服务端做最后校验）
```

`server.py` 的 `handler_factory` 增加 `anki` 参数，仿 mindmap 接线。

### 5.2 端点（全部要求登录 token；插件走代理）

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/anki/cards?revision_id=&deck=&q=` | GET | 列表（支持按书/牌组/关键词过滤） |
| `/api/anki/cards` | POST | 新建 `{revision_id, text, extra, tags, deck_name?}` |
| `/api/anki/cards/<id>` | PATCH | 改 text/extra/tags/deck_name |
| `/api/anki/cards/<id>` | DELETE | 删除（硬删，导出前有确认） |
| `/api/anki/export` | POST | `{card_ids[], deck_name, filename}` → 生成 apkg → `ask_save_path` → 落盘，返回 `{saved, path}` / `{saved:false, cancelled:true}` |

导出校验：`card_ids` 非空（400）、牌组名合法（禁 `"` 与首尾空白，`::` 允许=嵌套；清洗后为空→回退书名）、filename 只取 basename、生成失败 500 带原因。`DialogUnavailable`（无头/异常环境）回落保存到「下载」文件夹并如实返回路径——与笔记导出同一行为。

### 5.3 权限（两处登记）

```python
# registry.py
PERMISSIONS = {"annotations:read", "outline:read", "mindmap:write", "anki:write"}

# plugin-host.js PERMISSION_RULES 新增
{ pattern: /^\/api\/anki\/cards/, methods: ["GET", "POST"], need: "anki:write" },
{ pattern: /^\/api\/anki\/cards\/[0-9a-f-]+$/, methods: ["PATCH", "DELETE"], need: "anki:write" },
{ pattern: /^\/api\/anki\/export$/, methods: ["POST"], need: "anki:write" },
```

`anki:write` 语义：**只能读写"卡片表"，读不到批注/书单**（需要 bookTitle/revisionId 时用上下文里已有的）。清单脚本与开发文档的权限表同步更新。

---

## 6. 插件端（`plugins/anki-cards/`）

### 6.1 manifest 草案

```json
{
  "schema": 1,
  "id": "anki-cards",
  "name": "Anki 制卡",
  "version": "1.0.0",
  "description": "把选中的正文做成 Anki 填空卡：Alt+Q 挖空，APP 内管理，导出 .apkg 直接导入 Anki。",
  "author": "local",
  "entry": "index.html",
  "icon": "icon.svg",
  "category": "记忆",
  "surface": ["window", "selection"],
  "menu": { "label": "Anki 制卡" },
  "window": { "width": 1180, "height": 800, "title": "Anki 制卡", "resizable": true },
  "selection": {
    "actions": [
      {
        "id": "make-card",
        "label": "制卡",
        "title": "把所选文字做成 Anki 填空卡",
        "order": 55,
        "accepts": ["text"],
        "maxChars": 2000,
        "stripPunctuation": false
      }
    ]
  },
  "permissions": ["anki:write"]
}
```

### 6.2 窗口视图（两个状态，同一页切换）

**A. 卡片列表（默认，工具栏/菜单进入）**

```
┌ 过滤：[本书 ▾] [全部牌组 ▾] [搜索…]        [全选][全不选][反选] ┐
│ ☑ 《伤寒论讲义》p.12  太阳病{{c1::脉浮}}…   [编辑] [删除]      │
│ ☐ …                                                          │
├──────────────────────────────────────────────────────────────┤
│ 已选 3 张   [删除所选]   牌组名 [伤寒论讲义________] [导出 .apkg] │
└──────────────────────────────────────────────────────────────┘
```

- 行首复选框；表头三连按钮对应"全选 / 全不选 / 反选"；
- 每行显示：书名、页码（来自创建时的上下文，存 text 首行注释？**不存**——页码由批注式锚点提供成本高，P0 显示创建时间即可，页码列 P1 再议）、挖空正文摘要；
- 导出：牌组名输入框（默认当前书名，记忆上次输入），点「导出 .apkg」→ 服务端生成 → 系统另存为对话框 → toast 回报保存路径 / 用户取消。

**B. 单卡编辑（「制卡」或「编辑」进入）**

```
┌ 原文（可再编辑）────────────────────────────┐
│ 太阳病的主脉是脉浮，主症是恶寒。              │
├ 工具条：[c1][c2][c3][c4][c5]  Alt+Q=挖空/取消  提示语法 {{c1::词::提示}} ┤
│ （在上方选中一段文字，按 Alt+Q 或点编号按钮）     │
├ 预览 ────────────────────────────────┤
│ 卡 1/2：太阳病的主脉是 [ … ]，主症是恶寒。  （正面）│
│ 卡 2/2：太阳病的主脉是脉浮，主症是 [ … ]。  （正面）│
├ 背面补充 [____]   标签 [太阳病 病机]   牌组 [伤寒论讲义 ▾] ┤
│                          [保存] [保存并新建] [取消] │
└────────────────────────────────────────┘
```

- **Alt+Q**：编辑器内选区 → 包 `{{c1::…}}`（默认组号跟随"上一次挖空的组号"，首次为 c1；按住 Shift+Alt+Q 换下一组号 cN+1）；对已挖空选区再按 = 解开。写明：这是**插件 iframe 内**的快捷键，不抢宿主焦点，与宿主快捷键表无冲突（宿主无 Alt+Q）。
- 预览按 Anki 语义逐组渲染：正面该组显 `[ … ]`（有提示显提示）、其余组显原文；背面展开全部。预览用转义后纯文本+`<mark>`，不引入富文本解析（XSS 面为零）。
- 保存 = POST/PATCH 后回列表并刷新；「保存并新建」保留牌组/标签继续下一张。
- 服务端保存前用 `cloze.py` 校验：括号配对、组号 1–99、无嵌套 `{{`；不合法返回 400 与位置提示，前端定位到出错片段。

### 6.3 与宿主的全部交互（就这四条）

```js
// 1. 首屏/换肤：lt-plugin-context（query + message 双通道，见开发文档 §6）
// 2. 读卡：   request(`/api/anki/cards?revision_id=${ctx.selection.revisionId}`)
// 3. 写卡：   request('/api/anki/cards', { method:'POST', body:{...} })
// 4. 导出：   request('/api/anki/export', { method:'POST', body:{card_ids, deck_name, filename} })
//            → {saved:true, path} toast；{saved:false, cancelled:true} 静默
```

---

## 7. 宿主小扩展：「···」菜单的 window 插件入口（通用）

**动机**：用户要"工具栏 Anki 按钮"。工具栏横向空间在 1024px 下已饱和（上次重叠教训），图标位不可再扩；「···」更多菜单是既有收口（阅读尺开关就在这）。把它做成**通用机制**而非 Anki 特例：

- `registry.py`：manifest 新增可选 `menu: { "label": "…" }`（≤16 字，有它=要在「···」菜单出现）；`to_json` 带出。
- `app.js`：`pluginHost.refresh()` 后，把所有 `menu.label` 且启用的 window 插件渲染为菜单项（prepend，图标取插件 icon，点击 `pluginHost.openWindow(id)`）。
- `styles.css`：菜单项样式，沿用 `#reader .toolbar #reader-more-menu` 三级选择器 + 自适应宽度（(3,1,0) 特异性教训直接写进实现）。
- 单测：manifest 校验、菜单渲染、停用插件不出现。

以后任何 window 插件都能声明这个入口（思维导图也可顺手加上，单独小改动）。

---

## 8. 测试与验收

**pytest（预计 ~35 例）**

- `cloze.py`：解析/配对/组号边界/提示语法/嵌套拒绝；
- `apkg.py`：生成→`sqlite3` 读回校验（notes 数=勾选数、cards 数=组号数、mid/deck/guid 确定性、tags 透传）；空选择 400；牌组名清洗；
- 端点：无 token 401、无权限 403（代理层）、CRUD、export 的另存为三态（落盘/取消/DialogUnavailable 回落，mock `ask_save_path`）。

**npm（插件协议护栏，~10 例）**

- manifest 校验（menu 段）、PERMISSION_RULES 放行矩阵、编辑器挖空 toggle 逻辑（纯函数抽出）。

**e2e + 真机（用户参与）**

- Playwright：制卡→挖空→保存→列表→勾选→导出（mock 对话框路径）全链路；
- **真机验收问句**（同思维导图交付惯例）：
  1. 选区「制卡」→ 窗口预填 → 选中"脉浮"按 Alt+Q → 变 `{{c1::脉浮}}` → 再按取消 → 再按恢复；
  2. 保存后列表可见，改/删即时生效；
  3. 导出 → 系统另存为出现且落盘正确 → **在 Anki 里导入**：卡数=组数、正面挖空背面展开、牌组名正确；
  4. 同一张卡改文字后再次导出导入 → Anki 里是**更新不是新建**（guid 幂等）。

---

## 9. 分期

| 期 | 内容 |
| --- | --- |
| **P0** | 全部核心闭环：migration 34 + 4 端点 + genanki 封装 + 插件窗口（列表/编辑/Alt+Q/导出）+ 「···」菜单扩展 + 权限与文档更新 + 全部测试 |
| P1 | region 截图卡（图片挖空，apkg media 文件）；页码列（创建时记 page）；批注面板"一键制卡"；全局 Alt+Q（宿主页直接唤起，需查快捷键冲突表）；导出进度条（>500 张时） |
| P2 | AnkiConnect 直连（装了 Anki 的机器免导包一步同步）；按章节自动分牌组 |

---

## 10. 待拍板

1. **依赖**：同意引入 `genanki==1.0.0`（+4 纯 Python 传递依赖，~300KB）？否 → 手写生成器（+真机验收兜底）。
2. **工具栏入口**：接受「···」菜单方案（§7 通用扩展），还是坚持要独立图标按钮（需挤占工具栏，1024px 下必然再挤压「问 AI」）？
3. **跨书导出**：允许"全部"视图里勾选不同书的卡一起导出一个 apkg（牌组名手填）？还是限单书？
4. **挖空默认组号**：Alt+Q 恒为 c1（简单直观，多组靠按钮），还是自动递增到最大组+1（顺手，但容易误出多卡）？方案默认**恒 c1、Shift+Alt+Q 递增**。
5. **删除语义**：硬删 + 导出前确认，还是进 `plugins-trash` 式回收站（表加 deleted_at）？方案默认**硬删**（卡片可再生成本低）。

拍板后我按 P0 静默开发 + 全环节自验 + 交付，与思维导图同流程。
