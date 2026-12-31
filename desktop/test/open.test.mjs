import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { BLOCK_SIZE, TierKeys } from "../dist/engine/crypto.js";
import { recoverOpenFiles } from "../dist/open-storage.js";
import { OpenManager } from "../dist/open.js";
import { DownloadQueue } from "../dist/transfer/downloads.js";
import { WarmRequests } from "../dist/warm.js";

describe("用本机应用打开", () => {
  // 用本机应用打开与回传的行为测试（docs/desktop-client-design.md §4.4）。对话框由测试按顺序作答，不需要 Electron。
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
});

describe("本机打开的恢复", () => {
  // 只在隔离目录中操作合成文件。下载、系统密钥保管和上传用替身，不连接真实账号。
  function fixture(t) {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-draft-")));
    const protection = new TierKeys(randomBytes(32)), managers = [], puts = [], answers = [], onPut = [];
    const profile = owner => path.join(base, "profiles/default/accounts", owner);
    const make = (owner = "a".repeat(64), protect = protection) => {
      const root = path.join(base, "open", owner), dir = profile(owner), state = path.join(dir, "opens.json");
      fs.mkdirSync(dir, { recursive: true });
      let target, opened;
      const queue = {
        add([item], folder) { target = path.join(folder, path.basename(item.path)); return ["TestJob00001"]; },
        remove() {}, async stopOpening() {},
      };
      const manager = new OpenManager({ root, state, protection: protect, downloads: () => queue, changed() {},
        upstream: async (route, init) => {
          if (route.endsWith("/me")) return Response.json({ csrf_token: "test" });
          const data = Buffer.from(await new Response(init.body).arrayBuffer());
          puts.push({ data, match: init.headers["if-match"] });
          onPut.shift()?.();
          return Response.json({ etag: "new" });
        },
        ui: { ask: async () => {
          const answer = answers.shift() ?? 2;
          return typeof answer === "function" ? answer() : answer;
        }, foreground: () => true, notify() {}, showWindow() {},
          reveal(file) { opened = file; }, openPath: async file => { opened = file; return ""; } },
      });
      managers.push(manager);
      const item = { path: "docs/工作文档.txt", etag: "etag1", size: 1 };
      const start = async () => { await manager.open(item); return target; };
      const open = async () => {
        await start();
        if (target && !opened) {
          fs.writeFileSync(target, "a");
          manager.downloaded({ id: "TestJob00001", target, etag: "etag1" });
        }
        return opened;
      };
      return { manager, root, dir, state, start, open };
    };
    t.after(() => { for (const manager of managers) manager.close(); fs.rmSync(base, { force: true, recursive: true }); });
    return { base, make, answers, puts, protection, onPut };
  }

  test("立即退出时分块加密，换号不可见，重登能恢复并直接回传加密草稿", async t => {
    const { make, answers, puts } = fixture(t);
    const first = make(), file = await first.open();
    const data = Buffer.concat([randomBytes(BLOCK_SIZE * 2), Buffer.from("本机未上传的修改")]);
    fs.writeFileSync(file, data);
    await first.manager.secure();
    assert.equal(fs.existsSync(file), false);
    assert.ok(!fs.readFileSync(first.state).includes("工作文档"));
    const draft = fs.readdirSync(first.dir).find(n => n.endsWith(".edit"));
    assert.ok(!fs.readFileSync(path.join(first.dir, draft)).includes("本机未上传的修改"));
    assert.deepEqual(make("b".repeat(64)).manager.list(), []);
    const second = make(), [item] = second.manager.list();
    assert.ok(item.encrypted && !("draft" in item) && !("file" in item));
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readFileSync(await second.open()), data);
    await second.manager.secure();
    const third = make();
    answers.push(0);
    await third.manager.upload(item.id);
    assert.deepEqual(puts, [{ data, match: '"etag1"' }]);
    assert.deepEqual(third.manager.list(), []);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.join(first.dir, draft)), false);
  });

  test("异常中断后未登录即处理各账号，清理未改文件、未完成的 .part，保留同长度修改", async t => {
    const { base, make, protection } = fixture(t);
    const a = make(), b = make("b".repeat(64)), c = make("c".repeat(64));
    const edit = await a.open(), clean = await b.open(), part = await c.start() + ".part";
    const other = path.join(path.dirname(clean), "other.txt");
    fs.writeFileSync(other, "external");
    fs.writeFileSync(part, "partial");
    fs.writeFileSync(edit + ".new", "b");
    fs.renameSync(edit + ".new", edit);
    for (const account of [a, b, c]) account.manager.close();
    assert.equal(await recoverOpenFiles(base, async () => protection), 0);
    assert.equal(await recoverOpenFiles(base, async () => protection), 0);
    for (const name of [edit, clean, part]) assert.equal(fs.existsSync(name), false);
    assert.equal(fs.readFileSync(other, "utf8"), "external");
    assert.equal(fs.readFileSync(await make().open(), "utf8"), "b");
  });

  test("密钥保管失败必须保留原件，恢复后可重试；草稿损坏不交给系统或服务器", async t => {
    const { base, make, protection, answers, puts } = fixture(t);
    const protect = { seal: text => protection.seal(text), open: data => protection.open(data) };
    const a = make(undefined, protect), file = await a.open();
    fs.writeFileSync(file, "不能丢失");
    protect.seal = () => { throw new Error("unavailable"); };
    await assert.rejects(a.manager.secure());
    assert.equal(fs.readdirSync(a.dir).filter(name => name.endsWith(".edit")).length, 0);
    assert.equal(fs.readFileSync(file, "utf8"), "不能丢失");
    assert.equal(await recoverOpenFiles(base, async () => protection), 0);
    assert.equal(fs.existsSync(file), false);
    const draft = path.join(a.dir, fs.readdirSync(a.dir).find(name => name.endsWith(".edit")));
    const sealed = fs.readFileSync(draft);
    sealed[0] ^= 1; fs.writeFileSync(draft, sealed);
    const b = make();
    await assert.rejects(b.open(), /校验失败/);
    assert.equal(fs.existsSync(file), false);
    answers.push(0);
    await b.manager.upload(b.manager.list()[0].id);
    assert.equal(puts.length, 0);
    assert.equal(b.manager.pendingChanges(), 1);
    assert.ok(fs.existsSync(draft));
  });

  test("回传期间又保存了新版，旧上传成功不能清除新版修改", async t => {
    const { make, answers, puts, onPut } = fixture(t);
    const a = make(), file = await a.open();
    fs.writeFileSync(file, "上一版");
    onPut.push(() => fs.writeFileSync(file, "后来保存的版本"));
    answers.push(0);
    await a.manager.upload(a.manager.list()[0].id);
    assert.equal(puts[0].data.toString(), "上一版");
    assert.equal(a.manager.pendingChanges(), 1);
    await a.manager.secure();
    const b = make();
    assert.equal(b.manager.list()[0].etag, "new");
    assert.equal(fs.readFileSync(await b.open(), "utf8"), "后来保存的版本");
  });

  test("不跟随工作文件硬链接，不覆盖不能解密的索引，也不能把草稿搬到别的账号读取", async t => {
    const { base, make, protection } = fixture(t);
    const a = make(), file = await a.open();
    const outside = path.join(base, "outside.txt");
    fs.writeFileSync(outside, "other");
    fs.unlinkSync(file);
    fs.linkSync(outside, file);
    await assert.rejects(a.manager.secure());
    assert.equal(fs.readFileSync(outside, "utf8"), "other");
    fs.unlinkSync(file);
    fs.writeFileSync(file, "edit");
    assert.equal(await recoverOpenFiles(base, async () => protection), 0);
    const b = make("b".repeat(64));
    fs.copyFileSync(a.state, b.state);
    const invalid = make("b".repeat(64));
    assert.equal(invalid.manager.list().length, 0);
    await assert.rejects(invalid.open(), /无法读取本机编辑记录/);
    assert.deepEqual(fs.readFileSync(a.state), fs.readFileSync(b.state));
    assert.equal(fs.readFileSync(await make().open(), "utf8"), "edit");
  });

  test("退出时保留刚保存的空文件，取消退出不删除，放弃草稿需要明确确认", async t => {
    const { make, answers } = fixture(t);
    const a = make(), file = await a.open();
    fs.writeFileSync(file, "");
    answers.push(1, 0, 1, 0);
    assert.equal(await a.manager.beforeQuit(), false);
    assert.equal(fs.existsSync(file), true);
    assert.equal(await a.manager.beforeQuit(), true);
    assert.equal(fs.existsSync(file), false);
    const b = make(), [item] = b.manager.list();
    assert.equal(item.status, "modified");
    await b.manager.discard(item.id);
    assert.equal(b.manager.pendingChanges(), 1);
    await b.manager.discard(item.id);
    assert.equal(b.manager.list().length, 0);
  });

  test("确认放弃时外部编辑器又保存，保留新内容并允许同账号恢复", async t => {
    const { make, answers } = fixture(t);
    const a = make(), file = await a.open();
    fs.writeFileSync(file, "待确认");
    answers.push(() => { fs.writeFileSync(file, "后续修改"); return 0; });
    await assert.rejects(a.manager.discard(a.manager.list()[0].id), /刚刚被修改/);
    await a.manager.secure();
    assert.equal(fs.readFileSync(await make().open(), "utf8"), "后续修改");
  });
});

describe("启动预取", () => {
  test("启动预取：同一会话内只能取用一次，失败时由页面照常请求", async () => {
    let cookie = "tg_session=a", sent = 0;
    const warm = new WarmRequests(() => cookie);
    const send = async request => { sent++; if (request.path === "/bad") throw new Error("断网"); return new Response(request.path); };
    warm.start([{ method: "GET", path: "/api/auth/v1/me" }, { method: "GET", path: "/bad" }, { method: "GET", path: "/list" }], send);
    assert.equal(await (await warm.take("GET", "/api/auth/v1/me")).text(), "/api/auth/v1/me");
    assert.equal(warm.take("GET", "/api/auth/v1/me"), null);
    assert.equal(await warm.take("GET", "/bad"), null);
    assert.equal(warm.take("POST", "/list"), null);
    cookie = "tg_session=b";
    assert.equal(warm.take("GET", "/list"), null, "换了账号不能用之前账号的内容");
    assert.equal(sent, 3);
    warm.clear();
  });

  test("启动预取：过期或清除后取消未使用的响应", async () => {
    let now = 0, cancelled = 0;
    const warm = new WarmRequests(() => null, () => now);
    const send = async () => new Response(new ReadableStream({ cancel() { cancelled++; } }));
    warm.start([{ method: "GET", path: "/a" }, { method: "GET", path: "/b" }], send);
    now = 60_000;
    assert.equal(warm.take("GET", "/a"), null);
    warm.clear();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cancelled, 2);
    assert.equal(warm.take("GET", "/b"), null);
  });
});
