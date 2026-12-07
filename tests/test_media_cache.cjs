// 播放器媒体元数据的本机副本（web/src/media-cache.ts，docs/client-cache-design.md §10）：先用副本、后台核对、变化时通知重读。
// 运行：node --test tests/test_media_cache.cjs（esbuild 打包真实的 api.ts 与 media-cache.ts，只替换 cache-client 与网络）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));

const source = buildSync({ entryPoints: [path.join(__dirname, "../web/src/media-cache.ts")], bundle: true, write: false, format: "cjs", platform: "neutral",
  target: "es2022", external: ["./cache-client"] }).outputFiles[0].text;
const FILE = { key: "music/song.mp3", etag: "file-v1", size: 1000, content_type: "audio/mpeg" };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

function harness() {
  const window = new EventTarget();
  window.setTimeout = setTimeout; window.clearTimeout = clearTimeout;
  const server = {
    info: { kind: "audio", etag: FILE.etag, revision: 1, title: "歌", embedded_lyrics: { synced: true }, embedded_subtitles: [], ffmpeg: false },
    saved: [{ path: "lyrics-1", name: "歌词", kind: "lyrics", language: null, size: 20, etag: "asset-v1", source: "metadata", id: "a1" }],
    texts: { a1: "[00:01.00]保存的歌词" }, lyrics: "[00:01.00]内置歌词", down: false, gate: null,
  };
  const calls = [];
  const media = { manual: true, text: null, writes: [],
    read: async () => ({ manual: media.manual, text: media.text }),
    write: async (_file, text) => { if (!media.manual) return false; media.text = text; media.writes.push(JSON.parse(text)); return true; } };
  const announced = [];
  window.addEventListener("tessera:media-assets-changed", event => announced.push(event.detail));
  async function fetch(input) {
    const url = new URL(input, "https://tessera.test"), route = url.pathname.replace("/api/user/v1", "");
    calls.push(route);
    if (server.gate) await server.gate;
    if (server.down) throw new TypeError("Failed to fetch");
    const json = value => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
    if (route === "/media/info") return json(server.info);
    if (route === "/preview-assets") return json(server.saved);
    if (route === "/media/asset") return new Response(server.texts[url.searchParams.get("id")]);
    if (route === "/media/lyrics") return new Response(server.lyrics);
    throw new Error(`未定义的请求 ${route}`);
  }
  const module_ = { exports: {} };
  const client = { cacheSupported: () => true, readMediaCopy: file => media.read(file), writeMediaCopy: (file, text) => media.write(file, text) };
  const require = name => { if (name === "./cache-client") return client; throw new Error(`未打包的模块 ${name}`); };
  new Function("module", "exports", "require", "window", "fetch", "AbortSignal", source)(module_, module_.exports, require, window, fetch, AbortSignal);
  return { cache: module_.exports, server, media, calls, announced, window,
    load: () => module_.exports.mediaAssetsWithCache(FILE, new AbortController().signal) };
}
const lyricsOf = list => list.assets.filter(asset => asset.kind === "lyrics");
const read = asset => asset.read(new AbortController().signal);

test("没有手动缓存的文件照常向服务器读取，不保存副本", async () => {
  const h = harness();
  h.media.manual = false;
  const list = await h.load();
  assert.deepEqual(lyricsOf(list).map(asset => asset.name), ["歌词", "内置歌词"]);
  await settle();
  assert.equal(h.media.writes.length, 0);
});

test("手动缓存完成后建立副本：媒体信息、已保存的歌词与内置歌词都从本机读取", async () => {
  const h = harness();
  await h.cache.rememberMediaCopy(FILE);
  const saved = h.media.writes.at(-1);
  assert.equal(saved.info.title, "歌");
  assert.deepEqual(Object.keys(saved.texts).sort(), ["lyrics", "saved:a1"]);
  h.server.down = true;
  const list = await h.load();
  assert.equal(list.tags.title, "歌");
  const [savedLyrics, embedded] = lyricsOf(list);
  assert.equal(await read(savedLyrics), "[00:01.00]保存的歌词");
  assert.equal(await read(embedded), "[00:01.00]内置歌词");
});

test("有副本时不等服务器就返回；服务器上的歌词变了就更新副本并通知播放器重新读取", async () => {
  const h = harness();
  await h.cache.rememberMediaCopy(FILE);
  // 同一版本刚核对过：下一次打开不再核对。
  await h.load(); await settle();
  assert.equal(h.announced.length, 0);

  const fresh = harness();
  fresh.media.text = h.media.text;
  const gate = deferred();
  fresh.server.gate = gate.promise;
  fresh.server.saved = [{ ...fresh.server.saved[0], etag: "asset-v2" }];
  fresh.server.texts.a1 = "[00:01.00]改过的歌词";
  const list = await fresh.load();
  assert.equal(await read(lyricsOf(list)[0]), "[00:01.00]保存的歌词", "服务器回复之前先显示副本");
  gate.resolve(); fresh.server.gate = null;
  await settle();
  assert.deepEqual(fresh.announced.map(detail => detail.source), ["local-cache"]);
  assert.equal(fresh.media.writes.at(-1).texts["saved:a1"].text, "[00:01.00]改过的歌词");
  const reloaded = await fresh.load();
  assert.equal(await read(lyricsOf(reloaded)[0]), "[00:01.00]改过的歌词");
  await settle();
  assert.equal(fresh.announced.length, 1, "重新读取后不再重复通知");
});

test("网页里刚改过元数据时先问服务器；删除的歌词不再留在副本里", async () => {
  const h = harness();
  await h.cache.rememberMediaCopy(FILE);
  h.server.saved = [];
  h.window.dispatchEvent(new CustomEvent("tessera:media-assets-changed", { detail: { media: FILE.key } }));
  const list = await h.load();
  assert.deepEqual(lyricsOf(list).map(asset => asset.name), ["内置歌词"]);
  await settle();
  assert.deepEqual(Object.keys(h.media.writes.at(-1).texts), ["lyrics"]);
});

test("服务器读不到时使用副本；没有副本时照常报错", async () => {
  const h = harness();
  h.server.down = true;
  await assert.rejects(h.load(), /Failed to fetch|网络|连接/);
  h.server.down = false;
  await h.cache.rememberMediaCopy(FILE);
  h.server.down = true;
  h.window.dispatchEvent(new CustomEvent("tessera:media-assets-changed", { detail: { media: FILE.key } }));
  const list = await h.load();
  assert.equal(await read(lyricsOf(list)[1]), "[00:01.00]内置歌词");
});

test("文件不再是手动缓存时不再保存副本，正文照常从服务器读取", async () => {
  const h = harness();
  const list = await h.load();
  await settle();
  const writes = h.media.writes.length;
  assert.ok(writes >= 1);
  h.media.manual = false;
  h.server.info = { ...h.server.info, revision: 2 };
  h.window.dispatchEvent(new CustomEvent("tessera:media-assets-changed", { detail: { media: FILE.key } }));
  await h.load(); await settle();
  assert.equal(h.media.writes.length, writes);
  assert.equal(await read(lyricsOf(list)[1]), "[00:01.00]内置歌词");
});
