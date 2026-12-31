// 其他 AI 应用查询知识库时的授权（desktop/src/indexing/controller.ts 的 external）：撤销对正在询问和正在进行的查询同样有效。
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// 控制器引用了 Electron 的几个模块，但这里的路径不会用到：用空模块代替，不启动 Electron。
registerHooks({ resolve: (name, context, next) => name === "electron" ? { url: "data:text/javascript," + ["powerMonitor", "BrowserWindow", "app", "ipcMain", "session", "net", "protocol", "screen", "nativeTheme", "dialog", "shell", "utilityProcess", "powerSaveBlocker"].map(item => `export const ${item}={};`).join(""), shortCircuit: true } : next(name, context) });
const { IndexController } = await import("../dist/indexing/controller.js");

function setup(access) {
  const asked = [], controller = Object.create(IndexController.prototype);
  const state = { answer: null, read: null };
  const rpc = { call: async name => {
    if (name === "knowledge") return { bases: [{ id: "b1", name: "手册", access, folders: [], exclude: [] }] };
    if (state.read) await state.read;
    return { bases: [], items: [{ key: "手册.txt", etag: "e1", kind: "text", state: "ready", text: "年假五天", bases: ["b1"] }] };
  } };
  Object.assign(controller, {
    epoch: 0, accessRevision: 0, externalRevision: 0, externalAbort: new AbortController(), abort: new AbortController(), approved: new Set(), declined: new Map(),
    asking: Promise.resolve(), assert() {}, queried() {}, manifest: async () => ({ files: [{ key: "手册.txt", etag: "e1" }] }),
    // 与确认窗口相同：信号取消时按「没有允许」关闭。
    opt: { online: () => true, confirm: (question, signal) => new Promise(resolve => { asked.push(question); state.answer = resolve; signal.addEventListener("abort", () => resolve(false)); }) },
  });
  return { controller, asked, state, search: () => controller.external(rpc, { name: "knowledge_search", terms: ["年假"], external: "Claude" }) };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("询问时关闭读取：询问撤下，之后点允许也不留下授权，重新打开后可以再问", async () => {
  const { controller, asked, state, search } = setup("ask"), pending = search();
  pending.catch(() => undefined);
  await settle();
  assert.equal(asked.length, 1);
  controller.revokeExternal();
  state.answer(true);
  await assert.rejects(pending, /授权已撤销/);
  assert.deepEqual([controller.approved.size, controller.declined.size], [0, 0]);
  const again = search(); await settle();
  assert.equal(asked.length, 2, "没有被当成用户拒绝");
  state.answer(true);
  assert.equal((await again).passages[0].text, "年假五天");
  assert.equal(controller.approved.size, 1);
});

test("查询途中关闭读取：不返回原文；助手自己的查询不受影响", async () => {
  const { controller, state, search } = setup("allow");
  let release;
  state.read = new Promise(resolve => { release = resolve; });
  const pending = search(); pending.catch(() => undefined);
  await settle();
  const revision = controller.revision("对话 1");
  controller.revokeExternal();
  release();
  await assert.rejects(pending, /授权已撤销/);
  assert.equal(controller.revision("对话 1"), revision);
});
