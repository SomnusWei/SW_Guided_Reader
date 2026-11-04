// 笔记浮层弹窗（Reader 内）回归：打开、拖动、缩放、置顶、几何记忆。
// 渲染与编辑行为在 tests-e2e/notes-editor.mjs 已覆盖，这里只验证浮层宿主。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const python = process.env.READER_TEST_PYTHON || "python";
// 仓库根：从脚本位置推导，宿主 shell 的 cwd 不可靠
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-notes-float-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.join(repoRoot, "test-results"), { recursive: true });

const samplePdf = path.join(acceptanceRoot, "sample.pdf");
const made = spawnSync(python, ["-c", [
  "import sys",
  "from pypdf import PdfWriter",
  "w = PdfWriter()",
  "[w.add_blank_page(width=612, height=792) for _ in range(6)]",
  "with open(sys.argv[1], 'wb') as f: w.write(f)",
].join("\n"), samplePdf]);
if (made.status !== 0) throw new Error(`生成样本 PDF 失败：${made.stderr}`);

const service = spawn(python, ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir], {
  cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  env: { ...process.env, PYTHONPATH: path.join(repoRoot, "src") },
});
let serviceErrors = "";
service.stderr.on("data", (chunk) => { serviceErrors += chunk.toString(); });

let browser;
try {
  const base = await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`服务未启动 ${serviceErrors}`)), 20_000);
    service.once("exit", (code) => reject(new Error(`服务退出 ${code} ${serviceErrors}`)));
    service.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const match = output.match(/READY (http:\/\/[^\s]+)/);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
  });
  const token = new URL(base).searchParams.get("token") || "";
  browser = await chromium.launch({ executablePath, headless: process.env.READER_HEADLESS !== "0" });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (error) => console.log("[pageerror]", String(error).slice(0, 300)));
  await page.request.post(new URL("/api/books", base).href, {
    data: await readFile(samplePdf),
    headers: {
      "X-Reader-Token": token,
      "X-File-Name": encodeURIComponent("浮层样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-grid-title", { timeout: 30_000 });
  await page.locator("#book-list .book-grid-title").first().click();
  await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByRole("button", { name: /打开 PDF|继续 PDF/ }).click();
  await page.locator("#reader").waitFor({ state: "visible", timeout: 45_000 });
  await page.waitForTimeout(1_000);

  // 1) 打开浮层
  await page.locator("#notes-toggle").click();
  const panel = page.locator("#notes-panel");
  await panel.waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForTimeout(1_500); // 等 iframe 加载编辑器
  const frame = page.frameLocator("#notes-frame");
  await frame.locator(".cm-editor").first().waitFor({ state: "visible", timeout: 15_000 });

  const geom = () => page.evaluate(() => {
    const el = document.getElementById("notes-panel");
    return {
      left: el.offsetLeft, top: el.offsetTop,
      width: el.offsetWidth, height: el.offsetHeight,
      pinned: el.classList.contains("pinned"),
    };
  });
  const before = await geom();

  // 2) 拖动标题栏 → 位置变化
  const head = page.locator("#notes-drag-head");
  const headBox = await head.boundingBox();
  await page.mouse.move(headBox.x + headBox.width / 2, headBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(headBox.x + headBox.width / 2 - 160, headBox.y + 12 + 90, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const afterDrag = await geom();
  assert.ok(Math.abs(afterDrag.left - before.left) > 100, "拖动应改变 left", JSON.stringify({ before, afterDrag }));
  assert.ok(Math.abs(afterDrag.top - before.top) > 50, "拖动应改变 top");

  // 3) 右下角手柄缩放 → 尺寸变化
  const handle = page.locator(".rz-se");
  const handleBox = await handle.boundingBox();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 80, handleBox.y - 60, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const afterResize = await geom();
  assert.ok(Math.abs(afterResize.width - afterDrag.width) > 40, "手柄应改变宽度", JSON.stringify(afterResize));
  assert.ok(Math.abs(afterResize.height - afterDrag.height) > 40, "手柄应改变高度");

  // 4) 置顶
  await page.locator("#notes-panel-pin").click();
  const pinned = await geom();
  assert.equal(pinned.pinned, true, "点击图钉应置顶");
  const zIndex = await page.evaluate(() => getComputedStyle(document.getElementById("notes-panel")).zIndex);
  assert.ok(Number(zIndex) >= 30, "置顶后 z-index 抬升", zIndex);

  // 5) 关闭再开：几何与置顶记忆还原
  await page.locator("#notes-panel-close").click();
  await panel.waitFor({ state: "hidden" });
  await page.locator("#notes-toggle").click();
  await panel.waitFor({ state: "visible" });
  await page.waitForTimeout(300);
  const restored = await geom();
  assert.equal(restored.pinned, true, "重开后保持置顶");
  assert.ok(Math.abs(restored.left - afterResize.left) < 3, "位置记忆还原");
  assert.ok(Math.abs(restored.width - afterResize.width) < 3, "尺寸记忆还原");

  // 6) iframe 里的编辑器工作正常（嵌入模式启动）
  await frame.locator(".cm-editor").first().waitFor({ state: "visible", timeout: 15_000 });

  await page.screenshot({ path: path.join(repoRoot, "test-results", "notes-float.png") });
  console.log("notes-float: 全部断言通过");
} finally {
  if (browser) await browser.close();
  service.kill();
  await rm(acceptanceRoot, { recursive: true, force: true }).catch(() => { });
}
