# OCR 插件化 / 内置化 可行性方案

> 提出时间：2026-10-31（2.1.1 之后）
> 待决策：要不要做、做到哪一档
> 结论先行：**能做，但不能做成"现在这种插件"；真正解决"用户得自己跑一个程序"的是内置引擎，不是插件。**

---

## 1. 一句话结论

| 问题 | 答案 |
|---|---|
| 能不能把 Umi-OCR 做成插件？ | **面板可以，引擎不行。** 插件在本项目里 = iframe + 静态资源，跑在 WebView 沙箱里，不能起进程、不能写库、不能进书页准备流水线 |
| 那"用户不用自己开 Umi-OCR"能做到吗？ | **能。** 两条路：① sidecar 自动发现并托管用户已装的 Umi-OCR；② 随包内置一个无 GUI 的 OCR 引擎进程 |
| 用户已拍板（10-31） | **直接内置引擎（方案 C），不依赖用户自行安装/启动 Umi-OCR**；安装包体积不是决策因素 |
| 内置选哪个引擎？ | **RapidOCR-json，默认挂 PP-OCRv4 模型**。实测（§4.0）：精度与 Paddle 打平（干净页 v4 还显著好 0.57pp），内存 381MB vs Paddle 2260MB、体积 92MB vs 297MB、不挑 CPU |
| 现在最该顺手修的坑 | OCR 端点写死 `127.0.0.1:1224`，而 Umi-OCR **端口被占用会自动 +1 且不通知**；用户界面上也没有任何地方能改端口 |

---

## 2. 现状体检（代码事实，不是印象）

### 2.1 OCR 在本项目里的位置

```
jobs/worker.py            → 逐页调度
foundation/service.py     → prepare_page()：内嵌文本可信就用 EMBEDDED，否则渲染成图 → OCR
foundation/umi_ocr.py     → UmiOcrEngine（HTTP 调 1224）
foundation/contracts.py   → OcrEngine Protocol（profile + prepare_page）
ocr_pages / ocr_lines     → 结果落库，选字、搜索、AI 出处全靠它
```

- 注入点是 `FoundationService(..., UmiOcrEngine, ...)`（`__main__.py:146`）——**换引擎只要换这个类**，扩展点是干净的。
- `UmiOcrEngine` 里除 HTTP 传输外，几何归一化（`normalize_quad`）、字格均分（`_even_cells`）、PNG 编码（`encode_png`）都可复用。
- `prepare_page()` 只在 `page_status != READY` 时跑，**不比较 `engine_profile`** → 换引擎不会让存量书重做 OCR，已识别的页继续用旧结果。

### 2.2 配置面

| 项 | 现状 |
|---|---|
| 端点 | 环境变量 `GUIDED_READER_UMI_OCR_ENDPOINT`，默认 `http://127.0.0.1:1224` |
| 开关 | `GUIDED_READER_UMI_OCR_DISABLED=1` |
| 语言 | `GUIDED_READER_UMI_OCR_LANGUAGE` |
| 超时 | `GUIDED_READER_UMI_OCR_TIMEOUT_SECONDS`（默认 120s） |
| 界面 | 设置页只有一行状态文本（`settings-ui.js:498`），**没有任何输入项** |
| 外壳 | `lib.rs:253` 只透传 `GUIDED_READER_DEFAULT_SKILLS_DIR`，OCR 变量用户无从设置 |

也就是说：**今天用户想改端口，只能去改系统环境变量**。

### 2.3 客户端已有的韧性（值得保留）

`UmiOcrClient` 做了三件对的事，换引擎时要原样保留：

1. **全局串行锁** —— Umi-OCR 官方文档明说"对并发支持较差，尽量不要并发调用"，还提到长批量会出现 `ECONNREFUSED`。串行 + 2 次重试正好对得上。
2. **重试 2 次** —— 官方把这种瞬时拒绝称为"正常现象，重新发起即可"。
3. **空结果二次尝试** —— `_extract()` 里对"非空白页返回 0 行"再跑一次，避免静默留洞。

---

## 3. 关于「插件」这个词的边界

`plugins/registry.py` 里写得很死：

```python
SURFACES = {"window", "selection"}          # 只有两种形态
ASSET_SUFFIXES = {".html", ".js", ".css", ...}  # 只服务静态资源
```

一个插件就是一个目录：`plugin.json` + HTML/JS/CSS，被 `plugin-host.js` 装进 iframe；`selection` 型还能在选区工具栏占个位置。它**没有**：

- 起进程的能力（沙箱）
- 直接读写 SQLite 的能力（没有句柄）
- 参与 job 编排的能力（那是 sidecar 内部）

而 OCR 是**书页准备的地基**：一张扫描页要先 OCR 出 `ocr_lines`，选字、搜索、AI 出处、批注定位才有坐标可用。这个位置决定它不能是一个"装上去才有、卸掉就没了"的插件——卸掉之后所有存量书的选字都会失效。

**所以"把 Umi-OCR 做成插件"这件事，正确的拆法是：**

- 「引擎」→ 属于 sidecar，用 `OcrEngine` 协议换实现，不做成插件；
- 「设置/诊断面板」→ **可以**做成 `window` 型插件，但它只有几百行，放进设置页更省事，独立成插件反而多一份维护成本。

### 3.1 一个意外的好消息：插件真能直连 Umi-OCR

如果将来想做「插件里的小工具」（比如截图识字、批量转写），这条路是通的：

Umi-OCR 的 HTTP 服务**默认开完整 CORS**，`web_server.py` 里：

```python
@UmiWeb.hook("after_request")
def _validate_after():
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, OPTIONS"
```

而且 `before_request` 专门处理 `OPTIONS` 预检。本项目页面也没有设 CSP（`grep Content-Security-Policy` 无命中）。插件页与宿主同源，还能从 `sessionStorage['reader-token']` 拿 token 调 `/api/*`（`notes.js` 已是这个模式）。

结论：**插件直连 1224 技术上可行**，但前提仍是"用户已经开着 Umi-OCR"。这不解决用户的原始痛点。

---

## 4. 三条路线的对比

### 方案 A：纯引导（最小）

插件/设置页里做：说明 + 下载链接 + 端口探测 + 状态。

- 用户仍要自己装、自己开、自己排端口。
- 只值 0.5 天，**不解决痛点**，不推荐单独做。

### 方案 B：sidecar 托管用户已装的 Umi-OCR（推荐先做）

sidecar 负责：找 → 起 → 探端口 → 保活 → 退出时收尾。

| 能力 | 怎么做 |
|---|---|
| 找 | 注册表（`HKCU/HKLM\...\Uninstall` 里 `DisplayName` 含 Umi-OCR）+ 常见路径（`%LOCALAPPDATA%\Programs\Umi-OCR`、`D:\Umi-OCR`、绿色版随包）+ 用户手填 |
| 起 | `Umi-OCR.exe --hide`（命令行手册里的"隐藏主窗口"）；**不传 `--show`**，用户不会看到一个大 GUI 弹出来 |
| 探端口 | **扫 1224–1240**，逐端口 `GET /` 看返回是否含 `Umi-OCR` 特征；别再假定 1224 |
| 保活 | 记录子进程 PID；`is_available()` 失败时先看进程还在不在，不在就重启一次（带退避） |
| 收尾 | sidecar 退出时 `Umi-OCR.exe --quit`（**只关自己起的那个**，不能关用户手动开的） |
| 配置落盘 | 新增 `settings.json` 的 `ocr` 段：`{backend, endpoint, executable, auto_start}`，设置页可改 |

体积：**0**。代价：用户仍要先装 Umi-OCR（98.5MB Rapid 版 / 128MB Paddle 版）。

### 方案 C：内置无 GUI 引擎（推荐最终做）

关键认知：**Umi-OCR 的 OCR 引擎本身就是个独立小程序**，它被 Umi-OCR 以"引擎插件"的形式调用。所以"内置"不等于把那个 98.5MB 的 Qt 大程序塞进来。

官方给出的两个引擎组件（`PaddleOCR-json` / `RapidOCR-json`）对比：

| 指标 | PaddleOCR-json | RapidOCR-json |
|---|---|---|
| CPU 要求 | **必须有 AVX**（奔腾/赛扬/凌动直接跑不起来） | 无特殊要求 |
| 组件体积（压缩 / 部署） | 52MB / **250MB** | 15MB / **30MB** |
| 初始化耗时 | 约 2s | **0.1s 内** |
| 识别速度 | 快（mkldnn） | 中等 |
| 内存峰值 | >2000MB | ~500MB |
| 附带语言库 | 简繁英日韩俄 | 简繁英日韩俄 |

→ **选 RapidOCR-json**：30MB、0.1s 起、不挑 CPU，对阅读器这种"一台笔记本上跑着"的场景最合适。

> ### 4.0 引擎实测（2026-10-31，用户拍板"要内置"后补做）
>
> 上表是官方 README 的数字，用户关心的核心是"**哪个更准**"，这不能靠 README 回答，于是做了 A/B 实测：
> 用用户资料库里的中医教材 PDF（453 页，含文字层），均匀抽 20 页渲染 300dpi PNG，**以 PDF 文字层为标准答案**；
> 另做一套**退化图**（旋转 ±0.8°、GaussianBlur 0.6、高斯噪声 σ=7、暗角、JPEG q62——模拟真实扫描件）。
> 三配置（Paddle v3 / Rapid v3 / Rapid v4，**Rapid 发行包自带 v4 模型**，传 `--det/--rec` 即切换）各跑两轮。
> 脚本：`408-guided-reader/_build/ocr_ab_bench.py`，原始数据：`E:\ocr-ab\results\`。
>
> **精度**（无序字准 = 只比较汉字多重集合、剥离流程图/表格区域的框顺序差异；框顺序本来就该 Reader 管线重排）：
>
> | 工况 | Paddle v3 | Rapid v3 | Rapid v4 |
> |---|---|---|---|
> | 干净页 无序字准 | 98.06% | 98.04% | **98.63%** |
> | 干净页 汉字CER | 3.46% | 3.62% | **2.84%** |
> | 退化页 无序字准 | **97.75%** | 97.68% | 97.60% |
> | 退化页 汉字CER | **3.71%** | 3.80% | 4.07% |
> | 单页耗时（300dpi 全页） | **1.0s** | 1.5s | 1.6s |
> | RSS 峰值（实测） | **2260MB** | 418MB | 381MB |
> | 部署体积（实测解压后） | 297MB | 92MB | 同左（v4 模型已含） |
>
> 配对 bootstrap 检验（n=20，20000 次重采样）：
> - 干净页 Rapid v4 比 Paddle v3 **显著高 0.57pp**（95%CI [+0.26, +0.91]）；
> - 退化页三者差距 ≤0.15pp，**均不显著**——v4 对噪声更敏感，干净页的优势在扫描件上没了。
>
> **错字类型三个引擎高度重合**：腠→滕、脘→皖/腕、溏→糖、暄→喧、谵→谱、涕→沸。
> 都是 PP-OCR 家族对中医术语形近字/生僻字的共同短板——换引擎解决不了，要靠词典后处理（这属于 Reader 层，不在本次范围）。
>
> **修正后的结论**：精度上两者同源同代、基本打平（README 表格里的"快/内存大"是真实差异，"准"不是）。
> 选型依据变成工程维度：Rapid 内存 381MB vs Paddle 2260MB（**差 5 倍**，阅读器常驻 OCR 时 Paddle 会明显挤占内存）、
> 体积 92MB vs 297MB、不挑 CPU、发行包自带 v4 模型；Paddle 唯二优势是快 35% 和项目还在维护（2024.8 vs 2023.9 停更）。
> **内置选 RapidOCR-json，默认用 v4 模型**；内存与体积对"随阅读器常驻"友好得多，精度不吃亏。
> Paddle 快的那 0.5s/页，在"用户手工圈选一小块截图"的真实使用节奏里感知不到。
>
> ### 4.1 真实扫描件实测 + 词典后处理验证（2026-10-31，用户提供《黄帝内经素问》校释上册）
>
> 用户给了真扫描件：558 页、无文字层、12.3MB（约 22KB/页，低码率）。自动倾斜检测 40 页：
> |角度|<0.5° 占 65%，0.5–1° 占 25%，>1° 占 10%，最歪 1.6°——用户说"很多歪的"属实。
> 选 6 歪页 + 6 正页跑三配置。**无标准答案，改用"分歧采样 + 人工看图判定"**：
> 两两对齐汉字流，取等长替换块共 28 处，裁原图局部逐处判定。
>
> **歪斜影响**：≤1.6° 的歪斜对置信度几乎无影响（正页/歪页平均置信差 <0.02），
> 两个引擎的检测器对这种程度都稳健；影响精度的是低码率 JPEG 的笔画糊化，不是歪斜本身。
>
> **人工判定分歧归属**（20 处可判定）：
> - Rapid v4 对 / Paddle v3 错：约 9 处（岐伯**曰**、禀承天气、消**烁**、息**贲**、**痿**易、**微**弦、高**于**肺…）
> - Paddle v3 对 / Rapid v4 错：约 5 处，集中在页眉大字"**卷**第X"（Rapid4 认成"老/无/裴"）与"**岐**伯"
> - 双引擎全错：约 2 处（风**疟**→疮/疤，按**跷**→暨/骄）——形近生僻字是 PP-OCR 家族共同短板
> - **结论**：正文识别 Rapid v4 明显更强；Paddle 的优势场景是页眉美术体大字（页眉可按固定区域物理滤除，不必依赖引擎）。
>
> **词典后处理验证（回答"能不能做"）**：
> 1. 盲替换不可行：8 个错形词里 6 个在 1.1 亿字语料中有真实用法（消炼×2、便糖×2、鼻沸×3、息贵×1、胃皖×3、皖痞×1），
>    盲替换会改错；且 OCR 输出中完整错形词几乎不出现——错误是**单字稀疏**的。
> 2. **混淆集 + 语料 n-gram 上下文选字可行**（实测 8 例全对）：
>    "秋善病风？"→ 疟:19 vs 疮:0（《素问》原文语料可救）；"冬不按？"→ 跷:36 vs 0；
>    双字词：岐伯 8633 vs 歧伯 163、消烁 449 vs 2、息贲 515 vs 1、微弦 467 vs 1。
>    长上下文优先、双字词回退、都查不到就**不改**（阈值兜底）。
> 3. 需要的原料都是现成的：724 部中医教材 1.1 亿字符离线建 2–4 gram 频次表；
>    形近字混淆集可用四角号码/笔画自动生成 + 中医词表人工校，初版约 200 对。
>    实现位置在 Reader 层 `foundation/service.py` OCR 后处理，估计 3–5 天。
>
> **本轮对内置选型的影响**：维持 §4.0 结论（RapidOCR-json + v4 模型），新增两点：
> 页眉区域物理滤除可挽回 Rapid4 的页眉劣势；词典 n-gram 校正作为 2.2 的独立子项立项。

调用方式：**不是 HTTP，是管道**。

```
启动：RapidOCR_json.exe --ensureAscii=1   （常驻，stdin 收、stdout 发）
输出：OCR init completed.
输入：{"image_base64": "iVBORw0..."}
输出：{"code":100,"data":[{"box":[[x,y]×4],"score":0.99,"text":"..."}]}
```

这里有个漂亮的巧合：**返回结构与 Umi-OCR `/api/ocr` 完全一致**（Umi-OCR 就是转发它的结果）。所以：

- `recognize_png()` 里那段解析（`code == 100`、逐项取 `text/box/score`）**原样复用**；
- `encode_png()` 已经产出 PNG 字节，直接 base64 塞进去；
- `_translate_block` / `_even_cells` / `normalize_quad` 一行不用改；
- 只需要新写一个 `RapidOcrJsonClient`（subprocess + 行协议 + 崩溃重启），再包一个 `RapidOcrJsonEngine` 实现 `profile` + `prepare_page`。

体积：安装包 **322.9MB → 约 353MB**（多语言库按 30–80MB 估，实际以引擎包解压后为准）。

---

## 5. 推荐路线：B 先落地，C 随后，两者共存

```
第 1 期（2–3 天）  方案 B：自动发现 + 托管 + 端口扫描 + 设置页 OCR 卡片
                  └─ 立刻消除"自己开程序""端口不知道填什么"两个痛点
第 2 期（4–6 天）  方案 C：内置 RapidOCR-json，作为默认后端
                  └─ 新用户零配置可用；已装 Umi-OCR 的用户可切回去（精度更高/语言更多）
```

共存策略：引擎选择走 `settings.ocr.backend`，三档

| backend | 行为 |
|---|---|
| `auto`（默认） | 内置引擎可用就用内置；用户显式配了 Umi-OCR 端点则优先 Umi-OCR |
| `builtin` | 强制内置 |
| `umi` | 强制 Umi-OCR（找不到就报错并提示去设置页） |

`profile` 字段要区分开（`rapid-json:v0.2.0:models-*.onnx` / `umi-ocr:http:...`），方便以后排查"这本书为什么字框飘"。

---

## 6. 技术设计要点

### 6.1 新增文件

```
src/reader_service/ocr/
├─ __init__.py
├─ config.py          # settings.json 的 ocr 段读写（backend/endpoint/executable/auto_start）
├─ discovery.py       # 注册表 + 常见路径 + 用户手填 → Umi-OCR 可执行文件
├─ supervisor.py      # 只负责 Umi-OCR：起/停/探端口/保活（方案 B）
├─ rapid_json.py      # RapidOCR-json 管道客户端 + Engine（方案 C）
└─ port_scan.py       # 1224–1240 扫描 + 特征校验
```

`foundation/umi_ocr.py` 保留（作为 `umi` 后端），把 `UmiOcrConfig` 的 endpoint 改为从 `ocr/config.py` 读，环境变量降级为兜底。

### 6.2 接口（设置页要用）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ocr/status` | 当前后端、可用性、端点/引擎版本、进程状态、已 OCR 页数 |
| POST | `/api/ocr/probe` | 扫描端口 / 重新探测（返回候选列表） |
| PUT | `/api/ocr/settings` | 切后端、改端点/可执行文件路径、自动启动开关 |
| POST | `/api/ocr/launch` | 手动拉起（幂等） |
| POST | `/api/ocr/test` | 拿一页真图跑一次，返回耗时与首行文字（让用户"看见能用"） |

`/api/settings/ocr` 与 `/api/preparation/...` 里的 `ocr` 字段改为统一走 `/api/ocr/status`。

### 6.3 设置页 OCR 卡片（替换现在那一行文本）

```
OCR 引擎
[ 后端 ]  ● 内置（RapidOCR-json 0.2.0）   ○ Umi-OCR   ○ 关闭
[ 状态 ]  可用 · 已识别 1,284 页 · 平均 340ms/页   [测试]
[ Umi-OCR 路径 ]  D:\Umi-OCR\Umi-OCR.exe   [自动检测] [启动]
[ 提示 ]  未检测到 Umi-OCR：可自动检测或手动选择 exe；内置引擎无需配置
```

### 6.4 管道客户端的坑（方案 C 必须处理）

| 坑 | 处理 |
|---|---|
| 启动输出混着 `OCR init completed.` | 起进程后读到这一行（或超时 3s）才算 ready，别把提示行当结果解析 |
| 进程崩溃/被杀 | `poll() is not None` → 重建进程 + 当前页计一次失败（不无限重启，同页最多 2 次） |
| stdout 缓冲导致卡住 | 每行写完 `flush`；读取用带超时的逐行读（线程 + `queue`，别裸 `readline()` 堵死） |
| 并发 | 单进程串行；按 CPU 核数起 2 个进程轮转可把吞吐提上去（先用 1 个，够用再加） |
| 中文路径 | 一律走 `image_base64`，不传 `image_path`（官方明确中文路径在部分环境会炸） |
| 长边过大 | 传 `maxSideLen=1024`（默认值），避免超大页拖慢 |
| 排版解析 | Umi-OCR 的 `tbpu.parser=multi_para` 是它自己的功能，RapidOCR-json 没有；本项目已有 `reading_order(lines)` 做行序，不依赖它 |

### 6.5 打包改动

- `sidecar/reader-service.spec` 的 `_include_tree` 加一份 `ocr/`（RapidOCR-json 引擎 + models）；
- 首次启动不预热，第一次识别时懒加载（0.1s，用户无感）；
- 「关于」页加第三方声明：`RapidOCR-json (MIT) / RapidOcrOnnx`、`Umi-OCR (MIT)`。

---

## 7. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| **精度不如用户当前 Umi-OCR** | RapidOCR-json v0.2.0 是 2023.9 的包，模型为 PP-OCRv3；Umi-OCR 2.1.5 的引擎可能更新 | 第 1 周拿 20 页真实中医扫描页做 A/B（同图同框，比字准率与行切分），**达不到就不切默认**，内置引擎只做兜底 |
| 杀软误报 | PyStand/onnx 类 exe 常被拦 | 保留"不内置也能用"的 B 路线；安装包签名；设置页给出被拦时的提示 |
| 端口飘移（现存 bug） | 现在写死 1224，Umi-OCR 换端口后 Reader 静默失效 | 方案 B 的端口扫描一并修掉；报错文案从"未启动"改为"未在 1224–1240 找到服务" |
| 内存 | OCR 期间约 500MB | 页级串行本来就有；识别完不常驻显存（也没有） |
| 体积 | +30–80MB | 可接受；若想更小，可只带简中+英（多语言另下） |
| 许可 | MIT，允许商用与随包分发 | 保留版权声明即可，无需开源本项目 |
| 卸载残留 | 引擎在 `_internal` 下随安装目录走 | 无需特殊处理 |

---

## 8. 工作量与验收

### 第 1 期（方案 B）

- 工作量：**2–3 个工作日**（discovery 0.5 / supervisor 1 / 接口 0.5 / 设置页 0.5 / 测试与真机 0.5）
- 验收：
  1. 机器上装了 Umi-OCR 但没开 → Reader 启动后自动拉起且**不弹 GUI**，状态行显示"可用（Umi-OCR 2.1.5 @1224）"；
  2. 手工把 1224 占掉再启动 Umi-OCR → Reader 能在 1225 找到它（现有逻辑会失败，这是回归点）；
  3. Reader 退出 → 它自己起的 Umi-OCR 一起退出；用户手动开的那个**不受影响**；
  4. 机器上没装 Umi-OCR → 状态行给"未检测到，可手动指定或安装"，**不报错刷屏**。

### 第 2 期（方案 C）

- 工作量：**4–6 个工作日**（管道客户端 1.5 / Engine 与接线 0.5 / 打包 0.5 / A/B 精度评测 1 / 测试与装机 1.5）
- 验收：
  1. 全新机器装完即用：不装任何外部程序，打开扫描版 PDF 能选字；
  2. 一页 A4 扫描页识别 ≤ 2s（不含渲染），内存峰值 ≤ 700MB；
  3. 连续 50 页不崩、不漏页；故意 kill 引擎进程后下一张能自动恢复；
  4. 已 OCR 过的书升级后**不重做**（`engine_profile` 变化不触发重跑，这是现状行为，要有测试钉住）；
  5. `pytest` 新增 ≥15 条（管道协议 8 / 配置 4 / 端口扫描 3），全量不回归。

---

## 9. 需要你拍板的三件事

1. **要不要内置引擎？** 内置后安装包 +30–80MB，换来"装完就能用"。不内置则永远有"先装 Umi-OCR"这道门槛。
2. **内置后默认用谁？** 我建议 `auto`：有 Umi-OCR 用 Umi-OCR，没有用内置。若你更看重"统一体验"，直接强制内置也行。
3. **精度基线怎么定？** 建议拿你手头 20 页真实中医扫描页做 A/B，我来跑，结果给你看；**如果内置引擎在古籍竖排/繁体上明显掉点，就不切默认**。

---

## 10. 附：查证来源

- Umi-OCR 主仓库 / 许可证：<https://github.com/hiroi-sora/Umi-OCR>（MIT，`LICENSE` 原文已核）
- HTTP 接口（默认开启、端口、并发警告、ECONNREFUSED）：<https://github.com/hiroi-sora/Umi-OCR/blob/main/docs/http/README.md>
- CORS 实现：`UmiOCR-data/py_src/server/web_server.py`（`Access-Control-Allow-Origin: *` + OPTIONS 预检 + **端口被占用自动 +1**）
- 命令行（`--hide` / `--quit` / `--reload`，无 headless 模式）：<https://github.com/hiroi-sora/Umi-OCR/blob/main/docs/README_CLI.md>
- 发行版体积（Rapid 98.5MB / Paddle 128MB）：<https://github.com/hiroi-sora/Umi-OCR/releases/latest>
- 引擎组件对比（体积/初始化/内存/AVX 要求）：<https://github.com/hiroi-sora/RapidOCR-json>
- 引擎插件包与语言库：<https://github.com/hiroi-sora/Umi-OCR_plugins>

---

## 11. 实施结果（2.2.0 已落地）

结论先说：**方案 C 主体已实现并装机**，`auto` 选型、内置引擎为默认路径、Umi-OCR 保留为回落。
§9 的三个拍板项按以下方式落地：内置要（①②合并做）、默认 `auto` 但内置优先、精度基线与真机验收见下。

### 11.1 交付清单

| 文件 | 职责 |
| --- | --- |
| `foundation/ocr_boxes.py` | 两个后端共用的 PNG 编码、4 点框归一化、按字数均分字格、脏记录过滤 |
| `foundation/rapid_ocr.py` | 内置引擎：常驻子进程、base64 管道、崩溃重启、超时重试、退出清理 |
| `foundation/ocr_backend.py` | `auto/rapid/umi` 选型、`/api/settings/ocr` 的探测口径 |
| `foundation/running_heads.py` | 页眉页脚识别（跨页重复指纹） |
| `foundation/ocr_correction.py` | 形近字校正（混淆表 + 语料 bigram 判据） |
| `foundation/data/ocr_bigrams.json` | 随包 bigram 计数表（30,162 条 / 332KB，来自 5 万段中医语料） |
| `ocr-engine/RapidOCR-json/` | 引擎 exe + PP-OCRv4 三件套权重（32MB，随安装包分发） |

### 11.2 内置引擎的关键取舍

- **子进程而不是 Python 绑定**。`rapidocr` 包会把 onnxruntime 拖进 PyInstaller，包体和启动都会变差；而子进程模型的崩溃隔离是白送的——OCR 挂了不会带走 Reader 主进程。
- **`image_base64` 而不是临时文件**。实测引擎两种入参结果逐字相同（`_build/n7_rapid_probe.py`），所以整条链路不落盘。
- **只带 PP-OCRv4 一套权重**。v3 与 v4 在干净页上差 0.57pp（v4 显著更好），在退化页上无显著差异；带两套要多 13MB 而无对应收益。
- **进程内只保留一个引擎实例**。曾经是 thread-local（每个准备 worker 各一个），Umi-OCR 走 HTTP 时无所谓；换成内置引擎后一个实例就是 381MB 常驻内存，两个 worker 等于白吃 762MB。改为共享实例 + 引擎自带锁串行化。
- **惰性启动**。只有真的要 OCR 才起进程；打开已有 OCR 的书不会平白吃 381MB。

### 11.3 页眉页脚：用「跨页重复」而不是「固定区域」

按区域硬切会切掉顶到页面 6%~8% 的正文首行。改为：同一指纹在**页边距带**里出现在 ≥3 个不同页才判页眉/页脚，指纹把数字统一抹成 `#`（页码逐页变、书名不变）。

真实书实测（《黄帝内经素问》校释，24 页）：

```
774 行 -> 751 行，丢弃 23 行
确认标记：[bottom] #｜[top] 卷第｜[top] 重广补注黄帝内经素问序
丢弃内容：4/5/6/7/8/9/10/11/12/13（页码）、重广补注黄帝内经素问序、卷第（竖排书名误识）
误杀：0 行
```

代价：学习状态在内存里，进程重启后重新累积，一本书开头 2 页的页眉会漏网（500 页里的 0.4%）。换来的是不动数据库 schema、不动 `foundation_version`——后者会让所有已保存的标注锚点失效。

### 11.4 形近字校正：数据驱动，不手编

混淆表不是拍脑袋写的。`_build/n10_char_pairs.py` 把 40 页真实扫描件的 OCR 结果与 PDF 文字层做字符级对齐，自动挖出 **46 种真实字对 / 103 次替换**，人工从中筛出 26 对启用、16 对明确禁用（`REJECTED`，注明原因）。

两套判据，按错字有多常用二选一：

- **低频错字用倍数**（疤→疟、滕→腠、壹→噎、唐→溏）：正字证据 ≥ 原字的 N 倍即可；
- **高频常用字用占比**（日→曰、人→入、中→忡）：「名日」在语料里有 1107 次真实出现（用户书库里有大量 OCR 出来的文本，同样带这类错字），倍数永远达不到 8 倍。改判「正字在同上下文里的占比 ≥ 60%」：`名曰` 占 62% → 改；`日三服` 占 0% → 不动。

两个踩坑点记在这里：

1. **标点必须折叠但不能乱折叠**。语料是「曰∶」、模型输出是「曰：」，不折叠则紧邻标点的 bigram 两边都查不到；但把「、」并进「，」会让「、责门」的计数灌到「，责」上，直接压掉 4 处正确修复（顿号在中医语料里几乎是并列药名专用）。
2. **标点那一侧不计分**。`中，` 在语料里有上万次，会把「怔中，」的基线顶满，任何修正都判不进去。

真实页实测（20 页 / 20,503 字）：

| 指标 | 校前 | 校后 |
| --- | --- | --- |
| 字符准确率 | 94.635% | **94.830%** |
| 替换次数 | — | 42 |
| 误改 | — | **0** |
| 变好的页 | — | 13 |

> 这里的绝对值低于 §4 的 98.6%，因为指标不同：§4 用无序字符准确率（多重集合），这里用编辑距离，会受双栏/流程图页行序差异拖累。可信的是**同一口径下的相对提升**。

42 处逐条人工核对全部正确，例如：`传变人里→传变入里`、`名日清水→名曰清水`、`便唐→便溏`、`责门/贵门→贲门`、`壹膈→噎膈`、`疤疾→疟疾`、`山茱黄→山茱萸`、`怔中→怔忡`。而 `日三服`、`三日而愈`、`出入于`、`人迎脉`、`煎服，日二次` 全部保持原样。

### 11.5 真机端到端（`_build/n13_ocr_e2e.py`）

起真 sidecar（`python -m reader_service`）+ 真 ONNX 引擎，走 HTTP 上传 8 页样本 PDF、等全书准备完成、再读库：

```
OCR 状态：backend=rapid-ocr-json, available=true, selected=rapid, model=PP-OCRv4
p20..p27：全部 READY，route=OCR，engine=rapid-ocr-json:v4
正文 5,921 字；出现「曰」；无「疤疾/责门/壹膈/便唐」
页码行：仅 p20/p21（第 1、2 页，学习期内）残留 2 行，p22 起全部剔除
```

### 11.6 测试基线

- `pytest`：**734 通过 / 3 跳过**（共收集 737）（新增 `test_rapid_ocr.py` 23 例、`test_ocr_backend.py` 9 例、`test_running_heads.py` 13 例、`test_ocr_correction.py` 20 例、`test_foundation.py` 共享引擎 1 例）
- `npm test`：234 项 / 215 通过 / 19 失败——失败集与 1.3.1 遗留基线逐条一致，本次未触碰前端

### 11.7 还能做什么（未做，按价值排）

1. **索引层全书过滤页眉**。现在前 2 页会漏网；建索引时全书一起看，能过滤掉 100%。需要 `TextbookService` 侧加一道。
2. **`REJECTED` 里那 16 对**（通→畅、出→绌、情→惰…）。它们形近但错字本身是高频常用字，bigram 证据会误伤，需要更强的句法特征才能启用。
3. **繁体/竖排专项**。目前混淆表来自简体横排教材；繁体与竖排（`re_chinese_cht` 模型）需要另跑一轮对齐挖表。
4. **空闲回收**。引擎启动约 1.3s，暂不回收；若将来出现「白天 OCR、晚上只读书」的用法，可以加 10 分钟空闲自杀。
