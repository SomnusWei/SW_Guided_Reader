// Book-wide annotation list. Reads the full list from the service, groups it by
// PDF page and keeps edits/deletes in sync with the page overlay through callbacks.
import {
  annotationBadgeLabel, annotationBodyText, annotationKind, isExcerptNote,
} from "/annotation-display.js";
import {
  ANNOTATION_COLOR_LABELS, annotationColor, annotationJumpTarget, annotationPageIndex, colorLabel, isHexColor,
} from "/annotation-ui.js";

export function createAnnotationPanel({
  api, revisionId, goToPage, announce, annotationUI,
  onChanged = () => {}, onDeleted = () => {},
  exportMarkdown = null, syncAll = null, syncVisible = () => false, onRender = () => {},
}) {
  const panel = document.getElementById("annotations-panel");
  const list = document.getElementById("annotations-list");
  const empty = document.getElementById("annotations-empty");
  const status = document.getElementById("annotations-status");
  const exportButton = document.getElementById("annotations-export");
  const syncButton = document.getElementById("annotations-sync");
  let values = [];
  let loadedFor = null;
  let loading = false;

  // -------------------------------------------------------------------------
  // 按颜色筛选（用户 2026-12-10 要求）
  // -------------------------------------------------------------------------
  // 原来那排色块是"新建批注时选色"，但拖拽画框的批注已经能在气泡里改色，
  // 调色板就重复了。改成筛选器复用同一排色块。
  //
  // 空集合 = 不筛选，显示全部。多选时取并集（黄色+红色 = 两种都显示）。
  const activeFilters = new Set();

  function annotationTone(annotation) {
    // 颜色统一走 annotationColor()，它会把 color / highlight_style 归一，
    // 自定义 #RRGGBB 也算一种"颜色"，用大写值本身当筛选键。
    return String(annotationColor(annotation) || "YELLOW").toUpperCase();
  }

  function passesFilter(annotation) {
    if (!activeFilters.size) return true;
    return activeFilters.has(annotationTone(annotation));
  }

  function syncFilterControls() {
    const box = document.getElementById("annotation-filter-count");
    const clear = document.getElementById("annotation-filter-clear");
    document.querySelectorAll('input[name="annotation-filter-color"]').forEach((input) => {
      input.checked = activeFilters.has(input.value.toUpperCase());
    });
    if (box) {
      const filtered = values.filter(passesFilter).length;
      box.hidden = !activeFilters.size;
      box.textContent = activeFilters.size ? `${filtered} / ${values.length} 条` : "";
    }
    if (clear) clear.hidden = !activeFilters.size;
  }

  // 用事件委托而不是逐个绑定：
  // annotation-panel.js 是模块，执行时机可能早于面板 DOM 就绪，
  // 逐个 querySelectorAll 绑定时元素可能还不存在，监听器会静默丢失。
  document.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    if (input.name !== "annotation-filter-color") return;
    const key = input.value.toUpperCase();
    if (input.checked) activeFilters.add(key);
    else activeFilters.delete(key);
    render();
  });

  document.addEventListener("click", (event) => {
    const button = event.target;
    if (!(button instanceof HTMLElement) || button.id !== "annotation-filter-clear") return;
    activeFilters.clear();
    render();
  });

  exportButton?.addEventListener("click", () => exportMarkdown?.());
  syncButton?.addEventListener("click", async () => {
    if (!syncAll) return;
    syncButton.disabled = true;
    try {
      await syncAll();
    } finally {
      syncButton.disabled = false;
    }
  });

  function sortAnnotations(items) {
    return [...items].sort((left, right) => annotationPageIndex(left) - annotationPageIndex(right)
      || String(left.created_at || "").localeCompare(String(right.created_at || ""))
      || String(left.id).localeCompare(String(right.id)));
  }

  async function load({force = false} = {}) {
    const revision = revisionId();
    if (!revision || loading) return;
    if (!force && loadedFor === revision && values.length) { render(); return; }
    loading = true;
    status.hidden = false;
    status.textContent = "正在读取批注…";
    try {
      const payload = await api(`/api/revisions/${revision}/annotations`);
      values = sortAnnotations(payload.annotations || []);
      loadedFor = revision;
      status.hidden = true;
    } catch (_error) {
      // Older services only expose the per-page list; show the current page instead
      // of an empty panel and say so plainly.
      try {
        const page = Number(document.getElementById("page-number")?.value || 1) - 1;
        const payload = await api(`/api/revisions/${revision}/annotations?page=${page}`);
        values = sortAnnotations(payload.annotations || []);
        loadedFor = revision;
        status.hidden = false;
        status.textContent = "当前服务只提供本页批注列表。";
      } catch (error) {
        values = [];
        status.hidden = false;
        status.textContent = error.message || "批注暂时无法读取。";
      }
    } finally {
      loading = false;
      render();
    }
  }

  function setValues(next) {
    values = sortAnnotations(next);
    render();
  }

  function upsert(annotation) {
    const index = values.findIndex((value) => value.id === annotation.id);
    const next = [...values];
    if (index >= 0) next[index] = {...next[index], ...annotation};
    else next.push(annotation);
    values = sortAnnotations(next);
    render();
  }

  function remove(annotationId) {
    values = values.filter((value) => value.id !== annotationId);
    render();
  }

  /**
   * 从事件里取鼠标坐标，作为确认框的锚点。
   * 键盘触发（Enter/Space）的 detail 是 0 且没有真实光标位置，
   * 这时退回按钮自身中心，避免确认框弹到屏幕角落。
   */
  function pointerAnchor(event) {
    if (!event) return null;
    if (typeof event.clientX === "number" && (event.clientX || event.clientY)) {
      return { x: event.clientX, y: event.clientY };
    }
    const target = event.currentTarget || event.target;
    const rect = target?.getBoundingClientRect?.();
    if (!rect) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }

  function actionButton(label, run, className = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.addEventListener("click", run);
    return button;
  }

  function isExcerpt(annotation) {
    return isExcerptNote(annotation);
  }

  function bodyText(annotation) {
    return annotationBodyText(annotation);
  }

  // 跳到批注所在位置并高亮闪烁。页面渲染是异步的，先多试几次 flash，
  // 确保翻页后新渲染出来的标记也能闪到。
  function jumpToAnnotation(annotation) {
    const {page, y} = annotationJumpTarget(annotation);
    goToPage(page, y);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      setTimeout(() => annotationUI?.flash(annotation.id), attempt * 250);
    }
  }

  function renderItem(annotation) {
    const item = document.createElement("article");
    item.className = "annotation-item";
    item.dataset.annotationId = annotation.id;
    // 整条内容可点击跳转；键盘用户用 Enter/空格同样触发。
    item.tabIndex = 0;
    item.addEventListener("click", (event) => {
      if (event.target.closest("button, a, input, textarea, select, form")) return;
      jumpToAnnotation(annotation);
    });
    item.addEventListener("keydown", (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === item) {
        event.preventDefault();
        jumpToAnnotation(annotation);
      }
    });
    const kind = annotationKind(annotation);
    item.dataset.kind = kind;
    const excerptItem = isExcerpt(annotation);
    if (excerptItem) item.dataset.excerpt = "true";
    const head = document.createElement("div");
    head.className = "annotation-item-head";
    const badge = document.createElement("span");
    badge.className = `annotation-badge annotation-badge-${kind.toLowerCase()}`;
    badge.textContent = annotationBadgeLabel(annotation);
    const swatch = document.createElement("span");
    const annotationTone = annotationColor(annotation);
    swatch.className = `annotation-swatch annotation-style-${isHexColor(annotationTone) ? "yellow" : annotationTone.toLowerCase()}`;
    if (isHexColor(annotationTone)) swatch.style.background = annotationTone;
    swatch.title = colorLabel(annotationTone);
    head.append(badge, swatch);
    if (annotation.source_kind === "AI_SAVED") {
      const saved = document.createElement("span");
      saved.className = "annotation-badge annotation-badge-ai";
      saved.textContent = "AI";
      head.append(saved);
    }
    const jump = actionButton(`PDF 第 ${annotationPageIndex(annotation) + 1} 页`, () => {
      jumpToAnnotation(annotation);
    }, "annotation-jump");
    head.append(jump);
    item.append(head);

    if (annotation.quote && kind !== "AI_NOTE") {
      const quote = document.createElement("q");
      quote.className = "annotation-quote";
      quote.textContent = annotation.quote;
      item.append(quote);
    }
    const body = document.createElement("p");
    body.className = "annotation-body";
    const text = bodyText(annotation);
    body.textContent = text || (kind === "TEXTBOX" ? "（空文本框）" : "（无文字）");
    item.append(body);

    const actions = document.createElement("div");
    actions.className = "annotation-item-actions";
    if (kind !== "AI_NOTE") {
      actions.append(actionButton("编辑", () => beginEdit(annotation, body)));
      if (["HIGHLIGHT", "UNDERLINE"].includes(kind)) {
        actions.append(actionButton("改颜色", () => cycleColor(annotation)));
      }
    }
    // 传鼠标坐标，让二次确认贴着鼠标弹（而不是固定屏幕中央）
    actions.append(actionButton("删除", (event) => {
      deleteAnnotation(annotation, pointerAnchor(event));
    }, "annotation-delete"));
    item.append(actions);
    return item;
  }

  function beginEdit(annotation, target) {
    if (target.dataset.editing === "true") return;
    target.dataset.editing = "true";
    const form = document.createElement("form");
    form.className = "annotation-edit-form";
    const area = document.createElement("textarea");
    area.rows = 3;
    area.maxLength = 1000;
    area.value = annotation.body || "";
    area.setAttribute("aria-label", "批注内容");
    const row = document.createElement("div");
    row.className = "annotation-edit-actions";
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "保存";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "取消";
    row.append(save, cancel);
    form.append(area, row);
    target.replaceWith(form);
    area.focus({preventScroll: true});
    cancel.addEventListener("click", () => {
      target.dataset.editing = "false";
      form.replaceWith(target);
    });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.stopPropagation(); cancel.click(); }
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const revision = revisionId();
      if (!revision) return;
      save.disabled = true;
      try {
        const payload = await api(`/api/revisions/${revision}/annotations/${annotation.id}`, {
          method: "PATCH",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({body: area.value.trim() || null}),
        });
        const updated = payload?.annotation || payload || {...annotation, body: area.value.trim() || null};
        upsert(updated);
        onChanged(updated);
        announce("批注已更新。");
      } catch (error) {
        announce(error.message || "批注未更新。", true);
        save.disabled = false;
      }
    });
  }

  // -------------------------------------------------------------------------
  // 气泡确认 + 就地操作气泡
  // -------------------------------------------------------------------------
  // 两个都是"贴着触发点弹一个小卡片"，不用模态对话框：
  //   · 阅读时被系统弹窗打断很烦，且 confirm 在 WebView2 里会阻塞渲染
  //   · 位置跟着点击处走，用户视线不用离开批注

  /** 当前打开的气泡（同一时刻只允许一个）。 */
  let activeBubble = null;

  function closeBubble() {
    if (!activeBubble) return;
    activeBubble.remove();
    activeBubble = null;
    document.removeEventListener("pointerdown", onBubbleOutside, true);
    document.removeEventListener("keydown", onBubbleKey, true);
  }

  function onBubbleOutside(event) {
    if (activeBubble && !activeBubble.contains(event.target)) closeBubble();
  }

  function onBubbleKey(event) {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeBubble();
    }
  }

  /**
   * 把气泡放到点击点附近，并保证不超出视口。
   * 空间不够时自动翻到上方/左侧——这是"任意尺寸下不被裁掉"的兜底。
   */
  function placeBubble(bubble, x, y) {
    document.body.append(bubble);
    const rect = bubble.getBoundingClientRect();
    const margin = 8;

    let left = x - rect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));

    let top = y + 10;
    if (top + rect.height > window.innerHeight - margin) {
      top = y - rect.height - 10;              // 下方放不下就翻到上方
    }
    top = Math.max(margin, top);

    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;

    activeBubble = bubble;
    document.addEventListener("pointerdown", onBubbleOutside, true);
    document.addEventListener("keydown", onBubbleKey, true);
  }

  /**
   * 气泡二次确认。返回 Promise<boolean>。
   * 点「取消」、点空白处、按 Esc 都算取消。
   */
  function confirmBubble(message, { confirmLabel = "删除", danger = true, anchor = null } = {}) {
    closeBubble();
    return new Promise((resolve) => {
      const bubble = document.createElement("div");
      bubble.className = "annotation-bubble annotation-bubble-confirm";
      bubble.setAttribute("role", "alertdialog");
      bubble.setAttribute("aria-label", "确认删除");

      const text = document.createElement("p");
      text.className = "annotation-bubble-text";
      text.textContent = message;

      const row = document.createElement("div");
      row.className = "annotation-bubble-actions";

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "annotation-bubble-cancel";
      cancel.textContent = "取消";

      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = danger ? "annotation-bubble-danger" : "annotation-bubble-primary";
      ok.textContent = confirmLabel;

      row.append(cancel, ok);
      bubble.append(text, row);

      const finish = (value) => {
        closeBubble();
        resolve(value);
      };
      cancel.addEventListener("click", () => finish(false));
      ok.addEventListener("click", () => finish(true));

      /*
        跟随鼠标弹出（用户 2026-12-10 要求）。
        原来固定放在屏幕中央偏上，用户点完「删除」得把视线移到屏幕中央，
        鼠标和确认框分离，容易误判"没反应"。

        anchor 由调用方在点击瞬间记录 { x, y }（clientX/clientY）。
        拿不到坐标（键盘触发、程序调用）时退回中央偏上。
      */
      const x = Number.isFinite(anchor?.x) ? anchor.x : window.innerWidth / 2;
      const y = Number.isFinite(anchor?.y) ? anchor.y : Math.max(60, window.innerHeight * 0.18);
      placeBubble(bubble, x, y);
      ok.focus({ preventScroll: true });
    });
  }

  /**
   * PDF 上点批注后弹出的操作气泡：改色 + 删除。
   * 改色按钮循环切换（与列表里的「改颜色」一致），删除走二次确认。
   */
  function openQuickActions(annotation, x, y) {
    closeBubble();

    const kind = annotationKind(annotation);
    /*
      哪些批注能在气泡里改色（2026-12-11）。

      原来只认 HIGHLIGHT / UNDERLINE，区域高亮（REGION）虽然也带 color 字段、
      后端也支持 PATCH，但气泡里就是不给「改颜色」按钮 —— 用户点了只能删。

      现在把 REGION 加进来：它的渲染本来就按 annotation-style-* / hex 上色，
      改色后 onChanged 会重绘，和普通高亮走同一条路。
      TEXTBOX / NOTE 仍是纯色块里的文字，改色意义不大，先不加。
    */
    const canRecolor = ["HIGHLIGHT", "UNDERLINE", "REGION"].includes(kind);

    const bubble = document.createElement("div");
    bubble.className = "annotation-bubble annotation-bubble-menu";
    bubble.setAttribute("role", "menu");
    bubble.setAttribute("aria-label", "批注操作");

    if (canRecolor) {
      /*
        拆成两段（和选区气泡里高亮/下划线的做法一致）：
          · 「改颜色」文字：直接切到下一个预设色，不弹任何东西
          · 后面的小箭头：展开选色板
        这样"随手换个色"和"我要指定某个色"是两条路，互不打扰。
      */
      const group = document.createElement("div");
      group.className = "annotation-bubble-split";

      const recolor = document.createElement("button");
      recolor.type = "button";
      recolor.setAttribute("role", "menuitem");
      recolor.className = "annotation-bubble-item annotation-bubble-item-main";
      recolor.textContent = "改颜色";
      recolor.title = "切换到下一个颜色";
      recolor.addEventListener("click", () => {
        closeBubble();
        void cycleColor(annotation);
      });

      const caret = document.createElement("button");
      caret.type = "button";
      caret.className = "annotation-bubble-item annotation-bubble-caret";
      caret.setAttribute("aria-label", "选择颜色");
      caret.setAttribute("aria-expanded", "false");
      caret.title = "选择颜色";
      caret.textContent = "▾";
      caret.addEventListener("click", (event) => {
        event.stopPropagation();
        const willOpen = !group.classList.contains("is-open");
        group.classList.toggle("is-open", willOpen);
        caret.setAttribute("aria-expanded", willOpen ? "true" : "false");
        if (willOpen) renderSwatchRow();
      });

      group.append(recolor, caret);
      bubble.append(group);

      // 选色板：点箭头才出现，选了色就收起整个气泡
      let swatchRow = null;
      function renderSwatchRow() {
        if (swatchRow) return;
        swatchRow = document.createElement("div");
        swatchRow.className = "annotation-bubble-swatches";
        const current = annotationColor(annotation);

        for (const name of Object.keys(ANNOTATION_COLOR_LABELS)) {
          const swatch = document.createElement("button");
          swatch.type = "button";
          swatch.className = `annotation-bubble-swatch annotation-style-${name.toLowerCase()}`;
          swatch.title = ANNOTATION_COLOR_LABELS[name];
          swatch.setAttribute("aria-label", ANNOTATION_COLOR_LABELS[name]);
          if (name === current) swatch.classList.add("is-current");
          swatch.addEventListener("click", () => {
            closeBubble();
            void applyColor(annotation, name);
          });
          swatchRow.append(swatch);
        }
        bubble.append(swatchRow);
      }
    }

    const del = document.createElement("button");
    del.type = "button";
    del.setAttribute("role", "menuitem");
    del.className = "annotation-bubble-item annotation-bubble-item-danger";
    del.textContent = "删除";
    del.addEventListener("click", (event) => {
      // 确认框弹在批注气泡原来的位置附近（也就是用户在 PDF 上点批注的地方），
      // 这样视线不用跳。优先用这次点击的坐标。
      const anchor = pointerAnchor(event) || { x, y };
      closeBubble();
      void deleteAnnotation(annotation, anchor);
    });
    bubble.append(del);

    placeBubble(bubble, x, y);
    bubble.querySelector("button")?.focus({ preventScroll: true });
  }

  // PDF 上的批注框被点击 → 弹操作气泡（由 annotation-ui.js 派发）
  document.addEventListener("lt-annotation-quick-actions", (event) => {
    const { annotation, x, y } = event.detail || {};
    if (!annotation) return;
    openQuickActions(annotation, x, y);
  });

  /** 把某条批注改成指定颜色（枚举名或 #RRGGBB）。 */
  async function applyColor(annotation, color) {
    const revision = revisionId();
    if (!revision || !color) return;
    try {
      const payload = await api(`/api/revisions/${revision}/annotations/${annotation.id}`, {
        method: "PATCH",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({color}),
      });
      const updated = payload?.annotation || payload || {...annotation, color};
      upsert(updated);
      onChanged(updated);
      announce(`颜色已改为${colorLabel(color)}。`);
    } catch (error) {
      announce(error.message || "颜色未更新。", true);
    }
  }

  /** 循环切到下一个预设色（点「改颜色」文字时用）。 */
  async function cycleColor(annotation) {
    const order = Object.keys(ANNOTATION_COLOR_LABELS);
    const current = annotationColor(annotation);
    const next = order[(order.indexOf(current) + 1) % order.length];
    await applyColor(annotation, next);
  }

  async function deleteAnnotation(annotation, anchor = null) {
    // 二次确认走气泡，不用 window.confirm（用户明确要求）。
    // window.confirm 是模态弹窗，会打断阅读、在 WebView2 里还会阻塞渲染。
    const question = annotation.source_kind === "AI_SAVED"
      ? "删除这条已保存的 AI 笔记？" : "删除这条批注？";
    const ok = await confirmBubble(question, { anchor });
    if (!ok) return;
    const revision = revisionId();
    if (!revision) return;
    try {
      await api(`/api/revisions/${revision}/annotations/${annotation.id}`, {method: "DELETE"});
      remove(annotation.id);
      onDeleted(annotation);
      announce("批注已删除。");
    } catch (error) {
      announce(error.message || "批注未删除。", true);
    }
  }

  function render() {
    if (!panel) return;
    if (syncButton) {
      const visible = syncVisible();
      syncButton.hidden = !visible;
    }
    syncFilterControls();

    if (!values.length) {
      list.replaceChildren();
      empty.hidden = false;
      empty.textContent = "这本书还没有批注。选中文字后右键可高亮或加笔记。";
      onRender();
      return;
    }

    // 筛选后的可见条目
    const visible = values.filter(passesFilter);

    if (!visible.length) {
      // 有批注但全被筛掉了：空状态文案要说清是"筛掉了"而不是"没有"
      list.replaceChildren();
      empty.hidden = false;
      empty.textContent = "没有符合当前颜色筛选的批注。点「清除筛选」看全部。";
      onRender();
      return;
    }

    empty.hidden = true;
    const groups = new Map();
    for (const annotation of visible) {
      const page = annotationPageIndex(annotation);
      if (!groups.has(page)) groups.set(page, []);
      groups.get(page).push(annotation);
    }
    const nodes = [];
    for (const [page, items] of [...groups.entries()].sort((left, right) => left[0] - right[0])) {
      const heading = document.createElement("p");
      heading.className = "annotation-page-heading";
      heading.textContent = `第 ${page + 1} 页 · ${items.length} 条`;
      nodes.push(heading);
      for (const item of items) nodes.push(renderItem(item));
    }
    list.replaceChildren(...nodes);
    onRender();
  }

  function open() {
    if (!panel) return;
    panel.hidden = false;
    load();
  }

  function close() {
    if (panel) panel.hidden = true;
  }

  function reset() {
    values = [];
    loadedFor = null;
    loading = false;
    list?.replaceChildren();
    if (status) { status.hidden = false; status.textContent = ""; }
    if (empty) empty.hidden = false;
    close();
  }

  return {
    open, close, reset, load, render, upsert, remove, setValues,
    // 暴露确认气泡：标记面板删除、以及其它需要"跟随鼠标二次确认"的地方复用，
    // 保证样式和位置行为完全一致（用户 2026-12-10 要求两处统一）
    confirm: confirmBubble,
    get visible() { return Boolean(panel && !panel.hidden); },
    get values() { return values; },
  };
}
