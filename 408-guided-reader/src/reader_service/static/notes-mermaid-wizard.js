// Mermaid 图形化向导。
//
// 存在的意义：Mermaid 手写语法对不熟悉的人门槛不低，
// 常见错误是「忘了写方向」「节点 ID 和文字混在一起」「箭头写成 -> 」。
// 这里把最常用的四种图做成表单：
//   · 用户只填"节点文字""连到哪"，语法由程序拼
//   · 右边实时显示将要插入的代码，看得懂的人在插入前还能改
//
// 不引入任何第三方依赖：生成的始终是标准 Mermaid 文本，写进 Markdown 原文。

/** 当前打开着的向导的清理函数。再打开时先调它，避免监听器越积越多。 */
let activeTeardown = null;

const FLOW_DIRECTIONS = [
  { value: "LR", label: "从左到右" },
  { value: "TD", label: "从上到下" },
  { value: "RL", label: "从右到左" },
  { value: "BT", label: "从下到上" },
];

/**
 * 把用户输入的文字包成 Mermaid 节点。
 * 含空格、括号、冒号等字符时必须用引号包起来，否则 Mermaid 会解析失败——
 * 这是新手最常踩的坑，这里统一处理。
 */
function nodeText(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  // Mermaid 里这些字符不加引号会解析失败。
  // 全角括号（）和全角冒号／顿号同样要包——中文用户最常踩这个坑，
  // 半角正则匹配不到它们，节点一渲染就整段报错。
  if (/[\s()[\]{}:"'|;<>（）【】「」《》、，：；]/.test(raw)) {
    return `"${raw.replace(/"/g, "&quot;")}"`;
  }
  return raw;
}

/** 生成节点 ID：避免中文 ID 带来的兼容性问题。 */
function nodeId(index) {
  return `n${index}`;
}

/* ------------------------------ 各图表的生成器 ------------------------------ */

const GENERATORS = {
  /** 流程图：节点 + 连线，最常见的需求。 */
  flowchart(state) {
    const dir = state.direction || "LR";
    const nodes = state.nodes.filter((n) => nodeText(n));
    if (!nodes.length) return "";
    const lines = [`flowchart ${dir}`];
    nodes.forEach((n, i) => lines.push(`  ${nodeId(i)}[${nodeText(n)}]`));
    for (const edge of state.edges) {
      if (edge.from === edge.to) continue;
      if (edge.from >= nodes.length || edge.to >= nodes.length) continue;
      const label = String(edge.label || "").trim();
      lines.push(`  ${nodeId(edge.from)} --> ${label ? `|${label}| ` : ""}${nodeId(edge.to)}`);
    }
    return lines.join("\n");
  },

  /** 时序图：参与者 + 消息往返。 */
  sequence(state) {
    const actors = state.actors.filter((a) => String(a).trim());
    if (actors.length < 2) return "";
    const lines = ["sequenceDiagram"];
    actors.forEach((a) => lines.push(`  participant ${nodeId(actors.indexOf(a))} as ${a.trim()}`));
    for (const msg of state.messages) {
      if (msg.from === msg.to) continue;
      if (msg.from >= actors.length || msg.to >= actors.length) continue;
      const text = String(msg.text || "").trim() || "消息";
      lines.push(`  ${nodeId(msg.from)}->>${nodeId(msg.to)}: ${text}`);
    }
    return lines.join("\n");
  },

  /** 饼图：名称 + 数值。 */
  pie(state) {
    const items = state.slices.filter((s) => String(s.label).trim() && Number(s.value) > 0);
    if (!items.length) return "";
    const lines = [`pie showData`, `  title ${state.title || "占比"}`];
    items.forEach((s) => lines.push(`  "${s.label.trim()}" : ${Number(s.value)}`));
    return lines.join("\n");
  },

  /** 时间线：按顺序的事件。 */
  timeline(state) {
    const items = state.events.filter((e) => String(e.text).trim());
    if (!items.length) return "";
    const lines = ["timeline", `  title ${state.title || "时间线"}`];
    items.forEach((e) => {
      const when = String(e.when || "").trim();
      const text = String(e.text).trim();
      lines.push(when ? `  ${when} : ${text}` : `  : ${text}`);
    });
    return lines.join("\n");
  },
};

/* ------------------------------ 向导 UI ------------------------------ */

/**
 * 打开 Mermaid 向导。
 * @param {object} options
 * @param {HTMLElement} options.anchor 触发按钮（用于定位）
 * @param {(code:string)=>void} options.insert 点「插入」时的回调，收到完整代码
 */
export function openMermaidWizard({ anchor, insert }) {
  // 先关掉可能已经打开的旧向导。
  // 注意不能在这里直接调 closeWizard()：
  // panel 是下面才声明的 const，函数提升后会踩 TDZ（Cannot access 'panel' before initialization）。
  // 所以先按 class 把旧节点的监听一并摘掉。
  // 先拆掉上一个实例（含它的 document 监听），只删节点会留下野监听器
  if (activeTeardown) {
    try { activeTeardown(); } catch (_e) { /* 忽略 */ }
    activeTeardown = null;
  }
  document.querySelectorAll(".mermaid-wizard").forEach((old) => {
    old.remove();
  });

  const state = {
    kind: "flowchart",
    direction: "LR",
    nodes: ["开始", "处理", "结束"],
    edges: [{ from: 0, to: 1, label: "" }, { from: 1, to: 2, label: "" }],
    actors: ["用户", "系统"],
    messages: [{ from: 0, to: 1, text: "发起请求" }, { from: 1, to: 0, text: "返回结果" }],
    title: "",
    slices: [{ label: "A", value: 60 }, { label: "B", value: 40 }],
    events: [{ when: "第一阶段", text: "需求确认" }, { when: "第二阶段", text: "开发上线" }],
  };

  const panel = document.createElement("div");
  panel.className = "mermaid-wizard";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Mermaid 图形向导");

  /* ---- 头部：类型切换 ---- */
  const head = document.createElement("div");
  head.className = "mermaid-wizard-head";
  const kinds = [
    { key: "flowchart", label: "流程图" },
    { key: "sequence", label: "时序图" },
    { key: "pie", label: "饼图" },
    { key: "timeline", label: "时间线" },
  ];
  for (const kind of kinds) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mermaid-wizard-tab";
    btn.textContent = kind.label;
    btn.dataset.kind = kind.key;
    btn.addEventListener("click", () => {
      state.kind = kind.key;
      head.querySelectorAll("button").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.kind === kind.key);
      });
      renderForm();
      updatePreview();
    });
    head.append(btn);
  }
  head.querySelector(`[data-kind="${state.kind}"]`)?.classList.add("is-active");

  /* ---- 中部：表单 + 预览 ---- */
  const body = document.createElement("div");
  body.className = "mermaid-wizard-body";

  const form = document.createElement("div");
  form.className = "mermaid-wizard-form";

  const preview = document.createElement("div");
  preview.className = "mermaid-wizard-preview";
  const previewTitle = document.createElement("p");
  previewTitle.className = "mermaid-wizard-preview-title";
  previewTitle.textContent = "将要插入的代码";
  const previewCode = document.createElement("pre");
  previewCode.className = "mermaid-wizard-code";
  preview.append(previewTitle, previewCode);

  body.append(form, preview);

  /* ---- 底部按钮 ---- */
  const foot = document.createElement("div");
  foot.className = "mermaid-wizard-foot";
  const hint = document.createElement("span");
  hint.className = "mermaid-wizard-hint";
  hint.textContent = "插入后仍可直接编辑代码";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "mermaid-wizard-cancel";
  cancel.textContent = "取消";
  cancel.addEventListener("click", closeWizard);
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "mermaid-wizard-confirm";
  confirm.textContent = "插入";
  confirm.addEventListener("click", () => {
    const code = currentCode();
    if (!code) return;
    closeWizard();
    insert(`\`\`\`mermaid\n${code}\n\`\`\``);
  });
  foot.append(hint, cancel, confirm);

  panel.append(head, body, foot);

  /* ------------------------------ 表单渲染 ------------------------------ */

  function field(label, input) {
    const wrap = document.createElement("label");
    wrap.className = "mermaid-field";
    const span = document.createElement("span");
    span.textContent = label;
    wrap.append(span, input);
    return wrap;
  }

  function textInput(value, onInput, placeholder = "") {
    const input = document.createElement("input");
    input.type = "text";
    input.value = value ?? "";
    input.placeholder = placeholder;
    input.addEventListener("input", () => {
      onInput(input.value);
      updatePreview();
    });
    return input;
  }

  function renderForm() {
    form.replaceChildren();

    if (state.kind === "flowchart") {
      form.append(field("方向", (() => {
        const sel = document.createElement("select");
        for (const d of FLOW_DIRECTIONS) {
          const opt = document.createElement("option");
          opt.value = d.value;
          opt.textContent = d.label;
          if (d.value === state.direction) opt.selected = true;
          sel.append(opt);
        }
        sel.addEventListener("change", () => {
          state.direction = sel.value;
          updatePreview();
        });
        return sel;
      })()));

      const list = document.createElement("div");
      list.className = "mermaid-repeat";
      state.nodes.forEach((value, index) => {
        const row = document.createElement("div");
        row.className = "mermaid-repeat-row";
        const input = textInput(value, (v) => { state.nodes[index] = v; }, "节点文字");
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mermaid-repeat-del";
        del.textContent = "×";
        del.title = "删除这个节点";
        del.disabled = state.nodes.length <= 1;
        del.addEventListener("click", () => {
          state.nodes.splice(index, 1);
          // 连线索引要跟着重排，否则会指向错节点
          state.edges = state.edges
            .filter((e) => e.from !== index && e.to !== index)
            .map((e) => ({
              ...e,
              from: e.from > index ? e.from - 1 : e.from,
              to: e.to > index ? e.to - 1 : e.to,
            }));
          renderForm();
          updatePreview();
        });
        row.append(input, del);
        list.append(row);
      });
      const addNode = document.createElement("button");
      addNode.type = "button";
      addNode.className = "mermaid-add";
      addNode.textContent = "+ 添加节点";
      addNode.addEventListener("click", () => {
        state.nodes.push("");
        renderForm();
        updatePreview();
      });
      list.append(addNode);
      form.append(field("节点", list));

      // 连线
      const edges = document.createElement("div");
      edges.className = "mermaid-repeat";
      state.edges.forEach((edge, index) => {
        const row = document.createElement("div");
        row.className = "mermaid-repeat-row mermaid-edge-row";
        const from = selectNode(edge.from, (v) => { edge.from = v; updatePreview(); });
        const arrow = document.createElement("span");
        arrow.className = "mermaid-arrow";
        arrow.textContent = "→";
        const to = selectNode(edge.to, (v) => { edge.to = v; updatePreview(); });
        const label = textInput(edge.label, (v) => { edge.label = v; }, "线上文字（可空）");
        label.className = "mermaid-edge-label";
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mermaid-repeat-del";
        del.textContent = "×";
        del.addEventListener("click", () => {
          state.edges.splice(index, 1);
          renderForm();
          updatePreview();
        });
        row.append(from, arrow, to, label, del);
        edges.append(row);
      });
      const addEdge = document.createElement("button");
      addEdge.type = "button";
      addEdge.className = "mermaid-add";
      addEdge.textContent = "+ 添加连线";
      addEdge.disabled = state.nodes.length < 2;
      addEdge.addEventListener("click", () => {
        state.edges.push({ from: 0, to: Math.min(1, state.nodes.length - 1), label: "" });
        renderForm();
        updatePreview();
      });
      edges.append(addEdge);
      form.append(field("连线", edges));
    }

    if (state.kind === "sequence") {
      const actors = document.createElement("div");
      actors.className = "mermaid-repeat";
      state.actors.forEach((value, index) => {
        const row = document.createElement("div");
        row.className = "mermaid-repeat-row";
        const input = textInput(value, (v) => { state.actors[index] = v; }, "参与者名称");
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mermaid-repeat-del";
        del.textContent = "×";
        del.disabled = state.actors.length <= 2;
        del.addEventListener("click", () => {
          state.actors.splice(index, 1);
          state.messages = state.messages
            .filter((m) => m.from !== index && m.to !== index)
            .map((m) => ({
              ...m,
              from: m.from > index ? m.from - 1 : m.from,
              to: m.to > index ? m.to - 1 : m.to,
            }));
          renderForm();
          updatePreview();
        });
        row.append(input, del);
        actors.append(row);
      });
      const addActor = document.createElement("button");
      addActor.type = "button";
      addActor.className = "mermaid-add";
      addActor.textContent = "+ 添加参与者";
      addActor.addEventListener("click", () => {
        state.actors.push("");
        renderForm();
        updatePreview();
      });
      actors.append(addActor);
      form.append(field("参与者", actors));

      const messages = document.createElement("div");
      messages.className = "mermaid-repeat";
      state.messages.forEach((msg, index) => {
        const row = document.createElement("div");
        row.className = "mermaid-repeat-row mermaid-edge-row";
        const from = selectActor(msg.from, (v) => { msg.from = v; updatePreview(); });
        const arrow = document.createElement("span");
        arrow.className = "mermaid-arrow";
        arrow.textContent = "→";
        const to = selectActor(msg.to, (v) => { msg.to = v; updatePreview(); });
        const text = textInput(msg.text, (v) => { msg.text = v; }, "消息内容");
        text.className = "mermaid-edge-label";
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mermaid-repeat-del";
        del.textContent = "×";
        del.addEventListener("click", () => {
          state.messages.splice(index, 1);
          renderForm();
          updatePreview();
        });
        row.append(from, arrow, to, text, del);
        messages.append(row);
      });
      const addMsg = document.createElement("button");
      addMsg.type = "button";
      addMsg.className = "mermaid-add";
      addMsg.textContent = "+ 添加消息";
      addMsg.disabled = state.actors.length < 2;
      addMsg.addEventListener("click", () => {
        state.messages.push({ from: 0, to: 1, text: "" });
        renderForm();
        updatePreview();
      });
      messages.append(addMsg);
      form.append(field("消息", messages));
    }

    if (state.kind === "pie") {
      form.append(field("标题", textInput(state.title, (v) => { state.title = v; }, "例如：时间分配")));
      const slices = document.createElement("div");
      slices.className = "mermaid-repeat";
      state.slices.forEach((slice, index) => {
        const row = document.createElement("div");
        row.className = "mermaid-repeat-row";
        const name = textInput(slice.label, (v) => { slice.label = v; }, "名称");
        const value = document.createElement("input");
        value.type = "number";
        value.min = "0";
        value.step = "1";
        value.value = slice.value;
        value.className = "mermaid-number";
        value.addEventListener("input", () => {
          slice.value = Number(value.value) || 0;
          updatePreview();
        });
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mermaid-repeat-del";
        del.textContent = "×";
        del.disabled = state.slices.length <= 1;
        del.addEventListener("click", () => {
          state.slices.splice(index, 1);
          renderForm();
          updatePreview();
        });
        row.append(name, value, del);
        slices.append(row);
      });
      const add = document.createElement("button");
      add.type = "button";
      add.className = "mermaid-add";
      add.textContent = "+ 添加分项";
      add.addEventListener("click", () => {
        state.slices.push({ label: "", value: 10 });
        renderForm();
        updatePreview();
      });
      slices.append(add);
      form.append(field("分项", slices));
    }

    if (state.kind === "timeline") {
      form.append(field("标题", textInput(state.title, (v) => { state.title = v; }, "例如：项目历程")));
      const events = document.createElement("div");
      events.className = "mermaid-repeat";
      state.events.forEach((evt, index) => {
        const row = document.createElement("div");
        row.className = "mermaid-repeat-row";
        const when = textInput(evt.when, (v) => { evt.when = v; }, "时间点");
        when.className = "mermaid-when";
        const text = textInput(evt.text, (v) => { evt.text = v; }, "发生了什么");
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mermaid-repeat-del";
        del.textContent = "×";
        del.disabled = state.events.length <= 1;
        del.addEventListener("click", () => {
          state.events.splice(index, 1);
          renderForm();
          updatePreview();
        });
        row.append(when, text, del);
        events.append(row);
      });
      const add = document.createElement("button");
      add.type = "button";
      add.className = "mermaid-add";
      add.textContent = "+ 添加事件";
      add.addEventListener("click", () => {
        state.events.push({ when: "", text: "" });
        renderForm();
        updatePreview();
      });
      events.append(add);
      form.append(field("事件", events));
    }
  }

  function selectNode(current, onChange) {
    const sel = document.createElement("select");
    state.nodes.forEach((text, i) => {
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = String(text).trim() || `节点 ${i + 1}`;
      if (i === current) opt.selected = true;
      sel.append(opt);
    });
    sel.addEventListener("change", () => onChange(Number(sel.value)));
    return sel;
  }

  function selectActor(current, onChange) {
    const sel = document.createElement("select");
    state.actors.forEach((text, i) => {
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = String(text).trim() || `参与者 ${i + 1}`;
      if (i === current) opt.selected = true;
      sel.append(opt);
    });
    sel.addEventListener("change", () => onChange(Number(sel.value)));
    return sel;
  }

  function currentCode() {
    return GENERATORS[state.kind]?.(state) || "";
  }

  function updatePreview() {
    const code = currentCode();
    previewCode.textContent = code || "（还缺必要内容，填完才会生成）";
    confirm.disabled = !code;
  }

  /* ------------------------------ 定位与关闭 ------------------------------ */

  function closeWizard() {
    panel?.remove();
    activeTeardown = null;
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  }

  function onOutside(event) {
    if (!panel.contains(event.target)) closeWizard();
  }

  function onKey(event) {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeWizard();
    }
  }

  document.body.append(panel);

  // 贴着触发按钮弹，下方放不下就翻到上方；左右不越界
  const margin = 10;
  const anchorRect = anchor?.getBoundingClientRect();
  const rect = panel.getBoundingClientRect();
  let left = anchorRect ? anchorRect.left : (window.innerWidth - rect.width) / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));
  let top = anchorRect ? anchorRect.bottom + 8 : 80;
  if (top + rect.height > window.innerHeight - margin) {
    top = Math.max(margin, (anchorRect ? anchorRect.top : window.innerHeight) - rect.height - 8);
  }
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;

  renderForm();
  updatePreview();
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  activeTeardown = () => {
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  };

  panel.querySelector("input, select")?.focus({ preventScroll: true });
  return panel;
}
