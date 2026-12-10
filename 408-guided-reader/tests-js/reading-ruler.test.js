// 阅读尺插件护栏：清单、浮层页与宿主的关键约定不回退。
//
// 回归背景（2026-11-01）：阅读尺是第一个 surface:overlay 的插件。浮层的核心约束是
// 「iframe 一律 pointer-events:none，只有宿主的 grab 条接拖动再 postMessage 转发」——
// 谁要是把 iframe 改回可点击，选字/划线/翻页就全被挡住了。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.cwd());
const read = (relative) => readFile(path.join(root, relative), "utf8");

test("阅读尺清单：surface 含 overlay，grab 默认 56px", async () => {
  const manifest = JSON.parse(await read("plugins/reading-ruler/plugin.json"));
  assert.equal(manifest.id, "reading-ruler");
  assert.ok(manifest.surface.includes("overlay"), "必须声明 overlay 界面");
  assert.ok(manifest.surface.includes("window"), "说明页走 window 界面");
  assert.equal(manifest.overlay.entry, "overlay.html");
  assert.equal(manifest.overlay.grab.width, 56);
  assert.ok(manifest.overlay.grab.left >= 0);
});

test("浮层页：吃 host 尺寸与拖动消息，且有比例退化护栏", async () => {
  const html = await read("plugins/reading-ruler/overlay.html");
  assert.ok(html.includes("lt-overlay-host"), "要接收宿主尺寸/主题消息");
  assert.ok(html.includes("lt-overlay-drag"), "要接收拖动消息");
  assert.ok(html.includes("#band"), "要画尺带");
  assert.ok(html.includes("#knob"), "要画滑块");
  // 旧 bug：iframe 初始 0 高时 state.height 回退 1，resize 一来比例放大 20+ 倍
  assert.ok(html.includes("state.height > BAND"), "比例计算必须挡掉退化高度");
  assert.ok(html.includes("pointer-events: none"), "浮层页整体不吃指针事件");
});

test("宿主：iframe 不吃指针，grab 条转发拖动，跟随 viewer", async () => {
  const host = await read("src/reader_service/static/plugin-overlay.js");
  assert.ok(host.includes("lt-overlay-drag"), "宿主要转发拖动");
  assert.ok(host.includes("lt-overlay-host"), "宿主要推送尺寸/主题");
  assert.ok(host.includes('getViewer = () => document.getElementById("viewer")'), "浮层跟随正文区域");
  assert.ok(host.includes("setPointerCapture"), "拖动要捕获指针，拖出条外也不丢");
  const css = await read("src/reader_service/static/styles.css");
  const frameRule = css.match(/\.plugin-overlay-frame \{[^}]*\}/);
  assert.ok(frameRule, "要有浮层 iframe 样式");
  assert.ok(frameRule[0].includes("pointer-events: none"), "iframe 必须 pointer-events:none");
  const grabRule = css.match(/\.plugin-overlay-grab \{[^}]*\}/);
  assert.ok(grabRule && grabRule[0].includes("pointer-events: auto"), "grab 条必须可交互");
});

// 回归背景（2026-11-01 真机）：系统深色模式 + 应用手动选浅色时，透明 iframe 的文档
// 若未声明 color-scheme，Chromium/WebView2 会强制衬一层不透明白底，把 PDF 全盖住。
test("浮层透明底：iframe 文档与元素都声明 color-scheme，防强制衬白", async () => {
  const html = await read("plugins/reading-ruler/overlay.html");
  assert.ok(html.includes('name="color-scheme"'), "浮层页要有 color-scheme meta");
  assert.ok(/color-scheme:\s*light dark/.test(html), "浮层页根元素要声明两种配色都支持");
  const css = await read("src/reader_service/static/styles.css");
  const frameRule = css.match(/\.plugin-overlay-frame \{[^}]*\}/);
  assert.ok(frameRule && /color-scheme:\s*light dark/.test(frameRule[0]),
    "iframe 元素也要声明 color-scheme: light dark");
});

// 回归背景（2026-11-01 真机）：开关套 marks-toggle 的 32px 方形图标盒，
// 「收起阅读尺」nowrap 溢出，压到左边的「问 AI」。
test("浮层开关：文字按钮要用自适应宽度并压过 screens.css 的 32px 规则", async () => {
  const css = await read("src/reader_service/static/styles.css");
  const rule = css.match(/#reader \.toolbar #reader-more-menu #plugin-overlay-toggle \{[^}]*\}/);
  assert.ok(rule, "要有高特异性宽高覆盖规则");
  assert.ok(rule[0].includes("width: auto"), "宽度必须自适应文字");
  assert.ok(rule[0].includes("white-space: nowrap"), "文字不换行");
});

// 回归背景（2026-12-09）：拖动条原来死钉在 #viewer 左边，宽屏居中排版时离纸面很远。
// 现在按 .page 的真实边界贴边，并允许在设置页切换到右边。
test("浮标贴纸边：宿主按 .page 边界定位，且能切到页面右边", async () => {
  const host = await read("src/reader_service/static/plugin-overlay.js");
  assert.ok(host.includes('"reading-ruler-grab-side"'), "宿主与设置页共用偏好钥匙");
  assert.ok(host.includes('"lt-ruler-side-change"'), "改边后要通知宿主重排");
  assert.ok(host.includes('querySelectorAll?.(".page")'), "必须按真实纸面算边界，不是 viewer 外框");
  assert.ok(host.includes("leftEdge - viewerRect.left - width"), "左边：整条落在纸边外侧");
  assert.ok(host.includes("rightEdge - viewerRect.left"), "右边：从纸边外侧起");
  assert.ok(host.includes("Math.max(0, Math.min(viewerRect.width - width, left))"), "窄屏要夹在可视区内");
  assert.ok(host.includes("window.addEventListener(GRAB_SIDE_EVENT, sync)"), "切换后立即生效");
  assert.ok(host.includes("grabLeft: Math.round(parseFloat(entry.grab.style.left) || 0)"),
    "要把捕获条的真实偏移推给插件页，否则滑块还画在 viewer 左边");

  const overlay = await read("plugins/reading-ruler/overlay.html");
  assert.ok(overlay.includes("state.grabLeft"), "插件页要接住横向偏移");
  assert.ok(overlay.includes("state.grabLeft + state.grab / 2"), "滑块/滑轨按偏移绘制");

  const ui = await read("src/reader_service/static/plugins-ui.js");
  assert.ok(ui.includes("plugin.id === \"reading-ruler\""), "设置页只给阅读尺加这个选项");
  assert.ok(ui.includes("页面左边") && ui.includes("页面右边"), "左右两个选项都要有");
  assert.ok(ui.includes("CustomEvent(GRAB_SIDE_EVENT"), "设置页要广播切换事件");

  const help = await read("plugins/reading-ruler/index.html");
  assert.ok(help.includes("浮标位置"), "插件说明里要告诉用户去哪里改");

  const css = await read("src/reader_service/static/styles.css");
  assert.ok(css.includes('.plugin-overlay-grab[data-side="right"]::after'), "右边时指示线换到内侧");
  assert.ok(css.includes(".plugin-side-options button[aria-pressed=\"true\"]"), "选中项要有高亮态");
});
