// 下载图片文字与语音识别模型和一段示例录音，供 test/recognize.test.mjs 用真实模型验证（先运行 npm run build）。
// 用法：node scripts/fetch-models.mjs <目录>；下载、续传和校验与应用内完全相同，已存在且校验通过时跳过。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ModelFiles, OCR, SPEECH } from "../dist/indexing/models.js";

if (!process.argv[2]) throw new Error("请指定保存目录");
fs.mkdirSync(process.argv[2], { recursive: true });
const root = fs.realpathSync.native(process.argv[2]);
await Promise.all([OCR, SPEECH].map(async set => {
  const model = new ModelFiles(root, (url, signal, headers) => fetch(url, { signal, headers }), set);
  await model.prepare(true);
  if (!model.status().ready) throw new Error(set.folder + "：" + model.status().error);
  console.log("  • " + set.folder + "：已就绪");
}));
const sample = path.join(root, "sample.wav"), sha256 = "b77f1794fe374a0ba1ee1dc458bfaf9349496cbbfc32780c50ba3c5a7ad8e373";
if (!fs.existsSync(sample)) {
  const response = await fetch(SPEECH.files["speech.onnx"].url.replace("model.int8.onnx", "test_wavs/zh.wav"));
  if (!response.ok) throw new Error("示例录音下载失败（HTTP " + response.status + "）");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("示例录音校验失败");
  fs.writeFileSync(sample, bytes);
}
