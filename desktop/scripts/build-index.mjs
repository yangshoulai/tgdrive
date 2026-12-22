import { cp, copyFile, mkdir } from "node:fs/promises";
const out = new URL("../dist/indexing/", import.meta.url);
const pdf = new URL("../node_modules/pdfjs-dist/", import.meta.url);
await mkdir(out, { recursive: true });
for (const file of ["reader.html", "reader.js", "documents.js"]) await copyFile(new URL("../indexing/" + file, import.meta.url), new URL(file, out));
for (const file of ["build/pdf.min.mjs", "build/pdf.worker.min.mjs", "cmaps", "standard_fonts", "LICENSE"]) {
  await cp(new URL(file, pdf), new URL(file.split("/").at(-1), out), { recursive: true });
}
