// 本机文件引擎的行为测试（docs/desktop-client-design.md §7.3.9）。不需要 Electron：npm test（先编译到 dist/）。
// 模拟服务器支持 Range、ETag、If-None-Match（304）、If-Range，可以模拟断网、改文件与统计回源字节数。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FileEngine } from "../dist/engine/engine.js";
import { BLOCK_SIZE } from "../dist/engine/crypto.js";

const MiB = 1024 * 1024;

/** 模拟服务器：files 是 路径 → Buffer；key 是层级密钥；online=false 时拒绝连接。 */
async function mockServer() {
  const state = { files: new Map(), key: randomBytes(32), namespace: "ns_" + randomBytes(6).toString("hex"), online: true, sessionStatus: 200, contentRequests: 0, bytesServed: 0, conditional: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/user/v1/cache/session" && req.method === "POST") {
      if (state.sessionStatus !== 200) { res.writeHead(state.sessionStatus).end(); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ namespace: state.namespace, key: state.key.toString("base64url"), bucket_id: 1 }));
      return;
    }
    if (url.pathname === "/api/user/v1/content") {
      state.contentRequests++;
      const data = state.files.get(url.searchParams.get("path"));
      if (!data) { res.writeHead(404).end(); return; }
      const etag = `"${createHash("md5").update(data).digest("hex")}"`;
      if (req.headers["if-none-match"] === etag) { state.conditional++; res.writeHead(304, { etag }).end(); return; }
      let start = 0, end = data.length - 1, partial = false;
      const range = req.headers.range;
      if (range && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match[1]) { start = Number(match[1]); if (match[2]) end = Math.min(Number(match[2]), data.length - 1); }
        else { start = Math.max(0, data.length - Number(match[2])); }
        partial = true;
      }
      const body = data.subarray(start, end + 1);
      state.bytesServed += body.length;
      res.writeHead(partial ? 206 : 200, { etag, "content-type": "application/octet-stream", "content-length": body.length, "accept-ranges": "bytes",
        "content-disposition": "inline; filename*=UTF-8''f", ...(partial ? { "content-range": `bytes ${start}-${end}/${data.length}` } : {}) });
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = async (p, init = {}) => {
    if (!state.online) throw new TypeError("fetch failed");
    return fetch(base + p, { method: init.method ?? "GET", headers: init.headers, body: init.body, signal: init.signal });
  };
  return { state, upstream, close: () => new Promise(resolve => server.close(resolve)) };
}

function memoryVault() {
  let value = null;
  return { load: async () => value, save: async text => { value = text; }, peek: () => value };
}

async function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-engine-"));
  const server = await mockServer();
  const vault = memoryVault();
  let clock = 1_000_000;
  const settings = { autoSave: true, capBytes: 1024 * MiB, ...overrides.settings };
  const open = () => FileEngine.open({ root, device: "dev_" + "x".repeat(22), vault, upstream: server.upstream, settings: () => settings, now: () => clock, freshMs: 60_000 });
  const engine = await open();
  /** 模拟网关：页面请求 → 引擎；未处理或未命中时原样回源。 */
  const read = async (engineInstance, filePath, range) => {
    const url = new URL(`https://tessera.localhost/api/user/v1/content?path=${encodeURIComponent(filePath)}`);
    const headers = range ? { range } : {};
    const request = new Request(url, { headers });
    const forward = () => server.upstream(url.pathname + url.search, { headers });
    const response = await engineInstance.handle(request, url, forward) ?? await forward();
    const body = Buffer.from(await response.arrayBuffer());
    // 等后台写入完成（边读边存的最后一块在 flush 里写入）。
    await new Promise(resolve => setTimeout(resolve, 20));
    return { status: response.status, local: response.headers.get("x-tessera-local"), body, headers: response.headers };
  };
  return { root, server, vault, engine, open, read: (p, r) => read(engine, p, r), readWith: read, settings,
    tick: ms => { clock += ms; }, cleanup: async () => { await engine.close(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

const file = size => randomBytes(size);

test("第一次读取回源并保存，第二次从本机返回", async () => {
  const t = await setup();
  try {
    const data = file(3 * MiB + 123);
    t.server.state.files.set("a.bin", data);
    const first = await t.read("a.bin");
    assert.equal(first.status, 200);
    assert.equal(first.local, "stored");
    assert.ok(first.body.equals(data));
    const served = t.server.state.bytesServed;
    const second = await t.read("a.bin");
    assert.equal(second.local, "hit");
    assert.ok(second.body.equals(data));
    assert.equal(t.server.state.bytesServed, served, "命中时不应回源读取内容");
  } finally { await t.cleanup(); }
});

test("跨块 Range 与后缀 Range 从本机返回正确的字节", async () => {
  const t = await setup();
  try {
    const data = file(5 * MiB);
    t.server.state.files.set("b.bin", data);
    await t.read("b.bin");
    const cases = [[BLOCK_SIZE - 10, 2 * BLOCK_SIZE + 10], [0, 0], [5 * MiB - 1, 5 * MiB - 1]];
    for (const [a, b] of cases) {
      const r = await t.read("b.bin", `bytes=${a}-${b}`);
      assert.equal(r.status, 206);
      assert.equal(r.headers.get("content-range"), `bytes ${a}-${b}/${data.length}`);
      assert.ok(r.body.equals(data.subarray(a, b + 1)), `区间 ${a}-${b}`);
    }
    const tail = await t.read("b.bin", "bytes=-100");
    assert.ok(tail.body.equals(data.subarray(data.length - 100)));
    const open = await t.read("b.bin", `bytes=${3 * MiB}-`);
    assert.ok(open.body.equals(data.subarray(3 * MiB)));
  } finally { await t.cleanup(); }
});

test("拖动：只回源缺的块，之后整段命中", async () => {
  const t = await setup();
  try {
    const data = file(20 * MiB);
    t.server.state.files.set("v.mp4", data);
    // 播放开头：回源前 2 MiB 并保存。
    await t.read("v.mp4", `bytes=0-${2 * MiB - 1}`);
    const before = t.server.state.bytesServed;
    // 拖到第 10 MiB：已有映射，按块补齐。
    const seek = await t.read("v.mp4", `bytes=${10 * MiB}-${10 * MiB + 4095}`);
    assert.equal(seek.status, 206);
    assert.equal(seek.local, "partial");
    assert.ok(seek.body.equals(data.subarray(10 * MiB, 10 * MiB + 4096)));
    const fetched = t.server.state.bytesServed - before;
    assert.ok(fetched <= 4 * MiB, `补块只应回源少量数据，实际 ${fetched}`);
    const again = await t.read("v.mp4", `bytes=${10 * MiB}-${10 * MiB + 4095}`);
    assert.equal(again.local, "hit");
    assert.equal(t.server.state.bytesServed - before, fetched);
  } finally { await t.cleanup(); }
});

test("同一块的并发读取只回源一次", async () => {
  const t = await setup();
  try {
    const data = file(8 * MiB);
    t.server.state.files.set("c.bin", data);
    await t.read("c.bin", "bytes=0-0"); // 建立映射，只保存不完整的块之外的部分
    const before = t.server.state.bytesServed;
    const results = await Promise.all(Array.from({ length: 5 }, () => t.read("c.bin", `bytes=${5 * MiB}-${5 * MiB + 99}`)));
    for (const r of results) assert.ok(r.body.equals(data.subarray(5 * MiB, 5 * MiB + 100)));
    assert.ok(t.server.state.bytesServed - before <= 4 * MiB, "并发读取同一块应合并");
  } finally { await t.cleanup(); }
});

test("版本核对：超过 60 秒用 304 确认；文件被修改后不返回旧内容", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("d.txt", file(MiB));
    await t.read("d.txt");
    t.tick(61_000);
    const same = await t.read("d.txt");
    assert.equal(same.local, "hit");
    assert.equal(t.server.state.conditional, 1, "应发出一次条件请求");
    t.tick(61_000);
    const changed = file(MiB + 5);
    t.server.state.files.set("d.txt", changed);
    const fresh = await t.read("d.txt");
    assert.ok(fresh.body.equals(changed), "修改后必须返回新内容");
    assert.equal(fresh.local, "stored");
    const again = await t.read("d.txt");
    assert.equal(again.local, "hit");
    assert.ok(again.body.equals(changed));
  } finally { await t.cleanup(); }
});

test("60 秒内不核对版本", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("e.txt", file(1000));
    await t.read("e.txt");
    const before = t.server.state.contentRequests;
    t.tick(30_000);
    await t.read("e.txt");
    assert.equal(t.server.state.contentRequests, before);
  } finally { await t.cleanup(); }
});

test("断网：完整的副本照常读取，缺块的区间交回网关", async () => {
  const t = await setup();
  try {
    const data = file(6 * MiB);
    t.server.state.files.set("f.bin", data);
    await t.read("f.bin", `bytes=0-${2 * MiB - 1}`);
    t.server.state.files.set("g.bin", file(MiB));
    await t.read("g.bin");
    t.tick(120_000);
    t.server.state.online = false;
    const whole = await t.read("g.bin");
    assert.equal(whole.local, "hit");
    const head = await t.read("f.bin", `bytes=0-${MiB - 1}`);
    assert.equal(head.local, "hit");
    assert.ok(head.body.equals(data.subarray(0, MiB)));
    await assert.rejects(() => t.read("f.bin", `bytes=${4 * MiB}-${4 * MiB + 10}`), "缺块且断网时应交回网关（这里网关也连不上）");
  } finally { await t.cleanup(); }
});

test("损坏的块被重新取回", async () => {
  const t = await setup();
  try {
    const data = file(2 * MiB);
    t.server.state.files.set("h.bin", data);
    await t.read("h.bin");
    const dataFile = fs.readdirSync(t.root, { recursive: true }).map(String).find(name => name.endsWith(".data"));
    const full = path.join(t.root, dataFile);
    const fd = fs.openSync(full, "r+");
    fs.writeSync(fd, Buffer.from("corrupt"), 0, 7, 100);
    fs.closeSync(fd);
    const before = t.server.state.bytesServed;
    const r = await t.read("h.bin");
    assert.ok(r.body.equals(data));
    assert.ok(t.server.state.bytesServed > before, "损坏的块应回源");
    const again = await t.read("h.bin");
    assert.equal(again.local, "hit");
  } finally { await t.cleanup(); }
});

test("磁盘上看不到文件名和 etag", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("机密合同-2026.pdf", file(1000));
    await t.read("机密合同-2026.pdf");
    const etag = createHash("md5").update(t.server.state.files.get("机密合同-2026.pdf")).digest("hex");
    for (const name of fs.readdirSync(t.root, { recursive: true }).map(String)) {
      assert.ok(!name.includes("机密") && !name.includes(etag), `文件名泄露：${name}`);
      const full = path.join(t.root, name);
      if (fs.statSync(full).isFile()) {
        const content = fs.readFileSync(full);
        assert.ok(!content.includes(Buffer.from("机密合同")) && !content.includes(Buffer.from(etag)), `内容泄露：${name}`);
      }
    }
  } finally { await t.cleanup(); }
});

test("空间上限：按最近使用淘汰本机可用的文件", async () => {
  const t = await setup({ settings: { capBytes: 8 * MiB } });
  try {
    for (const name of ["1", "2", "3"]) { t.server.state.files.set(name, file(3 * MiB)); await t.read(name); t.tick(1000); }
    await t.engine.scheduleEvict();
    const usage = await t.engine.usage();
    assert.ok(usage.bytes <= 8 * MiB, `占用 ${usage.bytes}`);
    const before = t.server.state.bytesServed;
    const newest = await t.read("3");
    assert.equal(newest.local, "hit", "最近使用的应保留");
    assert.equal(t.server.state.bytesServed, before);
    const oldest = await t.read("1");
    assert.notEqual(oldest.local, "hit", "最久没用的应被淘汰");
  } finally { await t.cleanup(); }
});

test("超过上限一半的文件不自动保存", async () => {
  const t = await setup({ settings: { capBytes: 4 * MiB } });
  try {
    t.server.state.files.set("big", file(3 * MiB));
    const first = await t.read("big");
    assert.equal(first.local, null);
    const second = await t.read("big");
    assert.equal(second.local, null);
  } finally { await t.cleanup(); }
});

test("退出登录后无法读取；同一账号再次登录后恢复", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("k.bin", file(MiB));
    await t.read("k.bin");
    await t.engine.logout();
    assert.equal(t.vault.peek(), null, "退出时应删除保存的密钥");
    t.server.state.sessionStatus = 401;
    const before = t.server.state.bytesServed;
    const loggedOut = await t.read("k.bin");
    assert.equal(loggedOut.local, null, "未登录时不应从本机返回");
    t.server.state.sessionStatus = 200;
    await t.engine.refreshKeys();
    const back = await t.read("k.bin");
    assert.equal(back.local, "hit", "再次登录后副本应恢复可用");
    assert.ok(t.server.state.bytesServed - before <= MiB);
  } finally { await t.cleanup(); }
});

test("重启后断网仍可读取（密钥保存在保管处）", async () => {
  const t = await setup();
  try {
    const data = file(MiB);
    t.server.state.files.set("r.bin", data);
    await t.read("r.bin");
    await t.engine.close();
    t.server.state.online = false;
    t.tick(3600_000);
    const reopened = await t.open();
    const r = await t.readWith(reopened, "r.bin");
    assert.equal(r.local, "hit");
    assert.ok(r.body.equals(data));
    await reopened.close();
  } finally { await t.cleanup(); }
});

test("密钥变化（改密码）后清除旧副本", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("p.bin", file(2 * MiB));
    await t.read("p.bin");
    assert.ok((await t.engine.usage()).bytes > 0);
    t.server.state.key = randomBytes(32);
    await t.engine.refreshKeys();
    assert.equal((await t.engine.usage()).bytes, 0, "旧副本应被清除");
    const r = await t.read("p.bin");
    assert.equal(r.local, "stored");
  } finally { await t.cleanup(); }
});

test("关闭自动保存后不保存", async () => {
  const t = await setup({ settings: { autoSave: false } });
  try {
    t.server.state.files.set("s.bin", file(1000));
    await t.read("s.bin");
    const r = await t.read("s.bin");
    assert.equal(r.local, null);
  } finally { await t.cleanup(); }
});
