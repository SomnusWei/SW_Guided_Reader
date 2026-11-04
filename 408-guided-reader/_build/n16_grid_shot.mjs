import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { existsSync } from "node:fs";
const exe = ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);

const root = await mkdtemp(path.join(os.tmpdir(), "shot-"));
const dataDir = path.join(root, "data"); await mkdir(dataDir, {recursive: true});
const samplePdf = path.join(root, "sample.pdf");
spawnSync(".venv/Scripts/python.exe", ["-c", [
  "import sys",
  "from pypdf import PdfReader, PdfWriter",
  "r = PdfReader(sys.argv[1]); w = PdfWriter()",
  "for i in range(min(4, len(r.pages))):",
  "    w.add_page(r.pages[i])",
  "with open(sys.argv[2], 'wb') as f:",
  "    w.write(f)",
].join("\n"), "D:\\system\\Downloads\\《黄帝内经素问》校释 第二版 上册.pdf", samplePdf]);
const child = spawn(".venv/Scripts/python.exe", ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir], {cwd: process.cwd(), stdio: ["ignore","pipe","pipe"], windowsHide: true, env: {...process.env, PYTHONPATH: path.join(process.cwd(), "src")}});
let out=""; const url = await new Promise((res,rej)=>{ child.stdout.on("data",d=>{out+=d; const m=out.match(/READY (http:\/\/\S+)/); if(m) res(m[1]);}); setTimeout(()=>rej(new Error("timeout "+out)),25000); });
const browser = await chromium.launch({executablePath: exe, headless: true});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const token = new URL(url).searchParams.get("token") || "";
await page.request.post(new URL("/api/books", url).href, {data: await readFile(samplePdf), headers: {"X-Reader-Token": token, "X-File-Name": encodeURIComponent("黄帝内经素问校释.pdf"), "Content-Type": "application/pdf"}, timeout: 120000});
await page.goto(url, {waitUntil: "domcontentloaded"});
await page.waitForSelector(".book-card", {timeout: 30000});
await page.getByRole("button", { name: "表格" }).click();
await page.waitForSelector("#book-list .book-grid", {timeout: 10000});
await page.waitForTimeout(1500);
await page.screenshot({ path: "test-results/library-grid.png" });
console.log("screenshot saved");
await browser.close(); child.kill(); await rm(root,{recursive:true,force:true}).catch(()=>{});
