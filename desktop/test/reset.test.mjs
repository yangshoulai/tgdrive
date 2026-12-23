// 只使用临时目录，不接触真实的应用数据。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { wipeAppData } from "../dist/reset.js";

const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "x"); };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-reset-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("重置删除索引、模型、本机副本、缓存与更新包，保留加密密钥和用户的文件", t => {
  const root = fixture(t), data = path.join(root, "Tessera"), storage = path.join(root, "disk", "Tessera Storage"), updates = path.join(root, "tessera-desktop-updater");
  for (const name of ["profiles/default/accounts/a/smart-index.sqlite", "tools/chinese-clip-b16-v1/model.onnx", "storage/a/blob", "open/a/draft", "Partitions/p/Cache/x",
    "Cache/x", "Local Storage/leveldb/x", "logs/main.log", "settings.json"]) write(path.join(data, name));
  write(path.join(data, "Local State")); write(path.join(data, "我的笔记.txt"));
  write(path.join(storage, "blob")); write(path.join(root, "disk", "照片.jpg")); write(path.join(updates, "pending", "update.zip"));
  assert.deepEqual(wipeAppData(data, { storage, updates }), []);
  assert.deepEqual(fs.readdirSync(data).sort(), ["Local State", "我的笔记.txt"].sort());
  assert.deepEqual(fs.readdirSync(path.join(root, "disk")), ["照片.jpg"]);
  assert.equal(fs.existsSync(updates), false);
});

test("存储位置不是应用自己建的文件夹时不删除", t => {
  const root = fixture(t), storage = path.join(root, "工作资料");
  write(path.join(storage, "合同.pdf"));
  wipeAppData(path.join(root, "Tessera"), { storage, updates: storage });
  assert.equal(fs.existsSync(path.join(storage, "合同.pdf")), true);
});
