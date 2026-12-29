// 本机已有的内容不再从服务器下载（docs/folder-sync-design.md §18）：同步、「始终保留」与下载到文件夹互相借用。
// 存储与同步都在真实的工作线程里运行。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { LocalStore } from "../dist/store.js";
import { SyncClient } from "../dist/sync/client.js";
import { SyncedFiles } from "../dist/synced-files.js";
import { DownloadQueue } from "../dist/transfer/downloads.js";
import { MockCloud } from "./support/sync-cloud.mjs";

const M = 1024 ** 2, dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
const until = async (check, label, ms = 20_000) => { for (const end = Date.now() + ms; !await check(); await new Promise(done => setTimeout(done, 20))) if (Date.now() > end) assert.fail("等待超时：" + label); };

/** 一台登录好的电脑：同一个云端，存储、同步与下载队列按 main.ts 的方式连起来。 */
async function machine(t, options = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-reuse-"))); dirs.push(dir);
  const root = path.join(dir, "files"), out = path.join(dir, "out"), cloud = new MockCloud(), reads = [], key = randomBytes(32).toString("base64url");
  fs.mkdirSync(root); fs.mkdirSync(out);
  const json = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const upstream = async (route, init = {}) => {
    const url = new URL(route, "http://x"), headers = new Headers(init.headers);
    if (url.pathname.endsWith("/cache/session")) return json({ namespace: "ns_reuse", key, bucket_id: 7 });
    if (url.pathname.endsWith("/auth/v1/me")) return json({ csrf_token: "c", bucket_id: 7 });
    if (url.pathname.endsWith("/upload-config")) return json({ read_concurrency: 8, cache_concurrency: 3 });
    if (url.pathname.endsWith("/cache/check")) return json({ valid: JSON.parse(init.body).etags });
    if (!url.pathname.endsWith("/user/v1/content")) return cloud.upstream(route, init);
    const item = cloud.objects.get(url.searchParams.get("path"));
    if (!item) return new Response(null, { status: 404 });
    const match = /bytes=(\d+)-(\d*)/.exec(headers.get("range") ?? ""), from = match ? Number(match[1]) : 0, to = match?.[2] ? Math.min(Number(match[2]), item.data.length - 1) : item.data.length - 1;
    reads.push({ path: url.searchParams.get("path"), from, to });
    return new Response(item.data.subarray(from, to + 1), { status: match ? 206 : 200, headers: { etag: `"${item.etag}"`, "content-type": "application/x-server", "content-length": String(to - from + 1), "content-range": `bytes ${from}-${to}/${item.data.length}` } });
  };
  const config = { autoSave: true, capGiB: 1, connections: 2, location: null, privateCopies: true };
  let vault = null, synced = null;
  const store = new LocalStore({ defaultRoot: path.join(dir, "store"), device: "dev_" + "x".repeat(22), vault: { load: async () => vault, save: async value => { vault = value; } }, upstream,
    config: () => config, save: value => Object.assign(config, value), changed() {}, original: async file => await synced?.copy(file) ?? null });
  await store.start(false); await store.verifiedAccount(7, () => true, true);
  const wrap = options.localCopy ?? (copy => copy);
  const sync = new SyncClient({ dir: path.join(dir, "state"), protectedPaths: [], home: path.join(dir, "home"), limits: { upload: 0, download: 0 }, upstream, changed: () => undefined, trash: async file => fs.rmSync(file),
    localCopy: async etag => wrap(await store.localCopy(etag)) });
  synced = new SyncedFiles({ bucket: 7, client: () => sync, folders: () => sync.views, upstream });
  const queue = new DownloadQueue({ db: path.join(dir, "transfers.sqlite"), upstream, settings: () => ({ connections: 2, limit: 0, filesAtOnce: 2 }),
    localCopy: async (etag, file) => await store.localCopy(etag) ?? await synced.copy({ key: file, etag }) });
  queue.start();
  t.after(async () => { queue.close(); await sync.close(); await store.close(); });
  const file = name => ({ path: name, etag: cloud.objects.get(name).etag, size: cloud.objects.get(name).data.length });
  return { root, out, cloud, reads, store, sync, synced, queue, file, upstream,
    add: () => sync.add({ local: root, remote: "work/", mode: "two-way" }),
    settled: label => until(() => sync.views[0]?.status === "synced", label),
    kept: async name => { await store.keep([file(name)]); await until(async () => { const state = (await store.states([file(name)]))[name]; return state.state === "pinned" && state.progress === undefined; }, "保留 " + name); },
    /** 从本机存储读出整份。 */
    stored: async name => { const url = new URL("https://tessera.localhost/api/user/v1/content?path=" + encodeURIComponent(name)); return store.handle(new Request(url), url, () => upstream(url.pathname + url.search)); } };
}

test("本机存储里已有的文件，同步时直接写出，不下载；没有的照常下载", async t => {
  const a = await machine(t), data = randomBytes(3 * M + 77), small = randomBytes(900), other = randomBytes(M + 5);
  a.cloud.put("work/片.mp4", data); a.cloud.put("work/小.txt", small); a.cloud.put("work/新.bin", other); a.cloud.put("work/空.txt", "");
  await a.kept("work/片.mp4"); await a.kept("work/小.txt");
  a.reads.length = 0;
  await a.add(); await a.settled("同步");
  assert.ok(data.equals(fs.readFileSync(path.join(a.root, "片.mp4")))); assert.ok(small.equals(fs.readFileSync(path.join(a.root, "小.txt"))));
  assert.ok(other.equals(fs.readFileSync(path.join(a.root, "新.bin")))); assert.equal(fs.statSync(path.join(a.root, "空.txt")).size, 0);
  assert.deepEqual([...new Set(a.reads.map(item => item.path))].sort(), ["work/新.bin", "work/空.txt"]);
  // 云端换了版本：旧副本不能用。
  const next = randomBytes(2 * M); a.cloud.overwrite("work/片.mp4", next); a.reads.length = 0; a.sync.wake(true);
  await until(() => fs.readFileSync(path.join(a.root, "片.mp4")).equals(next), "新版本"); assert.ok(a.reads.some(item => item.path === "work/片.mp4"));
});

test("副本读到一半失效时接着下载剩下的；内容不对时整份重新下载；云端没有指纹时不用副本", async t => {
  const data = randomBytes(3 * M + 9);
  const cases = {
    half: [copy => copy && { ...copy, read: index => index < 2 ? copy.read(index) : Promise.resolve(null) }, reads => reads.length === 1 && reads[0].from === 2 * M],
    wrong: [copy => copy && { ...copy, read: async index => { const bytes = await copy.read(index); bytes[0] ^= 1; return bytes; } }, reads => reads.length === 1 && reads[0].from === 0],
    size: [copy => copy && { ...copy, size: copy.size - 1 }, reads => reads.length === 1 && reads[0].from === 0],
    error: [() => { throw new Error("存储已关闭"); }, reads => reads.length === 1 && reads[0].from === 0],
    bare: [copy => copy, reads => reads.length === 1 && reads[0].from === 0],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [localCopy, expected]]) => {
    const a = await machine(t, { localCopy });
    a.cloud.hideFingerprints = name === "bare"; a.cloud.put("work/a.bin", data); await a.kept("work/a.bin"); a.reads.length = 0;
    await a.add(); await a.settled(name);
    assert.ok(data.equals(fs.readFileSync(path.join(a.root, "a.bin"))), name); assert.ok(expected(a.reads), name + JSON.stringify(a.reads));
  }));
});

test("已同步的文件点「始终保留」和下载到别处，都用同步文件夹里的原件", async t => {
  const a = await machine(t), data = randomBytes(9 * M + 31), text = randomBytes(700);
  fs.writeFileSync(path.join(a.root, "课.mp4"), data); fs.writeFileSync(path.join(a.root, "记.txt"), text);
  await a.add(); await a.settled("上传");
  const [job] = a.queue.add([{ ...a.file("work/课.mp4") }], a.out);
  await until(() => a.queue.list().find(item => item.id === job)?.status === "done", "下载到文件夹");
  assert.ok(data.equals(fs.readFileSync(path.join(a.out, "课.mp4"))));
  await a.kept("work/课.mp4"); await a.kept("work/记.txt");
  assert.deepEqual(a.reads, []);
  // 是独立的一份：不再同步、删掉原件之后仍能打开，类型按文件名给出。
  await a.sync.remove(a.sync.views[0].id); fs.rmSync(path.join(a.root, "课.mp4"));
  const hit = await a.stored("work/课.mp4");
  assert.equal(hit.headers.get("x-tessera-local"), "hit"); assert.equal(hit.headers.get("content-type"), "video/mp4"); assert.ok(data.equals(Buffer.from(await hit.arrayBuffer())));
});

test("本机改过、还没同步的文件不当作原件；复制到一半变化时，剩下的从服务器取", async t => {
  const a = await machine(t), data = randomBytes(12 * M), file = path.join(a.root, "a.bin");
  fs.writeFileSync(file, data); await a.add(); await a.settled("上传");
  await a.sync.pause(a.sync.views[0].id, true);
  const real = a.synced.copy.bind(a.synced); let served = 0;
  a.synced.copy = async wanted => { const copy = await real(wanted); return copy && { ...copy, read: async index => { if (index === 3) fs.writeFileSync(file, randomBytes(data.length)); const bytes = await copy.read(index); if (bytes) served++; return bytes; } }; };
  await a.kept("work/a.bin");
  assert.equal(served, 3); assert.equal(Math.min(...a.reads.map(item => item.from)), 3 * M);
  assert.equal(a.reads.reduce((sum, item) => sum + item.to - item.from + 1, 0), data.length - 3 * M);
  const hit = await a.stored("work/a.bin"); assert.ok(data.equals(Buffer.from(await hit.arrayBuffer())), "保存的仍是云端这一版");
  assert.equal(await real({ key: "work/a.bin", etag: a.file("work/a.bin").etag }), null);
});
