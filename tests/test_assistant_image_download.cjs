const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/assistant-api.ts")], bundle: true, write: false, format: "cjs", platform: "node" });

function fixture(fetch) {
  const loaded = { exports: {} };
  const window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  new Function("module", "exports", "window", "fetch", bundle.outputFiles[0].text)(loaded, loaded.exports, window, fetch);
  return loaded.exports.prepareImageDownload;
}

const id = "a".repeat(32);
const url = `/api/user/v1/assistant/attachments/${id}/content?download=1`;

test("绘图下载只检查一次附件响应头，返回同一授权地址供浏览器下载", async () => {
  const calls = [];
  const prepare = fixture(async (href, options) => {
    calls.push([href, options.method, options.credentials, options.cache]);
    return new Response(null, { headers: { "Content-Type": "image/png" } });
  });
  assert.equal(await prepare(id, new AbortController().signal), url);
  assert.deepEqual(calls, [[url, "HEAD", "include", "no-store"]]);
});

test("附件已删除或被重定向到登录页时，不交给浏览器保存", async () => {
  const missing = fixture(async () => new Response(null, { status: 404 }));
  const login = fixture(async () => new Response(null, { headers: { "Content-Type": "text/html" } }));
  await assert.rejects(missing(id, new AbortController().signal), /不存在/);
  await assert.rejects(login(id, new AbortController().signal), /未能获取原图/);
});
