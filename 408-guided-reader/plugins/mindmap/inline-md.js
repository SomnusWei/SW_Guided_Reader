// 节点正文的行内 Markdown + @ 引用。
//
// 为什么只做行内：节点盒的高度决定布局，块级语法（标题、表格、代码块）会把盒子
// 撑得算不准。完整块级渲染放在右侧详情抽屉里，用宿主那套 marked + DOMPurify。
//
// 所有输出都用 DOM 构建，不拼 innerHTML —— 节点正文是用户手写内容，也是 @ 引用
// 携带的批注原文，走字符串拼接等于把 XSS 面留给插件。

export const REF_SOURCE = "@\\{([0-9a-fA-F-]{36})\\|([^}\\n]{0,200})\\}";
export const WIKI_SOURCE = "\\[\\[([^\\]\\n]{1,120})\\]\\]";
const INLINE = new RegExp(
  `${REF_SOURCE}`                     // 1,2 批注引用
  + `|${WIKI_SOURCE}`                 // 3 卡片双向链接 [[标题]]
  + "|\\*\\*([^*\\n]+)\\*\\*"        // 4 粗体
  + "|`([^`\\n]+)`"                   // 5 行内代码
  + "|~~([^~\\n]+)~~"                 // 6 删除线
  + "|\\*([^*\\n]+)\\*",              // 7 斜体
  "g",
);

export function parseRefs(text) {
  const found = [];
  const seen = new Set();
  const pattern = new RegExp(REF_SOURCE, "g");
  for (const match of String(text || "").matchAll(pattern)) {
    const id = match[1].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    found.push({ id, label: match[2] || "", start: match.index, end: match.index + match[0].length });
  }
  return found;
}

/** 卡片间 [[标题]] 链接：按标题文本解析，重名时由调用方取第一张。 */
export function parseWikiLinks(text) {
  const found = [];
  const seen = new Set();
  for (const match of String(text || "").matchAll(new RegExp(WIKI_SOURCE, "g"))) {
    const label = match[1].trim();
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    found.push({ label, start: match.index, end: match.index + match[0].length });
  }
  return found;
}

export function renderInline(text, { onRef = null, onWiki = null, empty = "" } = {}) {
  const fragment = document.createDocumentFragment();
  const source = String(text ?? "");
  if (!source.trim()) {
    if (empty) {
      const hint = document.createElement("span");
      hint.className = "mm-node-empty";
      hint.textContent = empty;
      fragment.append(hint);
    }
    return fragment;
  }
  const lines = source.split("\n");
  lines.forEach((line, index) => {
    if (index > 0) fragment.append(document.createElement("br"));
    appendLine(fragment, line, onRef, onWiki);
  });
  return fragment;
}

function appendLine(parent, line, onRef, onWiki) {
  let cursor = 0;
  for (const match of line.matchAll(INLINE)) {
    if (match.index > cursor) {
      parent.append(document.createTextNode(line.slice(cursor, match.index)));
    }
    parent.append(decorate(match, onRef, onWiki));
    cursor = match.index + match[0].length;
  }
  if (cursor < line.length) {
    parent.append(document.createTextNode(line.slice(cursor)));
  }
}

function decorate(match, onRef, onWiki) {
  if (match[1]) {
    const chip = document.createElement("span");
    chip.className = "mm-ref";
    chip.dataset.ann = match[1].toLowerCase();
    chip.setAttribute("role", "button");
    chip.setAttribute("tabindex", "0");
    chip.title = "跳到这条批注";
    chip.textContent = match[2] || "引用";
    if (typeof onRef === "function") {
      const fire = (event) => {
        event.preventDefault();
        event.stopPropagation();
        onRef(match[1].toLowerCase());
      };
      chip.addEventListener("click", fire);
      chip.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") fire(event);
      });
    }
    return chip;
  }
  if (match[3]) {
    const chip = document.createElement("span");
    chip.className = "mm-wiki";
    chip.dataset.wiki = match[3];
    chip.setAttribute("role", "button");
    chip.setAttribute("tabindex", "0");
    chip.title = `跳到卡片：${match[3]}`;
    chip.textContent = match[3];
    if (typeof onWiki === "function") {
      const fire = (event) => {
        event.preventDefault();
        event.stopPropagation();
        onWiki(match[3]);
      };
      chip.addEventListener("click", fire);
      chip.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") fire(event);
      });
    }
    return chip;
  }
  const tag = match[4] ? "strong" : match[5] ? "code" : match[6] ? "del" : "em";
  const element = document.createElement(tag);
  element.textContent = match[4] || match[5] || match[6] || match[7] || "";
  return element;
}

// 正在输入的 @ 提及：光标前最后一个 @ 之后不能有空格、换行或右花括号。
// @ 前面紧跟英文/数字时按邮箱处理（user@host），不弹候选——中文前面正常触发。
export function activeMention(text, caret) {
  const before = String(text || "").slice(0, Math.max(0, caret));
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  const tail = before.slice(at + 1);
  if (tail.length > 24) return null;
  if (/[\s}\n@]/.test(tail)) return null;
  const previous = at > 0 ? before[at - 1] : "";
  if (/[A-Za-z0-9._%+-]/.test(previous)) return null;
  return { start: at, query: tail };
}

export function insertRef(text, mention, ref) {
  const source = String(text ?? "");
  const label = String(ref.label || "").replace(/[}\n]/g, " ").trim();
  const page = Number.isFinite(Number(ref.page)) ? `p.${Number(ref.page) + 1}` : "";
  const shown = label && page ? `${label} ${page}` : (label || page || "引用");
  const marker = `@{${ref.id}|${shown}}`;
  const caret = mention ? mention.start : source.length;
  const end = mention ? Math.min(source.length, mention.start + 1 + mention.query.length) : source.length;
  const next = source.slice(0, caret) + marker + source.slice(end);
  return { text: next, caret: caret + marker.length };
}

export function plainPreview(text, limit = 40) {
  const source = String(text || "")
    .replace(new RegExp(REF_SOURCE, "g"), (_all, _id, label) => label || "引用")
    .replace(new RegExp(WIKI_SOURCE, "g"), (_all, label) => label)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return source.length > limit ? `${source.slice(0, limit)}…` : source;
}
