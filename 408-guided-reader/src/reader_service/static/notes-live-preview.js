// 笔记编辑器的「即时渲染」（Typora 式）视觉层。
//
// 目标：
//   · 数据永远是 Markdown 原文，不做任何转换、不改写文件
//   · 光标不在的行 —— 隐藏 ** ` # > 等标记符号，直接显示渲染后的样子
//   · 光标所在行 —— 标记符号完整露出，方便直接改语法
//
// 实现方式：CodeMirror 6 的装饰器（Decoration）。
//   1) 行级装饰：标题字号、引用左侧竖条、列表缩进、代码块底色
//   2) 内联替换：用 Decoration.replace 把 `**`、`# `、`> ` 这类符号在视觉上抹掉
//
// 为什么用 replace 而不是 CSS 隐藏：
//   纯 CSS 隐藏会让光标位置错乱（点在了看不见的字符上），
//   Decoration.replace + EditorView.atomicRanges 能保证光标整段跳过这些符号，
//   左右移动时不会"卡"在隐藏字符中间。

import {
  ViewPlugin, Decoration, WidgetType, RangeSetBuilder, EditorView,
} from "/vendor/codemirror/codemirror.esm.js";

/* ------------------------------ 装饰器定义 ------------------------------ */

// 行级类（不替换内容，只挂 class）
const lineDeco = {
  // 有序/无序列表分开：有序列表要显示自己的序号，不能再用伪元素补圆点
  ordered: Decoration.line({ class: "md-live-ordered" }),
  h1: Decoration.line({ class: "md-live-h1" }),
  h2: Decoration.line({ class: "md-live-h2" }),
  h3: Decoration.line({ class: "md-live-h3" }),
  h4: Decoration.line({ class: "md-live-h4" }),
  h5: Decoration.line({ class: "md-live-h5" }),
  h6: Decoration.line({ class: "md-live-h6" }),
  quote: Decoration.line({ class: "md-live-quote" }),
  list: Decoration.line({ class: "md-live-list" }),
  task: Decoration.line({ class: "md-live-task" }),
  code: Decoration.line({ class: "md-live-code" }),
  fence: Decoration.line({ class: "md-live-fence" }),
  hr: Decoration.line({ class: "md-live-hr" }),
  table: Decoration.line({ class: "md-live-table" }),
};

// 隐藏符号：视觉上抹掉，光标整段跳过
const hideDeco = Decoration.replace({});

/*
  光标所在行的标记符号：不抹掉，改成淡化处理（对齐 Obsidian）。
  早先的做法是"光标行整行显示原文"，结果是整行 ** 和 - 全露着，
  在一篇渲染好的文档里非常突兀。Obsidian 实际是把符号调淡，
  既能看见语法，又不破坏观感。
*/
const dimDeco = Decoration.mark({ class: "md-live-dim" });

/* ------------------------------ 语法正则 ------------------------------ */

const HEADING = /^(#{1,6})(\s+)/;
const QUOTE = /^(\s*)((?:>\s?)+)/;
const TASK = /^(\s*)([-*+])(\s+)(\[[ xX]\])(\s+)/;
const BULLET = /^(\s*)([-*+])(\s+)/;
const ORDERED = /^(\s*)(\d+[.)])(\s+)/;
const FENCE = /^\s*(```|~~~)/;
const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

// 内联：**粗体** *斜体* `代码` ~~删除~~ ==高亮== [链接](url)
// 注意顺序：粗体要在斜体之前匹配，否则 ** 会被当成两个 *
const INLINE = [
  { re: /\*\*(?=\S)(.+?)(?<=\S)\*\*/g, cls: "md-live-strong", open: 2, close: 2 },
  { re: /(?<!\*)\*(?=\S)(.+?)(?<=\S)\*(?!\*)/g, cls: "md-live-em", open: 1, close: 1 },
  { re: /(?<!_)__(?=\S)(.+?)(?<=\S)__(?!_)/g, cls: "md-live-strong", open: 2, close: 2 },
  { re: /~~(?=\S)(.+?)(?<=\S)~~/g, cls: "md-live-strike", open: 2, close: 2 },
  { re: /==(?=\S)(.+?)(?<=\S)==/g, cls: "md-live-mark", open: 2, close: 2 },
  { re: /(?<!`)`([^`\n]+)`(?!`)/g, cls: "md-live-code-inline", open: 1, close: 1 },
];

/* ------------------------------ 装饰器插件 ------------------------------ */

/**
 * 收集一行内需要隐藏的区间。
 * cursorFrom/cursorTo 是当前选区范围，与之相交的部分不隐藏（保持可编辑）。
 */
function inlineDecorations(lineFrom, text, cursorFrom, cursorTo) {
  const result = [];
  for (const rule of INLINE) {
    rule.re.lastIndex = 0;
    let match;
    while ((match = rule.re.exec(text)) !== null) {
      const start = lineFrom + match.index;
      const end = start + match[0].length;
      // 选区碰到就跳过——这行正被编辑，保留原样
      if (end >= cursorFrom && start <= cursorTo) continue;

      const openStart = start;
      const openEnd = start + rule.open;
      const closeStart = end - rule.close;
      const closeEnd = end;

      // 内容本身挂样式
      result.push({ from: openEnd, to: closeStart, deco: Decoration.mark({ class: rule.cls }) });
      // 两侧标记隐藏
      result.push({ from: openStart, to: openEnd, deco: hideDeco });
      result.push({ from: closeStart, to: closeEnd, deco: hideDeco });
    }
  }
  return result;
}

/** 判断某一行是否落在围栏代码块内（逐行扫描，状态在插件里维护）。 */
function buildDecorations(view) {
  /*
    先把所有装饰收进数组，最后统一排序再交给 RangeSetBuilder。
    原因：RangeSetBuilder.add() 要求 from 严格递增，否则直接抛
    「Ranges must be added sorted by `from` position」并且整个插件崩掉。
    而按行处理时，行级装饰（from=行首）和行内装饰（from=行首+N）
    天然是交错的，边算边加必然乱序。
  */
  const items = [];
  const add = (from, to, deco) => items.push({ from, to, deco });
  // 列表嵌套层级：挂到行元素上，由 CSS 的 --md-depth 决定缩进与圆点样式
  const addDepth = (from, depth) => items.push({
    from, to: from,
    deco: Decoration.line({
      class: `md-live-depth-${Math.min(depth, 4)}`,
    }),
  });
  const { doc } = view.state;
  const sel = view.state.selection;

  /*
    只有光标所在的那一行保留 Markdown 原文，其余行一律渲染。

    早先版本还把光标行前后各扩一行，本意是避免光标刚移上去时标记"跳一下"，
    实际效果却是相邻行永远显示 ** 和 >，看上去像渲染失效
    （用户 2026-12-11 反馈"引用那行的 > 还在"就是这个原因）。
    取舍：宁可光标移动瞬间有一点视觉变化，也要让整篇看起来是成稿。
  */
  const cursorLines = new Set();
  for (const range of sel.ranges) {
    const first = doc.lineAt(range.from).number;
    const last = doc.lineAt(range.to).number;
    for (let n = first; n <= last; n += 1) cursorLines.add(n);
  }
  const visibleCursorLines = cursorLines;

  let inFence = false;

  for (let n = 1; n <= doc.lines; n += 1) {
    const line = doc.line(n);
    const { text, from } = line;

    // ---- 围栏代码块 ----
    if (FENCE.test(text)) {
      add(from, from, lineDeco.fence);
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      add(from, from, lineDeco.code);
      continue;
    }

    // ---- 光标所在行：只挂行级装饰（字号等），不隐藏任何符号 ----
    const isEditing = visibleCursorLines.has(n);
    const lineText = text;

    // 标题（行级永远生效，即使正在编辑——字号变化不会影响输入）
    const h = HEADING.exec(lineText);
    if (h) {
      add(from, from, lineDeco[`h${Math.min(h[1].length, 6)}`]);
      // 编辑行也隐藏 "# "，因为标题字号已经表达得很清楚；
      // 但光标行保留一个位置感更好的做法：只隐藏井号，空格留着
      if (!isEditing) {
        add(from, from + h[1].length, hideDeco);
        add(from + h[1].length, from + h[1].length + h[2].length, hideDeco);
      }
    }

    // 分隔线
    if (HR.test(lineText)) {
      add(from, from, lineDeco.hr);
      if (!isEditing) add(from, from + lineText.length, hideDeco);
      continue;
    }

    // 引用
    const q = QUOTE.exec(lineText);
    if (q) {
      add(from, from, lineDeco.quote);
      if (!isEditing) {
        add(from + q[1].length, from + q[1].length + q[2].length, hideDeco);
      }
    }

    // 表格行
    if (TABLE_ROW.test(lineText)) add(from, from, lineDeco.table);

    // 任务列表 / 无序列表 / 有序列表
    const task = TASK.exec(lineText);
    const bullet = task ? null : BULLET.exec(lineText);
    const ordered = task || bullet ? null : ORDERED.exec(lineText);

    /*
      列表处理对齐 Obsidian（用户 2026-12-11 要求）：
        · 有序列表的 "1." 是内容的一部分，**要显示**，不能像早先那样整段隐藏
          （早先隐藏后看起来就像没有序号的一堆文字）
        · 无序列表的 "-" 换成圆点，层级越深圆点越小、越淡
        · 层级用缩进层级换成 CSS 变量 --md-depth，交给样式决定缩进量
    */
    if (task) {
      const indent = Math.floor((task[1] || "").length / 2);
      add(from, from, lineDeco.task);
      addDepth(from, indent);
      if (!isEditing) {
        // 隐藏 "- " 与 "[ ]"，方框由伪元素画
        const p1 = from + task[1].length;
        add(p1, p1 + task[2].length + task[3].length, hideDeco);
        const p2 = p1 + task[2].length + task[3].length;
        add(p2, p2 + task[4].length, hideDeco);
      }
    } else if (bullet) {
      const indent = Math.floor((bullet[1] || "").length / 2);
      add(from, from, lineDeco.list);
      addDepth(from, indent);
      if (!isEditing) {
        // 只隐藏 "-" 这个符号，后面的空格留着当间距
        add(from + bullet[1].length, from + bullet[1].length + bullet[2].length, hideDeco);
      }
    } else if (ordered) {
      const indent = Math.floor((ordered[1] || "").length / 2);
      // 用 md-live-ordered 而不是 md-live-list：
      // md-live-list 会挂 "•" 伪元素，和序号叠在一起会变成 "• 1. xxx"
      add(from, from, lineDeco.ordered);
      addDepth(from, indent);
      // 序号（1. ）原样保留 —— Obsidian 就是显示序号的
    }

    // 内联样式
    if (!isEditing) {
      for (const item of inlineDecorations(from, lineText, -1, -1)) {
        add(item.from, item.to, item.deco);
      }
    } else {
      /*
        光标所在行：照样渲染内联样式（粗体变粗、代码变色），
        但标记符号改成"淡化"而不是"抹掉"——
        这样光标停在某行时不会突然跳出一堆 **，又能看清语法位置。
      */
      for (const rule of INLINE) {
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(lineText)) !== null) {
          const start = from + m.index;
          const end = start + m[0].length;
          const openEnd = start + rule.open;
          const closeStart = end - rule.close;
          if (closeStart <= openEnd) continue;
          add(openEnd, closeStart, Decoration.mark({ class: rule.cls }));
          // 两侧标记淡化显示
          add(start, openEnd, dimDeco);
          add(closeStart, end, dimDeco);
        }
      }

      // 行首标记（# / - / 1. / > / [ ]）同样淡化
      const lead = HEADING.exec(lineText) || TASK.exec(lineText)
        || BULLET.exec(lineText) || ORDERED.exec(lineText) || QUOTE.exec(lineText);
      if (lead && lead[0].length) {
        add(from, from + lead[0].length, dimDeco);
      }
    }
  }

  // 稳定排序：同 from 时按 to 递增（长的在前），避免交叉嵌套报错
  items.sort((a, b) => (a.from - b.from) || (a.to - b.to));

  const builder = new RangeSetBuilder();
  for (const item of items) {
    // 防御：跳过零宽或倒置区间，RangeSetBuilder 对这两类也会抛错
    if (item.to < item.from) continue;
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

/**
 * 即时渲染插件。
 * 注意 RangeSetBuilder 要求 add() 的 from 单调递增，
 * 所以上面所有 add 都按行顺序推进、同行内按位置先后进行。
 */
export const livePreview = ViewPlugin.fromClass(class {
  constructor(view) {
    this.decorations = buildDecorations(view);
  }

  update(update) {
    // 文档变了、选区变了、视口变了都要重算
    if (update.docChanged || update.selectionSet || update.viewportChanged) {
      this.decorations = buildDecorations(update.view);
    }
  }
}, {
  decorations: (plugin) => plugin.decorations,
  // 被 replace 掉的区间，光标横向移动时整段跳过，不会卡在隐藏字符里
  provide: (plugin) => EditorView.atomicRanges.of(
    (view) => view.plugin(plugin)?.decorations || Decoration.none,
  ),
});
