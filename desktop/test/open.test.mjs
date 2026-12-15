// 用本机应用打开与回传的行为测试（docs/desktop-client-design.md §4.4）。对话框由测试按顺序作答，不需要 Electron。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DownloadQueue } from "../dist/transfer/downloads.js";
import { OpenManager } from "../dist/open.js";
import { TierKeys } from "../dist/engine/crypto.js";

const etagOf = data => createHash("md5").update(data).digest("hex");

async function mockServer() {
  const state = { files: new Map(), puts: [], failPut: false };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (url.pathname === "/api/auth/v1/me") return json(200, { csrf_token: "csrf-1" });
    if (url.pathname === "/api/user/v1/upload-config") return json(200, { read_concurrency: 4, cache_concurrency: 2 });
    if (url.pathname === "/api/user/v1/list") {
      const prefix = url.searchParams.get("prefix");
      return json(200, { objects: [...state.files.keys()].filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes("/")).map(key => ({ key })), next_cursor: null });
    }
    if (url.pathname === "/api/user/v1/files" && req.method === "PUT") {
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        const key = url.searchParams.get("path"), body = Buffer.concat(chunks);
        if (req.headers["x-csrf-token"] !== "csrf-1") return json(403, { error: { message: "csrf" } });
        if (state.failPut) return json(500, { error: { message: "服务器出错了" } });
        const ifMatch = req.headers["if-match"];
        if (ifMatch && (!state.files.has(key) || `"${etagOf(state.files.get(key))}"` !== ifMatch)) return json(409, { error: { code: "version_conflict", message: "冲突" } });
        state.files.set(key, body);
        state.puts.push({ key, ifMatch: ifMatch ?? null, length: Number(req.headers["content-length"]) });
        json(200, { key, etag: etagOf(body), size: body.length });
      });
      return;
    }
    if (url.pathname === "/api/user/v1/content") {
      const data = state.files.get(url.searchParams.get("path"));
      if (!data) { res.writeHead(404).end(); return; }
      const etag = `"${etagOf(data)}"`;
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      if (match && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
        const start = Number(match[1]), end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
        res.writeHead(206, { etag, "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": end - start + 1 });
        res.end(data.subarray(start, end + 1));
      } else { res.writeHead(200, { etag, "content-length": data.length }); res.end(data); }
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = (p, init = {}) => fetch(base + p, { method: init.method ?? "GET", headers: init.headers, body: init.body, signal: init.signal, ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}) });
  return { state, upstream, close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

async function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-open-"));
  const server = await mockServer();
  const answers = [], asked = [], opened = [], notes = [];
  let opens;
  const downloads = new DownloadQueue({ db: path.join(base, "t.sqlite"), upstream: server.upstream, settings: () => ({ connections: 2, limit: 0, filesAtOnce: 2 }),
    onDone: job => { if (job.purpose === "open") opens.downloaded(job); } });
  downloads.start();
  const ui = {
    ask: async options => { asked.push(options.message); return answers.length ? answers.shift() : (options.cancelId ?? 0); },
    notify: (title, body) => notes.push(title + "：" + body), foreground: () => true, showWindow: () => undefined,
    openPath: async file => { opened.push(file); return ""; }, reveal: () => undefined,
  };
  const protection = new TierKeys(randomBytes(32));
  const make = () => { opens?.close(); return new OpenManager({ protection, root: path.join(base, "open"), state: path.join(base, "opens.json"), upstream: server.upstream, downloads: () => downloads, ui, changed: () => undefined }); };
  opens = make();
  return { base, server, downloads, answers, asked, opened, notes, get opens() { return opens; }, reopen: () => { opens = make(); return opens; },
    cleanup: async () => { opens.close(); downloads.close(); await server.close(); fs.rmSync(base, { recursive: true, force: true }); } };
}

const until = async (check, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) { if (Date.now() > deadline) throw new Error("等待超时"); await new Promise(resolve => setTimeout(resolve, 25)); }
};
const record = t => t.opens.list()[0];
/** 模拟在本机应用里修改并保存（mtime 推后，确保与打开时不同）。 */
const edit = (file, text) => { fs.writeFileSync(file, text); const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later); };

test("打开：下载到临时目录并用系统程序打开；修改后上传为新版本（带 If-Match）", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("docs/计划.txt", Buffer.from("第一版"));
    await t.opens.open({ path: "docs/计划.txt", etag: etagOf(Buffer.from("第一版")), size: 9, contentType: "text/plain" });
    await until(() => t.opened.length === 1);
    const file = t.opened[0];
    assert.equal(path.basename(file), "计划.txt");
    assert.equal(fs.readFileSync(file, "utf8"), "第一版");
    t.answers.push(0);
    edit(file, "第二版");
    await until(() => t.server.state.puts.length === 1 && record(t).status === "open");
    assert.equal(t.server.state.files.get("docs/计划.txt").toString(), "第二版");
    assert.equal(t.server.state.puts[0].ifMatch, `"${etagOf(Buffer.from("第一版"))}"`);
    assert.equal(record(t).etag, etagOf(Buffer.from("第二版")));
    // 再次保存：以新版本为基准，不产生冲突。
    t.answers.push(0);
    edit(file, "第三版");
    await until(() => t.server.state.puts.length === 2 && record(t).status === "open");
    assert.equal(t.server.state.files.get("docs/计划.txt").toString(), "第三版");
  } finally { await t.cleanup(); }
});

test("云端已在别处修改：询问后另存为副本，或覆盖", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("a/报告.docx", Buffer.from("原始"));
    await t.opens.open({ path: "a/报告.docx", etag: etagOf(Buffer.from("原始")), size: 6 });
    await until(() => t.opened.length === 1);
    const file = t.opened[0];
    t.server.state.files.set("a/报告.docx", Buffer.from("别人改的"));
    // 上传为新版本 → 冲突 → 另存为副本。
    t.answers.push(0, 0);
    edit(file, "我的修改");
    await until(() => t.server.state.puts.length === 1 && record(t).status === "open");
    assert.ok(t.asked.some(message => message.includes("已在别处修改")));
    assert.equal(t.server.state.files.get("a/报告.docx").toString(), "别人改的");
    assert.equal(t.server.state.files.get("a/报告 (本机修改).docx").toString(), "我的修改");
    assert.equal(record(t).path, "a/报告 (本机修改).docx");
    // 副本再被别人改：冲突后选择覆盖。
    t.server.state.files.set("a/报告 (本机修改).docx", Buffer.from("又被改了"));
    t.answers.push(0, 1);
    edit(file, "最终版本");
    await until(() => t.server.state.puts.length === 2 && record(t).status === "open");
    assert.equal(t.server.state.files.get("a/报告 (本机修改).docx").toString(), "最终版本");
    assert.equal(t.server.state.puts[1].ifMatch, null, "覆盖时不带 If-Match");
  } finally { await t.cleanup(); }
});

test("另存为副本时名称不重复", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("x.md", Buffer.from("1"));
    t.server.state.files.set("x (本机修改).md", Buffer.from("已有"));
    await t.opens.open({ path: "x.md", etag: etagOf(Buffer.from("1")), size: 1 });
    await until(() => t.opened.length === 1);
    t.answers.push(1);
    edit(t.opened[0], "2");
    await until(() => t.server.state.puts.length === 1);
    assert.equal(t.server.state.puts[0].key, "x (本机修改 2).md");
  } finally { await t.cleanup(); }
});

test("暂不上传：修改保留，退出前提醒，重启后仍在；放弃后删除临时文件", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("n.txt", Buffer.from("a"));
    await t.opens.open({ path: "n.txt", etag: etagOf(Buffer.from("a")), size: 1 });
    await until(() => t.opened.length === 1);
    const file = t.opened[0];
    t.answers.push(2);
    edit(file, "b");
    await until(() => record(t).status === "modified" && t.asked.length === 1);
    assert.equal(t.server.state.puts.length, 0);
    assert.equal(t.opens.pendingChanges(), 1);
    t.answers.push(1);
    assert.equal(await t.opens.beforeQuit(), false, "选择取消时不退出");
    const reopened = t.reopen();
    assert.equal(reopened.list()[0].status, "modified");
    assert.ok(fs.existsSync(file));
    t.answers.push(0);
    await reopened.discard(reopened.list()[0].id);
    assert.equal(reopened.list().length, 0);
    assert.ok(!fs.existsSync(file));
  } finally { await t.cleanup(); }
});

test("上传失败：修改保留并说明原因，之后可以重新上传", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("f.txt", Buffer.from("1"));
    await t.opens.open({ path: "f.txt", etag: etagOf(Buffer.from("1")), size: 1 });
    await until(() => t.opened.length === 1);
    t.server.state.failPut = true;
    t.answers.push(0, 0);
    edit(t.opened[0], "2");
    await until(() => record(t).status === "modified" && record(t).error);
    assert.match(record(t).error, /服务器出错了/);
    t.server.state.failPut = false;
    t.answers.push(0);
    await t.opens.upload(record(t).id);
    assert.equal(record(t).status, "open");
    assert.equal(t.server.state.files.get("f.txt").toString(), "2");
  } finally { await t.cleanup(); }
});

test("没有修改的临时文件在退出时删除；再次打开同一版本不重复下载", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("p.txt", Buffer.from("x"));
    const item = { path: "p.txt", etag: etagOf(Buffer.from("x")), size: 1 };
    await t.opens.open(item);
    await until(() => t.opened.length === 1);
    await t.opens.open(item);
    assert.equal(t.opened.length, 2);
    assert.equal(t.opened[0], t.opened[1]);
    assert.equal(t.opens.list().length, 1);
    assert.equal(await t.opens.beforeQuit(), true);
    assert.ok(!fs.existsSync(t.opened[0]));
  } finally { await t.cleanup(); }
});
