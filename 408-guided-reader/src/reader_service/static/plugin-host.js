// 插件宿主：拉注册表 → 渲染选区动作 → 打开弹窗 iframe → 注入上下文 → 收插件事件。
// 纯逻辑在 plugin-actions.js，这里只碰 DOM。
//
// 安全边界：插件页拿不到 launch token，也不该自己去 fetch —— 需要数据时发
// `lt-plugin-request`，由宿主带 token 代发，并按 manifest 的 permissions 逐条
// 放行（未匹配的路径一律 403）。插件因此不需要、也拿不到任何凭据。
import {
  buildPluginContext,
  cleanSelectionText,
  orderPluginActions,
  pluginUrl,
} from "/plugin-actions.js";

const DIALOG_ID = "plugin-dialog";
const FRAME_ID = "plugin-frame";
const TITLE_ID = "plugin-dialog-title";
const CLOSE_ID = "plugin-dialog-close";
const CONTAINER_ID = "plugin-selection-actions";

// 插件能请宿主代发哪些请求：默认拒绝，只有列出来的路径 + 方法才放行。
// 新增插件能力时先想清楚"这条数据用户愿意给插件看吗"，再往这里加一行。
const PERMISSION_RULES = [
  { pattern: /^\/api\/books$/, methods: ["GET"], need: "annotations:read" },
  {
    pattern: /^\/api\/revisions\/[0-9a-f-]+\/(annotations|outline|reading-context)(\?|$)/,
    methods: ["GET"],
    need: "annotations:read",
  },
  {
    pattern: /^\/api\/mindmaps(\/|$|\?)/,
    methods: ["GET", "POST", "PATCH", "DELETE"],
    need: "mindmap:write",
  },
  {
    // 匹配串含 query（插件把 revision_id 等拼在 path 里），锚定行尾要留 \? 分支
    pattern: /^\/api\/anki\/cards(\?|$)/,
    methods: ["GET", "POST"],
    need: "anki:write",
  },
  {
    pattern: /^\/api\/anki\/cards\/[0-9a-f-]+(\?|$)/,
    methods: ["PATCH", "DELETE"],
    need: "anki:write",
  },
  {
    pattern: /^\/api\/anki\/export$/,
    methods: ["POST"],
    need: "anki:write",
  },
];

export function createPluginHost({
  request,
  announce = () => {},
  getContext = () => ({}),
  getTheme = () => "light",
  onSearchInBook = null,
  onRevealPage = null,
} = {}) {
  const state = {
    plugins: new Map(),
    actions: [],
    loaded: false,
    pending: null,
    lastContext: null,
    panelMode: false,
  };

  function dialog() {
    return document.getElementById(DIALOG_ID);
  }

  function frame() {
    return document.getElementById(FRAME_ID);
  }

  async function refresh() {
    try {
      const [plugins, actions] = await Promise.all([
        request("/api/plugins"),
        request("/api/selection-actions"),
      ]);
      state.plugins = new Map((plugins?.plugins || []).map((item) => [item.id, item]));
      state.actions = orderPluginActions(actions?.actions || []);
      state.loaded = true;
    } catch {
      // 插件服务不可用不该影响读书：静默降级成"没有插件动作"
      state.plugins = new Map();
      state.actions = [];
      state.loaded = false;
    }
    renderSelectionActions();
    renderMenuEntries();
    return state.actions;
  }

  // 「···」更多菜单里的 window 插件入口：manifest 声明 menu.label 即出现。
  // 通用机制（思维导图/Anki 制卡共用），停用或损坏的插件不出现。
  function renderMenuEntries() {
    const menu = document.getElementById("reader-more-menu");
    if (!menu) return;
    menu.querySelectorAll("button.plugin-menu-entry").forEach((el) => el.remove());
    const entries = [...state.plugins.values()].filter(
      (plugin) => plugin.enabled && !plugin.problem
        && plugin.menu?.label && (plugin.surfaces || []).includes("window"),
    );
    for (const plugin of entries) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "marks-toggle plugin-menu-entry";
      button.dataset.plugin = plugin.id;
      button.textContent = plugin.menu.label;
      button.title = plugin.description || plugin.name;
      button.addEventListener("click", () => {
        document.getElementById("reader-more")?.classList.remove("open");
        document.getElementById("reader-more-toggle")?.setAttribute("aria-expanded", "false");
        openWindow(plugin.id);
      });
      menu.prepend(button);
    }
  }

  function windowPlugins() {
    return [...state.plugins.values()].filter(
      (plugin) => !plugin.problem && (plugin.surfaces || []).includes("window"),
    );
  }

  // 选区菜单里的按钮：插在「问 AI」与「高亮」之间（order 30–59 的区间）
  function renderSelectionActions() {
    const container = document.getElementById(CONTAINER_ID);
    if (!container) return;
    container.textContent = "";
    for (const action of state.actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.plugin = action.plugin;
      button.dataset.pluginAction = action.action;
      button.textContent = action.label;
      button.title = action.title || `${action.pluginName} · ${action.label}`;
      button.addEventListener("click", () => {
        triggerSelectionAction(action);
      });
      container.append(button);
    }
  }

  function triggerSelectionAction(action) {
    const selection = getContext();
    const text = cleanSelectionText(selection.text, {
      maxChars: action.maxChars,
      stripPunctuation: action.stripPunctuation,
    });
    if (!text) {
      announce("请先选中一段文字。", true);
      return;
    }
    open(action.plugin, { action: action.action, text });
  }

  // window 型插件的入口在设置的「插件」标签里（工具栏在 1024px 下已经放不下
  // 额外按钮），这里只暴露列表，渲染交给 plugins-ui。

  function ensureDialog() {
    return dialog();
  }

  function open(pluginId, { action = null, text = "", panel = false } = {}) {
    const element = ensureDialog();
    const plugin = state.plugins.get(pluginId);
    if (!element || !plugin) {
      announce("插件不可用。", true);
      return null;
    }
    applyDialogSize(element, plugin);
    if (plugin.problem) {
      announce(`插件损坏：${plugin.problem}`, true);
      return null;
    }
    const theme = getTheme();
    const context = buildPluginContext({
      action,
      text,
      selection: getContext(),
      theme,
    });
    state.lastContext = context;
    const title = document.getElementById(TITLE_ID);
    if (title) title.textContent = plugin.window?.title || plugin.name || plugin.id;
    const target = frame();
    if (target) {
      target.title = title?.textContent || plugin.name || "插件";
      target.dataset.plugin = pluginId;
      // 首次 load 后才 postMessage：iframe 还没 ready 时消息会丢
      target.onload = () => {
        try {
          target.contentWindow?.postMessage(context, "*");
        } catch {
          // 插件页自己会从 query 里读一次，postMessage 失败不影响首屏
        }
      };
      target.src = pluginUrl(plugin.url, { action, text, theme });
    }
    state.panelMode = Boolean(panel);
    element.classList.toggle("panel-mode", state.panelMode);
    if (element.open) element.close();
    if (state.panelMode) {
      // 非模态：PDF 仍可选字、翻页、划线，这是「边读边成卡」的前提
      if (typeof element.show === "function") element.show();
      else element.setAttribute("open", "");
    } else if (typeof element.showModal === "function") {
      element.showModal();
    } else {
      element.setAttribute("open", "");
    }
    return context;
  }

  function openWindow(pluginId) {
    return open(pluginId, { action: null, text: "" });
  }

  // 卡片导图：同一个 iframe 换成非模态面板，插件页与代理链路完全复用。
  function openPanel(pluginId) {
    return open(pluginId, { action: null, text: "", panel: true });
  }

  function isPanelOpen() {
    return Boolean(state.panelMode && dialog()?.open);
  }

  // 宿主主动推给插件页（「一键成卡」用），插件页在 message 监听里接收。
  function sendToPlugin(payload) {
    const target = frame();
    if (!target?.contentWindow) return false;
    try {
      target.contentWindow.postMessage(payload, "*");
      return true;
    } catch {
      return false;
    }
  }

  function close() {
    state.panelMode = false;
    const element = dialog();
    const target = frame();
    if (target) {
      target.onload = null;
      target.src = "about:blank";
      target.removeAttribute("data-plugin");
    }
    if (!element) return;
    // 面板类名必须跟着 open 一起清掉：cardmap-panel 靠这两个状态回收阅读区让位
    element.classList.remove("panel-mode");
    if (typeof element.close === "function" && element.open) element.close();
    else element.removeAttribute("open");
  }

  // 换肤时把主题推给正打开的插件页：插件页只认 lt-plugin-context 里的 theme
  // （它们自己不会再读一次 Reader 的 data-theme），不发这一条就会停在旧配色。
  function pushTheme(theme) {
    const target = frame();
    if (!target || !target.dataset.plugin || !state.lastContext) return;
    state.lastContext = { ...state.lastContext, theme };
    try {
      target.contentWindow?.postMessage(state.lastContext, "*");
    } catch {
      // 插件页已经走了就别追了
    }
  }

  // 弹窗尺寸读 manifest（此前 window.width/height 只在服务端校验、前端从没用过，
  // 导图这类大画布插件因此只能挤在 980×720 里）。空值回落到 CSS 的默认值。
  function applyDialogSize(element, plugin) {
    const width = Number(plugin?.window?.width);
    const height = Number(plugin?.window?.height);
    element.style.setProperty(
      "--plugin-dialog-width", Number.isFinite(width) && width > 0 ? `${width}px` : "",
    );
    element.style.setProperty(
      "--plugin-dialog-height", Number.isFinite(height) && height > 0 ? `${height}px` : "",
    );
  }

  function currentPlugin() {
    const target = frame();
    if (!target || !target.dataset.plugin) return null;
    return state.plugins.get(target.dataset.plugin) || null;
  }

  // 默认拒绝：路径命中规则、方法合法、且插件声明了对应权限，三者都满足才放行
  function authorize(plugin, method, path) {
    const granted = plugin.permissions || [];
    for (const rule of PERMISSION_RULES) {
      if (!rule.pattern.test(path)) continue;
      if (!rule.methods.includes(method)) {
        return { ok: false, error: `这个插件不能对该接口发起 ${method}。` };
      }
      if (!granted.includes(rule.need)) {
        return { ok: false, error: "插件没有申请这项数据权限。" };
      }
      return { ok: true };
    }
    return { ok: false, error: "这条接口不对插件开放。" };
  }

  async function handleRequest(event, data) {
    const target = frame();
    if (!target || event.source !== target.contentWindow) return;
    const reply = (payload) => {
      try {
        target.contentWindow?.postMessage(
          { type: "lt-plugin-response", id: data.id, ...payload }, "*",
        );
      } catch { /* 插件页已经关了 */ }
    };
    const plugin = currentPlugin();
    if (!plugin) {
      reply({ ok: false, error: "插件不可用。" });
      return;
    }
    const method = String(data.method || "GET").toUpperCase();
    const path = String(data.path || "");
    if (!path.startsWith("/api/")) {
      reply({ ok: false, error: "插件只能访问本地 /api 接口。" });
      return;
    }
    const allowed = authorize(plugin, method, path);
    if (!allowed.ok) {
      reply({ ok: false, status: 403, error: allowed.error });
      return;
    }
    try {
      const response = await request(path, {
        method,
        ...(data.body === undefined ? {} : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data.body),
        }),
      });
      reply({ ok: true, status: 200, data: response });
    } catch (error) {
      reply({
        ok: false,
        status: error?.status || 0,
        code: error?.code || null,
        error: error?.message || "请求失败",
      });
    }
  }

  // 插件 → Reader 的可选反向事件（§3.2）；请求代理单独走 lt-plugin-request
  function onMessage(event) {
    const data = event?.data;
    if (!data) return;
    if (data.type === "lt-plugin-request") {
      handleRequest(event, data);
      return;
    }
    if (data.type !== "lt-plugin-event") return;
    if (data.event === "toast") {
      announce(String(data.message || ""));
      return;
    }
    if (data.event === "search-in-book") {
      if (typeof onSearchInBook === "function" && data.text) {
        onSearchInBook(String(data.text));
      }
      return;
    }
    if (data.event === "reveal-page") {
      // 点引用 chip 回跳 PDF：先关插件再跳，否则弹窗盖住正文看不到结果
      const page = Number(data.page);
      if (Number.isFinite(page) && page >= 0 && typeof onRevealPage === "function") {
        const offset = Number(data.offset);
        // 面板模式下不关面板：原文与导图同屏才是这个功能的意义
        if (!state.panelMode) close();
        onRevealPage(page, Number.isFinite(offset) ? offset : 0);
      }
      return;
    }
    if (data.event === "close") close();
  }

  function bind() {
    window.addEventListener("message", onMessage);
    const host = dialog();
    if (!host) return;
    document.getElementById(CLOSE_ID)?.addEventListener("click", close);
    host.addEventListener("click", (event) => {
      // 点遮罩关闭：dialog 的 padding 区域就是遮罩
      if (event.target === host && !state.panelMode) close();
    });
    host.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    // 换一段文字再触发同一个插件时，重建 iframe 的 query 会把上下文带过去
    host.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    });
  }

  return {
    bind,
    refresh,
    open,
    openWindow,
    openPanel,
    isPanelOpen,
    sendToPlugin,
    close,
    pushTheme,
    renderSelectionActions,
    windowPlugins,
    get actions() { return state.actions; },
    get plugins() { return [...state.plugins.values()]; },
    get loaded() { return state.loaded; },
  };
}
