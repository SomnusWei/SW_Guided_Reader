// 区域高亮（REGION）的快捷操作（2026-12-11 用户要求）。
//
// 用户反馈：区域高亮点了没反应，希望和普通批注一样，
// 点一下就在右下角弹出「改色 / 删除」面板。
//
// 两个缺失点，都在源码层面锁住：
//   1. annotation-ui.js 渲染 REGION 时没有 bindQuickActions
//      → 点击不发 lt-annotation-quick-actions，气泡永远不弹
//   2. annotation-panel.js 的 canRecolor 只认 HIGHLIGHT/UNDERLINE
//      → 就算弹出来也没有「改颜色」按钮
//
// 为什么用源码扫描：这两处都是 DOM 交互，需要真实 PDF 渲染才能 e2e；
// 而这俩恰恰是"漏了一行就整块功能没有"的地方，静态检查最有效。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const UI = fs.readFileSync(
  new URL('../src/reader_service/static/annotation-ui.js', import.meta.url), 'utf8');
const PANEL = fs.readFileSync(
  new URL('../src/reader_service/static/annotation-panel.js', import.meta.url), 'utf8');

const codeOf = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*\/\//.test(line))
  .join('\n');

test('区域高亮有一个可点的操作角标', () => {
  /*
    踩过的坑（2026-12-11 第一次修）：
      直接在 .annotation-region 上调 bindQuickActions，
      但那个 class 是 pointer-events: none（为了还能在区域内选字），
      实测 elementFromPoint 命中的是 .text-overlay，点击根本到不了区域身上。

    所以必须在区域旁边额外生成一个可点的角标按钮。
  */
  const code = codeOf(UI);
  const start = code.indexOf('if (kind === "REGION" && Array.isArray(annotation.rect)) {');
  assert.ok(start >= 0, '找不到 REGION 渲染分支');
  const branch = code.slice(start, code.indexOf('if ((kind === "TEXTBOX"', start));

  assert.match(branch, /annotation-region-handle/,
    'REGION 分支没生成操作角标（.annotation-region-handle）');
  assert.match(branch, /bindQuickActions\(handle, annotation\)/,
    '角标没绑 bindQuickActions：点了不会弹改色/删除面板');
  assert.doesNotMatch(branch, /bindQuickActions\(box, annotation\)/,
    '别再绑在 box 上 —— 它 pointer-events:none，绑了也点不到');

  /*
    位置：右下角（2026-12-11 用户指定，原来在右上角）。
    用 rect 的 x1/y1（区域右下那个点）定位，再往左上挪到框内侧。
  */
  assert.match(branch, /left:\$\{percent\(x1\)\};top:\$\{percent\(y1\)\}/,
    '角标应钉在区域右下角（x1 / y1），不是右上角（y0）');
});

test('角标样式允许接收鼠标事件', () => {
  const CSS = fs.readFileSync(
    new URL('../src/reader_service/static/styles.css', import.meta.url), 'utf8');
  const block = CSS.slice(
    CSS.indexOf('.annotation-region-handle {'),
    CSS.indexOf('}', CSS.indexOf('.annotation-region-handle {')) + 1,
  );
  assert.ok(block, '找不到 .annotation-region-handle 样式');
  assert.match(block, /pointer-events:\s*auto/,
    '角标必须 pointer-events:auto，否则又是"看得见点不到"');
});

test('区域本体保持鼠标穿透', () => {
  /*
    这条是防回归：有人为了让区域可点，把 .annotation-region 改成 pointer-events:auto，
    结果整块区域盖住文字层，用户选不了字了。
  */
  const CSS = fs.readFileSync(
    new URL('../src/reader_service/static/styles.css', import.meta.url), 'utf8');
  const block = CSS.slice(
    CSS.indexOf('.annotation-region {'),
    CSS.indexOf('}', CSS.indexOf('.annotation-region {')) + 1,
  );
  assert.match(block, /pointer-events:\s*none/,
    '区域本体必须保持 pointer-events:none，否则在区域内无法选字');
});

test('REGION 的 title 仍然保留正文', () => {
  /*
    bindQuickActions 会把 title 设成「点击可改色或删除」，
    区域高亮本身带 body（用户画的区域说明），不能被这句提示盖掉。
  */
  const code = codeOf(UI);
  const start = code.indexOf('if (kind === "REGION" && Array.isArray(annotation.rect)) {');
  const branch = code.slice(start, code.indexOf('if ((kind === "TEXTBOX"', start));
  assert.match(branch, /annotation\.body/,
    'REGION 分支应保留 annotation.body 作为提示');
});

test('区域高亮能在气泡里改颜色', () => {
  const code = codeOf(PANEL);
  const match = code.match(/const canRecolor = \[([^\]]+)\]\.includes\(kind\)/);
  assert.ok(match, '找不到 canRecolor 定义');
  const kinds = match[1].match(/"[A-Z_]+"/g).map((s) => s.replace(/"/g, ''));
  assert.ok(kinds.includes('REGION'),
    `canRecolor 不含 REGION（当前：${kinds.join(' / ')}）—— 区域高亮会没有「改颜色」按钮`);
  assert.ok(kinds.includes('HIGHLIGHT'), 'HIGHLIGHT 不能丢');
  assert.ok(kinds.includes('UNDERLINE'), 'UNDERLINE 不能丢');
});
