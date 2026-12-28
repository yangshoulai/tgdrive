// 回复里以 / 开头的行内代码：确实是用户的文件或文件夹才显示成可点击的路径（web/src/user/path-exists.ts）。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const fromWeb = require("node:module").createRequire(path.join(__dirname, "../web/package.json"));
const code = buildSync({ entryPoints: [path.join(__dirname, "../web/src/user/path-exists.ts")], bundle: true, write: false, format: "cjs", platform: "node",
  external: ["react"], jsx: "automatic", nodePaths: [path.join(__dirname, "../web/node_modules")] }).outputFiles[0].text;

function load(existing, { fail = false } = {}) {
  const requests = [];
  const fetch = async (url, init) => {
    if (fail) throw new TypeError("offline");
    const { paths } = JSON.parse(init.body); requests.push(paths);
    return new Response(JSON.stringify({ paths: paths.filter(item => existing.includes(item)) }), { headers: { "content-type": "application/json" } });
  };
  const window = { addEventListener() {}, dispatchEvent() {}, setTimeout, clearTimeout, location: { pathname: "/", search: "", origin: "http://localhost" } };
  let state;
  const hooks = { ...fromWeb("react"), useState: initial => { state = initial(); return [state, value => { state = value; }]; }, useEffect: run => { run(); } };
  const loaded = { exports: {} };
  new Function("module", "exports", "require", "window", "document", "fetch", code)(loaded, loaded.exports, name => name === "react" ? hooks : fromWeb(name), window, { cookie: "" }, fetch);
  /** 渲染一次，等查询结束后返回最终结果。 */
  const use = async item => { const first = loaded.exports.usePathExists(item); const read = state; await new Promise(done => setTimeout(done, 120)); return [first, state === true, read]; };
  return { use, requests, kit: loaded.exports };
}

test("接口地址不是文件；文件、带或不带结尾斜杠的文件夹都认得出来", async () => {
  const { use, requests } = load(["资料/合同.pdf", "音乐/", "README"]);
  assert.deepEqual((await use("/api/v2/login/token")).slice(0, 2), [false, false]);
  for (const item of ["/资料/合同.pdf", "/音乐", "/音乐/", "/README"]) assert.deepEqual((await use(item)).slice(0, 2), [false, true], item);
  const asked = requests.length;
  assert.equal((await use("/音乐"))[0], true, "查过的直接显示，不闪一下");
  assert.equal((await use("/api/v2/login/token"))[1], false);
  assert.equal(requests.length, asked, "短时间内不重复查询");
});

test("根目录与私密路径不查询，写法不对的直接按代码显示", async () => {
  const { use, requests, kit } = load([]);
  assert.equal((await use("/"))[0], true);
  assert.equal((await use("私密:/账单.pdf"))[0], true);
  for (const item of ["//cdn.example.com/a.js", "/a/../b", "/.tgdrive/x"]) assert.deepEqual((await use(item)).slice(0, 2), [false, false], item);
  assert.deepEqual(requests, []);
  assert.deepEqual(kit.pathCandidates("/音乐"), ["音乐", "音乐/"]);
});

test("离线时按原来的方式显示成路径，也不记住结果", async () => {
  const { use } = load([], { fail: true });
  assert.deepEqual((await use("/资料/合同.pdf")).slice(0, 2), [false, true]);
  assert.equal((await use("/资料/合同.pdf"))[0], false);
});
