// 使用合成摘要核对完整历史的分页与权限，不打开账号数据库。
import assert from "node:assert/strict";
import { test } from "node:test";
import { privateDownload } from "../dist/transfer/browser-download.js";
import { historyPage } from "../dist/transfer/history.js";

const query = { upload: false, page: 1, size: 100, group: "all", type: "", query: "", sort: null, unlocked: false };
test("传输按完整历史计数与筛选，末页收缩，终止的浏览器下载不参与重试", () => {
  const tasks = Array.from({ length: 501 }, (_, i) => ({
    id: String(i), kind: "file", path: "照片/", name: i + ".jpg", created_at: i, status: i < 2 ? "failed" : "done", browser: i === 1,
  }));
  const result = historyPage(tasks, { ...query, page: 6 });
  assert.equal(result.total, 501);
  assert.equal(result.rows.length, 1);
  assert.equal(result.retryable, 1);
  assert.equal(historyPage(tasks.slice(1), { ...query, page: 6 }).page, 5);
  const found = historyPage(tasks, { ...query, query: "照片", type: "image", group: "attention" });
  assert.deepEqual(found.rows.map(v => v.id), ["1", "0"]);
});

test("锁定时，私密上传的文件名、所在目录和错误不参与搜索", () => {
  const task = { id: "private", private: true, destination: ".tgdrive/private/secret/", name: "private.jpg", files: 1, status: "failed", error: "example" };
  const options = { ...query, upload: true };
  for (const term of ["secret", "private.jpg", "example"]) {
    assert.equal(historyPage([task], { ...options, query: term }).total, 0);
    assert.equal(historyPage([task], { ...options, query: term, unlocked: true }).total, 1);
  }
  const result = historyPage([task], options);
  assert.equal(result.rows[0].name, "私密上传任务");
  assert.equal(result.rows[0].error, null);
  assert.equal(result.retryable, 0);
});

test("系统下载跨跳转仍识别私密来源，普通文件名不影响判断", () => {
  const check = path => privateDownload({ getURLChain: () => ["https://tessera.localhost" + path, "https://example.test/content"] });
  assert.equal(check("/api/user/v1/private/content?download=1"), true);
  assert.equal(check("/api/user/v1/content?path=.tgdrive%2Fprivate%2Fdemo.txt"), true);
  assert.equal(check("/api/user/v1/content?path=folder%2Fprivate%2Fdemo.txt"), false);
});
