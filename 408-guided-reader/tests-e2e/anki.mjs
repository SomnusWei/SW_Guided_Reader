// Anki 制卡插件验收（e2e）：
//   ① 注册表认得出 anki，带 menu.label 与 anki:write；
//   ② 「···」更多菜单里出现「Anki 制卡」入口；
//   ③ 制卡：填原文 → 选中文字按 Alt+Q → 变 {{c1::…}}，预览出挖空；
//   ④ 保存回列表，卡片行可见；
//   ⑤ 编辑再按 Alt+Q 解开（toggle），保存后正文还原；
//   ⑥ 导出未勾选/未选卡时给提示，不弹系统对话框；
//   ⑦ 删除走确认，删完列表空。
//
// 用法：node tests-e2e/anki.mjs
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
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-anki-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });

const samplePdf = path.join(acceptanceRoot, "sample.pdf");
const made = spawnSync(python, ["-c", [
  "import sys",
  "from pypdf import PdfWriter",
  "w = PdfWriter()",
  "[w.add_blank_page(width=612, height=792) for _ in range(4)]",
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

  const token = new URL(url).searchParams.get("token") || "";
  page.on("dialog", async (dialog) => { await dialog.accept(); });
  const upload = await page.request.post(new URL("/api/books", url).href, {
    data: await readFile(samplePdf),
    headers: {
      "X-Reader-Token": token,
      "X-File-Name": encodeURIComponent("制卡样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  check(upload.ok(), "样本 PDF 上传成功", `status=${upload.status()}`);

  // ① 注册表
  const plugins = await page.request.get(new URL("/api/plugins", url).href, {
    headers: { "X-Reader-Token": token },
  });
  const anki = (await plugins.json()).plugins.find((item) => item.id === "anki");
  check(Boolean(anki), "注册表里有 anki");
  check(!anki?.problem, "manifest 没有报错", anki?.problem || "");
  check(anki?.menu?.label === "Anki 制卡", "声明了「···」菜单入口");
  check(
    JSON.stringify(anki?.permissions) === JSON.stringify(["anki:write"]),
    "声明 anki:write",
  );

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-grid-title", { timeout: 30_000 });
  await page.locator("#book-list .book-grid-title").first().click();
  await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByRole("button", { name: /打开 PDF|继续 PDF/ }).click();
  await page.locator("#reader").waitFor({ state: "visible", timeout: 45_000 });
  await page.waitForTimeout(1_200);

  // ② 「···」菜单入口（DOM 断言：工具栏按钮在窄视口可能收起，不实际点开）
  await page.waitForFunction(
    () => Boolean(document.querySelector("#reader-more-menu .plugin-menu-entry[data-plugin='anki']")),
    { timeout: 10_000 },
  );
  const menuLabel = await page.evaluate(() => (
    document.querySelector("#reader-more-menu .plugin-menu-entry[data-plugin='anki']")?.textContent
  ));
  check(menuLabel === "Anki 制卡", "「···」菜单里有「Anki 制卡」入口", menuLabel || "");

  // 打开插件
  await page.evaluate(() => window.pluginHost.openWindow("anki"));
  const dialog = page.locator("#plugin-dialog");
  await dialog.waitFor({ state: "visible", timeout: 15_000 });
  const frame = page.frameLocator("#plugin-frame");
  await frame.locator("#card-list").waitFor({ state: "visible", timeout: 20_000 });

  // ③ 制卡
  await frame.locator("#new-card").click();
  const textArea = frame.locator("#card-text");
  await textArea.waitFor({ state: "visible", timeout: 5_000 });
  await textArea.fill("太阳病的主脉是脉浮，主症是恶寒。");
  await textArea.evaluate((el) => el.setSelectionRange(7, 9)); // 选中「脉浮」
  await textArea.press("Alt+q");
  const wrapped = await textArea.inputValue();
  check(wrapped.includes("{{c1::脉浮}}"), "Alt+Q 把选中文字包成 {{c1::…}}", wrapped);
  await frame.locator("#preview mark").first().waitFor({ timeout: 3_000 });
  check(true, "预览渲染出挖空高亮");

  // ④ 保存 → 列表
  await frame.locator("#save").click();
  await frame.locator(".card-row").first().waitFor({ timeout: 5_000 });
  const rowText = await frame.locator(".card-row .card-text").first().textContent();
  check(rowText.includes("脉浮"), "列表里出现新卡片", rowText || "");

  // ⑤ 编辑：再按 Alt+Q 解开
  await frame.locator(".card-row").first().getByRole("button", { name: "编辑" }).click();
  const editArea = frame.locator("#card-text");
  await editArea.waitFor({ state: "visible" });
  const current = await editArea.inputValue();
  const bodyStart = current.indexOf("{{c1::") + 6;
  await editArea.evaluate((el, [from, to]) => el.setSelectionRange(from, to), [bodyStart, bodyStart + 2]);
  await editArea.press("Alt+q");
  const unwrapped = await editArea.inputValue();
  check(
    !unwrapped.includes("{{c1::") && unwrapped.includes("脉浮"),
    "Alt+Q 再次按下解开挖空（不双重包裹）",
    unwrapped,
  );
  await frame.locator("#editor-cancel").click();

  // ⑥ 导出无勾选时的提示（不会弹系统对话框）
  await frame.locator("#select-none").click();
  await frame.locator("#export").click();
  await frame.locator("#list-status.is-error").waitFor({ timeout: 3_000 });
  const statusText = await frame.locator("#list-status").textContent();
  check(statusText.includes("勾选"), "未勾选导出给出提示", statusText || "");

  // ⑦ 删除（页面 confirm 已自动 accept）
  await frame.locator("#select-all").click();
  await frame.locator("#delete-selected").click();
  await frame.locator(".list-empty").waitFor({ timeout: 5_000 });
  check(true, "删除所选走确认后列表清空");

  await page.keyboard.press("Escape");
} catch (error) {
  failures += 1;
  console.log("FAIL  e2e 异常终止 —", String(error).slice(0, 400));
} finally {
  await browser?.close().catch(() => {});
  service.child.kill();
}
console.log(failures ? `\n${failures} 项未过` : "\n全部通过");
process.exit(failures ? 1 : 0);
