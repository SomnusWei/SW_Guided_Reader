// 全站界面统一层 + 卡片导图分屏按钮的浏览器回归。
// 自带静态 server + API 桩，不需要真实书库：npm run test:e2e:site-ui
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8991;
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
const PLUGIN_LIST = [
  {
    id: 'mindmap', name: '思维导图', version: '1.0.0', description: '卡片导图',
    enabled: true, removable: false, problem: null, entry: 'index.html',
    url: '/plugins/mindmap/index.html', surfaces: ['window'],
    permissions: ['annotations:read', 'outline:read', 'mindmap:write', 'anki:write'],
    window: { width: 1240, height: 860, title: '思维导图' }, menu: null, overlay: {},
  },
  {
    id: 'anki', name: 'Anki 制卡', version: '1.0.0', description: '制卡',
    enabled: true, removable: false, problem: null, entry: 'index.html',
    url: '/plugins/anki/index.html', surfaces: ['window'], permissions: ['anki:write'],
    window: { width: 900, height: 620, title: 'Anki 制卡' },
    menu: { label: 'Anki 制卡' }, overlay: {},
  },
];

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  const json = (body) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  if (name === '/api/plugins') return json({ plugins: PLUGIN_LIST, roots: {} });
  if (name === '/api/selection-actions') return json({ actions: [] });
  if (name.startsWith('/api/')) return json({});
  const base = name.startsWith('/plugins/') ? PLUGINS : STATIC;
  const file = path.join(base, (name === '/' ? '/index.html' : name).replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (VENDOR_STUBS[name]) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(VENDOR_STUBS[name]); return;
    }
    if (name.endsWith('.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(''); return; }
    if (name.endsWith('.mjs') || name.endsWith('.js')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end('export default {};'); return;
    }
    res.writeHead(404); res.end(); return;
  }
  res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

function chromePath() {
  const candidates = [process.env.READER_CHROMIUM,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('需要 Chrome 或 Edge 才能跑这条 e2e');
  return found;
}

const readMode = (page) => page.evaluate(() => {
  try {
    return JSON.parse(localStorage.getItem('cardmap-panel-layout') || 'null')?.mode || 'dock-right';
  } catch (_) { return 'dock-right'; }
});

let browser;
try {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({
    executablePath: chromePath(), headless: true, args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1600);
  await page.evaluate(() => {
    document.querySelectorAll('dialog[open]').forEach((d) => d.close?.());
  });

  // 1. 设计层真的加载，亮色主色是站点蓝
  const light = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.color = 'var(--ui-primary)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return {
      color,
      sheet: [...document.styleSheets].some((s) => (s.href || '').includes('site-ui.css')),
      primaryHex: getComputedStyle(document.documentElement).getPropertyValue('--ui-primary').trim(),
      green: getComputedStyle(document.documentElement).getPropertyValue('--green').trim(),
    };
  });
  assert.equal(light.color, 'rgb(25, 118, 210)', '亮色主色应是 #1976d2');
  assert.ok(light.sheet, 'site-ui.css 必须加载');
  assert.equal(light.primaryHex, '#1976d2');
  assert.equal(light.green, '#1976d2', '整站强调色令牌 --green 也要指向站点蓝');

  // 2. 「卡片导图」和「Anki 制卡」计算样式一致，且刷新菜单不会误删前者
  const menu = await page.evaluate(() => {
    const box = document.getElementById('reader-more-menu');
    const read = (el) => el ? {
      text: el.textContent.trim(), cls: el.className,
      whiteSpace: getComputedStyle(el).whiteSpace, width: getComputedStyle(el).width,
      fontSize: getComputedStyle(el).fontSize, fontWeight: getComputedStyle(el).fontWeight,
    } : null;
    const card = box?.querySelector('[data-cardmap-entry="true"]');
    const anki = [...(box?.querySelectorAll('.plugin-menu-entry') || [])]
      .find((el) => el.textContent.includes('Anki'));
    return { card: read(card), anki: read(anki) };
  });
  assert.ok(menu.card, '卡片导图入口不能被宿主刷新菜单时误删');
  assert.ok(menu.anki, 'Anki 制卡入口应存在');
  for (const key of ['whiteSpace', 'width', 'fontSize', 'fontWeight']) {
    assert.equal(menu.card[key], menu.anki[key], `${key} 必须与 Anki 制卡一致`);
  }
  assert.equal(menu.card.whiteSpace, 'nowrap', '不能再竖排成两行');

  // 3. 深色：Obsidian 灰紫，关键表面深底浅字
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.setAttribute('data-theme-pref', 'dark');
    try { localStorage.setItem('lt-theme', 'dark'); } catch (_) { /* ignore */ }
  });
  await page.waitForTimeout(200);
  const dark = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const bar = document.querySelector('.home-toolbar');
    return {
      primary: root.getPropertyValue('--ui-primary').trim(),
      bg: root.getPropertyValue('--ui-bg').trim(),
      toolbarBg: bar ? getComputedStyle(bar).backgroundColor : null,
      bodyColor: getComputedStyle(document.body).color,
    };
  });
  assert.equal(dark.primary, '#7f6df2', '深色强调应是 Obsidian 紫');
  assert.equal(dark.bg, '#1e1e1e', '深色主背景应是 Obsidian #1e1e1e');
  assert.ok(dark.toolbarBg?.startsWith('rgb('), '顶栏应显式设定深色底');

  // 4. 面板标题栏：无「切回独立窗口」，关闭最右、分屏在其左边
  const panelOpened = await page.evaluate(() => {
    const dialog = document.getElementById('plugin-dialog');
    if (!dialog) return false;
    dialog.classList.add('panel-mode');
    dialog.dataset.cardmapLayout = 'dock-right';
    if (!dialog.open) dialog.show();
    return true;
  });
  assert.ok(panelOpened);
  await page.waitForTimeout(200);
  const buttons = await page.evaluate(() => {
    const dialog = document.getElementById('plugin-dialog');
    const bar = dialog.querySelector('.plugin-dialog-bar');
    const tools = bar.querySelector('.cardmap-bar-tools');
    return {
      titleOrder: getComputedStyle(bar.querySelector('.plugin-dialog-title')).order,
      toolsOrder: getComputedStyle(tools).order,
      closeOrder: getComputedStyle(dialog.querySelector('#plugin-dialog-close')).order,
      toolsHidden: tools.hidden,
      labels: [...tools.querySelectorAll('button')].map((b) => b.textContent.trim()),
      titles: [...tools.querySelectorAll('button')].map((b) => b.title),
      splitPressed: tools.querySelector('.cardmap-split')?.getAttribute('aria-pressed'),
    };
  });
  assert.equal(buttons.titleOrder, '1');
  assert.equal(buttons.toolsOrder, '2');
  assert.equal(buttons.closeOrder, '3', '关闭按钮必须在最右');
  assert.equal(buttons.toolsHidden, false, '面板模式下按钮组要可见');
  assert.ok(!buttons.labels.includes('⤢'), '不再有切回独立窗口按钮');
  assert.ok(!buttons.titles.some((t) => t.includes('独立窗口')));
  assert.ok(buttons.labels.includes('◧'), '要有左右分屏按钮');
  assert.equal(buttons.splitPressed, 'true', 'dock-right 时分屏按钮应处于按下态');

  // 5. 分屏按钮可切换布局，分屏线真的能改比例
  const before = await readMode(page);
  await page.locator('#plugin-dialog .cardmap-split').click();
  const afterFirst = await readMode(page);
  assert.notEqual(afterFirst, before, '点击分屏按钮要切换布局');
  assert.equal(afterFirst, 'float', '从 dock-right 切回悬浮');
  await page.locator('#plugin-dialog .cardmap-split').click();
  assert.equal(await readMode(page), 'dock-right', '再点回到左右分屏');
  await page.waitForTimeout(150);

  const line = page.locator('#plugin-dialog .cardmap-dock-resize');
  assert.equal(await line.isVisible(), true, '停靠时中间分屏线可见');
  const box = await line.boundingBox();
  assert.ok(box && box.width >= 10, '分屏线要有足够宽的拖动手柄命中区');
  const startWidth = await page.evaluate(() => Number(
    getComputedStyle(document.documentElement).getPropertyValue('--cardmap-ratio')));
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 70, box.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const endWidth = await page.evaluate(() => Number(
    getComputedStyle(document.documentElement).getPropertyValue('--cardmap-ratio')));
  assert.ok(endWidth > startWidth, `拖动分屏线应调宽（${startWidth} → ${endWidth}）`);
  assert.equal(await page.evaluate(() => document.body.classList.contains('cardmap-resizing')),
    false, '松手后要清掉拖动状态');

  assert.deepEqual(pageErrors, [], '页面不应有未捕获异常');
  console.log('通过：设计层亮/深色、菜单样式一致、面板按钮顺序、分屏切换与拖线调宽');
} finally {
  await browser?.close();
  server.close();
}
