// 白板拖拽对齐 e2e：拖近出参考线、落库坐标等于参考线、开关与 Alt 临时关闭、折叠代理同步。
//
// 与 cardmap-board 一样把插件页当顶层页面打开，用同窗 postMessage 桩冒充宿主代理。
// 每张卡初始坐标已知，所以每个场景重新加载页面，避免上一轮落库坐标影响断言。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8996;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
const REVISION = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const GRAPH_ID = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';

function chromePath() {
  const candidates = [process.env.READER_CHROMIUM,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('需要 Chrome 或 Edge 才能跑这条 e2e');
  return found;
}

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  const relative = name.startsWith('/plugins/')
    ? name.slice('/plugins'.length) : (name === '/' ? '/mindmap/index.html' : name);
  const file = path.join(PLUGINS, relative.replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
  });
  res.end(readFileSync(file));
});

function installStub(ids) {
  const { GRAPH_ID, A, B, REVISION } = ids;
  const requests = [];
  let rev = 1;
  const stamp = '2026-01-01T00:00:00';
  const nodes = [
    {
      id: A, graph_id: GRAPH_ID, parent_id: null, order_index: 1024, text: '甲卡片',
      collapsed: 0, color: null, kind: 'CARD', back: '', tags: '',
      x: 100, y: 100, w: 240, h: 80, group_id: null,
      created_at: stamp, updated_at: stamp,
    },
    {
      id: B, graph_id: GRAPH_ID, parent_id: null, order_index: 2048, text: '乙卡片',
      collapsed: 0, color: null, kind: 'CARD', back: '', tags: '',
      x: 500, y: 300, w: 240, h: 80, group_id: null,
      created_at: stamp, updated_at: stamp,
    },
  ];
  const graph = () => ({
    id: GRAPH_ID, title: '卡片导图', scope: 'BOOK', rev, layout_mode: 'CANVAS',
    book_source_revision_id: REVISION, book_title_snapshot: '针灸学',
    chapter_key: null, chapter_title_snapshot: null,
    created_at: stamp, updated_at: stamp,
  });
  const whole = () => ({
    graph: graph(),
    nodes: nodes.map((item) => ({ ...item })), refs: [], edges: [], groups: [],
  });

  window.__requests = requests;
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'lt-plugin-request') return;
    requests.push({ id: data.id, method: data.method, path: data.path, body: data.body });
    let out = {};
    const p = data.path;
    if (data.method === 'GET' && p.startsWith('/api/mindmaps?')) {
      out = { graphs: [{ ...graph(), node_count: nodes.length, ref_count: 0 }] };
    } else if (data.method === 'GET' && p === `/api/mindmaps/${GRAPH_ID}`) {
      out = whole();
    } else if (data.method === 'GET' && p.includes('/annotations')) {
      out = { annotations: [] };
    } else if (data.method === 'POST' && /\/board$/.test(p)) {
      for (const change of data.body.nodes || []) {
        const node = nodes.find((item) => item.id === change.id);
        if (node) Object.assign(node, change);
      }
      rev += 1;
      out = whole();
    } else if (data.method === 'GET' && p.startsWith('/api/anki/cards?')) {
      out = { cards: [], decks: [] };
    }
    window.postMessage({
      type: 'lt-plugin-response', id: data.id, ok: true, status: 200, data: out,
    }, '*');
  });
}

let browser;
try {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({
    executablePath: chromePath(), headless: true, args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  // 每个场景都从「默认开启」起步，避免上一轮关闭写入的 localStorage 影响后续断言。
  await page.addInitScript(() => {
    try { localStorage.removeItem('cardmap-snap-align'); } catch { /* 忽略 */ }
  });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  async function setup() {
    await page.goto(`http://127.0.0.1:${PORT}/plugins/mindmap/index.html?theme=light`,
      { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.getElementById('board-layout-toggle'));
    await page.evaluate(installStub, { GRAPH_ID, A, B, REVISION });
    await page.evaluate((revision) => {
      window.postMessage({
        type: 'lt-plugin-context', theme: 'light', action: null, text: '',
        selection: { revisionId: revision, bookTitle: '针灸学', page: 63, bookId: 'book-1' },
      }, '*');
    }, REVISION);
    await page.waitForFunction((id) => window.__requests.some((item) =>
      item.method === 'GET' && item.path === `/api/mindmaps/${id}`), GRAPH_ID);
    await page.waitForSelector(`.mm-node-body[data-node-id="${A}"]`);
  }

  async function dragA(dx, dy, options = {}) {
    const box = await page.locator(`.mm-node-body[data-node-id="${A}"]`).boundingBox();
    assert.ok(box, '卡片 A 要能定位到');
    const before = await page.evaluate(() => window.__requests.filter((item) =>
      item.method === 'POST' && item.path.endsWith('/board')).length);
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    if (options.alt) await page.keyboard.down('Alt');
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + dx, start.y + dy, { steps: 12 });
    if (options.shot) {
      await page.screenshot({ path: path.join(ROOT, '..', '成品', '界面预览', options.shot) });
    }
    const guides = await page.evaluate(() =>
      [...document.querySelectorAll('#board-guides .mm-guide')].map((line) => ({
        axis: line.getAttribute('x1') === line.getAttribute('x2') ? 'x' : 'y',
        at: Number(line.getAttribute(line.getAttribute('x1') === line.getAttribute('x2')
          ? 'x1' : 'y1')),
      })));
    await page.mouse.up();
    if (options.alt) await page.keyboard.up('Alt');
    await page.waitForFunction((count) => window.__requests.filter((item) =>
      item.method === 'POST' && item.path.endsWith('/board')).length > count, before);
    const writes = await page.evaluate(() => window.__requests.filter((item) =>
      item.method === 'POST' && item.path.endsWith('/board')));
    assert.ok(writes.length, '拖拽必须落库一次');
    return { guides, change: writes[writes.length - 1].body.nodes[0] };
  }

  // 1. 默认开启：右缘距目标 3px 时吸附，参考线画在目标左缘，落库坐标正是吸附后的值。
  await setup();
  assert.equal(await page.locator('#board-snap-toggle').getAttribute('aria-pressed'), 'true',
    '对齐吸附默认开启');
  let result = await dragA(157, 0, { shot: '白板对齐-参考线.png' });
  assert.deepEqual(result.guides, [{ axis: 'x', at: 500 }]);
  assert.equal(result.change.x, 260, '未吸附会是 257，落库必须是吸附后的 260');
  assert.equal(result.change.y, 100);

  // 2. 关闭开关后同样拖拽不再吸附，也不画参考线。
  await setup();
  await page.click('#board-snap-toggle');
  assert.equal(await page.locator('#board-snap-toggle').getAttribute('aria-pressed'), 'false');
  result = await dragA(157, 0);
  assert.deepEqual(result.guides, []);
  assert.equal(result.change.x, 257, '关闭后按原始鼠标位移落库');

  // 3. 开关开启时按住 Alt 临时关闭，松手后恢复。
  await setup();
  result = await dragA(157, 0, { alt: true });
  assert.deepEqual(result.guides, []);
  assert.equal(result.change.x, 257, 'Alt 临时关闭吸附');
  assert.equal(await page.locator('#board-snap-toggle').getAttribute('aria-pressed'), 'true',
    'Alt 只影响当前拖拽，不改开关');

  // 4. 纵向同样吸附：顶边距目标 3px 时给横参考线。
  await setup();
  result = await dragA(0, 197);
  assert.deepEqual(result.guides, [{ axis: 'y', at: 300 }]);
  assert.equal(result.change.y, 300, '未吸附会是 297，落库必须是吸附后的 300');

  // 5. 窄面板把按钮收进「···」后，代理仍显示开关状态，点击代理能切换。
  await page.setViewportSize({ width: 620, height: 760 });
  await page.waitForFunction(() =>
    !!document.querySelector('.mm-more-proxy[data-proxy-for="board-snap-toggle"]'));
  await page.click('#mm-more-toggle');
  await page.waitForFunction(() => document.getElementById('mm-more').classList.contains('open'));
  const proxy = page.locator('.mm-more-proxy[data-proxy-for="board-snap-toggle"]');
  assert.equal(await proxy.getAttribute('aria-pressed'), 'true', '折叠代理要继承开关状态');
  assert.ok((await proxy.getAttribute('class')).includes('is-active'));
  await proxy.click();
  await page.waitForFunction(() =>
    document.getElementById('board-snap-toggle').getAttribute('aria-pressed') === 'false');
  const proxyAfter = page.locator('.mm-more-proxy[data-proxy-for="board-snap-toggle"]');
  assert.equal(await proxyAfter.getAttribute('aria-pressed'), 'false', '代理点击后状态要同步');

  assert.deepEqual(pageErrors, [], `页面脚本报错：${pageErrors.join(' | ')}`);
  console.log('白板对齐 e2e：横向/纵向吸附、参考线、落库坐标、开关/Alt、折叠代理 全部通过');
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
