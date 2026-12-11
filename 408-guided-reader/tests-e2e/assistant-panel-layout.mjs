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

  /*
    切换问 AI 面板模式（2026-12-11）。
    设置里的「问 AI 面板位置」一栏已被撤掉，原来那排 radio 不存在了。
    但面板仍然需要能切 dock-right / dock-left / float / overlay-right，
    运行时靠 localStorage['assistant-panel-layout'] + assistant-layout-change 事件。
    这里统一包装成一个 helper，替代原先的 locator(...).check()。
  */
  const setLayoutMode = async (mode) => {
    await page.evaluate((value) => {
      const KEY = 'assistant-panel-layout';
      const current = JSON.parse(localStorage.getItem(KEY) || '{}');
      const next = { ...current, mode: value };
      localStorage.setItem(KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent('assistant-layout-change', { detail: next }));
    }, mode);
    await page.waitForTimeout(300);
  };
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

  /*
    默认模式已改为 overlay-right（贴右浮层，2026-12-10 用户要求），
    所以这里先显式切到 dock-right 再验停靠行为。
    "默认 = 不推 PDF" 由后面「贴右浮层」那段专门验。

    2026-12-11 用户要求撤掉设置里的「问 AI 面板位置」一栏，
    原来那排 radio[name=assistant-panel-mode] 不再存在。
    改为直接写偏好 + 派发变更事件，等价于原先点单选框的效果
    （运行时读写逻辑 assistant-layout.js 完整保留）。
  */
  await page.evaluate(() => {
    const KEY = 'assistant-panel-layout';
    const current = JSON.parse(localStorage.getItem(KEY) || '{}');
    const next = { ...current, mode: 'dock-right' };
    localStorage.setItem(KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent('assistant-layout-change', { detail: next }));
  });
  await page.waitForTimeout(300);

  await page.evaluate(() => document.getElementById('assistant-toggle').click());
  const dockRight = await page.evaluate(() => ({
    cls: document.getElementById('reader').className,
    panelRight: document.getElementById('assistant-panel').getBoundingClientRect().right,
    viewerRight: document.getElementById('viewer').getBoundingClientRect().right,
  }));
  assert.match(dockRight.cls, /assistant-dock-open/, '固定右侧停靠时应加 assistant-dock-open');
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
  await setLayoutMode('dock-left');
  const dockLeft = await page.evaluate(() => ({
    cls: document.getElementById('reader').className,
    panelLeft: document.getElementById('assistant-panel').getBoundingClientRect().left,
    viewerLeft: document.getElementById('viewer').getBoundingClientRect().left,
  }));
  assert.match(dockLeft.cls, /assistant-dock-left/, '设置可切到固定在左侧');
  assert.ok(dockLeft.panelLeft <= 2 && dockLeft.viewerLeft > dockLeft.panelLeft, '面板贴左、阅读区在右');

  await setLayoutMode('float');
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
  await setLayoutMode('dock-right');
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
  await setLayoutMode('dock-left');
  const narrow = await page.evaluate(() => {
    const rect = document.getElementById('assistant-panel').getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  console.log('  窄屏左停靠实测:', JSON.stringify(narrow));

  // 右停靠时面板右缘必须给右侧标签条让位（2026-12-10 加的）
  await setLayoutMode('dock-right');
  await page.waitForTimeout(400);
  const rightDock = await page.evaluate(() => {
    const panel = document.getElementById('assistant-panel').getBoundingClientRect();
    const rail = document.querySelector('.panel-rail')?.getBoundingClientRect();
    return {
      panelRight: Math.round(panel.right),
      panelLeft: Math.round(panel.left),
      railLeft: rail ? Math.round(rail.left) : null,
      vw: window.innerWidth,
      railW: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-rail-w')) || 34,
    };
  });
  console.log('  右停靠让位:', JSON.stringify(rightDock));
  if (rightDock.railLeft !== null) {
    assert.ok(rightDock.panelRight <= rightDock.railLeft + 1,
      `右停靠面板压住了标签条：面板右缘 ${rightDock.panelRight} > 标签条左缘 ${rightDock.railLeft}`);
  } else {
    assert.ok(rightDock.panelRight <= rightDock.vw,
      `右停靠面板超出窗口：${rightDock.panelRight} > ${rightDock.vw}`);
  }
  assert.ok(narrow.left >= -1 && narrow.left < 10 && narrow.right <= 900, '窄屏左侧停靠仍完整可见');

  /*
    ---- 贴右浮层：打开 AI 不能推挤 PDF（2026-12-10 用户要求）----

    默认模式改成 overlay-right：和「全书批注」一样浮在阅读区之上，
    PDF 的位置和宽度必须完全不变。原来的 dock-right 会占掉一整列，
    读长文档时每开关一次面板，页面就重排一次、滚动位置乱跳。
  */
  await setLayoutMode('overlay-right');
  await page.waitForTimeout(300);
  // 先确保关闭，量基准
  await page.evaluate(() => {
    const panel = document.getElementById('assistant-panel');
    if (panel && !panel.hidden) {
      [...document.querySelectorAll('#panel-rail button[data-panel]')]
        .find((b) => b.dataset.panel === 'assistant-panel')?.click();
    }
  });
  await page.waitForTimeout(600);

  const measurePdf = () => page.evaluate(() => {
    const pg = document.querySelector('.page');
    const r = pg?.getBoundingClientRect();
    const viewer = document.getElementById('viewer');
    return {
      pageX: r ? Math.round(r.left) : null,
      pageW: r ? Math.round(r.width) : null,
      viewerW: viewer ? Math.round(viewer.getBoundingClientRect().width) : null,
      docked: document.getElementById('reader').classList.contains('assistant-dock-open'),
    };
  });

  const pdfBefore = await measurePdf();
  await page.evaluate(() => {
    [...document.querySelectorAll('#panel-rail button[data-panel]')]
      .find((b) => b.dataset.panel === 'assistant-panel')?.click();
  });
  await page.waitForTimeout(1200);
  const pdfAfter = await measurePdf();

  /*
    这个测试环境没有真实 PDF 文件，.page 元素可能不存在，
    所以主判据用阅读区（#viewer）宽度 —— 它变窄就说明面板占了列。
    有 .page 时再额外比对页面本身的位置与宽度。
  */
  assert.equal(pdfAfter.docked, false, '贴右浮层模式下不应进入停靠布局（否则会推窄 PDF）');
  assert.equal(pdfAfter.viewerW, pdfBefore.viewerW,
    `打开 AI 后阅读区宽度变了：${pdfBefore.viewerW} → ${pdfAfter.viewerW}`);
  if (pdfBefore.pageX !== null && pdfAfter.pageX !== null) {
    assert.equal(pdfAfter.pageX, pdfBefore.pageX,
      `打开 AI 后 PDF 左移了：${pdfBefore.pageX} → ${pdfAfter.pageX}`);
    assert.equal(pdfAfter.pageW, pdfBefore.pageW,
      `打开 AI 后 PDF 被压窄了：${pdfBefore.pageW} → ${pdfAfter.pageW}`);
    console.log(`  贴右浮层: PDF ${pdfBefore.pageX}/${pdfBefore.pageW}px 前后一致，阅读区 ${pdfBefore.viewerW}px 不变 → 通过`);
  } else {
    console.log(`  贴右浮层: 阅读区宽度 ${pdfBefore.viewerW}px 前后一致（无 PDF 元素，跳过页面级比对）→ 通过`);
  }

  // 面板本身：浮层定位、撑到底、不出屏
  const overlaySpec = await page.evaluate(() => {
    const el = document.getElementById('assistant-panel');
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      position: cs.position,
      width: Math.round(r.width),
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      vh: window.innerHeight,
      hintVisible: (() => {
        const h = el.querySelector('.assistant-float-only');
        return Boolean(h && h.getClientRects().length && getComputedStyle(h).display !== 'none');
      })(),
    };
  });
  assert.equal(overlaySpec.position, 'fixed', `贴右浮层应为 fixed 定位，实际 ${overlaySpec.position}`);
  assert.ok(overlaySpec.top > 60 && overlaySpec.top < 120, `面板顶边应贴着顶栏下方，实际 ${overlaySpec.top}`);
  assert.ok(overlaySpec.vh - overlaySpec.bottom < 40,
    `面板没撑到底部：bottom=${overlaySpec.bottom}, 视口高=${overlaySpec.vh}`);
  assert.ok(!overlaySpec.hintVisible, '贴右浮层不该显示「拖动标题栏移动」提示（这个模式不可拖）');
  console.log(`  贴右浮层: ${overlaySpec.width}px 宽、撑到底部、无拖拽提示 → 通过`);

  // 切回停靠模式后，原来的"占列"行为要能恢复
  await setLayoutMode('dock-right');
  await page.waitForTimeout(500);
  const dockedAgain = await page.evaluate(() => ({
    docked: document.getElementById('reader').classList.contains('assistant-dock-open'),
  }));
  assert.ok(dockedAgain.docked, '切回 dock-right 后应重新进入停靠布局');
  console.log('  模式切换: 贴右浮层 → 停靠 仍可正常切换 → 通过');

  // 复位成默认，后面的断言依赖它
  await setLayoutMode('overlay-right');
  await page.waitForTimeout(400);

  // ---- 问 AI 的入口在右侧标签条，不在工具栏（2026-12-10 用户要求）----
  const railCheck = await page.evaluate(() => {
    const rail = document.getElementById('panel-rail');
    const tabs = rail ? [...rail.querySelectorAll('button[data-panel]')] : [];
    const toolbarBtn = document.getElementById('assistant-toggle');
    return {
      tabIds: tabs.map((b) => b.dataset.panel),
      aiTab: tabs.find((b) => b.dataset.panel === 'assistant-panel')?.textContent.trim() || '',
      toolbarDisplay: toolbarBtn ? getComputedStyle(toolbarBtn).display : 'missing',
      toolbarExists: Boolean(toolbarBtn),
    };
  });
  assert.ok(railCheck.tabIds.includes('assistant-panel'), '右侧标签条里没有「AI」入口');
  /*
    笔记不在标签条里（用户 2026-12-10 要求）。
    它从工具栏的笔记按钮打开 —— 是个可以拖大、长时间并排使用的面板，
    和批注/搜索这种轻量侧栏性质不同，混在一列里语义会乱。
  */
  assert.ok(!railCheck.tabIds.includes('notes-panel'), '笔记不该再出现在右侧标签条里');
  assert.equal(railCheck.tabIds.length, 4, `标签条应为 4 项（批注/标记/搜索/AI），实际 ${railCheck.tabIds.length} 项`);
  assert.ok(railCheck.aiTab.includes('AI'), `AI 标签文字不对：${railCheck.aiTab}`);
  assert.equal(railCheck.toolbarDisplay, 'none', '工具栏的「问 AI」按钮应已隐藏');
  // 元素必须还在：快捷键、选区气泡、toolbar-fit 的折叠代理都会 click 它
  assert.ok(railCheck.toolbarExists, '工具栏按钮元素被整个删掉了，会连带打挂快捷键与折叠代理');
  console.log(`  入口: 标签条 ${railCheck.tabIds.length} 项（批注/标记/搜索/AI），笔记已移出 → 通过`);

  // 点标签能开，再点能收
  /*
    先确保面板是关的，再测"点标签打开"。
    上面几段在测停靠/悬浮时会把它打开并留着，直接点会把"打开"测成"收起"。
  */
  await page.evaluate(async () => {
    const panel = document.getElementById('assistant-panel');
    if (!panel.hidden) {
      [...document.querySelectorAll('#panel-rail button[data-panel]')]
        .find((b) => b.dataset.panel === 'assistant-panel')?.click();
      await new Promise((r) => setTimeout(r, 400));
    }
  });
  await page.waitForTimeout(300);

  const beforeClick = await page.evaluate(() => ({
    hidden: document.getElementById('assistant-panel')?.hidden,
  }));
  assert.equal(beforeClick.hidden, true, '前置条件失败：测"点标签打开"之前面板必须是关的');

  await page.evaluate(() => {
    [...document.querySelectorAll('#panel-rail button[data-panel]')]
      .find((b) => b.dataset.panel === 'assistant-panel')?.click();
  });
  await page.waitForTimeout(900);
  const viaRail = await page.evaluate(() => ({
    hidden: document.getElementById('assistant-panel')?.hidden,
    tabPressed: [...document.querySelectorAll('#panel-rail button[data-panel]')]
      .find((b) => b.dataset.panel === 'assistant-panel')?.getAttribute('aria-pressed'),
    active: [...document.querySelectorAll('#panel-rail button[data-panel]')]
      .find((b) => b.dataset.panel === 'assistant-panel')?.classList.contains('is-active'),
    cls: document.getElementById('reader').className,
  }));
  assert.equal(viaRail.hidden, false, '点标签没有打开 AI 面板');
  assert.ok(viaRail.active, '打开后标签没有高亮');
  /*
    判断"确实走了 setAssistantPanelOpen"不能再看 assistant-dock-open ——
    默认模式已是贴右浮层，本来就不加这个类。
    改为验浮层标记类：只有走 setAssistantPanelOpen / applyAssistantLayoutClasses
    才会被加上，直接置 hidden=false 是不会有这两个类的。
  */
  assert.match(viaRail.cls, /assistant-float-mode/, '打开后没有加浮层类（说明没走 setAssistantPanelOpen）');
  assert.match(viaRail.cls, /assistant-overlay-right/, '打开后没进入贴右浮层模式');
  console.log('  标签开关: 打开→高亮→贴右浮层 → 通过');

  await page.evaluate(() => {
    [...document.querySelectorAll('#panel-rail button[data-panel]')]
      .find((b) => b.dataset.panel === 'assistant-panel')?.click();
  });
  await page.waitForTimeout(700);
  const closedViaRail = await page.evaluate(() => ({
    hidden: document.getElementById('assistant-panel')?.hidden,
    active: [...document.querySelectorAll('#panel-rail button[data-panel]')]
      .find((b) => b.dataset.panel === 'assistant-panel')?.classList.contains('is-active'),
  }));
  assert.equal(closedViaRail.hidden, true, '再点标签没有收起');
  assert.ok(!closedViaRail.active, '收起后标签仍高亮');
  console.log('  标签开关: 再点收起、高亮取消 → 通过');

  assert.deepEqual(pageErrors, [], '页面不应有脚本错误');
  console.log('问 AI 面板布局 / 模型余额 e2e：全部通过');
} finally {
  if (browser) await browser.close();
  server.close();
}
