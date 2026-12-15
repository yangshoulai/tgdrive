import assert from "node:assert/strict";
import { test } from "node:test";
import { PrivateManifest } from "../dist/engine/private-sync.js";
import { resourceUsage } from "../dist/resource-usage.js";

const folder = ".tgdrive/private/a/";
const rule = { path: folder, kind: "folder", hash: "hash" };
const file = suffix => ({ key: folder + suffix, etag: suffix, size: 8 });
const first = { revision: "a".repeat(64), count: 1, objects: [file("a")], next_cursor: folder + "a" };
const last = { revision: "b".repeat(64), count: 1, objects: [file("b")], next_cursor: null };

test("同步只返回发生变化的页，保留未变页的版本，撤销规则后重新拉取", async () => {
  const cache = new PrivateManifest();
  const finished = [], reused = [];
  let modified = false;
  const run = () => cache.sync([rule], {
    current: () => true,
    read: async ([request]) => {
      const page = !request.cursor ? first : modified ? { ...last, revision: "c".repeat(64), objects: [file("c")] } : last;
      return { pages: [page.revision === request.revision ? { ...page, objects: undefined } : page] };
    },
    apply: async (_, files, old) => reused.push(old),
    finish: async (_, pages) => finished.push(pages.flatMap(p => p.files.map(f => f.etag))),
  });
  assert.deepEqual(await run(), { pages: 2, reused: 0, received: 2 });
  assert.deepEqual(await run(), { pages: 2, reused: 2, received: 0 });
  modified = true;
  assert.deepEqual(await run(), { pages: 2, reused: 1, received: 1 });
  assert.deepEqual(finished, [["a", "b"], ["a", "c"]]);
  assert.deepEqual(reused, [false, false, true, true, true, false]);
  cache.forget(rule.hash);
  assert.equal((await run()).received, 2);
});

test("同步中断、无效响应、跨目录或重复游标都不提交整轮快照", async () => {
  for (const bad of [null, [], [first], [{ ...last, objects: [{ ...file("x"), key: "abc/x" }] }],
    [{ ...last, objects: undefined }], [{ ...last, next_cursor: "next" }]]) {
    const cache = new PrivateManifest();
    let applied = 0, finished = 0;
    await assert.rejects(cache.sync([rule], {
      current: () => true,
      read: async ([q]) => ({ pages: q.cursor ? bad : [first] }),
      apply: async () => applied++, finish: async () => finished++,
    }), /同步/);
    assert.equal(applied, 1);
    assert.equal(finished, 0);
  }
});

test("多规则批次允许只返回前一部分，授权在等待期间失效时丢弃响应", async () => {
  const rules = Array.from({ length: 70 }, (_, i) => ({ ...rule, path: folder + i + "/", hash: String(i) }));
  let active = true;
  const finished = [];
  await new PrivateManifest().sync(rules, {
    current: () => active,
    read: async requests => {
      assert.ok(requests.length <= 64);
      if (finished.length === 64) active = false;
      return { pages: requests.slice(0, 8).map(() => ({ ...last, count: 0, objects: [] })) };
    },
    apply: async () => assert.ok(active),
    finish: async r => finished.push(r.path),
  });
  assert.deepEqual(finished, rules.slice(0, 64).map(r => r.path));
});

test("状态栏汇总进程 CPU 和内存工作集，忽略无效采样", () => {
  const row = (cpu, memory) => ({ cpu: { percentCPUUsage: cpu }, memory: { workingSetSize: memory } });
  assert.deepEqual(resourceUsage([row(1.23, 1024), row(4.45, 2048), row(NaN, -1)]), { cpu: 5.7, memoryBytes: 3145728 });
  assert.deepEqual(resourceUsage([]), { cpu: 0, memoryBytes: 0 });
});
