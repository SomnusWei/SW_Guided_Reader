// 思维导图插件主逻辑。
//
// 数据全部经宿主代理读写（postMessage → plugin-host.js 带 token 代发），插件本身
// 不持有任何凭据。写操作一律带 expected_rev，冲突时宿主回 409，这里提示并用
// 服务端回吐的最新整图刷新——双窗口同时编辑不会把树写坏。

import { METRICS, estimateNodeSize, layoutTree } from "./layout.js";
import {
  activeMention,
  insertRef,
  plainPreview,
  renderInline,
} from "./inline-md.js";
import { createHistory } from "./history.js";
import { buildAnnotationTree } from "./outline-tree.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const SAVE_DELAY = 400;
const SWEEP_TITLE = "批注全景";

const el = {
  bar: document.querySelector(".mm-bar"),
  graphSelect: document.getElementById("graph-select"),
  graphNew: document.getElementById("graph-new"),
  graphSweep: document.getElementById("graph-sweep"),
  graphManage: document.getElementById("graph-manage"),
  graphExport: document.getElementById("graph-export"),
  graphMeta: document.getElementById("graph-meta"),
  status: document.getElementById("status"),
  stage: document.getElementById("stage"),
  canvas: document.getElementById("canvas"),
  viewport: document.getElementById("viewport"),
  edges: document.getElementById("edges"),
  nodes: document.getElementById("nodes"),
  mention: document.getElementById("mention"),
  emptyHint: document.getElementById("empty-hint"),
  annoSearch: document.getElementById("anno-search"),
  annoCount: document.getElementById("anno-count"),
  annoList: document.getElementById("anno-list"),
  detail: document.getElementById("detail"),
  dialog: document.getElementById("graph-dialog"),
  dialogForm: document.getElementById("graph-form"),
  dialogTitle: document.getElementById("graph-title"),
  dialogScope: document.getElementById("graph-scope"),
  dialogChapter: document.getElementById("graph-chapter"),
  dialogChapterField: document.getElementById("chapter-field"),
  dialogCancel: document.getElementById("graph-cancel"),
  dialogSubmit: document.getElementById("graph-submit"),
  dialogDelete: document.getElementById("graph-delete"),
  nodeSearch: document.getElementById("node-search"),
  searchCount: document.getElementById("search-count"),
  searchPrev: document.getElementById("search-prev"),
  searchNext: document.getElementById("search-next"),
  undo: document.getElementById("undo"),
  redo: document.getElementById("redo"),
};

const state = {
  context: null,
  revisionId: null,
  graphs: [],
  graphId: null,
  nodes: new Map(),
  refs: [],
  rev: 0,
  layout: null,
  selectedId: null,
  editing: null,      // { nodeId, editor, original, mention }
  annotations: [],
  annoQuery: "",
  view: { x: 60, y: 60, scale: 1 },
  saveTimer: null,
  busy: false,
  pending: new Map(),
  seq: 0,
  blockRenderer: undefined,  // undefined=未加载, false=不可用, function=可用
  dialogMode: "create",
  search: { query: "", hits: [], cursor: -1 },
};

/* ---------------------------------------------------------------- 历史 */

function captureFrame() {
  return [...state.nodes.values()].map((node) => ({
    id: node.id,
    parent_id: node.parent_id,
    order_index: node.order_index,
    text: node.text,
    collapsed: Boolean(node.collapsed),
    color: node.color || null,
  }));
}

const history = createHistory({ snapshot: captureFrame, apply: restoreFrame });

function updateHistoryButtons() {
  el.undo.disabled = !history.canUndo();
  el.redo.disabled = !history.canRedo();
}

async function restoreFrame(frame) {
  if (!state.graphId) return false;
  try {
    const payload = await request(`/api/mindmaps/${state.graphId}/restore`, {
      method: "POST",
      body: { nodes: frame, expected_rev: state.rev },
    });
    applyGraph(payload);
    return true;
  } catch (error) {
    if (error.status === 409) {
      // 别人先改了：不覆盖，重载后由用户决定要不要再撤一次
      await openGraph(state.graphId);
      say("这张图在另一个窗口被改过，撤销没有执行。", true);
      return false;
    }
    say(error.message, true);
    return false;
  }
}

async function doUndo() {
  await commitEdit();
  if (!history.canUndo()) {
    say("没有可撤销的操作。");
    return;
  }
  if (await history.undo()) {
    say("已撤销");
    updateHistoryButtons();
  }
}

async function doRedo() {
  await commitEdit();
  if (!history.canRedo()) {
    say("没有可重做的操作。");
    return;
  }
  if (await history.redo()) {
    say("已重做");
    updateHistoryButtons();
  }
}

/* ---------------------------------------------------------------- 宿主通信 */

function request(path, { method = "GET", body, timeout = 15000 } = {}) {
  const id = `mm${++state.seq}`;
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

function notify(event, payload = {}) {
  parent.postMessage({ type: "lt-plugin-event", event, ...payload }, "*");
}

function say(message, error = false) {
  el.status.textContent = message || "";
  el.status.classList.toggle("is-error", Boolean(error));
  clearTimeout(say.timer);
  if (message) say.timer = setTimeout(() => { el.status.textContent = ""; }, 4000);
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
  error.code = data.code || null;
  task.reject(error);
});

async function onContext(context) {
  state.context = context;
  document.body.dataset.theme = context.theme === "dark" ? "dark" : "light";
  const revisionId = context.selection?.revisionId || null;
  if (revisionId !== state.revisionId) {
    state.revisionId = revisionId;
    state.annotations = [];
    state.graphs = [];
    state.graphId = null;
    state.nodes.clear();
    state.refs = [];
    history.reset();
    resetSearch();
    renderAll();
    updateHistoryButtons();
    say("");
    await Promise.all([loadGraphs(), loadAnnotations()]);
  }
}

/* ---------------------------------------------------------------- 数据 */

async function loadGraphs() {
  if (!state.revisionId) {
    el.emptyHint.textContent = "先在书库里打开一本书，再回来建导图。";
    el.emptyHint.hidden = false;
    return;
  }
  try {
    const payload = await request(`/api/mindmaps?revision_id=${state.revisionId}`);
    state.graphs = payload?.graphs || [];
    renderGraphSelect();
    if (!state.graphs.length) {
      el.emptyHint.textContent = "这本书还没有导图，点左上角「＋ 新图」开始。";
      el.emptyHint.hidden = false;
      return;
    }
    const keep = state.graphs.some((item) => item.id === state.graphId);
    await openGraph(keep ? state.graphId : state.graphs[0].id);
  } catch (error) {
    say(error.message, true);
  }
}

async function openGraph(graphId) {
  try {
    const payload = await request(`/api/mindmaps/${graphId}`);
    if (graphId !== state.graphId) history.reset();
    state.graphId = graphId;
    applyGraph(payload);
    renderGraphSelect();
    resetSearch();
  } catch (error) {
    say(error.message, true);
  }
}

function applyGraph(payload) {
  if (!payload?.graph) return;
  state.nodes = new Map((payload.nodes || []).map((node) => [node.id, node]));
  state.refs = payload.refs || [];
  state.rev = payload.graph.rev;
  const active = state.selectedId && state.nodes.has(state.selectedId);
  if (!active) state.selectedId = null;
  renderAll();
  updateHistoryButtons();
}

function applyConflict(error, payload) {
  if (payload?.graph) {
    applyGraph(payload);
    say("这张图在另一个窗口被改过，已载入最新内容。", true);
    return;
  }
  say(error.message, true);
}

async function write(path, { method, body, track = true }) {
  if (track) history.record();
  try {
    const payload = await request(path, { method, body: { ...body, expected_rev: state.rev } });
    applyGraph(payload);
    return payload;
  } catch (error) {
    if (track) history.discard();
    if (error.status === 409) {
      // 409 的 current 在宿主的错误信息里没有结构化回传，重新拉一次拿到最新整图
      try { await openGraph(state.graphId); } catch { /* 打开失败时保持原状 */ }
      say("这张图在另一个窗口被改过，已载入最新内容。", true);
      return null;
    }
    say(error.message, true);
    return null;
  }
}

async function loadAnnotations() {
  if (!state.revisionId) {
    renderAnnotations();
    return;
  }
  try {
    const payload = await request(`/api/revisions/${state.revisionId}/annotations`);
    state.annotations = payload?.annotations || [];
  } catch (error) {
    state.annotations = [];
    say(`批注读取失败：${error.message}`, true);
  }
  renderAnnotations();
}

/* ---------------------------------------------------------------- 渲染：画布 */

function renderAll() {
  renderGraphSelect();
  renderCanvas();
  renderAnnotations();
  renderDetail();
  renderMeta();
}

function renderMeta() {
  const graph = currentGraph();
  if (!graph) {
    el.graphMeta.textContent = "";
    return;
  }
  const missing = state.refs.filter((ref) => ref.anchor_state === "MISSING").length;
  const parts = [
    graph.scope === "CHAPTER" ? "章节总结" : "全书总结",
    `${state.nodes.size} 个节点`,
    `${state.refs.length} 条引用`,
  ];
  if (missing) parts.push(`${missing} 条原文已失效`);
  el.graphMeta.textContent = parts.join(" · ");
}

function currentGraph() {
  return state.graphs.find((item) => item.id === state.graphId) || null;
}

function renderGraphSelect() {
  el.graphSelect.replaceChildren();
  if (!state.graphs.length) {
    const option = document.createElement("option");
    option.textContent = "（还没有导图）";
    option.value = "";
    el.graphSelect.append(option);
    el.graphSelect.disabled = true;
    return;
  }
  el.graphSelect.disabled = false;
  for (const graph of state.graphs) {
    const option = document.createElement("option");
    option.value = graph.id;
    option.textContent = `${graph.title}（${graph.scope === "CHAPTER" ? "章节" : "全书"}）`;
    option.selected = graph.id === state.graphId;
    el.graphSelect.append(option);
  }
}

function renderCanvas() {
  el.edges.replaceChildren();
  el.nodes.replaceChildren();
  const nodes = [...state.nodes.values()];
  el.emptyHint.hidden = nodes.length > 0 || !state.graphId;
  if (!nodes.length) {
    if (state.graphId) el.emptyHint.textContent = "双击空白处，或用 Tab 建第一个分支。";
    return;
  }
  const layout = layoutTree(nodes, (node) => estimateNodeSize(node.text, METRICS), METRICS);
  state.layout = layout;
  applyView();

  const missing = new Set(
    state.refs.filter((ref) => ref.anchor_state === "MISSING").map((ref) => ref.annotation_id),
  );
  for (const edge of layout.edges) {
    const path = document.createElementNS(SVG_NS, "path");
    const dx = Math.max(28, (edge.to.x - edge.from.x) * 0.5);
    path.setAttribute("d", `M${edge.from.x},${edge.from.y} C${edge.from.x + dx},${edge.from.y} `
      + `${edge.to.x - dx},${edge.to.y} ${edge.to.x},${edge.to.y}`);
    path.setAttribute("class", "mm-edge");
    el.edges.append(path);
  }

  const roots = new Set(layout.roots);
  const hitSet = new Set(state.search.hits);
  const currentHit = state.search.hits[state.search.cursor] || null;
  for (const node of nodes) {
    const box = layout.positions.get(node.id);
    if (!box) continue;
    const group = document.createElementNS(SVG_NS, "g");
    group.setAttribute("class", "mm-node"
      + (node.id === state.selectedId ? " is-selected" : "")
      + (roots.has(node.id) ? " is-root" : "")
      + (hitSet.has(node.id) ? " is-hit" : "")
      + (node.id === currentHit ? " is-hit-current" : ""));
    group.setAttribute("transform", `translate(${box.x},${box.y})`);
    group.dataset.nodeId = node.id;

    const foreign = document.createElementNS(SVG_NS, "foreignObject");
    foreign.setAttribute("width", String(box.w));
    foreign.setAttribute("height", String(box.h));
    const body = document.createElement("div");
    body.className = "mm-node-body";
    body.dataset.nodeId = node.id;
    if (node.color) body.style.borderColor = node.color;
    body.append(renderInline(node.text, {
      onRef: (annotationId) => revealAnnotation(annotationId, missing),
      empty: "（空节点，双击输入）",
    }));
    foreign.append(body);
    group.append(foreign);

    const childCount = nodes.filter((item) => item.parent_id === node.id).length;
    if (childCount) {
      const knob = document.createElementNS(SVG_NS, "circle");
      knob.setAttribute("class", "mm-collapse");
      knob.setAttribute("cx", String(box.w + 12));
      knob.setAttribute("cy", String(box.h / 2));
      knob.setAttribute("r", "9");
      knob.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleCollapse(node);
      });
      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("class", "mm-collapse-label");
      label.setAttribute("x", String(box.w + 12));
      label.setAttribute("y", String(box.h / 2));
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("dominant-baseline", "central");
      label.textContent = node.collapsed ? String(childCount) : "−";
      group.append(knob, label);
    }
    el.nodes.append(group);
  }
}

function applyView() {
  const { x, y, scale } = state.view;
  el.viewport.setAttribute("transform", `translate(${x},${y}) scale(${scale})`);
}

/* ---------------------------------------------------------------- 搜索 */

function resetSearch() {
  state.search = { query: "", hits: [], cursor: -1 };
  if (el.nodeSearch) el.nodeSearch.value = "";
  renderSearchCount();
}

function updateSearch(query) {
  const needle = String(query || "").trim().toLowerCase();
  state.search.query = needle;
  state.search.hits = [];
  state.search.cursor = -1;
  if (needle) {
    const hits = [];
    for (const node of state.nodes.values()) {
      if (`${node.text}\n${plainPreview(node.text, 999)}`.toLowerCase().includes(needle)) {
        hits.push(node.id);
      }
    }
    // 按阅读顺序排：先比较 x（层级），同层再比 y，符合「从上往下读」的直觉
    const positions = state.layout?.positions;
    hits.sort((left, right) => {
      const a = positions?.get(left);
      const b = positions?.get(right);
      if (!a || !b) return 0;
      return a.x - b.x || a.y - b.y;
    });
    state.search.hits = hits;
    state.search.cursor = hits.length ? 0 : -1;
  }
  applySearchCursor();
}

function applySearchCursor() {
  const { hits, cursor } = state.search;
  const current = cursor >= 0 ? hits[cursor] || null : null;
  if (current) state.selectedId = current;
  renderSearchCount();
  renderCanvas();
  renderDetail();
  if (current) centerOn(current);
}

function renderSearchCount() {
  const { hits, cursor, query } = state.search;
  const active = Boolean(query);
  el.searchPrev.hidden = !active;
  el.searchNext.hidden = !active;
  if (!active) {
    el.searchCount.textContent = "";
    return;
  }
  el.searchCount.textContent = hits.length ? `${cursor + 1}/${hits.length}` : "无";
}

function stepSearch(delta) {
  const { hits } = state.search;
  if (!hits.length) {
    say("没有匹配的节点。");
    return;
  }
  state.search.cursor = (state.search.cursor + delta + hits.length) % hits.length;
  applySearchCursor();
}

function centerOn(nodeId) {
  const box = state.layout?.positions.get(nodeId);
  if (!box) return;
  const width = el.stage.clientWidth;
  const height = el.stage.clientHeight;
  const { scale } = state.view;
  state.view.x = width / 2 - (box.x + box.w / 2) * scale;
  state.view.y = height / 2 - (box.y + box.h / 2) * scale;
  applyView();
}

/* ---------------------------------------------------------------- 渲染：批注池 */

function renderAnnotations() {
  el.annoList.replaceChildren();
  const query = state.annoQuery.trim().toLowerCase();
  const list = state.annotations.filter((item) => {
    if (!query) return true;
    return String(item.quote || "").toLowerCase().includes(query)
      || String(item.body || "").toLowerCase().includes(query)
      || String(item.pdf_page_index + 1).includes(query);
  });
  el.annoCount.textContent = state.annotations.length ? String(state.annotations.length) : "";
  if (!state.annotations.length) {
    const empty = document.createElement("p");
    empty.className = "mm-side-empty";
    empty.textContent = state.revisionId ? "这本书还没有批注。" : "先打开一本书。";
    el.annoList.append(empty);
    return;
  }
  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "mm-side-empty";
    empty.textContent = "没有匹配的批注。";
    el.annoList.append(empty);
    return;
  }
  for (const annotation of list) {
    const item = document.createElement("div");
    item.className = "mm-anno";
    item.title = "点一下：插进当前节点（没有选中就新建一个）";
    const quote = document.createElement("span");
    quote.className = "mm-anno-quote";
    quote.textContent = annotationText(annotation);
    const meta = document.createElement("span");
    meta.className = "mm-anno-meta";
    meta.textContent = `第 ${Number(annotation.pdf_page_index) + 1} 页 · ${kindLabel(annotation.kind)}`;
    item.append(quote, meta);
    item.addEventListener("click", () => insertAnnotation(annotation));
    el.annoList.append(item);
  }
}

function annotationText(annotation) {
  const quote = String(annotation.quote || "").trim();
  if (quote) return quote.length > 60 ? `${quote.slice(0, 60)}…` : quote;
  const body = plainPreview(annotation.body, 60);
  return body || "（空白批注）";
}

function kindLabel(kind) {
  return ({
    HIGHLIGHT: "划线", UNDERLINE: "下划线", TEXTBOX: "文本框",
    REGION: "区域", NOTE: "便签", AI_NOTE: "AI 解释",
  })[kind] || "批注";
}

/* ---------------------------------------------------------------- 渲染：详情 */

async function renderDetail() {
  const node = state.selectedId ? state.nodes.get(state.selectedId) : null;
  el.detail.hidden = !node;
  if (!node) return;
  el.detail.replaceChildren();

  const heading = document.createElement("h3");
  heading.textContent = "节点详情";
  el.detail.append(heading);

  const body = document.createElement("div");
  body.className = "mm-detail-body";
  await fillBlock(body, node.text);
  el.detail.append(body);

  const actions = document.createElement("div");
  actions.className = "mm-detail-actions";
  actions.append(
    actionButton("编辑", () => startEdit(node.id)),
    actionButton("加子节点", () => createNode({ parentId: node.id })),
    actionButton("加兄弟", () => createNode({ siblingOf: node.id })),
    actionButton("删除", () => deleteNode(node)),
  );
  for (const color of ["#c0392b", "#1d9e75", "#378add", "#ba7517", "#888780"]) {
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.title = "标记颜色";
    swatch.style.width = "20px";
    swatch.style.height = "20px";
    swatch.style.padding = "0";
    swatch.style.background = color;
    swatch.style.borderColor = color;
    swatch.addEventListener("click", () => setColor(node, color));
    actions.append(swatch);
  }
  el.detail.append(actions);

  const refHeading = document.createElement("h3");
  refHeading.textContent = "关联批注";
  el.detail.append(refHeading);

  const refs = state.refs.filter((ref) => ref.node_id === node.id);
  if (!refs.length) {
    const empty = document.createElement("p");
    empty.className = "mm-detail-empty";
    empty.textContent = "编辑节点时输入 @ 可以引用本书批注。";
    el.detail.append(empty);
    return;
  }
  const list = document.createElement("div");
  list.className = "mm-ref-list";
  for (const ref of refs) {
    const item = document.createElement("div");
    item.className = "mm-ref-item" + (ref.anchor_state === "MISSING" ? " is-missing" : "");
    item.textContent = `${ref.quote_snapshot || ref.annotation_id.slice(0, 8)}`
      + (Number.isFinite(Number(ref.page_index)) ? ` · 第 ${Number(ref.page_index) + 1} 页` : "");
    if (ref.anchor_state === "MISSING") item.title = "原批注已删除，引用内容仍保留";
    else item.addEventListener("click", () => revealAnnotation(ref.annotation_id, new Set()));
    list.append(item);
  }
  el.detail.append(list);
}

function actionButton(label, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", handler);
  return button;
}

async function blockRenderer() {
  if (state.blockRenderer !== undefined) return state.blockRenderer;
  try {
    const [markedModule, purifyModule] = await Promise.all([
      import("/vendor/marked.esm.js"),
      import("/vendor/purify.es.mjs"),
    ]);
    const marked = markedModule.marked || markedModule.default;
    const purifier = purifyModule.default(window);
    state.blockRenderer = (text) => purifier.sanitize(marked.parse(text), {
      FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "img", "a"],
      FORBID_ATTR: ["href", "src", "srcset", "style"],
    });
  } catch {
    state.blockRenderer = false;
  }
  return state.blockRenderer;
}

async function fillBlock(container, text) {
  const source = String(text || "").trim();
  if (!source) {
    const empty = document.createElement("p");
    empty.className = "mm-detail-empty";
    empty.textContent = "（空节点）";
    container.append(empty);
    return;
  }
  const render = await blockRenderer();
  if (typeof render === "function") {
    container.innerHTML = render(source);
    return;
  }
  container.append(renderInline(source, { empty: "（空节点）" }));
}

/* ---------------------------------------------------------------- 图操作 */

function openGraphDialog(mode) {
  const graph = mode === "edit" ? currentGraph() : null;
  if (mode === "edit" && !graph) {
    say("还没有可管理的导图。", true);
    return;
  }
  state.dialogMode = mode;
  el.dialogTitle.value = graph ? graph.title : "全书总结";
  el.dialogScope.value = graph ? graph.scope : "BOOK";
  el.dialogChapter.value = (graph && graph.chapter_title_snapshot) || "";
  el.dialogChapterField.hidden = (graph ? graph.scope : "BOOK") !== "CHAPTER";
  el.dialogSubmit.textContent = graph ? "保存" : "创建";
  el.dialogDelete.hidden = !graph;
  el.dialog.showModal();
}

async function createGraph({ title, scope, chapter }) {
  if (!state.revisionId) {
    say("先在书库里打开一本书。", true);
    return;
  }
  try {
    const payload = await request("/api/mindmaps", {
      method: "POST",
      body: {
        title: title || undefined,
        scope,
        book_source_revision_id: state.revisionId,
        chapter_title: chapter || null,
      },
    });
    history.reset();
    state.graphId = payload.graph.id;
    applyGraph(payload);
    await loadGraphs();
    say("已新建导图");
  } catch (error) {
    say(error.message, true);
  }
}

async function updateGraph({ title, scope, chapter }) {
  const graph = currentGraph();
  if (!graph) return;
  try {
    const payload = await request(`/api/mindmaps/${graph.id}`, {
      method: "PATCH",
      body: {
        title,
        scope,
        chapter_title: scope === "CHAPTER" ? (chapter || null) : null,
        expected_rev: state.rev,
      },
    });
    applyGraph(payload);
    const index = state.graphs.findIndex((item) => item.id === graph.id);
    if (index >= 0) state.graphs[index] = { ...state.graphs[index], ...payload.graph };
    renderGraphSelect();
    renderMeta();
    say("已保存导图设置");
  } catch (error) {
    if (error.status === 409) {
      await openGraph(graph.id);
      say("这张图在另一个窗口被改过，已载入最新内容。", true);
      return;
    }
    say(error.message, true);
  }
}

async function deleteCurrentGraph() {
  const graph = currentGraph();
  if (!graph) return;
  if (!window.confirm(`删除「${graph.title}」？节点和引用会一起删掉。`)) return;
  try {
    await request(`/api/mindmaps/${graph.id}`, { method: "DELETE" });
    history.reset();
    state.graphId = null;
    state.nodes = new Map();
    state.refs = [];
    resetSearch();
    el.dialog.close();
    await loadGraphs();
    renderAll();
    say("已删除导图");
  } catch (error) {
    say(error.message, true);
  }
}

async function sweepAnnotations() {
  if (!state.revisionId) {
    say("先在书库里打开一本书。", true);
    return;
  }
  if (!state.annotations.length) {
    say("这本书还没有批注，没什么可摊的。", true);
    return;
  }
  let chapters = [];
  try {
    const outline = await request(`/api/revisions/${state.revisionId}/outline?stored=1`);
    chapters = outline?.nodes || [];
  } catch {
    chapters = [];  // 目录读不到就按页段分组，不拦流程
  }
  const tree = buildAnnotationTree({
    bookTitle: currentGraph()?.book_title_snapshot
      || state.context?.selection?.bookTitle || "",
    chapters,
    annotations: state.annotations,
  });
  const book = currentGraph()?.book_title_snapshot || "本书";
  const hint = tree.chapters
    ? `按 ${tree.chapters} 个章节分组，共 ${tree.total} 条批注。`
    : `按每 20 页一段分组，共 ${tree.total} 条批注。`;
  if (!window.confirm(`《${book}》\n${hint}\n\n会新建一张「${SWEEP_TITLE}」，不影响现有导图。继续？`)) {
    return;
  }
  let title = SWEEP_TITLE;
  for (let index = 2; state.graphs.some((item) => item.title === title); index += 1) {
    title = `${SWEEP_TITLE} ${index}`;
  }
  try {
    const created = await request("/api/mindmaps", {
      method: "POST",
      body: {
        title,
        scope: "BOOK",
        book_source_revision_id: state.revisionId,
      },
    });
    const graphId = created.graph.id;
    const result = await request(`/api/mindmaps/${graphId}/batch`, {
      method: "POST",
      body: { nodes: tree.nodes, expected_rev: created.graph.rev },
    });
    history.reset();
    state.graphId = graphId;
    applyGraph(result);
    await loadGraphs();
    say(tree.warning || `已生成「${title}」，含 ${tree.imported} 条批注。`);
  } catch (error) {
    say(error.message, true);
  }
}

async function exportGraph() {
  const graph = currentGraph();
  if (!graph) {
    say("先新建或选择一张导图。", true);
    return;
  }
  try {
    say("正在准备导出…");
    const result = await request(
      `/api/mindmaps/${graph.id}/export?save=1&dialog=1`, { timeout: 0 },
    );
    if (result?.cancelled) {
      say("已取消导出。");
    } else if (result?.path) {
      say(`已导出：${result.filename || result.path}`);
    } else {
      say("已导出到「下载」文件夹。");
    }
  } catch (error) {
    say(error.message, true);
  }
}

async function createNode({ parentId = null, siblingOf = null, text = "" } = {}) {
  if (!state.graphId) {
    say("先新建一张导图。", true);
    return null;
  }
  let parent = parentId;
  let after = null;
  if (siblingOf) {
    const sibling = state.nodes.get(siblingOf);
    parent = sibling?.parent_id ?? null;
    after = siblingOf;
  }
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes`, {
    method: "POST",
    body: {
      parent_id: parent,
      after_id: after,
      text,
    },
  });
  if (!payload) return null;
  const created = payload.node_id;
  state.selectedId = created;
  renderAll();
  startEdit(created);
  return created;
}

async function deleteNode(node) {
  const children = [...state.nodes.values()].filter((item) => item.parent_id === node.id);
  if (children.length && !window.confirm(`连同 ${children.length} 个子分支一起删除？`)) return;
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes/${node.id}`, {
    method: "DELETE",
  });
  if (!payload) return;
  state.selectedId = null;
  renderAll();
}

async function toggleCollapse(node) {
  await write(`/api/mindmaps/${state.graphId}/nodes/${node.id}`, {
    method: "PATCH",
    body: { collapsed: !node.collapsed },
  });
}

async function setColor(node, color) {
  await write(`/api/mindmaps/${state.graphId}/nodes/${node.id}`, {
    method: "PATCH",
    body: { color: color === node.color ? null : color },
  });
}

async function moveNode(nodeId, parentId) {
  if (nodeId === parentId) return;
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes/${nodeId}`, {
    method: "PATCH",
    body: { parent_id: parentId },
  });
  if (payload) say("已移动分支");
}

async function insertAnnotation(annotation) {
  const label = annotationText(annotation).replace(/[}\n]/g, " ").trim();
  const marker = `@{${annotation.id}|${label}}`;
  const quote = String(annotation.quote || "").trim();
  const chunk = quote ? `> 「${quote}」\n\n${marker}` : marker;
  const target = state.selectedId ? state.nodes.get(state.selectedId) : null;
  if (!target) {
    await createNode({ text: chunk, parentId: null });
    return;
  }
  const text = target.text ? `${target.text}\n\n${chunk}` : chunk;
  await saveText(target.id, text);
  state.selectedId = target.id;
  renderAll();
}

function revealAnnotation(annotationId, missing = new Set()) {
  if (missing.has(annotationId)) {
    say("这条批注已删除，引用内容仍在节点里。", true);
    return;
  }
  const annotation = state.annotations.find((item) => item.id === annotationId);
  const page = annotation ? Number(annotation.pdf_page_index) : NaN;
  if (!Number.isFinite(page)) {
    say("找不到这条批注的页码。", true);
    return;
  }
  notify("reveal-page", { page, offset: 0 });
}

/* ---------------------------------------------------------------- 编辑 */

function startEdit(nodeId) {
  const node = state.nodes.get(nodeId);
  const box = state.layout?.positions.get(nodeId);
  if (!node || !box) return;
  commitEdit();
  state.selectedId = nodeId;
  const rect = el.stage.getBoundingClientRect();
  const editor = document.createElement("textarea");
  editor.className = "mm-editor";
  editor.value = node.text;
  editor.spellcheck = false;
  editor.style.left = `${state.view.x + box.x * state.view.scale}px`;
  editor.style.top = `${state.view.y + box.y * state.view.scale}px`;
  editor.style.width = `${Math.max(220, box.w * state.view.scale)}px`;
  editor.style.minHeight = `${box.h * state.view.scale}px`;
  el.stage.append(editor);
  state.editing = { nodeId, editor, original: node.text, mention: null };
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
  autoGrow(editor);

  editor.addEventListener("input", () => {
    autoGrow(editor);
    updateMention();
  });
  editor.addEventListener("click", updateMention);
  editor.addEventListener("keydown", onEditorKey);
  editor.addEventListener("blur", () => {
    setTimeout(() => {
      if (state.editing?.editor === editor) commitEdit();
    }, 0);
  });
  renderCanvas();
  el.nodes.querySelector(`[data-node-id="${nodeId}"]`)?.classList.add("is-editing");
  return rect;
}

function autoGrow(editor) {
  editor.style.height = "auto";
  editor.style.height = `${Math.max(44, editor.scrollHeight)}px`;
}

function onEditorKey(event) {
  const editing = state.editing;
  if (!editing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    cancelEdit();
    return;
  }
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    commitEdit();
    return;
  }
  if (editing.mention && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    moveMentionCursor(event.key === "ArrowDown" ? 1 : -1);
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    const nodeId = editing.nodeId;
    commitEdit();
    setTimeout(() => createNode({ parentId: nodeId }), 0);
  }
}

function cancelEdit() {
  const editing = state.editing;
  if (!editing) return;
  state.editing = null;
  hideMention();
  editing.editor.remove();
  renderCanvas();
  renderDetail();
}

async function commitEdit() {
  const editing = state.editing;
  if (!editing) return;
  state.editing = null;
  hideMention();
  const value = editing.editor.value;
  editing.editor.remove();
  if (value === editing.original) {
    renderCanvas();
    renderDetail();
    return;
  }
  await saveText(editing.nodeId, value);
}

function saveText(nodeId, text) {
  clearTimeout(state.saveTimer);
  return new Promise((resolve) => {
    state.saveTimer = setTimeout(async () => {
      await write(`/api/mindmaps/${state.graphId}/nodes/${nodeId}`, {
        method: "PATCH",
        body: { text },
      });
      resolve();
    }, SAVE_DELAY);
  });
}

/* ---------------------------------------------------------------- @ 候选 */

function updateMention() {
  const editing = state.editing;
  if (!editing) return;
  const editor = editing.editor;
  const caret = editor.selectionStart ?? editor.value.length;
  const mention = activeMention(editor.value, caret);
  editing.mention = mention ? { ...mention, caret, cursor: 0 } : null;
  if (!mention) {
    hideMention();
    return;
  }
  renderMention();
}

function mentionCandidates(query) {
  const needle = String(query || "").toLowerCase();
  const list = state.annotations.filter((item) => {
    if (!needle) return true;
    return String(item.quote || "").toLowerCase().includes(needle)
      || String(item.body || "").toLowerCase().includes(needle)
      || String(item.pdf_page_index + 1) === needle;
  });
  return list.slice(0, 40);
}

function renderMention() {
  const editing = state.editing;
  if (!editing?.mention) return;
  const items = mentionCandidates(editing.mention.query);
  el.mention.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "mm-mention-empty";
    empty.textContent = "没有匹配的批注";
    el.mention.append(empty);
  }
  const editorRect = editing.editor.getBoundingClientRect();
  const stageRect = el.stage.getBoundingClientRect();
  el.mention.hidden = false;
  el.mention.style.left = `${Math.max(4, editorRect.left - stageRect.left)}px`;
  el.mention.style.top = `${editorRect.bottom - stageRect.top + 4}px`;
  items.forEach((annotation, index) => {
    const item = document.createElement("div");
    item.className = "mm-mention-item" + (index === editing.mention.cursor ? " is-active" : "");
    const title = document.createElement("div");
    title.textContent = annotationText(annotation);
    const meta = document.createElement("small");
    meta.textContent = `第 ${Number(annotation.pdf_page_index) + 1} 页 · ${kindLabel(annotation.kind)}`;
    item.append(title, meta);
    item.addEventListener("mousedown", (event) => {
      event.preventDefault();
      pickMention(annotation);
    });
    el.mention.append(item);
  });
  editing.mention.items = items;
}

function moveMentionCursor(delta) {
  const editing = state.editing;
  if (!editing?.mention?.items?.length) return;
  const size = editing.mention.items.length;
  editing.mention.cursor = (editing.mention.cursor + delta + size) % size;
  renderMention();
}

function pickMention(annotation) {
  const editing = state.editing;
  if (!editing?.mention) return;
  const label = annotationText(annotation);
  const result = insertRef(editing.editor.value, editing.mention, {
    id: annotation.id,
    label,
    page: annotation.pdf_page_index,
  });
  editing.editor.value = result.text;
  editing.editor.setSelectionRange(result.caret, result.caret);
  editing.mention = null;
  hideMention();
  autoGrow(editing.editor);
  editing.editor.focus();
}

function hideMention() {
  el.mention.hidden = true;
  el.mention.replaceChildren();
}

/* ---------------------------------------------------------------- 事件 */

el.graphSelect.addEventListener("change", () => {
  const graphId = el.graphSelect.value;
  if (graphId && graphId !== state.graphId) openGraph(graphId);
});

el.graphNew.addEventListener("click", () => openGraphDialog("create"));

el.graphManage.addEventListener("click", () => openGraphDialog("edit"));

el.graphSweep.addEventListener("click", () => { sweepAnnotations(); });

el.graphExport.addEventListener("click", () => { exportGraph(); });

el.dialogDelete.addEventListener("click", () => { deleteCurrentGraph(); });

el.undo.addEventListener("click", () => { doUndo(); });

el.redo.addEventListener("click", () => { doRedo(); });

el.dialogScope.addEventListener("change", () => {
  const isChapter = el.dialogScope.value === "CHAPTER";
  el.dialogChapterField.hidden = !isChapter;
  // 编辑已有图时不要覆盖用户填的标题
  if (state.dialogMode !== "create") return;
  el.dialogTitle.value = isChapter ? "章节总结" : "全书总结";
});

el.dialogCancel.addEventListener("click", () => el.dialog.close());

el.dialogForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const scope = el.dialogScope.value;
  const chapter = el.dialogChapter.value.trim();
  const title = el.dialogTitle.value.trim() || (scope === "CHAPTER" ? "章节总结" : "全书总结");
  if (state.dialogMode === "edit") updateGraph({ title, scope, chapter });
  else createGraph({ title, scope, chapter });
  el.dialog.close();
});

el.nodeSearch.addEventListener("input", () => updateSearch(el.nodeSearch.value));

el.nodeSearch.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    stepSearch(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    resetSearch();
    renderCanvas();
    renderDetail();
  }
});

el.searchNext.addEventListener("click", () => stepSearch(1));

el.searchPrev.addEventListener("click", () => stepSearch(-1));

el.annoSearch.addEventListener("input", () => {
  state.annoQuery = el.annoSearch.value;
  renderAnnotations();
});

el.canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  // 引用 chip 自己处理点击：这里如果重建画布，原先的 chip 会被移除，
  // 浏览器就不会再派发 click 给它（"点了没反应"就是这么来的）。
  if (event.target.closest?.(".mm-ref")) return;
  const target = event.target.closest?.("[data-node-id]");
  if (!target) {
    state.selectedId = null;
    commitEdit();
    renderCanvas();
    renderDetail();
    startPan(event);
    return;
  }
  const nodeId = target.dataset.nodeId;
  state.selectedId = nodeId;
  renderCanvas();
  renderDetail();
  startDragNode(event, nodeId);
});

el.canvas.addEventListener("dblclick", (event) => {
  const target = event.target.closest?.("[data-node-id]");
  if (target) {
    event.preventDefault();
    startEdit(target.dataset.nodeId);
    return;
  }
  if (state.graphId) createNode({ parentId: null });
});

el.canvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  if (event.ctrlKey || event.metaKey) {
    const factor = event.deltaY > 0 ? 0.92 : 1.08;
    state.view.scale = Math.max(0.3, Math.min(2.4, state.view.scale * factor));
  } else {
    state.view.x -= event.shiftKey ? event.deltaY : event.deltaX;
    state.view.y -= event.shiftKey ? 0 : event.deltaY;
  }
  applyView();
  if (state.editing) {
    cancelEdit();
  }
}, { passive: false });

function startPan(event) {
  const start = { x: event.clientX, y: event.clientY, vx: state.view.x, vy: state.view.y };
  el.canvas.classList.add("is-panning");
  const move = (moveEvent) => {
    state.view.x = start.vx + (moveEvent.clientX - start.x);
    state.view.y = start.vy + (moveEvent.clientY - start.y);
    applyView();
  };
  const up = () => {
    el.canvas.classList.remove("is-panning");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startDragNode(event, nodeId) {
  const start = { x: event.clientX, y: event.clientY };
  let dragged = false;
  const move = (moveEvent) => {
    if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) > 8) dragged = true;
  };
  const up = (upEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!dragged) return;
    const drop = document.elementFromPoint(upEvent.clientX, upEvent.clientY)
      ?.closest?.("[data-node-id]");
    const parentId = drop?.dataset.nodeId;
    if (parentId && parentId !== nodeId) moveNode(nodeId, parentId);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

window.addEventListener("keydown", (event) => {
  if (state.editing) return;
  const target = event.target;
  if (target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
  const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
  if (mod) {
    const key = String(event.key || "").toLowerCase();
    if (key === "z") {
      event.preventDefault();
      if (event.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (key === "y") {
      event.preventDefault();
      doRedo();
      return;
    }
  }
  if (!state.selectedId) return;
  const node = state.nodes.get(state.selectedId);
  if (!node) return;
  if (event.key === "Tab") {
    event.preventDefault();
    createNode({ parentId: node.id });
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    createNode({ siblingOf: node.id });
    return;
  }
  if (event.key === "F2") {
    event.preventDefault();
    startEdit(node.id);
    return;
  }
  if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    deleteNode(node);
  }
});

window.addEventListener("resize", () => {
  if (state.editing) cancelEdit();
});

/* ---------------------------------------------------------------- 启动 */

document.body.dataset.theme = new URLSearchParams(location.search).get("theme") === "dark"
  ? "dark" : "light";
renderAll();
updateHistoryButtons();
say("等待书籍上下文…");
