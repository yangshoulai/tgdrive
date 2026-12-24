// 托盘里的「文件夹同步」菜单（desktop/src/sync/tray.ts）。
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { syncHint, syncMenu, syncMenuKey } from "../dist/sync/tray.js";

const view = (id, status, extra = {}) => ({ id, local: path.join("/tmp", id), remote: `工作/${id}/`, status, reason: null, message: null, ...extra });
const build = views => { const calls = [], act = Object.fromEntries(["now", "pause", "reveal", "open", "openCloud"].map(name => [name, (...args) => calls.push([name, ...args])])); return { calls, menu: syncMenu(views, act) }; };
/** 第一行是总状态；没有添加文件夹时只有「添加同步文件夹」。 */
const syncMenuTitle = menu => menu[0].label.replace("文件夹同步：", "");
const labels = items => items.filter(item => item.type !== "separator").map(item => item.label);

test("总状态：先说需要处理的，断网不算需要处理", () => {
  const title = views => syncMenuTitle(build(views).menu);
  assert.equal(title(null), "等待联网登录"); assert.equal(title([]), "添加同步文件夹");
  assert.equal(title([view("a", "attention"), view("b", "syncing")]), "1 个需要处理"); assert.equal(title([view("a", "syncing"), view("b", "synced")]), "正在同步 1 个");
  assert.equal(title([view("a", "stopped", { reason: "offline" })]), "连不上服务器"); assert.equal(title([view("a", "stopped", { reason: "root" })]), "1 个需要处理");
  assert.equal(title([view("a", "paused"), view("b", "paused")]), "已暂停"); assert.equal(title([view("a", "paused"), view("b", "synced")]), "已同步");
  assert.equal(syncHint([view("a", "synced")]), ""); assert.equal(syncHint(null), ""); assert.equal(syncHint([view("a", "syncing")]), "文件夹同步：正在同步 1 个");
});

test("每个文件夹直接列在第一层，操作只展开一层并对应到自己", () => {
  const { calls, menu } = build([view("a", "synced"), view("b", "paused"), view("c", "stopped", { reason: "root", message: "找不到这个文件夹" })]), [title, a, b, c, all] = menu;
  assert.equal(title.enabled, false); assert.deepEqual([a, b, c, all].map(item => item.label), ["a — 已同步", "b — 已暂停", "c — 已停下", "全部文件夹"]);
  assert.deepEqual(labels(a.submenu), ["查看详情", "立即检查", "暂停", "打开本机文件夹", "打开云端文件夹"]); assert.deepEqual(labels(b.submenu), ["查看详情", "继续同步", "打开本机文件夹", "打开云端文件夹"]);
  assert.deepEqual(labels(c.submenu).slice(0, 2), ["找不到这个文件夹", "查看并处理"]);
  assert.ok([a, b, c, all].every(item => item.submenu.every(child => !child.submenu)), "没有第三层");
  for (const item of [...a.submenu, b.submenu.find(child => child.label === "继续同步"), c.submenu[1]]) item.click?.();
  assert.deepEqual(calls, [["open", "a"], ["now", "a"], ["pause", "a", true], ["reveal", "a"], ["openCloud", "工作/a/"], ["pause", "b", false], ["open", "c"]]);
});

test("全部操作只在有多个文件夹时出现；都暂停时改为继续同步", () => {
  assert.deepEqual(labels(build([view("a", "synced")]).menu), ["文件夹同步：已同步", "a — 已同步"]); assert.deepEqual(labels(build([]).menu), ["添加同步文件夹"]);
  assert.deepEqual(labels(build(null).menu), ["文件夹同步：等待联网登录"]);
  const { calls, menu } = build([view("a", "paused"), view("b", "paused")]), all = menu.at(-1).submenu;
  assert.equal(all[0].enabled, false); all.find(entry => entry.label === "继续同步").click(); assert.deepEqual(calls, [["pause", null, false]]);
});

test("名称里的 & 照常显示；只有进度变化时不重建菜单", () => {
  assert.equal(build([view("R&D", "synced")]).menu[1].label, "R&&D — 已同步");
  const before = syncMenuKey([view("a", "syncing", { progress: { done: 1 } })]);
  assert.equal(syncMenuKey([view("a", "syncing", { progress: { done: 2 } })]), before); assert.notEqual(syncMenuKey([view("a", "synced")]), before);
});
