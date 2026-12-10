// 待同步队列（docs/desktop-client-design.md §4.9 [2]）：排队、预期结果、列表叠加、按顺序提交、冲突停下、重试与放弃、重启后保留。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PendingQueue } from "../dist/pending.js";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup({ lookup } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-pending-"));
  const server = { calls: [], reachable: true, reply: null, csrf: "csrf-1" };
  const upstream = async (route, init = {}) => {
    if (!server.reachable) throw new Error("connect ECONNREFUSED");
    if (route === "/api/auth/v1/me") return json(200, { csrf_token: server.csrf });
    assert.equal(init.headers["x-csrf-token"], server.csrf);
    server.calls.push({ route, body: JSON.parse(init.body) });
    return server.reply?.(route, JSON.parse(init.body)) ?? json(200, route.endsWith("/move") ? { moved: 1, skipped: 0 } : {});
  };
  const events = { changed: 0, applied: 0 };
  const make = () => new PendingQueue({ file: path.join(dir, "pending.json"), upstream, lookup, changed: () => events.changed++, applied: () => events.applied++ });
  return { queue: make(), make, server, events };
}

test("排队并返回与服务器一致形状的预期结果", async () => {
  const { queue } = setup();
  const rename = await queue.capture("/api/user/v1/move", JSON.stringify({ from: "a.txt", to: "b.txt", conflict: "skip" }));
  assert.equal(rename.headers.get("x-tessera-pending"), "1");
  assert.deepEqual(await rename.json(), { moved: 1, skipped: 0 });
  const batch = await queue.capture("/api/user/v1/move", JSON.stringify({ items: [{ from: "x.txt", to: "docs/x.txt" }], conflict: "skip" }));
  assert.deepEqual((await batch.json()).results, [{ from: "x.txt", moved: 1, skipped: 0, to: "docs/x.txt" }]);
  assert.deepEqual(await (await queue.capture("/api/user/v1/trash", JSON.stringify({ paths: ["old.txt"] }))).json(), { items: [] });
  assert.equal((await (await queue.capture("/api/user/v1/folders", JSON.stringify({ path: "新文件夹" }))).json()).key, "新文件夹/");
  assert.deepEqual(queue.list().map(item => item.label), ["把「a.txt」重命名为「b.txt」", "把「x.txt」移到「docs」", "把「old.txt」移到回收站", "新建文件夹「新文件夹」"]);
});

test("覆盖、保留两者与不认识的请求体不排队", async () => {
  const { queue } = setup();
  assert.equal(await queue.capture("/api/user/v1/move", JSON.stringify({ from: "a", to: "b", conflict: "overwrite" })), null);
  assert.equal(await queue.capture("/api/user/v1/move", "not json"), null);
  assert.equal(await queue.capture("/api/user/v1/trash", JSON.stringify({ paths: [] })), null);
  assert.equal(await queue.capture("/api/user/v1/private/move", JSON.stringify({ from: "a", to: "b" })), null, "私密空间不排队");
  assert.equal(queue.size, 0);
});

test("切换服务器后，正在查找本机记录的旧请求不入队", async () => {
  let release;
  let current = true;
  const { queue, make, events } = setup({ lookup: () => new Promise(resolve => { release = resolve; }) });
  const result = queue.capture("/api/user/v1/move", JSON.stringify({ from: "a.txt", to: "b.txt" }), () => current);
  current = false;
  release({ key: "a.txt", size: 9, etag: "e" });
  assert.equal(await result, null);
  assert.equal(make().size, 0);
  assert.equal(events.changed, 0);
});

test("列表叠加：改名、移入移出、移到回收站、新建文件夹", async () => {
  const lookup = async key => key === "photo.jpg" ? { key, size: 9, etag: "e" } : null;
  const { queue } = setup({ lookup });
  await queue.capture("/api/user/v1/move", JSON.stringify({ from: "a.txt", to: "b.txt" }));
  await queue.capture("/api/user/v1/move", JSON.stringify({ items: [{ from: "photo.jpg", to: "docs/photo.jpg" }, { from: "old/", to: "docs/old/" }] }));
  await queue.capture("/api/user/v1/trash", JSON.stringify({ paths: ["gone.txt", "music/"] }));
  await queue.capture("/api/user/v1/folders", JSON.stringify({ path: "新建" }));
  const root = queue.overlay("", { objects: [{ key: "a.txt", size: 1 }, { key: "photo.jpg", size: 9 }, { key: "gone.txt" }], common_prefixes: ["docs/", "old/", "music/"], next_cursor: null });
  assert.deepEqual(root.objects.map(item => item.key), ["b.txt"]);
  assert.equal(root.objects[0].size, 1, "改名保留原文件的信息");
  assert.deepEqual(root.common_prefixes, ["docs/", "新建/"]);
  assert.equal(root.next_cursor, null, "其他字段原样保留");
  const docs = queue.overlay("docs/", { objects: [], common_prefixes: [] });
  assert.deepEqual(docs.objects, [{ key: "docs/photo.jpg", size: 9, etag: "e" }], "移入的文件用排队时的快照");
  assert.deepEqual(docs.common_prefixes, ["docs/old/"]);
});

test("联网后按顺序提交，成功后清空并通知刷新", async () => {
  const { queue, server, events } = setup();
  await queue.capture("/api/user/v1/folders", JSON.stringify({ path: "新建" }));
  await queue.capture("/api/user/v1/move", JSON.stringify({ from: "a.txt", to: "新建/a.txt" }));
  await queue.flush();
  assert.deepEqual(server.calls.map(call => call.route), ["/api/user/v1/folders", "/api/user/v1/move"]);
  assert.equal(queue.size, 0);
  assert.equal(events.applied, 1);
});

test("同名冲突停在队首，后面的不提交；放弃后继续，重试重新提交", async () => {
  const { queue, server } = setup();
  server.reply = (route, body) => route.endsWith("/move") && body.to === "taken.txt" ? json(200, { moved: 0, skipped: 1 }) : null;
  await queue.capture("/api/user/v1/move", JSON.stringify({ from: "a.txt", to: "taken.txt" }));
  await queue.capture("/api/user/v1/trash", JSON.stringify({ paths: ["b.txt"] }));
  await queue.flush();
  assert.deepEqual(queue.list().map(item => [item.status, item.error]), [["failed", "目标位置已有同名项目"], ["queued", null]]);
  assert.equal(server.calls.length, 1, "冲突之后的操作没有提交");

  await queue.retry(queue.list()[0].id);
  assert.equal(queue.list()[0].status, "failed", "仍然冲突");
  assert.equal(server.calls.length, 2);

  await queue.discard(queue.list()[0].id);
  assert.equal(queue.size, 0, "放弃后继续提交后面的");
  assert.deepEqual(server.calls.at(-1), { route: "/api/user/v1/trash", body: { paths: ["b.txt"] } });
});

test("服务器拒绝时记下原因；断网或登录过期时保留队列", async () => {
  const { queue, server } = setup();
  await queue.capture("/api/user/v1/trash", JSON.stringify({ paths: ["x.txt"] }));
  server.reachable = false;
  await queue.flush();
  assert.deepEqual(queue.list().map(item => item.status), ["queued"], "断网：保留，下次再试");
  server.reachable = true;
  server.reply = () => json(401, { error: { code: "unauthorized", message: "登录已过期" } });
  await queue.flush();
  assert.deepEqual(queue.list().map(item => item.status), ["queued"], "登录过期：保留");
  server.reply = () => json(404, { error: { code: "not_found", message: "文件不存在" } });
  await queue.flush();
  assert.deepEqual(queue.list().map(item => [item.status, item.error]), [["failed", "文件不存在"]]);
});

test("重启后队列仍在；清空后为空", async () => {
  const { queue, make } = setup();
  await queue.capture("/api/user/v1/folders", JSON.stringify({ path: "keep" }));
  const again = make();
  assert.equal(again.size, 1);
  again.clear();
  assert.equal(make().size, 0);
});
