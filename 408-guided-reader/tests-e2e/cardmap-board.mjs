// 白板画布主链路：点阵/四边连接点 → 拖卡片自由定位 → 拖出连线 → 撤销回到原位。
//
// 与 cardmap-flow 一样把插件页当顶层页面打开，用同窗 postMessage 桩冒充宿主代理，
// 桩里维护一份真实形状的整图（nodes / edges / groups / layout_mode），
// 这样每次 write() 回来的 applyGraph 都跟真后端一致。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8981;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
const REVISION = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const GRAPH_ID = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';
const EDGE = '44444444-4444-4444-8444-444444444444';
const GROUP = '55555555-5555-4555-8555-555555555555';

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
  // page.evaluate 会把函数序列化到页面执行，拿不到 Node 侧的常量，只能显式传进来。
  const { GRAPH_ID, A, B, REVISION } = ids;
  const requests = [];
  let rev = 1;
  let layoutMode = 'CANVAS';
  const stamp = '2026-01-01T00:00:00';
  const nodes = [
    {
      id: '22222222-2222-4222-8222-222222222222', graph_id: GRAPH_ID,
      parent_id: null, order_index: 1024, text: '甲卡片', collapsed: 0, color: null,
      kind: 'CARD', back: '', tags: '', x: 100, y: 100, w: 240, h: 80,
      group_id: null, created_at: stamp, updated_at: stamp,
    },
    {
      id: '33333333-3333-4333-8333-333333333333', graph_id: GRAPH_ID,
      parent_id: null, order_index: 2048, text: '乙卡片', collapsed: 0, color: null,
      kind: 'CARD', back: '', tags: '', x: 500, y: 100, w: 240, h: 80,
      group_id: null, created_at: stamp, updated_at: stamp,
    },
  ];
  let edges = [{
    id: '44444444-4444-4444-8444-444444444444', graph_id: GRAPH_ID,
    from_id: A, to_id: B, from_side: 'right', to_side: 'left',
    label: '相关', color: null, created_at: stamp, updated_at: stamp,
  }];
  let groups = [{
    id: '55555555-5555-4555-8555-555555555555', graph_id: GRAPH_ID,
    title: '一组', x: 60, y: 60, w: 280, h: 180, color: null,
    created_at: stamp, updated_at: stamp,
  }];

  const graph = () => ({
    id: GRAPH_ID, title: '卡片导图', scope: 'BOOK', rev, layout_mode: layoutMode,
    book_source_revision_id: REVISION, book_title_snapshot: '针灸学',
    chapter_key: null, chapter_title_snapshot: null,
    created_at: stamp, updated_at: stamp,
  });
  const whole = (extra = {}) => ({
    graph: graph(),
    nodes: nodes.map((item) => ({ ...item })),
    refs: [],
    edges: edges.map((item) => ({ ...item })),
    groups: groups.map((item) => ({ ...item })),
    ...extra,
  });

  window.__requests = requests;
  window.__whole = whole;
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'lt-plugin-request') return;
    requests.push({ id: data.id, method: data.method, path: data.path, body: data.body });
    const bump = () => { rev += 1; };
    let out = {};
    const p = data.path;
    if (data.method === 'GET' && p.startsWith('/api/mindmaps?')) {
      out = { graphs: [{ ...graph(), node_count: nodes.length, ref_count: 0 }] };
    } else if (data.method === 'GET' && p === `/api/mindmaps/${GRAPH_ID}`) {
      out = whole();
    } else if (data.method === 'GET' && p.includes('/annotations')) {
      out = { annotations: [] };
    } else if (data.method === 'POST' && /\/nodes$/.test(p)) {
      const id = '66666666-6666-4666-8666-666666666666';
      nodes.push({
        id, graph_id: GRAPH_ID, parent_id: data.body.parent_id ?? null,
        order_index: 3072, text: data.body.text || '', collapsed: 0, color: null,
        kind: data.body.kind || 'NODE', back: '', tags: '',
        x: data.body.x ?? null, y: data.body.y ?? null,
        w: data.body.w ?? null, h: data.body.h ?? null,
        group_id: null, created_at: stamp, updated_at: stamp,
      });
      bump();
      out = whole({ node_id: id });
    } else if (data.method === 'POST' && /\/edges$/.test(p)) {
      const id = '77777777-7777-4777-8777-777777777777';
      edges.push({
        id, graph_id: GRAPH_ID, from_id: data.body.from_id, to_id: data.body.to_id,
        from_side: data.body.from_side || 'right', to_side: data.body.to_side || 'left',
        label: data.body.label || '', color: null, created_at: stamp, updated_at: stamp,
      });
      bump();
      out = whole();
    } else if (data.method === 'POST' && /\/groups$/.test(p)) {
      const id = '88888888-8888-4888-8888-888888888888';
      groups.push({
        id, graph_id: GRAPH_ID, title: data.body.title || '分组',
        x: data.body.x ?? 0, y: data.body.y ?? 0,
        w: data.body.w ?? 320, h: data.body.h ?? 220, color: null,
        created_at: stamp, updated_at: stamp,
      });
      bump();
      out = whole({ group_id: id });
    } else if (data.method === 'POST' && /\/board$/.test(p)) {
      for (const change of data.body.nodes || []) {
        const node = nodes.find((item) => item.id === change.id);
        if (node) Object.assign(node, change);
      }
      for (const change of data.body.groups || []) {
        const group = groups.find((item) => item.id === change.id);
        if (group) Object.assign(group, change);
      }
      if (data.body.edges) {
        edges = data.body.edges.map((edge, index) => ({
          id: `99999999-9999-4999-8999-${String(index).padStart(12, '0')}`,
          graph_id: GRAPH_ID, from_id: edge.from_id, to_id: edge.to_id,
          from_side: edge.from_side || 'right', to_side: edge.to_side || 'left',
          label: edge.label || '', color: null, created_at: stamp, updated_at: stamp,
        }));
      }
      bump();
      out = whole();
    } else if (data.method === 'POST' && /\/restore$/.test(p)) {
      nodes.length = 0;
      for (const node of data.body.nodes || []) {
        nodes.push({ ...node, graph_id: GRAPH_ID, collapsed: 0, color: node.color || null,
          created_at: stamp, updated_at: stamp });
      }
      if (data.body.edges) edges = data.body.edges.map((edge) => ({ ...edge, graph_id: GRAPH_ID }));
      if (data.body.groups) groups = data.body.groups.map((group) => ({ ...group, graph_id: GRAPH_ID }));
      bump();
      out = whole();
    } else if (data.method === 'PATCH' && p === `/api/mindmaps/${GRAPH_ID}`) {
      if (data.body.layout_mode) layoutMode = data.body.layout_mode;
      bump();
      out = whole();
    } else if (data.method === 'PATCH' && /\/edges\//.test(p)) {
      const id = p.split('/').pop();
      const edge = edges.find((item) => item.id === id);
      if (edge) Object.assign(edge, data.body);
      bump();
      out = whole();
    } else if (data.method === 'DELETE' && /\/nodes\/|\/edges\/|\/groups\//.test(p)) {
      /*
        DELETE 支持（2026-12-11 加）：白板「删除」按钮走的就是这三个端点。
        桩里必须真的把它从图里去掉，否则前端 renderAll 拿回来的还是旧数据，
        测不出"删掉了一张卡片"。
      */
      const kind = /\/nodes\//.test(p) ? 'node' : /\/edges\//.test(p) ? 'edge' : 'group';
      const id = p.split('?')[0].split('/').pop();
      if (kind === 'node') {
        const index = nodes.findIndex((item) => item.id === id);
        if (index >= 0) nodes.splice(index, 1);
        // 真实后端会级联清掉挂在这个节点上的边
        edges = edges.filter((item) => item.from_id !== id && item.to_id !== id);
      } else if (kind === 'edge') {
        const index = edges.findIndex((item) => item.id === id);
        if (index >= 0) edges.splice(index, 1);
      } else {
        const index = groups.findIndex((item) => item.id === id);
        if (index >= 0) groups.splice(index, 1);
      }
      bump();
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

  // 1. 白板骨架：点阵、切换按钮文案、分组框、四边连接点、带箭头连线
  await page.waitForSelector('.mm-node-body[data-node-id]');
  const shell = await page.evaluate(() => ({
    dots: document.getElementById('stage').classList.contains('has-dots'),
    toggle: document.getElementById('board-layout-toggle').textContent,
    groupBtnHidden: document.getElementById('board-add-group').hidden,
    hintHidden: document.getElementById('board-hint').hidden,
    ports: document.querySelectorAll('.mm-port').length,
    nodes: document.querySelectorAll('.mm-node').length,
    groups: document.querySelectorAll('.mm-board-group').length,
    arrowed: [...document.querySelectorAll('.mm-board-edge')]
      .every((item) => item.getAttribute('marker-end') === 'url(#mm-arrow)'),
    edgeLabels: [...document.querySelectorAll('.mm-edge-label')].map((item) => item.textContent),
    backgroundSize: document.getElementById('stage').style.backgroundSize,
  }));
  assert.equal(shell.dots, true, '白板模式要显示点阵背景');
  assert.equal(shell.toggle, '切到树状', '按钮要反映当前是白板');
  assert.equal(shell.groupBtnHidden, false, '「＋ 分组」只在白板出现');
  assert.equal(shell.hintHidden, false);
  assert.equal(shell.ports, 8, '两张卡各四个连接点');
  assert.equal(shell.nodes, 2);
  assert.equal(shell.groups, 1, '分组框要画出来');
  assert.equal(shell.arrowed, true, '连线要带箭头');
  assert.deepEqual(shell.edgeLabels, ['相关']);
  assert.ok(shell.backgroundSize.includes('20px'), '点阵间距跟随缩放，初始 20px');

  // 1b. 双击卡片本体要能进文本编辑：pointerdown 若重建画布，dblclick 就派不到元素上
  await page.locator(`.mm-node-body[data-node-id="${A}"]`).dblclick();
  await page.waitForSelector('.mm-editor');
  assert.equal(await page.locator('.mm-editor').inputValue(), '甲卡片');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.mm-editor'));

  // 2. 拖动卡片自由定位，落库走 /board 批量接口
  const bodyA = await page.locator(`.mm-node-body[data-node-id="${A}"]`).boundingBox();
  assert.ok(bodyA, '卡片 A 要能定位到');
  await page.mouse.move(bodyA.x + bodyA.width / 2, bodyA.y + bodyA.height / 2);
  await page.mouse.down();
  await page.mouse.move(bodyA.x + bodyA.width / 2 + 60, bodyA.y + bodyA.height / 2 + 40,
    { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'POST' && item.path.endsWith('/board')));
  const board = await page.evaluate(() => window.__requests.find((item) =>
    item.method === 'POST' && item.path.endsWith('/board')));
  assert.equal(board.body.nodes.length, 1, '只提交被拖的那张卡');
  assert.equal(board.body.nodes[0].id, A);
  assert.equal(board.body.nodes[0].x, 160, 'x 从 100 拖到 160');
  assert.equal(board.body.nodes[0].y, 140, 'y 从 100 拖到 140');
  assert.equal(typeof board.body.expected_rev, 'number', '写操作要带乐观锁');

  // 3. 撤销：必须回到「拖动前」的坐标，且快照带 edges / groups
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.path.endsWith('/restore')));
  const restored = await page.evaluate(() => window.__requests.find((item) =>
    item.path.endsWith('/restore')));
  const original = restored.body.nodes.find((node) => node.id === A);
  assert.equal(original.x, 100, '撤销必须回到拖动前的位置（不能撤到拖完的位置）');
  assert.equal(original.y, 100);
  assert.equal(restored.body.edges.length, 1, '撤销快照要带上连线');
  assert.equal(restored.body.groups.length, 1, '撤销快照要带上分组');
  assert.equal(restored.body.edges[0].label, '相关');

  // 4. 从卡片右缘中点拖出一条线连到另一张卡
  const port = await page.locator(
    `.mm-port[data-node-id="${A}"][data-side="right"]`).boundingBox();
  const bodyB = await page.locator(`.mm-node-body[data-node-id="${B}"]`).boundingBox();
  assert.ok(port && bodyB, '连接点与目标卡片都要可见');
  const target = { x: bodyB.x + bodyB.width / 2, y: bodyB.y + bodyB.height / 2 };
  const probe = await page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.closest?.('[data-node-id]')
      ?.getAttribute('data-node-id') ?? null, target);
  assert.equal(probe, B, '连线落点必须真的命中目标卡片，不能被详情面板挡住');
  await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 10 });
  await page.mouse.up();
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'POST' && item.path.endsWith('/edges')));
  const link = await page.evaluate(() => window.__requests.find((item) =>
    item.method === 'POST' && item.path.endsWith('/edges')));
  assert.equal(link.body.from_id, A);
  assert.equal(link.body.to_id, B);
  assert.equal(link.body.from_side, 'right');
  assert.ok(['top', 'right', 'bottom', 'left'].includes(link.body.to_side),
    '终点方向要由落点离哪条边最近决定');

  // 4b. 双击连线文字要打开标签输入框，不能误判成「空白处新建卡片」
  const nodesBefore = await page.evaluate(() => window.__requests.filter((item) =>
    item.method === 'POST' && item.path.endsWith('/nodes')).length);
  await page.locator('.mm-edge-label').first().dblclick();
  await page.waitForSelector('.mm-edge-input');
  assert.equal(await page.locator('.mm-edge-input').inputValue(), '相关');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.mm-edge-input'));
  const nodesAfter = await page.evaluate(() => window.__requests.filter((item) =>
    item.method === 'POST' && item.path.endsWith('/nodes')).length);
  assert.equal(nodesAfter, nodesBefore, '双击标签不能顺手新建卡片');

  // 5. 空白处双击新建卡片，坐标落在点击位置
  const stage = await page.locator('#stage').boundingBox();
  const blank = { x: stage.x + 900, y: stage.y + 600 };
  await page.mouse.dblclick(blank.x, blank.y);
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'POST' && item.path.endsWith('/nodes')));
  const created = await page.evaluate(() => window.__requests.find((item) =>
    item.method === 'POST' && item.path.endsWith('/nodes')));
  for (const field of ['x', 'y', 'w', 'h']) {
    assert.equal(typeof created.body[field], 'number', `空白建卡要带 ${field} 坐标`);
  }
  assert.equal(created.body.parent_id, null);

  // 6. 新建分组与切回树状
  await page.click('#board-add-group');
  await page.waitForFunction(() => window.__requests.some((item) =>
    item.method === 'POST' && item.path.endsWith('/groups')));
  await page.click('#board-layout-toggle');
  await page.waitForFunction((id) => window.__requests.some((item) =>
    item.method === 'PATCH' && item.path === `/api/mindmaps/${id}`), GRAPH_ID);
  const switched = await page.evaluate((id) => window.__requests.find((item) =>
    item.method === 'PATCH' && item.path === `/api/mindmaps/${id}`), GRAPH_ID);
  assert.equal(switched.body.layout_mode, 'TREE');
  await page.waitForFunction(() => !document.getElementById('stage').classList.contains('has-dots'));

  // ---- 切回白板，验「删除」按钮（2026-12-11 用户要求）----
  await page.locator('#board-layout-toggle').click();
  await page.waitForFunction(() => document.getElementById('stage').classList.contains('has-dots'));
  await page.waitForTimeout(400);

  /*
    原来白板只能用键盘 Delete/Backspace 删除，界面上没有任何入口 ——
    用户根本不知道能删。现在工具条有「删除」按钮，只在选中东西时出现，
    并且每条删除路径都先弹确认。
  */
  const noSelection = await page.evaluate(() => {
    const btn = document.getElementById('board-delete');
    return { exists: Boolean(btn), hidden: btn?.hidden };
  });
  assert.ok(noSelection.exists, '工具条里没有「删除」按钮');
  assert.equal(noSelection.hidden, true, '没选中任何东西时「删除」应隐藏');

  // 选中一张卡片 → 按钮出现
  const nodeBox = await page.locator('.mm-node').first().boundingBox();
  await page.mouse.click(nodeBox.x + nodeBox.width / 2, nodeBox.y + nodeBox.height / 2);
  await page.waitForTimeout(400);
  const withSelection = await page.evaluate(() => {
    const btn = document.getElementById('board-delete');
    return { hidden: btn.hidden, visible: Boolean(btn.getClientRects().length) };
  });
  assert.equal(withSelection.hidden, false, '选中卡片后「删除」应出现');
  assert.ok(withSelection.visible, '「删除」按钮应真实可见');

  // 取消确认 → 不删
  await page.evaluate(() => {
    window.__confirms = [];
    window.confirm = (message) => { window.__confirms.push(message); return false; };
  });
  await page.locator('#board-delete').click();
  await page.waitForTimeout(300);
  // 前面测过"建卡"，卡片数量不是固定的 2，这里用相对值
  const nodeCountBefore = await page.evaluate(() => document.querySelectorAll('.mm-node').length);
  const cancelled = await page.evaluate(() => ({
    messages: window.__confirms,
    nodes: document.querySelectorAll('.mm-node').length,
    deleted: window.__requests.filter((item) => item.method === 'DELETE').length,
  }));
  assert.equal(cancelled.messages.length, 1, '点删除应先弹一次确认');
  assert.match(cancelled.messages[0], /删除这张卡片/, `确认文案不对：${cancelled.messages[0]}`);
  assert.equal(cancelled.deleted, 0, '取消确认后不应发出 DELETE 请求');
  assert.equal(cancelled.nodes, nodeCountBefore, '取消后卡片数量不变');

  // 确认 → 真的删掉
  await page.evaluate(() => { window.confirm = () => true; });
  await page.locator('#board-delete').click();
  // 等节点数真的减少（轮询式判断，避免 waitForFunction 传参的坑）
  const expect = nodeCountBefore - 1;
  let removedNodes = null;
  for (let i = 0; i < 40; i += 1) {
    removedNodes = await page.evaluate(() => document.querySelectorAll('.mm-node').length);
    if (removedNodes === expect) break;
    await page.waitForTimeout(150);
  }
  assert.equal(removedNodes, expect,
    `确认后卡片数应从 ${nodeCountBefore} 减到 ${expect}，实际 ${removedNodes}`);
  const removed = await page.evaluate(() => ({
    nodes: document.querySelectorAll('.mm-node').length,
    deletes: window.__requests.filter((item) => item.method === 'DELETE').length,
    btnHidden: document.getElementById('board-delete').hidden,
  }));
  assert.equal(removed.nodes, nodeCountBefore - 1, '确认后应删掉一张卡片');
  assert.ok(removed.deletes >= 1, '应发出 DELETE 请求');
  assert.equal(removed.btnHidden, true, '删完没有选中项，「删除」应重新隐藏');
  console.log('  白板删除: 选中才出现 / 先确认 / 取消不删 / 确认后删除 → 通过');

  // 收尾：切回树状，确认切换仍然正常（前面验过 layout_mode 已写回 TREE，这里只验 UI 同步）
  await page.locator('#board-layout-toggle').click();
  await page.waitForFunction(() => !document.getElementById('stage').classList.contains('has-dots'));
  assert.equal(await page.locator('#board-layout-toggle').textContent(), '切到白板');

  assert.deepEqual(pageErrors, [], `页面脚本报错：${pageErrors.join(' | ')}`);
  console.log('白板画布 e2e：点阵/连线/拖放/撤销/建卡/分组/切换/删除 全部通过');
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
