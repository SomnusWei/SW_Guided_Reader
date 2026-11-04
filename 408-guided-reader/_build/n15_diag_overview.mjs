const { spawn, spawnSync } = await import("node:child_process");
const { mkdir, mkdtemp, readFile, rm } = await import("node:fs/promises");
const { existsSync } = await import("node:fs");
const os = await import("node:os");
const path = await import("node:path");
const { chromium } = await import("playwright-core");

const sourcePdf = "D:\\system\\Downloads\\《黄帝内经素问》校释 第二版 上册.pdf";
const root = await mkdtemp(path.join(os.tmpdir(), "diag-"));
const dataDir = path.join(root, "data"); await mkdir(dataDir, {recursive: true});
const samplePdf = path.join(root, "sample.pdf");
spawnSync(".venv/Scripts/python.exe", ["-c", `
import sys
from pypdf import PdfReader, PdfWriter
r = PdfReader(sys.argv[1]); w = PdfWriter()
for i in range(min(4, len(r.pages))): w.add_page(r.pages[i])
with open(sys.argv[2], "wb") as f: w.write(f)
`, sourcePdf, samplePdf]);
const child = spawn(".venv/Scripts/python.exe", ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir], {cwd: process.cwd(), stdio: ["ignore","pipe","pipe"], windowsHide: true, env: {...process.env, PYTHONPATH: path.join(process.cwd(), "src")}});
let out = "";
const url = await new Promise((res, rej) => {
  child.stdout.on("data", d => { out += d; const m = out.match(/READY (http:\/\/\S+)/); if (m) res(m[1]); });
  setTimeout(() => rej(new Error("service timeout: " + out)), 25000);
});
child.stderr.on("data", d => console.log("SVC STDERR:", d.toString().slice(0, 500)));
child.on("exit", (code, sig) => console.log("SVC EXIT:", code, sig));
console.log("service:", url);
const exe = ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(p => existsSync(p));
const browser = await chromium.launch({executablePath: exe, headless: true});
const page = await browser.newPage();
page.on("console", m => { if (m.type() === "error") console.log("PAGE ERROR:", m.text().slice(0, 200)); });
page.on("pageerror", e => console.log("PAGEEXCEPTION:", String(e).slice(0, 300)));
const token = new URL(url).searchParams.get("token") || "";
const up = await page.request.post(new URL("/api/books", url).href, {data: await readFile(samplePdf), headers: {"X-Reader-Token": token, "X-File-Name": encodeURIComponent("诊断样本.pdf"), "Content-Type": "application/pdf"}, timeout: 120000});
console.log("upload:", up.status());
await page.goto(url, {waitUntil: "domcontentloaded"});
await page.waitForTimeout(6000);
const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400).replace(/\n+/g, " | "));
console.log("BODY:", bodyText);
console.log("book-card count:", await page.locator(".book-card").count());
await browser.close(); child.kill(); await rm(root, {recursive: true, force: true}).catch(() => {});
process.exit(0);
