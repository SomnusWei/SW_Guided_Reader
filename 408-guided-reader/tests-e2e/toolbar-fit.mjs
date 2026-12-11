// 顶栏防挤压浏览器回归：任意窗口宽度 / 系统显示缩放下都不重叠、不裁字。
// 自带静态 server + API 桩，不需要真实书库：npm run test:e2e:toolbar-fit
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8992;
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

// 关掉弹出菜单后测量顶栏的真实几何（菜单是浮层，打开时不参与主栏排布）
const measure = (page) => page.evaluate(() => {
  const bar = document.querySelector('#reader .toolbar');
  const heading = bar.querySelector('.book-heading');
  const pageCtl = bar.querySelector('.reader-page-controls');
  const controls = bar.querySelector('.reader-controls');
  const zoom = bar.querySelector('.reader-zoom-settings');
  document.getElementById('reader-more')?.classList.remove('open');
  const rect = (el) => el.getBoundingClientRect();
  const b = rect(bar), h = rect(heading), p = rect(pageCtl);
  const c = rect(controls), z = rect(zoom);
  const style = getComputedStyle(bar);
  const padRight = parseFloat(style.paddingRight) || 0;
  const visible = (el) => el.getClientRects().length > 0 && !el.hidden && getComputedStyle(el).display !== 'none';
  const items = [...controls.querySelectorAll('button, input')].filter(visible);
  const rects = items.map((el) => ({
    id: el.id || el.className || el.tagName,
    text: (el.textContent || '').trim().slice(0, 10),
    left: el.getBoundingClientRect().left,
    right: el.getBoundingClientRect().right,
    clipped: el.scrollWidth > el.clientWidth + 1
      && !el.classList.contains('preparation-status') && el.id !== 'inline-open',
  }));
  const overlaps = [];
  for (let i = 1; i < rects.length; i++) {
    if (rects[i].left < rects[i - 1].right - 1) {
      overlaps.push(`${rects[i - 1].id}(${rects[i - 1].text}) ↔ ${rects[i].id}(${rects[i].text})`);
    }
  }
  return {
    barWidth: b.width,
    headingRight: h.right, pageLeft: p.left, pageRight: p.right,
    controlsLeft: c.left, controlsRight: c.right,
    zoomLeft: z.left, zoomRight: z.right, barRight: b.right, padRight,
    overflowScroll: controls.scrollWidth - controls.clientWidth,
    overlaps,
    clipped: rects.filter((r) => r.clipped).map((r) => r.id),
    itemCount: rects.length,
    isFit: bar.classList.contains('is-fit'),
    collapsed: document.querySelectorAll('[data-toolbar-collapsed]').length,
    proxies: document.querySelectorAll('.toolbar-overflow-proxy').length,
    menuEntriesVisible: [...document.querySelectorAll('#reader-more-menu button')]
      .filter(visible).map((el) => el.textContent.trim()),
    zoomValueVisible: visible(document.getElementById('zoom-value')),
    settingsVisible: visible(document.getElementById('reader-settings')),
  };
});

let browser;
try {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({
    executablePath: chromePath(), headless: true, args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  // 可选：READER_TOOLBAR_SHOTS=1 时输出顶栏特写，便于人工验收文字可读性
  const shot = async (name, width, height = 76) => {
    if (!process.env.READER_TOOLBAR_SHOTS) return;
    await page.screenshot({
      path: path.join(ROOT, '../成品/界面预览', name),
      clip: { x: 0, y: 0, width, height },
    });
  };
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    document.querySelectorAll('dialog[open]').forEach((d) => d.close?.());
    const reader = document.getElementById('reader');
    reader.hidden = false;
    // stub 里书库主页没有随真实路由一起隐藏，把阅读器固定到视口，
    // 让顶栏坐标与真机一致（否则整条工具栏会排在 860px 之下）。
    reader.style.position = 'fixed';
    reader.style.inset = '0';
    reader.style.zIndex = '9999';
    // 模拟真机：除随包插件外还有「问 AI」「收起阅读器」「阅读尺」等文字入口
    const menu = document.getElementById('reader-more-menu');
    for (const label of ['问 AI', '收起阅读器', '阅读尺']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'marks-toggle plugin-menu-entry';
      button.textContent = label;
      button.title = label;
      menu.prepend(button);
    }
  });
  await page.waitForTimeout(300);

  // 1. 从超宽到 125%/200% 系统缩放后的窄 CSS 视口，逐档验证不重叠、不裁字
  for (const width of [1600, 1440, 1280, 1180, 1080, 1000, 960, 820, 720, 640]) {
    await page.setViewportSize({ width, height: 860 });
    await page.waitForTimeout(180);
    const m = await measure(page);
    assert.ok(m.pageRight <= m.controlsLeft + 1,
      `${width}px：页码组压到右侧按钮组（${m.pageRight} > ${m.controlsLeft}）`);
    assert.ok(m.headingRight <= m.pageLeft + 1, `${width}px：书名压到页码组`);
    assert.ok(m.controlsRight <= m.zoomLeft + 1, `${width}px：右侧按钮压到缩放组`);
    assert.ok(m.zoomRight <= m.barRight - m.padRight + 1, `${width}px：缩放/设置被挤出工具栏`);
    assert.ok(m.overflowScroll <= 1, `${width}px：按钮组内容溢出 ${m.overflowScroll}px`);
    assert.deepEqual(m.overlaps, [], `${width}px：按钮互相重叠`);
    assert.deepEqual(m.clipped, [], `${width}px：按钮文字被裁`);
    assert.ok(m.zoomValueVisible && m.settingsVisible, `${width}px：缩放百分比与设置必须常驻可见`);
    assert.equal(m.proxies, m.collapsed, `${width}px：折叠项必须都有菜单代理按钮`);
    console.log(`  ${width}px：${m.itemCount} 项、0 重叠、0 裁切、折叠 ${m.collapsed} 项、is-fit=${m.isFit}`);
  }

  // 2. 宽屏保持原来的平铺，插件文字入口仍直接可见
  await page.setViewportSize({ width: 1600, height: 860 });
  await page.waitForTimeout(200);
  const wide = await measure(page);
  assert.equal(wide.isFit, false, '宽屏不应强制折叠');
  assert.equal(wide.collapsed, 0, '宽屏不应隐藏任何按钮');
  assert.ok(wide.menuEntriesVisible.includes('Anki 制卡'), '宽屏「Anki 制卡」应平铺可见');

  /*
    卡片导图是工具栏常驻按钮（不是「···」菜单项），
    所以必须查工具栏的实际可见项，不能查 menuEntriesVisible。
    （原断言查错了容器，之前恰好能过是因为它当时挂在 assistant-toggle 后面、
      而那个容器和菜单判断有交叉；现在问 AI 移走后交叉消失，断言就露出了原形。）
  */
  const cardmapPinned = await page.evaluate(() => {
    const btn = document.querySelector('.cardmap-menu-entry');
    if (!btn) return { exists: false };
    const r = btn.getBoundingClientRect();
    return {
      exists: true,
      visible: btn.getClientRects().length > 0 && getComputedStyle(btn).display !== 'none' && !btn.hidden,
      width: Math.round(r.width),
      inToolbar: Boolean(btn.closest('#reader .toolbar')),
    };
  });
  assert.ok(cardmapPinned.exists, '「卡片导图」按钮不存在');
  assert.ok(cardmapPinned.visible, '宽屏「卡片导图」应平铺可见');
  assert.ok(cardmapPinned.inToolbar, '「卡片导图」应在工具栏里');
  assert.ok(cardmapPinned.width >= 50, `「卡片导图」被压成小方块了（宽 ${cardmapPinned.width}px）`);
  await shot('顶栏-1600px-平铺.png', 1600);

  // 3. 1080px（125% 系统缩放的典型 CSS 视口）：文字入口收进「···」，点开仍可用
  await page.setViewportSize({ width: 1080, height: 860 });
  await page.waitForTimeout(200);
  const mid = await measure(page);
  assert.equal(mid.isFit, true, '1080px 应启用自适应折叠');
  await shot('顶栏-1080px-自适应.png', 1080);
  const toggle = page.locator('#reader-more-toggle');
  assert.equal(await toggle.isVisible(), true, '「···」按钮应可见');
  await toggle.click();
  const menuLabels = await page.evaluate(() => [...document.querySelectorAll('#reader-more-menu button')]
    .filter((el) => el.getClientRects().length > 0).map((el) => el.textContent.trim()));
  /*
    1080px 下「···」里应该有这些：
      Anki 制卡 / 问 AI / 收起阅读器 / 阅读尺 —— 都是菜单原生项或折叠代理。

    但「卡片导图」不在其中，这是对的：
      它是工具栏常驻按钮，不属于 COLLAPSIBLE_IDS，toolbar-fit 不会折叠它。
      以前它紧跟在 assistant-toggle 后面，而 assistant-toggle 在折叠清单里，
      折叠时连带把它藏了、又生成了代理，所以当时"出现在菜单里"。
      现在问 AI 的入口移到右侧标签条、工具栏按钮只是 display:none 保命，
      卡片导图独立挂在工具栏上常驻 —— 菜单里不该再有第二份。
  */
  for (const label of ['Anki 制卡', '问 AI', '收起阅读器', '阅读尺']) {
    assert.ok(menuLabels.includes(label), `折叠菜单里应能找到「${label}」`);
  }
  const cardmapInMenu = menuLabels.includes('卡片导图');
  const cardmapOnBar = await page.evaluate(() => {
    const btn = document.querySelector('.cardmap-menu-entry');
    return Boolean(btn && btn.getClientRects().length && getComputedStyle(btn).display !== 'none');
  });
  assert.ok(cardmapOnBar && !cardmapInMenu,
    `「卡片导图」应常驻工具栏且不重复出现在菜单里（工具栏可见=${cardmapOnBar}, 菜单里=${cardmapInMenu}）`);
  const menuFont = await page.evaluate(() => getComputedStyle(
    document.querySelector('#reader-more-menu .plugin-menu-entry')).fontSize);
  assert.equal(menuFont, '12px', '收进菜单后字号应回到 12px，不能还是顶栏的 11px');
  await shot('顶栏-1080px-折叠菜单.png', 1080, 200);

  // 3b. Obsidian 深色下同样要保证文字完整可读
  await page.evaluate(() => {
    document.getElementById('reader-more')?.classList.remove('open');
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.setAttribute('data-theme-pref', 'dark');
  });
  await page.waitForTimeout(200);
  await shot('顶栏-1080px-深色.png', 1080);
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light');
    document.documentElement.setAttribute('data-theme-pref', 'light');
  });

  // 4. 更窄时连主栏低频按钮也收进去，代理按钮点击必须等价触发原按钮
  await page.setViewportSize({ width: 640, height: 860 });
  await page.waitForTimeout(200);
  const narrow = await measure(page);
  assert.ok(narrow.collapsed >= 2, '640px 应折叠多个低频按钮');
  await page.evaluate(() => {
    window.__proxyHits = 0;
    const original = document.getElementById('annotation-textbox');
    original.addEventListener('click', () => { window.__proxyHits += 1; });
  });
  const proxyId = await page.evaluate(() => document.querySelector('[data-toolbar-proxy-for]')?.dataset.toolbarProxyFor);
  assert.ok(proxyId, '应生成指向原按钮的代理');
  await page.locator('#reader-more-toggle').click();
  await page.waitForTimeout(400);
  await page.locator(`[data-toolbar-proxy-for="${proxyId}"]`).click();
  const hits = await page.evaluate(() => window.__proxyHits);
  if (proxyId === 'annotation-textbox') {
    assert.equal(hits, 1, '点代理按钮应触发原按钮的 click');
  }

  // 5. 窗口拉回大屏，折叠状态要完全复原，不能留下隐藏按钮或代理
  await page.setViewportSize({ width: 1600, height: 860 });
  await page.waitForTimeout(250);
  const restored = await measure(page);
  assert.equal(restored.isFit, false);
  assert.equal(restored.collapsed, 0);
  assert.equal(restored.proxies, 0);
  assert.ok(restored.menuEntriesVisible.includes('Anki 制卡'));

  assert.deepEqual(pageErrors, [], '页面不应有未捕获异常');
  console.log('通过：10 档视口不重叠/不裁字、宽屏平铺、窄屏折叠菜单可用、代理可点、拉宽复原');
} finally {
  await browser?.close();
  server.close();
}
