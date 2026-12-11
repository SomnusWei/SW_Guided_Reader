// 右侧面板标签列（.panel-rail）必须有样式（2026-12-11 用户反馈）。
//
// 现象：四个抽屉按钮（批注/标记/搜索/AI）横在窗口底栏。
//
// 根因：这套 CSS 只存在于本地工作树、从未进过 git。某次改动后整块丢失，
// 而 app.js 的 buildPanelRail() 照常创建元素 —— 没有 position:fixed 的 div
// 就成了 .reader（display:grid）的普通子元素，被自动排进最后一行。
//
// 这类"样式漏了但 JS 一切正常"的问题很难靠肉眼回归发现，所以在这里锁住：
//   1. .panel-rail 有 position:fixed 且贴右边
//   2. --panel-rail-w 变量有定义（否则面板的 right:calc(...) 全退化成 14px）
//   3. 标签是竖排
//   4. app.js 里每个 RIGHT_PANELS 都真的会生成按钮
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const CSS = fs.readFileSync(
  new URL('../src/reader_service/static/styles.css', import.meta.url), 'utf8');
const APP = fs.readFileSync(
  new URL('../src/reader_service/static/app.js', import.meta.url), 'utf8');

function ruleBlock(selector) {
  /*
    先剥掉注释再找结束大括号。
    规则体内可能写了示例 CSS（比如注释里提 `#reader :is(button) { border-radius: 2px }`），
    直接 indexOf('}') 会停在注释里那个 }，截出来的内容不完整。
  */
  const clean = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const start = clean.indexOf(selector + ' {');
  assert.ok(start >= 0, `styles.css 里找不到 ${selector} 的规则`);
  return clean.slice(start, clean.indexOf('}', start) + 1);
}

test('.panel-rail 固定在窗口右侧', () => {
  const block = ruleBlock('.panel-rail');
  assert.match(block, /position:\s*fixed/,
    '.panel-rail 没有 position:fixed —— 会被 grid 排进最后一行（就是"跑到底栏"那个 bug）');
  assert.match(block, /right:\s*\d+px/,
    '.panel-rail 应贴住窗口右边（right 可以是 0 或留一点缝的小值）');
});

test('.panel-rail 是竖排', () => {
  const block = ruleBlock('.panel-rail');
  assert.match(block, /flex-direction:\s*column/,
    '.panel-rail 必须是 column，否则按钮会横着排');
});

test('--panel-rail-w 变量有定义', () => {
  /*
    多个面板用 right: calc(var(--panel-rail-w, 0px) + 14px) 让出标签列。
    变量没定义时会退化成 0px，面板直接贴到右边缘盖住标签列。
  */
  assert.match(CSS, /--panel-rail-w:\s*\d+px/,
    '样式表里没有定义 --panel-rail-w，所有面板的让位计算都会退化成 0px');
});

test('标签按钮有可见样式', () => {
  const block = ruleBlock('.panel-rail-tab');
  assert.match(block, /cursor:\s*pointer/, '.panel-rail-tab 应可点（cursor:pointer）');
  assert.match(block, /pointer-events:\s*auto/,
    '.panel-rail-tab 需要 pointer-events:auto —— 容器是 none，否则点不到');
});

test('容器不吃点击，避免挡住 PDF 右缘滚动条', () => {
  const block = ruleBlock('.panel-rail');
  assert.match(block, /pointer-events:\s*none/,
    '.panel-rail 容器应 pointer-events:none，只在按钮上放开');
});

test('RIGHT_PANELS 里的每个面板都会生成标签按钮', () => {
  assert.match(APP, /function buildPanelRail\(/,
    'app.js 里找不到 buildPanelRail');
  const start = APP.indexOf('function buildPanelRail(');
  const body = APP.slice(start, APP.indexOf('\n}', start));
  assert.match(body, /for \(const panel of RIGHT_PANELS\)/,
    'buildPanelRail 应遍历 RIGHT_PANELS 生成按钮');
  assert.match(body, /rail\.append\(button\)/,
    'buildPanelRail 没有把按钮挂到 rail 上');
  assert.match(body, /getElementById\("reader"\)\?\.append\(rail\)/,
    'rail 应挂在 #reader 下');
});

// ---------------------------------------------------------------------------
// 视觉形态（2026-12-11 用户拿出原效果图要求回到这个效果）
// ---------------------------------------------------------------------------
// 原效果（见 2026-12-11 20:53 截图）：
//   一个圆角胶囊容器、离右边缘留缝、里面是「图标 + 竖排文字」、
//   格与格之间有发丝线，整体是一块而不是四张独立卡片。
test('标签文字竖排', () => {
  const block = ruleBlock('.panel-rail-label');
  assert.match(block, /writing-mode:\s*vertical/,
    '.panel-rail-label 需要 writing-mode:vertical-* —— 竖排是原效果的关键特征');
});

test('整体是一个圆角胶囊，不贴死右边缘', () => {
  const rail = ruleBlock('.panel-rail');
  assert.match(rail, /border-radius:\s*\d+px/,
    '.panel-rail 需要圆角，原效果是胶囊轮廓');
  assert.match(rail, /border:\s*1px solid/,
    '.panel-rail 需要一圈细边，胶囊才看得清');
  assert.match(rail, /right:\s*[1-9]\d*px/,
    '应离右边缘留一点缝（right:0 会贴死，胶囊轮廓看不见）');
  assert.match(rail, /gap:\s*0/, '.panel-rail 的 gap 应为 0（格子之间靠分隔线）');
});

test('每格是图标 + 竖排文字，不是独立卡片', () => {
  const tab = ruleBlock('.panel-rail-tab');
  // screens.css 有 ID 级全局 `#reader :is(button,...) { border-radius: 2px }`，
  // 单类压不住，所以这里允许 !important
  assert.match(tab, /border-radius:\s*0(\s*!important)?/,
    '.panel-rail-tab 自身要直角（圆角只在最外层胶囊上）');
  assert.doesNotMatch(tab, /border:\s*1px solid/,
    '.panel-rail-tab 不该有整圈边框（会变成四张独立卡片）');
  assert.match(tab, /flex-direction:\s*column/,
    '每格应是图标在上、文字在下的竖排布局');
});
