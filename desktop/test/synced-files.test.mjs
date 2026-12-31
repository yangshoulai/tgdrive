// 预览直接读取同步文件夹里的原件（docs/folder-sync-design.md §16）。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { SyncedFiles } from "../dist/synced-files.js";
import { performanceSnapshot, recordRead, resetPerformance } from "../dist/performance.js";
import { SyncHost } from "../dist/sync/host.js";
import { MockCloud } from "./support/sync-cloud.mjs";

const M = 1024 ** 2, dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
const temp = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-preview-"))); dirs.push(dir); return dir; };
const until = async (check, label, ms = 15_000) => { for (const end = Date.now() + ms; !await check(); await new Promise(done => setTimeout(done, 20))) if (Date.now() > end) assert.fail("等待超时：" + label); };
const url = (key, etag, size, extra = {}) => new URL("https://tessera.localhost/api/user/v1/content?" + new URLSearchParams({ path: key, v: etag, size: String(size), bucket_id: "7", ...extra }));
const get = (files, at, headers = {}, init = {}) => files.handle(new Request(at, { headers, ...init }), at);
const bytes = async response => Buffer.from(await response.arrayBuffer());

async function machine(t, options = {}) {
  const dir = temp(), root = path.join(dir, "files"), cloud = new MockCloud(), asked = [];
  fs.mkdirSync(path.join(root, "课程"), { recursive: true });
  const data = randomBytes(3 * M + 77); fs.writeFileSync(path.join(root, "课程", "第一课.mp4"), data); fs.writeFileSync(path.join(root, "页.html"), "<b>一</b>");
  let quiet = 0;
  const host = new SyncHost({ dir: path.join(dir, "state"), upstream: cloud.upstream, protectedPaths: [], home: path.join(dir, "home"), poll: 60_000, trash: async () => undefined, watch: { delay: 30, maxDelay: 200 }, engine: { quiet: () => quiet } });
  t.after(() => host.close());
  const id = await host.add({ local: root, remote: "work/", mode: "two-way" });
  await until(() => host.list()[0].status === "synced", "首次同步");
  const state = { client: { locate: files => { asked.push(files.length); return host.locate(files); } }, requests: [] };
  const files = new SyncedFiles({ bucket: 7, client: () => state.client, folders: () => host.list(), wait: 5000, upstream: async (route, init) => {
    state.requests.push(init.headers);
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.range), item = state.cloud ?? { etag: cloud.objects.get("work/课程/第一课.mp4").etag, data };
    return new Response(item.data.subarray(+from, +to + 1), { status: 206, headers: { etag: `"${item.etag}"` } });
  }, ...options });
  return { root, data, cloud, host, id, files, state, asked, etag: cloud.objects.get("work/课程/第一课.mp4").etag, freeze: () => { quiet = 60_000; } };
}
const KEY = "work/课程/第一课.mp4";

test("整份、区间与末尾都与原件一致，连续拖动只问一次同步，不联网", async t => {
  const a = await machine(t), size = a.data.length, at = url(KEY, a.etag, size, { preview: "1" });
  const whole = await get(a.files, at);
  assert.equal(whole.status, 200); assert.equal(whole.headers.get("content-type"), "video/mp4"); assert.equal(whole.headers.get("etag"), `"${a.etag}"`);
  assert.equal(whole.headers.get("x-tessera-local"), "synced"); assert.ok(a.data.equals(await bytes(whole)));
  for (const [range, from, to] of [["bytes=0-", 0, size - 1], ["bytes=5-9", 5, 9], [`bytes=${M - 3}-${M + 4}`, M - 3, M + 4], ["bytes=-50", size - 50, size - 1], [`bytes=${size - 1}-${size + 99}`, size - 1, size - 1]]) {
    const part = await get(a.files, at, { range });
    assert.equal(part.status, 206); assert.equal(part.headers.get("content-range"), `bytes ${from}-${to}/${size}`); assert.equal(part.headers.get("content-length"), String(to - from + 1));
    assert.ok(a.data.subarray(from, to + 1).equals(await bytes(part)), range);
  }
  assert.deepEqual([a.asked.length, a.state.requests.length], [1, 0]);
  // 响应里没有本机路径；网页不给可执行的类型。
  assert.ok(![...whole.headers].flat().join("\n").includes(a.root));
  const page = a.cloud.objects.get("work/页.html"), html = await get(a.files, url("work/页.html", page.etag, page.data.length));
  assert.equal(html.headers.get("content-type"), "application/octet-stream"); await html.body.cancel();
});

test("版本、账号、位置对不上，或是下载、多区间、没写版本的请求，都交给原来的途径", async t => {
  const a = await machine(t), size = a.data.length, ok = url(KEY, a.etag, size);
  const bad = [url(KEY, "旧版本", size), url(KEY, a.etag, size - 1), url(KEY, a.etag, size, { bucket_id: "8" }), url("别处/第一课.mp4", a.etag, size), url(KEY, a.etag, size, { download: "1" }),
    url("work/../课程/第一课.mp4", a.etag, size), url(".tgdrive/private/a", a.etag, size)];
  for (const name of ["v", "size", "bucket_id"]) { const at = new URL(ok); at.searchParams.delete(name); bad.push(at); }
  for (const at of bad) assert.equal(await get(a.files, at), null, decodeURIComponent(at.search));
  for (const headers of [{ range: "bytes=0-1,5-6" }, { range: `bytes=${size}-` }, { range: "bytes=9-2" }, { "if-range": '"other"' }]) assert.equal(await get(a.files, ok, headers), null, JSON.stringify(headers));
  assert.equal(await get(a.files, ok, {}, { method: "HEAD" }), null);
  await a.host.pause(a.id, true); assert.equal((await get(a.files, ok, { range: "bytes=0-9" })).status, 206, "暂停的文件夹仍可读");
  await a.host.remove(a.id); assert.equal(await get(a.files, ok), null, "不再同步后，记住的位置也不能用");
  a.state.client = null; assert.equal(await get(a.files, ok), null);
});

test("改过还没上传的文件不直接读；读到一半被改时从云端接着取同一版本", async t => {
  const a = await machine(t), size = a.data.length, at = url(KEY, a.etag, size), file = path.join(a.root, "课程", "第一课.mp4");
  a.freeze();
  const response = await get(a.files, at), reader = response.body.getReader(), parts = [Buffer.from((await reader.read()).value)];
  await new Promise(done => setTimeout(done, 50)); // 流会先备好下一块
  fs.writeFileSync(file, randomBytes(size));
  for (let part; !(part = await reader.read()).done;) parts.push(Buffer.from(part.value));
  assert.ok(a.data.equals(Buffer.concat(parts)), "前后拼起来仍是同一版本");
  assert.equal(a.state.requests.length, 1); assert.equal(a.state.requests[0]["if-range"], `"${a.etag}"`);
  assert.equal(await get(a.files, at), null, "本机的新内容还不是云端的这一版");
});

test("云端同时换了版本时中断，不拼接两个版本；同步线程没有回应时不耽误预览", async t => {
  const a = await machine(t), size = a.data.length, at = url(KEY, a.etag, size);
  a.freeze();
  const response = await get(a.files, at), reader = response.body.getReader(); await reader.read();
  await new Promise(done => setTimeout(done, 50));
  fs.writeFileSync(path.join(a.root, "课程", "第一课.mp4"), randomBytes(size)); a.state.cloud = { etag: "新版本", data: randomBytes(size) };
  await assert.rejects(async () => { while (!(await reader.read()).done); });
  const slow = new SyncedFiles({ bucket: 7, client: () => ({ locate: () => new Promise(() => undefined) }), folders: () => [{ remote: "work/" }], upstream: async () => { throw new Error(); }, wait: 30 });
  const started = Date.now(); assert.equal(await get(slow, at), null); assert.ok(Date.now() - started < 2000);
  assert.deepEqual(await slow.locate([{ key: KEY, etag: "x" }, { key: "别处", etag: "x" }]), [null, null]);
  assert.equal((await a.files.locate([{ key: "work/页.html", etag: a.cloud.objects.get("work/页.html").etag }])).filter(Boolean).length, 1, "不带大小也能按版本查");
});

test("性能统计分开记录同步原件与联网原因，不记录是哪个文件", async t => {
  const a = await machine(t), size = a.data.length, route = "/api/user/v1/content";
  const slow = new SyncedFiles({ bucket: 7, client: () => ({ locate: () => new Promise(() => undefined) }), folders: () => [{ remote: "work/" }], upstream: async () => { throw new Error(); }, wait: 30 });
  resetPerformance(); t.after(resetPerformance);
  // 与网关相同：同一个 Request 先问同步文件夹，没有接住时联网。
  const read = async (files, at) => { const request = new Request(at), response = await files.handle(request, at); await response?.body.cancel(); recordRead(route, response ?? new Response("x"), 5, request); };
  await read(a.files, url(KEY, a.etag, size)); await read(a.files, url(KEY, "旧版本", size)); await read(slow, url(KEY, a.etag, size));
  const plain = url(KEY, a.etag, size); plain.searchParams.delete("v"); await read(a.files, plain);
  await read(a.files, url("别处/一.mp4", a.etag, size));
  recordRead(route, new Response("x", { headers: { "x-tessera-local": "partial" } }), 5);
  recordRead(route, null, 5); recordRead("/api/user/v1/thumbnail", new Response("x", { headers: { "x-tessera-local": "hit" } }), 1);
  const value = performanceSnapshot();
  assert.deepEqual(value.sources.content, { synced: 1, copy: 0, partial: 1, remote: 4, offline: 0, failed: 1 });
  assert.deepEqual(value.sources.cover, { synced: 0, copy: 1, partial: 0, remote: 0, offline: 0, failed: 0 });
  assert.deepEqual(value.misses, { busy: 1, unmatched: 1, unversioned: 1, absent: 0, outdated: 0, incomplete: 1, direct: 1 });
  assert.deepEqual(value.reads, { hit: 2, partial: 1, remote: 4, offline: 0, failed: 1 }, "旧版界面仍看到合计");
  assert.ok(!JSON.stringify(value).includes("课程"));
});
