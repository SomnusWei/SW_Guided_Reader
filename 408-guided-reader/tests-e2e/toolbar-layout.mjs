// 工具栏布局回归（2026-12-10 用户指定的顺序与命名）。
//
// 校验四件事：
//   1) OCR → 问 AI → 卡片导图 → 文本框 → 区域高亮 的先后关系
//   2) 「笔记与标记」「批注管理」紧邻缩放组左侧，且不在可折叠列表里
//   3) 按钮文案：OCR / 文本框 / 区域高亮 / 批注管理
//   4) 卡片导图是工具栏上的直接按钮，不在「···」下拉里
//
// 自带静态 server + API 桩：npm run test:e2e:toolbar-layout
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 9005;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};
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

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const browser = await chromium.launch({
    channel: process.env.READER_CHROMIUM ? undefined : 'msedge',
    executablePath: process.env.READER_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${PORT}/?token=test`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1800);

  const layout = await page.evaluate(() => {
    // 让工具栏可见（书库页里 #reader 是隐藏的）
    const reader = document.getElementById('reader');
    if (reader) reader.hidden = false;

    const controls = document.querySelector('#reader .reader-controls');
    const zoom = document.getElementById('reader-zoom-settings');
    const marksGroup = document.querySelector('.reader-marks-actions');

    // reader-controls 里的直接子按钮顺序
    const order = [];
    if (controls) {
      for (const el of controls.children) {
        if (el.tagName === 'BUTTON') order.push(el.id || el.className);
        else if (el.id === 'reader-more') order.push('···');
        else if (el.id === 'printed-page-edit') order.push('printed-page');
        else if (el.tagName === 'SPAN' && el.classList.contains('control-divider')) order.push('|');
        else order.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''));
      }
    }

    const cardmap = document.querySelector('.cardmap-menu-entry');
    const textbox = document.getElementById('annotation-textbox');
    const region = document.getElementById('annotation-region');
    const ocr = document.getElementById('preparation-status');
    const askAi = document.getElementById('assistant-toggle');
    const annotToggle = document.getElementById('annotations-toggle');
    const marksToggle = document.getElementById('marks-toggle');

    // 兄弟顺序：用 compareDocumentPosition 判断
    const before = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));

    return {
      order,
      ocrText: ocr?.textContent.trim(),
      ocrTitle: ocr?.title || '',
      textboxText: textbox?.textContent.trim(),
      regionText: region?.textContent.trim(),
      annotLabel: annotToggle?.getAttribute('aria-label'),
      cardmapText: cardmap?.textContent.trim(),
      cardmapInToolbar: Boolean(cardmap && controls && controls.contains(cardmap)),
      cardmapInMenu: Boolean(cardmap && cardmap.closest('#reader-more-menu')),
      askAiExists: Boolean(askAi),
      // 顺序断言用
      ocrBeforeAskAi: before(ocr, askAi),
      askAiBeforeCardmap: before(askAi, cardmap),
      ocrBeforeCardmap: before(ocr, cardmap),
      cardmapBeforeMore: before(cardmap, document.getElementById('reader-more')),
      cardmapBeforeNotes: before(cardmap, document.getElementById('notes-toggle')),
      notesText: document.getElementById('notes-toggle')?.textContent.trim() || '',
      notesHasSvg: Boolean(document.getElementById('notes-toggle')?.querySelector('svg')),
      notesWidth: Math.round(document.getElementById('notes-toggle')?.getBoundingClientRect().width || 0),
      notesFontSize: document.getElementById('notes-toggle') ? getComputedStyle(document.getElementById('notes-toggle')).fontSize : '',
      cardmapFontSize: cardmap ? getComputedStyle(cardmap).fontSize : '',
      notesBeforeMore: before(document.getElementById('notes-toggle'), document.getElementById('reader-more')),
      cardmapBeforeTextbox: before(cardmap, textbox),
      textboxBeforeRegion: before(textbox, region),
      // 批注组在缩放左侧
      marksGroupBeforeZoom: before(marksGroup, zoom),
      annotInMarksGroup: Boolean(annotToggle && marksGroup?.contains(annotToggle)),
      marksInMarksGroup: Boolean(marksToggle && marksGroup?.contains(marksToggle)),
      marksGroupSiblings: marksGroup ? [...marksGroup.children].map((n) => n.id) : [],
    };
  });

  console.log('  reader-controls 顺序:', layout.order.join(' → '));

  // ---- 1) 「···」里不再有卡片导图，改为工具栏常驻 ----
  assert.equal(layout.cardmapInMenu, false, '卡片导图仍在「···」下拉里');
  assert.equal(layout.cardmapInToolbar, true, '卡片导图没有挂在工具栏上');
  console.log('  卡片导图位于工具栏（不在下拉）: 通过');

  /*
    工具栏顺序（2026-12-10 调整后）：

      OCR → 搜索 → 框选 → 卡片导图 → 笔记 → 文本框 → 区域高亮 → ···

    「问 AI」原本夹在 OCR 和卡片导图之间，现在入口移到了右侧标签条，
    工具栏里那个按钮只是 display:none 保命（快捷键和选区气泡还会 click 它）。
    所以这里不再断言"问 AI 在谁左右"——它不参与工具栏排布了。
    卡片导图也从"紧挨问 AI"改为"挂在工具栏行尾、··· 之前"。
  */
  assert.ok(layout.ocrBeforeCardmap, '卡片导图应该在 OCR 右边');
  assert.ok(layout.textboxBeforeRegion, '文本框应该在区域高亮左边');
  assert.ok(layout.cardmapBeforeNotes, '笔记按钮应该在卡片导图右边（用户 2026-12-10 要求）');
  assert.ok(layout.notesBeforeMore, '笔记按钮应该在「···」左边');

  /*
    笔记按钮是文字按钮（2026-12-11 用户要求：把图标改成「笔记」两个字）。
    要和「卡片导图」这类文字按钮长得一样，不能退回成 32px 图标方块。
  */
  assert.equal(layout.notesText, '笔记', `笔记按钮文字应为「笔记」，实际「${layout.notesText}」`);
  assert.equal(layout.notesHasSvg, false, '笔记按钮不该再有图标');
  assert.equal(layout.notesFontSize, layout.cardmapFontSize,
    `笔记与卡片导图字号不一致：${layout.notesFontSize} vs ${layout.cardmapFontSize}`);
  assert.ok(layout.notesWidth >= 36,
    `笔记按钮被压成图标方块了（宽 ${layout.notesWidth}px），检查是否还带着 marks-toggle 类`);

  /*
    卡片导图 / 笔记的字体规格必须和「文本框」「区域高亮」这些原生工具栏文字按钮一致。
    用户 2026-12-11 反馈过：这两颗按钮看着"偏灰、偏小、字距更松"。
    实测原因是它们当时用 11.5px / rgb(126,126,126) / padding 0 9px，
    而原生按钮是 12px / rgb(164,164,164) / padding 0 6px。
    这里逐项锁死，避免以后又有人按旧规格调回去。
  */
  const textBtnSpec = (el) => el ? {
    fontSize: getComputedStyle(el).fontSize,
    weight: getComputedStyle(el).fontWeight,
    color: getComputedStyle(el).color,
    padding: getComputedStyle(el).padding,
    height: Math.round(el.getBoundingClientRect().height),
  } : null;

  const nativeSpec = await page.evaluate(textBtnSpec, await page.evaluateHandle(() => document.getElementById('annotation-region')));
  const cardmapSpec = await page.evaluate(textBtnSpec, await page.evaluateHandle(() => document.querySelector('.cardmap-menu-entry')));
  const notesSpec = await page.evaluate(textBtnSpec, await page.evaluateHandle(() => document.getElementById('notes-toggle')));

  for (const [name, spec] of [['卡片导图', cardmapSpec], ['笔记', notesSpec]]) {
    assert.equal(spec.fontSize, nativeSpec.fontSize,
      `${name} 字号与「区域高亮」不一致：${spec.fontSize} vs ${nativeSpec.fontSize}`);
    assert.equal(spec.weight, nativeSpec.weight,
      `${name} 字重与「区域高亮」不一致：${spec.weight} vs ${nativeSpec.weight}`);
    assert.equal(spec.color, nativeSpec.color,
      `${name} 文字颜色与「区域高亮」不一致：${spec.color} vs ${nativeSpec.color}`);
    assert.equal(spec.padding, nativeSpec.padding,
      `${name} 内边距与「区域高亮」不一致：${spec.padding} vs ${nativeSpec.padding}`);
    assert.equal(spec.height, nativeSpec.height,
      `${name} 高度与「区域高亮」不一致：${spec.height} vs ${nativeSpec.height}`);
  }
  console.log(`  文字按钮规格: 卡片导图/笔记 = 区域高亮 (${nativeSpec.fontSize}/${nativeSpec.color}/pad ${nativeSpec.padding}/h ${nativeSpec.height}) → 通过`);
  console.log(`  OCR → 卡片导图 → 笔记 → 文本框 → 区域高亮: 通过（笔记为文字按钮，${layout.notesWidth}px）`);

  // ---- 3) 文案 ----
  assert.equal(layout.ocrText, 'OCR', `OCR 按钮文案应为「OCR」，实际「${layout.ocrText}」`);
  assert.equal(layout.textboxText, '文本框', `文本框按钮文案应为「文本框」，实际「${layout.textboxText}」`);
  assert.equal(layout.regionText, '区域高亮', `区域按钮文案应为「区域高亮」，实际「${layout.regionText}」`);
  // 有批注时会带上数量，例如「批注管理（5 条）」，所以用前缀匹配
  assert.ok(String(layout.annotLabel).startsWith('批注管理'),
    `批注按钮 aria-label 应以「批注管理」开头，实际「${layout.annotLabel}」`);
  console.log(`  文案: ${layout.ocrText} / ${layout.textboxText} / ${layout.regionText} / ${layout.annotLabel} → 通过`);

  // ---- 4) 批注管理 + 笔记与标记 在缩放组左侧 ----
  assert.ok(layout.marksGroupBeforeZoom, '「批注与笔记」组不在缩放组左侧');
  assert.ok(layout.annotInMarksGroup, '「批注管理」不在常驻组里');
  assert.ok(layout.marksInMarksGroup, '「笔记与标记」不在常驻组里');
  console.log(`  常驻组内容: ${layout.marksGroupSiblings.join(' + ')} → 位于缩放左侧，通过`);

  // ---- 4b) 尺寸与折叠：宽窗口下不该压扁任何按钮 ----
  // 之前"卡片导图"带着 marks-toggle 类，被 screens.css 的
  //   #reader .toolbar :is(.icon-button,.marks-toggle,...) { width:32px; padding:0 }
  // 压成 32×32，文字全被挤掉，而且连带触发误判定溢出、把别的按钮折进「···」。
  // 只验顺序是抓不到的，必须看实际渲染尺寸。
  const metrics = await page.evaluate(() => {
    const bar = document.querySelector('#reader .toolbar');
    const cardmap = document.querySelector('.cardmap-menu-entry');
    const controls = document.querySelector('#reader .reader-controls');
    const squeezed = [];
    for (const el of controls.querySelectorAll('button')) {
      if (!el.getClientRects().length || el.hidden) continue;
      if (el.classList.contains('preparation-status')) continue;
      if (el.scrollWidth > el.clientWidth + 1) squeezed.push(el.id || el.className);
    }
    const cRect = cardmap?.getBoundingClientRect();
    return {
      fit: bar.classList.contains('is-fit'),
      collapsed: [...document.querySelectorAll('[data-toolbar-collapsed]')].map((e) => e.id),
      cardmapWidth: cRect ? Math.round(cRect.width) : 0,
      cardmapPadding: cardmap ? getComputedStyle(cardmap).paddingLeft : '',
      squeezed,
    };
  });

  // 1440px 宽足够放下全部按钮，不该折叠
  assert.equal(metrics.fit, false, `宽窗口下不该触发折叠，实际 is-fit`);
  assert.equal(metrics.collapsed.length, 0,
    `宽窗口下有 ${metrics.collapsed.length} 个按钮被折叠：${metrics.collapsed.join(', ')}`);
  assert.ok(metrics.cardmapWidth >= 56,
    `「卡片导图」被压窄到 ${metrics.cardmapWidth}px（文字会被挤掉）`);
  assert.notEqual(metrics.cardmapPadding, '0px',
    '「卡片导图」padding 为 0，说明被方按钮规则压住了');
  assert.equal(metrics.squeezed.length, 0,
    `有按钮文字被压出容器：${metrics.squeezed.join(', ')}`);
  console.log(`  宽窗口无折叠、卡片导图 ${metrics.cardmapWidth}px: 通过`);

  // ---- 4c) 几何位置：中间组居中、右两组紧贴 ----
  // 用户 2026-12-10 明确要求：
  //   · OCR ~ 区域高亮 这一组在工具栏正中间
  //   · 批注管理 / 笔记与标记 紧贴缩放组左边（不留空隙）
  const geo = await page.evaluate(() => {
    const bar = document.querySelector('#reader .toolbar');
    const controls = document.querySelector('#reader .reader-controls');
    const marks = document.querySelector('.reader-marks-actions');
    const zoom = document.getElementById('reader-zoom-settings');
    const R = (e) => {
      const r = e.getBoundingClientRect();
      return { l: r.left, r: r.right, w: r.width, cx: r.left + r.width / 2 };
    };
    const b = R(bar);
    return {
      barCx: b.cx,
      controlsCx: R(controls).cx,
      marksRight: R(marks).r,
      zoomLeft: R(zoom).l,
      barW: b.w,
    };
  });

  // 居中容差：不超过工具栏宽度的 2%（视觉上看不出偏移）
  const tolerance = Math.max(24, geo.barW * 0.02);
  const offset = Math.abs(geo.controlsCx - geo.barCx);
  assert.ok(offset <= tolerance,
    `中间组没有居中：中心 ${Math.round(geo.controlsCx)} vs 工具栏中心 ${Math.round(geo.barCx)}，偏 ${Math.round(offset)}px`);
  console.log(`  中间组居中: 偏移 ${Math.round(offset)}px（容差 ${Math.round(tolerance)}px）→ 通过`);

  // 紧贴：两者间距应为 0（<2px 是取整误差）
  const gap = geo.zoomLeft - geo.marksRight;
  assert.ok(gap >= -2 && gap <= 2,
    `「批注管理/笔记与标记」与缩放组之间有空隙 ${Math.round(gap)}px，应紧贴`);
  console.log(`  右组紧贴缩放: 间距 ${Math.round(gap)}px → 通过`);

  // ---- 5) OCR 的详细状态没丢，只是移到 title ----
  assert.ok(layout.ocrTitle.length > 0, 'OCR 按钮没有 title 悬浮提示（详细状态丢了）');
  console.log(`  OCR 悬浮提示: ${layout.ocrTitle.slice(0, 40)}… → 通过`);

  // ---- 6) 无运行时错误 ----
  const realErrors = errors.filter((e) => !/stub|pdf|Failed to fetch|net::|Not found/i.test(e));
  assert.equal(realErrors.length, 0, `页面有未处理错误：\n${realErrors.join('\n')}`);
  console.log('  运行时错误: 无');

  await browser.close();
  server.close();
  console.log('\n工具栏布局回归全部通过 ✓');
}

main().catch((error) => {
  console.error('\n失败：', error.message);
  server.close();
  process.exit(1);
});
