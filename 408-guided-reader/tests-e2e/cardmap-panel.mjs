// 卡片导图面板回归：三种显示方式、停靠让位、宽度调节、悬浮拖动/置顶、关闭回收。
// 与问 AI 面板 e2e 同构：自带静态 server + API 桩，不需要真实书库。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8978;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
const VENDOR_STUBS = {
  '/vendor/pdf.mjs': 'export const GlobalWorkerOptions = {}; export function getDocument(){ return {promise: Promise.reject(new Error("stub"))}; }',
  '/vendor/marked.esm.js': 'export class Renderer {}; export class Marked {}; export const marked = {Renderer, setOptions(){}, parse(s){return s;}};',
  '/vendor/purify.es.mjs': 'export default function(){ return {sanitize: s => s, addHook(){}}; };',
  '/vendor/katex.mjs': 'export default {renderToString: () => ""};',
};
const MINDMap_PLUGIN = {
  id: 'mindmap', name: '思维导图', version: '1.0.0',
  description: '卡片导图', enabled: true, removable: false, problem: null,
  entry: 'index.html', url: '/plugins/mindmap/index.html',
  surfaces: ['window'], permissions: ['annotations:read', 'outline:read', 'mindmap:write', 'anki:write'],
  window: { width: 1240, height: 860, title: '思维导图' }, menu: null, overlay: {},
};

function chromePath() {
  const candidates = [process.env.READER_CHROMIUM,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('需要 Chrome 或 Edge 才能跑这条 e2e');
  return found;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const name = url.pathname;
  const json = (body) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  if (name === '/api/plugins') return json({ plugins: [MINDMap_PLUGIN], roots: {} });
  if (name === '/api/selection-actions') return json({ actions: [] });
  if (name.startsWith('/api/')) return json({});
  const base = name.startsWith('/plugins/') ? PLUGINS : STATIC;
  const file = path.join(base, (name === '/' ? '/index.html' : name).replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (VENDOR_STUBS[name]) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(VENDOR_STUBS[name]);
      return;
    }
    if (name.endsWith('.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(''); return; }
    if (name.endsWith('.mjs') || name.endsWith('.js')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end('export default {};'); return;
    }
    res.writeHead(404); res.end(); return;
  }
  res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

let browser;
try {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  /*
    切换卡片导图面板模式（2026-12-11）。
    设置里的「卡片导图位置」一栏已撤掉，原先那排 radio 不存在了。
    运行时仍靠 localStorage['cardmap-panel-layout'] + cardmap-layout-change 事件切换。
  */
  const setCardMapMode = async (mode) => {
    await page.evaluate((value) => {
      const KEY = 'cardmap-panel-layout';
      const current = JSON.parse(localStorage.getItem(KEY) || '{}');
      const next = { ...current, mode: value };
      localStorage.setItem(KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent('cardmap-layout-change', { detail: next }));
    }, mode);
    await page.waitForTimeout(300);
  };
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!document.getElementById('settings-dialog'), { timeout: 15000 });
  await page.evaluate(() => {
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    for (const section of document.querySelectorAll('body > section, body > main')) {
      if (section.id !== 'reader') section.style.setProperty('display', 'none', 'important');
    }
    const reader = document.getElementById('reader');
    reader.hidden = false;
    reader.style.display = 'grid';
  });
  await page.waitForFunction(() => window.pluginHost?.plugins?.some((item) => item.id === 'mindmap'));

  const selectionButton = await page.evaluate(() => {
    const button = [...document.querySelectorAll('#selection-actions .selection-action-row button')]
      .find((item) => item.textContent === '加入卡片导图');
    return Boolean(button);
  });
  assert.equal(selectionButton, true, '选区工具条里有「加入卡片导图」按钮');

  /*
    ---- 默认是悬浮弹窗，且不推挤 PDF（2026-12-11 用户要求）----

    原来默认 dock-right，会把 #reader 收窄一列给面板让位，PDF 被挤压重排。
    现在默认 float：浮在阅读区之上，阅读区宽度和 PDF 位置必须完全不变。
    外观规格也要和笔记面板一致（620×640 / 12px 圆角 / 同一档阴影）。
  */
  const beforeFloat = await page.evaluate(() => {
    const reader = document.getElementById('reader');
    const dlg = document.getElementById('plugin-dialog');
    return {
      readerW: Math.round(reader.getBoundingClientRect().width),
      dialogOpen: Boolean(dlg?.open),
    };
  });

  await page.keyboard.press('Alt+m');
  await page.waitForFunction(() => document.getElementById('plugin-dialog')?.open);
  await page.waitForTimeout(600);

  const floatSpec = await page.evaluate(() => {
    const dlg = document.getElementById('plugin-dialog');
    const reader = document.getElementById('reader');
    const cs = getComputedStyle(dlg);
    const bar = dlg.querySelector('.plugin-dialog-bar');
    const title = dlg.querySelector('.plugin-dialog-title');
    const r = dlg.getBoundingClientRect();
    return {
      mode: dlg.dataset.cardmapLayout,
      readerW: Math.round(reader.getBoundingClientRect().width),
      bodyCls: document.body.className,
      w: Math.round(r.width),
      h: Math.round(r.height),
      top: Math.round(r.top),
      radius: cs.borderRadius,
      barCursor: bar ? getComputedStyle(bar).cursor : '',
      titleSize: title ? getComputedStyle(title).fontSize : '',
      shadow: cs.boxShadow === 'none' ? 'none' : 'set',
    };
  });

  assert.equal(floatSpec.mode, 'float', `默认应是悬浮弹窗，实际 ${floatSpec.mode}`);
  assert.equal(floatSpec.readerW, beforeFloat.readerW,
    `悬浮态不该改变阅读区宽度：${beforeFloat.readerW} → ${floatSpec.readerW}`);
  assert.doesNotMatch(floatSpec.bodyCls, /cardmap-dock-open/,
    '悬浮态不该打上让位标记 cardmap-dock-open');
  assert.equal(floatSpec.w, 620, `宽度应对齐笔记面板 620px，实际 ${floatSpec.w}`);
  assert.equal(floatSpec.h, 640, `高度应对齐笔记面板 640px，实际 ${floatSpec.h}`);
  assert.equal(floatSpec.radius, '12px', `圆角应对齐笔记面板 12px，实际 ${floatSpec.radius}`);
  assert.equal(floatSpec.barCursor, 'move', '悬浮态标题栏应可拖动（cursor: move）');
  assert.equal(floatSpec.titleSize, '14px', `标题字号应对齐笔记 14px，实际 ${floatSpec.titleSize}`);
  assert.notEqual(floatSpec.shadow, 'none', '悬浮弹窗应有阴影');
  console.log(`  默认悬浮: ${floatSpec.w}×${floatSpec.h} / 圆角 ${floatSpec.radius} / 阅读区 ${floatSpec.readerW}px 不变 → 通过`);

  // 关掉，后面继续测停靠
  await page.evaluate(() => {
    document.getElementById('plugin-dialog')?.close();
  });
  await page.waitForTimeout(400);

  /*
    默认已改为悬浮弹窗（2026-12-11 用户要求：和笔记一样不推挤 PDF）。
    下面这段验的是**停靠**行为，所以先显式切到 dock-right。
    "默认 = 悬浮、不推 PDF" 在最前面的默认检查里单独验。

    2026-12-11 用户要求撤掉设置里的「卡片导图位置」一栏，
    原来那排 radio[name=cardmap-panel-mode] 不再存在。
    改为直接写偏好 + 派发变更事件（运行时读写逻辑 cardmap-layout.js 完整保留）。
  */
  await page.evaluate(() => {
    const KEY = 'cardmap-panel-layout';
    const current = JSON.parse(localStorage.getItem(KEY) || '{}');
    const next = { ...current, mode: 'dock-right' };
    localStorage.setItem(KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent('cardmap-layout-change', { detail: next }));
  });
  await page.waitForTimeout(300);

  // Alt+M 打开：非模态面板 + 阅读区真的让出一列
  await page.keyboard.press('Alt+m');
  await page.waitForFunction(() => document.getElementById('plugin-dialog')?.open);
  const dockRight = await page.evaluate(() => {
    const dialog = document.getElementById('plugin-dialog');
    const rect = dialog.getBoundingClientRect();
    return {
      cls: dialog.className, mode: dialog.dataset.cardmapLayout,
      body: document.body.className,
      left: Math.round(rect.left), right: Math.round(rect.right),
      readerWidth: Math.round(document.getElementById('reader').getBoundingClientRect().width),
      viewerRight: Math.round(document.getElementById('viewer').getBoundingClientRect().right),
    };
  });
  assert.match(dockRight.cls, /panel-mode/, '面板是非模态 dialog（不是 showModal）');
  assert.equal(dockRight.mode, 'dock-right', '默认固定在右侧');
  assert.match(dockRight.body, /cardmap-dock-open/, '阅读区让位标记已打上');
  assert.ok(dockRight.readerWidth < 1440 - 300, '阅读区确实收窄了');
  assert.ok(dockRight.viewerRight <= dockRight.left + 2,
    'PDF 右边界不与卡片面板重叠');
  assert.equal(dockRight.right, 1440, '面板贴住右边缘');

  // 设置里切到左侧停靠
  await page.evaluate(() => document.getElementById('reader-settings').click());
  await setCardMapMode('dock-left');
  const dockLeft = await page.evaluate(() => {
    const dialog = document.getElementById('plugin-dialog');
    return {
      left: Math.round(dialog.getBoundingClientRect().left),
      body: document.body.className,
      marginLeft: Math.round(document.getElementById('reader').getBoundingClientRect().left),
    };
  });
  assert.match(dockLeft.body, /cardmap-dock-left/, '左侧停靠标记');
  assert.equal(dockLeft.left, 0, '面板贴左');
  assert.ok(dockLeft.marginLeft > 300, '阅读区从左侧让位');

  // 宽度滑块：面板与阅读区同步变化
  /*
    2026-12-11：「卡片导图位置」一栏撤掉后，原来那个 #cardmap-layout-width
    滑块也不在了。改为直接写 dockRatio 偏好，等价于拖动滑块到 60%。
  */
  const beforeWidth = await page.evaluate(() =>
    Math.round(document.getElementById('plugin-dialog').getBoundingClientRect().width));
  await page.evaluate(() => {
    const KEY = 'cardmap-panel-layout';
    const current = JSON.parse(localStorage.getItem(KEY) || '{}');
    const next = { ...current, dockRatio: 0.6 };
    localStorage.setItem(KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent('cardmap-layout-change', { detail: next }));
  });
  await page.waitForTimeout(400);
  const afterWidth = await page.evaluate(() => ({
    panel: Math.round(document.getElementById('plugin-dialog').getBoundingClientRect().width),
    reader: Math.round(document.getElementById('reader').getBoundingClientRect().width),
    stored: JSON.parse(localStorage.getItem('cardmap-panel-layout') || 'null'),
  }));
  assert.ok(afterWidth.panel > beforeWidth + 100, '停靠宽度可调');
  assert.equal(afterWidth.reader, 1440 - afterWidth.panel, '阅读区与面板宽度严格互补');
  assert.equal(afterWidth.stored.dockRatio, 0.6, '比例记在本机偏好里');

  // 拖面板内侧边缘也能改宽度（左停靠时手柄在右缘，往右拖变宽）
  await page.evaluate(() => document.getElementById('settings-dialog').close());
  await page.waitForTimeout(120);
  const edge = await page.locator('.cardmap-dock-resize').boundingBox();
  const edgeX = Math.round(edge.x + 3);
  const edgeY = Math.round(edge.y + edge.height / 2);
  await page.mouse.move(edgeX, edgeY);
  await page.mouse.down();
  await page.mouse.move(edgeX + 60, edgeY, { steps: 6 });
  await page.mouse.up();
  const afterEdge = await page.evaluate(() => ({
    panel: Math.round(document.getElementById('plugin-dialog').getBoundingClientRect().width),
    reader: Math.round(document.getElementById('reader').getBoundingClientRect().width),
    stored: JSON.parse(localStorage.getItem('cardmap-panel-layout') || 'null'),
  }));
  assert.ok(afterEdge.panel > afterWidth.panel + 40, '拖内侧边缘可调整停靠宽度');
  assert.equal(afterEdge.reader, 1440 - afterEdge.panel, '拖动后阅读区仍与面板互补');
  assert.ok(afterEdge.stored.dockRatio > 0.6, '拖动结果按比例落盘');

  // 悬浮：不再让位，可拖动可置顶
  await page.evaluate(() => document.getElementById('reader-settings').click());
  await setCardMapMode('float');
  await page.evaluate(() => document.getElementById('settings-dialog').close());
  await page.waitForTimeout(150);
  const float = await page.evaluate(() => {
    const dialog = document.getElementById('plugin-dialog');
    const rect = dialog.getBoundingClientRect();
    return {
      body: document.body.className,
      position: getComputedStyle(dialog).position,
      left: Math.round(rect.left), top: Math.round(rect.top),
      pin: getComputedStyle(document.querySelector('.cardmap-pin')).display,
      edge: getComputedStyle(document.querySelector('.cardmap-dock-resize')).display,
    };
  });
  assert.doesNotMatch(float.body, /cardmap-dock-open/, '悬浮不占停靠列');
  assert.equal(float.position, 'fixed');
  assert.notEqual(float.pin, 'none', '📌 置顶按钮可见');
  assert.equal(float.edge, 'none', '停靠宽度手柄在悬浮时隐藏');

  const bar = await page.locator('.plugin-dialog-bar').boundingBox();
  const startX = Math.round(bar.x + 60);
  const startY = Math.round(bar.y + bar.height / 2);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 70, startY + 45, { steps: 6 });
  await page.mouse.up();
  const dragged = await page.evaluate(() => {
    const rect = document.getElementById('plugin-dialog').getBoundingClientRect();
    return {
      left: Math.round(rect.left), top: Math.round(rect.top),
      stored: JSON.parse(localStorage.getItem('cardmap-panel-layout') || 'null'),
    };
  });
  assert.equal(dragged.left, float.left - 70, '标题栏可左右拖动');
  assert.equal(dragged.top, float.top + 45, '标题栏可上下拖动');
  assert.equal(dragged.stored.geometry.left, dragged.left, '位置写入本机偏好');

  await page.locator('.cardmap-pin').click();
  const pinned = await page.evaluate(() => ({
    cls: document.getElementById('plugin-dialog').className,
    stored: JSON.parse(localStorage.getItem('cardmap-panel-layout') || 'null'),
  }));
  assert.match(pinned.cls, /is-pinned/, '📌 可置顶');
  assert.equal(pinned.stored.pinned, true, '置顶状态被记住');

  // 关闭：任意入口关掉面板都要把阅读区还回来
  await page.locator('#plugin-dialog-close').click();
  const closed = await page.evaluate(() => ({
    open: document.getElementById('plugin-dialog').open,
    body: document.body.className,
    width: Math.round(document.getElementById('reader').getBoundingClientRect().width),
  }));
  assert.equal(closed.open, false, '面板已关闭');
  assert.doesNotMatch(closed.body, /cardmap-dock-open/, '让位标记已回收');
  assert.equal(closed.width, 1440, '阅读区恢复全宽');

  assert.deepEqual(pageErrors, [], '页面不应有脚本错误');
  console.log('卡片导图面板三模式 / 让位 / 拖动 / 置顶 e2e：全部通过');
} finally {
  if (browser) await browser.close();
  server.close();
}
