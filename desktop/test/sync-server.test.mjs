// 文件夹同步对接真实服务器（src/tgdrive/folder_sync.py）：确认测试用的模拟云端与它规则一致。没有 Python 环境时跳过。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { SyncEngine } from "../dist/sync/engine.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), python = path.join(repo, ".venv-net/bin/python");

test("两台电脑经真实服务器同步", { skip: !fs.existsSync(python) && "没有 Python 环境" }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-sync-server-"));
  const server = spawn(python, [path.join(repo, "desktop/test/support/sync_server.py"), path.join(dir, "data")], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => { server.kill(); await new Promise(resolve => server.once("exit", resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = JSON.parse(await new Promise((resolve, reject) => { server.stdout.once("data", data => resolve(String(data))); server.once("exit", () => reject(new Error("服务器没有启动"))); }));
  const url = `http://127.0.0.1:${port}`;
  let login; for (let i = 0; !login; i++) { try { login = await fetch(url + "/api/auth/v1/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice@example.com", password: "alice password" }) }); } catch (error) { if (i > 50) throw error; await new Promise(resolve => setTimeout(resolve, 100)); } }
  assert.equal(login.status, 200); const cookie = login.headers.getSetCookie()[0].split(";")[0];
  const upstream = (route, init = {}) => fetch(url + route, { ...init, duplex: "half", headers: { ...init.headers, cookie } });
  const me = await (await upstream("/api/auth/v1/me")).json();
  const api = async (route, body, method = "POST", headers = {}) => (await upstream("/api/user/v1" + route, { method, headers: { "x-csrf-token": me.csrf_token, "content-type": "application/json", ...headers }, body })).json();
  const machine = name => {
    const root = path.join(dir, name), bin = path.join(dir, name + "-bin"); fs.mkdirSync(root); fs.mkdirSync(bin); let count = 0;
    const engine = new SyncEngine({ id: "pair", local: root, remote: "公司 工作/", mode: "two-way", db: path.join(dir, name + ".db"), upstream, quiet: () => 0, cloud: { multipart: 20 * 1024 * 1024 },
      trash: async file => fs.renameSync(file, path.join(bin, `${++count}`)) });
    t.after(() => engine.close());
    return { root, engine, write: (key, data) => { fs.mkdirSync(path.dirname(path.join(root, key)), { recursive: true }); fs.writeFileSync(path.join(root, key), data); }, read: key => fs.readFileSync(path.join(root, key)),
      list: () => fs.readdirSync(root, { recursive: true }).filter(key => !key.startsWith(".tessera-sync")).map(key => key.normalize("NFC").split(path.sep).join("/")).sort(),
      sync: async (status = "synced") => { const outcome = await engine.sync(); assert.equal(outcome.status, status, JSON.stringify(outcome)); return outcome; } };
  };
  const a = machine("a"), b = machine("b"), big = Buffer.alloc(33 * 1024 * 1024, 7); big.writeUInt32BE(123, 20_000_000);
  a.write("合同/报告 #1 100%.docx", "原稿"); a.write("图纸/大图.dwg", big); a.write("空文件.txt", ""); a.write("Cafe\u0301.txt", "nfd"); fs.mkdirSync(path.join(a.root, "空"));
  for (let i = 0; i < 30; i++) a.write(`代码/${i}.ts`, `export const n = ${i};\n`.repeat(4000));
  await a.sync(); await b.sync();
  assert.deepEqual(b.list(), a.list()); assert(b.read("图纸/大图.dwg").equals(big)); assert(fs.statSync(path.join(b.root, "空")).isDirectory());
  // 修改、删除、整个文件夹移动。
  b.write("合同/报告 #1 100%.docx", "家里改的"); fs.renameSync(path.join(b.root, "图纸"), path.join(b.root, "设计")); fs.rmSync(path.join(b.root, "空文件.txt"));
  await b.sync(); await a.sync(); assert(a.engine.activity().some(item => item.kind === "move" && item.path === "设计/大图.dwg") && b.engine.activity().some(item => item.kind === "move"), "改名按移动处理");
  assert.deepEqual(a.list(), b.list()); assert.equal(String(a.read("合同/报告 #1 100%.docx")), "家里改的"); assert(a.read("设计/大图.dwg").equals(big));
  // 冲突：后同步的一方另存。
  a.write("合同/报告 #1 100%.docx", "甲"); b.write("合同/报告 #1 100%.docx", "乙的版本"); await a.sync(); await b.sync("attention"); await a.sync();
  assert.deepEqual(a.list(), b.list()); assert.equal(String(b.read("合同/报告 #1 100%.docx")), "甲"); assert(a.list().some(key => /^合同\/报告 #1 100% \(冲突 [\d-]+ [\d.]+\)\.docx$/.test(key)));
  for (const item of b.engine.state.conflicts()) b.engine.state.resolveConflict(item.id);
  // 网页端的操作也会到达；整个文件夹删除后可以整体还原。
  await api("/move", JSON.stringify({ from: "公司 工作/设计/", to: "公司 工作/归档/" })); await a.sync(); assert(a.list().includes("归档/大图.dwg") && !a.list().includes("设计"));
  fs.rmSync(path.join(a.root, "归档"), { recursive: true }); await a.sync(); await b.sync(); assert(!b.list().includes("归档"));
  const entry = (await api("/trash", undefined, "GET")).items.find(item => item.is_folder && item.path === "公司 工作/归档/"); assert(entry);
  await api("/trash/restore", JSON.stringify({ ids: [entry.id] })); await b.sync(); assert(b.read("归档/大图.dwg").equals(big));
  // 大量删除先确认。
  fs.rmSync(path.join(a.root, "代码"), { recursive: true }); const held = (await a.sync("attention")).held.remote; assert.equal(held.length, 30);
  a.engine.approve("remote", held); await a.sync(); assert.equal((await b.sync("attention")).held.local.length, 30);
});

/**
 * 连续使用：两台电脑和网页端随机增删改、改名、断网，中途服务器被强制结束后重启，最后三边必须一致，写过的内容不能凭空消失。
 * 默认跑几秒；发布前用 SYNC_SOAK=<秒数> 跑久一些，SYNC_SOAK_SEED 重现某一次。
 */
test("连续使用：随机操作加服务器意外重启，最终三边一致", { skip: !fs.existsSync(python) && "没有 Python 环境" }, async t => {
  const seconds = Number(process.env.SYNC_SOAK) || 5, seed = Number(process.env.SYNC_SOAK_SEED) || Date.now() % 1e9, dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-sync-soak-"));
  let state = seed; const pick = n => { state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0; return ((state ^ state >>> 13) >>> 0) % n; };
  let server, port = 0, cookie = "", csrf = "";
  const start = async () => {
    server = spawn(python, [path.join(repo, "desktop/test/support/sync_server.py"), path.join(dir, "data"), String(port)], { stdio: ["ignore", "pipe", "inherit"] });
    ({ port } = JSON.parse(await new Promise((resolve, reject) => { server.stdout.once("data", data => resolve(String(data))); server.once("exit", () => reject(new Error("服务器没有启动"))); })));
    for (let i = 0; ; i++) try {
      const login = await fetch(`http://127.0.0.1:${port}/api/auth/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice@example.com", password: "alice password" }) });
      assert.equal(login.status, 200); cookie = login.headers.getSetCookie()[0].split(";")[0]; csrf = (await (await upstream("/api/auth/v1/me")).json()).csrf_token; return;
    } catch (error) { if (i > 50) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
  };
  const kill = () => new Promise(resolve => { server.once("exit", resolve); server.kill("SIGKILL"); });
  const upstream = (route, init = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, duplex: "half", headers: { ...init.headers, cookie } });
  const engines = []; t.after(async () => { for (const engine of engines) engine.close(); await kill(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await start();
  const web = (route, method, body, headers = {}) => upstream("/api/user/v1" + route, { method, headers: { "x-csrf-token": csrf, "content-type": "application/json", ...headers }, body });
  const files = root => fs.readdirSync(root, { recursive: true }).filter(key => !key.startsWith(".tessera-sync")).map(key => key.split(path.sep).join("/")).sort();
  const machines = ["a", "b"].map(name => {
    const root = path.join(dir, name), bin = path.join(dir, name + "-bin"); fs.mkdirSync(root); fs.mkdirSync(bin); let count = 0;
    const engine = new SyncEngine({ id: "pair", local: root, remote: "长跑/", mode: "two-way", db: path.join(dir, name + ".db"), upstream, quiet: () => 0, backoff: () => 0, cloud: { retries: 1, retryDelay: 5 },
      trash: async file => fs.renameSync(file, path.join(bin, `${++count}`)) });
    engines.push(engine); return { root, bin, engine };
  });
  const names = ["说明.txt", "方案/一.md", "方案/二.md", "方案/附件/图.bin", "代码/a.ts", "代码/b.ts"], folders = ["方案", "方案/附件", "代码"], log = [];
  const end = Date.now() + seconds * 1000; let restarts = 0, rounds = 0, serial = 0;
  while (Date.now() < end || restarts < 1) {
    const machine = machines[pick(2)], name = names[pick(names.length)], file = path.join(machine.root, name), action = pick(16); rounds++; log.push(`${machine === machines[0] ? "a" : "b"}${action} ${name}`);
    try {
      if (action < 5) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `第 ${++serial} 次内容`.repeat(1 + pick(400))); }
      else if (action === 5) fs.rmSync(file, { force: true });
      else if (action === 6) { const from = path.join(machine.root, folders[pick(3)]), to = from + "-改"; if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to); else if (fs.existsSync(to) && !fs.existsSync(from)) fs.renameSync(to, from); }
      else if (action === 7) await (await web(`/files?path=${encodeURIComponent("长跑/" + name)}`, "PUT", `网页 ${++serial}`, { "content-type": "text/plain" })).arrayBuffer();
      else if (action === 8) await (await web("/delete", "POST", JSON.stringify({ paths: ["长跑/" + name] }))).arrayBuffer();
      // 传输途中强制结束服务器，再重新启动。
      else if (action === 9 && (restarts < 1 || !pick(6))) { const running = machine.engine.sync().catch(() => null); await new Promise(resolve => setTimeout(resolve, pick(40))); await kill(); await running; await start(); restarts++; }
      else await machine.engine.sync();
    } catch (error) { if (!["ENOTDIR", "EEXIST", "EISDIR", "ENOENT"].includes(error.code)) throw error; }
  }
  for (let round = 0; round < 12; round++) for (const { engine } of machines) { const { held } = await engine.sync(); for (const side of ["local", "remote"]) if (held?.[side]?.length) engine.approve(side, held[side]); }
  const hint = `种子 ${seed}，最后的操作：${log.slice(-40).join("、")}`, [a, b] = machines.map(({ root }) => files(root));
  assert.deepEqual(a, b, `两台电脑不一致：${hint}`);
  for (const key of a) { const [x, y] = machines.map(({ root }) => path.join(root, key)); if (fs.statSync(x).isFile()) assert(fs.readFileSync(x).equals(fs.readFileSync(y)), `内容不同 ${key}：${hint}`); }
  const listed = await (await web("/sync/list", "POST", JSON.stringify({ root: "长跑/" }))).json(), cloud = listed.entries.map(item => item.key.replace(/^长跑\//, "")).filter(key => key && !key.endsWith("/")).sort();
  assert.deepEqual(cloud, a.filter(key => fs.statSync(path.join(machines[0].root, key)).isFile()), `与云端不一致：${hint}`);
  t.diagnostic(`种子 ${seed}：${rounds} 步，服务器重启 ${restarts} 次，剩余 ${a.length} 项`);
});
