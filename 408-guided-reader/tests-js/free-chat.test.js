// 自由提问（不选文字也能对话 AI / skill）的接线护栏。
//
// 这一组全部是源码级断言：真正会坏的是"入口又变回必须有选区"这类退化，
// 而不是某个像素。行为层面由 tests/test_ask_about_this.py 的 free_chat 用例覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const staticDir = path.join(import.meta.dirname, '..', 'src', 'reader_service', 'static');
const [app, html, navigator] = await Promise.all([
  readFile(path.join(staticDir, 'app.js'), 'utf8'),
  readFile(path.join(staticDir, 'index.html'), 'utf8'),
  readFile(path.join(staticDir, 'assistant-navigator.js'), 'utf8'),
]);

test('入口按钮只要打开书就可见，不再依赖选区或历史主题', () => {
  assert.ok(
    !app.includes('entry.hidden = !state.assistantDraft && !state.assistantState.roots.length'),
    '入口又退回到「没有草稿且没有历史就隐藏」',
  );
  assert.ok(app.includes('entry.hidden = !state.revision?.id || !state.readerSessionId'));
});

test('点入口不再被"没有可继续的解释"挡住', () => {
  const start = app.indexOf('elements["assistant-toggle"].addEventListener');
  const block = app.slice(start, app.indexOf('elements["assistant-expand"].addEventListener', start));
  assert.ok(!block.includes('state.assistantState.roots.length'), '点开前又被历史长度拦住了');
  assert.ok(block.includes('openAssistantPanel()'));
});

test('自由提问走 FREE_CHAT，不发选区起止点', () => {
  const start = app.indexOf('async function sendAssistantFreeTurn');
  assert.ok(start > 0, '找不到 sendAssistantFreeTurn');
  const block = app.slice(start, app.indexOf('async function sendAssistantFollowUp', start));
  assert.ok(block.includes('source_kind: "FREE_CHAT"'));
  assert.ok(block.includes('pdf_page_index: pageIndex'));
  assert.ok(!/\bstart:\s/.test(block), '自由提问不该带选区 start');
  assert.ok(!/\bend:\s/.test(block), '自由提问不该带选区 end');
  assert.ok(block.includes('assistantSkillField()'), '自由提问必须能带技能');
});

test('空态直接给输入框，不再提示"先去选文字"', () => {
  assert.ok(app.includes('renderAssistantFree()'));
  assert.ok(app.includes('elements["assistant-free-turn"].hidden = false'));
  assert.ok(!html.includes('右键选择「问 AI」。'));
  assert.ok(html.includes('id="assistant-free-question"'));
  assert.ok(html.includes('id="assistant-free-send"'));
});

test('打开面板且无草稿时立即画出自由提问框', () => {
  const block = app.slice(app.indexOf('function openAssistantPanel'), app.indexOf('function assistantScopeText'));
  assert.ok(block.includes('if (!state.assistantDraft) renderAssistantWorkspace()'));
});

test('导航搬运列表包含自由表单，否则它会被挪出对话区', () => {
  assert.ok(navigator.includes("'assistant-free-turn'"));
});

test('自由提问的回答不提供"保存到笔记"（没有 PDF 锚点）', () => {
  const line = app.split('\n').find((row) => row.includes('save.hidden = ')) || '';
  assert.ok(line.includes('"FREE_CHAT"'), '保存按钮没把 FREE_CHAT 排除，点了必然被后端拒绝');
});
