// 笔记编辑器重做（CodeMirror 6 + 实时预览 + 浮层弹窗）关键接线静态断言。
// 渲染/补全的真行为走 tests-e2e/notes-editor.mjs；这里钉住"缺一段就整体失效"
// 的静态结构：vendor 白名单、模块导入、自动保存节奏、浮层几何记忆。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const staticDir = new URL('../src/reader_service/static/', import.meta.url);
const repoRoot = new URL('../', import.meta.url);
const read = (name, base = staticDir) => fs.readFileSync(new URL(name, base), 'utf8');

test('notes.html 有双栏结构、工具栏、帮助弹窗与 OS 置顶按钮', () => {
  const html = read('notes.html');
  for (const id of ['pane-edit', 'pane-preview', 'panes', 'toolbar', 'help-modal', 'help-body', 'os-pin', 'stats']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(html, /data-mode="edit"/, '布局三态：编辑');
  assert.match(html, /data-mode="split"/, '布局三态：分屏');
  assert.match(html, /data-mode="preview"/, '布局三态：预览');
  // 旧块编辑器彻底退役
  assert.ok(!html.includes('note-live'), '不应再存在块编辑器容器');
  assert.ok(!html.includes('/notes-blocks.js'), '不应再引用 notes-blocks.js');
});

test('notes.js 换用 CM6 内核与渲染管线，自动保存收紧到 500ms', () => {
  const js = read('notes.js');
  assert.match(js, /import \{ createNoteEditor \} from "\/notes-editor\.js"/);
  assert.match(js, /import \{ renderPreview, renderMermaidBlocks, renderStats, toggleTaskInSource \} from "\/notes-render\.js"/);
  assert.match(js, /AUTOSAVE_DELAY = 500/);
  // 任务清单：预览区点击回写源码
  assert.match(js, /toggleTaskInSource\(editor\.getDoc\(\), index\)/);
  // mermaid 异步补渲染
  assert.match(js, /renderMermaidBlocks\(el\.panePreview\)/);
  // 独立小窗 OS 置顶：Tauri 命令 + 状态记忆
  assert.match(js, /set_notes_always_on_top/);
  assert.match(js, /OS_PIN_KEY = "notes-os-pin"/);
});

test('notes-editor.js：Enter 续行、成对包裹、结构补全（Enter 触发防循环）', () => {
  const js = read('notes-editor.js');
  assert.match(js, /\{ key: "Enter", run: continueMarkdown \}/);
  assert.match(js, /Mod-b/);
  assert.match(js, /const WRAP_KEYS = \{ "\*": "\*\*"/);
  for (const snippet of ['mermaid', 'table', 'task', 'code', 'math', 'quote']) {
    assert.ok(js.includes(`label: "${snippet}"`), `片段补全缺 ${snippet}`);
  }
  // ``` / $$ 的补全走 Enter 触发（continueMarkdown 内），不做输入中展开，避免循环
  assert.match(js, /fenceOpen = textBefore/);
  assert.match(js, /textBefore\.trim\(\) === "\$\$"/);
  assert.match(js, /userEvent: "input\.autocomplete"/);
  assert.ok(!js.includes('autofence'), '不应再有输入中自动展开逻辑');
});

test('notes-render.js：独立 marked 实例 + hljs + KaTeX + 净化 + mermaid 懒加载', () => {
  const js = read('notes-render.js');
  assert.match(js, /new Marked\(/, '必须用独立实例，避免污染问答侧全局配置');
  assert.match(js, /import hljs from "\/vendor\/highlight\/highlight\.esm\.js"/);
  assert.match(js, /purifier\.sanitize/);
  assert.match(js, /katex\.renderToString/);
  // mermaid 5MB：只有出现图表时才动态 import
  assert.match(js, /await import\("\/vendor\/mermaid\/mermaid\.esm\.js"\)/);
  assert.match(js, /securityLevel: "strict"/);
  // data 属性要能穿过净化：任务清单序号与 mermaid 源码都靠它
  assert.match(js, /ALLOW_DATA_ATTR: true/);
  assert.match(js, /toggleTaskInSource/);
});

test('server.py 把三个新 vendor 单文件加进白名单', () => {
  const py = read('src/reader_service/server.py', repoRoot);
  for (const path of [
    '/vendor/codemirror/codemirror.esm.js',
    '/vendor/highlight/highlight.esm.js',
    '/vendor/mermaid/mermaid.esm.js',
  ]) {
    assert.ok(py.includes(`"${path}"`), `vendor 白名单缺 ${path}`);
  }
});

test('index.html 浮层弹窗结构 + app.js 拖拽/缩放/置顶/几何记忆', () => {
  const html = read('index.html');
  assert.ok(html.includes('id="notes-panel-pin"'), '置顶按钮');
  assert.ok(html.includes('id="notes-drag-head"'), '拖动标题栏');
  assert.match(html, /class="rz rz-se" data-dir="se"/, '四角缩放手柄');
  const js = read('app.js');
  assert.match(js, /NOTES_GEOMETRY_KEY = "notes-float-geometry"/);
  for (const fn of ['applyNotesGeometry', 'saveNotesGeometry', 'setupNotesDrag', 'setupNotesResize', 'setNotesPinned']) {
    assert.ok(js.includes(`function ${fn}`), `缺少 ${fn}`);
  }
  // 置顶 = 抬 z-index，保证浮在阅读内容之上
  const css = read('styles.css');
  assert.match(css, /\.notes-panel\.pinned \{ z-index: 30/);
});

test('vendor 产物存在且为 ESM 单文件', () => {
  for (const file of [
    'vendor/codemirror/codemirror.esm.js',
    'vendor/highlight/highlight.esm.js',
    'vendor/mermaid/mermaid.esm.js',
  ]) {
    const content = read(file);
    assert.match(content, /export/, `${file} 应含 export`);
  }
});
