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
