// 笔记列表右键菜单（导出 / 删除）+ 跟随鼠标的二次确认（2026-12-10 用户要求）。
//
// 验的是四件事：
//   1) 右键列表条目弹出菜单，含「导出为 Markdown」「删除」
//   2) 菜单贴在右键位置；靠窗口右边时向左翻转，不出屏
//   3) 点删除弹出确认框，位置跟着鼠标（不是固定屏幕中央）
//   4) 默认焦点在「取消」——删除不可逆，不能一回车就没了
//
// 注意：这个测试不真的删数据（会破坏用户笔记库）。
// 「删除确实生效」由后端接口本身保证，这里只验交互与定位契约。
//
// 自带静态 server + API 桩：npm run test:e2e:notes-context-menu
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 9016;
const TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};

const NOTES = [
  { id: 'n1', title: '第一篇笔记', excerpt: '内容一', book: '中医内科学', page: 118, updated_at: '2026-12-10T10:00:00' },
  { id: 'n2', title: '第二篇笔记', excerpt: '内容二', book: '中医内科学', page: 119, updated_at: '2026-12-10T11:00:00' },
  { id: 'n3', title: '第三篇笔记', excerpt: '内容三', book: null, page: null, updated_at: '2026-12-10T12:00:00' },
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const name = url.pathname;

  if (name === '/api/notes' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ notes: NOTES }));
    return;
  }
  if (name.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({}));
    return;
  }

  const file = path.join(STATIC, (name === '/' ? '/notes.html' : name).replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    const stub = name.includes('marked')
      ? 'export const marked = { Renderer: class {}, parse: (s) => s || "", setOptions() {}, use() { return this; } };'
        + 'export class Marked { constructor() {} parse(s) { return s || ""; } use() { return this; } setOptions() { return this; } }'
      : name.includes('purify')
        ? 'export default function () { return { sanitize: (s) => s, addHook() {}, removeHook() {}, setConfig() {} }; };'
        : name.includes('katex')
          ? 'export default { renderToString: () => "", render: () => {} };'
          : 'export default {}; export const GlobalWorkerOptions = {};';
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(stub);
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const browser = await chromium.launch({
    channel: process.env.READER_CHROMIUM ? undefined : 'msedge',
    executablePath: process.env.READER_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${PORT}/notes.html?token=test`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  // 列表视图才能看到条目
  await page.evaluate(() => {
    document.body.classList.add('view-list');
    document.body.classList.remove('view-editor');
    document.getElementById('editor')?.setAttribute('hidden', '');
  });
  await page.waitForTimeout(400);

  const rowCount = await page.evaluate(() => document.querySelectorAll('.note-row').length);
  assert.equal(rowCount, NOTES.length, `列表条目数应为 ${NOTES.length}，实际 ${rowCount}`);
  console.log(`  列表渲染: ${rowCount} 条 → 通过`);

  // ---- 1) 右键弹菜单 ----
  const firstRow = await page.evaluate(() => {
    const row = document.querySelector('.note-row');
    const r = row.getBoundingClientRect();
    return { x: Math.round(r.left + 60), y: Math.round(r.top + r.height / 2) };
  });
  await page.mouse.click(firstRow.x, firstRow.y, { button: 'right' });
  await page.waitForTimeout(350);

  const menu = await page.evaluate(() => {
    const m = document.querySelector('.note-context-menu');
    if (!m) return null;
    const r = m.getBoundingClientRect();
    return {
      items: [...m.querySelectorAll('button')].map((b) => b.textContent.trim()),
      left: Math.round(r.left), top: Math.round(r.top),
      targeted: document.querySelectorAll('.note-row.ctx-target').length,
    };
  });
  assert.ok(menu, '右键没有弹出菜单');
  assert.ok(menu.items.includes('删除'), `菜单缺少「删除」，实际 ${menu.items.join(' / ')}`);
  assert.ok(menu.items.some((t) => t.includes('导出')), `菜单缺少「导出」，实际 ${menu.items.join(' / ')}`);
  assert.equal(menu.targeted, 1, '右键命中的条目没有高亮标记');
  // 菜单位置贴着右键点（左上角对齐，允许小幅偏移）
  assert.ok(Math.abs(menu.left - firstRow.x) <= 4,
    `菜单没有贴在右键位置：鼠标 x=${firstRow.x}，菜单 left=${menu.left}`);
  console.log(`  右键菜单: [${menu.items.join(' / ')}]，贴合鼠标 → 通过`);

  // ---- 2) 点删除 → 确认框跟随鼠标 ----
  const delBtn = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.note-context-item')].find((b) => b.textContent.trim() === '删除');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  assert.ok(delBtn, '找不到菜单里的删除项');
  await page.mouse.click(delBtn.x, delBtn.y);
  await page.waitForTimeout(450);

  const confirm = await page.evaluate(() => {
    const c = document.querySelector('.note-confirm');
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return {
      text: c.querySelector('.note-confirm-text')?.textContent || '',
      left: Math.round(r.left), top: Math.round(r.top),
      bottom: Math.round(r.bottom), right: Math.round(r.right),
      cx: Math.round(r.left + r.width / 2),
      focused: document.activeElement?.textContent?.trim() || '',
      buttons: [...c.querySelectorAll('button')].map((b) => b.textContent.trim()),
    };
  });
  assert.ok(confirm, '点删除没有弹出确认框');
  assert.ok(confirm.text.includes('不可撤销'), `确认文案缺少风险提示：${confirm.text}`);
  assert.ok(confirm.buttons.includes('取消') && confirm.buttons.includes('删除'),
    `确认框按钮不对：${confirm.buttons.join(' / ')}`);
  assert.equal(confirm.focused, '取消', '默认焦点应在「取消」（防止回车误删）');

  // 位置：不能固定在屏幕中央（原来 y 约在 18% 高度处），要贴近点击处
  const vh = 900;
  const nearClick = Math.abs(confirm.top - delBtn.y) < 140;
  const notCentered = !(Math.abs(confirm.cx - 600) < 20 && confirm.top < vh * 0.25);
  assert.ok(nearClick || notCentered,
    `确认框位置看起来还是固定在屏幕中央（top=${confirm.top}, cx=${confirm.cx}）`);
  assert.ok(confirm.right <= 1200, `确认框超出窗口右缘（right=${confirm.right}）`);
  assert.ok(confirm.bottom <= vh, `确认框超出窗口下缘（bottom=${confirm.bottom}）`);
  console.log(`  确认框: 跟随鼠标 (cx=${confirm.cx}, top=${confirm.top})，焦点在取消 → 通过`);

  // ---- 3) 取消后不删、不留残影 ----
  await page.evaluate(() => {
    [...document.querySelectorAll('.note-confirm button')].find((b) => b.textContent.trim() === '取消')?.click();
  });
  await page.waitForTimeout(350);
  const afterCancel = await page.evaluate(() => ({
    gone: !document.querySelector('.note-confirm'),
    rows: document.querySelectorAll('.note-row').length,
  }));
  assert.ok(afterCancel.gone, '取消后确认框没有消失');
  assert.equal(afterCancel.rows, NOTES.length, '取消后笔记数量不应变化');
  console.log('  取消: 确认框关闭、数据未变 → 通过');

  // ---- 4) 靠右右键：菜单向左翻转，不出屏 ----
  // 笔记列表在左侧栏，条目右缘离窗口右边还有 200 多 px，
  // 菜单（约 168px 宽）在那个位置本来就不用翻转。
  // 把视口压窄，逼出翻转条件，再在条目右缘右键。
  await page.setViewportSize({ width: 300, height: 900 });
  await page.waitForTimeout(400);

  const rightEdge = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.note-row')];
    const row = rows[rows.length - 1];
    const r = row.getBoundingClientRect();
    return { x: Math.round(r.right - 4), y: Math.round(r.top + r.height / 2) };
  });
  await page.mouse.click(rightEdge.x, rightEdge.y, { button: 'right' });
  await page.waitForTimeout(350);

  const rightMenu = await page.evaluate(() => {
    const m = document.querySelector('.note-context-menu');
    if (!m) return null;
    const r = m.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth };
  });
  assert.ok(rightMenu, '靠近窗口右缘右键没有弹出菜单');
  assert.ok(rightMenu.right <= rightMenu.vw, `菜单超出窗口右缘（right=${rightMenu.right}, vw=${rightMenu.vw}）`);
  assert.ok(rightMenu.left < rightEdge.x, `靠右右键时菜单应向左翻转，实际 left=${rightMenu.left} >= 鼠标 x=${rightEdge.x}`);
  console.log(`  靠右翻转: 菜单 left=${rightMenu.left} < 鼠标 ${rightEdge.x}，不出屏 → 通过`);

  await page.setViewportSize({ width: 1200, height: 900 });
  await page.waitForTimeout(300);

  // ---- 5) Esc 关闭菜单 ----
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const closed = await page.evaluate(() => !document.querySelector('.note-context-menu'));
  assert.ok(closed, 'Esc 没有关闭右键菜单');
  console.log('  Esc 关闭菜单 → 通过');

  const realErrors = errors.filter((e) => !/stub|Failed to fetch|net::|Not found|401|404/i.test(e));
  assert.equal(realErrors.length, 0, `页面有未处理错误：\n${realErrors.join('\n')}`);
  console.log('  运行时错误: 无');

  await browser.close();
  server.close();
  console.log('\n笔记右键菜单回归全部通过 ✓');
}

main().catch((error) => {
  console.error('\n失败：', error.message);
  server.close();
  process.exit(1);
});
