// 打包后签名（docs/desktop-client-design.md §8「自动更新」）。electron-builder 的 mac.identity 为 null，不自己签名。
//
// 发布版用一张固定的自签名证书签名（TESSERA_MAC_SIGN_IDENTITY＝证书的 SHA-1 指纹，可选 TESSERA_MAC_SIGN_KEYCHAIN）：
// 签名要求是「标识符＋证书」，每个版本都一样，所以 Squirrel.Mac 接受新版本，钥匙串里的 Tessera Safe Storage 也不会在更新后弹窗。
// 用证书签名时写入 Contents/Resources/self-update，应用据此判断能否自动更新。没有证书时做临时签名（本地构建）。
// 证书由 scripts/make-signing-cert.sh 生成，必须长期保存：换证书后旧版本不能自动更新到新版本。
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const identity = (process.env.TESSERA_MAC_SIGN_IDENTITY || "").trim();
  const keychain = (process.env.TESSERA_MAC_SIGN_KEYCHAIN || "").trim();
  const marker = path.join(app, "Contents", "Resources", "self-update");
  if (identity) {
    if (!/^[0-9A-Fa-f]{40}$/.test(identity)) throw new Error("TESSERA_MAC_SIGN_IDENTITY 应为证书的 40 位 SHA-1 指纹");
    fs.writeFileSync(marker, "signed with the Tessera release certificate\n");
  } else if (fs.existsSync(marker)) fs.unlinkSync(marker);
  const args = ["--force", "--deep", "--sign", identity || "-", "--timestamp=none"];
  if (identity && keychain) args.push("--keychain", keychain);
  // 附带的 FFmpeg（Resources/ffmpeg/ffmpeg）是单独的可执行文件，--deep 不会签它，先单独签名。
  const ffmpeg = path.join(app, "Contents", "Resources", "ffmpeg", "ffmpeg");
  if (fs.existsSync(ffmpeg)) execFileSync("codesign", [...args, ffmpeg], { stdio: "inherit" });
  // 智能索引的 OCR 与语音识别小程序（Resources/ocr/）同样要单独签名，语音权限按签名身份记录。
  for (const name of ["tessera-ocr", "tessera-speech"]) {
    const helper = path.join(app, "Contents", "Resources", "ocr", name);
    if (fs.existsSync(helper)) execFileSync("codesign", [...args, helper], { stdio: "inherit" });
  }
  else console.warn("  • 警告：安装包里没有 FFmpeg，本机下载任务不能封装 M3U8（先运行 node scripts/fetch-ffmpeg.mjs）");
  execFileSync("codesign", [...args, app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  const requirement = execFileSync("codesign", ["-d", "-r-", app], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  console.log(`  • 已签名（${identity ? "发布证书，可自动更新" : "临时签名，不能自动更新"}）${requirement.trim().split("\n").pop()}`);
};
