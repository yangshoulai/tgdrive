// 模拟 GitHub 同名附件冲突，不访问网络、证书或真实 Release。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { due, macJob, step } from "../scripts/mac-fallback.mjs";
import { namesFor, publishMac } from "../scripts/publish-mac.mjs";

const tag = "desktop-v1.2.3-beta.4", names = namesFor(tag);
test("只在同一发布的 macOS 作业等待满五分钟时打包", () => {
  const job = { head_sha: "abc", labels: ["macos-latest"], created_at: new Date(0).toISOString(), status: "queued" };
  const run = { id: 23, head_sha: "abc", head_branch: tag, event: "release", path: ".github/workflows/desktop.yml" };
  const result = macJob(tag, "abc", url => url.startsWith("actions/workflows/")
    ? { workflow_runs: [{ ...run, head_branch: "v2.4.0", id: 22 }, run] }
    : (assert.match(url, /runs\/23\/jobs/), { jobs: [{ ...job, labels: ["windows-latest"] }, job] }));
  assert.equal(result, job);
  assert.equal(due(job, 299999), false);
  assert.equal(due(job, 300000), true);
  for (const patch of [{ status: "in_progress" }, { status: "completed" }, { runner_id: 11 }, { runner_name: "mac" }])
    assert.equal(due({ ...job, ...patch }, 600000), false);
});

test("云端失败后重跑又在排队时仍会兜底，附件传齐才不再检查", () => {
  const job = { created_at: new Date(0).toISOString(), status: "queued" }, all = names.map(name => ({ name, state: "uploaded", size: 1 }));
  assert.equal(step({ ...job, status: "in_progress", runner_name: "mac" }, names, [], 600000), "later");
  assert.equal(step({ status: "completed" }, names, [], 600000), "later", "失败后留着，等重跑");
  assert.equal(step(job, names, [], 299999), "wait");
  assert.equal(step(job, names, [{ name: "latest.yml", state: "uploaded", size: 1 }], 300000), "build", "Windows 附件不影响");
  assert.equal(step(job, names, all.slice(0, 1), 300000), "done", "云端已经开始上传，不能混入");
  for (const status of ["queued", "in_progress", "completed"]) assert.equal(step({ ...job, status }, names, all, 600000), "done");
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tessera-upload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of names) writeFileSync(join(dir, name), name.endsWith(".yml") ? "version: 1.2.3-beta.4\n" : name);
  const assets = [];
  const upload = file => {
    const name = basename(file);
    assert.ok(!assets.some(a => a.name === name), "不应重复上传 " + name);
    const data = readFileSync(file);
    assets.push({ id: assets.length + 1, name, state: "uploaded", size: data.length, digest: "sha256:" + createHash("sha256").update(data).digest("hex") });
  };
  return { dir, assets, upload, read: () => ({ id: 42, assets }), wait: async () => {} };
}

test("首个附件被另一端抢先创建时停止写入，已完整的发布不再上传", async t => {
  const f = fixture(t);
  let attempts = 0;
  const conflict = { ...f, upload(file) {
    attempts++;
    assert.equal(basename(file), names[0]);
    f.upload(file);
    throw new Error("already_exists");
  }, wait() { for (const name of names.slice(1)) f.upload(join(f.dir, name)); } };
  await publishMac(tag, f.dir, conflict);
  await publishMac(tag, f.dir, conflict);
  assert.equal(attempts, 1);
});

test("同一批次断线后只补缺失附件，清单最后上传，其他构建不能混入", async t => {
  const f = fixture(t), other = fixture(t);
  await assert.rejects(publishMac(tag, f.dir, { ...f, upload(file) {
    if (f.assets.length === 3) throw new Error("断网");
    f.upload(file);
  } }), /未能确认附件/);
  await assert.rejects(publishMac(tag, other.dir, { ...f, upload: () => assert.fail("非原上传者") }), /另一端未传齐/);
  await publishMac(tag, f.dir, { ...f, upload(file) {
    f.upload(file);
    if (f.assets.length === 4) throw new Error("上传成功后连接中断");
  } });
  assert.deepEqual(f.assets.map(a => a.name), names);
  assert.equal(f.assets.at(-1).name, "latest-mac.yml");
});

test("首个附件上传成功后查询断线，原目录重试不会重传首个附件", async t => {
  const f = fixture(t);
  await assert.rejects(publishMac(tag, f.dir, { ...f, read() {
    if (f.assets.length) throw new Error("模拟回读超时");
    return f.read();
  } }), /模拟回读超时/);
  await publishMac(tag, f.dir, f);
  assert.deepEqual(f.assets.map(a => a.name), names);
});
