// 把编辑器所需的第三方库打包成单文件 ESM，落到 static/vendor/ 下。
// 产物直接随 PyInstaller 进安装包，运行期零 CDN、零网络依赖。
// 用法：node tools/build-editor-vendor.mjs
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vendor = join(root, "src", "reader_service", "static", "vendor");

const common = {
  bundle: true,
  format: "esm",
  minify: true,
  sourcemap: false,
  target: ["chrome110"],
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
};

/** CodeMirror 6：只导出笔记编辑器实际用到的原语，应用代码从这份 bundle 取。 */
const cmEntry = /* ts */ `
// 即时渲染（笔记编辑器）需要这些装饰器原语：
//   ViewPlugin / Decoration / WidgetType / RangeSetBuilder —— 用于隐藏 Markdown 标记
//   EditorView.atomicRanges —— 让被替换的标记在光标左右移动时整段跳过
export { EditorView, keymap, rectangularSelection, crosshairCursor, drawSelection, lineNumbers, highlightSpecialChars, placeholder, ViewPlugin, Decoration, WidgetType } from "@codemirror/view";
export { RangeSetBuilder } from "@codemirror/state";
export { EditorState, Compartment, StateEffect, StateField } from "@codemirror/state";
export { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
export { indentUnit, defaultHighlightStyle, syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, foldKeymap, indentOnInput } from "@codemirror/language";
export { markdown, markdownLanguage } from "@codemirror/lang-markdown";
export { closeBrackets, closeBracketsKeymap, autocompletion, CompletionContext, completionKeymap } from "@codemirror/autocomplete";
export { searchKeymap, highlightSelectionMatches, search } from "@codemirror/search";
export { tags } from "@lezer/highlight";
`;

/** highlight.js common 语言包（~40 门常用语言）。 */
const hljsEntry = `import hljs from "highlight.js/lib/common"; export default hljs;`;

/** mermaid：动态 import 全部内联进单文件（会告警 chunk，可忽略）。 */
const mermaidEntry = `export { default } from "mermaid";`;

mkdirSync(join(vendor, "codemirror"), { recursive: true });
mkdirSync(join(vendor, "highlight"), { recursive: true });
mkdirSync(join(vendor, "mermaid"), { recursive: true });

const jobs = [
  {
    stdin: cmEntry,
    loader: "js",
    outfile: join(vendor, "codemirror", "codemirror.esm.js"),
  },
  {
    stdin: hljsEntry,
    outfile: join(vendor, "highlight", "highlight.esm.js"),
  },
  {
    stdin: mermaidEntry,
    outfile: join(vendor, "mermaid", "mermaid.esm.js"),
    alias: { stream: "./empty.mjs", "node:stream": "./empty.mjs" },
  },
];

for (const job of jobs) {
  await build({
    ...common,
    stdin: { contents: job.stdin, loader: job.loader || "js", resolveDir: root },
    outfile: job.outfile,
    ...(job.alias ? { alias: job.alias } : {}),
  });
}
console.log("vendor 构建完成 →", vendor);
