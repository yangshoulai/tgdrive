import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { checkAssistantOpen, normalPath, verifiedFiles } from "../dist/assistant-access.js";
import { AssistantFolders } from "../dist/assistant-folders.js";
import { FileEngine } from "../dist/engine/engine.js";
import { GrabberHandoff } from "../dist/grabber-handoff.js";
import { buildOpenLink, buildShareLink, findLink, parseLink, sameServer } from "../dist/links.js";
import { McpServer } from "../dist/mcp/server.js";
import { fileSource, knowledgeInput, knowledgeSource } from "../dist/mcp/sources.js";
import { DownloadQueue, safeName } from "../dist/transfer/downloads.js";

describe("助手读取文件的权限", () => {
  // 用内存索引和独立临时文件验证账号切换，不初始化传输或缓存数据库。
  const file = { path: "Docs/a.txt", etag: "same-version", size: 3 };
  const dir = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-assistant-")));

  test("助手只接受当前目录的普通文件，要求本次服务器返回的版本和大小一致", async () => {
    assert.equal(normalPath(file.path, "Docs/"), true);
    for (const key of ["Other/a", "Docs/../a", "Docs/./a", "Docs/\\a", "Docs//a"]) assert.equal(normalPath(key, "Docs/"), false);
    const upstream = async () => Response.json({ files: { [file.path]: file } });
    assert.deepEqual(await verifiedFiles(upstream, [file], () => true), [file]);
    for (const bad of [{ etag: "old" }, { size: 2 }, { path: "Docs/" }, { path: ".tgdrive/private/a" }, { path: "/a" }, { path: "C:/a" }])
      await assert.rejects(verifiedFiles(upstream, [{ ...file, ...bad }], () => true));
    let active = true;
    await assert.rejects(verifiedFiles(() => { active = false; return upstream(); }, [file], () => active));
  });

  test("助手可用系统应用打开文档，不能借系统关联启动脚本、程序或快捷方式", () => {
    for (const name of ["报告.docx", "图片.png", "歌曲.mp3", "视频.mp4"]) checkAssistantOpen(safeName(name));
    for (const name of ["照片.jpg.LNK", "run.CMD. ", "file.exe", "start.command", "link.webloc"])
      assert.throws(() => checkAssistantOpen(safeName(name)));
  });

  test("两账号同路径同版本，拒绝离线密钥、错误桶和跨账号删除，合法移除只影响自己的副本", async () => {
    const root = dir();
    const profile = id => ({ namespace: "account_" + id, bucket_id: id, key: randomBytes(32).toString("base64url") });
    const a = profile(1), b = profile(2);
    let online = a;
    const engine = await FileEngine.open({ root, vault: { load: async () => JSON.stringify(a), save: async () => {} },
      device: "test", upstream: async () => online ? Response.json(online) : new Response(null, { status: 401 }) });
    const mount = async account => {
      online = account;
      await engine.keys.refresh(engine.options.upstream);
      const { keys, namespace } = engine.keys.get();
      const id = keys.entryId(file.etag), dir = path.join(root, namespace);
      const data = path.join(dir, "n", id.slice(0, 2), id + ".data");
      fs.mkdirSync(path.dirname(data), { recursive: true });
      fs.writeFileSync(data, "abc");
      engine.space = { kind: "n", keys, namespace, dir, index: { rule: () => null, deleteEntry: entry => assert.equal(entry, id),
        path: hash => hash === keys.pathHash(file.path) ? { entry: id, etag: keys.seal(file.etag) } : null } };
      return data;
    };
    const first = await mount(a);
    const owner = await engine.verifiedAccount(1, () => true);
    online = null;
    await assert.rejects(engine.verifiedAccount(1, () => true));
    online = b;
    await assert.rejects(engine.verifiedAccount(1, () => true));
    await assert.rejects(engine.verifiedAccount(2, () => true));
    const second = await mount(b);
    await assert.rejects(engine.removeLocal([file], owner.current));
    const active = await engine.verifiedAccount(2, () => true);
    await assert.rejects(engine.removeLocal([{ ...file, etag: "wrong" }], active.current));
    assert.equal(await engine.removeLocal([{ ...file, path: "Docs/other" }], active.current), 0);
    assert.equal(fs.existsSync(second), true);
    assert.equal(await engine.removeLocal([file], active.current), 1);
    assert.equal(fs.existsSync(second), false);
    assert.equal(fs.readFileSync(first, "utf8"), "abc");
  });

  test("下载不会覆盖同名文件，取消不会删除被替换的临时文件", async () => {
    const root = dir(), target = path.join(root, "a.txt");
    fs.writeFileSync(target, "old");
    const job = { ...file, id: "one", kind: "file", name: "a.txt", dir: root };
    const queue = Object.assign(Object.create(DownloadQueue.prototype), {
      job: () => job, update: (_, patch) => Object.assign(job, patch, { partId: patch.part_id ?? job.partId }),
      family: () => [job], remove: () => {}, running: new Map(), opening: new Map(), progress: new Map(), checkFinished: () => {},
      options: { localCopy: async () => ({ size: 3, blocks: 1, read: async () => Buffer.from("new"), release() {} }) },
    });
    await queue.runFile(job, new AbortController().signal);
    assert.equal(job.status, "done", job.error);
    assert.equal(fs.readFileSync(target, "utf8"), "old");
    assert.equal(fs.readFileSync(job.target, "utf8"), "new");
    job.status = "paused";
    fs.writeFileSync(job.target + ".part", "unrelated");
    await queue.cancel(job.id);
    assert.equal(fs.readFileSync(job.target + ".part", "utf8"), "unrelated");
  });
});

describe("允许助手查看的文件夹", () => {
  // 允许文件助手查看的本机文件夹（desktop/src/assistant-folders.ts）：只能看授权范围，不经过链接，不给出完整路径。
  const make = () => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-folders-")));
    const root = path.join(home, "下载"), file = path.join(home, "应用", "assistant-folders.json");
    fs.mkdirSync(path.join(root, "发票"), { recursive: true });
    const put = (name, size, day) => { const full = path.join(root, name); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, "x".repeat(size)); const at = new Date(`2026-0${day}-01T00:00:00Z`); fs.utimesSync(full, at, at); };
    put("a10.pdf", 10, 1); put("a2.PDF", 20, 2); put("发票/三月.pdf", 30, 3); put("照片.jpg", 40, 4); put(".hidden", 5, 1); put("工具.app/内容.txt", 5, 1); put("node_modules/x.js", 5, 1);
    fs.writeFileSync(path.join(home, "秘密.txt"), "secret");
    const open = () => new AssistantFolders({ file, home, protectedPaths: () => [path.join(home, "应用"), path.join(home, "Library")] });
    return { home, root, file, open };
  };

  test("只列出授权文件夹里的文件，按条件筛选、排序与分页，不给出完整路径", async () => {
    const { root, open, home } = make(), folders = open(), { id, name } = folders.add(root);
    assert.equal(name, "下载");
    assert.equal(folders.add(root).id, id, "重复选择不新增");
    assert.deepEqual(folders.list(), [{ id, name: "下载", available: true }]);
    assert.equal(folders.list(true)[0].path, root);
    const top = await folders.scan(id, {});
    assert.deepEqual(top.files.map(item => item.path), ["照片.jpg", "a2.PDF", "a10.pdf"], "按自然顺序；隐藏文件不列出");
    assert.deepEqual(top.folders, ["发票/"], "应用程序包与依赖目录不列出");
    const pdf = await folders.scan(id, { recursive: true, extensions: ["pdf"] }, { sort: "size", descending: true, limit: 2 });
    assert.deepEqual([pdf.total, pdf.bytes, pdf.files.map(item => item.path)], [3, 60, ["发票/三月.pdf", "a2.PDF"]]);
    assert.deepEqual((await folders.scan(id, { recursive: true, extensions: ["pdf"] }, { sort: "size", descending: true, limit: 2, offset: 2 })).files.map(item => item.path), ["a10.pdf"]);
    const time = value => Date.parse(value) / 1000;
    assert.deepEqual((await folders.scan(id, { recursive: true, after: time("2026-02-01T00:00:00Z"), before: time("2026-04-01T00:00:00Z") })).files.map(item => item.path).sort(), ["a2.PDF", "发票/三月.pdf"].sort());
    assert.deepEqual((await folders.scan(id, { recursive: true, query: "发票" })).files.map(item => item.path), ["发票/三月.pdf"]);
    assert.deepEqual((await folders.scan(id, { dir: "发票" })).files.map(item => item.path), ["发票/三月.pdf"]);
    assert.ok(!JSON.stringify([top, pdf, folders.list()]).includes(home));
    await assert.rejects(folders.scan(id, {}, {}, () => false), /登录状态/);
  });

  test("不能越出文件夹：上级目录、绝对路径、符号链接与隐藏文件都拒绝", async () => {
    const { home, root, open } = make(), folders = open(), { id } = folders.add(root);
    for (const value of ["../秘密.txt", "发票/../../秘密.txt", "/秘密.txt", "a\\b", ".hidden", "", "发票", "没有.pdf", path.join(home, "秘密.txt")])
      assert.throws(() => folders.resolve(id, [value]), undefined, value);
    await assert.rejects(folders.scan(id, { dir: ".." }));
    assert.throws(() => folders.resolve("000000000000", ["a2.PDF"]), /没有允许/);
    assert.deepEqual(folders.resolve(id, ["发票/三月.pdf"]).map(({ local, size }) => [local, size]), [[path.join(root, "发票", "三月.pdf"), 30]]);
    if (process.platform !== "win32") {
      fs.symlinkSync(home, path.join(root, "外面")); fs.symlinkSync(path.join(home, "秘密.txt"), path.join(root, "链接.txt"));
      const all = await folders.scan(id, { recursive: true });
      assert.ok(!all.files.some(item => /秘密|链接/.test(item.path)) && !all.folders.includes("外面/"));
      assert.throws(() => folders.resolve(id, ["外面/秘密.txt"]));
      assert.throws(() => folders.resolve(id, ["链接.txt"]));
    }
  });

  test("范围太大或属于系统、应用的位置不能选；移除后立即失效，重启后保留", async () => {
    const { home, root, open, file } = make(), folders = open();
    fs.mkdirSync(path.join(home, ".ssh")); fs.mkdirSync(path.join(home, "Library", "Mail"), { recursive: true });
    for (const value of [path.parse(home).root, path.dirname(home), home, path.join(home, ".ssh"), path.join(home, "Library", "Mail"), path.join(home, "应用"), path.join(home, "秘密.txt")])
      assert.throws(() => folders.add(value), undefined, value);
    const { id } = folders.add(root), again = open();
    assert.equal(again.list()[0].id, id);
    fs.renameSync(root, root + "2");
    assert.equal(again.list()[0].available, false);
    await assert.rejects(again.scan(id, {}), /打不开/);
    fs.renameSync(root + "2", root);
    again.remove(id);
    await assert.rejects(again.scan(id, {}), /没有允许/);
    assert.deepEqual(open().list(), []);
    fs.writeFileSync(file, "{坏"); assert.deepEqual(open().list(), []);
  });
});

describe("本机 MCP 服务", () => {
  // 供其他 AI 应用使用的本机 MCP 服务（desktop/src/mcp/，docs/mcp-design.md）：只接受本机的授权请求，两代协议，
  // 转发脚本按行收发，知识库参数逐项核对，错误说明不带本机路径。
  const bridge = new URL("../dist/mcp/bridge.cjs", import.meta.url), V = "io.modelcontextprotocol/protocolVersion";
  const meta = { [V]: "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "claude", title: "Claude" } };
  const ok = text => ({ content: [{ type: "text", text }], isError: false });
  let ports = 47700 + process.pid % 1000;

  function setup(t, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-mcp-")), seen = [];
    const server = new McpServer({ dir, bridge, bridgeDir: path.join(dir, "shared"), command: process.execPath, version: "1.0.0", log: () => undefined, port: ports += 20,
      files: { tools: async () => [{ name: "search_files", description: "", inputSchema: {} }], call: async (name, args) => { seen.push([name, args]); return name === "search_files" ? ok("找到") : null; } },
      knowledge: knowledgeSource({ available: async () => 1, run: async value => { seen.push(value); return { passages: [{ path: "/书/手册.pdf", page: 3 }] }; } }), ...options });
    t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { server, dir, seen };
  }
  // Node 的 fetch 不允许设置 Host，所以直接用 http。
  const send = (url, headers, body, method = "POST") => new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers }, response => { let text = ""; response.on("data", part => text += part).on("end", () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null })); });
    request.on("error", reject); request.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  const rpc = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params });

  test("默认关闭；开启后只接受带连接密钥的本机请求", async t => {
    const { server, dir } = setup(t);
    await server.start();
    assert.deepEqual([server.state().enabled, server.state().running, fs.existsSync(path.join(dir, "mcp.json"))], [false, false, false]);
    const state = await server.save({ enabled: true }), auth = { authorization: "Bearer " + state.token };
    assert.equal(state.running, true);
    assert.match(state.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "mcp.json")).mode & 0o777, 0o600);
    assert.equal((await send(state.url, auth, rpc("ping"))).status, 200);
    for (const [headers, status] of [[{}, 401], [{ authorization: "Bearer x" }, 401], [{ ...auth, origin: "https://evil.example" }, 403], [{ ...auth, origin: "null" }, 403], [{ ...auth, host: "evil.example" }, 403]])
      assert.equal((await send(state.url, headers, rpc("ping"))).status, status, JSON.stringify(headers));
    assert.equal((await send(state.url, auth, "", "GET")).status, 405);
    assert.equal((await send(state.url, auth, "x".repeat(1024 * 1024 + 1)).catch(() => ({ status: 413 }))).status, 413);
    const renewed = await server.save({ renew: true });
    assert.equal((await send(state.url, auth, rpc("ping"))).status, 401, "换了密钥，旧的立即失效");
    assert.equal((await send(state.url, { authorization: "Bearer " + renewed.token }, rpc("ping"))).status, 200);
    await server.save({ enabled: false });
    await assert.rejects(send(state.url, auth, rpc("ping")));
  });

  test("两代协议都能列出并调用工具，关闭某一类后立即不提供", async t => {
    const { server, seen } = setup(t), state = await server.save({ enabled: true }), auth = { authorization: "Bearer " + state.token };
    const old = async (method, params, id) => (await send(state.url, auth, rpc(method, params, id))).body;
    const hello = await old("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code" } });
    assert.deepEqual([hello.result.protocolVersion, hello.result.serverInfo.name, /knowledge_search/.test(hello.result.instructions)], ["2025-06-18", "tessera", true]);
    assert.deepEqual(await send(state.url, auth, rpc("notifications/initialized", {}, null)), { status: 202, body: null });
    assert.deepEqual((await old("tools/list")).result.tools.map(item => item.name), ["knowledge_search", "knowledge_read", "knowledge_files", "search_files"]);
    assert.equal((await old("tools/call", { name: "search_files", arguments: { query: "合同" } })).result.content[0].text, "找到");
    assert.equal(server.state().used.name, "claude-code");
    assert.equal((await old("tools/call", { name: "没有" })).error.code, -32602);
    const now = (method, params = {}, extra = {}) => send(state.url, { ...auth, "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...extra }, rpc(method, { ...params, _meta: meta }));
    assert.equal((await now("server/discover")).body.result.supportedVersions[0], "2026-07-28");
    const call = await now("tools/call", { name: "knowledge_search", arguments: { terms: ["年假"] } }, { "mcp-name": "=?base64?" + Buffer.from("knowledge_search").toString("base64") + "?=" });
    assert.deepEqual([call.body.result.resultType, JSON.parse(call.body.result.content[0].text).passages[0].page, server.client], ["complete", 3, "Claude"]);
    assert.deepEqual(seen.at(-1).terms, ["年假"]);
    assert.deepEqual([(await now("tools/call", { name: "search_files" })).body.error.code, (await now("prompts/list")).status, (await now("tools/list", {}, { "mcp-protocol-version": "2025-06-18" })).body.error.code], [-32020, 404, -32020]);
    await server.save({ knowledge: false });
    assert.deepEqual((await old("tools/list")).result.tools.map(item => item.name), ["search_files"]);
    assert.equal((await old("tools/call", { name: "knowledge_search", arguments: { terms: ["年假"] } })).error.code, -32602);
  });

  test("读取途中关闭权限、更换密钥或停止服务，内容都不会交出去；仍允许的来源不受影响", async t => {
    let begun, release;
    const slow = { tools: async () => [], call: async name => { if (name !== "slow") return null; begun(); await new Promise(resolve => { release = resolve; }); return ok("机密正文"); } };
    const quick = { tools: async () => [], call: async name => name === "quick" ? ok("可以读") : null };
    for (const [change, expected] of [[{ files: false }, /关闭这项读取权限/], [{ renew: true }, /密钥已更换/], [{ enabled: false }, /断开/], [{ knowledge: false }, /机密正文/]]) {
      const { server } = setup(t, { files: slow, knowledge: quick }), state = await server.save({ enabled: true });
      const headers = token => ({ authorization: "Bearer " + token, connection: "close" });
      const started = new Promise(resolve => { begun = resolve; });
      const pending = send(state.url, headers(state.token), rpc("tools/call", { name: "slow" })).then(value => JSON.stringify(value.body), () => "断开");
      await started;
      const next = await server.save(change);
      release();
      assert.match(await pending, expected, JSON.stringify(change));
      if (change.files === false) {
        assert.equal(server.state().used, null, "没有交出内容就不算读取过");
        assert.equal((await send(state.url, headers(next.token), rpc("tools/call", { name: "quick" }))).body.result.content[0].text, "可以读");
        assert.equal(server.state().used.source, "knowledge");
        // 重新打开后的新请求照常返回。
        await server.save({ files: true });
        const again = new Promise(resolve => { begun = resolve; }), value = send(state.url, headers(next.token), rpc("tools/call", { name: "slow" }));
        await again; release();
        assert.equal((await value).body.result.content[0].text, "机密正文");
      }
    }
  });

  test("端口被占用时换下一个并记住；设置损坏时按关闭处理", async t => {
    const { server, dir } = setup(t), first = Number(new URL(server.state().url).port);
    const other = http.createServer().listen(first, "127.0.0.1"); await new Promise(resolve => other.once("listening", resolve)); t.after(() => other.close());
    assert.equal(Number(new URL((await server.save({ enabled: true })).url).port), first + 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "mcp.json"), "utf8")).port, first + 1);
    await server.close();
    fs.writeFileSync(path.join(dir, "mcp.json"), "{坏");
    assert.equal(setup(t, { dir }).server.state().enabled, false);
  });

  test("转发脚本按行收发，AI 应用的配置里没有密钥；应用关闭或换账号时说明原因", async t => {
    const { server } = setup(t), state = await server.save({ enabled: true });
    assert.ok(!JSON.stringify(state.args).includes(state.token));
    const run = async lines => {
      const child = spawn(state.command, state.args, { stdio: ["pipe", "pipe", "inherit"] }); let out = "";
      child.stdout.on("data", part => out += part);
      child.stdin.end(lines.map(line => (typeof line === "string" ? line : JSON.stringify(line)) + "\n").join(""));
      await new Promise(resolve => child.once("close", resolve));
      return Object.fromEntries(out.trim().split("\n").map(line => { const value = JSON.parse(line); return [value.id, value]; }));
    };
    const answers = await run([rpc("initialize", { protocolVersion: "2025-11-25" }, "a"), rpc("notifications/initialized", {}, null), rpc("tools/call", { name: "search_files", arguments: { query: "多行\n文字" } }, 2),
      rpc("tools/call", { name: "knowledge_search", arguments: { terms: ["年假"] }, _meta: meta }, 3), "坏"]);
    assert.deepEqual([answers.a.result.protocolVersion, answers[2].result.content[0].text, answers[3].result.resultType, answers.undefined.error.code], ["2025-11-25", "找到", "complete", -32700]);
    await server.save({ enabled: false });
    assert.match((await run([rpc("tools/call", { name: "search_files" }, 4)]))[4].result.content[0].text, /没有开启/);
    assert.match((await run([rpc("initialize", {}, 5)]))[5].error.message, /设置 → 文件助手/);
  });

  test("知识库参数只取认识的字段；内部错误不带路径", async () => {
    assert.deepEqual(knowledgeInput("knowledge_read", { path: "/书/手册.pdf", page: 3, line: 1 }), { name: "knowledge_read", key: "书/手册.pdf", page: 3 });
    assert.deepEqual(knowledgeInput("knowledge_read", { path: "a", offset: 9, page: 3 }), { name: "knowledge_read", key: "a", offset: 9 });
    for (const [name, args] of [["knowledge_search", {}], ["knowledge_search", { terms: ["一"] }], ["knowledge_search", { terms: ["年假"], ids: ["x"] }], ["knowledge_search", { terms: ["年假"], limit: 99 }],
      ["knowledge_read", {}], ["knowledge_read", { path: "/" }], ["knowledge_read", { path: "a", page: "3" }], ["knowledge_files", { offset: -1 }]]) assert.throws(() => knowledgeInput(name, args), undefined, JSON.stringify(args));
    const failing = message => knowledgeSource({ available: async () => 1, run: async () => { throw new Error(message); } }).call("knowledge_files", {});
    assert.match((await failing("ENOENT /Users/a/x")).content[0].text, /暂时不可用/);
    assert.equal((await failing("用户拒绝了这次查询")).content[0].text, "用户拒绝了这次查询");
    assert.deepEqual(await knowledgeSource({ available: async () => 0, run: async () => ({}) }).tools(), []);
  });

  test("文件工具由服务器执行；旧服务器没有接口时不提供", async () => {
    const calls = [], reply = (status, body) => new Response(JSON.stringify(body), { status });
    const source = fileSource(async (route, init) => { calls.push([route, init]); return route.endsWith("/tools") ? reply(200, { tools: [{ name: "list_folder" }] }) : reply(200, ok("好")); }, "csrf");
    assert.equal((await source.tools()).length, 1); await source.tools(); assert.equal(calls.length, 1, "短时间内不重复读取");
    assert.equal((await source.call("list_folder", { path: "/" })).content[0].text, "好");
    assert.equal(calls[1][1].headers["x-csrf-token"], "csrf");
    assert.equal(await source.call("knowledge_search", {}), null);
    const missing = fileSource(async () => reply(404, {}), "csrf");
    assert.deepEqual(await missing.tools(), []);
    assert.match((await fileSource(async () => reply(401, {}), "c").call("list_folder", {})).content[0].text, /重新登录/);
    assert.match((await fileSource(async () => { throw new Error("x"); }, "c").call("list_folder", {})).content[0].text, /连接不到/);
  });
});

describe("tessera:// 链接", () => {
  // tessera:// 链接（docs/desktop-client-design.md §4.9 [2]）：解析、校验、生成与命令行参数。
  const SERVER = "https://drive.example.com";

  test("打开文件或文件夹：生成后能解析回来（中文与空格）", () => {
    for (const path of ["", "文档/", "文档/会议 纪要.md", "a/b/c.txt"]) {
      const link = buildOpenLink(SERVER + "/some/page", path);
      assert.ok(link.startsWith("tessera://open?"));
      assert.deepEqual(parseLink(link), { kind: "open", server: SERVER, path });
    }
  });

  test("分享：生成与解析", () => {
    const link = buildShareLink("http://127.0.0.1:8100", "AbC_def-1234");
    assert.equal(link, "tessera://share/AbC_def-1234?server=http%3A%2F%2F127.0.0.1%3A8100");
    assert.deepEqual(parseLink(link), { kind: "share", server: "http://127.0.0.1:8100", token: "AbC_def-1234" });
  });

  test("不可信输入一律拒绝", () => {
    const bad = [
      "https://drive.example.com/s/abc",
      "tessera://open?path=a.txt",
      "tessera://open?server=javascript:alert(1)&path=a.txt",
      "tessera://open?server=file:///etc&path=a.txt",
      "tessera://open?server=https://user:pw@drive.example.com&path=a.txt",
      "tessera://open?server=https://drive.example.com&path=/etc/passwd",
      "tessera://open?server=https://drive.example.com&path=a/../../b",
      "tessera://open?server=https://drive.example.com&path=a//b",
      "tessera://open?server=https://drive.example.com&path=.tgdrive/private/x",
      "tessera://open?server=https://drive.example.com&path=a%00b",
      "tessera://share/short?server=https://drive.example.com",
      "tessera://share/bad$token1?server=https://drive.example.com",
      "tessera://delete?server=https://drive.example.com&path=a",
      "tessera://share/abcdefgh/extra?server=https://drive.example.com",
      "tessera://open?server=https://drive.example.com&path=" + "a".repeat(9000),
    ];
    for (const link of bad) assert.equal(parseLink(link), null, link);
    assert.throws(() => buildOpenLink(SERVER, "../x"));
    assert.throws(() => buildOpenLink("ftp://x", "a"));
  });

  test("同一台服务器只比较来源；命令行里找出链接", () => {
    assert.ok(sameServer("https://drive.example.com", "https://drive.example.com/"));
    assert.ok(sameServer("HTTPS://Drive.Example.com:443", "https://drive.example.com"));
    assert.ok(!sameServer("https://drive.example.com", "http://drive.example.com"));
    assert.ok(!sameServer(null, SERVER));
    assert.equal(findLink(["C:\\Tessera.exe", "--flag", "tessera://open?server=x"]), "tessera://open?server=x");
    assert.equal(findLink(["electron", "."]), null);
  });

  test("下载链接：带来链接或 curl 命令与保存位置，由用户在新建对话框里确认", () => {
    const input = "curl 'https://cdn.example.com/a.m3u8' -L \\\n  -H 'Referer: https://example.com/'";
    const link = `tessera://download?${new URLSearchParams({ server: "http://127.0.0.1:8100/", input, path: "视频/" })}`;
    assert.deepEqual(parseLink(link), { kind: "download", server: "http://127.0.0.1:8100", input, path: "视频/", private: false });
    const privateLink = `tessera://download?${new URLSearchParams({ server: "http://127.0.0.1:8100", input: "https://www.youtube.com/watch?v=abc", path: "x/", private: "1" })}`;
    assert.deepEqual(parseLink(privateLink), { kind: "download", server: "http://127.0.0.1:8100", input: "https://www.youtube.com/watch?v=abc", path: "", private: true });
    for (const bad of [
      { input: "" },
      { input: "https://a.example/x\u0000" },
      { input: "x".repeat(24001) },
      { input: "https://a.example/v.m3u8", path: "../etc/" },
      { input: "https://a.example/v.m3u8", path: ".tgdrive/private/" },
      { input: "https://a.example/v.m3u8", path: "视频" },
    ]) assert.equal(parseLink(`tessera://download?${new URLSearchParams({ server: "http://127.0.0.1:8100", ...bad })}`), null, JSON.stringify(bad).slice(0, 80));
  });

  test("抓取脚本唤起链接只接受一次性编号和挑战", () => {
    const id = "a".repeat(64), challenge = "A".repeat(43);
    const valid = `id=${id}&challenge=${challenge}`;
    assert.deepEqual(parseLink(`tessera://download-handoff?${valid}`), { kind: "download-handoff", id, challenge });
    assert.equal(parseLink(`tessera://download-handoff?${valid}&input=unused`), null);
    assert.equal(parseLink(`tessera://download-handoff?${valid}&id=${id}`), null);
    assert.equal(parseLink(`tessera://download-handoff?id=${id}`), null);
    assert.equal(parseLink(`tessera://download-handoff?${valid}B`), null);
    assert.equal(parseLink(`tessera://download-handoff?${valid}#extra`), null);
  });
});

describe("抓取脚本交接 Cookie", () => {
  const sha = value => createHash("sha256").update(value, "ascii").digest("hex");
  const server = "https://drive.example.com";
  const input = "curl 'https://x.com/example/status/1234' -L \\\n  -H 'Referer: https://x.com/'";
  const cookies = "auth_token=synthetic-cookie; ct0=synthetic-csrf";
  function offer() {
    const secret = randomBytes(32).toString("base64url");
    const id = sha(secret), challenge = randomBytes(32).toString("base64url");
    return { id, challenge, secret, link: parseLink(`tessera://download-handoff?id=${id}&challenge=${challenge}`) };
  }

  function seal({ id, challenge, secret }, value = {}) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(challenge, "base64url"), iv);
    cipher.setAAD(Buffer.from(id, "ascii"));
    const plaintext = JSON.stringify({ secret, server, input, path: "视频/", private: false, cookies, ...value });
    const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { id, iv: iv.toString("base64url"), sealed: sealed.toString("base64url") };
  }

  async function setup(t) {
    let now = Date.now();
    let ready = false;
    const received = [];
    const handoff = new GrabberHandoff({ port: 0, now: () => now, ready: () => ready, deliver: link => {
      if (!sameServer(link.server, server)) return false;
      received.push(link);
      return true;
    } });
    t.after(() => handoff.close());
    const pending = offer();
    handoff.register(pending.link);
    for (let tries = 0; !handoff.address && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 10));
    const address = handoff.address;
    assert.equal(address.address, "127.0.0.1");
    const send = (data, { path = "/v1/download-handoff", method = "POST", headers = {} } = {}) => new Promise((resolve, reject) => {
      const body = JSON.stringify(data);
      const req = request({
        hostname: "127.0.0.1", port: address.port, path, method, headers: {
          "Content-Type": "application/json", "X-Tessera-Handoff": "1", "Content-Length": Buffer.byteLength(body), ...headers,
        },
      }, res => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
      });
      req.on("error", reject);
      req.end(body);
    });
    return { handoff, pending, send, received, ready: () => { ready = true; }, expire: () => { now += 60_001; } };
  }

  test("本机准备状态验证挑战，交付参数只消费一次", async t => {
    const { handoff, pending, send, received, ready } = await setup(t);
    const poll = { path: "/v1/download-handoff/ready" };
    assert.equal((await send({ id: pending.id }, poll)).status, 404);
    ready();
    assert.equal((await send({ id: offer().id }, poll)).status, 404);
    const response = await send({ id: pending.id }, poll);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text), { ready: true, proof: sha("tessera-grabber-ready:" + pending.challenge) });
    assert.equal(response.headers["access-control-allow-origin"], undefined);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal((await send(seal(pending, { private: true }))).status, 204);
    assert.deepEqual(received, [{ kind: "download", server, input, path: "视频/", private: true, handoff: true, cookies }]);
    handoff.register(pending.link);
    assert.equal((await send(seal(pending))).status, 404);
    assert.equal(received.length, 1);
  });

  test("本机交接拒绝无效来源、篡改、错密钥、重放与过期", async t => {
    const { handoff, pending, send, received, ready, expire } = await setup(t);
    ready();
    const body = seal(pending);
    assert.equal((await send(body, { headers: { Host: "other.example" } })).status, 400);
    assert.equal((await send(body, { method: "OPTIONS" })).status, 405);
    assert.equal((await send(body, { headers: { "X-Tessera-Handoff": "" } })).status, 415);
    const other = offer();
    assert.equal((await send(seal({ ...pending, challenge: other.challenge }))).status, 400);
    assert.equal((await send(seal(pending, { secret: other.secret }))).status, 400);
    assert.equal((await send({ ...body, iv: "A".repeat(16) })).status, 400);
    assert.equal((await send(seal(pending, { path: "../outside/" }))).status, 400);
    assert.equal((await send(seal(pending, { path: ".tgdrive/private/", private: true }))).status, 400);
    assert.equal((await send(seal(pending, { path: "C:\\Users\\", private: true }))).status, 400);
    assert.equal((await send({ ...body, sealed: "A".repeat(256 * 1024) })).status, 413);
    assert.equal((await send(seal(pending, { server: "https://other.example" }))).status, 409);
    assert.equal((await send(body)).status, 404);
    handoff.register(other.link);
    expire();
    assert.equal((await send(seal(other))).status, 404);
    assert.deepEqual(received, []);
  });
});
