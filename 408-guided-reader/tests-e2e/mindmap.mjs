// 思维导图插件验收：
//   ① 注册表认得出 mindmap，带三项数据权限与 1240×860 窗口；
//   ② 弹窗尺寸真的跟着 manifest 走（不是死守 980×720）；
//   ③ 能在插件里建图、用键盘建节点、写行内 Markdown；
//   ④ 点左栏批注能把批注插进节点并生成 chip；
//   ⑤ 点 chip 关插件并跳回 PDF 对应页；
//   ⑥ 重开插件，节点与引用都还在；
//   ⑦ P1：撤销/重做（按钮 + 快捷键）、节点搜索、导图重命名；
//   ⑧ P1：从批注生成导图（按章节/页段分组）与 Markdown 导出。
//
// 用法：node tests-e2e/mindmap.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const chromeCandidates = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];
const executablePath = process.env.READER_CHROMIUM || chromeCandidates.find((item) => existsSync(item));
if (!executablePath) throw new Error("Set READER_CHROMIUM to Chrome or Edge executable");

const python = process.env.READER_PYTHON || path.join(process.cwd(), ".venv", "Scripts", "python.exe");
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-mindmap-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });

// 空白 PDF 就够：批注用 NOTE 类型（矩形锚定），不需要有文字层
const samplePdf = path.join(acceptanceRoot, "sample.pdf");
const made = spawnSync(python, ["-c", [
  "import sys",
  "from pypdf import PdfWriter",
  "w = PdfWriter()",
  "[w.add_blank_page(width=612, height=792) for _ in range(6)]",
  "open(sys.argv[1], 'wb').write(b'')",
  "with open(sys.argv[1], 'wb') as f: w.write(f)",
].join("\n"), samplePdf]);
if (made.status !== 0) throw new Error(`生成样本 PDF 失败：${made.stderr}`);

function startService() {
  const child = spawn(
    python,
    ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONPATH: path.join(process.cwd(), "src"),
        GUIDED_READER_PLUGINS_DIR: path.join(process.cwd(), "plugins"),
      },
    },
  );
  let errors = "";
  child.stderr.on("data", (data) => { errors += data.toString(); });
  const url = new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Core Service 没起来 ${errors}`)), 25_000);
    child.once("exit", (code) => reject(new Error(`Core Service 退出 ${code} ${errors}`)));
    child.stdout.on("data", (data) => {
      output += data.toString();
      const match = output.match(/READY (http:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  return { child, url };
}

const service = startService();
let browser;
let failures = 0;
const check = (pass, label, extra = "") => {
  if (!pass) failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${extra ? ` — ${extra}` : ""}`);
};

try {
  const url = await service.url;
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (error) => console.log("PAGEEXCEPTION:", String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") console.log("PAGE-ERR:", message.text().slice(0, 200));
  });

  const token = new URL(url).searchParams.get("token") || "";
  page.on("dialog", async (dialog) => { await dialog.accept(); });
  const upload = await page.request.post(new URL("/api/books", url).href, {
    data: await readFile(samplePdf),
    headers: {
      "X-Reader-Token": token,
      "X-File-Name": encodeURIComponent("导图样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  check(upload.ok(), "样本 PDF 上传成功", `status=${upload.status()}`);
  const revisionId = (await upload.json()).book.active_revision.id;

  // ① 注册表
  const plugins = await page.request.get(new URL("/api/plugins", url).href, {
    headers: { "X-Reader-Token": token },
  });
  const mindmap = (await plugins.json()).plugins.find((item) => item.id === "mindmap");
  check(Boolean(mindmap), "注册表里有 mindmap");
  check(!mindmap?.problem, "manifest 没有报错", mindmap?.problem || "");
  check(
    JSON.stringify([...(mindmap?.permissions || [])].sort())
      === JSON.stringify(["annotations:read", "mindmap:write", "outline:read"]),
    "声明了三项数据权限",
    JSON.stringify(mindmap?.permissions),
  );
  check(mindmap?.window?.width === 1240, "窗口宽 1240", String(mindmap?.window?.width));

  // 造一条 BOOK 范围之外的批注（NOTE 是矩形锚定，不需要文字层）
  const created = await page.request.post(
    new URL(`/api/revisions/${revisionId}/annotations`, url).href,
    {
      headers: { "X-Reader-Token": token, "Content-Type": "application/json" },
      data: {
        kind: "NOTE",
        page_index: 2,
        rect: [0.12, 0.18, 0.34, 0.26],
        body: "足三里是胃之下合穴",
      },
    },
  );
  check(created.ok(), "样本批注创建成功", `status=${created.status()}`);

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-grid-title", { timeout: 30_000 });
  await page.locator("#book-list .book-grid-title").first().click();
  await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByRole("button", { name: /打开 PDF|继续 PDF/ }).click();
  await page.locator("#reader").waitFor({ state: "visible", timeout: 45_000 });
  await page.waitForTimeout(1_200);

  // ② 打开插件
  await page.evaluate(() => window.pluginHost.openWindow("mindmap"));
  const dialog = page.locator("#plugin-dialog");
  await dialog.waitFor({ state: "visible", timeout: 15_000 });
  const frame = page.frameLocator("#plugin-frame");
  await frame.locator("#graph-new").waitFor({ state: "visible", timeout: 20_000 });

  const dialogSize = await page.evaluate(() => {
    const element = document.getElementById("plugin-dialog");
    return { width: element.clientWidth, height: element.clientHeight };
  });
  check(
    dialogSize.width >= 1100 && dialogSize.height >= 700,
    "弹窗按 manifest 放大（不是 980×720）",
    JSON.stringify(dialogSize),
  );

  // ③ 建图
  await frame.locator("#graph-new").click();
  await frame.locator("#graph-dialog").waitFor({ state: "visible", timeout: 5_000 });
  await frame.locator("#graph-title").fill("全书总结");
  await frame.locator("#graph-form button[type=submit]").click();
  await frame.locator("#graph-dialog").waitFor({ state: "hidden", timeout: 5_000 });
  await page.waitForTimeout(600);
  const selectValue = await frame.locator("#graph-select").inputValue();
  check(Boolean(selectValue), "新建导图后自动选中", selectValue);

  // ④ 双击空白建节点并写行内 markdown
  await frame.locator("#canvas").dblclick({ position: { x: 420, y: 320 } });
  await frame.locator(".mm-editor").waitFor({ state: "visible", timeout: 10_000 });
  await frame.locator(".mm-editor").fill("**足三里** 定位与主治");
  await frame.locator(".mm-editor").press("Control+Enter");
  await page.waitForTimeout(1_200);
  const nodeCount = await frame.locator(".mm-node").count();
  check(nodeCount === 1, "画布上出现 1 个节点", `count=${nodeCount}`);
  const boldText = await frame.locator(".mm-node-body strong").first().textContent().catch(() => "");
  check(boldText === "足三里", "行内 Markdown 生效（**加粗**）", boldText || "");

  // ⑤ 点左栏批注，插进当前节点并生成 chip
  await frame.locator(".mm-node-body").first().click();
  const annoCount = await frame.locator(".mm-anno").count();
  check(annoCount >= 1, "左栏列出本书批注", `count=${annoCount}`);
  await frame.locator(".mm-anno").first().click();
  await page.waitForTimeout(1_500);
  const chipCount = await frame.locator(".mm-ref").count();
  check(chipCount >= 1, "节点里出现引用 chip", `count=${chipCount}`);

  // ⑥ 点 chip 回跳 PDF
  if (chipCount >= 1) {
    await frame.locator(".mm-ref").first().click();
    await page.waitForTimeout(1_200);
    const stillOpen = await page.evaluate(() => document.getElementById("plugin-dialog")?.open === true);
    check(!stillOpen, "点 chip 后插件关闭并回到阅读器");
  }

  // ⑦ 重开插件，结构与引用都还在
  await page.evaluate(() => window.pluginHost.openWindow("mindmap"));
  await dialog.waitFor({ state: "visible", timeout: 15_000 });
  await frame.locator(".mm-node").first().waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForTimeout(800);
  const persistedNodes = await frame.locator(".mm-node").count();
  const persistedChips = await frame.locator(".mm-ref").count();
  check(persistedNodes === 1, "重开后节点仍在", `count=${persistedNodes}`);
  check(persistedChips >= 1, "重开后引用仍在", `count=${persistedChips}`);

  // ⑦ 撤销 / 重做
  await frame.locator(".mm-node-body").first().click();
  await page.waitForTimeout(200);
  await page.keyboard.press("Tab");
  await frame.locator(".mm-editor").waitFor({ state: "visible", timeout: 10_000 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(900);
  const afterCreate = await frame.locator(".mm-node").count();
  check(afterCreate === 2, "Tab 建子节点后是 2 个节点", `count=${afterCreate}`);

  await frame.locator("#undo").click();
  await page.waitForTimeout(1_200);
  const afterUndo = await frame.locator(".mm-node").count();
  check(afterUndo === 1, "点撤销回到 1 个节点", `count=${afterUndo}`);
  check(
    await frame.locator("#redo").isEnabled(),
    "撤销后重做按钮可用",
  );

  await frame.locator("#redo").click();
  await page.waitForTimeout(1_200);
  const afterRedo = await frame.locator(".mm-node").count();
  check(afterRedo === 2, "重做又回到 2 个节点", `count=${afterRedo}`);

  await frame.locator("#canvas").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(1_200);
  const shortcutUndo = await frame.locator(".mm-node").count();
  check(shortcutUndo === 1, "Ctrl+Z 快捷键也生效", `count=${shortcutUndo}`);
  await page.keyboard.press("Control+Shift+z");
  await page.waitForTimeout(1_200);
  const shortcutRedo = await frame.locator(".mm-node").count();
  check(shortcutRedo === 2, "Ctrl+Shift+Z 重做生效", `count=${shortcutRedo}`);

  // ⑧ 节点搜索
  await frame.locator("#node-search").fill("足三里");
  await page.waitForTimeout(500);
  const searchCount = (await frame.locator("#search-count").textContent()) || "";
  check(searchCount.trim() === "1/1", "搜索命中 1 个节点", searchCount);
  const hitCurrent = await frame.locator(".mm-node.is-hit-current").count();
  check(hitCurrent === 1, "命中的节点被高亮", `count=${hitCurrent}`);
  await frame.locator("#node-search").fill("不存在的内容");
  await page.waitForTimeout(400);
  check(
    ((await frame.locator("#search-count").textContent()) || "").trim() === "无",
    "没有命中时显示「无」",
  );
  await frame.locator("#node-search").fill("");
  await page.waitForTimeout(300);

  // ⑨ 重命名导图
  await frame.locator("#graph-manage").click();
  await frame.locator("#graph-dialog").waitFor({ state: "visible", timeout: 5_000 });
  await frame.locator("#graph-title").fill("经络笔记");
  await frame.locator("#graph-form button[type=submit]").click();
  await page.waitForTimeout(1_000);
  const renamed = (await frame.locator("#graph-select option:checked").textContent()) || "";
  check(renamed.includes("经络笔记"), "导图重命名生效", renamed);

  // ⑩ 从批注生成导图（样本没有目录 → 按页段分组）
  await frame.locator("#graph-sweep").click();
  await page.waitForTimeout(3_000);
  const sweptNodes = await frame.locator(".mm-node").count();
  check(sweptNodes === 3, "摊平后是 3 个节点（根 + 页段 + 批注）", `count=${sweptNodes}`);
  const sweptTexts = await frame.locator(".mm-node-body").allTextContents();
  check(
    sweptTexts.some((text) => text.includes("批注全景")),
    "生成图带「批注全景」根节点",
    sweptTexts[0] || "",
  );
  check(
    sweptTexts.some((text) => text.includes("第 1–20 页")),
    "无目录时按 20 页一段分组",
  );
  const sweptTitle = (await frame.locator("#graph-select option:checked").textContent()) || "";
  check(sweptTitle.includes("批注全景"), "切换到了新生成的导图", sweptTitle);

  // ⑪ 导出 Markdown（走 HTTP 取内容，避免在 e2e 里弹系统另存为）
  const graphId = await frame.locator("#graph-select").inputValue();
  const exported = await page.request.get(
    new URL(`/api/mindmaps/${graphId}/export`, url).href,
    { headers: { "X-Reader-Token": token } },
  );
  const markdown = await exported.text();
  check(exported.ok(), "导出接口返回 200", `status=${exported.status()}`);
  check(markdown.includes("# 批注全景"), "导出内容带标题");
  check(markdown.includes("  - **第 1–20 页**"), "导出保留层级缩进");
  check(markdown.includes("## 关联批注"), "导出附关联批注清单");
  check(markdown.includes("足三里是胃之下合穴"), "关联批注带原文快照");

  await page.screenshot({ path: "test-results/mindmap-p1.png", fullPage: false });
} catch (error) {
  failures += 1;
  console.log("FAIL  执行中断 —", String(error).slice(0, 600));
} finally {
  if (browser) await browser.close();
  service.child.kill();
  console.log(failures === 0 ? "\n全部通过" : `\n失败 ${failures} 项`);
  process.exit(failures === 0 ? 0 : 1);
}
