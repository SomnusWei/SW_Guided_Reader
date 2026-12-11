// 批注面板位置 + PDF 批注就地操作气泡 的回归。
//
// 覆盖用户 2026-12-10 提的四点：
//   1) 全书批注面板在右侧（不是左侧），且与其它面板同一套尺寸
//   2) 点 PDF 上的高亮/下划线 → 弹操作气泡（改颜色 / 删除）
//   3) 删除走气泡二次确认，不用 window.confirm
//   4) 取消删除不会真的删掉
//
// 自带静态 server + API 桩：npm run test:e2e:annotation-bubble
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 9003;

const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};

// 桩要足够完整：缺一个都可能让 app.js 初始化中断，
// 表现为"所有按钮都没反应"，很难和真正的 bug 区分开。
const VENDOR_STUBS = {
  '/vendor/pdf.mjs': 'export const GlobalWorkerOptions = {}; export function getDocument(){ return {promise: Promise.reject(new Error("stub"))}; }',
  '/vendor/marked.esm.js': `
    export class Renderer { constructor(){ this.heading=()=>""; this.code=()=>""; } }
    export class Marked { constructor(){ this.use=()=>this; } parse(s){return s||"";} setOptions(){return this;} }
    export const marked = { Renderer, setOptions(){}, parse(s){return s||"";}, use(){return this;} };
  `,
  '/vendor/purify.es.mjs': 'export default function(){ return {sanitize: s => s, addHook(){}, removeHook(){}, setConfig(){}}; };',
  '/vendor/katex.mjs': 'export default { renderToString: () => "", render: () => {} };',
};

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  if (name.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ plugins: [], roots: {}, actions: [], models: [] }));
    return;
  }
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

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const browser = await chromium.launch({
    channel: process.env.READER_CHROMIUM ? undefined : 'msedge',
    executablePath: process.env.READER_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${PORT}/?token=test`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);

  // ---- 1) 批注面板在右侧 ----
  // 只看计算样式：书库页没加载书，面板是空内容，量不出 rect 宽度。
  // 这里要验的是"定位规则对不对"，不是"现在有没有内容"。
  const panel = await page.evaluate(() => {
    const el = document.getElementById('annotations-panel');
    if (!el) return null;
    el.hidden = false;
    const style = getComputedStyle(el);
    return { position: style.position, left: style.left, right: style.right };
  });

  assert.ok(panel, '找不到 #annotations-panel');
  assert.equal(panel.position, 'fixed', `面板应为 fixed 定位，实际 ${panel.position}`);
  assert.equal(panel.left, 'auto', `面板仍在左侧（left: ${panel.left}），应改为 auto`);
  assert.notEqual(panel.right, 'auto', '没有设置 right，面板未靠右');
  assert.notEqual(panel.left, '14px', '面板仍在左侧（left: 14px）');
  console.log(`  批注面板定位: position=${panel.position}, left=${panel.left}, right=${panel.right} → 通过`);

  // ---- 1b) 工具栏「全书批注」按钮能打开面板 ----
  const toggleWorks = await page.evaluate(async () => {
    const panelEl = document.getElementById('annotations-panel');
    const button = document.getElementById('annotations-toggle');
    panelEl.hidden = true;

    button.click();
    await new Promise((r) => setTimeout(r, 100));
    const openedByClick = !panelEl.hidden;
    const expanded = button.getAttribute('aria-expanded') === 'true';

    button.click();
    await new Promise((r) => setTimeout(r, 100));
    const closedByClick = panelEl.hidden;

    return { openedByClick, expanded, closedByClick };
  });

  assert.ok(toggleWorks.openedByClick, '点「全书批注」按钮没有打开面板');
  assert.ok(toggleWorks.expanded, '打开后按钮 aria-expanded 未置为 true');
  assert.ok(toggleWorks.closedByClick, '再点一次「全书批注」没有关闭面板');
  console.log('  全书批注按钮开合: 通过');

  // ---- 2) 点 PDF 批注 → 弹操作气泡 ----
  const opened = await page.evaluate(async () => {
    document.getElementById('annotations-panel').hidden = true;

    // 造一个"高亮批注"的锚点元素，模拟 annotation-ui 渲染出来的框
    const anchor = document.createElement('span');
    anchor.className = 'annotation-quad';
    anchor.dataset.quickActions = 'true';
    anchor.style.cssText = 'position:fixed;left:300px;top:300px;width:120px;height:16px;background:#f2c94c88;';
    document.body.append(anchor);

    // 派发与 annotation-ui.js 相同的自定义事件
    anchor.dispatchEvent(new CustomEvent('lt-annotation-quick-actions', {
      bubbles: true,
      detail: {
        annotation: { id: 'test-1', kind: 'HIGHLIGHT', color: 'YELLOW', body: '', quads: [] },
        anchor, x: 360, y: 316,
      },
    }));
    await new Promise((r) => setTimeout(r, 120));

    const bubble = document.querySelector('.annotation-bubble-menu');
    return {
      exists: Boolean(bubble),
      items: bubble ? [...bubble.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
    };
  });

  assert.ok(opened.exists, '点批注后没有弹出操作气泡');
  assert.ok(opened.items.includes('改颜色'), `气泡缺少「改颜色」，实际：${opened.items.join(',')}`);
  assert.ok(opened.items.includes('删除'), `气泡缺少「删除」，实际：${opened.items.join(',')}`);
  console.log(`  操作气泡按钮: ${opened.items.join(' / ')} → 通过`);

  // ---- 2b) 真实鼠标点击（不是派发事件）----
  // 这一步专门防"绑了监听但被 pointer-events: none 挡住"的坑：
  // 上一轮就是因为图层穿透，监听器根本收不到事件，而只派发事件的测试发现不了。
  const realClick = await page.evaluate(() => {
    // 清掉上一步造的假锚点，换成挂在 .annotation-layer 里的真实结构
    document.querySelectorAll('.annotation-quad[data-quick-actions]').forEach((n) => n.remove());
    document.querySelector('.annotation-bubble')?.remove();

    // 首次运行会有 onboarding 引导弹窗盖在最上层，先把所有 dialog 关掉，
    // 否则 elementFromPoint 拿到的是 dialog，测出来全是"点击被遮挡"。
    document.querySelectorAll('dialog[open]').forEach((d) => d.close());

    // 真实结构里批注层挂在 #reader 的 .page 内，样式选择器 #reader .annotation-quad
    // 才匹配得上。测试必须照着搭，否则测的不是真实条件。
    const reader = document.getElementById('reader');
    reader.hidden = false;
    let layer = document.querySelector('.annotation-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'annotation-layer';
      layer.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;z-index:3;';
      reader.append(layer);
    }

    const box = document.createElement('span');
    box.className = 'annotation-quad';
    box.dataset.quickActions = 'true';
    box.dataset.testAnchor = '1';
    box.style.cssText = 'position:fixed;left:400px;top:400px;width:160px;height:18px;background:#f2c94c66;';
    box.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('lt-annotation-quick-actions', {
        bubbles: true,
        detail: {
          annotation: { id: 'test-real', kind: 'HIGHLIGHT', color: 'YELLOW', body: '', quads: [] },
          anchor: box, x: 480, y: 410,
        },
      }));
    });
    layer.append(box);

    // 检查命中：这个点上最顶层的元素是不是我们的色块
    const hit = document.elementFromPoint(430, 409);
    return {
      topElementIsBox: hit === box,
      pointerEvents: getComputedStyle(box).pointerEvents,
      hitTag: hit ? `${hit.tagName}.${hit.className}` : 'null',
    };
  });

  assert.equal(realClick.pointerEvents, 'auto',
    `色块 pointer-events 仍是 ${realClick.pointerEvents}，点击会被穿透掉`);
  assert.ok(realClick.topElementIsBox,
    `(430,409) 处最顶层元素不是批注色块，而是 ${realClick.hitTag}——点击到不了批注`);
  console.log('  色块可命中: pointer-events=auto，顶层元素是批注 → 通过');

  // 真正用鼠标点
  await page.mouse.click(430, 409);
  await page.waitForTimeout(200);
  const afterRealClick = await page.evaluate(() => Boolean(document.querySelector('.annotation-bubble-menu')));
  assert.ok(afterRealClick, '真实鼠标点击批注后没有弹出操作气泡');
  console.log('  真实鼠标点击弹气泡: 通过');

  // 收尾：移除测试锚点，重新打开气泡供后续步骤使用
  await page.evaluate(() => {
    document.querySelectorAll('.annotation-bubble').forEach((n) => n.remove());
    const anchor = document.querySelector('[data-test-anchor="1"]');
    if (anchor) {
      anchor.dispatchEvent(new CustomEvent('lt-annotation-quick-actions', {
        bubbles: true,
        detail: {
          annotation: { id: 'test-1', kind: 'HIGHLIGHT', color: 'YELLOW', body: '', quads: [] },
          anchor, x: 480, y: 410,
        },
      }));
    }
  });
  await page.waitForTimeout(150);

  // ---- 2c) 「改颜色 ▾」拆分：箭头展开选色板 ----
  const caretState = await page.evaluate(async () => {
    const caret = document.querySelector('.annotation-bubble-caret');
    if (!caret) return { missing: true };

    const before = Boolean(document.querySelector('.annotation-bubble-swatches'));
    caret.click();
    await new Promise((r) => setTimeout(r, 120));
    const row = document.querySelector('.annotation-bubble-swatches');
    const swatches = row ? [...row.querySelectorAll('.annotation-bubble-swatch')] : [];

    return {
      missing: false,
      before,
      opened: Boolean(row),
      expanded: caret.getAttribute('aria-expanded') === 'true',
      count: swatches.length,
      titles: swatches.map((s) => s.title),
    };
  });

  assert.equal(caretState.missing, false, '气泡里没有「改颜色」的 ▾ 箭头');
  assert.equal(caretState.before, false, '色板一开始就展开了，应该点箭头才出现');
  assert.ok(caretState.opened, '点 ▾ 后没有展开选色板');
  assert.ok(caretState.expanded, '展开后箭头 aria-expanded 未置为 true');
  assert.ok(caretState.count >= 5, `色板颜色数量不足，实际 ${caretState.count}`);
  console.log(`  ▾ 展开选色板: ${caretState.count} 个色块 [${caretState.titles.join(' ')}] → 通过`);

  // ---- 3) 点删除 → 弹出气泡确认（不是 window.confirm）----
  const confirmState = await page.evaluate(async () => {
    // 拦截 window.confirm，若真被调用就能发现
    let confirmCalled = false;
    window.confirm = () => { confirmCalled = true; return false; };

    const del = [...document.querySelectorAll('.annotation-bubble-menu button')]
      .find((b) => b.textContent.trim() === '删除');
    del.click();
    await new Promise((r) => setTimeout(r, 150));

    const box = document.querySelector('.annotation-bubble-confirm');
    return {
      confirmCalled,
      exists: Boolean(box),
      text: box?.querySelector('.annotation-bubble-text')?.textContent || '',
      buttons: box ? [...box.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
    };
  });

  assert.equal(confirmState.confirmCalled, false, '仍在调用 window.confirm（应改成气泡确认）');
  assert.ok(confirmState.exists, '点删除后没有弹出确认气泡');
  assert.match(confirmState.text, /删除/, `确认气泡文案不对：${confirmState.text}`);
  assert.ok(confirmState.buttons.includes('取消'), '确认气泡缺少「取消」');
  assert.ok(confirmState.buttons.includes('删除'), '确认气泡缺少「删除」');
  console.log(`  确认气泡: "${confirmState.text}" [${confirmState.buttons.join(' / ')}] → 通过`);

  // ---- 4) 点「取消」应关闭气泡，且不发出删除请求 ----
  const cancelResult = await page.evaluate(async () => {
    let deleteCalled = false;
    const originalFetch = window.fetch;
    window.fetch = (...args) => {
      if (String(args[0]).includes('/annotations/') && (args[1]?.method || 'GET') === 'DELETE') {
        deleteCalled = true;
      }
      return originalFetch(...args);
    };

    const cancel = [...document.querySelectorAll('.annotation-bubble-confirm button')]
      .find((b) => b.textContent.trim() === '取消');
    cancel.click();
    await new Promise((r) => setTimeout(r, 150));

    window.fetch = originalFetch;
    return {
      deleteCalled,
      bubbleGone: !document.querySelector('.annotation-bubble-confirm'),
    };
  });

  assert.equal(cancelResult.bubbleGone, true, '点「取消」后气泡没有关闭');
  assert.equal(cancelResult.deleteCalled, false, '点「取消」却发出了删除请求');
  console.log('  取消删除: 气泡关闭且未发请求 → 通过');

  // ---- 4b) 气泡配色：必须是深底浅字 ----
  // 之前用 --t-28312d 这类变量，在暗色主题下会被反转成灰色，
  // 结果变成"灰底深字"，和选区气泡完全不是一套。这里把配色锁死。
  const colors = await page.evaluate(() => {
    // 上一步点「取消」已经把气泡关掉了，这里重新打开一个再量颜色
    const anchor = document.querySelector('[data-test-anchor="1"]');
    if (anchor) {
      anchor.dispatchEvent(new CustomEvent('lt-annotation-quick-actions', {
        bubbles: true,
        detail: {
          annotation: { id: 'test-color', kind: 'HIGHLIGHT', color: 'YELLOW', body: '', quads: [] },
          anchor, x: 480, y: 410,
        },
      }));
    }
    const el = document.querySelector('.annotation-bubble');
    if (!el) return null;
    const s = getComputedStyle(el);
    return { bg: s.backgroundColor, fg: s.color };
  });
  assert.ok(colors, '找不到气泡元素');
  const [br, bg_, bb] = colors.bg.match(/\d+/g).map(Number);
  const [fr, fg_, fb] = colors.fg.match(/\d+/g).map(Number);
  const bgLum = (br + bg_ + bb) / 3;
  const fgLum = (fr + fg_ + fb) / 3;
  assert.ok(bgLum < 90, `气泡背景太浅（${colors.bg}），应为深墨色`);
  assert.ok(fgLum > 180, `气泡文字太深（${colors.fg}），应为浅色`);
  console.log(`  气泡配色: 底 ${colors.bg} / 字 ${colors.fg} → 通过`);

  // ---- 5) 无运行时错误 ----
  const realErrors = errors.filter((e) => !/stub|pdf|Failed to fetch|net::|Not found/i.test(e));
  assert.equal(realErrors.length, 0, `页面有未处理错误：\n${realErrors.join('\n')}`);
  console.log('  运行时错误: 无');

  await browser.close();
  server.close();
  console.log('\n批注面板与气泡回归全部通过 ✓');
}

main().catch((error) => {
  console.error('\n失败：', error.message);
  server.close();
  process.exit(1);
});
