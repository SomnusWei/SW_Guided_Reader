// 保存的 AI 回答在 PDF 上的呈现（2026-12-11 用户要求改版）。
//
// 原来：所选文字铺一个说不上颜色的底色 + 边上一个小圆点写着 "AI"。
//       用户看不出哪段话存过 AI 解答，也不知道点开能看什么。
//
// 现在：所选文字铺 #00f91a 高亮，点它直接弹出「保存的 AI 解答」卡片。
//       不再画 "AI" 圆点。
//
// 这里锁住三件事，避免以后被改回去：
//   1. 颜色写死 #00f91a，不跟着 annotation.color 走
//   2. 高亮上绑了 openNote（点开看内容），不是普通的改色/删除气泡
//   3. 不再生成 .annotation-note-marker 那个圆点
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const UI = fs.readFileSync(
  new URL('../src/reader_service/static/annotation-ui.js', import.meta.url), 'utf8');
const CSS = fs.readFileSync(
  new URL('../src/reader_service/static/styles.css', import.meta.url), 'utf8');

const codeOf = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*\/\//.test(line))
  .join('\n');

const aiBranch = () => {
  const code = codeOf(UI);
  const start = code.indexOf('if (kind === "AI_NOTE") {');
  assert.ok(start >= 0, '找不到 AI_NOTE 渲染分支');
  return code.slice(start, code.indexOf('if (kind === "HIGHLIGHT")', start));
};

test('AI 回答的高亮用 #00f91a', () => {
  const branch = aiBranch();
  assert.match(branch, /#00f91a/i,
    'AI_NOTE 分支没写死 #00f91a —— 用户要求这个色号');
});

test('AI 高亮不再跟随批注颜色', () => {
  /*
    后端把 AI_NOTE 的 highlight_style 存成 'NONE'，
    annotationColor() 对未知枚举会回退成 YELLOW ——
    如果这里还用 tone / rawColor，AI 笔记就和普通黄色高亮长得一样。
  */
  const branch = aiBranch();
  assert.doesNotMatch(branch, /annotation-style-\$\{tone\}/,
    'AI_NOTE 不该再走 annotation-style-${tone}（会回退成黄色）');
});

test('点 AI 高亮会打开保存的解答', () => {
  const branch = aiBranch();
  assert.match(branch, /openNote\(annotation/,
    'AI 高亮没绑 openNote：点了看不到保存的 AI 回答');
  // 必须是可点的
  assert.match(branch, /role.*button|addEventListener\("click"/,
    'AI 高亮需要可点击');
});

test('不再生成 "AI" 圆点标记', () => {
  const branch = aiBranch();
  assert.doesNotMatch(branch, /annotation-note-marker/,
    '用户明确要求去掉那个 AI 圆点图标');
  assert.doesNotMatch(branch, /textContent = "AI"/,
    '不该再往 PDF 上写 "AI" 字样');
});

test('AI 高亮能接收鼠标事件', () => {
  /*
    .annotation-quad 基础样式是 pointer-events: none（普通高亮不拦选区），
    但 AI 笔记要能点开，必须单独放开，否则又是"看得见点不到"。
  */
  const idx = CSS.indexOf('.annotation-quad.annotation-ai-note {');
  assert.ok(idx >= 0, '找不到 .annotation-ai-note 样式');
  const block = CSS.slice(idx, CSS.indexOf('}', idx) + 1);
  assert.match(block, /pointer-events:\s*auto/,
    'AI 高亮必须 pointer-events:auto，否则点不开');
});

// ---------------------------------------------------------------------------
// 深色模式下的配色（2026-12-11 用户反馈：卡片整块发紫、字看不清）
// ---------------------------------------------------------------------------
// 根因不在样式表，在生成器 _build/site_ui_theme.py：
//   1) classify() 把米白底 #fbf8f1 和深棕底 #221c0c 都判成 "gold"（强调金），
//      dark_value() 遂把两者都映射成紫色 #6a58d8。
//   2) 于是 AI 解答卡片在深色下底色=紫、正文对比度极低。
// 修法：gold 只在 0.30~0.88 亮度区间成立，两端极值归 neutral 走灰阶。
test('深色模式：卡片底不再映射成紫色', () => {
  const CSS = fs.readFileSync(
    new URL('../src/reader_service/static/site-ui.css', import.meta.url), 'utf8');
  const idx = CSS.lastIndexOf('html[data-theme="dark"] {');
  assert.ok(idx > 0, '找不到深色变量块');
  const dark = CSS.slice(idx);
  for (const token of ['fbf8f1', 'fbf0d7', 'fbf7ee', 'faf8f1']) {
    const m = dark.match(new RegExp(`--t-${token}: (#[0-9a-f]{6});`));
    assert.ok(m, `深色块缺少 --t-${token}`);
    assert.notEqual(m[1].toLowerCase(), '#6a58d8',
      `--t-${token} 在深色下变成了紫色 #6a58d8 —— AI 解答卡片会整块发紫`);
  }
});

test('深色模式：卡片底是暗色，正文是浅色', () => {
  const CSS = fs.readFileSync(
    new URL('../src/reader_service/static/site-ui.css', import.meta.url), 'utf8');
  const idx = CSS.lastIndexOf('html[data-theme="dark"] {');
  const dark = CSS.slice(idx);
  const lum = (hex) => {
    const v = hex.replace('#', '');
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const cardBg = dark.match(/--t-fbf8f1: (#[0-9a-f]{6});/)[1];
  const ink = dark.match(/--t-33302a: (#[0-9a-f]{6});/)[1];
  assert.ok(lum(cardBg) < 0.15, `卡片底 ${cardBg} 应够暗（当前亮度 ${lum(cardBg).toFixed(3)}）`);
  assert.ok(lum(ink) > 0.4, `正文 ${ink} 应够亮（当前亮度 ${lum(ink).toFixed(3)}）`);
});

// ---------------------------------------------------------------------------
// 卡片导图侧栏里的 AI 条目（2026-12-11 用户反馈"列表里看不到这条 AI 批注"）
// ---------------------------------------------------------------------------
// 数据其实一直在列表里，但和普通划线长得一样，只有一行小字「AI 解释」，
// 混在十几条里认不出来。加了左侧 #00f91a 竖条 + AI 徽章。
const CANVAS = fs.readFileSync(
  new URL('../plugins/mindmap/canvas.js', import.meta.url), 'utf8');
const PLUGIN_HTML = fs.readFileSync(
  new URL('../plugins/mindmap/index.html', import.meta.url), 'utf8');

test('侧栏给 AI 条目加 is-ai 标记和徽章', () => {
  const code = codeOf(CANVAS);
  const start = code.indexOf('function renderAnnotations()');
  assert.ok(start >= 0, '找不到 renderAnnotations');
  const block = code.slice(start, code.indexOf('function annotationText(', start));

  assert.match(block, /classList\.add\("is-ai"\)/,
    'AI 条目没加 is-ai 类：列表里和普通划线区分不开');
  assert.match(block, /mm-anno-badge/,
    'AI 条目没有徽章');
});

test('AI 条目的左侧竖条用 #00f91a', () => {
  const idx = PLUGIN_HTML.indexOf('.mm-anno.is-ai');
  assert.ok(idx >= 0, '找不到 .mm-anno.is-ai 样式');
  const block = PLUGIN_HTML.slice(idx, PLUGIN_HTML.indexOf('}', idx) + 1);
  assert.match(block, /border-left:[^;]*#00f91a/i,
    'AI 条目左侧竖条应与 PDF 上的 #00f91a 高亮同色');
});

test('侧栏 AI 条目显示回答正文而不是提问', () => {
  const code = codeOf(CANVAS);
  const start = code.indexOf('function annotationText(');
  const block = code.slice(start, code.indexOf('function kindLabel(', start));
  assert.match(block, /annotation\.kind === "AI_NOTE"/,
    'annotationText 没为 AI_NOTE 分流：会退回显示 quote（只是那句提问）');
  assert.match(block, /payload\?\.answer/,
    'AI 条目应优先显示 payload.answer');
});
