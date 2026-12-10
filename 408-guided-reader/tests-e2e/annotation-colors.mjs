// 深色模式下 PDF 纸面与批注本色的浏览器回归。
// 自带静态 server + API 桩，不需要真实书库：npm run test:e2e:annotation-colors
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 8997;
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
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  if (name.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ plugins: [], roots: {}, actions: [] }));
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

// 在页面里造一块 PDF 纸面 + 一条黄高亮 + 一张黄便签，读取真实计算样式。
const probe = (page) => page.evaluate(() => {
  const holder = document.createElement('div');
  holder.id = 'annotation-color-probe';
  holder.innerHTML = `
    <div class="page"><canvas id="probe-canvas" width="20" height="20"></canvas></div>
    <div class="annotation-quad" id="probe-highlight" style="position:static;width:40px;height:8px"></div>
    <div class="annotation-box annotation-sticky" id="probe-sticky" style="position:static;width:40px;height:20px"></div>
    <button class="annotation-note-marker" id="probe-marker" style="position:static"></button>`;
  document.body.append(holder);
  const read = (id, prop) => getComputedStyle(document.getElementById(id))[prop];
  const out = {
    theme: document.documentElement.dataset.theme || '',
    canvasFilter: read('probe-canvas', 'filter'),
    canvasBg: read('probe-canvas', 'backgroundColor'),
    highlightBg: read('probe-highlight', 'backgroundColor'),
    stickyBg: read('probe-sticky', 'backgroundColor'),
    markerBg: read('probe-marker', 'backgroundColor'),
    yellowToken: getComputedStyle(document.documentElement).getPropertyValue('--t-ffff00').trim(),
    stickyToken: getComputedStyle(document.documentElement).getPropertyValue('--t-fff9e2').trim(),
  };
  holder.remove();
  return out;
});

// 只认黄色系：R/G 接近且明显高于 B；蓝紫则是 B 明显高于 R/G。
// color-mix() 在 Chromium 里回吐 color(srgb 1 1 0 / .9)，0-1 与 0-255 都要认。
const isYellow = (color) => {
  let [r, g, b] = (color.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
  if (color.startsWith('color(')) { r *= 255; g *= 255; b *= 255; }
  // 亮色纯黄 #ffff00 / 淡黄便签 #fff9e2；深色暗黄 #eaea15 / #332a05。
  // 蓝紫令牌的 B >= R，黄色令牌 B 明显低于 R。
  return r >= 30 && g >= 20 && b < r * 0.95 && g >= b;
};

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

  // 1. 亮色：黄高亮 / 黄便签保持原色
  const light = await probe(page);
  assert.ok(light.yellowToken.startsWith('#'), `亮色黄高亮令牌无效：${light.yellowToken}`);
  assert.equal(light.yellowToken.toLowerCase(), '#ffff00', '亮色黄高亮必须是纯黄');
  assert.ok(isYellow(light.highlightBg), `亮色高亮应是黄色，实际 ${light.highlightBg}`);
  assert.ok(isYellow(light.stickyBg), `亮色便签应是黄色，实际 ${light.stickyBg}`);
  console.log('  亮色：高亮', light.highlightBg, '| 便签', light.stickyBg);

  // 2. 深色：PDF 不压暗、不反色；高亮 / 便签仍是黄色
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(120);
  const dark = await probe(page);
  assert.equal(dark.canvasFilter, 'none', `深色 PDF 画布不应有 brightness/sepia 滤镜，实际 ${dark.canvasFilter}`);
  assert.equal(dark.canvasBg, 'rgb(255, 255, 255)', '深色 PDF 纸面仍应是白纸');
  assert.equal(dark.yellowToken.toLowerCase(), '#eaea15', '深色黄高亮应保留 theme.css 的黄');
  assert.ok(isYellow(dark.highlightBg), `深色高亮应仍是黄色，实际 ${dark.highlightBg}`);
  assert.ok(isYellow(dark.stickyBg), `深色便签应仍是黄色，实际 ${dark.stickyBg}`);
  assert.ok(!dark.markerBg.includes('25, 118, 210'), '便签图标不应被吸附到站点蓝');
  console.log('  深色：画布', dark.canvasBg, dark.canvasFilter, '| 高亮', dark.highlightBg, '| 便签', dark.stickyBg);

  // 3. 柔和纸色也不能叠 sepia
  await page.evaluate(() => { document.getElementById('reader')?.classList.add('soft-paper'); });
  await page.waitForTimeout(80);
  const soft = await probe(page);
  assert.equal(soft.canvasFilter, 'none', `柔和纸色下 PDF 也不应有滤镜，实际 ${soft.canvasFilter}`);

  assert.deepEqual(pageErrors, [], '页面不应有未捕获异常');
  console.log('annotation-colors e2e：全部通过');
} finally {
  await browser?.close();
  server.close();
}
