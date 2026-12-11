// 笔记列表的右键菜单 + 通用确认弹窗。
//
// 为什么单独写一个模块：
//   1) 菜单要能复用到别处（列表分组头、将来更多右键场景）
//   2) 确认弹窗不能再用 window.confirm —— 那是模态系统弹窗，
//      WebView2 里会阻塞渲染，而且位置固定在窗口中央，
//      用户在列表里点右键、确认框却弹到屏幕中间，视线要来回跳。
//      这里改成跟随鼠标的 DOM 气泡，和批注那边保持一致。

/* ------------------------------ 确认弹窗 ------------------------------ */

let activeConfirm = null;

/**
 * 跟随鼠标的二次确认。返回 Promise<boolean>。
 * @param {object} options
 * @param {string} options.message 提示文字
 * @param {string} [options.confirmLabel] 确认按钮文字
 * @param {{x:number,y:number}|null} [options.anchor] 鼠标位置
 */
export function confirmPopover({ message, confirmLabel = "删除", anchor = null }) {
  // 同一时刻只允许一个确认框，避免连点叠加
  if (activeConfirm) {
    try { activeConfirm(false); } catch (_e) { /* 忽略 */ }
  }

  return new Promise((resolve) => {
    const bubble = document.createElement("div");
    bubble.className = "note-confirm";
    bubble.setAttribute("role", "alertdialog");
    bubble.setAttribute("aria-label", "确认操作");

    const text = document.createElement("p");
    text.className = "note-confirm-text";
    text.textContent = message;

    const row = document.createElement("div");
    row.className = "note-confirm-actions";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "note-confirm-cancel";
    cancel.textContent = "取消";

    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "note-confirm-ok";
    ok.textContent = confirmLabel;

    row.append(cancel, ok);
    bubble.append(text, row);
    document.body.append(bubble);

    // 定位：以鼠标为中心，贴着弹出；下方放不下翻到上方；左右不越界
    const rect = bubble.getBoundingClientRect();
    const margin = 8;
    const x = Number.isFinite(anchor?.x) ? anchor.x : window.innerWidth / 2;
    const y = Number.isFinite(anchor?.y) ? anchor.y : window.innerHeight / 2;

    let left = x - rect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));
    let top = y + 12;
    if (top + rect.height > window.innerHeight - margin) top = y - rect.height - 12;
    top = Math.max(margin, top);
    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      activeConfirm = null;
      bubble.remove();
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onKey, true);
      resolve(value);
    };
    activeConfirm = finish;

    function onOutside(event) {
      if (!bubble.contains(event.target)) finish(false);
    }
    function onKey(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      } else if (event.key === "Enter") {
        // 焦点在确认按钮上时回车直接确认
        if (document.activeElement === ok) {
          event.preventDefault();
          finish(true);
        }
      }
    }

    cancel.addEventListener("click", () => finish(false));
    ok.addEventListener("click", () => finish(true));
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onKey, true);

    // 默认焦点给"取消"：删除是不可逆操作，别让回车误删
    cancel.focus({ preventScroll: true });
  });
}

/* ------------------------------ 右键菜单 ------------------------------ */

let activeMenu = null;

/**
 * 在鼠标位置弹出右键菜单。
 * @param {object} options
 * @param {{x:number,y:number}} options.anchor 鼠标位置
 * @param {Array<{label:string, danger?:boolean, run:Function}>} options.items
 */
export function openContextMenu({ anchor, items }) {
  closeContextMenu();

  const menu = document.createElement("div");
  menu.className = "note-context-menu";
  menu.setAttribute("role", "menu");

  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = item.danger ? "note-context-item note-context-danger" : "note-context-item";
    button.setAttribute("role", "menuitem");
    button.textContent = item.label;
    button.addEventListener("click", () => {
      closeContextMenu();
      item.run();
    });
    menu.append(button);
  }

  document.body.append(menu);

  // 定位：菜单左上角对着鼠标，超出右/下边缘就翻转
  const rect = menu.getBoundingClientRect();
  const margin = 6;
  let left = anchor.x;
  if (left + rect.width > window.innerWidth - margin) left = anchor.x - rect.width;
  left = Math.max(margin, left);

  let top = anchor.y;
  if (top + rect.height > window.innerHeight - margin) top = anchor.y - rect.height;
  top = Math.max(margin, top);

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  function onOutside(event) {
    if (!menu.contains(event.target)) closeContextMenu();
  }
  function onKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu();
    }
  }
  function onBlur() {
    closeContextMenu();
  }

  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("blur", onBlur);

  activeMenu = () => {
    menu.remove();
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", onBlur);
    activeMenu = null;
  };

  menu.querySelector("button")?.focus({ preventScroll: true });
  return menu;
}

export function closeContextMenu() {
  if (activeMenu) activeMenu();
}
