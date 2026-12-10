// 卡片导图主链路：选区一键成卡 → 卡片正反面/标签 → 批量导出 Anki。
// 插件页本来就只认 postMessage，因此把它当顶层页面打开，用同窗消息桩冒充宿主代理，
// 不需要真实书库、不需要后端、不需要系统「另存为」对话框。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8979;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
const REVISION = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const GRAPH_ID = '11111111-1111-4111-8111-111111111111';
const NODE_ID = '22222222-2222-4222-8222-222222222222';
const CARD_ID = '33333333-3333-4333-8333-333333333333';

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
  res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

// 在插件页里冒充宿主：接下 lt-plugin-request，回 lt-plugin-response。
function installStub() {
  const GRAPH = {
    id: '11111111-1111-4111-8111-111111111111', title: '卡片导图', scope: 'BOOK',
    rev: 1, book_title_snapshot: '针灸学', chapter_title_snapshot: null,
  };
  const NODE = '22222222-2222-4222-8222-222222222222';
  const requests = [];
  let node = null;
  window.__requests = requests;
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'lt-plugin-request') return;
    requests.push({ id: data.id, method: data.method, path: data.path, body: data.body });
    let payload = {};
    const graph = () => ({ ...GRAPH, rev: (node ? 2 : 1) });
    if (data.method === 'GET' && data.path.startsWith('/api/mindmaps?')) {
      payload = { graphs: [GRAPH] };
    } else if (data.method === 'GET' && data.path === `/api/mindmaps/${GRAPH.id}`) {
      payload = { graph: graph(), nodes: node ? [node] : [], refs: [] };
    } else if (data.method === 'GET' && data.path.includes('/annotations')) {
      payload = { annotations: [] };
    } else if (data.method === 'POST' && /\/nodes$/.test(data.path)) {
      node = {
        id: NODE, parent_id: data.body.parent_id ?? null, order_index: 1024,
        text: data.body.text || '', collapsed: 0, color: null,
        kind: data.body.kind || 'NODE', back: data.body.back || '',
        tags: data.body.tags || '', created_at: '2026-01-01T00:00:00',
      };
      payload = { graph: { ...GRAPH, rev: 2 }, node_id: NODE, nodes: [node], refs: [] };
    } else if (data.method === 'PATCH' && /\/nodes\//.test(data.path)) {
      node = { ...node, ...data.body };
      payload = { graph: { ...GRAPH, rev: 3 }, nodes: [node], refs: [] };
    } else if (data.method === 'GET' && data.path.startsWith('/api/anki/cards?')) {
      payload = { cards: [], decks: [] };
    } else if (data.method === 'POST' && data.path === '/api/anki/cards') {
      payload = { card: { id: '33333333-3333-4333-8333-333333333333' } };
    } else if (data.method === 'POST' && data.path === '/api/anki/export') {
      payload = { saved: true, path: 'C:\\cardmap.apkg' };
    }
    window.postMessage({ type: 'lt-plugin-response', id: data.id, ok: true, status: 200, data: payload }, '*');
  });
}

let browser;
try {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${PORT}/plugins/mindmap/index.html?theme=light`,
    { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!document.getElementById('card-anki-export'));
  await page.evaluate(installStub);

  // 宿主先给书上下文，再推一段选区（真机里顺序可能反过来，插件有排队逻辑）
  await page.evaluate((revision) => {
    window.postMessage({
      type: 'lt-plugin-context', theme: 'light', action: null, text: '',
      selection: { revisionId: revision, bookTitle: '针灸学', page: 63, bookId: 'book-1' },
    }, '*');
  }, REVISION);
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.path.startsWith('/api/mindmaps?')));

  await page.evaluate(() => {
    window.postMessage({
      type: 'lt-cardmap-add',
      annotation: { id: '44444444-4444-4444-8444-444444444444' },
      quote: '足三里，膝下三寸', page: 63, bookTitle: '针灸学',
      revisionId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
    }, '*');
  });
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'POST' && item.path.endsWith('/nodes')));

  const created = await page.evaluate(() => window.__requests.find((item) =>
    item.method === 'POST' && item.path.endsWith('/nodes')));
  assert.equal(created.body.kind, 'CARD', '一键成卡建的是 CARD 节点');
  assert.equal(created.body.parent_id, null, '卡片摊在根层，不串成链');
  assert.ok(created.body.text.startsWith('> 足三里'), '正面是原文摘录');
  assert.ok(created.body.text.includes('@{'), '保留批注弱引用，点一下能回原文');
  assert.ok(created.body.text.includes('出处：针灸学 · 第 64 页'), '带上书名与页码');

  await page.waitForSelector('.mm-node-body.is-card');
  const card = await page.evaluate(() => ({
    source: document.querySelector('.mm-card-source')?.textContent || '',
    flip: document.querySelector('.mm-card-flip')?.textContent || '',
    jump: Boolean([...document.querySelectorAll('.mm-card-jump')]
      .some((item) => item.textContent.includes('回原文'))),
  }));
  assert.match(card.source, /第 64 页/, '卡片上有出处条');
  assert.equal(card.jump, true, '出处条带「回原文」按钮');
  assert.equal(card.flip, '背面', '卡片可翻到背面');

  // 选中卡片 → 写背面 → 防抖 PATCH
  await page.locator('.mm-node-body.is-card').click();
  await page.waitForSelector('.mm-card-input');
  await page.locator('textarea.mm-card-input').fill('胃之下合穴，调理脾胃');
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'PATCH' && item.body?.back === '胃之下合穴，调理脾胃'));
  const patched = await page.evaluate(() => window.__requests.find((item) =>
    item.method === 'PATCH' && item.body?.back));
  assert.equal(patched.path, `/api/mindmaps/${GRAPH_ID}/nodes/${NODE_ID}`);

  // 翻面：正面/背面切换按钮
  await page.locator('.mm-card-flip').click();
  assert.equal(await page.locator('.mm-card-flip').textContent(), '正面');
  await page.locator('.mm-card-flip').click();

  // 批量导出 Anki
  await page.locator('#card-anki-export').click();
  await page.waitForFunction(() => document.getElementById('anki-export-dialog')?.open);
  await page.locator('#anki-deck-name').fill('针灸学::卡片导图');
  await page.locator('#anki-export-submit').click();
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.path === '/api/anki/export'));
  const ankiPost = await page.evaluate(() => window.__requests.find((item) =>
    item.method === 'POST' && item.path === '/api/anki/cards'));
  const ankiExport = await page.evaluate(() => window.__requests.find((item) =>
    item.path === '/api/anki/export'));
  assert.equal(ankiPost.body.deck_name, '针灸学::卡片导图');
  assert.equal(ankiPost.body.book_source_revision_id, REVISION);
  assert.match(ankiPost.body.text, /\{\{c1::胃之下合穴，调理脾胃::我的理解\}\}/,
    '背面做成合法填空，正面是原文');
  assert.match(ankiPost.body.extra, /cardmap:22222222-2222-4222-8222-222222222222/,
    'extra 带幂等标记，重复导出不会越导越多');
  assert.deepEqual(ankiExport.body.card_ids, [CARD_ID]);

  assert.deepEqual(pageErrors, [], '插件页不应有脚本错误');
  console.log('卡片导图主链路（成卡 / 正反面 / Anki 导出）e2e：全部通过');
} finally {
  if (browser) await browser.close();
  server.close();
}
