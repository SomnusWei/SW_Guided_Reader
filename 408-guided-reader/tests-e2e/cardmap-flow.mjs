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
  // 第二张图：验下拉列表里每行都有独立删除入口（2026-12-11）
  const GRAPH2 = {
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: '章节总结', scope: 'CHAPTER',
    rev: 1, book_title_snapshot: '针灸学', chapter_title_snapshot: '第三章 经络',
  };
  let graphs = [GRAPH, GRAPH2];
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
      payload = { graphs: graphs.filter((item) => !item.deleted) };
    } else if (data.method === 'DELETE' && /^\/api\/mindmaps\/[^/?]+(\?|$)/.test(data.path)
        && !/\/(nodes|edges|groups)\//.test(data.path)) {
      const targetId = data.path.split('?')[0].split('/').pop();
      const target = graphs.find((item) => item.id === targetId);
      if (target) target.deleted = true;
      payload = {};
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

  /*
    ---- 导图切换下拉 + 每行删除（2026-12-11 用户要求）----

    原来是原生 <select>，option 里塞不了按钮，没法在图名旁边放删除；
    用户要"在下拉列表里加垃圾桶"。现在换成自定义下拉：
    每行左侧切图、右侧垃圾桶，删除前确认。
  */
  await page.evaluate(() => document.getElementById('graph-picker-toggle').click());
  await page.waitForTimeout(300);

  const picker = await page.evaluate(() => {
    const menu = document.getElementById('graph-picker-menu');
    const rows = [...menu.querySelectorAll('.mm-graph-row')];
    return {
      open: !menu.hidden,
      label: document.getElementById('graph-picker-label').textContent.trim(),
      rows: rows.map((row) => ({
        text: row.querySelector('.mm-graph-pick')?.textContent.trim() || '',
        current: row.classList.contains('is-current'),
        trash: Boolean(row.querySelector('.mm-graph-del')),
        trashLabel: row.querySelector('.mm-graph-del')?.getAttribute('aria-label') || '',
      })),
    };
  });
  assert.equal(picker.open, true, '点按钮应展开导图下拉');
  assert.equal(picker.rows.length, 2, `下拉应有 2 张图，实际 ${picker.rows.length}`);
  assert.ok(picker.label.includes('卡片导图'), `按钮上应显示当前图名，实际「${picker.label}」`);
  for (const row of picker.rows) {
    assert.ok(row.trash, `「${row.text}」这一行没有删除按钮`);
    assert.match(row.trashLabel, /删除/, `「${row.text}」的删除按钮缺少无障碍名称`);
  }
  assert.equal(picker.rows.filter((row) => row.current).length, 1, '应只有一行标为当前图');
  console.log(`  导图下拉: ${picker.rows.length} 行，每行都有删除入口 → 通过`);

  // 取消删除：行数不变
  await page.evaluate(() => {
    window.__confirms = [];
    window.confirm = (message) => { window.__confirms.push(message); return false; };
  });
  await page.evaluate(() => {
    document.querySelector('.mm-graph-row:not(.is-current) .mm-graph-del').click();
  });
  await page.waitForTimeout(400);
  const afterCancel = await page.evaluate(() => ({
    confirms: window.__confirms,
    rows: document.querySelectorAll('.mm-graph-row').length,
  }));
  assert.equal(afterCancel.confirms.length, 1, '点垃圾桶应先弹确认');
  assert.match(afterCancel.confirms[0], /删除「章节总结」/, `确认文案不对：${afterCancel.confirms[0]}`);
  assert.equal(afterCancel.rows, 2, '取消后列表行数不变');

  // 确认删除：真删，列表少一行
  await page.evaluate(() => { window.confirm = () => true; });
  await page.evaluate(() => {
    document.querySelector('.mm-graph-row:not(.is-current) .mm-graph-del').click();
  });
  await page.waitForTimeout(1200);
  const afterDelete = await page.evaluate(() => ({
    rows: document.querySelectorAll('.mm-graph-row').length,
    deleted: window.__requests.filter((item) =>
      item.method === 'DELETE' && !/\/(nodes|edges|groups)\//.test(item.path)).length,
  }));
  assert.equal(afterDelete.rows, 1, `确认删除后应只剩 1 张图，实际 ${afterDelete.rows}`);
  assert.ok(afterDelete.deleted >= 1, '应发出删除导图的 DELETE 请求');
  console.log('  导图删除: 先确认 / 取消不删 / 确认后从列表移除 → 通过');

  assert.deepEqual(pageErrors, [], '插件页不应有脚本错误');
  console.log('卡片导图主链路（成卡 / 正反面 / Anki 导出 / 导图删除）e2e：全部通过');
} finally {
  if (browser) await browser.close();
  server.close();
}
