// 「教材检索」设置（方案 §13.9）：开关 + 索引范围 + 状态 + 建/重建/取消/清理。
//
// 一条硬规则写进 UI：**不自动建索引**。索引是 100MB–1.5GB 的磁盘占用，
// 不能替用户决定；第一次只提示"资料库未建索引，正在使用通用知识作答"，
// 由用户点「建立索引」。
//
// 数据只走 /api/library/index*，全部本机；不做任何联网。

const SCOPES = [
  { value: "slim", label: "精简（推荐）", hint: "现代教材 + 核心原典 36 部，约 280MB 索引" },
  { value: "standard", label: "标准", hint: "全部中医教材 txt，约 1.4GB 索引，冷门古籍也能查到" },
  { value: "custom", label: "自定义", hint: "只索引你在下方勾选的文件" },
];

const STATUS_TEXT = {
  not_mounted: "未挂载资料库",
  not_indexed: "未建立索引",
  building: "正在建立索引",
  disabled: "教材检索已关闭",
  schema_mismatch: "索引版本已过期，需要重建",
  index_broken: "索引文件损坏，需要重建",
  search_failed: "检索出错，可尝试重建索引",
};

function humanBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

function humanCount(value) {
  const number = Number(value) || 0;
  if (number >= 10000) return `${(number / 10000).toFixed(1)} 万`;
  return String(number);
}

function formatTime(seconds) {
  const value = Number(seconds) || 0;
  if (!value) return "—";
  const date = new Date(value * 1000);
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function createTextbookSettings({ api, announce = () => {}, onMountedHint = null } = {}) {
  const section = document.createElement("section");
  section.className = "settings-section";
  const heading = document.createElement("h3");
  heading.textContent = "教材检索";
  const hint = document.createElement("p");
  hint.className = "settings-hint";
  hint.textContent =
    "提问前会从你本机的教材里检索原文片段，回答里带 [1][2] 编号，点开可看原文。"
    + "片段只发给你自己配置的模型，不经过任何中转。"

  const enableRow = document.createElement("label");
  enableRow.className = "textbook-toggle";
  const enable = document.createElement("input");
  enable.type = "checkbox";
  enable.setAttribute("aria-label", "启用本地教材检索");
  const enableText = document.createElement("span");
  enableText.textContent = "启用本地教材检索";
  enableRow.append(enable, enableText);

  const scopeRow = document.createElement("div");
  scopeRow.className = "textbook-scopes";
  const scopeInputs = new Map();
  for (const scope of SCOPES) {
    const label = document.createElement("label");
    label.className = "textbook-scope";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "textbook-scope";
    input.value = scope.value;
    const title = document.createElement("strong");
    title.textContent = scope.label;
    const detail = document.createElement("span");
    detail.textContent = scope.hint;
    label.append(input, title, detail);
    label.title = scope.hint;
    input.addEventListener("change", () => {
      if (input.checked) saveSettings({ scope: scope.value });
    });
    scopeInputs.set(scope.value, input);
    scopeRow.append(label);
  }

  const status = document.createElement("p");
  status.className = "settings-status";
  status.setAttribute("role", "status");

  const toolbar = document.createElement("div");
  toolbar.className = "plugins-toolbar";
  const buildButton = document.createElement("button");
  buildButton.type = "button";
  buildButton.className = "settings-action";
  buildButton.textContent = "建立索引";
  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.className = "settings-action";
  cancelButton.textContent = "取消建索引";
  cancelButton.hidden = true;
  const cleanButton = document.createElement("button");
  cleanButton.type = "button";
  cleanButton.className = "settings-action";
  cleanButton.textContent = "清理索引";
  const candidatesButton = document.createElement("button");
  candidatesButton.type = "button";
  candidatesButton.className = "settings-action";
  candidatesButton.textContent = "查看索引范围…";
  toolbar.append(buildButton, cancelButton, cleanButton, candidatesButton);

  const progress = document.createElement("progress");
  progress.className = "textbook-progress";
  progress.max = 100;
  progress.value = 0;
  progress.hidden = true;

  const detail = document.createElement("details");
  detail.className = "textbook-candidates";
  detail.hidden = true;
  const summary = document.createElement("summary");
  summary.textContent = "索引范围";
  const candidateList = document.createElement("div");
  candidateList.className = "textbook-candidate-list";
  detail.append(summary, candidateList);

  section.append(heading, hint, enableRow, scopeRow, toolbar, progress, status, detail);

  let state = null;
  let polling = null;

  enable.addEventListener("change", () => saveSettings({ enabled: enable.checked }));

  buildButton.addEventListener("click", async () => {
    const scope = state?.scope || "slim";
    buildButton.disabled = true;
    try {
      await api("/api/library/index/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, rebuild: Boolean(state?.index?.built) }),
      });
      await refresh();
      startPolling();
    } catch (error) {
      status.textContent = error.message || "无法开始建立索引。";
    } finally {
      buildButton.disabled = false;
    }
  });

  cancelButton.addEventListener("click", async () => {
    try {
      await api("/api/library/index/cancel", { method: "POST" });
      status.textContent = "已请求取消，当前文件写完后停下。";
    } catch (error) {
      status.textContent = error.message || "取消失败。";
    }
  });

  cleanButton.addEventListener("click", async () => {
    if (!window.confirm("清理索引只会删掉索引文件，教材原文不会被改动。继续？")) return;
    try {
      const result = await api("/api/library/index/clean", { method: "POST" });
      const removed = (result?.files || []).length;
      status.textContent = removed ? `已清理 ${removed} 个索引文件。` : "没有可清理的索引文件。";
      await refresh();
    } catch (error) {
      status.textContent = error.message || "清理失败。";
    }
  });

  candidatesButton.addEventListener("click", async () => {
    if (!detail.hidden) {
      detail.hidden = true;
      return;
    }
    try {
      const payload = await api("/api/library/index/candidates");
      candidateList.replaceChildren();
      const counts = payload?.counts || {};
      const head = document.createElement("p");
      head.className = "settings-hint";
      head.textContent = `精简 ${counts.slim || 0} 部 · 标准 ${counts.standard || 0} 部`
        + `（精简 ${humanBytes(payload?.bytes?.slim)} / 标准 ${humanBytes(payload?.bytes?.standard)}）`;
      candidateList.append(head);
      const list = document.createElement("div");
      list.className = "textbook-file-list";
      for (const name of payload?.slim || []) {
        const item = document.createElement("span");
        item.textContent = name;
        list.append(item);
      }
      candidateList.append(list);
      detail.hidden = false;
    } catch (error) {
      status.textContent = error.message || "读取文件清单失败。";
    }
  });

  async function saveSettings(patch) {
    try {
      const payload = await api("/api/library/index/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (state && payload?.settings) state = { ...state, ...payload.settings };
      render();
    } catch (error) {
      status.textContent = error.message || "设置未保存。";
    }
  }

  function render() {
    if (!state) return;
    enable.checked = state.enabled !== false;
    for (const [value, input] of scopeInputs) input.checked = state.scope === value;
    const index = state.index || {};
    const building = Boolean(state.building);
    cancelButton.hidden = !building;
    progress.hidden = !building;
    buildButton.textContent = index.built ? "重建索引" : "建立索引";
    buildButton.disabled = building || !state.mounted;

    if (!state.mounted) {
      status.textContent = "未挂载资料库：先去「SKILL」页挂载 yixue-zonghe 目录，再回来建索引。";
      if (onMountedHint) onMountedHint(false);
      return;
    }
    if (building) {
      const current = state.progress || {};
      progress.value = Number(current.percent) || 0;
      status.textContent = `正在索引 ${current.done || 0}/${current.total || 0}`
        + `（${current.current || "…"}）· 已写入 ${humanCount(current.chunks)} 段`;
      return;
    }
    if (!index.built) {
      status.textContent = "尚未建立索引：现在提问仍可用通用知识作答，但回答里不会引用教材原文。";
      return;
    }
    const pieces = [
      `${index.documents} 部`,
      `${humanCount(index.chunks)} 段`,
      humanBytes((index.bytes || 0) + (index.bytes_wal || 0)),
      `更新于 ${formatTime(index.built_at)}`,
      `范围 ${index.scope || state.scope}`,
    ];
    status.textContent = pieces.join(" · ");
  }

  function startPolling() {
    stopPolling();
    polling = setInterval(async () => {
      try {
        await refresh();
        if (!state?.building) stopPolling();
      } catch (error) {
        stopPolling();
      }
    }, 1000);
  }

  function stopPolling() {
    if (polling) clearInterval(polling);
    polling = null;
  }

  async function refresh() {
    try {
      state = await api("/api/library/index");
      render();
      if (state?.building && !polling) startPolling();
    } catch (error) {
      status.textContent = error.message || "读取索引状态失败。";
    }
  }

  return {
    element: section,
    refresh,
    stopPolling,
    statusText: () => status.textContent,
  };
}

// 阅读页的提示条：资料库没建索引 / 正在索引 / 未挂载时，第一次提问前告知用户
// "这次回答没有教材依据"，避免用户以为看到的结论都来自教材。
export function citationStatusHint(detail) {
  const status = String(detail || "");
  if (status === "not_indexed") {
    return { text: "资料库未建索引，正在使用通用知识作答", action: "去建立索引" };
  }
  if (status === "not_mounted") {
    return { text: "未挂载教材资料库，本次未使用本地教材", action: "去挂载" };
  }
  if (status === "building") {
    return { text: "正在建立索引，本次未使用本地教材", action: "" };
  }
  if (status === "disabled") {
    return { text: "教材检索已关闭，本次未使用本地教材", action: "去开启" };
  }
  if (status === "none") {
    return { text: "本地教材中未检索到相关内容", action: "" };
  }
  if (status && status !== "used") {
    return { text: STATUS_TEXT[status] || "本次未使用本地教材", action: "" };
  }
  return null;
}
