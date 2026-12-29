// 文件夹同步（docs/folder-sync-design.md §14）：对比表、误删保护、冲突、随机双机与强制中断。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { SyncEngine } from "../dist/sync/engine.js";
import { Ignore } from "../dist/sync/ignore.js";
import { caseClashes, conflictName, isConflictCopy, unsupportedName } from "../dist/sync/names.js";
import { MAX_PAIRS, checkPair } from "../dist/sync/pairs.js";
import { planDir, planFile, tooManyDeletes } from "../dist/sync/plan.js";
import { MockCloud } from "./support/sync-cloud.mjs";
import { replaceSync as rename } from "../dist/replace.js";

// 全部测试结束后再删：Windows 不能删除仍打开着的数据库，清理失败会跳过后面的关闭步骤，进程就不会退出。
const dirs = []; after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-sync-")); dirs.push(dir); return dir; };
const walk = (dir, base = "") => Object.fromEntries(fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap(entry => {
  const key = base + entry.name;
  if (key === ".tessera-sync") return [];
  return entry.isDirectory() ? [[key + "/", null], ...Object.entries(walk(dir, key + "/"))] : [[key, fs.readFileSync(path.join(dir, key), "utf8")]];
}).sort((a, b) => a[0] < b[0] ? -1 : 1));
const sorted = value => Object.fromEntries(Object.entries(value).sort((a, b) => a[0] < b[0] ? -1 : 1));

/** 一台电脑。 */
class Machine {
  constructor(dir, cloud, options = {}) {
    this.root = path.join(dir, "files"); this.bin = path.join(dir, "bin"); this.db = path.join(dir, "state.db"); this.cloud = cloud; this.options = options; this.trashed = 0;
    fs.mkdirSync(this.root, { recursive: true }); fs.mkdirSync(this.bin, { recursive: true }); this.open();
  }
  open() {
    this.engine = new SyncEngine({ id: "pair", local: this.root, remote: "work/", mode: "two-way", db: this.db, upstream: this.cloud.upstream, quiet: () => 0, backoff: () => 0,
      cloud: { retryDelay: 1, retries: 1 }, trash: async file => rename(file, path.join(this.bin, `${++this.trashed}-${path.basename(file)}`)), ...this.options });
  }
  restart(options = {}) { this.engine.close(); Object.assign(this.options, options); this.open(); }
  write(key, text) { const file = path.join(this.root, key); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  remove(key) { fs.rmSync(path.join(this.root, key), { recursive: true }); }
  tree() { return walk(this.root); }
  contents() { return [...Object.values(walk(this.root)), ...Object.values(walk(this.bin))].filter(item => item !== null); }
  async sync(status = "synced") { const outcome = await this.engine.sync(); assert.equal(outcome.status, status, JSON.stringify(outcome)); return outcome; }
}
const setup = (t, options, cloud = new MockCloud()) => { const machine = new Machine(temp(t), cloud, options); t.after(() => machine.engine.close()); return machine; };
const pair = (t, options) => { const cloud = new MockCloud(); return { cloud, a: setup(t, { ...options }, cloud), b: setup(t, { ...options }, cloud) }; };

test("对比表：两种模式下的每一种组合", () => {
  const base = { size: 1, mtime: 1, ctime: 1, etag: "e", fingerprint: "f", origin: "up" }, same = { state: "same" }, gone = { state: "absent" }, changed = { state: "changed", size: 2, fingerprint: "l" };
  const unchanged = { size: 1, etag: "e", fingerprint: "f", modified: 1 }, edited = { size: 2, etag: "x", fingerprint: "r", modified: 1 }, equal = { size: 2, etag: "x", fingerprint: "l", modified: 1 };
  const rows = [
    // 本地、基线、云端、双向、仅上传、仅上传并同步删除
    [changed, base, unchanged, "upload", "upload"], [same, base, edited, "download", null], [same, base, unchanged, null, null],
    [gone, base, unchanged, "trash-remote", "forget", "trash-remote"], [same, base, undefined, "trash-local", "upload"], [changed, base, undefined, "upload", "upload"],
    [gone, base, edited, "download", "forget", "forget"], [changed, base, edited, "conflict", "conflict"], [changed, base, equal, "settle", "settle"],
    [changed, undefined, undefined, "upload", "upload"], [gone, undefined, edited, "download", null], [changed, undefined, edited, "conflict", "conflict"],
    [changed, undefined, equal, "settle", "settle"], [gone, base, undefined, "forget", "forget"], [gone, undefined, undefined, null, null],
    // 云端换了 ETag，但内容没有变
    [same, base, { ...unchanged, etag: "y" }, "settle", "settle"],
  ];
  for (const [local, before, remote, two, up, propagate = up] of rows) {
    const label = JSON.stringify([local, Boolean(before), remote]);
    assert.equal(planFile("two-way", "a", local, before, remote)?.do ?? null, two, label);
    assert.equal(planFile("upload-only", "a", local, before, remote)?.do ?? null, up, label);
    assert.equal(planFile("upload-only", "a", local, before, remote, true)?.do ?? null, propagate, label);
    // 仅上传在任何情况下都不改动本地。
    assert(!["download", "trash-local"].includes(planFile("upload-only", "a", local, before, remote, true)?.do));
  }
  const dir = (...args) => planDir("two-way", "d/", ...args)?.do ?? null;
  assert.deepEqual([dir(true, true, "marker"), dir(true, false, "marker"), dir(true, true, "implied"), dir(true, false, undefined), dir(true, true, undefined), dir(false, true, "marker"), dir(false, false, "implied"), dir(false, true, undefined)],
    [null, "settle", "mkdir-remote", "mkdir-remote", "trash-local", "trash-remote", "mkdir-local", "forget"]);
});

test("冲突命名、跨平台名称与大小写", () => {
  const at = new Date(2026, 11, 24, 15, 30).getTime(), name = (key, taken = []) => conflictName(key, at, value => taken.includes(value));
  assert.equal(name("合同/报告.docx"), "合同/报告 (冲突 2026-12-24 15.30).docx");
  assert.equal(name("报告.docx", ["报告 (冲突 2026-12-24 15.30).docx"]), "报告 (冲突 2026-12-24 15.30) (2).docx");
  assert.equal(name("报告 (冲突 2026-01-02 03.04).docx"), "报告 (冲突 2026-12-24 15.30).docx");
  assert.equal(name(".env"), ".env (冲突 2026-12-24 15.30)");
  assert(Buffer.byteLength(name("长".repeat(80) + ".dwg")) <= 240); assert(name("长".repeat(80) + ".dwg").endsWith(".dwg"));
  assert.equal(name("Makefile"), "Makefile (冲突 2026-12-24 15.30)"); assert(isConflictCopy("Makefile", "Makefile (冲突 2026-12-24 15.30)")); assert.equal(name("Makefile (冲突 2026-01-02 03.04) (2)"), "Makefile (冲突 2026-12-24 15.30)");
  assert(isConflictCopy("a/报告.docx", "a/报告 (冲突 2026-12-24 15.30) (2).docx")); assert(!isConflictCopy("a/报告.docx", "a/报告 (1).docx"));
  for (const bad of ["a:b", "CON", "nul.txt", "x.", "y ", "a\\b"]) assert(unsupportedName("d/" + bad, "win32"), bad);
  assert.equal(unsupportedName("a:b", "darwin"), null); assert(unsupportedName("../x", "darwin"));
  assert.deepEqual([...caseClashes(["A.txt"], ["a.txt", "b/", "B/"]).keys()], ["a.txt", "B/"]);
});

test("忽略规则与 .gitignore 语法", () => {
  const rules = new Ignore();
  for (const key of [".DS_Store", "a/~$报告.docx", "图.dwl", "src/node_modules/", "src/node_modules/x/y.js", ".git/", ".git/config", ".tessera-sync/", ".tessera-sync/id"]) assert(rules.ignored(key), key);
  for (const key of ["报告.docx", "图.dwg", "git/", "src/a.js"]) assert(!rules.ignored(key), key);
  const custom = new Ignore([]);
  custom.add("", "# 注释\n/build\n*.log\n!keep.log\ndocs/**/*.pdf\ntmp/\n\\#x\nfile?.t[xy]t\n");
  for (const [key, expected] of [["build/", true], ["a/build/", false], ["x.log", true], ["a/keep.log", false], ["docs/a/b/c.pdf", true], ["docs/c.pdf", true], ["tmp", false], ["a/tmp/", true], ["a/tmp/b", true], ["#x", true], ["file1.txt", true]]) assert.equal(custom.ignored(key), expected, key);
  custom.add("sub/", "!x.log\n/only\n");
  assert.deepEqual([custom.ignored("sub/x.log"), custom.ignored("sub/only"), custom.ignored("only"), custom.ignored("sub/y.log")], [false, true, false, true]);
  assert(new Ignore(["!.tessera-sync"]).ignored(".tessera-sync/id"));
});

test("目录数量与位置限制", () => {
  const check = (local, remote, existing = []) => checkPair(existing, { local, remote }, ["/Users/me/Library", "/System"], "/Users/me", "darwin");
  assert.equal(check("/Users/me/Work", "工作"), null);
  for (const local of ["/", "/Users", "/Users/me", "/Users/me/Library/x", "/system/y"]) assert(check(local, "工作"), local);
  assert(check("/Users/me/Work", "")); assert(check("/Users/me/Work", ".tgdrive/private/x"));
  const one = [{ local: "/Users/me/Work", remote: "工作/" }];
  assert(check("/Users/me/work/a", "别处", one)); assert(check("/Users/me/B", "工作/子", one)); assert.equal(check("/Users/me/Work2", "工作2", one), null);
  assert.match(check("/Users/me/Z", "Z", Array.from({ length: MAX_PAIRS }, (_, i) => ({ local: `/Users/me/${i}`, remote: `${i}/` }))), /最多同步 5 个/);
});

test("两台电脑：新增、修改、删除、空文件夹都会同步", async t => {
  const { cloud, a, b } = pair(t);
  a.write("报告.docx", "v1"); a.write("项目/图.dwg", "dwg"); fs.mkdirSync(path.join(a.root, "空"));
  a.write(".DS_Store", "x"); a.write("项目/~$图.docx", "lock");
  await a.sync(); await b.sync();
  assert.deepEqual(b.tree(), { "报告.docx": "v1", "空/": null, "项目/": null, "项目/图.dwg": "dwg" });
  b.write("报告.docx", "v2 家里"); b.remove("项目"); b.remove("空"); b.write("新/笔记.md", "n");
  await b.sync(); await a.sync();
  assert.equal(fs.readFileSync(path.join(a.root, "报告.docx"), "utf8"), "v2 家里");
  assert(!fs.existsSync(path.join(a.root, "空")));
  assert.equal(cloud.tree("work/")["项目/图.dwg"], undefined);
  // 被忽略的文件不会跟着文件夹一起删掉。
  assert(fs.existsSync(path.join(a.root, "项目/~$图.docx"))); assert(!fs.existsSync(path.join(a.root, "项目/图.dwg")));
  assert(a.contents().includes("dwg"), "删除的文件在废纸篓里");
  // 没有变化时不再传输。
  cloud.calls.length = 0; a.restart(); await a.engine.sync();
  assert(cloud.calls.every(call => !/PUT|trash|content/.test(call)), cloud.calls.join());
});

test("只改了时间不上传；整个文件夹删除在回收站里只有一次请求", async t => {
  const a = setup(t), { cloud } = a;
  for (let i = 0; i < 6; i++) a.write(`旧/${i}.txt`, `内容${i}`);
  for (let i = 0; i < 40; i++) a.write(`留/${i}.txt`, `${i}`);
  await a.sync(); cloud.calls.length = 0;
  fs.utimesSync(path.join(a.root, "留/1.txt"), 1, 1); await a.sync();
  assert(!cloud.calls.some(call => call.startsWith("PUT")));
  a.remove("旧"); await a.sync();
  assert.equal(cloud.calls.filter(call => call.includes("trash")).length, 1);
  assert.equal(Object.keys(cloud.tree("work/")).some(key => key.startsWith("旧")), false);
});

test("两边都改：云端保留原名，本地另存为冲突副本并传到两台电脑", async t => {
  const { cloud, a, b } = pair(t);
  a.write("报告.docx", "原稿"); await a.sync(); await b.sync();
  a.write("报告.docx", "公司改的"); b.write("报告.docx", "家里改的内容");
  await a.sync(); await b.sync("attention"); await a.sync();
  const tree = b.tree(), copy = Object.keys(tree).find(key => /^报告 \(冲突 \d{4}-\d\d-\d\d \d\d\.\d\d\)\.docx$/.test(key));
  assert.deepEqual([tree["报告.docx"], tree[copy], Object.keys(tree).length], ["公司改的", "家里改的内容", 2]);
  assert.deepEqual(a.tree(), tree); assert.deepEqual(cloud.tree("work/"), sorted(tree));
  const [conflict] = b.engine.state.conflicts(); assert.equal(conflict.copy, copy);
  b.engine.state.resolveConflict(conflict.id); await b.sync();
});

test("两台电脑同时产生同名的冲突副本：三份内容都保留", async t => {
  const { cloud, a, b } = pair(t), stamp = file => fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  a.write("x.txt", "原"); await a.sync(); await b.sync(); cloud.put("work/x.txt", "云端");
  a.write("x.txt", "甲改"); b.write("x.txt", "乙改"); for (const machine of [a, b]) { stamp(path.join(machine.root, "x.txt")); machine.engine.state.set("journal", machine.engine.state.get("journal")); }
  let block = true; cloud.before = (at, method) => { if (block && method === "PUT") throw new TypeError("断网"); };
  await a.sync("paused"); await b.sync("paused"); block = false;
  await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
  assert.deepEqual(Object.values(a.tree()).sort(), ["云端", "甲改", "乙改"].sort()); assert.deepEqual(a.tree(), b.tree());
});

test("一边改一边删：保留修改过的；内容改得一样不算冲突", async t => {
  const { a, b } = pair(t);
  for (const name of ["1", "2", "3"]) a.write(name, "原"); await a.sync(); await b.sync();
  a.write("1", "改过"); b.remove("1"); a.remove("2"); b.write("2", "改过"); a.write("3", "一样的新内容"); b.write("3", "一样的新内容");
  await a.sync(); await b.sync(); await a.sync();
  assert.deepEqual(a.tree(), { 1: "改过", 2: "改过", 3: "一样的新内容" }); assert.deepEqual(b.tree(), a.tree());
});

test("云端没有内容指纹时下载后再比较", async t => {
  const a = setup(t), { cloud } = a; cloud.hideFingerprints = true;
  cloud.put("work/同.txt", "same", { fp: false }); cloud.put("work/异.txt", "aaaa", { fp: false }); a.write("同.txt", "same"); a.write("异.txt", "bbbb");
  await a.sync("attention");
  assert.equal(Object.keys(a.tree()).length, 3); assert.equal(a.engine.state.conflicts().length, 1);
});

test("首次同步只合并，不删除", async t => {
  const a = setup(t), { cloud } = a;
  cloud.put("work/云端.txt", "c"); cloud.put("work/都有.txt", "same"); cloud.put("work/不同.txt", "cloud");
  a.write("本地.txt", "l"); a.write("都有.txt", "same"); a.write("不同.txt", "local!");
  const preview = await a.engine.preview();
  assert.deepEqual([preview.upload, preview.download, preview.conflicts, preview.deletes], [1, 1, 1, 0]);
  assert(!fs.existsSync(path.join(a.root, ".tessera-sync")), "预览不改动本地"); assert.equal(cloud.objects.size, 3);
  await a.sync("attention");
  assert.equal(Object.keys(a.tree()).length, 5); assert.equal(a.trashed, 0); assert.equal(cloud.trash.length, 0);
});

test("仅上传：不改动本地，默认不删除云端", async t => {
  const a = setup(t, { mode: "upload-only" }), { cloud } = a;
  a.write("1", "a"); a.write("2", "b"); a.write("3", "c"); await a.sync();
  cloud.put("work/云端新增", "x"); cloud.put("work/2", "云端改了"); cloud.remove("work/3"); a.remove("1");
  await a.sync();
  assert.deepEqual(a.tree(), { 2: "b", 3: "c" }); assert.equal(cloud.tree("work/")["1"], "a"); assert.equal(cloud.tree("work/")["3"], "c");
  a.write("2", "本地也改了"); await a.sync("attention");
  const tree = cloud.tree("work/");
  assert.equal(tree["2"], "本地也改了", "本地保留原名"); assert(Object.entries(tree).some(([key, value]) => /^2 \(冲突/.test(key) && value === "云端改了"));
  assert.deepEqual(a.tree(), { 2: "本地也改了", 3: "c" });
  a.engine.state.resolveConflict(1); a.restart({ propagateDeletes: true }); a.remove("3"); await a.sync();
  assert.equal(cloud.tree("work/")["3"], undefined);
});

test("切换模式后重新合并，不沿用旧基线推断删除", async t => {
  const a = setup(t, { mode: "upload-only" }), { cloud } = a;
  a.write("1", "a"); a.write("2", "b"); await a.sync(); a.remove("1"); cloud.remove("work/2");
  a.restart({ mode: "two-way" }); await a.sync();
  assert.deepEqual(a.tree(), { 1: "a", 2: "b" }); assert.deepEqual(cloud.tree("work/"), { 1: "a", 2: "b" });
});

test("误删保护：磁盘不见了、换了目录、子文件夹读不到", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const a = setup(t), { cloud } = a;
  for (let i = 0; i < 5; i++) a.write(`d/${i}`, String(i)); a.write("x", "x"); await a.sync();
  const before = cloud.tree("work/"), away = a.root + "-away";
  rename(a.root, away);
  assert.equal((await a.sync("paused")).pause.reason, "root");
  fs.mkdirSync(a.root); assert.equal((await a.sync("paused")).pause.reason, "root");
  a.restart(); assert.equal((await a.sync("paused")).pause.reason, "root", "重启后同样不推断删除");
  fs.rmdirSync(a.root); rename(away, a.root); await a.sync();
  fs.chmodSync(path.join(a.root, "d"), 0);
  try { const outcome = await a.sync("attention"); assert.equal(outcome.issues[0].kind, "unreadable"); } finally { fs.chmodSync(path.join(a.root, "d"), 0o755); }
  await a.sync(); assert.deepEqual(cloud.tree("work/"), before); assert.equal(cloud.trash.length, 0);
});

test("同步标记不会被另一个实例覆盖", async t => {
  const a = setup(t); a.write("a", "1"); await a.sync();
  const second = new SyncEngine({ id: "another-pair", local: a.root, remote: "work/", mode: "two-way", db: path.join(path.dirname(a.db), "second.db"),
    upstream: a.cloud.upstream, quiet: () => 0, trash: async () => undefined });
  t.after(() => second.close());
  const outcome = await second.sync();
  assert.equal(outcome.pause?.reason, "root");
  const mark = JSON.parse(fs.readFileSync(path.join(a.root, ".tessera-sync", "id"), "utf8"));
  assert.equal(mark.id, "pair");
});

test("根目录被替换成符号链接时暂停且不写到外部", { skip: process.platform === "win32" }, async t => {
  const a = setup(t), { cloud } = a; a.write("a", "1"); await a.sync(); a.engine.close();
  const outside = a.root + "-outside", old = a.root + "-old"; fs.mkdirSync(outside); rename(a.root, old); fs.symlinkSync(outside, a.root, "dir");
  cloud.put("work/outside.txt", "不要写到这里"); a.open();
  const outcome = await a.engine.sync();
  assert.equal(outcome.pause?.reason, "root"); assert.equal(fs.existsSync(path.join(outside, "outside.txt")), false);
});

test("云端同名文件和文件夹列为需要处理", async t => {
  const a = setup(t), { cloud } = a; cloud.put("work/a", "文件"); cloud.folder("work/a/"); cloud.put("work/a/b", "子文件");
  const outcome = await a.engine.sync();
  assert.equal(outcome.status, "attention"); assert(outcome.issues.some(item => item.path === "a" && item.kind === "name"));
  assert.equal(fs.statSync(path.join(a.root, "a")).isDirectory(), true);
});

test("重启或重新接上磁盘后设备号变化，不影响同步；旧标记自动升级", async t => {
  const a = setup(t), mark = path.join(a.root, ".tessera-sync", "id"); a.write("a", "1"); await a.sync();
  for (const text of ["pair", JSON.stringify({ id: "pair", dev: "1", ino: String(fs.lstatSync(a.root).ino) })]) {
    fs.writeFileSync(mark, text); a.restart(); a.write("a", text); await a.sync(); assert.equal(a.cloud.objects.get("work/a").data.toString(), text);
    assert.deepEqual(JSON.parse(fs.readFileSync(mark, "utf8")), { id: "pair", ino: String(fs.lstatSync(a.root).ino), pid: process.pid });
  }
});

test("整个目录被换成旧的副本：补回缺少的文件，不从云端删除", async t => {
  const a = setup(t), { cloud } = a; a.write("留", "1"); await a.sync();
  fs.cpSync(a.root, a.root + "-copy", { recursive: true }); a.write("后来", "2"); await a.sync();
  rename(a.root, a.root + "-old"); rename(a.root + "-copy", a.root);
  await a.sync(); assert.deepEqual(a.tree(), { "后来": "2", "留": "1" }); assert.equal(cloud.trash.length, 0);
});

test("原来的同步已经不在运行时，可以重新添加这个文件夹", async t => {
  const a = setup(t); a.write("a", "1"); await a.sync();
  const again = pid => { const mark = path.join(a.root, ".tessera-sync", "id"); fs.writeFileSync(mark, JSON.stringify({ id: "lost", ino: "1", pid })); const engine = new SyncEngine({ id: "new" + pid, local: a.root, remote: "work/", mode: "two-way",
    db: path.join(path.dirname(a.db), `${pid}.db`), upstream: a.cloud.upstream, quiet: () => 0, trash: async () => undefined }); t.after(() => engine.close()); return engine.sync(); };
  assert.equal((await again(process.ppid)).pause?.reason, "root"); assert.equal((await again(2 ** 30)).status, "synced"); assert.equal((await again(0)).status, "synced");
  assert.equal((await a.engine.sync()).pause?.reason, "root", "原来的那个不再继续");
});

test("磁盘没有连接时说明原因", async t => {
  const a = setup(t); await a.sync(); rename(a.root, a.root + "-away"); assert.match((await a.sync("paused")).pause.message, /检查磁盘/);
});

test("文件换成同名文件夹，再换回来，两台电脑都跟上", async t => {
  const { a, b, cloud } = pair(t); a.write("a", "文件"); await a.sync(); await b.sync();
  const settle = async tree => { for (let i = 0; i < 4; i++) { await a.engine.sync(); await b.engine.sync(); } await a.sync(); await b.sync(); for (const value of [a.tree(), b.tree(), cloud.tree("work/")]) assert.deepEqual(value, tree); };
  a.remove("a"); a.write("a/x", "里面"); await settle({ "a/": null, "a/x": "里面" });
  a.remove("a"); a.write("a", "又是文件"); await settle({ a: "又是文件" });
});

test("误删保护：扫描途中磁盘被拔出", async t => {
  const a = setup(t), { cloud } = a;
  for (let i = 0; i < 5; i++) a.write(`${i}`, String(i)); await a.sync();
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", async (dir, options) => {
    if (dir === path.join(a.root, "") || dir === a.root) { rename(a.root, a.root + "-away"); fs.mkdirSync(a.root); }
    return readdir(dir, options);
  });
  assert.equal((await a.sync("paused")).pause.reason, "root"); assert.equal(cloud.trash.length, 0);
});

test("误删保护：云端文件夹被删、清单读到一半断网、换了账号", async t => {
  const a = setup(t), { cloud } = a;
  for (let i = 0; i < 8; i++) a.write(`${i}`, String(i)); await a.sync();
  const saved = new Map(cloud.objects);
  cloud.remove("work/"); assert.equal((await a.sync("paused")).pause.reason, "remote-root");
  for (const [key, value] of saved) { cloud.objects.set(key, value); cloud.log(key); } await a.sync();
  for (const row of cloud.journal) row.trimmed = true;
  let lists = 0;
  cloud.before = at => { if (at === "/sync/list" && ++lists === 2) throw new TypeError("断网"); };
  cloud.put("work/新", "n"); assert.equal((await a.sync("paused")).pause.reason, "offline");
  assert.equal(Object.keys(a.tree()).length, 8); cloud.before = null; await a.sync(); assert.equal(a.tree()["新"], "n");
  cloud.bucket = 2; assert.equal((await a.sync("paused")).pause.reason, "account"); assert.equal(a.trashed, 0);
});

test("服务器从备份恢复：不用旧版本覆盖新版本，也不删除", async t => {
  const a = setup(t), { cloud } = a;
  a.write("报告", "旧版本"); await a.sync(); const backup = new Map(cloud.objects), length = cloud.journal.length;
  a.write("报告", "最新的内容"); a.write("后来新增", "n"); await a.sync();
  cloud.objects = backup; cloud.journal.length = length;
  await a.sync("attention");
  assert(Object.values(a.tree()).includes("最新的内容")); assert(Object.values(a.tree()).includes("旧版本")); assert.equal(a.tree()["后来新增"], "n");
  assert.deepEqual(cloud.tree("work/"), sorted(a.tree()));
});

test("一次删除很多文件时先暂停，两个方向都是", async t => {
  const { cloud, a, b } = pair(t);
  for (let i = 0; i < 30; i++) a.write(`d/${i}`, String(i)); await a.sync(); await b.sync();
  a.remove("d"); a.write("新", "n");
  let outcome = await a.sync("attention");
  assert.equal(outcome.held.remote.length, 30); assert.equal(Object.keys(cloud.tree("work/")).filter(key => key.startsWith("d/")).length, 31);
  assert.equal(cloud.tree("work/")["新"], "n", "其他改动照常");
  // 不删除：从云端补回来。
  a.engine.restore(outcome.held.remote); await a.sync(); assert.equal(Object.keys(a.tree()).filter(key => key.startsWith("d/")).length, 31);
  a.remove("d"); outcome = await a.sync("attention"); a.engine.approve("remote", outcome.held.remote); await a.sync();
  assert.deepEqual(cloud.tree("work/"), { 新: "n" });
  outcome = await b.sync("attention"); assert.equal(outcome.held.local.length, 30); assert.equal(b.trashed, 0);
  b.engine.approve("local", outcome.held.local); await b.sync(); assert.deepEqual(b.tree(), { 新: "n" });
  assert.deepEqual([tooManyDeletes(9, 9), tooManyDeletes(10, 30), tooManyDeletes(50, 1000), tooManyDeletes(51, 1000), tooManyDeletes(5, 20, 30), tooManyDeletes(0, 1, 90)], [false, true, false, true, true, false]);
});

test("新加的忽略规则不会删除任何一边", async t => {
  const { cloud, a, b } = pair(t);
  a.write("out/x.o", "o"); a.write("main.c", "c"); await a.sync(); await b.sync();
  a.write(".gitignore", "out/\n"); await a.sync(); a.remove("out"); await a.sync(); await b.sync();
  assert.equal(b.tree()["out/x.o"], "o"); assert.equal(cloud.tree("work/")["out/x.o"], "o");
});

test("回复丢失后重做：不产生冲突或重复删除", async t => {
  const a = setup(t), { cloud } = a;
  a.write("1", "一"); a.write("2", "二"); await a.sync();
  let lose = 1; cloud.loseReply = at => (at === "/files" || at === "/sync/trash") && lose-- > 0;
  a.write("1", "新的内容"); assert.equal((await a.sync("paused")).pause.reason, "offline"); a.restart(); await a.sync();
  assert.equal(a.engine.state.conflicts().length, 0); assert.deepEqual(cloud.tree("work/"), { 1: "新的内容", 2: "二" });
  lose = 1; a.remove("2"); await a.sync("paused"); a.restart(); await a.sync();
  assert.equal(cloud.trash.filter(item => item.path === "work/2").length, 1);
});

test("大文件分段上传：中断后续传，传输期间云端被改则按冲突处理", async t => {
  const a = setup(t, { cloud: { multipart: 100, parts: 1, retries: 0, retryDelay: 1 } }), { cloud } = a;
  const big = "x".repeat(400); a.write("图.dwg", big);
  let parts = 0; cloud.before = at => { if (/parts/.test(at) && ++parts === 4) throw new TypeError("断网"); };
  assert.equal((await a.sync("paused")).pause.reason, "offline"); a.restart(); cloud.before = null; cloud.calls.length = 0;
  await a.sync(); assert.equal(cloud.tree("work/")["图.dwg"], big);
  assert.equal(cloud.calls.filter(call => /PUT .*parts/.test(call)).length, 4, "只补传剩下的分段");
  a.write("图.dwg", "y".repeat(300)); cloud.before = at => { if (/complete/.test(at)) { cloud.before = null; cloud.put("work/图.dwg", "别处的版本"); } };
  await a.sync("attention"); assert.equal(a.tree()["图.dwg"], "别处的版本"); assert(Object.values(a.tree()).includes("y".repeat(300)));
});

test("下载期间本地文件被修改：不覆盖，按冲突处理", async t => {
  const a = setup(t), { cloud } = a;
  a.write("a", "1"); await a.sync(); cloud.put("work/a", "云端");
  cloud.before = at => { if (at === "/content") { cloud.before = null; a.write("a", "正在编辑"); } };
  await a.sync("attention"); assert.deepEqual(Object.values(a.tree()).sort(), ["云端", "正在编辑"].sort());
});

test("删除途中云端又有新版本：拒绝删除并取回新版本", async t => {
  const a = setup(t), { cloud } = a;
  a.write("a", "1"); await a.sync(); a.remove("a");
  cloud.before = at => { if (at === "/sync/trash") { cloud.before = null; cloud.put("work/a", "别处刚改"); } };
  await a.sync(); assert.deepEqual(a.tree(), { a: "别处刚改" }); assert.equal(cloud.trash.length, 0);
});

test("覆盖别的电脑写入的版本时一定保留", async t => {
  const { cloud, a, b } = pair(t);
  a.write("a", "v1"); await a.sync(); a.write("a", "v2"); await a.sync(); await b.sync();
  b.write("a", "v3"); await b.sync(); await a.sync(); a.write("a", "v4"); await a.sync();
  for (const text of ["v1", "v2", "v3"]) assert(cloud.trash.some(item => item.data.toString() === text), text);
});

test("不经过符号链接写到外面，符号链接不同步", { skip: process.platform === "win32" }, async t => {
  const a = setup(t), { cloud } = a, outside = temp(t);
  await a.sync(); fs.symlinkSync(outside, path.join(a.root, "d")); cloud.put("work/d/x", "1"); cloud.put("work/../y", "2");
  const outcome = await a.sync("attention");
  assert.deepEqual(fs.readdirSync(outside), []); assert(outcome.issues.some(item => item.kind === "special")); assert(!fs.existsSync(path.join(a.root, "../y")));
  assert(!cloud.trash.length);
});

test("Windows 不支持的名称与只有大小写不同的文件列为需要处理", async t => {
  const a = setup(t, { platform: "win32" }), { cloud } = a;
  cloud.put("work/a:b.txt", "1"); cloud.put("work/好.txt", "2");
  const outcome = await a.sync("attention"); assert.deepEqual(outcome.issues.map(item => [item.path, item.kind]), [["a:b.txt", "name"]]); assert.deepEqual(a.tree(), { "好.txt": "2" });
  assert.equal(cloud.tree("work/")["a:b.txt"], "1");
  const c = setup(t), files = c.cloud; files.put("work/README", "1"); files.put("work/readme", "2"); await c.engine.sync();
  if (fs.existsSync(path.join(c.root, "ReadMe"))) { assert.equal(Object.keys(c.tree()).length, 1); assert.equal(Object.keys(files.tree("work/")).length, 2); }
});

test("只改大小写的重命名能同步到另一台电脑", async t => {
  const { cloud, a, b } = pair(t);
  a.write("Doc/a.txt", "1"); a.write("报告A", "2"); await a.sync(); await b.sync();
  rename(path.join(a.root, "Doc"), path.join(a.root, "doc")); rename(path.join(a.root, "报告A"), path.join(a.root, "报告a"));
  await a.sync(); await b.sync();
  assert.deepEqual(cloud.tree("work/"), { "doc/": null, "doc/a.txt": "1", "报告a": "2" }); assert.deepEqual(b.tree(), a.tree());
});

test("文件还在变化时等待，稳定后再上传；数据库损坏时重新合并", async t => {
  let quiet = 60_000; const a = setup(t, { quiet: () => quiet }), { cloud } = a;
  a.write("a", "1"); const outcome = await a.sync("waiting"); assert(outcome.next > Date.now() - 1000); assert.deepEqual(cloud.tree("work/"), {});
  quiet = 0; await a.sync(); assert.deepEqual(cloud.tree("work/"), { a: "1" });
  a.engine.close(); for (const suffix of ["-wal", "-shm"]) fs.rmSync(a.db + suffix, { force: true }); fs.writeFileSync(a.db, "坏掉的数据库".repeat(200)); a.open();
  await a.sync(); assert.deepEqual(a.tree(), { a: "1" }); assert.equal(cloud.trash.length, 0);
});

test("文件数超过上限时暂停", async t => {
  const a = setup(t, { maxFiles: 3 }); for (let i = 0; i < 4; i++) a.write(`${i}`, "x");
  assert.equal((await a.sync("paused")).pause.reason, "too-many"); assert.deepEqual(a.cloud.tree("work/"), {});
});

test("仅上传的随机操作：任何时候都不改动本地，云端最终包含全部本地文件", async t => {
  for (let seed = 1; seed <= 25; seed++) {
    const pick = random(seed), cloud = new MockCloud(), machine = new Machine(temp(t), cloud, { mode: "upload-only", propagateDeletes: seed % 2 === 0 }), names = ["1", "d/1", "d/2", "e/1"]; let serial = 0;
    const sync = async () => { const local = machine.tree(), before = new Set(cloud.contents()); await machine.engine.sync(); assert.deepEqual(machine.tree(), local, `种子 ${seed}`);
      const after = new Set([...cloud.contents(), ...cloud.skipped]); for (const text of before) assert(after.has(text), `种子 ${seed}：云端丢失 ${text}`); };
    try {
      for (let step = 0; step < 40; step++) {
        const name = names[pick(names.length)], action = pick(6);
        if (action < 2) machine.write(name, `内容${++serial}`); else if (action === 2) fs.rmSync(path.join(machine.root, name), { force: true });
        else if (action === 3) cloud.overwrite("work/" + name, `内容${++serial}`); else if (action === 4) { if (cloud.objects.has("work/" + name)) cloud.remove("work/" + name); }
        else { if (pick(2)) { let left = pick(5); cloud.before = () => { if (left-- <= 0) throw new TypeError("断网"); }; } await sync(); cloud.before = null; }
      }
      await sync(); await sync(); const tree = cloud.tree("work/"); const kept = new Set([...cloud.contents(), ...cloud.skipped]);
      // 本地没动、云端在别处改过时不覆盖它，本地那份仍在旧版本里。
      for (const [key, text] of Object.entries(machine.tree())) { assert(key in tree, `种子 ${seed}：${key}`); if (text !== null) assert(kept.has(text), `种子 ${seed}：${key}`); }
    } finally { machine.engine.close(); }
  }
});

/** 可重复的伪随机数。 */
function random(seed) { let state = seed >>> 0; const next = () => { state = state + 0x6d2b79f5 >>> 0; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; return n => Math.floor(next() * n); }

/** 本机存储里的副本：按版本号固定分成四种情况——没有、完整、读到一半失效、内容损坏。 */
function localCopy(cloud, etag) {
  const data = [...cloud.objects.values()].find(item => item.etag === etag)?.data, kind = parseInt(etag.slice(0, 2), 16) % 4;
  if (!data || !kind) return null;
  return { size: data.length, blocks: data.length, release: () => undefined,
    read: async index => kind === 2 && index >= data.length / 2 ? null : Buffer.from([data[index] ^ (kind === 3 ? 1 : 0)]) };
}

test("随机操作两台电脑与云端：最终一致，同步从不丢内容", async t => {
  const seeds = process.env.SYNC_SEEDS ? process.env.SYNC_SEEDS.split(",").map(Number) : Array.from({ length: 40 }, (_, i) => i + 1);
  for (const seed of seeds) {
    const pick = random(seed), cloud = new MockCloud(), dir = temp(t), machines = ["a", "b"].map(name => new Machine(path.join(dir, name), cloud, { parallel: 1 + pick(3), localCopy: async etag => localCopy(cloud, etag) }));
    const names = ["1", "2", "d/1", "d/2", "d/e/1", "f/1"], folders = ["d", "d/e", "f"]; let serial = 0; const log = [];
    const everything = () => new Set([...cloud.contents(), ...cloud.skipped, ...machines.flatMap(machine => machine.contents())]);
    const sync = async machine => { const before = everything(); const outcome = await machine.engine.sync(); const after = everything(); for (const text of before) assert(after.has(text), `种子 ${seed}：丢失了「${text}」\n${log.join("\n")}`); return outcome; };
    try {
      for (let step = 0; step < 45; step++) {
        const machine = machines[pick(2)], who = machine === machines[0] ? "a" : "b", name = names[pick(names.length)], file = path.join(machine.root, name), action = pick(12);
        log.push(`${who} ${action} ${name}`);
        if (action < 4) { try { machine.write(name, `内容${++serial}`); } catch { /* 上层是文件 */ } }
        else if (action === 4) fs.rmSync(file, { force: true });
        else if (action === 5) fs.rmSync(path.join(machine.root, folders[pick(3)]), { recursive: true, force: true });
        else if (action === 6) { const to = path.join(machine.root, names[pick(names.length)]); if (fs.existsSync(file) && !fs.existsSync(to)) { fs.mkdirSync(path.dirname(to), { recursive: true }); rename(file, to); } }
        else if (action === 7) cloud.overwrite("work/" + name, `内容${++serial}`);
        else if (action === 8) { if (cloud.objects.has("work/" + name)) cloud.remove("work/" + name); }
        else if (action === 9) { let left = pick(8); cloud.before = () => { if (left-- <= 0) throw new TypeError("断网"); }; await sync(machine); cloud.before = null; if (pick(2)) machine.restart(); }
        else if (action === 10) { let left = pick(4); cloud.loseReply = at => !/list|changes/.test(at) && left-- === 0; await sync(machine); cloud.loseReply = null; }
        else await sync(machine);
      }
      log.push("收尾");
      // 删除较多时会等确认，这里替用户确认。
      for (let round = 0; round < 6; round++) for (const machine of machines) { const { held } = await sync(machine); for (const side of ["local", "remote"]) if (held[side].length) { machine.engine.approve(side, held[side]); await sync(machine); } }
      const [a, b] = machines.map(machine => machine.tree());
      assert.deepEqual(a, b, `种子 ${seed}：两台电脑不一致\n${log.join("\n")}`); assert.deepEqual(sorted(a), cloud.tree("work/"), `种子 ${seed}：与云端不一致\n${log.join("\n")}`);
      cloud.calls.length = 0; for (const machine of machines) await machine.engine.sync();
      assert(cloud.calls.every(call => /changes|me$/.test(call)), `种子 ${seed}：一致之后仍在传输 ${cloud.calls.join()}`);
      for (const machine of machines) assert.deepEqual(fs.readdirSync(path.join(machine.root, ".tessera-sync/tmp")).filter(name => !name.startsWith("dl-")), []);
    } finally { for (const machine of machines) machine.engine.close(); }
  }
});

test("改名和移动：两边都只换位置，不重传、不下载、不进回收站", async t => {
  const { cloud, a, b } = pair(t);
  for (let i = 0; i < 60; i++) a.write(`旧夹/${i}.txt`, `内容${i}`); a.write("报告.docx", "报告"); a.write("相同1", "一样"); a.write("相同2", "一样");
  await a.sync(); await b.sync();
  // 整个文件夹改名（超过大量删除的门槛）、单个文件移进新文件夹、内容相同的两个文件各自改名。
  rename(path.join(a.root, "旧夹"), path.join(a.root, "新夹")); fs.mkdirSync(path.join(a.root, "归档")); rename(path.join(a.root, "报告.docx"), path.join(a.root, "归档/报告.docx"));
  for (const name of ["相同1", "相同2"]) rename(path.join(a.root, name), path.join(a.root, name + "改"));
  const before = a.tree(); cloud.calls.length = 0; await a.sync();
  assert.deepEqual(cloud.tree("work/"), before); assert(!cloud.calls.some(call => /PUT|instant|uploads/.test(call)), cloud.calls.join()); assert(cloud.trash.every(item => !item.data), "没有文件进回收站");
  cloud.calls.length = 0; await b.sync(); assert.deepEqual(b.tree(), before);
  assert(!cloud.calls.some(call => /content/.test(call)), cloud.calls.join()); assert(fs.readdirSync(b.bin).every(name => /旧夹$/.test(name)), fs.readdirSync(b.bin).join());
  assert.equal(b.engine.activity().filter(item => item.kind === "move").length, 63);
  cloud.calls.length = 0; await a.sync(); await b.sync(); assert(cloud.calls.every(call => /changes/.test(call)), cloud.calls.join());
});

test("需要等待文件稳定时，整个文件夹改名仍按移动处理", async t => {
  const { cloud, a, b } = pair(t, { quiet: size => size > 10 ? 5000 : 60 }); a.write("夹/小", "1"); a.write("夹/大文件", "很大的文件".repeat(9));
  for (const name of ["小", "大文件"]) fs.utimesSync(path.join(a.root, "夹", name), 1_700_000_000, 1_700_000_000);
  const settle = async machine => { for (let i = 0; i < 300; i++) { if ((await machine.engine.sync()).status === "synced") return; await new Promise(done => setTimeout(done, 25)); } assert.fail("没有稳定"); };
  await settle(a); await settle(b); await new Promise(done => setTimeout(done, 100)); rename(path.join(a.root, "夹"), path.join(a.root, "新夹"));
  cloud.calls.length = 0; const start = Date.now(); await settle(a); await settle(b); assert(Date.now() - start < 3000, "不按大文件等很久");
  assert(!cloud.calls.some(call => /PUT|instant|content/.test(call)), cloud.calls.join()); assert.deepEqual(b.tree(), a.tree()); assert.equal(b.engine.activity().filter(item => item.kind === "move").length, 2);
});

test("电脑很忙时，改名的新旧位置仍在同一轮到时间，不会先删除再上传", async t => {
  // 第一次看到改名的那一轮很慢，之后恢复：逐个取当前时间时，先记下的位置会先到时间，被单独当成删除。
  let slow = 0; const busy = () => { const end = Date.now() + (slow-- > 0 ? 25 : 0); while (Date.now() < end); return 80; };
  const { cloud, a } = pair(t, { quiet: busy }); for (const name of ["一", "二", "三"]) { a.write(`夹/${name}`, "内容" + name); fs.utimesSync(path.join(a.root, "夹", name), 1_700_000_000, 1_700_000_000); }
  const settle = async () => { for (let i = 0; i < 300; i++) { if ((await a.engine.sync()).status === "synced") return; await new Promise(done => setTimeout(done, 5)); } assert.fail("没有稳定"); };
  await settle(); await new Promise(done => setTimeout(done, 100)); rename(path.join(a.root, "夹"), path.join(a.root, "新夹")); cloud.calls.length = 0;
  slow = 7; await settle(); // 三个旧位置、三个新位置和一个文件夹，正好一轮
  assert(!cloud.calls.some(call => /PUT|instant/.test(call)), cloud.calls.join()); assert.equal(a.engine.activity().filter(item => item.kind === "move").length, 3); assert.deepEqual(cloud.tree("work/"), a.tree());
});

test("改名认不准时按删除加新增处理，内容不丢", async t => {
  const { cloud, a, b } = pair(t); for (const name of ["x", "y", "z"]) a.write(name, "原" + name); await a.sync(); await b.sync();
  // 改名后又改了内容；改名的同时云端改了原文件；目标在云端已被别人占用。
  rename(path.join(a.root, "x"), path.join(a.root, "x2")); fs.writeFileSync(path.join(a.root, "x2"), "改过的x");
  rename(path.join(a.root, "y"), path.join(a.root, "y2")); cloud.overwrite("work/y", "云端改的y");
  rename(path.join(a.root, "z"), path.join(a.root, "z2")); let once = true; cloud.before = at => { if (at === "/move-checked" && once) { once = false; cloud.put("work/z2", "别人的z2"); } };
  await a.engine.sync(); cloud.before = null; await b.engine.sync(); await a.engine.sync();
  const tree = a.tree(); assert.deepEqual(b.tree(), tree); assert.deepEqual(cloud.tree("work/"), tree);
  assert.equal(tree.x2, "改过的x"); assert.equal(tree.y, "云端改的y"); assert.equal(tree.y2, "原y"); assert.equal(tree.z2, "别人的z2"); assert(Object.values(tree).includes("原z"));
});

test("本机移动时不覆盖刚出现的文件，也不动刚改过的文件", async t => {
  for (const change of ["占用", "修改"]) {
    const { cloud, a, b } = pair(t); a.write("旧", "内容"); await a.sync(); await b.sync(); rename(path.join(a.root, "旧"), path.join(a.root, "新")); await a.sync();
    b.restart({ step: name => { if (name === "rename-local") b.write(change === "占用" ? "新" : "旧", "本机刚写的"); } }); await b.engine.sync(); b.restart({ step: undefined }); await b.engine.sync(); await a.engine.sync();
    assert.deepEqual(a.tree(), b.tree()); assert(Object.values(b.tree()).includes("本机刚写的"), change); assert(Object.values(b.tree()).includes("内容"), change); assert.deepEqual(cloud.tree("work/"), sorted(b.tree()));
  }
});

test("冲突的两份可以取出文本对比", async t => {
  for (const mode of ["two-way", "upload-only"]) {
    const machine = setup(t, { mode }); machine.write("a.txt", "本机\n第二行"); machine.cloud.put("work/a.txt", "云端\n第二行"); machine.write("b.bin", "a\0b"); machine.cloud.put("work/b.bin", "c\0d"); await machine.sync("attention");
    const [text, binary] = ["a.txt", "b.bin"].map(name => machine.engine.state.conflicts().find(item => item.path === name));
    assert.deepEqual(new Set(Object.values(await machine.engine.compare(text.id))), new Set(["本机\n第二行", "云端\n第二行"])); assert.equal((await machine.engine.compare(binary.id)).original, null);
  }
});

test("在每一步强制结束进程，重启后结果与不中断相同", async t => {
  const child = fileURLToPath(new URL("./support/sync-child.mjs", import.meta.url));
  const run = options => new Promise(resolve => execFile(process.execPath, ["--no-warnings", child, JSON.stringify(options)], (error, stdout, stderr) => resolve({ killed: error?.signal === "SIGKILL" || error?.code === 1 && !stderr, out: stdout ? JSON.parse(stdout) : null, stderr })));
  /** 两边各有新增、修改、删除、冲突和文件夹，再从第 kill 步中断。 */
  const scenario = async (mode, kill) => {
    const dir = temp(t), cloud = new MockCloud(), a = new Machine(dir, cloud, { mode, propagateDeletes: true });
    for (const name of ["改本地", "改云端", "删本地", "删云端", "冲突", "本地旧名", "云端旧名", "本地夹/1", "本地夹/2", "云端夹/1", "云端夹/2"]) a.write(name, `原-${name}`);
    await a.engine.sync(); a.engine.close();
    a.write("改本地", "新-本地"); cloud.overwrite("work/改云端", "新-云端"); a.remove("删本地"); cloud.remove("work/删云端"); a.write("冲突", "冲突-本地"); cloud.overwrite("work/冲突", "冲突-云端");
    a.remove("本地夹"); cloud.remove("work/云端夹/"); rename(path.join(a.root, "本地旧名"), path.join(a.root, "本地新名")); { const value = cloud.objects.get("work/云端旧名"); cloud.objects.delete("work/云端旧名"); cloud.objects.set("work/云端新名", value); cloud.log("work/云端旧名"); cloud.log("work/云端新名"); } a.write("新夹/x", "x"); cloud.put("work/云新/y", "y"); fs.utimesSync(path.join(a.root, "冲突"), 1_700_000_000, 1_700_000_000); cloud.objects.get("work/冲突").at = 1_700_000_000;
    const before = new Set([...cloud.contents(), ...a.contents()].filter(text => !cloud.skipped.includes(text))), server = await cloud.serve();
    try {
      const options = { url: server.url, local: a.root, db: a.db, trash: a.bin, mode }, first = await run({ ...options, kill });
      if (kill) assert(first.killed, `第 ${kill} 步没有中断：${first.stderr}`);
      const last = kill ? await run({ ...options, kill: 0 }) : first;
      assert(last.out, last.stderr); assert.equal(last.out.pause, null);
      const after = new Set([...cloud.contents(), ...a.contents()]);
      for (const text of before) assert(after.has(text), `第 ${kill} 步中断后丢失「${text}」`);
      return { count: first.out?.count, local: a.tree(), remote: cloud.tree("work/") };
    } finally { server.close(); }
  };
  for (const mode of ["two-way", "upload-only"]) {
    const expected = await scenario(mode, 0); assert(expected.count > 10); assert.equal(Object.keys(expected.remote).filter(key => key.includes("冲突 ")).length, 1);
    const queue = Array.from({ length: expected.count }, (_, i) => i + 1);
    await Promise.all(Array.from({ length: 4 }, async () => { for (let kill; (kill = queue.shift());) { const { local, remote } = await scenario(mode, kill); assert.deepEqual({ local, remote }, { local: expected.local, remote: expected.remote }, `${mode} 第 ${kill} 步`); } }));
  }
});

test("反向代理压缩文本并改写版本号时照常下载；版本始终对不上时说明是哪个文件，不一直显示等待", async t => {
  const a = setup(t), { cloud } = a, upstream = cloud.upstream;
  cloud.put("work/长文档.md", "正文".repeat(5000));
  // 与常见代理一致：普通请求会被压缩，版本号加后缀或去掉；分段读取原样返回。
  let rewrite = etag => etag.replace(/"$/, '-gzip"'), always = false, asked = 0;
  cloud.upstream = async (route, init = {}) => {
    const response = await upstream(route, init);
    if (!route.includes("/content")) return response;
    asked++;
    const headers = new Headers(init.headers);
    if (!always && (headers.has("range") || /identity/.test(headers.get("accept-encoding") ?? ""))) return response;
    const out = new Headers(response.headers), etag = rewrite(out.get("etag")); if (etag) out.set("etag", etag); else out.delete("etag");
    return new Response(response.body, { status: response.status, headers: out });
  };
  a.restart();
  await a.sync(); assert.equal(a.tree()["长文档.md"], "正文".repeat(5000)); assert.equal(asked, 1);
  // 连分段读取也改写：后缀认得出来，去掉版本号的认不出来。
  always = true; cloud.put("work/二.md", "第二份"); await a.sync(); assert.equal(a.tree()["二.md"], "第二份");
  rewrite = () => ""; cloud.put("work/三.md", "第三份"); cloud.put("work/四.txt", "第四份");
  const outcome = await a.sync("attention");
  assert.deepEqual(outcome.issues.map(item => [item.path, item.kind]).sort(), [["三.md", "failed"], ["四.txt", "failed"]]);
  assert.match(outcome.issues[0].message, /版本与清单不一致/); assert(outcome.next, "稍后还会重试");
  always = false; await a.sync(); assert.equal(a.tree()["三.md"], "第三份"); assert.equal(a.tree()["四.txt"], "第四份");
});
