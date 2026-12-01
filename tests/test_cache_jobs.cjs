// 自动转手动时两份异步任务列表合并为一条；迟到回复不能让停止记录重新出现。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname, "..");
const { buildSync } = require(path.join(root, "web/node_modules/esbuild"));
const bundle = buildSync({ stdin: { contents: 'export { indexCacheJobs, isCompleteManualCache, mergeCacheJobs, reconcileRestoredJobs } from "./web/src/user/cache";', resolveDir: root },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", nodePaths: [path.join(root, "web/node_modules")] });
const loaded = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(loaded, loaded.exports, require);
const { indexCacheJobs, isCompleteManualCache, mergeCacheJobs, reconcileRestoredJobs } = loaded.exports;
const job = (id, origin, status, addedAt, key = "movie.mp4", etag = "version-1") => ({
  id, origin, status, addedAt, file: { key, etag, size: 1000, content_type: "video/mp4" }, bytes: 300, size: 1000, error: "", waiting: false,
});

test("自动转手动只显示一条任务，排队、处理与完成后的迟到结果均不重复", () => {
  const automatic = job("auto-1", "auto", "canceled", 100);
  for (const status of ["queued", "active", "paused", "error", "done"]) {
    const manual = job("manual-1", "manual", status, 200);
    assert.deepEqual(mergeCacheJobs([manual], [automatic]).map(job => job.id), ["manual-1"]);
    assert.equal(manual.bytes, 300);
  }
  assert.deepEqual(mergeCacheJobs([job("manual-1", "manual", "active", 100)], [job("late", "auto", "active", 200)]).map(job => job.id), ["manual-1"]);
});

test("保留其他版本、其他层和结束后新开始的自动读取，不修改输入列表", () => {
  const manual = job("manual-1", "manual", "done", 200);
  const automatic = [job("private", "auto", "active", 300, ".tgdrive/private/movie.mp4"),
    job("different", "auto", "canceled", 100, "movie.mp4", "version-2"), job("later", "auto", "active", 400)];
  assert.deepEqual(mergeCacheJobs([manual], automatic).map(job => job.id), ["different", "manual-1", "private", "later"]);
  assert.deepEqual(automatic.map(job => job.id), ["private", "different", "later"]);
});

test("文件徽标按版本、普通与私密层定位，保留运行项和历史状态的优先级", () => {
  const done = job("done", "manual", "done", 100);
  const recentFailure = job("recent-failure", "auto", "error", 600);
  const automatic = job("auto-active", "auto", "active", 200);
  const manual = job("manual-queued", "manual", "queued", 300);
  const isolated = job("private-active", "manual", "active", 400, ".tgdrive/private/movie.mp4");
  const otherVersion = job("other-version", "auto", "active", 500, "movie.mp4", "version-2");
  const selected = list => indexCacheJobs(list).get("n:version-1");
  assert.equal(selected([done, recentFailure]), done);
  assert.equal(selected([done, automatic, recentFailure]), automatic);
  assert.equal(selected([done, automatic, manual, recentFailure]), manual);
  assert.equal(selected([job("older-failure", "manual", "error", 20), recentFailure]), recentFailure);
  const byVersion = indexCacheJobs([done, automatic, manual, isolated, otherVersion, recentFailure]);
  assert.equal(byVersion.get("p:version-1"), isolated);
  assert.equal(byVersion.get("n:version-2"), otherVersion);
});

test("恢复 18,000 项旧队列时，本机已完成的 3,000 项不计入进行中", () => {
  const jobs = Array.from({ length: 18_000 }, (_, i) => job(String(i), "manual", "queued", i, `相册/${i}.jpg`, String(i)));
  jobs[0] = { ...jobs[0], status: "active", error: "旧错误", waiting: true, retrying: 2 };
  const complete = { bytes: 1000, size: 1000, complete: true, manual: true };
  const index = new Map(jobs.slice(0, 3000).map(item => [`n:${item.file.etag}`, complete]));
  index.set("n:3000", { bytes: 240, size: 1000, complete: false, manual: true });
  index.set("n:3001", { ...complete, manual: false });
  index.set("p:3002", complete);
  index.set("n:3003", { ...complete, bytes: 2000, size: 2000 });
  const restored = reconcileRestoredJobs(jobs, index);
  assert.equal(restored.filter(item => item.status === "done").length, 3000);
  assert.equal(restored.filter(item => item.status === "queued" || item.status === "active").length, 15_000);
  assert.equal(restored[0].status, "done");
  assert.equal(restored[0].bytes, 1000);
  assert.equal(restored[0].waiting, false);
  assert.equal(restored[0].error, "");
  assert.equal(restored[0].retrying, undefined);
  assert.equal(jobs[0].status, "active");
  assert.equal(restored[3000].status, "queued");
  assert.equal(restored[3000].bytes, 240);
  assert.deepEqual(restored.slice(3001, 3004).map(item => item.status), ["queued", "queued", "queued"]);
});

test("恢复仅修正进行中的任务，完整手动缓存可包含零字节文件", () => {
  const jobs = ["done", "paused", "error", "canceled"].map(status => job(status, "manual", status, 0));
  const index = new Map([["n:version-1", { bytes: 1000, size: 1000, complete: true, manual: true }]]);
  assert.deepEqual(reconcileRestoredJobs(jobs, index), jobs);

  const empty = { ...jobs[0].file, size: 0 };
  const cachedEmpty = { bytes: 0, size: 0, complete: true, manual: true };
  assert.equal(isCompleteManualCache(empty, cachedEmpty), true);
  assert.equal(isCompleteManualCache(empty, { ...cachedEmpty, complete: false }), false);
  assert.equal(isCompleteManualCache(empty, { ...cachedEmpty, manual: false }), false);
  assert.equal(isCompleteManualCache(empty, index.get("n:version-1")), false);
  assert.equal(isCompleteManualCache(empty), false);
});
