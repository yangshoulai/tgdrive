// 下载随桌面版附带的 FFmpeg（docs/desktop-client-design.md §7.9、desktop/licenses/ffmpeg/NOTICE.md）：按固定地址下载并校验 SHA-256，
// 解压出 ffmpeg 可执行文件到 vendor/ffmpeg/<mac|win>-<arm64|x64>/（electron-builder 的 extraResources 按平台与架构取用）。
// 用法：node scripts/fetch-ffmpeg.mjs [mac-arm64 mac-x64 win-x64]；不带参数时取当前系统需要打包的全部架构。已存在且校验通过时跳过。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCES = {
  "mac-arm64": { url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip", sha256: "1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1", entry: "ffmpeg", exe: "ffmpeg" },
  "mac-x64": { url: "https://ffmpeg.martin-riedl.de/download/macos/amd64/1795212433_9.1/ffmpeg.zip", sha256: "35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e", entry: "ffmpeg", exe: "ffmpeg" },
  "win-x64": { url: "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip", sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd", entry: "ffmpeg-9.1-essentials_build/bin/ffmpeg.exe", exe: "ffmpeg.exe" },
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = process.argv.slice(2).length ? process.argv.slice(2) : process.platform === "darwin" ? ["mac-arm64", "mac-x64"] : process.platform === "win32" ? ["win-x64"] : [];
if (!targets.length) { console.log("当前系统不需要附带 FFmpeg（桌面版只支持 macOS 与 Windows）"); process.exit(0); }

for (const target of targets) {
  const source = SOURCES[target];
  if (!source) throw new Error(`未知的目标：${target}（可选 ${Object.keys(SOURCES).join("、")}）`);
  const dir = path.join(root, "vendor", "ffmpeg", target);
  const exe = path.join(dir, source.exe);
  const stamp = path.join(dir, "source.sha256");
  if (fs.existsSync(exe) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === source.sha256) { console.log(`  • ${target}：已存在`); continue; }
  console.log(`  • ${target}：下载 ${source.url}`);
  const response = await fetch(source.url);
  if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）：${source.url}`);
  const data = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(data).digest("hex");
  if (digest !== source.sha256) throw new Error(`${target} 的 SHA-256 不一致：期望 ${source.sha256}，实际 ${digest}`);
  // 压缩包放在单独的临时目录里解压，只取出 ffmpeg 一个文件。
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-ffmpeg-"));
  try {
    const archive = path.join(work, "ffmpeg.zip");
    fs.writeFileSync(archive, data);
    // Windows 上用系统自带的 bsdtar：CI 的 bash 里排在前面的 Git 版 GNU tar 会把「C:\…」当成远程主机。
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xf", archive, "-C", work, source.entry], { stdio: "inherit" });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(work, source.entry), exe);
    fs.chmodSync(exe, 0o755);
    fs.writeFileSync(stamp, source.sha256 + "\n");
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
  console.log(`  • ${target}：已保存到 ${path.relative(root, exe)}`);
}
