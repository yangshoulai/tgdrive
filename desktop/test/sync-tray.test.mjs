// 托盘里的「文件夹同步」菜单（desktop/src/sync/tray.ts）。
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { syncHint, syncMenu, syncMenuKey } from "../dist/sync/tray.js";

const view = (id, status, extra = {}) => ({ id, local: path.join("/tmp", id), remote: `工作/${id}/`, status, reason: null, message: null, ...extra });
const build = views => { const calls = [], act = Object.fromEntries(["now", "pause", "reveal", "open"].map(name => [name, (...args) => calls.push([name, ...args])])); return { calls, menu: syncMenu(views, act) }; };
const labels0 = menu => menu.map(item => item.label);
const labels = items => items.filter(item => item.type !== "separator").map(item => item.label);

test("平时合并成一行并写数量，断网不算需要处理", () => {
  const title = (...views) => labels0(build(views).menu);
  assert.deepEqual(labels0(build(null).menu), ["文件夹同步（等待联网登录）"]); assert.deepEqual(title(), ["添加同步文件夹"]);
  assert.deepEqual(title(view("a", "synced"), view("b", "synced")), ["文件夹同步（2 个已同步）"]);
  assert.deepEqual(title(view("a", "syncing"), view("b", "synced")), ["文件夹同步（正在同步 1 个）"]);
  assert.deepEqual(title(view("a", "stopped", { reason: "offline" })), ["文件夹同步（连不上服务器）"]);
  assert.deepEqual(title(view("a", "paused"), view("b", "paused")), ["文件夹同步（已暂停）"]);
  assert.equal(syncHint([view("a", "synced")]), ""); assert.equal(syncHint(null), ""); assert.equal(syncHint([view("a", "syncing")]), "文件夹同步：正在同步 1 个");
});

test("需要处理的文件夹列在第一层并写明原因，点击直接打开它的详情", () => {
  const { calls, menu } = build([view("工作", "attention", { conflicts: 3 }), view("照片", "attention", { held: { local: 2, remote: 40 }, issues: 1 }), view("c", "stopped", { reason: "root" }), view("d", "synced")]);
  assert.deepEqual(labels0(menu), ["工作 · 3 个冲突", "照片 · 42 个删除待确认，1 个文件未同步", "c · 已停下", "文件夹同步（1 个已同步）"]);
  menu[0].click(); menu[2].click(); assert.deepEqual(calls, [["open", "工作"], ["open", "c"]]);
  assert.deepEqual(labels0(build([view("a", "attention")]).menu), ["a · 需要处理", "文件夹同步"]);
});

test("展开后可以打开每个文件夹、检查和暂停全部，没有第三层", () => {
  const { calls, menu } = build([view("a", "synced"), view("b", "paused")]), sub = menu[0].submenu;
  assert.deepEqual(labels(sub), ["打开「a」", "打开「b」", "立即检查", "暂停同步", "查看文件夹同步"]); assert.ok(sub.every(item => !item.submenu));
  for (const item of sub) item.click?.();
  assert.deepEqual(calls, [["reveal", "a"], ["reveal", "b"], ["now", null], ["pause", null, true], ["open"]]);
  const paused = build([view("a", "paused"), view("b", "paused")]), rows = paused.menu[0].submenu;
  assert.equal(rows.find(item => item.label === "立即检查").enabled, false); rows.find(item => item.label === "继续同步").click(); assert.deepEqual(paused.calls, [["pause", null, false]]);
});

test("名称里的 & 照常显示；只有进度变化时不重建菜单，冲突数变化时重建", () => {
  assert.equal(build([view("R&D", "synced")]).menu[0].submenu[0].label, "打开「R&&D」");
  assert.notEqual(syncMenuKey([view("a", "attention", { conflicts: 1 })]), syncMenuKey([view("a", "attention", { conflicts: 2 })]));
  const before = syncMenuKey([view("a", "syncing", { progress: { done: 1 } })]);
  assert.equal(syncMenuKey([view("a", "syncing", { progress: { done: 2 } })]), before); assert.notEqual(syncMenuKey([view("a", "synced")]), before);
});
