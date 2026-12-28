// 补封面没有取得生成权时的后续处理（web/src/user/thumbnail-backfill.ts）：真正运行 useThumbnailBackfill，只替换 React 的两个钩子、时钟与服务器。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const fromWeb = require("node:module").createRequire(path.join(__dirname, "../web/package.json"));

const code = buildSync({ entryPoints: [path.join(__dirname, "../web/src/user/thumbnail-backfill.ts")], bundle: true, write: false, format: "cjs", platform: "node",
  external: ["react"], jsx: "automatic", nodePaths: [path.join(__dirname, "../web/node_modules")] }).outputFiles[0].text;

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
