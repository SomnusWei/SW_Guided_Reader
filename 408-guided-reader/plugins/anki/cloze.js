// Anki 填空语法（{{c1::文字::提示}}）的纯函数集。
// 与服务端 src/reader_service/anki/cloze.py 同一口径——前端负责 toggle 与
// 预览的即时反馈，服务端存库/导出前再校验一遍兜底。

export const CLOZE_RE = /\{\{c(\d{1,2})::([^{}]*?)(?:::([^{}]*))?\}\}/g;

// toggleCloze 内部用：无全局标志（exec 不污染 lastIndex——全局正则的
// lastIndex 一旦被 exec 留脏，后续 matchAll 的克隆会从半截开始搜）
const CLOZE_AT = /^\{\{c(\d{1,2})::([^{}]*?)(?:::([^{}]*))?\}\}/;

/** 解析正文里出现的组号，升序去重。 */
export function clozeGroups(text) {
  if (typeof text !== "string") return [];
  const groups = new Set();
  for (const match of text.matchAll(CLOZE_RE)) {
    groups.add(Number(match[1]));
  }
  return [...groups].sort((a, b) => a - b);
}

/**
 * Alt+Q 的核心：对选中片段做挖空 toggle。
 * 返回 { text, start, end }（新全文 + 光标落点），不动 DOM。
 *  * 选中片段本身是一条完整挖空 → 解开（还原成内部文字）；
 *  * 选中片段在一条挖空的 body 之内（包裹后光标正落在这里）→ 解开外层；
 *  * 否则包成 {{cN::选中}}（N = group，默认 1）。
 */
export function toggleCloze(text, start, end, group = 1) {
  if (typeof text !== "string") throw new Error("正文必须是文本");
  const n = Math.max(1, Math.min(99, Number(group) || 1));
  if (end < start) [start, end] = [end, start];
  const selected = text.slice(start, end);

  // 情形一：选区本身就是完整挖空 → 直接解开
  const exact = selected.match(/^\{\{c(\d{1,2})::([^{}]*?)(?:::([^{}]*))?\}\}$/);
  if (exact) {
    const inner = exact[2];
    const innerStart = start + `{{c${exact[1]}::`.length;
    return {
      text: text.slice(0, start) + inner + text.slice(end),
      start: innerStart,
      end: innerStart + inner.length,
      unwrapped: true,
    };
  }

  // 情形二：选区（或其一部分）被某条挖空的 body 包着 → 解开那条挖空。
  // 这是包裹后立刻再按 Alt+Q 的场景：选区正落在 body 上，必须解开而不是
  // 再包一层 {{c1::{{c1::…}}}}。
  const openIdx = text.lastIndexOf("{{c", Math.max(start - 1, 0));
  if (openIdx !== -1) {
    const rest = CLOZE_AT.exec(text.slice(openIdx));
    if (rest) {
      const full = rest[0];
      const prefix = `{{c${rest[1]}::`;
      const innerStart = openIdx + prefix.length;
      const innerEnd = openIdx + full.length - 2; // 去掉尾部 }}
      if (start >= innerStart && end <= innerEnd) {
        const body = text.slice(innerStart, innerEnd);
        return {
          text: text.slice(0, openIdx) + body + text.slice(openIdx + full.length),
          start: innerStart,
          end: innerStart + body.length,
          unwrapped: true,
        };
      }
    }
  }

  if (!selected.trim()) throw new Error("请先选中要挖空的文字");
  if (selected.includes("{{") || selected.includes("}}")) {
    throw new Error("选区里已经有挖空标记，请先解开再重挖。");
  }
  const wrapped = `{{c${n}::${selected}}}`;
  return {
    text: text.slice(0, start) + wrapped + text.slice(end),
    start: start + `{{c${n}::`.length,
    end: start + `{{c${n}::`.length + selected.length,
    unwrapped: false,
  };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * 预览渲染（Anki 语义）：
 *  * front：该组挖空 → <mark>提示或「…」</mark>；其他组照常显示内容；
 *  * back：全部挖空展开内容，本组高亮。
 * 返回 [{ group, front, back }]，组号为空时返回 []。
 */
export function renderPreview(text) {
  const groups = clozeGroups(text);
  return groups.map((group) => {
    let front = "";
    let back = "";
    let last = 0;
    for (const match of text.matchAll(CLOZE_RE)) {
      const [full, g, body, hint = ""] = match;
      const index = match.index;
      front += escapeHtml(text.slice(last, index));
      back += escapeHtml(text.slice(last, index));
      if (Number(g) === group) {
        front += `<mark>${escapeHtml(hint || "……")}</mark>`;
        back += `<mark class="ans"><u>${escapeHtml(body)}</u></mark>`;
      } else {
        front += escapeHtml(body);
        back += escapeHtml(body);
      }
      last = index + full.length;
    }
    front += escapeHtml(text.slice(last));
    back += escapeHtml(text.slice(last));
    return { group, front, back };
  });
}

/** 服务端同款校验（预保存提示用）；合法返回 null，不合法返回错误文案。 */
export function validateCloze(text) {
  if (typeof text !== "string" || !text.trim()) return "卡片正文不能为空。";
  if (text.length > 20000) return "卡片正文最多 20,000 字符。";
  let index = 0;
  for (;;) {
    const start = text.indexOf("{{", index);
    const close = text.indexOf("}}", index);
    if (close !== -1 && (start === -1 || close < start)) {
      return "有多余的「}}」。";
    }
    if (start === -1) break;
    const match = CLOZE_AT.exec(text.slice(start));
    if (!match) {
      return "挖空标记不完整，正确写法：{{c1::文字::提示}}（提示可省略）。";
    }
    const group = Number(match[1]);
    if (!(group >= 1 && group <= 99)) return `挖空组号 ${match[1]} 超出范围（1–99）。`;
    if (!match[2].trim()) return "挖空内容不能为空。";
    index = start + match[0].length;
  }
  return null;
}
