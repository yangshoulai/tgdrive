// 只在隔离目录中操作合成文件。下载、系统密钥保管和上传用替身，不连接真实账号。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OpenManager } from "../dist/open.js";
import { recoverOpenFiles } from "../dist/open-storage.js";
import { TierKeys, BLOCK_SIZE } from "../dist/engine/crypto.js";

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
