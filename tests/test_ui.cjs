const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const ts = require("../web/node_modules/typescript");
const { bundle, load, read, root, run } = require("./support.cjs");

describe("补封面", () => {
  // 补封面没有取得生成权时的后续处理（web/src/user/thumbnail-backfill.ts）：真正运行 useThumbnailBackfill，只替换 React 的两个钩子、时钟与服务器。
  const fromWeb = require("node:module").createRequire(path.join(__dirname, "../web/package.json"));

  const code = bundle("user/thumbnail-backfill.ts", { external: ["react"] });

  /** answers：依次给出的 /thumbnail/claim 结果（最后一个重复使用）；status：/thumbnail/status 返回的状态，可随时间变化。 */
  async function browse({ answers, status = () => ({}), content = 200, minutes = 3 }) {
    let now = 1_000_000, serial = 0;
    const timers = new Map(), calls = { claim: 0, status: 0, content: 0 }, saved = [], reports = [], stops = [];
    const setTimer = (run, delay = 0) => { timers.set(++serial, { run, at: now + delay }); return serial; };
    const clearTimer = id => timers.delete(id);
    const file = { key: "图片/新图.png", etag: "e1", size: 1000, content_type: "image/png", thumbnails: [], thumbnail_status: "missing" };
    const reply = (value, code = 200) => new Response(code === 204 ? null : JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
    const fetch = async input => {
      const url = String(input?.url ?? input);
      if (url.includes("/thumbnail/claim")) return reply(answers[Math.min(calls.claim++, answers.length - 1)]);
      if (url.includes("/thumbnail/status")) { calls.status++; return reply({ files: { [file.key]: { etag: file.etag, thumbnails: [], thumbnail_status: "missing", ...status(now - 1_000_000) } } }); }
      if (url.includes("/content")) { calls.content++; return new Response("", { status: content }); }
      return reply({});
    };
    const window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, setTimeout: setTimer, clearTimeout: clearTimer, setInterval: () => 0, clearInterval() {},
      location: { pathname: "/", search: "", origin: "http://localhost", href: "http://localhost/" } };
    const document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, cookie: "" };
    class Clock extends Date { static now() { return now; } }
    const hooks = { ...fromWeb("react"), useRef: value => ({ current: value }), useEffect: run => { const stop = run(); if (stop) stops.push(stop); }, useCallback: value => value };
    const loaded = { exports: {} };
    new Function("module", "exports", "require", "window", "document", "navigator", "fetch", "Date", "localStorage", code)(loaded, loaded.exports,
      name => name === "react" ? hooks : fromWeb(name), window, document, { onLine: true }, fetch, Clock, { removeItem() {}, getItem: () => null, setItem() {} });
    loaded.exports.setCoverReporter(report => reports.push(report.outcome + "：" + report.reason));
    loaded.exports.useThumbnailBackfill([file], true, (_, variants) => { saved.push([Math.round((now - 1_000_000) / 1000), variants]); file.thumbnails = variants; });
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(setImmediate); };
    await settle();
    const end = now + minutes * 60_000;
    for (;;) {
      const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (!next || next.at > end) break;
      timers.delete(id); now = Math.max(now, next.at); next.run();
      await settle();
    }
    stops.forEach(stop => stop());
    return { calls, saved, reports };
  }

  test("封面已在别处生成：查一次服务器并更新列表", async () => {
    const { calls, saved, reports } = await browse({ answers: [{ token: null, reason: "exists" }], status: () => ({ thumbnails: ["thumb", "grid"], thumbnail_status: "ready" }) });
    assert.deepEqual(saved, [[1, ["thumb", "grid"]]]);
    assert.deepEqual([calls.claim, calls.status], [1, 1]);
    assert.deepEqual(reports, ["skipped：已在别处生成，列表已更新"]);
  });

  test("别处正在生成：隔几秒再看，出结果后更新列表", async () => {
    const { saved } = await browse({ answers: [{ token: null }], status: at => at > 6000 ? { thumbnails: ["thumb"], thumbnail_status: "ready" } : {} });
    assert.equal(saved.length, 1);
    assert.ok(saved[0][0] >= 6 && saved[0][0] <= 15, `第 ${saved[0][0]} 秒`);
  });

  test("别处确认没有封面时记下结果；文件已变化或类型不支持时不更新", async () => {
    assert.deepEqual((await browse({ answers: [{ token: null, reason: "exists" }], status: () => ({ thumbnail_status: "unavailable" }) })).saved, [[1, ["none"]]]);
    assert.deepEqual((await browse({ answers: [{ token: null, reason: "exists" }], status: () => ({ etag: "e2", thumbnails: ["thumb"] }) })).saved, []);
    const unsupported = await browse({ answers: [{ token: null, reason: "unsupported" }] });
    assert.deepEqual([unsupported.calls.claim, unsupported.calls.status], [1, 0]);
  });

  test("一直占用时有次数上限，只记录一次", async () => {
    const { calls, saved, reports } = await browse({ answers: [{ token: null }], minutes: 30 });
    assert.equal(calls.claim, 7);
    assert.deepEqual(saved, []);
    assert.deepEqual(reports.filter(line => line.startsWith("skipped")).length, 1);
  });

  test("对方放弃后接手；图片读取失败时只在当前页面再试一次", async () => {
    const { calls, reports } = await browse({ answers: [{ token: null }, { token: "t", expires_in: 90 }], content: 500, minutes: 10 });
    assert.equal(calls.claim, 3);
    assert.equal(reports.filter(line => line.startsWith("failed")).length, 2);
  });
});

describe("封面保存顺序", () => {
  // 封面三种规格的保存顺序（web/src/thumbnails.ts 的 saveThumbnails）：小图最后写，别的页面不会读到缺网格图的半套结果。
  const fromWeb = require("node:module").createRequire(path.join(__dirname, "../web/package.json"));

  const code = bundle("thumbnails.ts", { external: ["react"] });
  const data = value => "data:image/webp;base64," + Buffer.from(value).toString("base64");
  const result = { thumb: data("t"), grid: data("g"), poster: data("p") };

  /** fail：按「规格 → 依次返回的状态码」给出失败，用完后都成功。 */
  async function save(fail = {}, value = result) {
    const started = [], finished = [];
    const fetch = async (_, init) => {
      const { variant } = JSON.parse(init.body);
      started.push(variant);
      await new Promise(resolve => setTimeout(resolve, variant === "thumb" ? 1 : 15));
      const status = fail[variant]?.shift() ?? 204;
      if (status === 204) finished.push(variant);
      return status === 204 ? new Response(null, { status }) : new Response(JSON.stringify({ error: "x" }), { status, headers: { "content-type": "application/json" } });
    };
    const events = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
    const window = { ...events, setTimeout, clearTimeout, location: { pathname: "/", search: "", origin: "http://localhost", href: "http://localhost/" } };
    const loaded = { exports: {} };
    new Function("module", "exports", "require", "window", "document", "fetch", "localStorage", code)(loaded, loaded.exports, fromWeb, window,
      { ...events, cookie: "", visibilityState: "visible" }, fetch, { removeItem() {}, getItem: () => null, setItem() {} });
    return { saved: await loaded.exports.saveThumbnails("图片/a.png", value, { etag: "e", ticket: "t" }), started, finished };
  }

  test("网格图与预览图都写完后才写小图", async () => {
    const { saved, started, finished } = await save();
    assert.deepEqual(saved, ["thumb", "grid", "poster"]);
    assert.deepEqual(started, ["grid", "poster", "thumb"]);
    assert.equal(finished.at(-1), "thumb");
  });

  test("服务器出错时网格图再试一次", async () => {
    const { saved, started } = await save({ grid: [500] });
    assert.deepEqual(saved, ["thumb", "grid", "poster"]);
    assert.equal(started.filter(item => item === "grid").length, 2);
  });

  test("空间不足等明确拒绝不重试，仍保存小图", async () => {
    const { saved, started } = await save({ grid: [400], poster: [400] });
    assert.deepEqual(saved, ["thumb"]);
    assert.deepEqual(started, ["grid", "poster", "thumb"]);
  });

  test("小图片只有列表小图", async () => assert.deepEqual((await save({}, { thumb: result.thumb })).saved, ["thumb"]));
});

describe("文件夹封面", () => {
  // 网格补取文件夹封面与补封面的可见优先级（folder-previews.ts、visible-keys.ts、pagination.ts）。
  const { missingFolderPreviews, loadFolderPreviews } = load("user/folder-previews.ts");
  const { reconcileFilePage } = run(bundle("pagination.ts"), { window: { addEventListener() {}, location: { pathname: "/", search: "", origin: "http://localhost" } } });

  const cover = key => [{ key }];
  const page = (folders, previews) => ({ objects: [], common_prefixes: folders, next_cursor: null, folder_sizes: {}, folder_modified: {}, public_folders: {}, ...(previews && { folder_previews: previews }) });

  test("只补取没有读取过的文件夹，每批最多 200 个", () => {
    assert.deepEqual(missingFolderPreviews(["a/", "b/", "c/"], { "a/": cover("a/1"), "b/": [] }), ["c/"]);
    assert.equal(missingFolderPreviews(Array.from({ length: 450 }, (_, i) => `${i}/`), {}).length, 200);
  });

  test("临时失败会重试，返回结果覆盖每个请求过的文件夹", async () => {
    let calls = 0;
    const read = async () => { if (++calls < 3) throw Object.assign(new Error("busy"), calls === 1 ? {} : { status: 503 }); return { folder_previews: { "a/": cover("a/1") } }; };
    assert.deepEqual(await loadFolderPreviews(["a/", "b/"], read, new AbortController().signal, [1, 1]), { "a/": cover("a/1"), "b/": [] });
    assert.equal(calls, 3);
  });

  test("持续失败、无权限或取消后停止", async () => {
    const attempt = async (error, controller = new AbortController(), delays = [1, 1]) => {
      let calls = 0;
      const result = await loadFolderPreviews(["a/"], async () => { calls++; throw error; }, controller.signal, delays);
      return [result, calls];
    };
    assert.deepEqual(await attempt(new Error("offline")), [null, 3]);
    assert.deepEqual(await attempt(Object.assign(new Error("locked"), { status: 423 })), [null, 1]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    assert.deepEqual(await attempt(new Error("offline"), controller, [60_000]), [null, 1]);
  });

  test("列表视图发起的刷新晚到时，网格保留已补取的封面", () => {
    const shown = page(["a/", "b/"], { "a/": cover("a/1"), "b/": [] });
    assert.equal(reconcileFilePage(shown, page(["a/", "b/"]), true).folder_previews, shown.folder_previews);
    const changed = reconcileFilePage(shown, page(["b/", "c/"]), true);
    assert.deepEqual(changed.folder_previews, { "b/": [] });
    assert.deepEqual(missingFolderPreviews(changed.common_prefixes, changed.folder_previews), ["c/"], "新出现的文件夹继续补取");
    // 仍在列表视图：丢弃旧封面，下次切到网格重新读取。带封面的结果始终以新的为准。
    assert.equal(reconcileFilePage(shown, page(["a/", "b/"])).folder_previews, undefined);
    assert.deepEqual(reconcileFilePage(shown, page(["a/", "b/"], { "a/": [], "b/": [] }), true).folder_previews, { "a/": [], "b/": [] });
  });

  test("可见项随滚动、移除和移动更新", () => {
    class HTMLElement {
      constructor(key, children = []) { this.dataset = key ? { key } : {}; this.children = children; }
      all() { return this.children.flatMap(child => [child, ...child.all()]); }
      querySelectorAll() { return this.all().filter(item => item.dataset.key); }
      contains(node) { return node === this || this.all().includes(node); }
    }
    let intersect, mutate; const observed = new Set();
    class IntersectionObserver { constructor(callback) { intersect = callback; } observe(node) { observed.add(node); } unobserve(node) { observed.delete(node); } disconnect() { observed.clear(); } }
    class MutationObserver { constructor(callback) { mutate = callback; } observe() {} disconnect() {} }
    const { trackVisibleKeys } = run(bundle("user/visible-keys.ts"), { HTMLElement, IntersectionObserver, MutationObserver });
    const a = new HTMLElement("a"), b = new HTMLElement("b"), block = new HTMLElement("", [b]), root = new HTMLElement("", [a, block]);
    const tracker = trackVisibleKeys(root);
    assert.deepEqual([...observed], [a, b]);
    intersect([{ target: a, isIntersecting: true }, { target: b, isIntersecting: true }]);
    assert.deepEqual([...tracker.visible], ["a", "b"]);
    // 整块卸载：不等浏览器通知，立即不再算可见。
    root.children = [a]; mutate([{ removedNodes: [block], addedNodes: [] }]);
    assert.deepEqual([...tracker.visible], ["a"]); assert.deepEqual([...observed], [a]);
    // 排序移动同一个元素，新增记录排在移除之前也要继续观察；已不在容器里的新增节点忽略。
    mutate([{ removedNodes: [], addedNodes: [a, b] }, { removedNodes: [a], addedNodes: [] }]);
    assert.deepEqual([...observed], [a]);
    tracker.stop(); assert.equal(tracker.visible.size, 0); assert.equal(observed.size, 0);
  });
});

describe("配色", () => {
  // 配色列表在 theme.ts 与 build-apps.mjs 的首帧脚本里各写一份；每套配色的浅色和深色令牌都必须完整，
  // 深色品牌蓝兼作深色回退（:root[data-theme="dark"]），其它深色配色要覆盖它的每一项。
  const file = name => fs.readFileSync(path.join(root, name), "utf8");

  const themeTs = file("web/src/theme.ts");
  const values = [...themeTs.match(/COLOR_THEMES = \[([\s\S]*?)\] as const/)[1].matchAll(/value: "(\w+)"/g)].map(m => m[1]);
  const css = file("web/src/styles/00-tokens.css");

  function block(selector) {
    const start = css.indexOf(selector);
    assert.notEqual(start, -1, `缺少 ${selector}`);
    const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
    return new Set([...body.matchAll(/--([\w-]+):/g)].map(m => m[1]));
  }

  test("首帧脚本与 theme.ts 的配色 ID、默认配色一致", () => {
    const build = file("web/build-apps.mjs");
    assert.deepEqual(JSON.parse(build.match(/const colorThemes=(\[[^\]]*\])/)[1].replace(/'/g, '"')), values);
    const fallback = build.match(/\?color:"(\w+)"/)[1];
    assert.equal(themeTs.match(/DEFAULT_COLOR = "(\w+)"/)[1], fallback);
    assert.equal(values[0], fallback);
  });

  test("每套配色的浅色与深色令牌都覆盖墨白定义的全部项目", () => {
    const light = block(':root[data-color-theme="white"]');
    const dark = block(':root[data-theme="dark"][data-color-theme="white"]');
    assert.ok(light.size >= 19 && dark.size >= 19);
    for (const value of values) {
      assert.deepEqual(block(`:root[data-color-theme="${value}"]`), light, `${value} 浅色`);
      assert.deepEqual(block(`:root[data-theme="dark"][data-color-theme="${value}"]`), dark, `${value} 深色`);
      assert.ok(css.includes(`.color-theme-option[data-color-choice="${value}"] > .color-theme-swatch`), `${value} 色样`);
    }
  });

  // 分段控件底槽、表头等内凹元素会直接放在画布上：浅色配色的内凹色必须比画布深，否则底槽隐形。
  test("浅色配色的内凹色比画布深", () => {
    const luminance = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    for (const value of values) {
      const start = css.indexOf(`:root[data-color-theme="${value}"]`);
      const body = css.slice(start, css.indexOf("}", start));
      const token = name => body.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))[1];
      assert.ok(luminance(token("surface-inset")) < luminance(token("canvas")), `${value}：内凹 ${token("surface-inset")} 不比画布 ${token("canvas")} 深`);
    }
  });
});

describe("Esc 取消选择", () => {
  // Esc 取消列表选择的让行规则（web/src/escape-selection.ts）。
  const { escapeClears } = run(bundle("escape-selection.ts", { external: ["react"] }), { require: () => ({}) });
  const clears = (event = {}, layer = null) => escapeClears({ key: "Escape", defaultPrevented: false, isComposing: false, repeat: false, target: null, ...event }, { querySelector: () => layer });

  test("焦点在页面或行上时，Esc 取消选择", () => {
    assert.equal(clears(), true);
    assert.equal(clears({ target: { closest: () => null } }), true);
    assert.equal(clears({ key: "Enter" }), false);
  });

  test("输入框、组字、已被处理和长按时不取消", () => {
    assert.equal(clears({ target: { closest: () => ({}) } }), false);
    for (const state of ["defaultPrevented", "isComposing", "repeat"]) assert.equal(clears({ [state]: true }), false, state);
  });

  test("弹窗、菜单或命令面板打开时由它们先关闭", () => assert.equal(clears({}, {}), false));
});

describe("按需加载的界面", () => {
  // 按需分块加载失败（web/src/lazy.tsx）：不能反复重试渲染，桌面小窗在服务器更新后自动换到最新版本。
  const compiled = ts.transpileModule(read("lazy.tsx"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;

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
});

describe("撤销文件操作", () => {
  // 桌面端文件操作的撤销（web/src/desktop/undo.ts）。
  globalThis.window ??= { setTimeout, clearTimeout, dispatchEvent: () => true, addEventListener: () => undefined };
  const { changeCount, movedChange, undoChange } = load("desktop/undo.ts");
  const entry = value => ({ title: "移动", time: 0, items: [], ...value });

  /** 记录请求并按路径给出回应。 */
  function server(t, reply) {
    const calls = [], real = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push([String(url), body]);
      return new Response(JSON.stringify(reply(String(url), body)), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    t.after(() => { globalThis.fetch = real; });
    return calls;
  }
  const moved = (_, body) => ({ moved: body.items.length, skipped: 0, results: body.items.map(item => ({ from: item.from, to: item.to, moved: true })) });

  test("只记录真正移动了的项目；并入已有同名文件夹的不能撤销", () => {
    const change = movedChange("移动", [{ key: "a.txt", etag: "1" }, { key: "b.txt", etag: "2" }, { key: "夹/" }, { key: "并入/" }], [
      { from: "a.txt", to: "目标/a.txt", moved: true }, { from: "b.txt", to: null, moved: false, skipped: true },
      { from: "夹/", to: "目标/夹/", moved: true }, { from: "并入/", to: "目标/并入/", moved: true, merged: true }]);
    assert.deepEqual(change.items, [{ from: "a.txt", to: "目标/a.txt", etag: "1" }]);
    assert.deepEqual(change.folders, [{ from: "夹/", to: "目标/夹/" }]);
    assert.equal(changeCount(change), 2);
    assert.equal(movedChange("移动", [{ key: "a" }], []), null);
  });

  test("普通文件按版本移回；没能移回的留在记录里", async t => {
    const calls = server(t, (_, body) => ({ moved: 1, skipped: 0, results: body.items.map((item, index) => index ? { from: item.from, to: null, moved: false, error: "已变化" } : { from: item.from, to: item.to, moved: true }) }));
    const { message, rest } = await undoChange(entry({ items: [{ from: "a", to: "夹/a", etag: "1" }, { from: "b", to: "夹/b", etag: "2" }] }));
    assert.deepEqual(calls[0][1].items, [{ from: "夹/a", to: "a", etag: "1" }, { from: "夹/b", to: "b", etag: "2" }]);
    assert.match(message, /1 项，跳过 1 项/);
    assert.deepEqual(rest.items, [{ from: "b", to: "夹/b", etag: "2" }]);
  });

  test("文件夹与私密空间移回时遇到同名就跳过，不覆盖", async t => {
    const calls = server(t, moved);
    await undoChange(entry({ folders: [{ from: "夹/", to: "目标/夹/" }] }));
    await undoChange(entry({ items: [{ from: ".tgdrive/private/a", to: ".tgdrive/private/夹/a", etag: "1" }] }));
    assert.deepEqual(calls.map(call => call[1].conflict), ["skip", "skip"]);
  });

  test("全部没能移回时报错并说明没有覆盖", async t => {
    server(t, (_, body) => ({ moved: 0, skipped: 1, results: body.items.map(item => ({ from: item.from, to: null, moved: false, skipped: true })) }));
    await assert.rejects(undoChange(entry({ items: [{ from: "a", to: "b", etag: "1" }] })), /未覆盖同名文件/);
  });

  test("私密空间的删除从私密回收站还原；同一次操作只撤销一次", async t => {
    const calls = server(t, () => ({ restored: 1 }));
    const change = entry({ trash: ["7"], root: ".tgdrive/private/" });
    assert.match((await undoChange(change)).message, /还原 1 项/);
    assert.match(calls[0][0], /private/);
    assert.match((await undoChange(change)).message, /已经撤销/);
    assert.equal(calls.length, 1);
  });
});

describe("状态栏的索引进度", () => {
  // 状态栏的索引与知识库进度（web/src/desktop/index-activity.ts）。
  const { indexActivity } = load("desktop/index-activity.ts");
  const show = value => indexActivity({ policy: {}, busy: true, ...value })?.label;

  test("按阶段说明正在做什么，知识库阶段打开知识库", () => {
    assert.equal(show({ mode: "full", built: false, progress: { scanned: 1234 } }), "建立索引 1,234 项");
    assert.equal(show({ mode: "full", built: true, work: { done: 45, total: 100 } }), "核对索引 45%");
    assert.equal(show({ mode: "full", progress: { scanned: 20, trial: true } }), "试跑索引 20 项");
    assert.equal(show({ mode: "delta", progress: { scanned: 500 } }), "更新索引");
    assert.equal(show({ mode: "delta", reading: { done: 1200, total: 3800 } }), "读取长文档 1,200 / 3,800 页");
    assert.deepEqual(indexActivity({ policy: {}, busy: true, mode: "meaning", work: { done: 3, total: 12 } }), { label: "更新知识库 25%", section: "knowledge" });
  });

  test("旧外壳没有进度字段时只写阶段，做完之前不显示 100%", () => {
    assert.equal(show({ mode: "meaning" }), "更新知识库");
    assert.equal(show({ mode: "full" }), "核对索引");
    assert.equal(show({ mode: "full", built: true, work: { done: 130, total: 100 } }), "核对索引 99%");
  });

  test("没有运行时不占位置，只有空间不足需要提醒", () => {
    assert.equal(indexActivity({}), null);
    for (const message of ["", "扫描完成", "已暂停", "等待联网"]) assert.equal(show({ busy: false, message }), undefined);
    assert.deepEqual(indexActivity({ policy: {}, busy: false, message: "空间不足，已暂停" }), { label: "索引空间不足", section: "index", warning: true });
  });
});
