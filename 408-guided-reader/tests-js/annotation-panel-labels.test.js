// annotation-ui.js 中的批注展示判定：AI 摘录与整段 AI 解答必须能分辨
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotationBadgeLabel,
  annotationBodyText,
  annotationKind,
  isExcerptNote,
} from '../src/reader_service/static/annotation-display.js';

const excerpt = {
  kind: 'AI_NOTE',
  source_kind: 'AI_SAVED',
  quote: '总线事务',
  body: '> 什么是总线事务？\n\n总线事务由地址、数据与控制信号组成。',
  payload: {
    question: '什么是总线事务？',
    answer: '总线事务由地址、数据与控制信号组成。',
    excerpt: '总线事务由地址、数据与控制信号组成。',
    quote: '总线事务',
    page_index: 3,
  },
  verification_state: null,
};

const explanation = {
  kind: 'AI_NOTE',
  source_kind: 'AI_SAVED',
  quote: '总线事务',
  body: '> 什么是总线事务？\n\n完整解释正文',
  payload: { question: '什么是总线事务？', answer: '完整解释正文', quote: '总线事务', page_index: 3 },
  verification_state: 'PASS',
};

test('带 payload.excerpt 的 AI 笔记识别为摘录', () => {
  assert.equal(isExcerptNote(excerpt), true);
  assert.equal(isExcerptNote(explanation), false);
  assert.equal(isExcerptNote({ kind: 'HIGHLIGHT', body: 'x' }), false);
  assert.equal(isExcerptNote(null), false);
});

test('摘录徽标显示「摘录」，整段解释仍是「AI 解答」', () => {
  assert.equal(annotationBadgeLabel(excerpt), '摘录');
  assert.equal(annotationBadgeLabel(explanation), 'AI 解答');
  assert.equal(annotationBadgeLabel({ kind: 'HIGHLIGHT' }), '高亮');
  assert.equal(annotationBadgeLabel({ kind: 'TEXTBOX' }), '文本框');
});

test('摘录正文只显示选中片段，不显示整段解释或提问', () => {
  assert.equal(annotationBodyText(excerpt), '总线事务由地址、数据与控制信号组成。');
  assert.notEqual(annotationBodyText(excerpt), annotationBodyText(explanation));
  /*
    2026-12-11 行为变更：整段 AI 解答在列表里改为显示**回答正文**，不再显示提问。
    原来只显示「什么是总线事务？」，用户点开面板看到一堆问句，
    AI 究竟答了什么完全看不到，等于存了个空壳。
  */
  assert.equal(annotationBodyText(explanation), '完整解释正文');
});

test('普通批注正文仍取 body 或原文引用', () => {
  assert.equal(annotationBodyText({ kind: 'HIGHLIGHT', body: '我的笔记', quote: '原文' }), '我的笔记');
  assert.equal(annotationBodyText({ kind: 'HIGHLIGHT', body: null, quote: '原文' }), '原文');
  assert.equal(annotationBodyText({ kind: 'HIGHLIGHT' }), '');
});

test('老数据没有 payload 时不影响 kind 判定', () => {
  assert.equal(annotationKind({ source_kind: 'AI_SAVED' }), 'AI_NOTE');
  assert.equal(isExcerptNote({ source_kind: 'AI_SAVED' }), false);
  assert.equal(annotationBadgeLabel({ source_kind: 'AI_SAVED' }), 'AI 解答');
});

// ---------------------------------------------------------------------------
// 保存的 AI 解答在列表里的正文（2026-12-11 用户要求）
// ---------------------------------------------------------------------------
// 原来列表只显示 payload.question（一句提问），AI 写了什么完全看不到。
// 现在两个面板都显示回答正文，且剥掉 markdown 标记。
const aiWithAnswer = {
  kind: 'AI_NOTE',
  source_kind: 'AI_SAVED',
  quote: '虚邪贼风?',
  body: '## 逐层解释\n\n**字面拆解**',
  payload: {
    question: '虚邪贼风?',
    answer: '## 逐层解释\n\n**字面拆解**\n\n| 词 | 含义 |\n| --- | --- |\n| 虚邪 | 正气亏虚 |',
  },
};

test('AI 解答显示回答正文而不是提问', () => {
  const text = annotationBodyText(aiWithAnswer);
  assert.ok(text.includes('逐层解释'), '应含回答正文');
  assert.ok(text.includes('虚邪'), '应含回答正文');
  assert.ok(!text.startsWith('虚邪贼风?'), '不该以提问开头');
});

test('AI 解答正文剥掉 markdown 标记', () => {
  const text = annotationBodyText(aiWithAnswer);
  assert.ok(!text.includes('##'), '不该残留标题标记');
  assert.ok(!text.includes('**'), '不该残留加粗标记');
  assert.ok(!text.includes('| --- |'), '不该残留表格分隔行');
  assert.ok(!text.includes('|'), '表格竖线应被剥掉');
});

test('老数据没有 payload.answer 时退回 body', () => {
  const legacy = {
    kind: 'AI_NOTE',
    source_kind: 'AI_SAVED',
    quote: '某段原文',
    body: '**这是历史数据里的回答**',
    payload: { question: '某段原文' },
  };
  assert.equal(annotationBodyText(legacy), '这是历史数据里的回答');
});

test('完全没有正文时退回提问，不至于空白', () => {
  const bare = { kind: 'AI_NOTE', source_kind: 'AI_SAVED', quote: '只有提问', payload: { question: '只有提问' } };
  assert.equal(annotationBodyText(bare), '只有提问');
});
