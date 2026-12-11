// ===========================================================================
// 菜单栏（第一层顶栏）交互
// ---------------------------------------------------------------------------
// 设计取舍：菜单项不重新实现功能，而是转发点击给工具栏上已有的按钮。
//
//   理由：2.3.3 的功能按钮（目录、批注、笔记、问 AI …）都已经绑定了
//   完整的开合逻辑，包括互斥、状态恢复、面板定位。如果菜单另写一套，
//   两份状态必然走岔（典型症状：菜单开着面板、工具栏按钮却显示未开）。
//   转发点击让"唯一真相"仍然在原来的按钮上。
//
// 例外：少数动作在工具栏上没有对应按钮（如"导出笔记"），
// 这类直接调用对应的公开函数，或在 data-action 里做兜底提示。
// ===========================================================================

(function () {
  "use strict";

  const menubar = document.querySelector("#reader .menubar");
  if (!menubar) return;

  const items = [...menubar.querySelectorAll(".menubar-item")];

  /** 关掉所有下拉。 */
  function closeAll(except) {
    for (const item of items) {
      if (item === except) continue;
      const btn = item.querySelector(".menubar-button");
      const menu = item.querySelector(".menubar-menu");
      if (btn) btn.setAttribute("aria-expanded", "false");
      if (menu) menu.hidden = true;
    }
  }

  /** 打开/关闭某一项的下拉。 */
  function toggle(item) {
    const btn = item.querySelector(".menubar-button");
    const menu = item.querySelector(".menubar-menu");
    if (!btn || !menu) return;

    const willOpen = menu.hidden;
    closeAll(item);

    menu.hidden = !willOpen;
    btn.setAttribute("aria-expanded", willOpen ? "true" : "false");
  }

  // 点菜单标题：开合
  for (const item of items) {
    const btn = item.querySelector(".menubar-button");
    btn?.addEventListener("click", (event) => {
      event.stopPropagation();
      toggle(item);
    });
  }

  // 点空白处关闭
  document.addEventListener("pointerdown", (event) => {
    if (!menubar.contains(event.target)) closeAll();
  });

  // Esc 关闭
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeAll();
  });

  /**
   * 把动作转发给工具栏上已有的按钮。
   *
   * 找不到对应按钮时返回 false，交给调用方兜底，
   * 避免"点了没反应但也不报错"这种最难查的情况。
   */
  function forward(action) {
    // action → 目标元素 id（与 index.html 里既有 ID 一致）
    const map = {
      "outline": "outline-toggle",
      "search": "search-toggle",
      "annotations": "annotations-toggle",
      "marks": "marks-toggle",
      "notes": "notes-toggle",
      "assistant": "assistant-toggle",
      "textbox": "annotation-textbox",
      "region": "annotation-region",
      "zoom-out": "zoom-out",
      "zoom-in": "zoom-in",
      "library": "back-to-library",
    };

    const id = map[action];
    if (!id) return false;

    const target = document.getElementById(id);
    if (!target) return false;

    target.click();
    return true;
  }

  // 点菜单项
  menubar.addEventListener("click", (event) => {
    const button = event.target.closest(".menubar-menu button");
    if (!button) return;

    const action = button.dataset.action;
    if (!action) return;

    closeAll();

    // 优先尝试转发；成功就直接结束
    if (forward(action)) return;

    // ---- 以下是没有现成按钮、需要单独处理的动作 ----

    if (action === "cardmap") {
      // 卡片导图：改为独立窗口打开（任务要求）
      if (window.__ltOpenCardmapWindow) {
        window.__ltOpenCardmapWindow();
      }
      return;
    }

    if (action === "bulk-ocr") {
      // 全书识别：工具栏若已有入口就转发，否则提示
      const bulk = document.getElementById("bulk-ocr") ||
                   document.getElementById("preparation-status");
      if (bulk) bulk.click();
      return;
    }

    if (action === "fit-page" || action === "fit-width") {
      const fit = action === "fit-page" ? "page" : "width";
      const radio = document.querySelector(`[data-reading-fit="${fit}"]`);
      if (radio) radio.click();
      return;
    }

    if (action === "export-md") {
      const exportBtn = document.getElementById("annotations-export");
      if (exportBtn) exportBtn.click();
      return;
    }

    if (action === "import") {
      document.getElementById("import-input")?.click();
      return;
    }

    // 兜底：明确告诉用户这个入口暂未接上，而不是静默失败
    console.warn("[menubar] 未实现的动作:", action);
  });

  // ---- 书名同步 ----
  // 工具栏里那个隐藏的 #reader-title 是数据源，菜单栏的标题跟着它走。
  const sourceTitle = document.getElementById("reader-title");
  const mirrorTitle = document.getElementById("reader-title-top");

  function syncTitle() {
    if (!sourceTitle || !mirrorTitle) return;
    mirrorTitle.textContent = sourceTitle.textContent || "";
  }

  if (sourceTitle && mirrorTitle) {
    syncTitle();
    // 书名由 app.js 异步写入，用 MutationObserver 跟着同步
    new MutationObserver(syncTitle).observe(sourceTitle, {
      childList: true, characterData: true, subtree: true,
    });
  }

  // 菜单栏原有的「返回书库」「设置」两个按钮都已移除：
  // 前者在工具栏最左（toolbar-leading），后者在工具栏「···」里，都是唯一入口。
})();
