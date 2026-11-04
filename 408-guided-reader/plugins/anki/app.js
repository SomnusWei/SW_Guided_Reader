// Anki 制卡插件主逻辑。
//
// 数据全部经宿主代理读写（postMessage → plugin-host.js 带 token 代发），插件
// 本身不持有任何凭据。与宿主的全部交互：
//   1. lt-plugin-context（query + message 双通道）拿 revisionId / 书名 / 制卡原文；
//   2. /api/anki/cards 的增删改查；
//   3. /api/anki/export 导出（服务端弹系统另存为）。

import { CLOZE_RE, clozeGroups, renderPreview, toggleCloze, validateCloze } from "./cloze.js";

const el = {
  listView: document.getElementById("list-view"),
  editorView: document.getElementById("editor-view"),
  // 列表
  scope: document.getElementById("scope"),
  deckFilter: document.getElementById("deck-filter"),
  search: document.getElementById("search"),
  refresh: document.getElementById("refresh"),
  newCard: document.getElementById("new-card"),
  selectAll: document.getElementById("select-all"),
  selectNone: document.getElementById("select-none"),
  selectInvert: document.getElementById("select-invert"),
  cardList: document.getElementById("card-list"),
  count: document.getElementById("count"),
  deleteSelected: document.getElementById("delete-selected"),
  deckName: document.getElementById("deck-name"),
  exportBtn: document.getElementById("export"),
  listStatus: document.getElementById("list-status"),
  // 编辑器
  back: document.getElementById("back"),
  editorTitle: document.getElementById("editor-title"),
  editorBook: document.getElementById("editor-book"),
  cardText: document.getElementById("card-text"),
  cardExtra: document.getElementById("card-extra"),
  cardTags: document.getElementById("card-tags"),
  cardDeck: document.getElementById("card-deck"),
  preview: document.getElementById("preview"),
  save: document.getElementById("save"),
  saveNew: document.getElementById("save-new"),
  editorCancel: document.getElementById("editor-cancel"),
  editorStatus: document.getElementById("editor-status"),
};

const state = {
  revisionId: null,
  bookTitle: null,
  cards: [],
  editingId: null,      // null=新建
  defaultGroup: 1,      // Alt+Q 用的组号（Shift+Alt+Q 递增）
  seq: 0,
  pending: new Map(),
  loaded: false,
};

const DECK_KEY = "lt-anki:lastDeck";

/* ---------------------------------------------------------------- 通信 */

function request(path, { method = "GET", body, timeout = 15000 } = {}) {
  const id = `ak${++state.seq}`;
  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    parent.postMessage({ type: "lt-plugin-request", id, method, path, body }, "*");
    // timeout=0 表示不限时：系统「另存为」对话框可能停留很久
    if (!timeout) return;
    setTimeout(() => {
      const task = state.pending.get(id);
      if (!task) return;
      state.pending.delete(id);
      task.reject(new Error("宿主没有响应，请重试。"));
    }, timeout);
  });
}

window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "lt-plugin-context") {
    onContext(data);
    return;
  }
  if (data.type !== "lt-plugin-response") return;
  const task = state.pending.get(data.id);
  if (!task) return;
  state.pending.delete(data.id);
  if (data.ok) {
    task.resolve(data.data);
    return;
  }
  const error = new Error(data.error || "请求失败。");
  error.status = data.status || 0;
  task.reject(error);
});

/* ---------------------------------------------------------------- 上下文 */

async function onContext(context) {
  state.revisionId = context.selection?.revisionId || null;
  state.bookTitle = context.selection?.bookTitle || null;
  if (context.action === "make-card" && context.text) {
    openEditor(null, context.text);
  }
  if (!state.loaded) await loadCards();
}

async function loadCards() {
  state.loaded = true;
  if (el.scope.value === "book" && !state.revisionId) {
    // 没有 revision（比如直接从菜单打开且没开书）只能看全部
    el.scope.value = "all";
  }
  const params = new URLSearchParams();
  if (el.scope.value === "book" && state.revisionId) {
    params.set("revision_id", state.revisionId);
  }
  if (el.deckFilter.value) params.set("deck", el.deckFilter.value);
  if (el.search.value.trim()) params.set("q", el.search.value.trim());
  try {
    say("");
    const payload = await request(`/api/anki/cards?${params}`);
    state.cards = payload?.cards || [];
    renderDeckFilter(payload?.decks || []);
    renderList();
  } catch (error) {
    say(error.message, true);
  }
}

/* ---------------------------------------------------------------- 列表 */

function say(message, error = false) {
  el.listStatus.hidden = !message;
  el.listStatus.textContent = message || "";
  el.listStatus.classList.toggle("is-error", Boolean(error));
}

function editorSay(message, error = false) {
  el.editorStatus.textContent = message || "";
  el.editorStatus.classList.toggle("is-error", Boolean(error));
}

function summarize(text) {
  // 列表摘要：挖空处显示被挖的词（预览里的「……」在列表里没法辨认卡片）
  let html = "";
  let last = 0;
  for (const match of text.matchAll(CLOZE_RE)) {
    html += escapeHtml(text.slice(last, match.index));
    html += `<mark>${escapeHtml(match[2])}</mark>`;
    last = match.index + match[0].length;
  }
  html += escapeHtml(text.slice(last));
  return html || escapeHtml(text);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function selectedIds() {
  return [...el.cardList.querySelectorAll("input[type=checkbox]:checked")]
    .map((box) => box.dataset.id);
}

function renderDeckFilter(decks) {
  const current = el.deckFilter.value;
  el.deckFilter.textContent = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = "全部牌组";
  el.deckFilter.append(all);
  for (const name of decks) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    el.deckFilter.append(option);
  }
  if ([...el.deckFilter.options].some((option) => option.value === current)) {
    el.deckFilter.value = current;
  }
}

function renderList() {
  el.cardList.textContent = "";
  const total = state.cards.length;
  el.count.textContent = `${total} 张卡片`;
  if (!total) {
    const empty = document.createElement("p");
    empty.className = "list-empty";
    empty.textContent = state.revisionId
      ? "还没有卡片：在正文里选中一段文字，点「制卡」或打开本窗口点「＋ 新卡」。"
      : "先在书库里打开一本书，再制卡。";
    el.cardList.append(empty);
    return;
  }
  const showBook = el.scope.value === "all";
  for (const card of state.cards) {
    const row = document.createElement("div");
    row.className = "card-row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.dataset.id = card.id;
    box.checked = true;
    const body = document.createElement("span");
    body.className = "card-body";
    const text = document.createElement("span");
    text.className = "card-text";
    text.innerHTML = summarize(card.text);
    body.append(text);
    if (card.group_count) {
      const badge = document.createElement("span");
      badge.className = "muted";
      badge.textContent = ` ${card.group_count} 空`;
      text.after(badge);
    }
    const meta = document.createElement("span");
    meta.className = "card-meta";
    meta.textContent = [
      showBook ? `《${card.book_title || "未知书名"}》` : "",
      card.tags || "",
      (card.updated_at || "").slice(0, 10),
    ].filter(Boolean).join(" · ");
    body.append(meta);
    body.addEventListener("click", () => openEditor(card));
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "编辑";
    edit.addEventListener("click", () => openEditor(card));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "danger";
    remove.textContent = "删除";
    remove.addEventListener("click", () => deleteCards([card.id]));
    row.append(box, body, edit, remove);
    el.cardList.append(row);
  }
}

async function deleteCards(ids) {
  if (!ids.length) return;
  if (!window.confirm(`确定删除选中的 ${ids.length} 张卡片吗？此操作不可恢复。`)) return;
  try {
    for (const id of ids) {
      await request(`/api/anki/cards/${id}`, { method: "DELETE" });
    }
    await loadCards();
  } catch (error) {
    say(error.message, true);
  }
}

/* ---------------------------------------------------------------- 编辑器 */

function openEditor(card = null, presetText = "") {
  state.editingId = card ? card.id : null;
  el.editorTitle.textContent = card ? "编辑卡片" : "制卡";
  el.editorBook.textContent = state.bookTitle ? `《${state.bookTitle}》` : "";
  el.cardText.value = card ? card.text : (presetText || "");
  el.cardExtra.value = card ? card.extra || "" : "";
  el.cardTags.value = card ? card.tags || "" : "";
  el.cardDeck.value = card ? card.deck_name || "" : defaultDeck();
  state.defaultGroup = 1;
  el.listView.hidden = true;
  el.editorView.hidden = false;
  editorSay("");
  renderPreviewBox();
  renderGroupButtons();
  el.cardText.focus();
}

function closeEditor() {
  el.editorView.hidden = true;
  el.listView.hidden = false;
  state.editingId = null;
}

function defaultDeck() {
  return localStorage.getItem(DECK_KEY) || state.bookTitle || "";
}

function renderGroupButtons() {
  document.querySelectorAll(".group-btn").forEach((button) => {
    button.classList.toggle("is-active", Number(button.dataset.group) === state.defaultGroup);
  });
}

function renderPreviewBox() {
  const text = el.cardText.value;
  const groups = renderPreview(text);
  el.preview.textContent = "";
  if (!groups.length) {
    const hint = document.createElement("p");
    hint.className = "muted";
    hint.textContent = "还没有挖空。选中一段文字按 Alt+Q，或点上面的 c1–c5。";
    el.preview.append(hint);
    return;
  }
  for (const item of groups) {
    const front = document.createElement("p");
    front.className = "face";
    front.innerHTML =
      `<span class="face-label">正面</span>${item.front}` +
      (groups.length > 1 ? ` <span class="muted">（卡 ${item.group}）</span>` : "");
    const back = document.createElement("p");
    back.className = "face";
    back.innerHTML = `<span class="face-label">背面</span>${item.back}`;
    el.preview.append(front, back);
  }
}

/** Alt+Q / 组号按钮的统一入口。increment=true 表示 Shift+Alt+Q（换下一组号）。 */
function applyCloze(group, increment = false) {
  const field = el.cardText;
  const { selectionStart: start, selectionEnd: end, value: text } = field;
  const target = increment ? state.defaultGroup + 1 : (group || state.defaultGroup);
  const bounded = Math.max(1, Math.min(99, target));
  try {
    const result = toggleCloze(text, start, end, bounded);
    field.value = result.text;
    field.setSelectionRange(result.start, result.end);
    state.defaultGroup = increment ? bounded : (result.unwrapped ? 1 : bounded);
    renderGroupButtons();
    renderPreviewBox();
  } catch (error) {
    editorSay(error.message, true);
  }
}

async function persist(saveAndNew = false) {
  const text = el.cardText.value;
  const invalid = validateCloze(text);
  if (invalid) {
    editorSay(invalid, true);
    return;
  }
  const payload = {
    text,
    extra: el.cardExtra.value,
    tags: el.cardTags.value,
    deck_name: el.cardDeck.value,
  };
  try {
    if (state.editingId) {
      await request(`/api/anki/cards/${state.editingId}`, { method: "PATCH", body: payload });
    } else {
      if (!state.revisionId) {
        editorSay("没有书籍上下文，无法保存。请从书里打开本窗口。", true);
        return;
      }
      await request("/api/anki/cards", {
        method: "POST",
        body: { ...payload, book_source_revision_id: state.revisionId },
      });
    }
    if (el.cardDeck.value.trim()) localStorage.setItem(DECK_KEY, el.cardDeck.value.trim());
    editorSay("已保存。");
    state.loaded = false;
    if (saveAndNew && !state.editingId) {
      openEditor(null, "");
      editorSay("已保存，接着做下一张。");
    } else {
      closeEditor();
      await loadCards();
    }
  } catch (error) {
    editorSay(error.message, true);
  }
}

/* ---------------------------------------------------------------- 导出 */

async function exportApkg() {
  const ids = selectedIds();
  if (!ids.length) {
    say("请先勾选要导出的卡片。", true);
    return;
  }
  const deck = el.deckName.value.trim() || state.bookTitle || "未命名牌组";
  localStorage.setItem(DECK_KEY, deck);
  // 文件名：牌组名里的 :: 是层级符号，落盘时换成下划线
  const filename = `${deck.replace(/::+/g, "_").replace(/[\\/:*?"<>|]/g, " ").trim() || "anki-export"}.apkg`;
  say(`正在生成 ${ids.length} 张卡片的导出包…`);
  try {
    const result = await request("/api/anki/export", {
      method: "POST",
      body: { card_ids: ids, deck_name: deck, filename },
      timeout: 0,
    });
    if (result?.saved) {
      say(`已保存到：${result.path}`);
    } else if (result?.cancelled) {
      say("");  // 用户在另存为对话框点了取消，不打扰
    } else {
      say("导出结果未知，请重试。", true);
    }
  } catch (error) {
    say(error.message, true);
  }
}

/* ---------------------------------------------------------------- 事件 */

el.refresh.addEventListener("click", loadCards);
el.search.addEventListener("keydown", (event) => {
  if (event.key === "Enter") loadCards();
});
el.search.addEventListener("input", () => {
  clearTimeout(el.search._timer);
  el.search._timer = setTimeout(loadCards, 350);
});
el.scope.addEventListener("change", loadCards);
el.deckFilter.addEventListener("change", loadCards);
el.selectAll.addEventListener("click", () => {
  el.cardList.querySelectorAll("input[type=checkbox]").forEach((box) => { box.checked = true; });
});
el.selectNone.addEventListener("click", () => {
  el.cardList.querySelectorAll("input[type=checkbox]").forEach((box) => { box.checked = false; });
});
el.selectInvert.addEventListener("click", () => {
  el.cardList.querySelectorAll("input[type=checkbox]").forEach((box) => {
    box.checked = !box.checked;
  });
});
el.deleteSelected.addEventListener("click", () => deleteCards(selectedIds()));
el.exportBtn.addEventListener("click", exportApkg);
el.newCard.addEventListener("click", () => openEditor(null));

el.back.addEventListener("click", closeEditor);
el.editorCancel.addEventListener("click", closeEditor);
el.save.addEventListener("click", () => persist(false));
el.saveNew.addEventListener("click", () => persist(true));
el.cardText.addEventListener("input", renderPreviewBox);
document.querySelectorAll(".group-btn").forEach((button) => {
  button.addEventListener("click", () => applyCloze(Number(button.dataset.group)));
});

// Alt+Q = 挖空/取消；Shift+Alt+Q = 下一组号。作用域只在插件 iframe 内，
// 宿主没有 Alt+Q 快捷键，不会冲突。
el.cardText.addEventListener("keydown", (event) => {
  if (event.altKey && (event.key === "q" || event.key === "Q")) {
    event.preventDefault();
    applyCloze(null, event.shiftKey);
  }
});

// theme 由 query 带进来（首屏不闪白），postMessage 上下文再校正
document.body.dataset.theme = new URLSearchParams(location.search).get("theme") === "dark"
  ? "dark" : "light";
