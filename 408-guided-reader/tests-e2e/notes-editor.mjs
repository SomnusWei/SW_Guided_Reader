// 笔记编辑器重做（CodeMirror 6 + 实时预览）回归测试：
// 源码高亮编辑器挂载、Enter 续行、``` 自动补围栏、预览实时渲染
// （标题/加粗/任务清单/表格/代码高亮/公式）、任务勾选回写源码、
// 自动保存入库、帮助弹窗、布局三态。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const chromeCandidates = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];
function requireExists(file) {
  try { accessSync(file, fsConstants.X_OK); return true; } catch { return false; }
}
const executablePath = process.env.READER_CHROMIUM || chromeCandidates.find(requireExists);
if (!executablePath) throw new Error("未找到 Chrome/Edge，请设置 READER_CHROMIUM");

const dataDir = await mkdtemp(path.join(os.tmpdir(), "notes-editor-e2e-"));
const service = spawn(process.env.READER_TEST_PYTHON || "python", ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir], {
  cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
let serviceErrors = "";
service.stderr.on("data", (chunk) => { serviceErrors += chunk.toString(); });

let browser;
try {
  const base = await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`服务未启动 ${serviceErrors}`)), 15_000);
    service.once("exit", (code) => reject(new Error(`服务退出 ${code} ${serviceErrors}`)));
    service.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const match = output.match(/READY (http:\/\/[^\s]+)/);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
  });
  const token = new URL(base).searchParams.get("token");
  browser = await chromium.launch({ executablePath, headless: process.env.READER_HEADLESS !== "0" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (error) => console.log("[pageerror]", error.message));
  page.on("console", (message) => {
    if (message.type() === "error") console.log("[console.error]", message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) console.log("[http]", response.status(), response.url());
  });
  const origin = new URL(base).origin;
  await page.goto(`${origin}/notes.html?token=${encodeURIComponent(token)}`);
  await page.waitForLoadState("networkidle");

  // 新建一条笔记进入编辑区（空本子启动时只有空态页）
  await page.locator("#new-note").click();
  // CM6 编辑器挂载（新笔记窗口宽 1280 → 默认分屏）
  await page.locator("#pane-edit .cm-editor").waitFor({ state: "visible", timeout: 8000 });
  assert.equal(await page.locator(".cm-editor").count(), 1, "整个生命周期只有一个 EditorView 实例");
  const content = page.locator("#pane-edit .cm-content");
  await content.click();

  // 1) 标题 + Enter 续行 + 加粗
  await content.pressSequentially("# 标题一");
  await content.press("Enter");
  await content.pressSequentially("这是**加粗**内容");
  await page.locator("#pane-preview h1", { hasText: "标题一" }).waitFor({ timeout: 4000 });
  await page.locator("#pane-preview strong", { hasText: "加粗" }).waitFor({ timeout: 4000 });

  // 2) 列表 Enter 续行：新行自动带 "- " 标记
  await content.press("Enter");
  await content.pressSequentially("- 项目一");
  await content.press("Enter");
  await page.waitForTimeout(200);
  const getDocText = () => page.evaluate(() => window.__notesEditor.getDoc());
  assert.match(await getDocText(), /- 项目一\n- /, "列表行 Enter 应自动续 \"- \"");

  // 3) 行首 ```js 后按 Enter：自动补闭合围栏，光标落在中间空行
  await content.press("Enter");
  await content.pressSequentially("```js");
  await content.press("Enter");
  await page.waitForTimeout(200);
  let docText = await getDocText();
  assert.match(docText, /```js\n\n```/, "行首 ```js 后按 Enter 应补闭合围栏");

  // 4) 围栏内 Enter 照常换行，预览出高亮代码（光标已在围栏空行）
  await content.pressSequentially("const answer = 42;");
  await page.locator("#pane-preview pre code .hljs-keyword, #pane-preview pre code .hljs-title, #pane-preview pre code span").first().waitFor({ timeout: 4000 });

  // 5) 数学公式：$E=mc^2$ 渲染出 KaTeX
  await page.evaluate(() => {
    const view = window.__notesEditor?.view;
    if (view) {
      const end = view.state.doc.length;
      const insert = "\n\n质能方程 $E = mc^2$";
      view.dispatch({ changes: { from: end, insert }, selection: { anchor: end + insert.length } });
      view.focus();
    }
  });
  await page.locator("#pane-preview .katex").first().waitFor({ timeout: 4000 });

  // 6) 任务清单：预览区点勾 → 源码 [ ] 变 [x]
  await page.evaluate(() => {
    const view = window.__notesEditor?.view;
    if (view) {
      const end = view.state.doc.length;
      const insert = "\n\n- [ ] 待办一";
      view.dispatch({ changes: { from: end, insert }, selection: { anchor: end + insert.length } });
      view.focus();
    }
  });
  const checkbox = page.locator("#pane-preview .task-list-item input[type=checkbox]").first();
  await checkbox.waitFor({ timeout: 4000 });
  await checkbox.click();
  await page.waitForTimeout(300);
  docText = await getDocText();
  assert.match(docText, /- \[x\] 待办一/, "预览区勾选应把源码改为 [x]");

  // 7) 自动保存（500ms 防抖）：状态变已保存且接口可查
  await page.waitForFunction(() => /已保存 \d{2}:\d{2}/.test(document.querySelector("#status")?.textContent || ""), null, { timeout: 6000 });
  const detail = await page.evaluate(async () => {
    const list = await (await fetch("/api/notes")).json();
    const id = list.notes[0].id;
    return (await fetch(`/api/notes/${id}`)).json();
  });
  assert.ok(detail.note.body.includes("质能方程 $E = mc^2$"), "公式应入库");
  assert.ok(detail.note.body.includes("- [x] 待办一"), "勾选结果应入库");

  // 8) 帮助弹窗：打开后渲染出公式/表格/任务清单，可关闭
  await page.locator("#help-btn").click();
  await page.locator("#help-modal .katex").first().waitFor({ timeout: 4000 });
  assert.ok(await page.locator("#help-body table").count() >= 1, "帮助里有功能表格");
  assert.ok(await page.locator("#help-body .task-list-item").count() >= 1, "帮助里有任务清单");
  await page.locator("#help-close").click();
  assert.ok(await page.locator("#help-modal").isHidden(), "帮助可关闭");

  // 9) 布局三态切换
  await page.locator('[data-mode="preview"]').click();
  assert.ok(await page.locator("#pane-edit").isHidden(), "预览模式下编辑区隐藏");
  await page.locator('[data-mode="edit"]').click();
  assert.ok(await page.locator("#pane-preview").isHidden(), "编辑模式下预览区隐藏");
  await page.locator('[data-mode="split"]').click();
  assert.equal(await page.locator("#pane-edit").isVisible(), true, "回到分屏");

  // 10) 刷新后内容还原（boot 回到最近一条笔记）
  await page.reload({ waitUntil: "networkidle" });
  await page.locator("#pane-edit .cm-editor").waitFor({ state: "visible", timeout: 8000 });
  docText = await getDocText();
  assert.match(docText, /标题一/, "刷新后应回到最近编辑的笔记");

  console.log("notes-editor: 全部断言通过");
} finally {
  if (browser) await browser.close();
  service.kill();
  await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
