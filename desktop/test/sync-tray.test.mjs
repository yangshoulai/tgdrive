// 托盘里的「文件夹同步」菜单（desktop/src/sync/tray.ts）。
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { syncHint, syncMenu, syncMenuKey } from "../dist/sync/tray.js";

const view = (id, status, extra = {}) => ({ id, local: path.join("/tmp", id), remote: `工作/${id}/`, status, reason: null, message: null, ...extra });
const build = views => { const calls = [], act = Object.fromEntries(["now", "pause", "reveal", "open", "openCloud"].map(name => [name, (...args) => calls.push([name, ...args])])); return { calls, menu: syncMenu(views, act) }; };
const labels = items => items.filter(item => item.type !== "separator").map(item => item.label);

test("总状态：先说需要处理的，断网不算需要处理", () => {
  const title = views => build(views).menu.label.replace("文件夹同步：", "");
  assert.equal(title(null), "等待联网登录"); assert.equal(title([]), "未添加文件夹");
  assert.equal(title([view("a", "attention"), view("b", "syncing")]), "1 个需要处理"); assert.equal(title([view("a", "syncing"), view("b", "synced")]), "正在同步 1 个");
  assert.equal(title([view("a", "stopped", { reason: "offline" })]), "连不上服务器"); assert.equal(title([view("a", "stopped", { reason: "root" })]), "1 个需要处理");
  assert.equal(title([view("a", "paused"), view("b", "paused")]), "已暂停"); assert.equal(title([view("a", "paused"), view("b", "synced")]), "已同步");
  assert.equal(syncHint([view("a", "synced")]), ""); assert.equal(syncHint(null), ""); assert.equal(syncHint([view("a", "syncing")]), "文件夹同步：正在同步 1 个");
});

test("每个文件夹的操作对应到自己", () => {
  const { calls, menu } = build([view("a", "synced"), view("b", "paused"), view("c", "stopped", { reason: "root", message: "找不到这个文件夹" })]), [a, b, c] = menu.submenu;
  assert.deepEqual(labels(a.submenu), ["立即检查", "暂停", "打开本机文件夹", "打开云端文件夹", "查看详情"]); assert.deepEqual(labels(b.submenu), ["继续同步", "打开本机文件夹", "打开云端文件夹", "查看详情"]);
  assert.deepEqual(labels(c.submenu).slice(0, 2), ["找不到这个文件夹", "查看并处理"]);
  for (const item of [...a.submenu, b.submenu[0], c.submenu[1]]) item.click?.();
  assert.deepEqual(calls, [["now", "a"], ["pause", "a", true], ["reveal", "a"], ["openCloud", "工作/a/"], ["open", "a"], ["pause", "b", false], ["open", "c"]]);
});

test("全部操作只在有多个文件夹时出现；都暂停时改为全部继续", () => {
  assert.deepEqual(labels(build([view("a", "synced")]).menu.submenu), ["a — 已同步", "打开同步"]); assert.deepEqual(labels(build([]).menu.submenu), ["添加文件夹"]);
  const { calls, menu } = build([view("a", "paused"), view("b", "paused")]), item = name => menu.submenu.find(entry => entry.label === name);
  assert.equal(item("全部立即检查").enabled, false); item("全部继续").click(); assert.deepEqual(calls, [["pause", null, false]]);
});

test("名称里的 & 照常显示；只有进度变化时不重建菜单", () => {
  assert.equal(build([view("R&D", "synced")]).menu.submenu[0].label, "R&&D — 已同步");
  const before = syncMenuKey([view("a", "syncing", { progress: { done: 1 } })]);
  assert.equal(syncMenuKey([view("a", "syncing", { progress: { done: 2 } })]), before); assert.notEqual(syncMenuKey([view("a", "synced")]), before);
});
