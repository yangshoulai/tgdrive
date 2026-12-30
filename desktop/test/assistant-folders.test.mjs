// 允许文件助手查看的本机文件夹（desktop/src/assistant-folders.ts）：只能看授权范围，不经过链接，不给出完整路径。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AssistantFolders } from "../dist/assistant-folders.js";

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
