// 用内存索引和独立临时文件验证账号切换，不初始化传输或缓存数据库。
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileEngine } from "../dist/engine/engine.js";
import { checkAssistantOpen, normalPath, verifiedFiles } from "../dist/assistant-access.js";
import { DownloadQueue, safeName } from "../dist/transfer/downloads.js";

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
