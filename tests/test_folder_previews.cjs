// 网格补取文件夹封面与补封面的可见优先级（folder-previews.ts、visible-keys.ts、pagination.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const load = (file, globals = {}) => {
  const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src", file)], bundle: true, write: false, format: "cjs", platform: "node",
    nodePaths: [path.join(__dirname, "../web/node_modules")] });
  const loaded = { exports: {} };
  new Function("module", "exports", "require", ...Object.keys(globals), bundle.outputFiles[0].text)(loaded, loaded.exports, require, ...Object.values(globals));
  return loaded.exports;
};
const { missingFolderPreviews, loadFolderPreviews } = load("user/folder-previews.ts");
const { reconcileFilePage } = load("pagination.ts", { window: { addEventListener() {}, location: { pathname: "/", search: "", origin: "http://localhost" } } });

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
  const { trackVisibleKeys } = load("user/visible-keys.ts", { HTMLElement, IntersectionObserver, MutationObserver });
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
