// 阅读尺截图：进书后拖到中部，截一张带尺带的阅读页
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const exe = ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);
const python = path.join(process.cwd(), ".venv", "Scripts", "python.exe");
const root = await mkdtemp(path.join(os.tmpdir(), "ruler-shot-"));
const dataDir = path.join(root, "data"); await mkdir(dataDir, { recursive: true });
const samplePdf = path.join(root, "sample.pdf");
spawnSync(python, ["-c", [
  "import sys",
  "from pypdf import PdfReader, PdfWriter",
  "r = PdfReader(sys.argv[1]); w = PdfWriter()",
  "for i in range(min(4, len(r.pages))):",
  "    w.add_page(r.pages[i])",
  "with open(sys.argv[2], 'wb') as f:",
  "    w.write(f)",
].join("\n"), "D:\\system\\Downloads\\《黄帝内经素问》校释 第二版 上册.pdf", samplePdf]);
const child = spawn(python, ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir], {
  cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  env: { ...process.env, PYTHONPATH: path.join(process.cwd(), "src"), GUIDED_READER_PLUGINS_DIR: path.join(process.cwd(), "plugins") },
});
let out = ""; const url = await new Promise((res, rej) => {
  child.stdout.on("data", d => { out += d; const m = out.match(/READY (http:\/\/\S+)/); if (m) res(m[1]); });
  setTimeout(() => rej(new Error("timeout")), 25000);
});
const browser = await chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const token = new URL(url).searchParams.get("token") || "";
await page.request.post(new URL("/api/books", url).href, {
  data: await readFile(samplePdf),
  headers: { "X-Reader-Token": token, "X-File-Name": encodeURIComponent("阅读尺演示.pdf"), "Content-Type": "application/pdf" },
  timeout: 120000,
});
await page.goto(url, { waitUntil: "domcontentloaded" });
try {
  await page.waitForSelector("#book-list .book-grid-title", { timeout: 30000 });
} catch {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-grid-title", { timeout: 30000 });
}
await page.locator("#book-list .book-grid-title").first().click();
await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30000 });
await page.getByRole("button", { name: /打开 PDF|继续 PDF/ }).click();
await page.locator("#reader").waitFor({ state: "visible", timeout: 45000 });
await page.waitForSelector("#plugin-overlay-host:not([hidden])", { timeout: 30000 });
await page.waitForTimeout(3000);
const grab = await page.evaluate(() => {
  const g = document.querySelector(".plugin-overlay-grab").getBoundingClientRect();
  return { x: g.left + g.width / 2, y: g.top + 300 };
});
await page.mouse.move(grab.x, grab.y);
await page.mouse.down();
await page.mouse.move(grab.x, grab.y + 40, { steps: 4 });
await page.mouse.up();
await page.waitForTimeout(600);
await page.screenshot({ path: "test-results/reading-ruler.png" });
console.log("saved");
await browser.close(); child.kill(); await rm(root, { recursive: true, force: true }).catch(() => {});
