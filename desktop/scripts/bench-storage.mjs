// 构建后执行 node scripts/bench-storage.mjs。可传另一版 dist 目录做对照。
// 只在新建的临时目录里写入合成索引，既不访问用户配置也不连接服务器。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StoreIndex } from "../dist/engine/index-db.js";
import { TierKeys } from "../dist/engine/crypto.js";

const dist = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL("../dist/", import.meta.url));
const { LocalStore } = await import(pathToFileURL(path.join(dist, "store.js")).href);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tessera-storage-bench-"));
const namespace = "test-local", key = randomBytes(32), keys = new TierKeys(key);
const store = new LocalStore({
  defaultRoot: root, device: "benchmark-instance-00000000",
  config: () => ({ location: null, autoSave: true, privateCopies: false, capGiB: 200, connections: 4 }),
  vault: { load: async () => JSON.stringify({ namespace, key: key.toString("base64url"), bucket: 1 }), save: async () => {} },
  // 请求保持等待，只测索引、队列和跨线程调用，不计入实际传输时间。
  upstream: async () => new Promise(() => {}), changed() {},
});
const item = i => ({
  path: "测试-" + (i % 318) + "/图片-" + i + ".jpg",
  etag: createHash("sha256").update(String(i)).digest("hex"), size: 940000,
});
const stats = [];
async function measure(name, run) {
  await sleep(20);
  const started = performance.now();
  let last = started, gap = 0;
  const tick = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; };
  const timer = setInterval(tick, 5);
  try {
    const count = await run();
    tick();
    stats.push({ name, count, ms: Math.round(last - started), maxGapMs: Math.round(gap) });
  } finally { clearInterval(timer); }
}

try {
  const dir = path.join(root, namespace);
  await fs.mkdir(dir);
  const index = new StoreIndex(path.join(dir, "index.sqlite"));
  try {
    index.setMeta("fingerprint", keys.fingerprint);
    index.batch(() => {
      for (let i = 0; i < 22622; i++) {
        const { path: name, etag, size } = item(i);
        const folder = name.slice(0, name.indexOf("/") + 1), rule = keys.pathHash(folder);
        const id = keys.entryId(etag);
        if (i < 318) index.addRule(rule, "folder", keys.seal(folder), i);
        index.createEntry(id, size, 1, keys.seal(JSON.stringify({ etag, type: "image/jpeg" })), i);
        index.setPath(keys.pathHash(name), keys.seal(name), keys.seal(etag), id, i);
        if (i < 22540) index.setState(id, "pinned", rule);
        if (i >= 19) index.markBlock(id, 0, size);
      }
    });
  } finally { index.close(); }
  await store.start(false);
  assert.equal((await store.usage()).pinnedEntries, 22540);
  const page = async () => {
    if (!store.page) return (await store.entries()).length;
    const result = await store.page({ page: 1, size: 100, filter: "all", type: "", query: "", sort: null, includePrivate: false });
    assert.equal(result.total, 22622);
    return result.items.length;
  };
  await measure("打开清单", page);
  for (let i = 0; i < 3; i++) await measure("刷新清单", page);
  const newItems = Array.from({ length: 5000 }, (_, i) => item(i + 30000));
  for (const name of ["批量保留", "重复保留"]) {
    await measure(name, async () => {
      await store.keep(newItems);
      const count = (await store.usage()).pinnedEntries;
      assert.equal(count, 27540);
      return count;
    });
  }
  await measure("取消保留", async () => {
    await store.release(newItems.map(value => value.path));
    const count = (await store.usage()).pinnedEntries;
    assert.equal(count, 22540);
    return count;
  });
  console.log(JSON.stringify({ node: process.version, sqlite: process.versions.sqlite, stats }, null, 2));
} finally {
  await store.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
