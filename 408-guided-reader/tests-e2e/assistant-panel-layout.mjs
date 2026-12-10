// 问 AI 面板回归：停靠左/右 + 悬浮置顶，以及「只列已配置 Key 的模型 + 余额」。
// 不需要真实书库：本地起一个只服务 static 的 HTTP 服务，API 用桩数据。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const STATIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/reader_service/static');
const PORT = 8977;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
const STATUS = {
  active_provider: 'deepseek', configured: true,
  providers: [
    { provider: 'deepseek', display_name: 'DeepSeek', model: 'deepseek-chat', configured: true,
      configuration_valid: true, credential_available: true },
    { provider: 'qwen', display_name: '通义千问', model: 'qwen-plus', configured: false,
      configuration_valid: true, credential_available: false },
  ],
};
const BALANCES = {
  deepseek: { provider: 'deepseek', supported: true, ok: true, text: '¥12.34',
    amount: 12.34, currency: 'CNY', error: null, checked_at: 1765100000 },
};
// 本测试只量布局，不渲染 PDF/公式；给模块图补最小 ESM 桩。
const VENDOR_STUBS = {
  '/vendor/pdf.mjs': 'export const GlobalWorkerOptions = {}; export function getDocument(){ return {promise: Promise.reject(new Error("stub"))}; }',
  '/vendor/marked.esm.js': 'export class Renderer {}; export class Marked {}; export const marked = {Renderer, setOptions(){}, parse(s){return s;}};',
  '/vendor/purify.es.mjs': 'export default function(){ return {sanitize: s => s, addHook(){}}; };',
  '/vendor/katex.mjs': 'export default {renderToString: () => ""};',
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
  if (name === '/api/assistant/status') return json(STATUS);
  if (name === '/api/assistant/balances') return json({ balances: BALANCES });
  if (name === '/api/providers') return json({ providers: [
    { name: 'deepseek', display_name: 'DeepSeek', configured: true, balance_supported: true },
    { name: 'qwen', display_name: '通义千问', configured: false, balance_supported: false },
  ] });
  if (name.startsWith('/api/')) return json({});
  const file = path.join(STATIC, (name === '/' ? '/index.html' : name).replace(/^\//, ''));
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
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!document.getElementById('settings-dialog'), { timeout: 15000 });
  await page.evaluate(() => {
    // 首启引导是 modal，会吞掉浮层的 pointerdown；布局回归里直接关掉。
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  });
  await page.evaluate(() => {
    for (const section of document.querySelectorAll('body > section, body > main')) {
      if (section.id !== 'reader') section.style.setProperty('display', 'none', 'important');
    }
    const reader = document.getElementById('reader');
    reader.hidden = false;
    reader.style.display = 'grid';
    document.getElementById('assistant-toggle').hidden = false;
  });

  await page.evaluate(() => document.getElementById('assistant-toggle').click());
  const dockRight = await page.evaluate(() => ({
    cls: document.getElementById('reader').className,
    panelRight: document.getElementById('assistant-panel').getBoundingClientRect().right,
    viewerRight: document.getElementById('viewer').getBoundingClientRect().right,
  }));
  assert.match(dockRight.cls, /assistant-dock-open/, '默认：固定在右侧');
  assert.ok(dockRight.panelRight <= 1445 && dockRight.viewerRight < 1440, '阅读区让出右侧一列');

  // 触发一次状态刷新（真机在打开书/保存密钥时都会刷新）
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('assistant-keys-changed')));
  await page.waitForFunction(() => document.getElementById('assistant-model').options.length === 1);
  const model = await page.evaluate(() => ({
    values: [...document.getElementById('assistant-model').options].map((option) => option.value),
    balance: document.getElementById('assistant-balance').textContent,
    hidden: document.getElementById('assistant-balance').hidden,
  }));
  assert.deepEqual(model.values, ['deepseek'], '没配 Key 的 qwen 不出现在模型列表');
  assert.equal(model.hidden, false, '余额前缀可见');
  assert.equal(model.balance, '（余额：¥12.34）', '显示该模型的账户余额');

  await page.evaluate(() => document.getElementById('reader-settings').click());
  await page.locator('input[name="assistant-panel-mode"][value="dock-left"]').check();
  const dockLeft = await page.evaluate(() => ({
    cls: document.getElementById('reader').className,
    panelLeft: document.getElementById('assistant-panel').getBoundingClientRect().left,
    viewerLeft: document.getElementById('viewer').getBoundingClientRect().left,
  }));
  assert.match(dockLeft.cls, /assistant-dock-left/, '设置可切到固定在左侧');
  assert.ok(dockLeft.panelLeft <= 2 && dockLeft.viewerLeft > dockLeft.panelLeft, '面板贴左、阅读区在右');

  await page.locator('input[name="assistant-panel-mode"][value="float"]').check();
  const float = await page.evaluate(() => {
    const panel = document.getElementById('assistant-panel');
    const rect = panel.getBoundingClientRect();
    return {
      cls: document.getElementById('reader').className,
      position: getComputedStyle(panel).position,
      width: rect.width, height: rect.height, left: rect.left, top: rect.top,
      pin: getComputedStyle(document.getElementById('assistant-panel-pin')).display,
      handle: getComputedStyle(document.querySelector('.rz-se.assistant-float-rz')).display,
    };
  });
  assert.match(float.cls, /assistant-float-mode/, '设置可切到悬浮窗口');
  assert.doesNotMatch(float.cls, /assistant-dock-open/, '悬浮不占用停靠列');
  assert.equal(float.position, 'fixed', '浮层为固定定位');
  assert.ok(float.width > 300 && float.height > 250 && float.left >= 0, '浮层有可拖动缩放的默认几何');
  assert.notEqual(float.pin, 'none', '置顶按钮可见');
  assert.notEqual(float.handle, 'none', '缩放手柄可见');

  await page.evaluate(() => document.getElementById('settings-dialog').close());
  await page.waitForTimeout(150); // modal 关闭后等一帧，避免顶层遮罩仍吞掉 pointerdown
  const head = await page.locator('#assistant-drag-head').boundingBox();
  const x = Math.round(head.x + 90);
  const y = Math.round(head.y + head.height / 2);
  const before = await page.evaluate(() => {
    const rect = document.getElementById('assistant-panel').getBoundingClientRect();
    return { left: Math.round(rect.left), top: Math.round(rect.top) };
  });
  const dragTarget = await page.evaluate(({x, y}) => ({
    tag: document.elementFromPoint(x, y)?.tagName,
    bound: document.getElementById('assistant-drag-head').dataset.floatDragBound,
  }), { x, y });
  assert.equal(dragTarget.bound, '1', '悬浮拖动已绑定到标题栏');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 60, y + 50, { steps: 6 });
  await page.mouse.up();
  const dragged = await page.evaluate(() => {
    const rect = document.getElementById('assistant-panel').getBoundingClientRect();
    return {
      left: Math.round(rect.left), top: Math.round(rect.top),
      stored: JSON.parse(localStorage.getItem('assistant-panel-layout') || 'null'),
    };
  });
  assert.equal(dragged.left, before.left - 60, '标题栏可左右拖动');
  assert.equal(dragged.top, before.top + 50, '标题栏可上下拖动');
  assert.equal(dragged.stored.geometry.left, dragged.left, '位置写入本机偏好');

  await page.locator('#assistant-panel-pin').click();
  const pinned = await page.evaluate(() => ({
    cls: document.getElementById('assistant-panel').className,
    stored: JSON.parse(localStorage.getItem('assistant-panel-layout') || 'null'),
  }));
  assert.match(pinned.cls, /pinned/, '📌 可置顶');
  assert.equal(pinned.stored.pinned, true, '置顶状态被记住');

  const beforeWidth = await page.evaluate(() => Math.round(document.getElementById('assistant-panel').getBoundingClientRect().width));
  const se = await page.locator('.rz-se.assistant-float-rz').boundingBox();
  await page.mouse.move(se.x + se.width / 2, se.y + se.height / 2);
  await page.mouse.down();
  await page.mouse.move(se.x + se.width / 2 + 80, se.y + se.height / 2 + 40, { steps: 5 });
  await page.mouse.up();
  const afterWidth = await page.evaluate(() => Math.round(document.getElementById('assistant-panel').getBoundingClientRect().width));
  assert.ok(afterWidth >= beforeWidth + 70, '拖右下角可调整浮层宽度');

  await page.evaluate(() => document.getElementById('reader-settings').click());
  await page.locator('input[name="assistant-panel-mode"][value="dock-right"]').check();
  const restored = await page.evaluate(() => {
    const panel = document.getElementById('assistant-panel');
    return {
      cls: document.getElementById('reader').className,
      inline: ['left', 'top', 'width', 'height'].filter((key) => panel.style[key]),
    };
  });
  assert.match(restored.cls, /assistant-dock-open/, '可切回右侧停靠');
  assert.equal(restored.inline.length, 0, '回到停靠时清掉浮层内联几何');

  await page.setViewportSize({ width: 900, height: 700 });
  await page.locator('input[name="assistant-panel-mode"][value="dock-left"]').check();
  const narrow = await page.evaluate(() => {
    const rect = document.getElementById('assistant-panel').getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  assert.ok(narrow.left >= -1 && narrow.left < 10 && narrow.right <= 900, '窄屏左侧停靠仍完整可见');

  assert.deepEqual(pageErrors, [], '页面不应有脚本错误');
  console.log('问 AI 面板布局 / 模型余额 e2e：全部通过');
} finally {
  if (browser) await browser.close();
  server.close();
}
