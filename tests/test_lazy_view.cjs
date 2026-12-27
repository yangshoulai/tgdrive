// Run with: node --test tests/test_lazy_view.cjs
// 按需分块加载失败（web/src/lazy.tsx）：不能反复重试渲染，桌面小窗在服务器更新后自动换到最新版本。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("../web/node_modules/typescript");

const source = fs.readFileSync(path.join(__dirname, "../web/src/lazy.tsx"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;

function setup() {
  const events = [], store = new Map();
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: { Component: class {}, Suspense: "suspense", useState: initial => [typeof initial === "function" ? initial() : initial] },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "./ui": { Button: "button", EmptyState: "empty", toast: { error: () => events.push("toast") } },
  };
  const window = { location: { pathname: "/desktop/", reload: () => events.push("reload") } };
  const sessionStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const mod = { exports: {} };
  new Function("module", "exports", "require", "window", "sessionStorage", "fetch", compiled)(mod, mod.exports, name => modules[name], window, sessionStorage,
    async (url, options) => { events.push(`fetch ${url} ${options.cache}`); });
  return { ...mod.exports, events, store };
}
const thrown = run => { try { run(); } catch (error) { return error; } return assert.fail("应当抛出"); };
const settle = () => new Promise(resolve => setImmediate(resolve));

test("a failed chunk keeps failing until remounted, without loading again", async () => {
  const { lazyView } = setup();
  let loads = 0, broken = true;
  const failure = new TypeError("Failed to fetch dynamically imported module");
  const Page = () => "page";
  const View = lazyView(async () => { loads++; if (broken) throw failure; return { Page }; }, module => module.Page);
  const content = View({}).props.children;
  await thrown(() => content.type({}));
  assert.equal(loads, 1);
  // React 出错后会立刻再渲染一次：必须得到同一个错误，不能又开始加载。
  for (let i = 0; i < 5; i++) assert.equal(thrown(() => content.type({})), failure);
  await settle();
  assert.equal(loads, 1);
  // 用户重新打开：再试一次，成功后正常显示。
  broken = false;
  const again = View({}).props.children;
  await thrown(() => again.type({}));
  assert.equal(loads, 2);
  assert.equal(again.type({}).type, Page);
});

test("a window whose chunk is gone refreshes the entry page once, then reports the failure", async () => {
  const { windowChunk, events, store } = setup();
  const failure = new TypeError("missing chunk");
  const load = windowChunk(() => Promise.reject(failure));
  let finished = false;
  void load().then(() => { finished = true; }, () => { finished = true; });
  await settle(); await settle();
  assert.deepEqual(events, ["fetch /desktop/ no-store", "reload"]);
  assert.equal(finished, false, "等待重新加载，不先闪出失败提示");
  await assert.rejects(load(), failure);
  assert.equal(events.length, 2, "短时间内不反复刷新");
  store.set("tessera:window-reloaded", String(Date.now() - 60_000));
  void load().catch(() => undefined);
  await settle(); await settle();
  assert.equal(events.length, 4);
  assert.equal(await windowChunk(async () => "ok")(), "ok");
});

test("a dialog that fails to load closes itself, so the next click tries again", async () => {
  const { lazyView, events } = setup();
  let loads = 0, closed = 0;
  const View = lazyView(async () => { loads++; if (loads === 1) throw new TypeError("gone"); return { Dialog: () => "dialog" }; }, module => module.Dialog);
  const open = () => View({ onClose: () => closed++ });
  const shown = open(), content = shown.props.children;
  await thrown(() => content.type(content.props));
  const node = shown.type(shown.props), boundary = new node.type();
  boundary.props = node.props; boundary.state = { failed: true };
  boundary.componentDidCatch();
  assert.equal(closed, 1);
  assert.deepEqual(events, ["toast"]);
  const again = open().props.children;
  await thrown(() => again.type(again.props));
  assert.equal(loads, 2);
});

test("only failures inside dialogs and drawers show a toast", () => {
  const { Loadable, events } = setup();
  const boundary = fallback => { const node = Loadable({ children: null, fallback }); const item = new node.type(); item.props = node.props; item.state = { failed: true }; item.componentDidCatch(); return item.render(); };
  assert.equal(boundary(null), null);
  assert.deepEqual(events, ["toast"]);
  assert.equal(boundary({}).type, "empty");
  assert.deepEqual(events, ["toast"]);
});
