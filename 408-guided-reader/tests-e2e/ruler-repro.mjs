// 复现真机反馈：打开阅读尺后 PDF 内容是否不可见 + 工具栏按钮是否重叠。
// 用法：node tests-e2e/ruler-repro.mjs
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
const python = path.join(process.cwd(), ".venv", "Scripts", "python.exe");
const sourcePdf = "D:\\system\\Downloads\\《黄帝内经素问》校释 第二版 上册.pdf";
const root = await mkdtemp(path.join(os.tmpdir(), "ruler-repro-"));
const dataDir = path.join(root, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });
const samplePdf = path.join(root, "sample.pdf");
spawnSync(python, ["-c", [
  "import sys",
  "from pypdf import PdfReader, PdfWriter",
  "r = PdfReader(sys.argv[1]); w = PdfWriter()",
  "for i in range(min(4, len(r.pages))):",
  "    w.add_page(r.pages[i])",
  "with open(sys.argv[2], 'wb') as f:",
  "    w.write(f)",
].join("\n"), sourcePdf, samplePdf]);

const child = spawn(python, ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir], {
  cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  env: { ...process.env, PYTHONPATH: path.join(process.cwd(), "src"), GUIDED_READER_PLUGINS_DIR: path.join(process.cwd(), "plugins") },
});
let out = "";
child.stdout.on("data", (d) => { out += d.toString(); });
child.stderr.on("data", (d) => { out += d.toString(); });
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(out || "service timeout")), 30000);
  child.stdout.on("data", () => {
    const m = out.match(/READY (http:\/\/\S+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
console.log("service:", url);

const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: (process.env.FORCE_SCHEME || "light") });
console.log("colorScheme:", process.env.FORCE_SCHEME || "light");
page.on("console", (msg) => { if (msg.type() === "error") console.log("PAGE-ERR:", msg.text().slice(0, 160)); });

const token = new URL(url).searchParams.get("token") || "";
const upload = await page.request.post(new URL("/api/books", url).href, {
  data: await readFile(samplePdf),
  headers: {
    "X-Reader-Token": token,
    "X-File-Name": encodeURIComponent("阅读尺复现.pdf"),
    "Content-Type": "application/pdf",
  },
  timeout: 120_000,
});
console.log("upload:", upload.status());

await page.goto(url, { waitUntil: "domcontentloaded" });
try {
  await page.waitForSelector("#book-list .book-grid-title, #book-list .book-card", { timeout: 20_000 });
} catch {
  console.log("DIAG 首屏加载失败，重载重试…");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-grid-title, #book-list .book-card", { timeout: 30_000 });
}
await page.locator("#book-list .book-grid-title, #book-list .book-card").first().click();
await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30_000 });
await page.getByRole("button", { name: /打开 PDF|继续 PDF/ }).click();
await page.locator("#reader").waitFor({ state: "visible", timeout: 45_000 });
await page.waitForTimeout(2500);

// 模拟真机场景：系统深色（prefers-color-scheme: dark）+ 用户手动选浅色主题
if (process.env.FORCE_SCHEME === "dark") {
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.dataset.themePref = "light";
  });
  await page.waitForTimeout(800);
}
await page.screenshot({ path: "test-results/ruler-before.png" });
console.log("pre-probe:", JSON.stringify(await page.evaluate(() => ({
  frames: document.querySelectorAll(".plugin-overlay-frame").length,
  hostHidden: document.getElementById("plugin-overlay-host")?.hidden,
  toggle: Boolean(document.getElementById("plugin-overlay-toggle")),
}))));

const moreToggle = page.locator("#reader-more-toggle");
if (await moreToggle.count() && await moreToggle.isVisible()) {
  await moreToggle.click();
  await page.waitForTimeout(300);
}
const toggle = page.locator("#plugin-overlay-toggle");
console.log("toggle count:", await toggle.count());
if (await toggle.count()) {
  console.log("toggle text:", (await toggle.textContent())?.trim());
  console.log("toggle box:", JSON.stringify(await toggle.boundingBox()));
  console.log("toggle computed:", await toggle.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { width: cs.width, height: cs.height, fontSize: cs.fontSize, cls: el.className,
      sheetHasRule: [...document.styleSheets].some((s) => {
        try { return [...s.cssRules].some((r) => r.selectorText === "#plugin-overlay-toggle"); }
        catch { return false; }
      }) };
  }));
  const assistant = page.locator("#assistant-toggle");
  if (await assistant.count()) console.log("问AI box:", JSON.stringify(await assistant.boundingBox()));
  await toggle.click();
  await page.waitForTimeout(1500);
}
await page.screenshot({ path: "test-results/ruler-after.png" });

const probe = await page.evaluate(() => {
  const canvases = [...document.querySelectorAll("#pages canvas")];
  const viewer = document.getElementById("viewer");
  const host = document.getElementById("plugin-overlay-host");
  const frame = document.querySelector(".plugin-overlay-frame");
  let frameBg = null;
  try {
    const doc = frame?.contentDocument;
    if (doc) frameBg = getComputedStyle(doc.documentElement).backgroundColor + " / " + getComputedStyle(doc.body).backgroundColor;
  } catch (e) { frameBg = "ERR " + e.message; }
  return {
    canvasCount: canvases.length,
    canvasSizes: canvases.slice(0, 3).map((c) => `${c.width}x${c.height}`),
    hostHidden: host?.hidden,
    frameCount: document.querySelectorAll(".plugin-overlay-frame").length,
    frameSrc: frame?.src?.slice(-50),
    frameComputedBg: frame ? getComputedStyle(frame).backgroundColor : null,
    frameDocBg: frameBg,
  };
});
console.log("probe:", JSON.stringify(probe, null, 1));

await browser.close();
child.kill();
console.log("done");
