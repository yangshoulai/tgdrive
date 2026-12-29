import { cp, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
const out = new URL("../dist/indexing/", import.meta.url);
const pdf = new URL("../node_modules/pdfjs-dist/", import.meta.url);
await mkdir(out, { recursive: true });
for (const file of ["reader.html", "reader.js", "documents.js", "shared.js", "legacy.js", "plain.js"]) await copyFile(new URL("../indexing/" + file, import.meta.url), new URL(file, out));
for (const file of ["build/pdf.min.mjs", "build/pdf.worker.min.mjs", "cmaps", "standard_fonts", "LICENSE"]) {
  await cp(new URL(file, pdf), new URL(file.split("/").at(-1), out), { recursive: true });
}
// 加粗的字体常把字距拉开一点，解析器会把 archives 读成 ar chives。判定空格的间距从 0.102 个字宽放宽到 0.14，
// 真正的词间距在 0.22 以上（设计 §44）。升级解析器后写法变了就停止构建，不要悄悄失效。
const worker = new URL("pdf.worker.min.mjs", out), source = await readFile(worker, "utf8");
const patched = source.replace(/(\.(?:trackingSpaceMin|spaceInFlowMin)=)\.102\*/g, "$1.14*");
if (patched.length !== source.length - 2) throw Error("PDF 解析器的空格判定写法变了，请核对 build-index.mjs 的补丁");
await writeFile(worker, patched);
