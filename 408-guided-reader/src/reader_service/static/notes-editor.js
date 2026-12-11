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
import { livePreview } from "/notes-live-preview.js";
import { openMermaidWizard } from "/notes-mermaid-wizard.js";

export { EditorView, EditorState }; // 宿主偶尔要用

/* ------------------------------ 高亮配色 ------------------------------ */

/*
  语法高亮只做"结构性"标记，不再给文字上色（2026-12-11 修）。

  问题：原来给 t.list 配了蓝色 #33688a，本意是给列表符号 "-" "1." 上色，
  但 CodeMirror 的 markdown 语法树会把**整个列表行**都标成 t.list，
  于是整行文字都变蓝；再看也分不清哪些是符号哪些是正文。
  而且正文颜色被这条规则盖住了，深色模式下根本白不了。

  现在文字颜色统一交给即时渲染层（notes.css 里写死纯黑/纯白），
  这里只保留字号、字重、斜体这类不涉及颜色差异的属性。
  唯一保留的颜色是链接——它是真的"不同东西"。
*/
const noteHighlight = HighlightStyle.define([
  { tag: t.heading1, fontWeight: "800" },
  { tag: t.heading2, fontWeight: "800" },
  { tag: t.heading3, fontWeight: "700" },
  { tag: t.heading4, fontWeight: "700" },
  { tag: [t.heading5, t.heading6], fontWeight: "700" },
  { tag: t.strong, fontWeight: "800" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  // 链接保留专色：它和正文语义不同，且要能一眼看出可点
  { tag: t.link, color: "#4a7fd0", textDecoration: "underline" },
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
    // 即时渲染：光标不在的行隐藏 Markdown 标记、直接显示渲染效果。
    // 纯视觉层，文档内容始终是 Markdown 原文。
    livePreview,
    foldGutter(),
    indentOnInput(),
    EditorView.lineWrapping,
    indentUnit.of("    "),
    markdown({ base: markdownLanguage, addKeymap: false }),
    closeBrackets(),
    autocompletion({
      // 斜杠菜单放前面：同一位置命中时它优先展示
      override: [slashCompletion, snippetCompletion],
      icons: false,
      // 输入 / 立刻弹，不用等防抖
      activateOnTyping: true,
    }),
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
    // 工具栏的 mermaid 按钮实际走图形向导（见 notes.js），
    // 这里保留一个直接插入的兜底，供快捷输入/补全使用。
    mermaid: () => insertBlock("```mermaid\nflowchart LR\n  A --> B\n```"),
    /** 向导生成的代码直接插入（已经是完整围栏），光标落在代码之后。 */
    insertMermaidBlock: (code) => {
      if (!code) return;
      insertBlock(code);
    },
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

/* ------------------------------ 斜杠菜单（输入 / 触发） ------------------------------ */

/*
  输入 / 立刻弹出 Markdown 语法清单（用户 2026-12-11 要求）。
  和上面的 snippetCompletion 的区别：
    · snippet 靠「行首输入英文单词」触发，得先知道关键字叫什么
    · 斜杠菜单靠「输入 /」触发，直接列出全部语法，适合记不住的人
  两者共存：斜杠菜单排在前，选中后回车补齐。
*/
const SLASH_ITEMS = [
  // 顺序按用户指定：粗体、斜体最常用，排在最前
  { label: "粗体", syntax: "**粗体**", detail: "加粗文字", apply: "**粗体**", cursor: 2, selectFrom: 2, selectTo: 4 },
  { label: "斜体", syntax: "*斜体*", detail: "倾斜文字", apply: "*斜体*", cursor: 1, selectFrom: 1, selectTo: 3 },
  { label: "标题 1", syntax: "# ", detail: "一级标题", apply: "# ", cursor: 2 },
  { label: "标题 2", syntax: "## ", detail: "二级标题", apply: "## ", cursor: 3 },
  { label: "标题 3", syntax: "### ", detail: "三级标题", apply: "### ", cursor: 4 },
  { label: "删除线", syntax: "~~删除~~", detail: "删除线文字", apply: "~~删除~~", cursor: 2, selectFrom: 2, selectTo: 4 },
  { label: "高亮", syntax: "==高亮==", detail: "黄色高亮", apply: "==高亮==", cursor: 2, selectFrom: 2, selectTo: 4 },
  { label: "无序列表", syntax: "- ", detail: "圆点列表", apply: "- ", cursor: 2 },
  { label: "有序列表", syntax: "1. ", detail: "编号列表", apply: "1. ", cursor: 3 },
  { label: "任务清单", syntax: "- [ ] ", detail: "可勾选待办", apply: "- [ ] ", cursor: 6 },
  { label: "引用", syntax: "> ", detail: "引用块", apply: "> ", cursor: 2 },
  { label: "代码块", syntax: "```", detail: "围栏代码，可选语言", apply: "```\n\n```", cursor: 4 },
  { label: "行内代码", syntax: "`代码`", detail: "一段等宽文字", apply: "`代码`", cursor: 1, selectFrom: 1, selectTo: 3 },
  { label: "公式块", syntax: "$$", detail: "LaTeX 块级公式", apply: "$$\n\n$$", cursor: 3 },
  { label: "行内公式", syntax: "$x$", detail: "LaTeX 行内公式", apply: "$x$", cursor: 1, selectFrom: 1, selectTo: 2 },
  { label: "表格", syntax: "| 列 | 列 |", detail: "三列表格骨架", apply: "| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n|  |  |  |\n", cursor: null, cursorEnd: true },
  { label: "分隔线", syntax: "---", detail: "一条横线", apply: "---\n", cursor: 4 },
  { label: "链接", syntax: "[文字](url)", detail: "超链接", apply: "[文字](https://)", cursor: 1, selectFrom: 1, selectTo: 3 },
  { label: "Mermaid 图", syntax: "```mermaid", detail: "打开图形向导", wizard: true },
];

function slashCompletion(context) {
  // 只处理「行首或空白之后紧跟 /」的情况，避免把路径里的 / 也弹出来
  const line = context.state.doc.lineAt(context.pos);
  const before = context.state.doc.sliceString(line.from, context.pos);
  const match = before.match(/(^|\s)\/([^\s\/]*)$/);
  if (!match) return null;

  // / 本身的起点：往回退 match[2] 的长度再退 1（斜杠）
  const from = context.pos - match[2].length - 1;
  const query = match[2].toLowerCase();

  const items = SLASH_ITEMS.filter((item) => {
    if (!query) return true;
    return item.label.toLowerCase().includes(query)
      || item.syntax.toLowerCase().includes(query);
  });
  if (!items.length) return null;

  return {
    from,
    options: items.map((item, index) => ({
      label: `/${item.label}`,
      detail: item.syntax,
      info: item.detail,
      type: "keyword",
      // boost 决定列表里的先后（相同查询条件下分数越高越靠前）。
      // 不加的话 CodeMirror 按 label 字节序排，中文会被排成"标题→表格→粗体"这种乱序。
      // 这里用数组下标反推，保证 粗体、斜体 这类高频项排在最前。
      boost: 100 - index,
      apply: (view, _completion, applyFrom, applyTo) => {
        // Mermaid 走图形向导，不直接插入代码
        if (item.wizard) {
          view.dispatch({ changes: { from: applyFrom, to: applyTo, insert: "" } });
          const anchorEl = view.dom.closest(".notes-editor")?.querySelector('[data-cmd="mermaid"]');
          openMermaidWizard({ anchor: anchorEl, insert: (code) => view.noteCommands?.insertMermaidBlock?.(code) });
          return;
        }
        const text = item.apply;
        const changes = { from: applyFrom, to: applyTo, insert: text };
        let anchor;
        if (item.cursorEnd) anchor = applyFrom + text.length;
        else if (typeof item.cursor === "number") anchor = applyFrom + item.cursor;
        else anchor = applyFrom + text.length;
        const next = { changes, selection: { anchor } };
        // 像 **粗体** 这种，插入后把示例文字选中，直接打字就替换掉
        if (typeof item.selectFrom === "number") {
          next.selection = { anchor: applyFrom + item.selectFrom, head: applyFrom + item.selectTo };
        }
        view.dispatch(next);
      },
    })),
    // 输入 / 后继续打字可以继续过滤；空格、回车结束
    validFor: /^[^\s\/]*$/,
  };
}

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
