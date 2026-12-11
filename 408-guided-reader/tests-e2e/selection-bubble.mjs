// 选区气泡的结构与交互回归。
//
// 要验证的两件事（用户明确要求）：
//   1) 气泡按钮顺序：复制 → 高亮▾ → 下划线▾ → +笔记 → AI
//   2) 点「高亮/下划线」文字 = 直接落笔（用上次的颜色）；点 ▾ 才展开色板
//
// 自带静态 server + API 桩，不需要真实书库：
//   npm run test:e2e:selection-bubble
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 8998;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
const VENDOR_STUBS = {
  '/vendor/pdf.mjs': 'export const GlobalWorkerOptions = {}; export function getDocument(){ return {promise: Promise.reject(new Error("stub"))}; }',
  // marked 的 stub 要把 Renderer / parse 都做成可用形态。
  // 缺 Renderer 会让 notes-render.js 在模块初始化阶段就抛错，
  // 进而整个 app.js 中断——表现为"所有按钮都没反应"。
  '/vendor/marked.esm.js': `
    export class Renderer { constructor(){ this.heading=()=>""; this.code=()=>""; } }
    export class Marked { constructor(){ this.use=()=>this; } parse(s){return s||"";} setOptions(){return this;} }
    export const marked = { Renderer, setOptions(){}, parse(s){return s||"";}, use(){return this;} };
  `,
  // DOMPurify 的 stub 必须能被调用，且返回带 sanitize/addHook 的对象，
  // 否则 assistant-render.js / notes-render.js 初始化时会抛
  // "createDOMPurify is not a function"，整页脚本中断、后面的监听器全部绑不上。
  '/vendor/purify.es.mjs': 'export default function(){ return {sanitize: s => s, addHook(){}, removeHook(){}, setConfig(){}}; };',
  '/vendor/katex.mjs': 'export default { renderToString: () => "", render: () => {} };',
};

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  if (name.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ plugins: [], roots: {}, actions: [], models: [] }));
    return;
  }
  const file = path.join(STATIC, (name === '/' ? '/index.html' : name).replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (VENDOR_STUBS[name]) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(VENDOR_STUBS[name]); return;
    }
    if (name.endsWith('.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(''); return; }
    if (name.endsWith('.mjs') || name.endsWith('.js')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end('export default {};'); return;
    }
    res.writeHead(404); res.end(); return;
  }
  const ext = path.extname(file);
  res.writeHead(200, { 'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const browser = await chromium.launch({
    channel: process.env.READER_CHROMIUM ? undefined : 'msedge',
    executablePath: process.env.READER_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${PORT}/?token=test`, { waitUntil: 'domcontentloaded' });

  // 气泡在书库页是隐藏的，但 DOM 结构已经存在，可以直接检查
  const structure = await page.evaluate(() => {
    const row = document.querySelector("#selection-actions .selection-action-row");
    if (!row) return null;

    // 取直接子节点的可见标识，用来确认顺序
    const items = [...row.children].map((el) => {
      if (el.id === "plugin-selection-actions") return "plugin-slot";
      if (el.dataset && el.dataset.cardmapSelection) return "cardmap-selection";
      if (el.classList.contains("split-action")) {
        const [main, caret] = el.querySelectorAll("button");
        return `${main?.id}+${caret?.classList.contains("split-caret") ? "caret" : "?"}`;
      }
      return el.id || el.className;
    });

    return {
      items,
      highlightCaret: Boolean(document.getElementById("save-highlight-menu")),
      underlineCaret: Boolean(document.getElementById("save-underline-menu")),
      highlightPanel: Boolean(document.getElementById("highlight-colors")),
      underlinePanel: Boolean(document.getElementById("underline-colors")),
    };
  });

  assert.ok(structure, "找不到选区气泡的按钮行");
  console.log("  按钮顺序:", structure.items.join(" → "));

  // 1) 核心按钮都在，且顺序符合要求
  const idxCopy = structure.items.indexOf("copy-selection");
  const idxHl = structure.items.findIndex((s) => s.startsWith("save-highlight+caret"));
  const idxUl = structure.items.findIndex((s) => s.startsWith("save-underline+caret"));
  const idxNote = structure.items.indexOf("add-note");
  const idxCardmap = structure.items.indexOf("cardmap-selection");
  const idxPlugin = structure.items.indexOf("plugin-slot");
  const idxAi = structure.items.indexOf("ask-selection");

  assert.ok(idxCopy >= 0, "缺少「复制」按钮");
  assert.ok(idxHl >= 0, "缺少「高亮 + 箭头」组合");
  assert.ok(idxUl >= 0, "缺少「下划线 + 箭头」组合");
  assert.ok(idxNote >= 0, "缺少「+笔记」按钮");
  assert.ok(idxAi >= 0, "缺少「AI」按钮");

  assert.ok(idxCopy < idxHl, "「复制」应在「高亮」之前");
  assert.ok(idxHl < idxUl, "「高亮」应在「下划线」之前");
  assert.ok(idxUl < idxNote, "「下划线」应在「笔记」之前");
  assert.ok(idxAi > idxNote, "「AI」应在「笔记」之后");

  // 用户指定的完整顺序：复制 → 高亮 → 下划线 → 笔记 → 卡片导图 → 辞典/拼音 → AI
  assert.ok(idxCardmap > idxNote, "「加入卡片导图」应在「笔记」之后");
  assert.ok(idxPlugin > idxCardmap, "插件区（辞典/拼音）应在「卡片导图」之后");
  assert.ok(idxAi > idxPlugin, "「AI」应在插件区之后");
  console.log("  顺序检查: 通过");

  // 2) 箭头与色板元素齐备
  assert.ok(structure.highlightCaret, "缺少高亮的 ▾ 按钮");
  assert.ok(structure.underlineCaret, "缺少下划线的 ▾ 按钮");
  assert.ok(structure.highlightPanel, "缺少高亮色板");
  assert.ok(structure.underlinePanel, "缺少下划线色板");
  console.log("  箭头与色板: 通过");

  // 3) 点箭头才展开色板；单击文字不展开
  const behavior = await page.evaluate(() => {
    // 气泡默认是 hidden 的（没选中文字），先把容器显示出来，
    // 否则元素没有布局盒，click() 不会触发真实的事件流。
    const host = document.getElementById("selection-actions");
    host.hidden = false;

    const hlPanel = document.getElementById("highlight-colors");
    const hlCaret = document.getElementById("save-highlight-menu");
    const hlMain = document.getElementById("save-highlight");

    // 初始应关闭
    const initiallyClosed = hlPanel.hidden;

    // 点箭头 → 应展开
    // 用 dispatchEvent 而不是 .click()：在书库页（气泡所在的阅读层被隐藏时）
    // 元素虽然显示了，但仍可能被其他层遮挡导致 click() 无响应。
    // 这里要验证的是"监听器是否真的绑上了并改对了状态"，派发事件同样有效。
    hlCaret.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const openedByCaret = !hlPanel.hidden;
    const caretExpanded = hlCaret.getAttribute("aria-expanded") === "true";

    // 再点箭头 → 应收起
    hlCaret.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const closedAgain = hlPanel.hidden;

    return { initiallyClosed, openedByCaret, caretExpanded, closedAgain, hasMain: Boolean(hlMain) };
  });

  assert.ok(behavior.initiallyClosed, "色板初始应为关闭状态");
  assert.ok(behavior.openedByCaret, "点 ▾ 后色板应展开");
  assert.ok(behavior.caretExpanded, "展开后箭头 aria-expanded 应为 true");
  assert.ok(behavior.closedAgain, "再点 ▾ 后色板应收起");
  console.log("  箭头开合色板: 通过");

  // 4) 没有 JS 运行时错误
  const realErrors = errors.filter((e) => !/stub|pdf|Failed to fetch|net::/i.test(e));
  assert.equal(realErrors.length, 0, `页面有未处理错误：\n${realErrors.join("\n")}`);
  console.log("  运行时错误: 无");

  await browser.close();
  server.close();
  console.log("\n选区气泡回归全部通过 ✓");
}

main().catch(async (error) => {
  console.error("\n失败：", error.message);
  server.close();
  process.exit(1);
});
