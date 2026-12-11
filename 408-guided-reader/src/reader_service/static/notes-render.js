// 笔记预览渲染管线：源码 → 预提取（mermaid 围栏 / 数学段 / 代码围栏）→
// 独立 Marked 实例（GFM）→ highlight.js 代码高亮 → DOMPurify 净化 →
// 占位符回填 KaTeX 公式 → mermaid 异步出图。
// 与 assistant-render 完全解耦：笔记是用户自己的内容，允许链接与图片，
// 也不做引用标注；marked 用独立实例，避免污染问答侧的全局配置。
import { Marked } from "/vendor/marked.esm.js";
import createDOMPurify from "/vendor/purify.es.mjs";
import katex from "/vendor/katex.mjs";
import hljs from "/vendor/highlight/highlight.esm.js";

const MAX_RENDER_CHARS = 100_000;
const MAX_MATH_SEGMENTS = 64;
const MAX_TEX_CHARS = 4_000;
const MAX_HLJS_CHARS = 20_000;

const purifier = createDOMPurify(window);

/* ------------------------------ 扫描：切块保护 ------------------------------ */

const NONCE_PREFIX = "MDNOTE_";

// 单遍扫描：mermaid 围栏与数学段抽成占位符；普通代码围栏加保护占位，
// 让 escapeHtml 不碰原文（渲染前再还原）。
function scanSource(raw) {
  const nonce = `${NONCE_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`;
  const code = [];
  const math = [];
  const mermaids = [];
  let markdown = "";
  let index = 0;
  while (index < raw.length) {
    const fence = fenceAt(raw, index);
    if (fence) {
      const info = fence.info.trim().toLowerCase();
      if (info === "mermaid") {
        // 整段抽走：渲染时交给 mermaid，语法错误时显示源码
        const body = fence.body;
        const placeholder = `${nonce}_MERMAID_${mermaids.length}_END`;
        mermaids.push({ placeholder, source: body });
        markdown += `${placeholder}`;
        index = fence.end;
        continue;
      }
      const placeholder = `${nonce}_CODE_${code.length}_END`;
      code.push({ placeholder, source: raw.slice(index, fence.end) });
      markdown += placeholder;
      index = fence.end;
      continue;
    }
    const mathToken = math.length < MAX_MATH_SEGMENTS ? mathAt(raw, index) : null;
    if (mathToken && Array.from(mathToken.tex).length <= MAX_TEX_CHARS) {
      const placeholder = `${nonce}_MATH_${math.length}_END`;
      math.push({ placeholder, tex: mathToken.tex, display: mathToken.display });
      markdown += placeholder;
      index = mathToken.end;
      continue;
    }
    markdown += raw[index];
    index += 1;
  }
  return { nonce, code, math, mermaids, markdown };
}

function fenceAt(raw, start) {
  if (!raw.startsWith("```", start)) return null;
  const lineEnd = raw.indexOf("\n", start);
  if (lineEnd < 0) return { info: raw.slice(start + 3), body: "", end: raw.length };
  const info = raw.slice(start + 3, lineEnd);
  const closing = raw.indexOf("\n```", lineEnd);
  if (closing < 0) {
    return { info, body: raw.slice(lineEnd + 1), end: raw.length };
  }
  return { info, body: raw.slice(lineEnd + 1, closing), end: closing + 4 };
}

function mathAt(raw, start) {
  if (raw.startsWith("$$", start) && !isEscaped(raw, start)) {
    const closing = findUnescaped(raw, "$$", start + 2);
    if (closing >= 0) return {
      tex: raw.slice(start + 2, closing).trim(), display: true, end: closing + 2,
    };
  }
  for (const [open, close, display] of [["\\[", "\\]", true], ["\\(", "\\)", false]]) {
    if (!raw.startsWith(open, start) || isEscaped(raw, start)) continue;
    const closing = findUnescaped(raw, close, start + open.length);
    if (closing >= 0) return {
      tex: raw.slice(start + open.length, closing).trim(),
      display,
      end: closing + close.length,
    };
  }
  if (raw[start] === "$" && raw[start + 1] !== "$" && !isEscaped(raw, start)
    && raw[start + 1] !== " ") {
    const closing = findUnescaped(raw, "$", start + 1, true);
    if (closing >= 0 && closing > start + 1) return {
      tex: raw.slice(start + 1, closing).trim(), display: false, end: closing + 1,
    };
  }
  return null;
}

function findUnescaped(raw, delimiter, start, stopAtNewline = false) {
  let cursor = start;
  while (cursor < raw.length) {
    if (stopAtNewline && raw[cursor] === "\n") return -1;
    const found = raw.indexOf(delimiter, cursor);
    if (found < 0 || (stopAtNewline && raw.slice(cursor, found).includes("\n"))) return -1;
    if (!isEscaped(raw, found)) return found;
    cursor = found + delimiter.length;
  }
  return -1;
}

function isEscaped(raw, index) {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && raw[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/* ------------------------------ marked 实例 ------------------------------ */

let taskCounter = 0;
const instance = new Marked({ gfm: true, breaks: false });
instance.use({
  renderer: {
    // 代码块走 highlight.js；未知语言退回纯转义
    code({ text, lang }) {
      const language = (lang || "").trim().split(/\s+/)[0].toLowerCase();
      let body;
      if (language && Array.from(text).length <= MAX_HLJS_CHARS && hljs.getLanguage(language)) {
        try {
          body = hljs.highlight(text, { language, ignoreIllegals: true }).value;
        } catch (_error) {
          body = escapeHtml(text);
        }
      } else {
        body = escapeHtml(text);
      }
      const cls = language ? ` class="language-${escapeHtml(language)}"` : "";
      return `<pre><code${cls}>${body}\n</code></pre>`;
    },
    // 任务清单：自定义 checkbox（带序号，渲染后绑定点击回写源码）
    listitem(item) {
      const inner = this.parser.parse(item.tokens);
      if (!item.task) return `<li>${inner}</li>`;
      const box = `<input type="checkbox" data-task-index="${taskCounter}"${item.checked ? " checked" : ""}>`;
      return `<li class="task-list-item">${box}${inner}</li>`;
    },
    // 链接：外链加 target，走净化白名单
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const safe = safeUrl(href);
      if (!safe) return text;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(safe)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
  },
});

function safeUrl(href) {
  const text = String(href ?? "").trim();
  if (/^(https?:|mailto:)/i.test(text)) return text;
  if (/^#/.test(text)) return text; // 文内锚点，无外泄
  return null;
}

/* ------------------------------ 净化 ------------------------------ */

function sanitizeFragment(content) {
  return purifier.sanitize(content, {
    RETURN_DOM_FRAGMENT: true,
    // data 属性必须保留：任务清单回写序号（data-task-index）与 mermaid 源码
    // （data-mermaid-source）都挂在 data-* 上，剥掉这两个功能就失效。
    ALLOW_DATA_ATTR: true,
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "base", "meta", "link"],
    FORBID_ATTR: ["srcset", "background", "formaction"],
  });
}

/* ------------------------------ 占位回填 ------------------------------ */

function fillPlaceholders(root, { math, mermaids }, { onlyMath = false, onlyMermaid = false } = {}) {
  // 分两趟调用：第一趟只放公式（可安全过净化），
  // 第二趟（净化后）只放 mermaid，避免 data-mermaid-source 被剥掉。
  const mathList = onlyMermaid ? [] : math;
  const mermaidList = onlyMath ? [] : mermaids;
  const textNodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const textNode of textNodes) {
    if (!textNode.data.includes(NONCE_PREFIX)) continue;
    const fragment = document.createDocumentFragment();
    let remaining = textNode.data;
    while (remaining.length > 0) {
      const next = [
        ...mathList.map((candidate) => ({ kind: "math", candidate, index: remaining.indexOf(candidate.placeholder) })),
        ...mermaidList.map((candidate) => ({ kind: "mermaid", candidate, index: remaining.indexOf(candidate.placeholder) })),
      ]
        .filter((entry) => entry.index >= 0)
        .sort((left, right) => left.index - right.index)[0];
      if (!next) {
        fragment.append(document.createTextNode(remaining));
        break;
      }
      if (next.index > 0) fragment.append(document.createTextNode(remaining.slice(0, next.index)));
      if (next.kind === "math") {
        fragment.append(renderMath(next.candidate));
      } else {
        fragment.append(renderMermaidShell(next.candidate));
      }
      remaining = remaining.slice(next.index + next.candidate.placeholder.length);
    }
    textNode.replaceWith(fragment);
  }
}

function renderMath(token) {
  const wrapper = document.createElement("span");
  wrapper.className = token.display ? "note-math note-math-block" : "note-math";
  wrapper.innerHTML = katex.renderToString(token.tex, {
    displayMode: token.display,
    throwOnError: false,
    trust: false,
    strict: "warn",
    maxExpand: 1_000,
    maxSize: 20,
    output: "html",
  });
  return wrapper;
}

function renderMermaidShell(token) {
  const wrapper = document.createElement("div");
  wrapper.className = "note-mermaid";
  wrapper.dataset.mermaidSource = token.source;
  const pre = document.createElement("pre");
  pre.className = "note-mermaid-source";
  pre.textContent = token.source;
  wrapper.append(pre);
  return wrapper;
}

/* ------------------------------ mermaid ------------------------------ */

let mermaidModule = null;
let mermaidTheme = null;

function currentTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "default";
}

async function ensureMermaid() {
  if (!mermaidModule) {
    mermaidModule = (await import("/vendor/mermaid/mermaid.esm.js")).default;
  }
  const theme = currentTheme();
  if (theme !== mermaidTheme) {
    mermaidModule.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme,
      fontFamily: "var(--font-ui, sans-serif)",
    });
    mermaidTheme = theme;
  }
  return mermaidModule;
}

// 渲染预览里所有未出图的 mermaid 块；失败时保留源码 + 错误提示。
export async function renderMermaidBlocks(root) {
  const shells = Array.from(root.querySelectorAll(".note-mermaid[data-mermaid-source]"));
  for (const shell of shells) {
    const source = shell.dataset.mermaidSource;
    if (!source.trim()) continue;
    try {
      const mermaid = await ensureMermaid();
      const id = `mmd-${crypto.randomUUID().replaceAll("-", "")}`;
      const { svg } = await mermaid.render(id, source);
      const clean = purifier.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ["foreignObject"],
        ADD_ATTR: ["data-mermaid-source"],
      });
      shell.innerHTML = clean;
      shell.classList.remove("mermaid-error");
      delete shell.dataset.mermaidError;
    } catch (error) {
      shell.classList.add("mermaid-error");
      shell.dataset.mermaidError = String(error?.message || error || "渲染失败");
      const note = shell.querySelector(".mermaid-error-note")
        ?? document.createElement("p");
      note.className = "mermaid-error-note";
      note.textContent = `Mermaid 语法错误：${String(error?.message || error || "渲染失败")}`;
      const pre = shell.querySelector(".note-mermaid-source");
      if (pre && pre.nextElementSibling !== note) pre.after(note);
    }
  }
}

/* ------------------------------ 任务清单回写 ------------------------------ */

// 把源码里第 index 个任务（DOM 顺序与源码顺序一致）的勾选状态翻转。
export function toggleTaskInSource(source, index) {
  const pattern = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/gm;
  let seen = 0;
  return source.replace(pattern, (whole, lead, mark, tail) => {
    if (seen !== index) {
      seen += 1;
      return whole;
    }
    seen += 1;
    return `${lead}${mark === " " ? "x" : " "}${tail}`;
  });
}

/* ------------------------------ 主入口 ------------------------------ */

// 同步渲染：公式/代码/表格/任务清单立即出；mermaid 先占位。
export function renderPreview(root, rawSource) {
  const raw = String(rawSource ?? "");
  const bounded = Array.from(raw).slice(0, MAX_RENDER_CHARS).join("");
  const scanned = scanSource(bounded);
  taskCounter = 0;
  let markdown = escapeHtml(scanned.markdown);
  for (const token of scanned.code) markdown = markdown.replaceAll(token.placeholder, token.source);
  // 行首引用标记还原：escapeHtml 会把 ">" 变成 "&gt;" 破坏引用块语法
  markdown = markdown.replace(/^((?:[ \t]*&gt;[ \t]?)+)/gm, (lead) =>
    lead.replaceAll("&gt;", ">"),
  );
  const html = instance.parse(markdown);
  const template = document.createElement("template");
  template.innerHTML = html;

  /*
    顺序很关键（2026-12-11 修）：
      原来是一次性 fillPlaceholders 全部回填，再统净化 ——
      结果 DOMPurify 把 .note-mermaid 上的 data-mermaid-source 剥掉了
      （即使设了 ALLOW_DATA_ATTR:true，RETURN_DOM_FRAGMENT 模式下对自定义
      data-* 仍可能丢），导致 renderMermaidBlocks 用
      querySelector('.note-mermaid[data-mermaid-source]') 一个都找不到，
      mermaid 就一直原样显示源码、也不报错。

    改法：先只回填数学（KaTeX 输出，可以过净化），
    净化完成后再单独插入 mermaid 容器（内容是纯文本 pre，本身安全，
    且必须在净化之后插入，才能保住 data-mermaid-source）。
  */
  /*
    三步走，绕开 DOMPurify 剥 data-* 的问题：

      1) 净化前把 mermaid 占位符换成一个带唯一 id 的空 <span>
         （id 用 data-* 以外的写法也不行，所以用 span + id 属性——
          DOMPurify 保留 id）
      2) 净化
      3) 净化后按 id 找到那个 span，替换成真正的 mermaid 容器

    直接用 fillPlaceholders 在净化后插是不行的：
    净化会重排文本节点，占位符字符串已经找不到了。
  */
  fillPlaceholders(template.content, scanned, { onlyMath: true });

  // 把剩余 mermaid 占位符替换成标记 span（净化前）
  const markerIds = [];
  {
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);
    for (const node of textNodes) {
      if (!node.data.includes(NONCE_PREFIX)) continue;
      const fragment = document.createDocumentFragment();
      let remaining = node.data;
      while (remaining.length > 0) {
        const hits = scanned.mermaids
          .map((m, i) => ({ m, i, index: remaining.indexOf(m.placeholder) }))
          .filter((h) => h.index >= 0)
          .sort((a, b) => a.index - b.index)[0];
        if (!hits) { fragment.append(document.createTextNode(remaining)); break; }
        if (hits.index > 0) fragment.append(document.createTextNode(remaining.slice(0, hits.index)));
        const span = document.createElement("span");
        const id = `mmd-ph-${hits.i}-${Math.random().toString(36).slice(2, 8)}`;
        span.id = id;
        markerIds.push({ id, source: hits.m.source });
        fragment.append(span);
        remaining = remaining.slice(hits.index + hits.m.placeholder.length);
      }
      node.replaceWith(fragment);
    }
  }

  const clean = sanitizeFragment(template.content);

  // 净化后按 id 换成 mermaid 容器
  for (const { id, source } of markerIds) {
    const span = clean.querySelector(`span[id="${id}"]`);
    if (!span) continue;
    span.replaceWith(renderMermaidShell({ source }));
  }
  // 任务清单 checkbox 保持可点
  for (const box of clean.querySelectorAll("input[data-task-index]")) {
    box.disabled = false;
  }
  root.replaceChildren(clean);
  if (Array.from(raw).length > MAX_RENDER_CHARS) {
    const notice = document.createElement("p");
    notice.className = "note-render-limit";
    notice.textContent = "笔记过长，仅渲染前 10 万字符。";
    root.append(notice);
  }
  return clean;
}

/* ------------------------------ 统计 ------------------------------ */

export function renderStats(source) {
  const text = String(source ?? "");
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (text.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, " ").match(/[A-Za-z0-9_'-]+/g) || []).length;
  const lines = text ? text.split("\n").length : 0;
  return { cjk, latin, lines, chars: Array.from(text).length };
}
