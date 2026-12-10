// 全站界面统一层护栏：设计令牌、页面接线、卡片导图分屏按钮、菜单样式。
//
// 这一层是「新增 CSS 覆盖」而不是重写组件，所以最容易回退的是三件事：
//   1. 某个页面忘了引入 / 引入顺序不对（覆盖不住原样式）；
//   2. 深色令牌被改回暖棕，Obsidian 夜间配色失效；
//   3. 分屏按钮 / 关闭按钮顺序与菜单类名被改回去。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.cwd());
const read = (relative) => readFile(path.join(root, relative), "utf8");

test("统一层：四个页面都引入 site-ui.css，且排在原有样式表之后", async () => {
  const pages = [
    ["src/reader_service/static/index.html", "/screens.css"],
    ["src/reader_service/static/notes.html", "/notes.css"],
    ["plugins/mindmap/index.html", "</style>"],
    ["plugins/anki/index.html", "style.css"],
  ];
  for (const [page, previous] of pages) {
    const html = await read(page);
    const at = html.indexOf("/site-ui.css");
    assert.ok(at > 0, `${page} 没有引入 site-ui.css`);
    assert.ok(html.indexOf(previous) < at, `${page} 的 site-ui.css 必须先于原样式，否则覆盖不住`);
  }
});

test("统一层：亮色 = DailyRead 主页设计令牌", async () => {
  const css = await read("src/reader_service/static/site-ui.css");
  const light = css.slice(0, css.indexOf('html[data-theme="dark"]'));
  for (const [name, value] of [
    ["--ui-primary", "#1976d2"],
    ["--ui-primary-dark", "#1565c0"],
    ["--ui-primary-light", "#42a5f5"],
    ["--ui-text", "#1a1a2e"],
    ["--ui-bg", "#ffffff"],
    ["--ui-bg-alt", "#f8f9fa"],
    ["--ui-border", "#e0e0e0"],
    ["--ui-radius", "12px"],
  ]) {
    assert.ok(light.includes(`${name}: ${value};`), `亮色缺少 ${name}: ${value}`);
  }
  assert.match(css, /--font-ui: -apple-system, BlinkMacSystemFont/);
});

test("统一层：深色 = Obsidian 默认夜间配色（中性灰阶 + 紫色强调）", async () => {
  const css = await read("src/reader_service/static/site-ui.css");
  const dark = css.slice(css.indexOf('html[data-theme="dark"]'));
  for (const [name, value] of [
    ["--ui-primary", "#7f6df2"],
    ["--ui-primary-light", "#a88bfa"],
    ["--ui-text", "#dcddde"],
    ["--ui-bg", "#1e1e1e"],
    ["--ui-bg-alt", "#161616"],
    ["--ui-border", "#333333"],
  ]) {
    assert.ok(dark.includes(`${name}: ${value};`), `深色缺少 ${name}: ${value}`);
  }
  // Obsidian 的侧栏 / 弹层 / 边框 / 文字四档都要真的出现在生成的色板里
  for (const grey of ["#161616", "#1e1e1e", "#2a2a2a", "#333333", "#999999", "#dcddde"]) {
    assert.ok(dark.includes(grey), `深色色板缺少 Obsidian 灰阶 ${grey}`);
  }
  // 关键表面强制深底浅字，否则原「亮度反相」会把标题栏翻成浅灰
  assert.match(dark, /html\[data-theme="dark"\] \.plugin-dialog-bar/);
  assert.match(dark, /html\[data-theme="dark"\] \.toolbar/);
});

test("统一层：--t-* 令牌重映射，PDF 纸面完全不变，高亮/便签保留本色", async () => {
  const css = await read("src/reader_service/static/site-ui.css");
  const light = css.slice(0, css.indexOf('html[data-theme="dark"]'));
  const dark = css.slice(css.indexOf('html[data-theme="dark"]'));
  assert.match(light, /--t-d8ad69: #1976d2;/);
  assert.match(dark, /--t-d8ad69: #7f6df2;/);
  assert.match(light, /--t-ffffff: #ffffff;/);
  assert.match(dark, /--t-ffffff: #1[0-9a-f]{5};/);
  assert.ok(css.includes("filter: brightness(var(--page-dim))") === false,
    "不复制 theme.css 的压暗规则");
  assert.match(css, /PDF 纸面在任何主题下都保持原样/);
  assert.match(css, /\.page canvas, \.page > \.page-preview \{ background: #fff; \}/);
  // 深色下显式清掉 theme.css 的 brightness / sepia：PDF 是什么样就还是什么样
  assert.match(dark, /html\[data-theme="dark"\] \.page canvas/);
  assert.match(dark, /\.reader\.soft-paper \.page :is\(canvas, \.page-preview\)/);
  assert.match(dark, /filter: none !important/);

  // 批注语义色不能被吸附到站点蓝 / Obsidian 紫：高亮该黄就黄，便签该黄就黄
  for (const [name, lightHex, darkHex] of [
    ["ffff00", "#ffff00", "#eaea15"],  // 黄色高亮
    ["cccc00", "#cccc00", "#eded3e"],  // 黄色高亮下边框
    ["fff9e2", "#fff9e2", "#332a05"],  // 黄便签纸面
    ["d6b254", "#d6b254", "#a58634"],  // 便签折角
    ["e0b84d", "#e0b84d", "#ab882b"],  // 批注卡片左边条
    ["5bbe77", "#5bbe77", "#499f62"],  // 绿色高亮
    ["529ce6", "#529ce6", "#2566a7"],  // 蓝色高亮
    ["fcd8d4", "#fcd8d4", "#3e0f09"],  // 红色便签
  ]) {
    assert.ok(light.includes(`--t-${name}: ${lightHex};`),
      `亮色批注令牌 ${name} 应保留本色 ${lightHex}`);
    assert.ok(dark.includes(`--t-${name}: ${darkHex};`),
      `深色批注令牌 ${name} 应保留本色 ${darkHex}`);
  }
  // 生成器曾经把 71 条 8 位 / chroma 令牌输出成不带 # 的无效 CSS
  assert.equal((css.match(/--t-[0-9a-f]{6,8}:\s*[0-9a-f]{6,8}\s*;/g) || []).length, 0,
    "所有 --t-* 令牌值都必须带 #，否则浏览器会整条丢弃");
});

test("卡片导图：去掉「切回独立窗口」，加入左右分屏按钮", async () => {
  const panel = await read("src/reader_service/static/cardmap-panel.js");
  assert.ok(!panel.includes('title = "切回独立窗口"'), "右上角不应再有切回独立窗口按钮");
  assert.ok(!panel.includes("toWindow"), "toWindow 按钮应已移除");
  assert.ok(!panel.includes("onRequestWindow"), "面板不再需要切窗回调");
  assert.match(panel, /className = "cardmap-split"/);
  assert.match(panel, /split\.textContent = "◧"/);
  assert.match(panel, /readCardLayout\(\)\.mode === "dock-right" \? "float" : "dock-right"/);
  assert.match(panel, /edge\.classList\.add\("is-dragging"\)/);
  assert.match(panel, /document\.body\.classList\.add\("cardmap-resizing"\)/);
  const app = await read("src/reader_service/static/app.js");
  assert.ok(!app.includes("onRequestWindow:"), "app.js 调用处同步移除");
});

test("卡片导图：关闭按钮排最右、分屏按钮在它左边、分屏线贯穿全高", async () => {
  const css = await read("src/reader_service/static/styles.css");
  assert.match(css, /\.plugin-dialog-bar \.cardmap-bar-tools \{ order: 2; \}/);
  assert.match(css, /\.plugin-dialog-bar \.plugin-dialog-close \{ order: 3; flex: 0 0 auto; \}/);
  assert.match(css, /cardmap-split\[aria-pressed="true"\]/);
  assert.match(css, /\.cardmap-dock-resize::before \{[\s\S]*?top: 0; bottom: 0;/);
  assert.match(css, /\.cardmap-dock-resize\.is-dragging::before/);
  assert.match(css, /body\.cardmap-resizing/);
  assert.match(css, /data-cardmap-layout="dock-left"\] \.cardmap-dock-resize/);
});

test("工具栏：「卡片导图」与「Anki 制卡」共用同一条样式规则", async () => {
  const app = await read("src/reader_service/static/app.js");
  const css = await read("src/reader_service/static/styles.css");
  assert.match(app, /className = "marks-toggle cardmap-menu-entry"/);
  assert.match(app, /dataset\.cardmapEntry = "true"/);
  // 不能套用 plugin-menu-entry 本身：宿主刷新菜单会把这个类名全部移除再重建
  assert.match(app, /不能叫 plugin-menu-entry|不能用 plugin-menu-entry/);
  assert.match(css,
    /#reader \.toolbar #reader-more-menu \.plugin-menu-entry,\s*#reader \.toolbar #reader-more-menu \.cardmap-menu-entry \{/);
  const rule = css.slice(css.indexOf(".cardmap-menu-entry {"),
    css.indexOf(".cardmap-menu-entry {") + 220);
  assert.match(rule, /white-space: nowrap/);
  assert.match(rule, /width: auto/);
});

test("设置：主题说明写明 DailyRead / Obsidian 两套配色", async () => {
  const settings = await read("src/reader_service/static/settings-ui.js");
  assert.match(settings, /DailyRead 主页/);
  assert.match(settings, /Obsidian 夜间配色/);
});

test("统一层由脚本生成，可重跑", async () => {
  const script = await readFile(path.join(root, "..", "_build", "site_ui_theme.py"), "utf8");
  assert.match(script, /dailyread\.sonnusww\.top/);
  assert.match(script, /DARK_STOPS/);
  assert.match(script, /LIGHT_STOPS/);
});
