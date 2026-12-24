// 多账号（docs/desktop-client-design.md §7.10）：登录状态的保存、切换、失效与移除。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Accounts } from "../dist/accounts.js";

const dirs = []; after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
const flip = data => Buffer.from([...data].map(byte => byte ^ 0x5a));
const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-accounts-")); dirs.push(dir);
  const options = { file: path.join(dir, "accounts.bin"), seal: async text => flip(Buffer.from(text)), open: async data => flip(data).toString() };
  return { options, load: () => Accounts.load(options) };
};
const cookie = (value, expires = Date.now() + 60_000) => ({ name: "tg_session", value, path: "/api", expires });
const alice = { bucket_id: 1, username: "alice@example.com", display_name: "小艾" }, bob = { bucket_id: 2, username: "bob@example.com" };

test("切换：存下当前账号的登录，换上目标账号的；重启后仍然可用", async () => {
  const { options, load } = setup(), accounts = await load();
  await accounts.signedIn(alice);
  assert.deepEqual(await accounts.leave([cookie("a")], null), []);
  assert.equal(accounts.active, null);
  await accounts.signedIn(bob);
  assert.equal(accounts.slot, "a2"); // 第一个账号沿用旧文件，之后的各用各的
  assert.deepEqual((await accounts.leave([cookie("b")], 1)).map(item => item.value), ["a"]);
  assert.equal(accounts.slot, "");
  assert(!fs.readFileSync(options.file).includes("alice@example.com"));
  const again = await load();
  assert.deepEqual(again.list().map(item => [item.id, item.name, item.active, item.signedIn]), [[1, "小艾", true, true], [2, "bob@example.com", false, true]]);
  assert.deepEqual((await again.leave([cookie("a2")], 2)).map(item => item.value), ["b"]);
});

test("没有选保持登录的账号重启后需要重新登录，过期的登录不会换上", async () => {
  const { load } = setup(), accounts = await load();
  await accounts.signedIn(alice); await accounts.leave([cookie("a", null)], null); await accounts.signedIn(bob);
  assert.equal(accounts.list()[0].signedIn, true);
  assert.equal((await load()).list()[0].signedIn, false);
  await accounts.leave([cookie("b", Date.now() + 5)], 1);
  assert.deepEqual(await accounts.leave([cookie("a")], 2, Date.now() + 1000), []);
});

test("失效后保留账号，移除后腾出的位置不影响其他账号", async () => {
  const { load } = setup(), accounts = await load();
  await accounts.signedIn(alice); await accounts.leave([cookie("a")], null); await accounts.signedIn(bob);
  await accounts.expired();
  assert.deepEqual(accounts.list().map(item => [item.id, item.active, item.signedIn]), [[1, false, true], [2, false, false]]);
  await accounts.signedIn(bob); await accounts.remove(1);
  assert.equal(accounts.slot, "a2"); assert.equal(accounts.list().length, 1);
});

test("写入失败时不切换", async () => {
  const { options, load } = setup(), accounts = await load();
  await accounts.signedIn(alice);
  const { seal } = options; options.seal = async () => { throw new Error("钥匙串不可用"); };
  await assert.rejects(accounts.leave([cookie("a")], null), /钥匙串/);
  assert.equal(accounts.active, 1);
  options.seal = seal; await accounts.leave([cookie("a")], null); assert.equal(accounts.active, null);
});
