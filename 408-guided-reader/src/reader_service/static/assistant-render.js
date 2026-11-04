import { marked } from "/vendor/marked.esm.js";
import createDOMPurify from "/vendor/purify.es.mjs";
import katex from "/vendor/katex.mjs";

const MAX_RENDER_CHARS = 50_000;
const MAX_MATH_SEGMENTS = 64;
const MAX_TEX_CHARS = 4_000;
const purifier = createDOMPurify(window);

const renderer = new marked.Renderer();
renderer.html = ({ text }) => escapeHtml(text);
renderer.link = function link({ tokens }) {
  return this.parser.parseInline(tokens);
};
renderer.image = ({ text }) => escapeHtml(text || "");

marked.setOptions({
  async: false,
  breaks: false,
  gfm: true,
  renderer,
});

export function renderAssistantAnswer(element, rawAnswer, citations = null) {
  const raw = String(rawAnswer ?? "");
  const bounded = Array.from(raw).slice(0, MAX_RENDER_CHARS).join("");
  const prepared = prepareMarkdownAndMath(bounded);
  const parsed = marked.parse(prepared.markdown);
  const template = document.createElement("template");
  template.innerHTML = parsed;
  replaceMathPlaceholders(template.content, prepared.math);
  const clean = purifier.sanitize(template.content, {
    RETURN_DOM_FRAGMENT: true,
    ALLOW_DATA_ATTR: true,
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "img", "a"],
    FORBID_ATTR: ["href", "src", "srcset"],
  });
  annotateSourceText(clean, bounded);
  // 出处 chip 必须在区间标注之后插入：annotateSourceText 只处理纯文本节点，
  // 先插按钮会让它把 chip 当成可见文本去映射源码区间（映射全错）。
  if (Array.isArray(citations) && citations.length) {
    enhanceCitations(clean, citations);
  }
  element.replaceChildren(clean);
  if (Array.from(raw).length > MAX_RENDER_CHARS) {
    const notice = document.createElement("p");
    notice.className = "assistant-render-limit";
    notice.textContent = "回答过长，已限制本次渲染范围。";
    element.append(notice);
  }
}

const CITATION_PATTERN = /\[(\d{1,2})\]/g;

function citationTitle(citation) {
  const heading = String(citation?.heading || "").split(" > ").filter(Boolean).join(" · ");
  const title = citation?.title ? `《${citation.title}》` : "";
  return [title, heading].filter(Boolean).join(" · ") || "教材原文";
}

// 把回答里的 [1][2] 变成可点小标。chip 的文字保留方括号（textContent 与
// 原文一致），否则摘录时 renderedSelectionToRaw 的"可见文本一致性"校验会失败，
// 用户选一段带引用的回答就存不进笔记了。
export function enhanceCitations(root, citations) {
  const max = citations.length;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || node.nodeValue.indexOf("[") < 0) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("code, pre, .katex, .assistant-citation")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);
  let inserted = 0;
  for (const node of targets) {
    const text = node.nodeValue;
    CITATION_PATTERN.lastIndex = 0;
    const parts = [];
    let last = 0;
    let match;
    while ((match = CITATION_PATTERN.exec(text))) {
      const index = Number(match[1]);
      if (index < 1 || index > max) continue;
      if (match.index > last) parts.push(text.slice(last, match.index));
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "assistant-citation";
      chip.dataset.citationIndex = String(index);
      chip.dataset.chunkId = String(citations[index - 1]?.chunk_id ?? "");
      chip.textContent = match[0];
      chip.title = citationTitle(citations[index - 1]);
      chip.setAttribute("aria-label", `查看出处 ${index}：${chip.title}`);
      parts.push(chip);
      last = match.index + match[0].length;
      inserted += 1;
    }
    if (!parts.length) continue;
    if (last < text.length) parts.push(text.slice(last));
    const fragment = document.createDocumentFragment();
    for (const part of parts) {
      fragment.append(typeof part === "string" ? document.createTextNode(part) : part);
    }
    node.parentNode.replaceChild(fragment, node);
  }
  return inserted;
}

export function renderedSelectionToRaw(range, answerElement) {
  if (!range || !answerElement || !answerElement.contains(range.commonAncestorContainer)) {
    return null;
  }
  const blocked = answerElement.querySelectorAll("[data-assistant-unselectable='true']");
  if (Array.from(blocked).some((element) => range.intersectsNode(element))) {
    return { blocked: true, reason: "当前暂不支持直接选择公式或代码继续解释。" };
  }
  const mapped = Array.from(answerElement.querySelectorAll(".assistant-source-text"))
    .filter((element) => range.intersectsNode(element))
    .map((element) => selectedMappedPart(range, element))
    .filter((part) => part && part.text.length > 0);
  if (mapped.length === 0) return null;
  trimMappedParts(mapped);
  const selectedText = mapped.map((part) => part.text).join("");
  if (!selectedText || selectedText.trim() !== selectedText) return null;
  const visible = range.toString().trim();
  if (visible.replace(/\s+/g, "") !== selectedText.replace(/\s+/g, "")) return null;
  return {
    blocked: false,
    selectedText,
    sourceSpans: mapped.map((part) => ({ start: part.rawStart, end: part.rawEnd })),
    startOffset: mapped[0].rawStart,
    endOffset: mapped.at(-1).rawEnd,
  };
}

// 把渲染后的选区还原成 markdown：源码区间映射（renderedSelectionToRaw）只能
// 覆盖可见文本，**、#、| 等结构性标记不在任何文本节点里，切片必然丢格式。
// 这里直接对 range.cloneContents() 的 DOM 片段反向序列化，让「所选内容存为
// 笔记」保留与原回答一致的排版。仅处理纯文本可对应的结构；公式/代码块在
// 外层已按不可选拦截，理论上不会进入片段，兜底跳过。
export function selectionToMarkdown(range, answerElement) {
  if (!range || !answerElement || !answerElement.contains(range.commonAncestorContainer)) {
    return null;
  }
  const blocked = answerElement.querySelectorAll("[data-assistant-unselectable='true']");
  if (Array.from(blocked).some((element) => range.intersectsNode(element))) return null;
  let blocks;
  try {
    blocks = serializeBlocks(range.cloneContents());
  } catch {
    return null;
  }
  const markdown = blocks.join("\n\n").trim();
  return markdown || null;
}

function collapseSpaces(value) {
  return value.replace(/[ \t\r\n\f]+/g, " ");
}

function serializeBlocks(parent) {
  const blocks = [];
  for (const node of parent.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = collapseSpaces(node.data).trim();
      if (text) blocks.push(text);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = node.tagName;
    if (tag === "P" || tag === "DIV") {
      const text = inlineText(node);
      if (text) blocks.push(text);
    } else if (/^H[1-6]$/.test(tag)) {
      const text = inlineText(node);
      if (text) blocks.push(`${"#".repeat(Number(tag.slice(1)))} ${text}`);
    } else if (tag === "UL" || tag === "OL") {
      const lines = listLines(node, "");
      if (lines.length) blocks.push(lines.join("\n"));
    } else if (tag === "BLOCKQUOTE") {
      const inner = serializeBlocks(node).join("\n\n");
      if (inner) {
        blocks.push(inner.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n"));
      }
    } else if (tag === "TABLE") {
      const table = tableMarkdown(node);
      if (table) blocks.push(table);
    } else if (tag === "HR") {
      blocks.push("---");
    } else if (tag === "PRE") {
      blocks.push(`\`\`\`\n${node.textContent.replace(/\n+$/, "")}\n\`\`\``);
    } else if (node.dataset.assistantUnselectable === "true") {
      continue;
    } else {
      blocks.push(...serializeBlocks(node));
    }
  }
  return blocks;
}

function listLines(list, indent) {
  const lines = [];
  let index = 0;
  for (const item of list.children) {
    if (item.tagName !== "LI") continue;
    index += 1;
    const parts = [];
    const nested = [];
    for (const child of item.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = collapseSpaces(child.data).trim();
        if (text) parts.push(text);
      } else if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      } else if (child.tagName === "UL" || child.tagName === "OL") {
        nested.push(child);
      } else if (child.tagName === "P" || child.tagName === "DIV") {
        const text = inlineText(child);
        if (text) parts.push(text);
      } else if (child.tagName === "BLOCKQUOTE" || child.tagName === "TABLE" || child.tagName === "PRE") {
        continue;
      } else {
        const text = inlineSerialize(child).trim();
        if (text) parts.push(text);
      }
    }
    const prefix = list.tagName === "OL" ? `${index}. ` : "- ";
    if (parts.length) lines.push(`${indent}${prefix}${parts.join(" ")}`);
    for (const sub of nested) lines.push(...listLines(sub, `${indent}  `));
  }
  return lines;
}

function tableMarkdown(table) {
  const rows = [];
  for (const section of table.children) {
    if (section.tagName === "TR") rows.push(section);
    else if (section.tagName === "THEAD" || section.tagName === "TBODY" || section.tagName === "TFOOT") {
      for (const tr of section.children) if (tr.tagName === "TR") rows.push(tr);
    }
  }
  if (!rows.length) return "";
  const cellsOf = (tr) => Array.from(tr.children)
    .filter((cell) => cell.tagName === "TD" || cell.tagName === "TH")
    .map((cell) => inlineText(cell).replaceAll("|", "\\|") || " ");
  const body = rows.map(cellsOf).filter((row) => row.length > 0);
  if (!body.length) return "";
  const hasHeader = Boolean(table.querySelector("thead")) || rows[0].querySelector("th");
  if (!hasHeader) {
    // 选区从表体开始、表头没被选中：GFM 必须有表头行，补一行空表头
    body.unshift(body[0].map(() => " "));
  }
  const columns = Math.max(...body.map((row) => row.length));
  const normalize = (row) => {
    while (row.length < columns) row.push(" ");
    return `| ${row.join(" | ")} |`;
  };
  const [head, ...rest] = body;
  const separator = `| ${Array.from({length: columns}, () => "---").join(" | ")} |`;
  return [normalize(head), separator, ...rest.map(normalize)].join("\n");
}

function inlineText(node) {
  let out = "";
  for (const child of node.childNodes) out += inlineSerialize(child);
  return collapseSpaces(out).trim();
}

function inlineSerialize(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.data.replace(/\s+/g, " ");
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  if (node.dataset.assistantUnselectable === "true" || node.tagName === "PRE") return "";
  if (node.tagName === "BR") return " ";
  const inner = () => {
    let out = "";
    for (const child of node.childNodes) out += inlineSerialize(child);
    return out;
  };
  const tag = node.tagName;
  if (tag === "STRONG" || tag === "B") {
    const text = collapseSpaces(inner()).trim();
    return text ? `**${text}**` : "";
  }
  if (tag === "EM" || tag === "I") {
    const text = collapseSpaces(inner()).trim();
    return text ? `*${text}*` : "";
  }
  if (tag === "DEL" || tag === "S") {
    const text = collapseSpaces(inner()).trim();
    return text ? `~~${text}~~` : "";
  }
  if (tag === "CODE") {
    const text = inner();
    return text ? `\`${text.replace(/`/g, "'")}\`` : "";
  }
  return inner();
}

export function prepareMarkdownAndMath(raw) {
  const nonce = `ASSISTANT_${crypto.randomUUID().replaceAll("-", "")}`;
  const code = [];
  const math = [];
  let protectedText = "";
  let index = 0;
  while (index < raw.length) {
    const codeToken = codeAt(raw, index);
    if (codeToken) {
      const placeholder = `${nonce}_CODE_${code.length}_END`;
      code.push({ placeholder, source: raw.slice(index, codeToken.end) });
      protectedText += placeholder;
      index = codeToken.end;
      continue;
    }
    const mathToken = math.length < MAX_MATH_SEGMENTS ? mathAt(raw, index) : null;
    if (mathToken && Array.from(mathToken.tex).length <= MAX_TEX_CHARS) {
      const placeholder = `${nonce}_MATH_${math.length}_END`;
      math.push({
        placeholder,
        tex: mathToken.tex,
        display: mathToken.display,
        rawStart: codePointLength(raw.slice(0, index)),
        rawEnd: codePointLength(raw.slice(0, mathToken.end)),
      });
      protectedText += placeholder;
      index = mathToken.end;
      continue;
    }
    protectedText += raw[index];
    index += 1;
  }
  let markdown = escapeHtml(protectedText);
  for (const token of code) markdown = markdown.replaceAll(token.placeholder, token.source);
  // 行首引用标记还原：escapeHtml 会把 ">" 变成 "&gt;"，破坏 markdown 引用块语法；
  // 只还原行首的引用标记（含嵌套），内联的 < > 仍保持转义，安全性不变
  markdown = markdown.replace(/^((?:[ \t]*&gt;[ \t]?)+)/gm, (lead) =>
    lead.replaceAll("&gt;", ">"),
  );
  return { markdown, math };
}

function codeAt(raw, start) {
  if (raw.startsWith("```", start)) {
    const closing = raw.indexOf("```", start + 3);
    return { end: closing < 0 ? raw.length : closing + 3 };
  }
  if (raw[start] !== "`") return null;
  let ticks = 1;
  while (raw[start + ticks] === "`") ticks += 1;
  const delimiter = "`".repeat(ticks);
  const closing = raw.indexOf(delimiter, start + ticks);
  return closing < 0 ? null : { end: closing + ticks };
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
  if (raw[start] === "$" && raw[start + 1] !== "$" && !isEscaped(raw, start)) {
    const closing = findUnescaped(raw, "$", start + 1, true);
    if (closing >= 0) return {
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

function replaceMathPlaceholders(root, mathTokens) {
  const textNodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const textNode of textNodes) {
    const token = mathTokens.find((candidate) => textNode.data.includes(candidate.placeholder));
    if (!token) continue;
    const fragment = document.createDocumentFragment();
    let remaining = textNode.data;
    while (remaining.length > 0) {
      const next = mathTokens
        .map((candidate) => ({ candidate, index: remaining.indexOf(candidate.placeholder) }))
        .filter((entry) => entry.index >= 0)
        .sort((left, right) => left.index - right.index)[0];
      if (!next) {
        fragment.append(document.createTextNode(remaining));
        break;
      }
      if (next.index > 0) fragment.append(document.createTextNode(remaining.slice(0, next.index)));
      fragment.append(renderMath(next.candidate));
      remaining = remaining.slice(next.index + next.candidate.placeholder.length);
    }
    textNode.replaceWith(fragment);
  }
}

function renderMath(token) {
  const wrapper = document.createElement("span");
  wrapper.className = token.display ? "assistant-math assistant-math-block" : "assistant-math";
  wrapper.dataset.assistantMath = "true";
  wrapper.dataset.assistantUnselectable = "true";
  wrapper.dataset.assistantRawStart = String(token.rawStart);
  wrapper.dataset.assistantRawEnd = String(token.rawEnd);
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

function annotateSourceText(root, raw) {
  const rawCharacters = Array.from(raw);
  let cursor = 0;
  function visit(node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.dataset.assistantMath === "true") {
        cursor = Math.max(cursor, Number(node.dataset.assistantRawEnd));
        return;
      }
      if (node.matches("pre, code")) {
        node.dataset.assistantUnselectable = "true";
        const found = findCharacters(rawCharacters, Array.from(node.textContent), cursor);
        if (found >= 0) cursor = found + Array.from(node.textContent).length;
        return;
      }
    }
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.data || /^\s+$/.test(node.data)) return;
      const textCharacters = Array.from(node.data);
      const found = findCharacters(rawCharacters, textCharacters, cursor);
      if (found < 0) return;
      const span = document.createElement("span");
      span.className = "assistant-source-text";
      span.dataset.assistantSourceStart = String(found);
      span.dataset.assistantSourceEnd = String(found + textCharacters.length);
      node.replaceWith(span);
      span.append(node);
      cursor = found + textCharacters.length;
      return;
    }
    for (const child of Array.from(node.childNodes)) visit(child);
  }
  visit(root);
}

// 该 span 内可能混入引用 chip（<button>），所以不能再假设 firstChild 是文本节点。
// chip 的 textContent 与原文的 "[n]" 完全一致，因此用 textContent 当文本源、
// 用 Range 量偏移，映射结果与插入 chip 之前完全相同。
function offsetWithin(element, container, offset) {
  if (!element.contains(container)) return null;
  const probe = document.createRange();
  probe.selectNodeContents(element);
  try {
    if (container.nodeType === Node.TEXT_NODE) probe.setEnd(container, offset);
    else probe.setEnd(container, offset);
  } catch (error) {
    return null;
  }
  return Array.from(probe.toString()).length;
}

function selectedMappedPart(range, element) {
  const full = element.textContent || "";
  if (!full) return null;
  const characters = Array.from(full);
  let start = 0;
  let end = characters.length;
  if (element.contains(range.startContainer)) {
    const found = offsetWithin(element, range.startContainer, range.startOffset);
    if (found === null) return null;
    start = found;
  }
  if (element.contains(range.endContainer)) {
    const found = offsetWithin(element, range.endContainer, range.endOffset);
    if (found === null) return null;
    end = found;
  }
  if (end <= start) return null;
  const rawBase = Number(element.dataset.assistantSourceStart);
  return {
    text: characters.slice(start, end).join(""),
    rawStart: rawBase + start,
    rawEnd: rawBase + end,
  };
}

function trimMappedParts(parts) {
  while (parts.length && !parts[0].text.trim()) parts.shift();
  while (parts.length && !parts.at(-1).text.trim()) parts.pop();
  if (!parts.length) return;
  const leading = parts[0].text.length - parts[0].text.trimStart().length;
  const trailing = parts.at(-1).text.length - parts.at(-1).text.trimEnd().length;
  if (leading) {
    const count = codePointLength(parts[0].text.slice(0, leading));
    parts[0].text = parts[0].text.trimStart();
    parts[0].rawStart += count;
  }
  if (trailing) {
    const count = codePointLength(parts.at(-1).text.slice(-trailing));
    parts.at(-1).text = parts.at(-1).text.trimEnd();
    parts.at(-1).rawEnd -= count;
  }
}

function findCharacters(source, target, start) {
  if (target.length === 0) return start;
  outer: for (let index = start; index <= source.length - target.length; index += 1) {
    for (let offset = 0; offset < target.length; offset += 1) {
      if (source[index + offset] !== target[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

function codePointLength(value) {
  return Array.from(value).length;
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
