// 卡片导图四项新能力 e2e：选中成组、整体移动、[[双向链接]]/图片、白板导出 PNG。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8997;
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
  /*
    引用数据（2026-12-11）：验"详情栏里 @ 引用收成小徽章 + 关联批注默认折叠"。
    桩里给第一张卡挂一条带长原文的批注引用。
    注意必须定义在 nodes 之前 —— nodes 初始化时就要用到这两个常量。
  */
  const ANNOTATION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const LONG_QUOTE = '所致也。长期忧思不解，心气郁结，阴血暗耗，不能养心而心悸，或化火生痰，痰火扰心，心神失宁而心悸。';
  const nodes = [A, B].map((id, index) => ({
    id, graph_id: GRAPH_ID, parent_id: null, order_index: index ? 2048 : 1024,
    text: index ? '乙卡片' : '甲卡片', collapsed: 0, color: null,
    kind: 'CARD', back: '', tags: '', x: index ? 500 : 100, y: 100,
    // 第一张卡正文里带一个 @ 引用，用来验徽章渲染
    ...(index === 0 ? { text: `原文摘录\n\n@{${ANNOTATION_ID}|${LONG_QUOTE}}` } : {}),
    w: 240, h: 80, group_id: null, created_at: stamp, updated_at: stamp,
  }));
  const groups = [];
  const graph = () => ({
    id: GRAPH_ID, title: '卡片导图', scope: 'BOOK', rev, layout_mode: 'CANVAS',
    book_source_revision_id: REVISION, book_title_snapshot: '针灸学',
    chapter_key: null, chapter_title_snapshot: null,
    created_at: stamp, updated_at: stamp,
  });
  const refs = [{ node_id: A, annotation_id: ANNOTATION_ID, quote_snapshot: LONG_QUOTE, page_index: 118, anchor_state: 'OK' }];
  const whole = () => ({
    graph: graph(), nodes: nodes.map((item) => ({ ...item })), refs: refs.map((item) => ({ ...item })),
    edges: [], groups: groups.map((item) => ({ ...item })),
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
      for (const change of data.body.groups || []) {
        const found = groups.find((item) => item.id === change.id);
        if (found) Object.assign(found, change);
        else groups.push({ ...change });
      }
      rev += 1;
      out = whole();
    } else if (data.method === 'POST' && /\/images$/.test(p)) {
      out = { url: '/api/mindmaps/images/e2e.png' };
    } else if (data.method === 'POST' && /\/export-image$/.test(p)) {
      out = { saved: true, path: 'D:\\导出\\白板.png' };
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
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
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

  const boardWrites = async () => page.evaluate(() => window.__requests.filter((item) =>
    item.method === 'POST' && item.path.endsWith('/board')));

  // 1. 框选两张已有卡片 → 点「＋ 分组」按并集包围盒成组。
  const stage = await page.locator('#stage').boundingBox();
  await page.mouse.move(stage.x + 20, stage.y + 20);
  await page.mouse.down();
  await page.mouse.move(stage.x + 860, stage.y + 240, { steps: 10 });
  await page.mouse.up();
  const selected = await page.evaluate(() => document.querySelectorAll('.mm-node.is-selected').length);
  assert.equal(selected, 2, '框选应选中两张卡片');
  await page.click('#board-add-group');
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'POST' && item.path.endsWith('/board')
    && item.body.groups?.length === 1));
  const made = (await boardWrites()).at(-1);
  assert.equal(made.body.nodes.length, 2, '成组要把两张卡一起写进去');
  const groupId = made.body.nodes[0].group_id;
  assert.ok(groupId && made.body.nodes.every((node) => node.group_id === groupId));
  assert.deepEqual(
    [made.body.groups[0].x, made.body.groups[0].y,
      made.body.groups[0].w, made.body.groups[0].h],
    [76, 76, 688, 128], '分组框按并集 + 24px 内边距生成');
  await page.waitForFunction(() => document.querySelectorAll('.mm-board-group').length === 1);

  // 2. 拖分组框：成员卡片与分组同位移，连线端点跟着走。
  const before = await boardWrites();
  const frame = await page.locator('.mm-board-group rect:not(.mm-group-resize)').boundingBox();
  await page.mouse.move(frame.x + frame.width / 2, frame.y + 8);
  await page.mouse.down();
  await page.mouse.move(frame.x + frame.width / 2 + 40, frame.y + 8 + 30, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction((count) => window.__requests.filter((item) =>
    item.method === 'POST' && item.path.endsWith('/board')).length > count, before.length);
  const moved = (await boardWrites()).at(-1);
  assert.equal(moved.body.nodes.length, 2, '整组移动要一起写两张卡');
  assert.ok(moved.body.nodes.every((node) => node.x === 140 || node.x === 540));
  assert.ok(moved.body.nodes.every((node) => node.y === 130));
  assert.equal(moved.body.groups[0].x, 116);
  assert.equal(moved.body.groups[0].y, 106);

  // 3. 单卡拖动保持归属，不因中心点变化被悄悄移出组。
  const beforeSingle = (await boardWrites()).length;
  const boxA = await page.locator(`.mm-node-body[data-node-id="${A}"]`).boundingBox();
  await page.mouse.move(boxA.x + boxA.width / 2, boxA.y + boxA.height / 2);
  await page.mouse.down();
  await page.mouse.move(boxA.x + boxA.width / 2 + 20, boxA.y + boxA.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction((count) => window.__requests.filter((item) =>
    item.method === 'POST' && item.path.endsWith('/board')).length > count,
  beforeSingle);
  const single = (await boardWrites()).at(-1);
  assert.equal(single.body.nodes[0].group_id, groupId, '单卡拖动不能脱离分组');

  // 4. [[标题]] 预览可点击跳转；图片按钮上传后写入 Markdown。
  await page.locator(`.mm-node-body[data-node-id="${A}"]`).dblclick();
  await page.waitForSelector('.mm-editor');
  await page.evaluate((text) => {
    const editor = document.querySelector('.mm-editor');
    editor.value = text;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }, '[[乙卡片]] 测试');
  await page.waitForSelector('.mm-edit-preview .mm-wiki', { timeout: 3000 });
  await page.locator('.mm-edit-tools input[type="file"]').setInputFiles({
    name: 'x.png', mimeType: 'image/png',
    buffer: Buffer.from('89504e470d0a1a0a', 'hex'),
  });
  await page.waitForFunction(() => window.__requests.some((item) => /\/images$/.test(item.path)));
  assert.match(await page.locator('.mm-editor').inputValue(), /!\[\]\(\/api\/mindmaps\/images\//);
  // 点预览里的链接会让编辑器失焦并提交，这是预期行为，放在最后验证。
  await page.locator('.mm-edit-preview .mm-wiki').click();
  await page.waitForFunction((id) => document
    .querySelector(`.mm-node[data-node-id="${id}"]`)?.classList.contains('is-selected'), B);

  // 5. 导出图片按钮走后端保存接口。
  // Chromium 下 blob: URL 加载含 foreignObject 的 SVG 会污染画布，必须走 data: URL，
  // 这里钉住回归：导出期间不允许再创建 svg blob。
  assert.equal(await page.locator('#board-image-export').isVisible(), true);
  await page.evaluate(() => {
    window.__svgBlobs = 0;
    const orig = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      if (String(blob.type).includes('svg')) window.__svgBlobs += 1;
      return orig.call(this, blob);
    };
  });
  await page.click('#board-image-export');
  await page.waitForFunction(() => window.__requests.some((item) =>
    /\/export-image$/.test(item.path)), null, { timeout: 8000 });
  const exported = await page.evaluate(() => window.__requests.find((item) =>
    /\/export-image$/.test(item.path)));
  assert.match(String(exported.body.data), /^data:image\/png;base64,/);
  assert.equal(await page.evaluate(() => window.__svgBlobs), 0,
    'SVG 必须用 data: URL 加载，blob: 会因 foreignObject 污染画布');

  /*
    ---- 详情栏：@ 引用收成小徽章 + 关联批注默认折叠（2026-12-11 用户要求）----

    原来引用徽章直接把 200 字原文铺出来，关联批注也整段铺，
    同一段原文在详情里出现三四遍。现在：
      · 徽章只显示「引用 · 前12字…」，完整原文进 title
      · 关联批注只显示一行摘要，点开才展开原文
  */
  await page.evaluate((id) => {
    const node = document.querySelector(`g.mm-node[data-node-id="${id}"]`);
    if (!node) return;
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
  }, A);
  await page.waitForTimeout(900);

  const detail = await page.evaluate(() => {
    const el = document.getElementById('detail');
    if (!el || el.hidden) return null;
    const chip = el.querySelector('.mm-ref');
    const item = el.querySelector('.mm-ref-item');
    const summary = item?.querySelector('.mm-ref-summary');
    const quote = item?.querySelector('.mm-ref-quote');
    return {
      chipText: chip?.textContent.trim() || '',
      chipTitle: chip?.title || '',
      chipRawInBody: /@\{[0-9a-f-]{36}\|/.test(el.querySelector('.mm-detail-body')?.textContent || ''),
      hasItem: Boolean(item),
      summaryText: summary?.textContent.trim() || '',
      quoteHidden: quote?.hidden,
      quoteLength: (quote?.textContent || '').trim().length,
      caret: item?.querySelector('.mm-ref-caret')?.textContent,
    };
  });
  assert.ok(detail, '选中卡片后详情栏没打开');
  assert.ok(detail.chipText.startsWith('引用'), `徽章文字应以「引用」开头，实际「${detail.chipText}」`);
  assert.ok(detail.chipText.length <= 20,
    `徽章应显示短标签，实际 ${detail.chipText.length} 字：「${detail.chipText}」`);
  assert.ok(!detail.chipText.includes('心气郁结'), '徽章里不该出现整段原文');
  assert.ok(detail.chipTitle.includes('跳到这条批注'), '徽章 title 应说明用途');
  assert.equal(detail.chipRawInBody, false, '正文里不该残留裸 @{uuid|...} 标记');
  assert.ok(detail.hasItem, '关联批注没有渲染');
  assert.equal(detail.quoteHidden, true, '关联批注原文应默认折叠');
  assert.ok(detail.quoteLength > 20, '折叠的原文应该存在（只是 hidden）');
  assert.ok(detail.summaryText.length <= 60,
    `关联批注摘要应简短，实际 ${detail.summaryText.length} 字`);
  assert.equal(detail.caret, '▸', '折叠时箭头应朝右');
  console.log(`  引用徽章: 「${detail.chipText}」，原文 ${detail.quoteLength} 字已折叠 → 通过`);

  await page.evaluate(() => document.querySelector('.mm-ref-head')?.click());
  await page.waitForTimeout(400);
  const opened = await page.evaluate(() => {
    const item = document.querySelector('.mm-ref-item');
    return {
      quoteHidden: item?.querySelector('.mm-ref-quote')?.hidden,
      caret: item?.querySelector('.mm-ref-caret')?.textContent,
      expanded: item?.querySelector('.mm-ref-head')?.getAttribute('aria-expanded'),
    };
  });
  assert.equal(opened.quoteHidden, false, '点开后原文应展开');
  assert.equal(opened.caret, '▾', '展开后箭头应朝下');
  assert.equal(opened.expanded, 'true', '展开后 aria-expanded 应为 true');
  console.log('  关联批注: 默认折叠 / 点开显示原文 → 通过');

  assert.deepEqual(pageErrors, [], `页面脚本报错：${pageErrors.join(' | ')}`);
  console.log('卡片导图新功能 e2e：成组/整组移动/链接/图片/导出 全部通过');
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
