// 右键菜单：笔记窗与问 AI 面板里不能再冒出 WebView2 原生菜单。
//
// 2026-10-31 用户反馈后定下的规则：
//   - 问 AI 面板（含追问输入框、回答区、框选原图弹窗）整块禁用，输入控件也不放过；
//   - 笔记窗是 iframe 独立文档，主页面那条兜底规则覆盖不到，必须自己在 notes.html 里注册；
//   - 其它区域的输入控件仍保留系统复制/粘贴菜单（阅读器里的页码、搜索框）。
//
// 这里用静态断言钉住：这类"只在真机上才看得见"的交互退回成本太高，靠肉眼验不住。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const staticDir = new URL('../src/reader_service/static/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, staticDir), 'utf8');

test('问 AI 面板整块禁用原生右键菜单，且不被输入控件豁免', () => {
  const html = read('index.html');
  assert.match(html, /NO_NATIVE_MENU\s*=\s*"[^"]*#assistant-panel/, '面板要进禁用名单');
  assert.match(html, /#assistant-region-dialog/, '框选原图弹窗也属于问 AI');
  // 关键顺序：面板判断必须在 "input, textarea, select 放行" 之前，
  // 否则面板里的追问输入框会被后面的豁免救回来，右键又弹原生菜单。
  const panelCheck = html.indexOf('closest(NO_NATIVE_MENU)');
  const inputExempt = html.indexOf('closest("input, textarea, select")');
  assert.ok(panelCheck > 0 && inputExempt > 0, '两段判断都应在脚本里');
  assert.ok(panelCheck < inputExempt, '面板禁用要先于输入控件豁免判断');
  // 面板分支必须直接 return，不能继续往下走到豁免逻辑
  const panelBlock = html.slice(panelCheck, inputExempt);
  assert.match(panelBlock, /preventDefault\(\)/, '面板分支要 preventDefault');
  assert.match(panelBlock, /return;/, '面板分支要提前 return');
});

test('笔记窗自己注册右键禁用（iframe 是独立文档，主页兜不住）', () => {
  const html = read('notes.html');
  const script = /<script>[\s\S]*?contextmenu[\s\S]*?<\/script>/.exec(html);
  assert.ok(script, 'notes.html 里应有 contextmenu 脚本');
  assert.match(script[0], /addEventListener\("contextmenu"/);
  assert.match(script[0], /preventDefault\(\)/);
  // 笔记页整页禁用：不该出现"输入控件放行"的豁免
  assert.doesNotMatch(script[0], /closest\(/, '笔记页不做区域豁免');
});

test('其它区域的输入控件仍保留系统菜单（不误伤搜索框、页码框）', () => {
  const html = read('index.html');
  assert.match(html, /closest\("input, textarea, select"\)\)\s*return;/, '阅读器输入框要留系统复制粘贴');
  assert.match(html, /isContentEditable\)\s*return;/);
});
