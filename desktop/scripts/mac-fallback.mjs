// 由发布机上的 LaunchAgent 调用。空闲时只检查本机标签，不持续请求 GitHub。
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { api, complete, namesFor, publishedRelease, publishMac, repo, tagPattern } from "./publish-mac.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));
const waitMs = 5 * 60_000, recheckMs = 2 * 60_000;
const log = (...args) => console.log(new Date().toISOString(), ...args);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

// 排队期间 started_at 可能已有值，不能用它判断是否分到机器。
export function due(job, now) {
  return job.status === "queued" && !job.runner_name && !job.runner_id && !job.steps?.length
    && now - Date.parse(job.created_at) >= waitMs;
}

/**
 * 这次检查该做什么：build 开始兜底，wait 下一轮再看，later 隔两分钟再看，done 不再检查。
 * 云端开始执行或失败不算结束：失败后重跑可能又排不到机器，附件传齐才算。
 */
export function step(job, names, assets, now) {
  if (complete(names, assets)) return "done";
  if (job.status !== "queued" || job.runner_name || job.runner_id) return "later";
  if (!due(job, now)) return "wait";
  return assets.some(a => names.includes(a.name)) ? "done" : "build";
}

export function macJob(tag, sha, request = api) {
  const { workflow_runs } = request(`actions/workflows/desktop.yml/runs?event=release&head_sha=${sha}&per_page=30`);
  const run = workflow_runs.find(r => r.event === "release" && r.head_branch === tag && r.head_sha === sha
    && r.path === ".github/workflows/desktop.yml");
  if (!run) return null;
  if (run.status === "completed") return { status: "completed" };
  const { jobs } = request(`actions/runs/${run.id}/jobs?filter=latest`);
  return jobs.find(job => job.labels.includes("macos-latest") && job.head_sha === sha);
}

function checkRemote(tag, sha, releaseId) {
  const release = publishedRelease(tag, releaseId);
  if (api("commits/" + tag).sha !== sha) throw new Error("远端标签与本机提交不一致");
  return release;
}

export function build(sha, work) {
  const archive = join(work, "source.tar");
  git("archive", "--output", archive, sha, "desktop", "web/package.json", "web/src/brand-mark.js",
    "web/src/desktop/accent.js", "web/src/desktop/styles/00-tokens.css", "web/src/desktop/styles/52-auth.css");
  execFileSync("tar", ["-xf", archive, "-C", work]);
  const cwd = join(work, "desktop");
  const run = (exe, ...args) => execFileSync(exe, args, { cwd, stdio: "inherit" });
  // 发布机可复用已由 fetch-ffmpeg 校验过的本机文件。脚本会重新核对来源版本。
  for (const arch of ["mac-arm64", "mac-x64"]) {
    const source = join("desktop/vendor/ffmpeg", arch);
    if (!existsSync(join(source, "source.sha256")) || !existsSync(join(source, "ffmpeg"))) continue;
    const target = join(cwd, "vendor/ffmpeg", arch);
    mkdirSync(target, { recursive: true });
    for (const file of ["source.sha256", "ffmpeg"]) copyFileSync(join(source, file), join(target, file));
  }
  run("npm", "ci", "--prefer-offline", "--no-audit", "--no-fund");
  run("npm", "run", "build");
  run("node", "scripts/fetch-ffmpeg.mjs");
  run("/bin/bash", join(scripts, "sign-mac.sh"));
}

async function checkTag(tag, sha, dir) {
  const stateFile = join(dir, sha + "-" + tag + ".json");
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  if (state.done || state.attempts >= 3 || state.next > Date.now()) return;
  const save = () => writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
  const finish = () => { state.done = true; save(); };
  // 只签署在本机提交过的发布代码，不自动拉取或执行远端新代码。
  const commits = git("reflog", "show", "--format=%H %gs", "--max-count=500", "HEAD").split("\n");
  if (!commits.some(line => line.startsWith(sha + " commit"))) return;
  const version = JSON.parse(git("show", sha + ":desktop/package.json")).version;
  if (tag !== "desktop-v" + version || !git("show", sha + ":.github/workflows/desktop.yml").includes("node scripts/publish-mac.mjs")) return finish();
  let release;
  if (!state.releaseId) {
    const job = macJob(tag, sha);
    if (!job) return;
    if (job.status === "queued" && !job.runner_name && !due(job, Date.now())) return;
    release = checkRemote(tag, sha);
    const next = step(job, namesFor(tag), release.assets, Date.now());
    if (next === "done") return finish();
    if (next === "later") { state.next = Date.now() + recheckMs; return save(); }
    if (next !== "build") return;
    // 准备期间可能已分到机器，再核对同一作业，不能误处理同提交的 Windows 或服务端任务。
    const latest = api("actions/jobs/" + job.id);
    if (latest.head_sha !== sha || !due(latest, Date.now())) return;
    state.releaseId = release.id;
    log(tag, "macOS 排队已满 5 分钟，开始本机兜底", job.html_url);
  }
  release ??= checkRemote(tag, sha, state.releaseId);
  const names = namesFor(tag);
  if (complete(names, release.assets)) return finish();
  if (!state.ready && release.assets.some(a => names.includes(a.name))) return finish();
  state.attempts = (state.attempts || 0) + 1;
  save();
  if (!state.ready) {
    const work = mkdtempSync(join(dir, "build-"));
    try {
      build(sha, work);
      state.ready = basename(work);
      save();
    } catch (error) {
      rmSync(work, { recursive: true, force: true });
      throw error;
    }
  }
  if (!/^build-[a-zA-Z0-9]{6}$/.test(state.ready)) throw new Error("无效的构建目录");
  const work = join(dir, state.ready);
  checkRemote(tag, sha, state.releaseId);
  await publishMac(tag, join(work, "desktop/release"), { read: () => publishedRelease(tag, state.releaseId) });
  log(tag, "已确认 macOS 附件全部上传");
  finish();
  rmSync(work, { recursive: true, force: true });
}

async function poll() {
  const dir = join(scripts, "state");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tags = git("for-each-ref", "--sort=-creatordate", "--format=%(refname:short) %(creatordate:unix) %(*objectname) %(objectname)", "refs/tags/desktop-v*");
  for (const line of tags.split("\n")) {
    const [tag, created, peeled, object] = line.split(" ");
    if (!tagPattern.test(tag) || Date.now() - Number(created) * 1000 > 86_400_000) continue;
    const sha = peeled || object;
    try { await checkTag(tag, sha, dir); }
    catch (error) { log(tag, "检查或构建失败", error.message.split("\n")[0]); process.exitCode = 1; }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  const ready = join(scripts, ".checked");
  if (process.argv[2] === "--check" || !existsSync(ready)) {
    const project = api("");
    if (!project.permissions?.push || project.full_name !== repo) throw new Error("GitHub CLI 缺少目标仓库写权限");
    log("发布机 GitHub 权限检查通过");
    if (process.argv[2] !== "--check") writeFileSync(ready, new Date().toISOString());
  }
  if (process.argv[2] !== "--check") await poll();
}
