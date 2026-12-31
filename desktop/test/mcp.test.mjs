// 供其他 AI 应用使用的本机 MCP 服务（desktop/src/mcp/，docs/mcp-design.md）：只接受本机的授权请求，两代协议，
// 转发脚本按行收发，知识库参数逐项核对，错误说明不带本机路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { McpServer } from "../dist/mcp/server.js";
import { fileSource, knowledgeInput, knowledgeSource } from "../dist/mcp/sources.js";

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
