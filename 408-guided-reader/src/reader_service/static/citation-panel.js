// 出处面板：点回答里的 [1] 或下方出处条，看检索到的教材原文。
//
// 正文不随回答一起下发（每个 turn 多背 5×500 字），点开时才按 chunk_id 取；
// 「在资料库里打开」调系统默认程序打开原 txt——定位不可控，所以文案只承诺
// "已打开原文件"，不承诺滚动到行（方案 §13.7 的诚实写法）。

const SEMANTIC_HEADING = " > ";

export function createCitationPanel({ api, announce = () => {} } = {}) {
  const dialog = document.getElementById("citation-dialog");
  if (!dialog) {
    return { open: () => {}, close: () => {} };
  }
  const titleEl = document.getElementById("citation-dialog-title");
  const sourceEl = document.getElementById("citation-dialog-source");
  const textEl = document.getElementById("citation-dialog-text");
  const hintEl = document.getElementById("citation-dialog-hint");
  const copyButton = document.getElementById("citation-copy");
  const openButton = document.getElementById("citation-open");
  const closeButton = document.getElementById("citation-dialog-close");

  let current = null;
  let bodyText = "";

  function close() {
    if (dialog.open) dialog.close();
    current = null;
  }

  closeButton?.addEventListener("click", close);
  dialog.addEventListener("close", () => {
    current = null;
  });

  copyButton?.addEventListener("click", async () => {
    if (!bodyText) return;
    try {
      await navigator.clipboard.writeText(bodyText);
      announce("已复制原文");
    } catch (error) {
      announce("复制失败，请手动选择文本", true);
    }
  });

  openButton?.addEventListener("click", async () => {
    if (!current) return;
    try {
      const result = await api("/api/library/chunk/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chunk_id: current.chunk_id }),
      });
      hintEl.textContent = result?.line
        ? `已打开原文件，定位可能需手动查找（约第 ${result.line} 行）`
        : "已打开原文件，定位可能需手动查找";
    } catch (error) {
      hintEl.textContent = error.message || "无法打开原文件";
    }
  });

  function renderMeta(citation) {
    const heading = String(citation.heading || "").split(SEMANTIC_HEADING).filter(Boolean).join(" · ");
    titleEl.textContent = citation.title ? `《${citation.title}》` : "教材原文";
    sourceEl.textContent = heading || citation.category || "";
    sourceEl.title = citation.path || "";
  }

  async function open(citation) {
    if (!citation || !citation.chunk_id) return;
    current = citation;
    bodyText = "";
    hintEl.textContent = "";
    renderMeta(citation);
    textEl.textContent = "正在读取原文…";
    if (!dialog.open) dialog.showModal();
    try {
      const payload = await api(`/api/library/chunk/${encodeURIComponent(citation.chunk_id)}`);
      const chunk = payload?.chunk || {};
      bodyText = String(chunk.text || "");
      textEl.textContent = bodyText || "（这一段没有可取回的正文）";
      if (chunk.exists === false) {
        hintEl.textContent = "教材原文件已不在磁盘上，只能查看索引里的文本";
      }
    } catch (error) {
      textEl.textContent = "读取原文失败。";
      hintEl.textContent = error.message || "索引可能已重建，请重新提问。";
    }
  }

  return { open, close };
}

// 回答下方的出处条：一行一条，点整条开面板。
export function renderCitationBar(citations, onOpen) {
  const bar = document.createElement("div");
  bar.className = "assistant-citation-bar";
  for (const citation of citations) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "assistant-citation-item";
    const index = document.createElement("span");
    index.className = "assistant-citation-index";
    index.textContent = String(citation.index);
    const label = document.createElement("span");
    label.className = "assistant-citation-label";
    const heading = String(citation.heading || "").split(SEMANTIC_HEADING).filter(Boolean).pop() || "";
    label.textContent = [citation.title ? `《${citation.title}》` : "", heading]
      .filter(Boolean)
      .join(" · ");
    item.append(index, label);
    item.title = citation.path || "";
    item.addEventListener("click", () => onOpen(citation));
    bar.append(item);
  }
  return bar;
}

// 回答里的 [n] chip 统一走事件委托（回答会被反复重渲染，逐个绑事件会泄漏）。
// 出处元数据挂在 `.assistant-answer-bubble` 的 data-citations 上；取不到时退化为
// 只用 chip 自己的 chunk_id（历史会话里也能点开看原文）。
export function bindCitationChips(container, onOpen) {
  container.addEventListener("click", (event) => {
    const chip = event.target.closest?.(".assistant-citation");
    if (!chip) return;
    const index = Number(chip.dataset.citationIndex);
    const bubble = chip.closest(".assistant-answer-bubble");
    let citations = null;
    try {
      citations = JSON.parse(bubble?.dataset.citations || "null");
    } catch (error) {
      citations = null;
    }
    const found = Array.isArray(citations)
      ? citations.find((item) => item.index === index)
      : null;
    const citation = found || {
      index,
      chunk_id: Number(chip.dataset.chunkId),
      title: "",
      heading: chip.title || "",
      path: "",
    };
    if (!citation.chunk_id) return;
    event.preventDefault();
    event.stopPropagation();
    onOpen(citation);
  });
}
