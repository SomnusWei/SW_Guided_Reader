// Markdown 笔记独立小窗 / Reader 浮层。与 Reader 同源：优先用 launch cookie
// （HttpOnly），同时接受 URL 上的 ?token=（Rust 开窗时带上），双保险。
// 编辑器为 CodeMirror 6 源码模式 + 实时预览双栏（见 notes-editor.js / notes-render.js）。
import { createNoteEditor } from "/notes-editor.js";
import { openMermaidWizard } from "/notes-mermaid-wizard.js";
import { renderPreview, renderMermaidBlocks, renderStats, toggleTaskInSource } from "/notes-render.js";
import { filenameFromDisposition } from "/export-md.js";
import { openContextMenu, closeContextMenu, confirmPopover } from "/notes-context-menu.js";
import {
  CONTEXT_MESSAGE_TYPE,
  contextLabel,
  contextSeed,
  isEmbedded,
  normalizeContext,
  readContextFromQuery,
  sameContext,
} from "/notes-context.js";

const TOKEN_KEY = "reader-token";
const AUTOSAVE_DELAY = 500;      // 对齐 metool 手感：输入后 0.5s 落库
const PREVIEW_DELAY = 200;       // 预览渲染防抖
const NARROW = window.matchMedia("(max-width: 719px)");
const LAYOUT_KEY = "notes-layout";

const query = new URLSearchParams(location.search);
let token = query.get("token") || sessionStorage.getItem(TOKEN_KEY) || "";
if (token) sessionStorage.setItem(TOKEN_KEY, token);
if (query.has("token")) {
  query.delete("token");
  const rest = query.toString();
  history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : ""));
}

// 嵌在 Reader 浮层里（embed=1）：顶栏只留操作，来源由外层标题栏说明
const EMBED = isEmbedded(location.search);
if (EMBED) document.body.dataset.embed = "1";
// Reader 带进来的阅读位置：新建笔记时预填教材与页码
let readerContext = readContextFromQuery(location.search);

const el = {
  banner: document.getElementById("banner"),
  search: document.getElementById("search"),
  list: document.getElementById("note-list"),
  listEmpty: document.getElementById("list-empty"),
  editorEmpty: document.getElementById("editor-empty"),
  editor: document.getElementById("editor"),
  title: document.getElementById("note-title"),
  paneEdit: document.getElementById("pane-edit"),
  panePreview: document.getElementById("pane-preview"),
  panes: document.getElementById("panes"),
  toolbar: document.getElementById("toolbar"),
  book: document.getElementById("note-book"),
  page: document.getElementById("note-page"),
  pinned: document.getElementById("note-pinned"),
  status: document.getElementById("status"),
  stats: document.getElementById("stats"),
  save: document.getElementById("save-note"),
  del: document.getElementById("delete-note"),
  exportOne: document.getElementById("export-note"),
  exportAll: document.getElementById("export-all"),
  newNote: document.getElementById("new-note"),
  back: document.getElementById("back-to-list"),
  headerHint: document.getElementById("header-hint"),
  usePage: document.getElementById("use-reading-page"),
  helpBtn: document.getElementById("help-btn"),
  helpModal: document.getElementById("help-modal"),
  helpBody: document.getElementById("help-body"),
  helpClose: document.getElementById("help-close"),
  helpDemo: document.getElementById("help-load-demo"),
  osPin: document.getElementById("os-pin"),
};

/* ------------------------------ 独立小窗 OS 置顶 ------------------------------ */

const OS_PIN_KEY = "notes-os-pin";

function tauriInvoke(command, args) {
  const tauri = window.__TAURI__;
  return tauri?.core?.invoke?.(command, args) ?? null;
}

// 仅独立小窗（非 embed、跑在 Tauri 里）显示；按钮状态记忆在 localStorage。
if (!EMBED && el.osPin && (window.__TAURI_INTERNALS__ || window.__TAURI__)) {
  el.osPin.hidden = false;
  let pinned = false;
  try { pinned = localStorage.getItem(OS_PIN_KEY) === "1"; } catch (_error) { /* 忽略 */ }
  const reflect = (on) => {
    el.osPin.classList.toggle("on", on);
    el.osPin.textContent = on ? "📌 已置顶" : "📌 置顶";
  };
  reflect(pinned);
  el.osPin.addEventListener("click", async () => {
    pinned = !pinned;
    const result = tauriInvoke("set_notes_always_on_top", { enabled: pinned });
    if (result !== null) {
      try { await result; } catch (error) {
        setBanner(String(error?.message || error || "置顶失败"));
        return;
      }
    }
    try { localStorage.setItem(OS_PIN_KEY, pinned ? "1" : "0"); } catch (_error) { /* 忽略 */ }
    reflect(pinned);
  });
  // 开窗时恢复上次置顶状态
  if (pinned) tauriInvoke("set_notes_always_on_top", { enabled: true });
}

const state = {
  notes: [],
  books: [],
  current: null,      // 服务端笔记对象；id 为 null 表示尚未保存的新草稿
  dirty: false,
  saving: null,
  timer: null,
  previewTimer: null,
  mermaidTimer: null,
  searchTimer: null,
  seq: 0,
  unauthorized: false,
  autoBook: null,     // 上一次由 Reader 自动带入的教材，用户手动改过就不再覆盖
};

/* ------------------------------ 编辑器 ------------------------------ */

const editor = createNoteEditor({
  parent: el.paneEdit,
  onChange: () => {
    updateStats();
    updateBody();
    schedulePreview();
  },
});

function bodyText() {
  return editor.getDoc();
}

// 调试与 e2e 钩子：直接访问编辑器实例（读文档 / 定位光标）
window.__notesEditor = editor;

function updateStats() {
  const { cjk, latin, lines } = renderStats(editor.getDoc());
  el.stats.textContent = `${cjk + latin} 字 · ${lines} 行`;
}

/* ------------------------------ 预览 ------------------------------ */

function renderPreviewNow() {
  renderPreview(el.panePreview, editor.getDoc());
  // mermaid 出图是异步的：预览渲染完再补一轮
  if (el.mermaidTimer) clearTimeout(el.mermaidTimer);
  el.mermaidTimer = setTimeout(() => {
    el.mermaidTimer = null;
    renderMermaidBlocks(el.panePreview);
  }, 60);
}

function schedulePreview() {
  if (state.previewTimer) clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(() => {
    state.previewTimer = null;
    if (currentLayout() !== "edit") renderPreviewNow();
  }, PREVIEW_DELAY);
}

// 预览区任务清单点击：勾选状态回写源码（顺序一一对应）
el.panePreview.addEventListener("click", (event) => {
  const box = event.target.closest("input[type=checkbox]");
  if (!box || !el.panePreview.contains(box)) return;
  const boxes = Array.from(el.panePreview.querySelectorAll(".task-list-item input[type=checkbox]"));
  const index = boxes.indexOf(box);
  if (index < 0) return;
  const next = toggleTaskInSource(editor.getDoc(), index);
  editor.setDoc(next, { keepHistory: true });
  renderPreviewNow();
  updateBody();
});

/* ------------------------------ 布局模式 ------------------------------ */

function currentLayout() {
  return document.body.dataset.layout || "split";
}

function setLayout(mode, { persist = true } = {}) {
  document.body.dataset.layout = mode;
  for (const button of el.toolbar.querySelectorAll("[data-mode]")) {
    button.classList.toggle("on", button.dataset.mode === mode);
  }
  if (persist) {
    try { localStorage.setItem(LAYOUT_KEY, mode); } catch (_error) { /* 忽略 */ }
  }
  if (mode !== "edit") renderPreviewNow();
  if (mode !== "preview") editor.focus();
}

try {
  const saved = localStorage.getItem(LAYOUT_KEY);
  if (saved === "edit" || saved === "split" || saved === "preview") document.body.dataset.layout = saved;
} catch (_error) { /* 忽略 */ }

el.toolbar.addEventListener("click", (event) => {
  const cmdButton = event.target.closest("[data-cmd]");
  if (cmdButton) {
    // Mermaid 不走 insertBlock 的空白模板，改开图形向导：
    // 不熟悉语法的用户填几个字段就能出图，语法由向导负责拼。
    if (cmdButton.dataset.cmd === "mermaid") {
      openMermaidWizard({
        anchor: cmdButton,
        insert: (code) => editor.commands.insertMermaidBlock?.(code),
      });
      return;
    }
    editor.commands[cmdButton.dataset.cmd]?.();
    return;
  }
  const modeButton = event.target.closest("[data-mode]");
  if (modeButton) setLayout(modeButton.dataset.mode);
});

/* ------------------------------ 帮助弹窗 ------------------------------ */

const HELP_MARKDOWN = `# 欢迎使用 SW Guided Reader 阅读器

这份速览本身就由笔记的渲染管线生成：左栏写 Markdown，右栏实时预览。

## 代码高亮示例
\`\`\`js
function hello() {
console.log('Hello from SW Guided Reader')
}
\`\`\`

## Mermaid 流程图
\`\`\`mermaid
flowchart LR
A([用户上传文件]) --> B{格式检测}
B -- Markdown --> C[渲染预览]
B -- 其他格式 --> D[提示转换]
C --> E([导出 / 发布])
\`\`\`

## LaTeX 数学公式
行内公式：质能方程 $E = mc^2$，欧拉恒等式 $e^{i\\pi} + 1 = 0$。
块级公式（二次求根公式）：
$$
x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}
$$

## 任务清单
- [x] 粘贴 Markdown 源码
- [x] 代码高亮 / 公式 / 图表实时预览
- [ ] 在预览里点我这个框试试——勾选会回写源码

> 写完后，可以一键导出为 .md 文件，或留在本子里随时翻阅。

## 支持的功能
写作博客、README、技术笔记，全部 **GFM（GitHub 风味 Markdown）** 语法：
| 功能 | 支持情况 |
| --- | --- |
| 表格 | ✅ |
| 任务清单 | ✅ |
| 代码高亮 | ✅ |
| 引用块 | ✅ |
| 数学公式 | ✅ |
| 流程图 | ✅ |
| 自动补全 | ✅ 行首输入 mermaid / table / task / code / math / quote |

祝写作愉快 ✍️`;

function showHelp(show) {
  el.helpModal.hidden = !show;
  if (show) {
    renderPreview(el.helpBody, HELP_MARKDOWN);
    renderMermaidBlocks(el.helpBody);
  }
}

el.helpBtn.addEventListener("click", () => showHelp(el.helpModal.hidden));
el.helpClose.addEventListener("click", () => showHelp(false));
el.helpModal.addEventListener("click", (event) => {
  if (event.target === el.helpModal) showHelp(false);
});
el.helpDemo.addEventListener("click", () => {
  showHelp(false);
  startNewNote({ body: HELP_MARKDOWN });
});

/* ------------------------------ 基础工具 ------------------------------ */

function setBanner(message, kind = "") {
  if (!message) {
    el.banner.hidden = true;
    el.banner.textContent = "";
    return;
  }
  el.banner.hidden = false;
  el.banner.textContent = message;
  el.banner.className = `banner${kind ? ` ${kind}` : ""}`;
}

function setStatus(text, kind = "") {
  el.status.textContent = text;
  el.status.className = `status${kind ? ` ${kind}` : ""}`;
}

function hhmm(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function dayLabel(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date();
  const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const at = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight - at) / 86400000);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  if (days < 7) return "本周";
  return "更早";
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      "X-Reader-Token": token,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  if (response.status === 204) return null;
  let data = null;
  try {
    data = await response.json();
  } catch (_error) {
    data = null;
  }
  if (response.status === 401) {
    state.unauthorized = true;
    setBanner("鉴权失败：请从平台侧栏的「笔记」重新打开这个窗口。");
    throw new Error("未授权");
  }
  if (!response.ok) {
    throw new Error((data && data.error) || `请求失败（${response.status}）`);
  }
  return data;
}

/* ------------------------------ 列表 ------------------------------ */

function groupNotes(notes) {
  const groups = [];
  const index = new Map();
  const push = (label) => {
    if (!index.has(label)) {
      index.set(label, []);
      groups.push({ label, notes: index.get(label) });
    }
    return index.get(label);
  };
  for (const note of notes) {
    if (note.pinned) {
      push("置顶").push(note);
      continue;
    }
    push(dayLabel(note.updated_at)).push(note);
  }
  return groups;
}

function noteMetaText(note) {
  const parts = [];
  parts.push(dayLabel(note.updated_at) === "今天" ? hhmm(note.updated_at) : `${new Date(note.updated_at).getMonth() + 1}-${String(new Date(note.updated_at).getDate()).padStart(2, "0")}`);
  if (note.book_title_snapshot) parts.push(note.book_title_snapshot);
  if (Number.isInteger(note.page_index)) parts.push(`第 ${note.page_index + 1} 页`);
  return parts.join(" · ");
}

function renderList() {
  el.list.replaceChildren();
  const notes = state.notes;
  el.listEmpty.hidden = notes.length > 0;
  for (const group of groupNotes(notes)) {
    const heading = document.createElement("div");
    heading.className = "list-group";
    heading.textContent = group.label;
    el.list.append(heading);
    for (const note of group.notes) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "note-row";
      row.dataset.id = note.id;
      if (state.current && state.current.id === note.id) row.classList.add("on");

      const title = document.createElement("span");
      title.className = "note-row-title";
      if (note.pinned) {
        const pin = document.createElement("span");
        pin.className = "pin";
        pin.textContent = "★";
        title.append(pin);
      }
      title.append(document.createTextNode(note.title || "未命名笔记"));

      const excerpt = document.createElement("span");
      excerpt.className = "note-row-excerpt";
      excerpt.textContent = note.excerpt || "（空）";

      const meta = document.createElement("span");
      meta.className = "note-row-meta";
      meta.textContent = noteMetaText(note);

      row.append(title, excerpt, meta);
      row.addEventListener("click", () => selectNote(note.id));

      // 右键菜单：删除 / 导出（用户 2026-12-10 要求）
      row.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        // 先高亮这一行，让用户看清操作对象
        el.list.querySelectorAll(".note-row").forEach((r) => r.classList.remove("ctx-target"));
        row.classList.add("ctx-target");
        openContextMenu({
          anchor: { x: event.clientX, y: event.clientY },
          items: [
            {
              label: "导出为 Markdown",
              run: () => { void exportNote(note); },
            },
            {
              label: "删除",
              danger: true,
              run: () => {
                // 确认框锚点用右键时的位置，和菜单出现在同一处
                void deleteNote(note, { x: event.clientX, y: event.clientY });
              },
            },
          ],
        });
      });
      el.list.append(row);
    }
  }
}

async function loadList({ keepSelection = true } = {}) {
  if (state.unauthorized) return;
  const keyword = el.search.value.trim();
  const url = keyword ? `/api/notes?query=${encodeURIComponent(keyword)}` : "/api/notes";
  try {
    const data = await api(url);
    state.notes = data.notes || [];
    setBanner("");
    renderList();
    if (keepSelection && state.current && !state.current.id && state.notes.length === 0) {
      el.headerHint.textContent = "Markdown 笔记本 · 本地保存";
    }
  } catch (error) {
    if (!state.unauthorized) setBanner(String(error.message || error));
  }
}

/* ------------------------------ 教材下拉 ------------------------------ */

function ensureBookOption(revisionId, label) {
  if (!revisionId) return;
  const exists = Array.from(el.book.options).some((option) => option.value === revisionId);
  if (exists) return;
  const option = document.createElement("option");
  option.value = revisionId;
  option.textContent = label || "（已移除的教材）";
  el.book.append(option);
}

async function loadBooks() {
  if (state.books.length) return;
  try {
    const data = await api("/api/books");
    state.books = (data.books || [])
      .filter((book) => book.status === "ACTIVE" && book.active_revision)
      .map((book) => ({ id: book.active_revision.id, title: book.title }));
    for (const book of state.books) ensureBookOption(book.id, book.title);
  } catch (_error) {
    // 教材列表只影响「关联教材」下拉，失败不阻断笔记本身
  }
}

/* ------------------------------ 编辑器状态 ------------------------------ */

function blankNote(seed = null) {
  const note = {
    id: null,
    title: "",
    body: "",
    excerpt: "",
    book_source_revision_id: null,
    page_index: null,
    book_title_snapshot: null,
    pinned: false,
    created_at: null,
    updated_at: null,
  };
  if (seed?.book_source_revision_id) {
    note.book_source_revision_id = seed.book_source_revision_id;
    note.book_title_snapshot = readerContext?.revisionId === seed.book_source_revision_id
      ? readerContext.bookTitle || null
      : null;
  }
  if (Number.isInteger(seed?.page_index)) note.page_index = seed.page_index;
  return note;
}

function collect() {
  const pageText = el.page.value.trim();
  const page = pageText === "" ? null : Math.max(0, parseInt(pageText, 10) - 1);
  return {
    title: el.title.value,
    body: bodyText(),
    book_source_revision_id: el.book.value || null,
    page_index: Number.isInteger(page) && page >= 0 ? page : null,
    pinned: el.pinned.checked,
  };
}

function applyNote(note) {
  state.current = note;
  el.title.value = note.title || "";
  editor.setDoc(note.body || "");
  updateStats();
  renderPreviewNow();
  if (note.book_source_revision_id) {
    ensureBookOption(note.book_source_revision_id, note.book_title_snapshot);
  }
  el.book.value = note.book_source_revision_id || "";
  el.page.value = Number.isInteger(note.page_index) ? String(note.page_index + 1) : "";
  el.pinned.checked = Boolean(note.pinned);
  el.editor.hidden = false;
  el.editorEmpty.hidden = true;
  state.dirty = false;
  el.del.disabled = !note.id;
  el.exportOne.disabled = !note.id;
  const seeded = !note.id && Number.isInteger(note.page_index);
  const seedLabel = seeded
    ? contextLabel({ bookTitle: note.book_title_snapshot, page: note.page_index })
    : "";
  setStatus(
    note.id
      ? `已保存 ${hhmm(note.updated_at)}`
      : (seeded ? `新笔记 · 已带入 ${seedLabel}` : "新笔记 · 输入内容后自动保存"),
    "",
  );
  if (NARROW.matches) showView("editor");
  if (note.id) localStorage.setItem("notes-last", note.id);
  renderList();
  if (currentLayout() !== "preview") editor.focus();
}

function showEmptyEditor() {
  state.current = null;
  el.editor.hidden = true;
  el.editorEmpty.hidden = false;
  setStatus("—", "");
  renderList();
  if (NARROW.matches) showView("list");
}

function startNewNote(seed = null) {
  if (state.dirty) flush();
  const note = blankNote(contextSeed(readerContext));
  if (seed?.body) note.body = seed.body;
  applyNote(note);
  state.autoBook = readerContext?.revisionId || null;
  if (!seed?.body) el.title.focus();
}

/* ------------------------------ Reader 阅读位置 ------------------------------ */

function renderContextHint() {
  const label = readerContext ? contextLabel(readerContext) : "";
  if (EMBED && label) {
    el.headerHint.textContent = `当前：${label}`;
    el.newNote.textContent = "＋ 本页笔记";
    el.newNote.title = `新建一条并带上 ${label}`;
  } else {
    el.headerHint.textContent = "Markdown 笔记本 · 本地保存";
    el.newNote.textContent = "+ 新建";
    el.newNote.removeAttribute("title");
  }
  el.usePage.hidden = !(EMBED && label);
}

// 翻页 / 换教材后同步：只调整还没落库的新草稿，用户已经动手写内容就不再改它。
function applyReaderContext() {
  renderContextHint();
  if (!state.current || state.current.id) return;
  if (bodyText().trim() || el.title.value.trim()) return;
  const seed = contextSeed(readerContext);
  if (seed.book_source_revision_id) {
    ensureBookOption(seed.book_source_revision_id, readerContext.bookTitle);
    const current = el.book.value || "";
    if (!current || current === state.autoBook) {
      el.book.value = seed.book_source_revision_id;
    }
    state.autoBook = seed.book_source_revision_id;
  }
  if (Number.isInteger(seed.page_index)) el.page.value = String(seed.page_index + 1);
}

function useReadingPage() {
  if (!readerContext) return;
  if (!state.current) startNewNote();
  const seed = contextSeed(readerContext);
  if (seed.book_source_revision_id) {
    ensureBookOption(seed.book_source_revision_id, readerContext.bookTitle);
    el.book.value = seed.book_source_revision_id;
    state.autoBook = seed.book_source_revision_id;
  }
  if (Number.isInteger(seed.page_index)) el.page.value = String(seed.page_index + 1);
  scheduleSave();
}

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin) return;
  const data = event.data;
  if (!data || data.type !== CONTEXT_MESSAGE_TYPE) return;
  const next = normalizeContext(data);
  if (!next || sameContext(next, readerContext)) return;
  readerContext = next;
  applyReaderContext();
});

async function selectNote(id) {
  if (state.current && state.current.id === id) {
    if (NARROW.matches) showView("editor");
    return;
  }
  if (state.dirty) await flush();
  try {
    const data = await api(`/api/notes/${id}`);
    applyNote(data.note);
  } catch (error) {
    if (!state.unauthorized) setBanner(String(error.message || error));
  }
}

function showView(name) {
  // 窄窗单栏：列表与编辑互斥显示
  document.body.classList.toggle("view-list", name === "list");
  document.body.classList.toggle("view-editor", name === "editor");
}

/* ------------------------------ 保存 ------------------------------ */

function updateBody() {
  scheduleSave();
}

function changedFields(values) {
  const current = state.current || {};
  const payload = {};
  for (const key of ["title", "body", "book_source_revision_id", "page_index", "pinned"]) {
    const before = key === "title" ? (current.title || "") : current[key];
    const now = key === "title" ? values.title : values[key];
    if (key === "pinned") {
      if (Boolean(before) !== Boolean(now)) payload.pinned = Boolean(now);
      continue;
    }
    if ((before ?? null) !== (now ?? null)) payload[key] = now;
  }
  return payload;
}

function scheduleSave() {
  state.dirty = true;
  setStatus("未保存…", "");
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    save();
  }, AUTOSAVE_DELAY);
}

async function save({ silent = false } = {}) {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.current) return;
  if (state.saving) return state.saving;

  const values = collect();
  const isNew = !state.current.id;
  if (isNew && !values.title.trim() && !values.body.trim()) {
    state.dirty = false;
    setStatus("新笔记 · 输入内容后自动保存", "");
    return;
  }
  const payload = isNew ? values : changedFields(values);
  if (!isNew && Object.keys(payload).length === 0) {
    state.dirty = false;
    setStatus(`已保存 ${hhmm(state.current.updated_at)}`, "");
    return;
  }

  const seq = ++state.seq;
  el.save.disabled = true;
  setStatus(isNew ? "正在创建…" : "正在保存…", "");
  state.saving = (async () => {
    try {
      const data = isNew
        ? await api("/api/notes", { method: "POST", body: JSON.stringify(payload) })
        : await api(`/api/notes/${state.current.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      if (seq !== state.seq) return;
      const note = data.note;
      state.current = note;
      // 标题留空时服务端会从正文派生，回填让用户看到实际标题
      if (!el.title.value.trim() && note.title) el.title.value = note.title;
      state.dirty = false;
      setStatus(`已保存 ${hhmm(note.updated_at)}`, "ok");
      el.del.disabled = false;
      el.exportOne.disabled = false;
      setBanner("");
      await loadList();
      renderList();
    } catch (error) {
      if (seq !== state.seq) return;
      state.dirty = true;
      setStatus(`保存失败：${error.message || error}（点击重试）`, "error");
      if (!silent && !state.unauthorized) setBanner(String(error.message || error));
    } finally {
      if (seq === state.seq) el.save.disabled = false;
      state.saving = null;
    }
  })();
  return state.saving;
}

async function flush() {
  if (!state.dirty) return;
  await save({ silent: true });
}

/* ------------------------------ 删除 / 导出 ------------------------------ */

/**
 * 删除一篇笔记。
 *
 * @param {object|null} note 目标笔记；传 null 表示删「当前打开的这一篇」（底部按钮用）
 * @param {{x:number,y:number}|null} anchor 鼠标位置，供确认框贴着弹出
 *
 * 改成参数化的原因：右键菜单要能删列表里的任意一篇，
 * 而底部按钮只能删当前这篇。原实现绑死了 state.current。
 */
async function deleteNote(note = null, anchor = null) {
  const target = note || state.current;
  if (!target || !target.id) {
    showEmptyEditor();
    return;
  }
  const isCurrent = state.current && state.current.id === target.id;
  const title = (isCurrent ? el.title.value.trim() : target.title) || target.title || "未命名笔记";

  // 二次确认：跟随鼠标的 DOM 气泡，不用 window.confirm
  // （后者是系统模态框，WebView2 里阻塞渲染，位置也固定在窗口中央）
  const ok = await confirmPopover({
    message: `删除笔记「${title}」？此操作不可撤销。`,
    confirmLabel: "删除",
    anchor,
  });
  if (!ok) return;

  // 正在编辑这一篇：先撤掉待保存的定时器，避免删完又被写回去
  if (isCurrent && state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
    state.dirty = false;
  }

  try {
    await api(`/api/notes/${target.id}`, { method: "DELETE" });
    if (isCurrent) showEmptyEditor();
    await loadList();
    setBanner("已删除该笔记。", "ok");
    setTimeout(() => setBanner(""), 2600);
  } catch (error) {
    if (!state.unauthorized) setBanner(String(error.message || error));
  }
}

/** 底部「删除」按钮：删当前这篇，锚点取按钮中心。 */
async function deleteCurrent(event) {
  const anchor = event?.clientX
    ? { x: event.clientX, y: event.clientY }
    : (() => {
        const rect = el.del?.getBoundingClientRect();
        return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
      })();
  await deleteNote(null, anchor);
}

async function downloadMarkdown(url, fallbackName) {
  // 桌面外壳（Tauri/WebView2）不接管 <a download> 的 blob 下载，改由本地服务落盘；
  // dialog=1 让服务端先弹系统「另存为」对话框，用户可自选保存位置。
  const saveToDisk = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
  if (saveToDisk) url = `${url}${url.includes("?") ? "&" : "?"}save=1&dialog=1`;
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "X-Reader-Token": token, Accept: "text/markdown, application/json" },
  });
  if (response.status === 401) {
    state.unauthorized = true;
    setBanner("鉴权失败：请从平台侧栏的「笔记」重新打开这个窗口。");
    return;
  }
  if (!response.ok) {
    let message = `导出失败（${response.status}）`;
    try {
      const data = await response.json();
      if (data && data.error) message = data.error;
    } catch (_error) {
      /* 保留默认提示 */
    }
    setBanner(message);
    return;
  }
  const name = filenameFromDisposition(response.headers.get("Content-Disposition"), fallbackName);
  if (saveToDisk) {
    const payload = await response.json().catch(() => null);
    if (payload?.cancelled) {
      setBanner("已取消导出。");
      return;
    }
    setBanner(payload?.path ? `已导出 ${payload.filename}（保存到：${payload.path}）` : "导出已保存。");
    return;
  }
  const blob = await response.blob();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 4000);
}

function todayStamp() {
  const now = new Date();
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

async function exportCurrent() {
  if (!state.current || !state.current.id) {
    await save();
  }
  if (!state.current || !state.current.id) return;
  await downloadMarkdown(`/api/notes/${state.current.id}/export`, `笔记_${todayStamp()}.md`);
}

/**
 * 导出指定笔记（右键菜单用）。
 * 和 exportCurrent 的区别：目标可以不是当前打开的那篇，
 * 也不需要先保存——没打开过的笔记不存在未保存改动。
 */
async function exportNote(note) {
  if (!note?.id) return;
  const name = String(note.title || "笔记").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);
  await downloadMarkdown(`/api/notes/${note.id}/export`, `${name}_${todayStamp()}.md`);
}

async function exportAll() {
  if (state.dirty) await flush();
  await downloadMarkdown("/api/notes/export", `笔记本_${todayStamp()}.md`);
}

/* ------------------------------ 事件绑定 ------------------------------ */

el.newNote.addEventListener("click", () => startNewNote());
el.usePage.addEventListener("click", useReadingPage);
el.save.addEventListener("click", () => save());
el.del.addEventListener("click", deleteCurrent);
el.exportOne.addEventListener("click", exportCurrent);
el.exportAll.addEventListener("click", exportAll);
el.back.addEventListener("click", () => {
  if (state.dirty) flush();
  showView("list");
});
el.status.addEventListener("click", () => {
  if (el.status.classList.contains("error")) save();
});

el.title.addEventListener("input", () => {
  scheduleSave();
});
for (const control of [el.book, el.page, el.pinned]) {
  control.addEventListener("change", () => {
    scheduleSave();
  });
}

el.search.addEventListener("input", () => {
  if (state.searchTimer) clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null;
    loadList();
  }, 220);
});

document.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  const meta = event.ctrlKey || event.metaKey;
  if (meta && event.key.toLowerCase() === "s") {
    event.preventDefault();
    save();
    return;
  }
  if (event.key === "Escape" && !el.helpModal.hidden) {
    event.preventDefault();
    showHelp(false);
    return;
  }
  if (event.key === "Escape" && NARROW.matches && document.body.classList.contains("view-editor")) {
    event.preventDefault();
    if (state.dirty) flush();
    showView("list");
  }
});

// 关窗前尽力保住最后一段输入：keepalive 请求不依赖页面存活
window.addEventListener("pagehide", () => {
  if (!state.dirty || !state.current || !state.current.id) return;
  try {
    const body = JSON.stringify(collect());
    if (body.length > 60000) return;
    fetch(`/api/notes/${state.current.id}`, {
      method: "PATCH",
      keepalive: true,
      credentials: "same-origin",
      headers: { "X-Reader-Token": token, "Content-Type": "application/json" },
      body,
    });
  } catch (_error) {
    /* 尽力而为 */
  }
});

window.addEventListener("beforeunload", (event) => {
  if (!state.dirty) return;
  event.preventDefault();
  event.returnValue = "";
});

NARROW.addEventListener("change", () => {
  if (!NARROW.matches) document.body.classList.remove("view-editor", "view-list");
});

/* ------------------------------ 启动 ------------------------------ */

async function boot() {
  // 窄窗（浮层 460px / 小窗 520px）默认只显示编辑，宽窗默认分屏
  const defaultLayout = window.innerWidth >= 860 ? "split" : "edit";
  setLayout(document.body.dataset.layout || defaultLayout, { persist: false });
  renderContextHint();
  await loadBooks();
  await loadList();
  if (state.notes.length) {
    // 回到上次编辑的笔记；找不到就打开最新一条
    const last = localStorage.getItem("notes-last");
    const target = state.notes.find((note) => note.id === last) || state.notes[0];
    if (target) await selectNote(target.id);
  }
  if (!state.current) {
    // 从 Reader 浮层进来且本子上还没有笔记：直接开一张带页码的草稿，省掉一次点击
    if (EMBED) startNewNote();
    else showEmptyEditor();
  }
}

boot();
