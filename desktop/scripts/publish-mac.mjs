// 云端和发布机共用。始终先上传同一个小文件，GitHub 对同名附件的唯一性约束决定谁能继续。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const repo = "yangshoulai/tgdrive";
export const tagPattern = /^desktop-v(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/;
export const api = route => JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", `repos/${repo}${route ? "/" + route : ""}`],
  { encoding: "utf8", timeout: 45_000, maxBuffer: 8 * 1024 * 1024 }));

export function namesFor(tag) {
  const version = tagPattern.exec(tag)?.[1];
  if (!version) throw new Error("桌面版本标签不正确");
  const files = ["arm64", "x64"].flatMap(arch => ["zip", "dmg"].map(ext => `Tessera-${version}-mac-${arch}.${ext}`));
  return [...files.map(name => name + ".blockmap"), ...files, "latest-mac.yml"];
}

export function publishedRelease(tag, id) {
  const release = api("releases/tags/" + tag);
  if (release.draft || release.tag_name !== tag || (id && id !== release.id)) throw new Error("发布已变化，停止上传");
  return release;
}

export function complete(names, assets) {
  return names.every(name => assets.some(a => a.name === name && a.state === "uploaded" && a.size > 0));
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return "sha256:" + hash.digest("hex");
}

export async function publishMac(tag, dir, {
  read = publishedRelease,
  upload = file => execFileSync("gh", ["release", "upload", tag, file, "--repo", "github.com/" + repo],
    { stdio: "inherit", timeout: 600_000 }),
  wait = delay,
} = {}) {
  const names = namesFor(tag);
  const release = read(tag);
  if (complete(names, release.assets)) return console.log("macOS 附件已齐全，跳过上传");
  const files = names.map(name => join(dir, name));
  for (const file of files) {
    const stat = statSync(file);
    if (!stat.isFile() || !stat.size) throw new Error("缺少发布文件 " + basename(file));
  }
  const manifest = readFileSync(files.at(-1), "utf8");
  if (!manifest.split(/\r?\n/).includes("version: " + tag.slice(9))) throw new Error("自动更新清单版本不一致");
  const snapshot = () => read(tag, release.id).assets.filter(asset => names.includes(asset.name));
  const receipt = join(dir, ".mac-upload-owner");
  let assets = snapshot();
  let owner = assets.length > 0 && existsSync(receipt) && readFileSync(receipt, "utf8") === String(release.id);
  if (!assets.length) {
    try {
      upload(files[0]);
      owner = true;
    } catch (error) {
      // 可能在读取 Release 后被另一端抢先上传。没有同名文件时保留原始网络或权限错误。
      if (!snapshot().some(a => a.name === names[0])) throw error;
    }
    // 上传成功就记下本次发布编号，不让后续 API 断线导致原上传者无法续传。
    if (owner) writeFileSync(receipt, String(release.id), { mode: 0o600 });
    assets = snapshot();
  }
  if (!owner) {
    console.log("已有 macOS 附件，等待另一端上传，当前构建不会覆盖或补入不同版本的文件");
    for (let n = 0; n < 60 && !complete(names, assets); n++) {
      await wait(15_000);
      assets = snapshot();
    }
    if (!complete(names, assets)) throw new Error("另一端未传齐，请用原构建目录续传");
    return;
  }

  for (const file of files) {
    const name = basename(file), expected = await digest(file);
    // 只允许原上传者续传。断线后先回读，避免已成功的文件再上传一次。
    for (let attempt = 0; ; attempt++) {
      const existing = snapshot().find(a => a.name === name);
      if (existing) {
        if (existing.state !== "uploaded" || existing.digest !== expected) throw new Error("已上传的附件与本次构建不一致：" + name);
        break;
      }
      if (file === files[0] || attempt === 3) throw new Error("未能确认附件 " + name);
      console.log("上传", name);
      try { upload(file); }
      catch { console.warn("上传中断，将重新核对", name); await wait(5000); }
    }
  }
  if (!complete(names, snapshot())) throw new Error("macOS 附件未传齐");
  console.log("macOS 安装包、差量文件与更新清单已核验");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publishMac(process.argv[2], resolve(process.argv[3] || "release"));
}
