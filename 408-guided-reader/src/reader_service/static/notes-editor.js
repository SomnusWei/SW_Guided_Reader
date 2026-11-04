// CodeMirror 6 笔记编辑器内核：源码高亮 + Markdown 自动补全 + 工具栏命令。
// 只依赖 /vendor/codemirror/codemirror.esm.js 的原语，宿主（notes.js）通过
// createNoteEditor() 使用；编辑区自始至终是同一个 EditorView 实例。
import {
  EditorView,
  keymap,
  drawSelection,
  highlightSpecialChars,
  placeholder,
  EditorState,
  Compartment,
  defaultKeymap,
  history,
  historyKeymap,
  indentUnit,
  defaultHighlightStyle,
  syntaxHighlighting,
  HighlightStyle,
  markdown,
  markdownLanguage,
  closeBrackets,
  closeBracketsKeymap,
  autocompletion,
  searchKeymap,
  highlightSelectionMatches,
  search,
  foldGutter,
  foldKeymap,
  indentOnInput,
} from "/vendor/codemirror/codemirror.esm.js";
import { tags as t } from "/vendor/codemirror/codemirror.esm.js";

export { EditorView, EditorState }; // 宿主偶尔要用

/* ------------------------------ 高亮配色 ------------------------------ */

const noteHighlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.45em", fontWeight: "800" },
  { tag: t.heading2, fontSize: "1.28em", fontWeight: "800" },
  { tag: t.heading3, fontSize: "1.15em", fontWeight: "700" },
  { tag: t.heading4, fontSize: "1.05em", fontWeight: "700" },
  { tag: [t.heading5, t.heading6], fontWeight: "700" },
  { tag: t.strong, fontWeight: "800" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "#3b6cb7", textDecoration: "underline" },
  { tag: t.monospace, color: "#9a4a1e" },
  { tag: t.quote, color: "#6d6455", fontStyle: "italic" },
  { tag: t.list, color: "#33688a" },
  { tag: t.meta, color: "#8a8271" },
  { tag: t.processingInstruction, color: "#8a8271" },
  { tag: t.url, color: "#5a7d9a" },
  { tag: t.contentSeparator, color: "#8a8271", fontWeight: "700" },
]);

/* ------------------------------ 行前缀正则 ------------------------------ */

const TASK_RE = /^(\s*)([-*+])\s+\[( |x|X)\]\s+/;
const LIST_RE = /^(\s*)([-*+])\s+/;
const ORDERED_RE = /^(\s*)(\d+)([.)])\s+/;
const QUOTE_RE = /^(\s*(?:>\s?)+)/;
const HEADING_RE = /^#{1,6}\s+/;
const LIST_ANY_RE = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

export function insideFence(text) {
  let open = false;
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf("```", cursor);
    if (at < 0) break;
    open = !open;
    cursor = at + 3;
    if (open) {
      // 跳过围栏信息行，避免行内 ``` 误判成闭合
      const lineEnd = text.indexOf("\n", at);
      cursor = lineEnd < 0 ? text.length : lineEnd + 1;
    }
  }
  return open;
}

/* ------------------------------ 编辑器工厂 ------------------------------ */

export function createNoteEditor({
  parent,
  doc = "",
  placeholder: hint = "用 Markdown 记录…",
  onChange = () => {},
  onSave = () => {},
} = {}) {
  const extensions = [
    highlightSpecialChars(),
    history(),
    drawSelection(),
    syntaxHighlighting(noteHighlight, { fallback: true }),
    foldGutter(),
    indentOnInput(),
    EditorView.lineWrapping,
    indentUnit.of("    "),
    markdown({ base: markdownLanguage, addKeymap: false }),
    closeBrackets(),
    autocompletion({ override: [snippetCompletion], icons: false }),
    search({ top: true }),
    highlightSelectionMatches(),
    placeholder(hint),
    EditorView.contentAttributes.of({ spellcheck: "false" }),
    keymap.of([
      ...wrapKeymap,
      { key: "Mod-b", run: (view) => view.noteCommands?.bold() },
      { key: "Mod-i", run: (view) => view.noteCommands?.italic() },
      { key: "Mod-e", run: (view) => view.noteCommands?.inlineCode() },
      { key: "Mod-m", run: (view) => view.noteCommands?.inlineMath() },
      { key: "Mod-k", run: (view) => view.noteCommands?.link() },
      { key: "Enter", run: continueMarkdown },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...searchKeymap,
    ]),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      onChange(view);
    }),
  ];

  const view = new EditorView({ state: EditorState.create({ doc, extensions }), parent });

  /* ------------------------------ 命令 ------------------------------ */

  const wrap = (prefix, suffix = prefix) => {
    const { from, to, empty } = view.state.selection.main;
    const selected = view.state.sliceDoc(from, to);
    if (empty) {
      view.dispatch({
        changes: { from, insert: `${prefix}${suffix}` },
        selection: { anchor: from + prefix.length },
      });
      view.focus();
      return;
    }
    const before = view.state.sliceDoc(Math.max(0, from - prefix.length), from);
    const after = view.state.sliceDoc(to, Math.min(view.state.doc.length, to + suffix.length));
    if (before === prefix && after === suffix) {
      view.dispatch({
        changes: [
          { from: from - prefix.length, to: from, insert: "" },
          { from: to, to: to + suffix.length, insert: "" },
        ],
        selection: { anchor: from - prefix.length, head: to - prefix.length },
      });
      return;
    }
    view.dispatch({
      changes: { from, to, insert: `${prefix}${selected}${suffix}` },
      selection: { anchor: from + prefix.length, head: to + prefix.length },
    });
  };

  const linePrefix = (make) => {
    const range = view.state.selection.main;
    const startLine = view.state.doc.lineAt(range.from).number;
    const endLine = view.state.doc.lineAt(range.to).number;
    const changes = [];
    for (let no = startLine; no <= endLine; no += 1) {
      const line = view.state.doc.line(no);
      const { text } = line;
      if (make.remove && make.remove.test(text)) {
        changes.push({
          from: line.from,
          to: line.from + text.match(make.remove)[0].length,
          insert: "",
        });
      } else if (text.trim() || endLine === startLine) {
        const prefixText = typeof make.add === "function" ? make.add(no - startLine) : make.add;
        changes.push({ from: line.from, insert: prefixText });
      }
    }
    if (changes.length) view.dispatch({ changes });
    view.focus();
  };

  const insertBlock = (text, cursorOffset = null) => {
    const { from, to } = view.state.selection.main;
    const line = view.state.doc.lineAt(from);
    const atBlank = line.text.trim() === "";
    const insert = `${atBlank ? "" : "\n\n"}${text}`;
    view.dispatch({
      changes: { from: atBlank ? line.from : from, to: atBlank ? line.from : to, insert },
      selection: { anchor: (atBlank ? line.from : from) + insert.length + (cursorOffset ?? 0) },
    });
    view.focus();
  };

  const commands = {
    bold: () => wrap("**"),
    italic: () => wrap("*"),
    strike: () => wrap("~~"),
    inlineCode: () => wrap("`"),
    inlineMath: () => wrap("$"),
    h1: () => linePrefix({ add: "# ", remove: HEADING_RE }),
    h2: () => linePrefix({ add: "## ", remove: HEADING_RE }),
    h3: () => linePrefix({ add: "### ", remove: HEADING_RE }),
    ul: () => linePrefix({ add: "- ", remove: LIST_ANY_RE }),
    ol: () => linePrefix({ add: (i) => `${i + 1}. `, remove: LIST_ANY_RE }),
    task: () => linePrefix({ add: "- [ ] ", remove: LIST_ANY_RE }),
    quote: () => linePrefix({ add: "> ", remove: QUOTE_RE }),
    fence: () => insertBlock("```\n\n```", -4),
    table: () => insertBlock("| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n|  |  |  |\n"),
    mathBlock: () => insertBlock("$$\n\n$$", -3),
    mermaid: () => insertBlock("```mermaid\nflowchart LR\n  A --> B\n```"),
    link: () => wrap("[", "](https://)"),
    hr: () => insertBlock("---\n"),
  };
  view.noteCommands = commands;

  /* ------------------------------ 对宿主的 API ------------------------------ */

  return {
    view,
    commands,
    getDoc: () => view.state.doc.toString(),
    setDoc(text, { keepHistory = false } = {}) {
      if (keepHistory) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: String(text ?? "") } });
      } else {
        view.setState(EditorState.create({ doc: String(text ?? ""), extensions }));
      }
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}

/* ------------------------------ 成对包裹按键 ------------------------------ */

// 选中文字后直接敲 * ` ~ $ "，当场包裹而不是覆盖
const WRAP_KEYS = { "*": "**", "`": "`", "~": "~~", "$": "$" };

const wrapKeymap = Object.keys(WRAP_KEYS).map((key) => ({
  key,
  run(view) {
    const { from, to, empty } = view.state.selection.main;
    if (empty) return false; // 没选区就交给默认输入
    const pair = WRAP_KEYS[key];
    const selected = view.state.sliceDoc(from, to);
    view.dispatch({
      changes: { from, to, insert: `${pair}${selected}${pair}` },
      selection: { anchor: from + pair.length, head: to + pair.length },
    });
    return true;
  },
}));

/* ------------------------------ Enter 续行 ------------------------------ */

// 列表 / 任务 / 有序列表 / 引用 / 表格：Enter 自动续行；
// 空项上再敲一次 Enter 退出该结构；代码围栏内照常换行。
function continueMarkdown(view) {
  const { state } = view;
  const { from } = state.selection.main;
  const line = state.doc.lineAt(from);
  const textBefore = state.sliceDoc(line.from, from);
  const textAfter = state.sliceDoc(from, line.to);

  // 只检查本行之前的内容：当前行自己的 ``` 开栏不算「已在围栏内」，
  // 否则行首 ```js 后按 Enter 永远无法触发补全。
  if (insideFence(state.sliceDoc(0, line.from))) return false;

  // 行首 ```（可带语言）后按 Enter：自动补闭合围栏，光标落在中间空行
  const fenceOpen = textBefore.trim().match(/^(```[a-zA-Z0-9_-]*)$/);
  if (fenceOpen && !textAfter.trim()) {
    const head = fenceOpen[1];
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: head + "\n\n```" },
      selection: { anchor: line.from + head.length + 1 },
      userEvent: "input.autocomplete",
    });
    return true;
  }
  // 独占一行的 $$ 后按 Enter：展开成块级公式
  if (textBefore.trim() === "$$" && !textAfter.trim()) {
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: "$$\n\n$$" },
      selection: { anchor: line.from + 3 },
      userEvent: "input.autocomplete",
    });
    return true;
  }

  // 表格行：续一行同样列数的空行
  if (/^\s*\|.*\|?\s*$/.test(line.text) && (line.text.match(/\|/g) || []).length >= 2) {
    const cells = line.text.trim().replace(/^\||\|$/g, "").split("|").length;
    const row = `| ${Array.from({ length: Math.max(cells, 1) }, () => "  ").join(" | ")} |`;
    view.dispatch({
      changes: { from: line.to, insert: `\n${row}` },
      selection: { anchor: line.to + 3 },
    });
    return true;
  }

  // 引用：空引用行（只剩 ">"）→ 退出；否则续行
  const quoteMatch = textBefore.match(QUOTE_RE);
  if (quoteMatch && quoteMatch[0].trim()) {
    if (!textBefore.slice(quoteMatch[0].length).trim() && !textAfter.trim()) {
      view.dispatch({ changes: { from: line.from, to: line.to, insert: "" } });
      return true;
    }
    const depth = Math.max((quoteMatch[0].match(/>/g) || []).length, 1);
    const indent = quoteMatch[0].match(/^\s*/)[0];
    const marker = `${indent}${"> ".repeat(depth)}`;
    view.dispatch({
      changes: { from: line.to, insert: `\n${marker}` },
      selection: { anchor: line.to + 1 + marker.length },
    });
    return true;
  }

  // 任务：空任务项 → 退成普通段落；否则续空任务
  const taskMatch = textBefore.match(TASK_RE);
  if (taskMatch) {
    if (!textBefore.slice(taskMatch[0].length).trim() && !textAfter.trim()) {
      view.dispatch({ changes: { from: line.from, to: line.to, insert: taskMatch[1] } });
      return true;
    }
    const marker = `${taskMatch[1]}${taskMatch[2]} [ ] `;
    view.dispatch({
      changes: { from: line.to, insert: `\n${marker}` },
      selection: { anchor: line.to + 1 + marker.length },
    });
    return true;
  }

  // 无序列表：空项退出，否则续行
  const listMatch = textBefore.match(LIST_RE);
  if (listMatch) {
    if (!textBefore.slice(listMatch[0].length).trim() && !textAfter.trim()) {
      view.dispatch({ changes: { from: line.from, to: line.to, insert: listMatch[1] } });
      return true;
    }
    view.dispatch({
      changes: { from: line.to, insert: `\n${listMatch[0]}` },
      selection: { anchor: line.to + 1 + listMatch[0].length },
    });
    return true;
  }

  // 有序列表：序号 +1 续行
  const orderedMatch = textBefore.match(ORDERED_RE);
  if (orderedMatch) {
    if (!textBefore.slice(orderedMatch[0].length).trim() && !textAfter.trim()) {
      view.dispatch({ changes: { from: line.from, to: line.to, insert: orderedMatch[1] } });
      return true;
    }
    const next = `${orderedMatch[1]}${Number(orderedMatch[2]) + 1}${orderedMatch[3]} `;
    view.dispatch({
      changes: { from: line.to, insert: `\n${next}` },
      selection: { anchor: line.to + 1 + next.length },
    });
    return true;
  }
  return false;
}

/* ------------------------------ 片段补全（Ctrl+Space / 行首词触发） ------------------------------ */

const SNIPPETS = [
  { label: "mermaid", detail: "流程图等图表", apply: "```mermaid\nflowchart LR\n  A --> B\n```", cursor: "```mermaid\nflowchart LR\n  ".length },
  { label: "table", detail: "表格骨架", apply: "| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n|  |  |  |", cursor: "| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n| ".length },
  { label: "task", detail: "任务清单", apply: "- [ ] 待办事项", cursor: 6 },
  { label: "code", detail: "代码块", apply: "```\n\n```", cursor: 4 },
  { label: "math", detail: "块级公式", apply: "$$\n\n$$", cursor: 3 },
  { label: "quote", detail: "引用块", apply: "> 引用内容", cursor: 6 },
];

function snippetCompletion(context) {
  const line = context.state.doc.lineAt(context.pos);
  const before = context.state.sliceDoc(line.from, context.pos);
  const word = before.match(/([a-zA-Z]+)$/);
  if (!word || word.index !== 0) return null; // 只在行首词触发，避免误弹
  const matched = SNIPPETS.filter((s) => s.label.startsWith(word[1].toLowerCase()));
  if (!matched.length) return null;
  const from = context.pos - word[1].length;
  return {
    from,
    options: matched.map((s) => ({
      label: s.label,
      detail: s.detail,
      type: "keyword",
      apply: (view, _completion, applyFrom, applyTo) => {
        view.dispatch({
          changes: { from: applyFrom, to: applyTo, insert: s.apply },
          selection: { anchor: applyFrom + s.cursor },
        });
      },
    })),
    validFor: /^[a-zA-Z]*$/,
  };
}
