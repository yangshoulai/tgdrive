// 封面三种规格的保存顺序（web/src/thumbnails.ts 的 saveThumbnails）：小图最后写，别的页面不会读到缺网格图的半套结果。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const fromWeb = require("node:module").createRequire(path.join(__dirname, "../web/package.json"));

const code = buildSync({ entryPoints: [path.join(__dirname, "../web/src/thumbnails.ts")], bundle: true, write: false, format: "cjs", platform: "node",
  external: ["react"], jsx: "automatic", nodePaths: [path.join(__dirname, "../web/node_modules")] }).outputFiles[0].text;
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
