import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import WebTorrent from "webtorrent";
import { MagnetManager, cleanMagnet, infoHashOf, isPadding } from "../dist/fetcher/magnet.js";
import { fileIsFragmented, isFragmented } from "../dist/fetcher/mp4.js";
import { parsePlaylist } from "../dist/fetcher/playlist.js";
import { FetchQueue } from "../dist/fetcher/queue.js";
import { parseRequests, platformOf } from "../dist/fetcher/request.js";
import { TorrentNetwork, torrentRoute } from "../dist/fetcher/torrent-network.js";
import { XVideoNotFound, YtDlp, combineCookies } from "../dist/fetcher/ytdlp.js";
import { TokenBucket } from "../dist/transfer/throttle.js";

describe("下载任务", () => {
  // 本机下载任务的行为测试（docs/desktop-client-design.md §7.9）。
  // M3U8 封装需要本机有 ffmpeg（PATH 或 TESSERA_TEST_FFMPEG），没有时跳过。
  const MiB = 1024 * 1024;
  const sha = data => createHash("sha256").update(data).digest("hex");
  const ffmpeg = process.env.TESSERA_TEST_FFMPEG || (spawnSync("ffmpeg", ["-version"]).status === 0 ? "ffmpeg" : null);

  /** 来源服务器：files 是 路径 → { data, type, ranges }；记录请求。 */
  async function source(files) {
    const state = { requests: [], stall: null, rangeStart: null };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      state.requests.push({ path: url.pathname, range: req.headers.range ?? null, ifRange: req.headers["if-range"] ?? null, cookie: req.headers.cookie ?? null });
      const file = files[url.pathname];
      if (!file) { res.writeHead(404); res.end(); return; }
      const range = req.headers.range && file.ranges !== false ? /bytes=(\d+)-(\d*)/.exec(req.headers.range) : null;
      if (range) {
        const offset = Number(range[1]), endOffset = range[2] ? Math.min(Number(range[2]), file.data.length - 1) : file.data.length - 1;
        const start = state.rangeStart?.(offset) ?? offset, end = start + endOffset - offset;
        res.writeHead(206, { "content-type": file.type, "content-range": `bytes ${start}-${end}/${file.data.length}`, "content-length": end - start + 1,
          ...(file.etag ? { etag: file.etag } : {}) });
        const body = file.data.subarray(start, end + 1);
        if (state.stall && state.stall(url.pathname, start)) { res.write(body.subarray(0, 1024)); return; }
        res.end(body);
        return;
      }
      res.writeHead(200, { "content-type": file.type, "content-length": file.data.length, ...(file.ranges === false ? {} : { "accept-ranges": "bytes" }), ...(file.disposition ? { "content-disposition": file.disposition } : {}) });
      res.end(file.data);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return { base: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
  }

  function makeQueue(root, overrides = {}) {
    const uploads = [], existing = new Set(overrides.existing ?? []);
    const queue = new FetchQueue({
      db: path.join(root, "transfers.sqlite"), root: path.join(root, "fetch"),
      fetcher: (url, init) => fetch(url, init), ffmpeg: () => overrides.ffmpeg === undefined ? ffmpeg : overrides.ffmpeg,
      settings: () => ({ limit: 0, tasks: 2, connections: 4 }),
      exists: async remote => existing.has(remote),
      upload: (item, destination) => { uploads.push({ ...item, destination, data: fs.readFileSync(item.local) }); return "batch-" + uploads.length; },
      uploadState: batch => ({ status: "running", bytes: 0, size: 1, error: null }),
      uploadControl: () => undefined,
      privateAccess: () => overrides.access ?? null,
      protect: overrides.protect ?? null,
      cloud: overrides.cloud,
    });
    if (overrides.start !== false) queue.start();
    return { queue, uploads };
  }

  async function until(check, timeout = 20000) {
    const started = Date.now();
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() - started > timeout) throw new Error("等待超时");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tessera-fetch-"));

  test("解析链接与 curl 命令：请求头、Cookie、POST，拒绝 shell 操作", () => {
    const [request] = parseRequests("curl 'https://example.com/a.zip' -H 'Referer: https://example.com/' -b 'sid=1' -A UA --compressed -L");
    assert.equal(request.url, "https://example.com/a.zip");
    assert.deepEqual(request.headers, [["Referer", "https://example.com/"], ["Cookie", "sid=1"], ["User-Agent", "UA"]]);
    const [post] = parseRequests("curl https://example.com/x --data-raw 'a=1' -o out.bin");
    assert.equal(post.method, "POST"); assert.equal(post.name, "out.bin"); assert.equal(post.body, "a=1");
    assert.equal(parseRequests("https://a.example/1\nhttps://b.example/2").length, 2);
    assert.throws(() => parseRequests("curl https://example.com/x; rm -rf ~"), /shell/);
    assert.throws(() => parseRequests("curl https://example.com/x --proxy http://p"), /不支持的参数/);
    assert.equal(platformOf("https://youtu.be/abc"), "youtube");
    assert.equal(platformOf("https://x.com/a/status/1"), "x");
    assert.equal(platformOf("https://example.com/v.mp4"), null);
  });

  test("播放列表：主列表按码率排序并带上独立音轨，媒体列表解析密钥、字节范围与初始化分片", () => {
    const master = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",URI="audio.m3u8",DEFAULT=YES
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud"
high.m3u8`, "https://cdn.example/v/master.m3u8");
    assert.deepEqual(master.variants.map(item => item.label), ["1920x1080 · 3.0 Mbps", "640x360 · 0.8 Mbps"]);
    assert.equal(master.variants[0].audio, "https://cdn.example/v/audio.m3u8");
    const media = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="k.bin",IV=0x01
#EXT-X-MAP:URI="init.mp4",BYTERANGE="100@0"
#EXTINF:4,
#EXT-X-BYTERANGE:500@100
all.m4s
#EXTINF:4,
#EXT-X-BYTERANGE:300
all.m4s
#EXT-X-ENDLIST`, "https://cdn.example/v/x.m3u8");
    assert.equal(media.sequence, 7);
    assert.deepEqual(media.segments.map(item => item.asset.range), [[100, 500], [600, 300]]);
    assert.equal(media.segments[0].asset.key.iv, "00000000000000000000000000000001");
    assert.deepEqual(media.segments[0].init.range, [0, 100]);
    assert.throws(() => parsePlaylist("#EXTM3U\n#EXTINF:4,\na.ts\n", "https://cdn.example/"), /直播/);
    assert.throws(() => parsePlaylist("#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"k\"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST", "https://cdn.example/"), /DRM/);
  });

  test("M3U8：跨来源的分片不携带播放列表的 Cookie 或 Authorization", async () => {
    const { requestAt } = await import("../dist/fetcher/request.js");
    const { open } = await import("../dist/fetcher/http.js");
    const [master] = parseRequests("curl https://media.example/master.m3u8 -b 'sid=1' -H 'Authorization: Bearer test' -e https://media.example/");
    const audio = requestAt(master, "https://audio.example/index.m3u8");
    const headers = [];
    const fetcher = async (_url, init) => { headers.push(init.headers); return new Response(null); };
    const signal = new AbortController().signal;
    await open(fetcher, audio, signal, { url: "https://audio.example/1.ts" });
    await open(fetcher, audio, signal, { url: "https://media.example/2.ts" });
    assert.deepEqual(headers, [
      { Referer: "https://media.example/" },
      { Cookie: "sid=1", Authorization: "Bearer test", Referer: "https://media.example/" },
    ]);
  });

  test("直链：多连接分块下载，暂停后从断点继续，完成后交给上传（重名加序号）", async () => {
    const data = randomBytes(20 * MiB + 12345);
    const src = await source({ "/big.bin": { data, type: "application/octet-stream", etag: '"stable"' } });
    const root = tmp();
    try {
      const { queue, uploads } = makeQueue(root, { existing: ["inbox/big.bin"] });
      const { candidates } = await queue.parse(`${src.base}/big.bin`, "auto");
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0].size, data.length);
      // 第一块之后的块读到一半就卡住，暂停后再继续。
      let stalled = true;
      src.state.stall = (_, start) => stalled && start > 0;
      const [id] = queue.add([{ ticket: candidates[0].ticket, name: candidates[0].name }], "inbox/");
      // 其他连接卡住前各先发 1 KB：等第一块完整收到再暂停（只看「超过 8 MiB」时第一块可能还差一点，慢机器上会重下）。
      const stalledBytes = () => 1024 * src.state.requests.filter(item => item.path === "/big.bin" && item.range && item.range !== "bytes=0-8388607" && item.range !== "bytes=0-").length;
      await until(() => (queue.list().find(item => item.id === id)?.bytes ?? 0) >= 8 * MiB + stalledBytes());
      queue.pause(id);
      assert.equal(queue.list()[0].status, "paused");
      stalled = false;
      const before = src.state.requests.filter(item => item.path === "/big.bin" && item.range === "bytes=0-8388607").length;
      queue.resume(id);
      await until(() => uploads.length === 1);
      assert.equal(uploads[0].path, "inbox/big (1).bin");
      assert.equal(sha(uploads[0].data), sha(data));
      assert.ok(src.state.requests.filter(item => item.range && item.range !== "bytes=0-").every(item => item.ifRange === '"stable"'));
      // 第一块已经完成，继续时不再请求。
      assert.equal(src.state.requests.filter(item => item.path === "/big.bin" && item.range === "bytes=0-8388607").length, before);
      assert.equal(queue.list()[0].status, "uploading");
      queue.uploaded(uploads[0].local, { key: "inbox/big (1).bin" }, Promise.resolve());
      assert.equal(queue.list()[0].status, "done");
      await until(() => !fs.existsSync(path.join(root, "fetch", id)));
      queue.close();
    } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("直链：错误的分段位置会触发单连接重下", async () => {
    const data = Buffer.concat([Buffer.alloc(8 * MiB, 1), Buffer.alloc(8 * MiB, 2)]);
    const src = await source({ "/wrong.bin": { data, type: "application/octet-stream" } });
    const root = tmp();
    const { queue, uploads } = makeQueue(root);
    try {
      const { candidates: [file] } = await queue.parse(`${src.base}/wrong.bin`, "auto");
      src.state.rangeStart = start => start ? 0 : start;
      queue.add([{ ticket: file.ticket }], "");
      await until(() => uploads.length === 1);
      assert.equal(sha(uploads[0].data), sha(data));
      assert.ok(src.state.requests.some(item => item.range === null));
    } finally {
      queue.close();
      await src.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("有效票据整批入队，本机并发同名文件使用不同目标", async () => {
    const src = await source({ "/a.bin": { data: Buffer.from("test"), type: "application/octet-stream" } });
    const root = tmp();
    const { queue, uploads } = makeQueue(root);
    try {
      const { candidates: [file] } = await queue.parse(`${src.base}/a.bin`, "auto");
      assert.throws(() => queue.add([{ ticket: file.ticket }, { ticket: "missing" }], ""), /过期/);
      assert.equal(queue.list().length, 0);
      queue.add([{ ticket: file.ticket }, { ticket: file.ticket }], "");
      await until(() => uploads.length === 2);
      assert.deepEqual(uploads.map(item => item.path).sort(), ["a (1).bin", "a.bin"]);
    } finally {
      queue.close();
      await src.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("直链：来源不支持范围请求时单连接下载；Content-Disposition 决定文件名", async () => {
    const data = randomBytes(3 * MiB);
    const src = await source({ "/get": { data, type: "application/pdf", ranges: false, disposition: "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf" } });
    const root = tmp();
    try {
      const { queue, uploads } = makeQueue(root);
      const { candidates } = await queue.parse(`curl '${src.base}/get' -b 'sid=9'`, "auto");
      assert.equal(candidates[0].name, "报告.pdf");
      queue.add([{ ticket: candidates[0].ticket, name: candidates[0].name }], "");
      await until(() => uploads.length === 1);
      assert.equal(uploads[0].path, "报告.pdf");
      assert.equal(uploads[0].type, "application/pdf");
      assert.equal(sha(uploads[0].data), sha(data));
      assert.ok(src.state.requests.every(item => item.cookie === "sid=9"));
      queue.close();
    } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("私密空间锁定时等待解锁再上传；取消任务删除临时文件", async () => {
    const data = randomBytes(MiB);
    const src = await source({ "/p.bin": { data, type: "application/octet-stream" } });
    const root = tmp();
    try {
      let access = null;
      const uploads = [];
      const queue = new FetchQueue({
        db: path.join(root, "t.sqlite"), root: path.join(root, "fetch"), fetcher: (url, init) => fetch(url, init), ffmpeg: () => null,
        settings: () => ({ limit: 0, tasks: 2, connections: 2 }), exists: async () => false,
        upload: (item, destination) => { uploads.push(item); return "b1"; }, uploadState: () => ({ status: "running", bytes: 0, size: 1, error: null }),
        uploadControl: () => undefined, privateAccess: () => access,
      });
      queue.start();
      const { candidates } = await queue.parse(`${src.base}/p.bin`, "auto");
      const [id] = queue.add([{ ticket: candidates[0].ticket }], ".tgdrive/private/");
      await until(() => queue.list()[0].waitingAccess);
      assert.equal(uploads.length, 0);
      access = "grant";
      queue.privateAccessChanged();
      await until(() => uploads.length === 1);
      assert.equal(uploads[0].path, ".tgdrive/private/p.bin");
      await queue.cancel(id);
      assert.equal(queue.list().length, 0);
      assert.ok(!fs.existsSync(path.join(root, "fetch", id)));
      queue.close();
    } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("M3U8：加密分片 + 独立音轨下载后封装为 MP4", { skip: !ffmpeg && "本机没有 ffmpeg" }, async () => {
    const work = tmp();
    const files = {};
    try {
      // 用 ffmpeg 生成带 AES-128 的 HLS（视频与音频分开），再由来源服务器提供。
      const key = randomBytes(16);
      fs.writeFileSync(path.join(work, "k.bin"), key);
      fs.writeFileSync(path.join(work, "keyinfo"), `k.bin\n${path.join(work, "k.bin")}\n${"0".repeat(31)}1\n`);
      execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "6", "-c:v", "libx264", "-g", "25", "-an",
        "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_key_info_file", path.join(work, "keyinfo"), "-hls_segment_filename", path.join(work, "v%d.ts"), path.join(work, "video.m3u8")]);
      execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:a", "aac", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
        "-hls_segment_filename", path.join(work, "a%d.ts"), path.join(work, "audio.m3u8")]);
      for (const name of fs.readdirSync(work)) files["/" + name] = { data: fs.readFileSync(path.join(work, name)), type: name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t" };
      files["/master.m3u8"] = { type: "application/vnd.apple.mpegurl", data: Buffer.from(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8",DEFAULT=YES
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x240,AUDIO="a"
video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=160x120,AUDIO="a"
video.m3u8
`) };
      const src = await source(files);
      const root = tmp();
      try {
        const { queue, uploads } = makeQueue(root);
        const { candidates } = await queue.parse(`${src.base}/master.m3u8`, "auto");
        assert.deepEqual(candidates.map(item => item.variant), ["320x240 · 0.5 Mbps", "160x120 · 0.1 Mbps"]);
        assert.equal(candidates[0].name, "master.mp4");
        queue.add([{ ticket: candidates[0].ticket, name: "片段.mp4" }], "videos/");
        await until(() => uploads.length === 1 || queue.list()[0].status === "failed", 60000);
        assert.equal(queue.list()[0].error, null);
        assert.equal(uploads[0].path, "videos/片段.mp4");
        assert.equal(uploads[0].type, "video/mp4");
        const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", uploads[0].local]).stderr.toString();
        assert.match(probe, /Video: h264/);
        assert.match(probe, /Audio: aac/);
        const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe);
        assert.ok(Math.abs(Number(duration[3]) - 6) < 0.6, probe);
        queue.close();
      } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }); }
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  });

  /** 把 moov 在前、只有一个 mdat 的 MP4 拆成 parts 个 mdat（每个前面加 8 字节头），并把 stco 里的块偏移相应后移。 */
  function splitMdat(data, parts) {
    const top = [];
    for (let position = 0; position < data.length;) { const size = data.readUInt32BE(position); top.push({ type: data.toString("latin1", position + 4, position + 8), position, size }); position += size; }
    const moov = top.find(box => box.type === "moov"), mdat = top.find(box => box.type === "mdat");
    assert.ok(moov.position < mdat.position);
    const body = data.subarray(mdat.position + 8, mdat.position + mdat.size), step = Math.ceil(body.length / parts);
    const out = [data.subarray(0, mdat.position)];
    for (let i = 0; i < parts; i++) {
      const piece = body.subarray(i * step, (i + 1) * step), head = Buffer.alloc(8);
      head.writeUInt32BE(piece.length + 8); head.write("mdat", 4, "latin1"); out.push(head, piece);
    }
    const result = Buffer.concat(out), base = mdat.position + 8;
    // 数据从 base 起，第 i 块之前多了 (i + 1) 个头（第一个头原来就有）。
    const shift = offset => offset + 8 * Math.floor((offset - base) / step);
    for (let at = moov.position; at < moov.position + moov.size - 8; at++) {
      if (result.toString("latin1", at + 4, at + 8) !== "stco") continue;
      const count = result.readUInt32BE(at + 12);
      for (let i = 0; i < count; i++) result.writeUInt32BE(shift(result.readUInt32BE(at + 16 + 4 * i)), at + 16 + 4 * i);
    }
    return result;
  }

  /** 在 moov 里插入一个 free（default_base_moof 的分段偏移不受影响），做出 moov 比开头 64 KB 大的文件。 */
  function padMoov(data, bytes) {
    let position = 0;
    while (position < data.length) {
      const size = data.readUInt32BE(position);
      if (data.toString("latin1", position + 4, position + 8) === "moov") {
        const free = Buffer.alloc(bytes); free.writeUInt32BE(bytes, 0); free.write("free", 4, "latin1");
        const moov = Buffer.concat([data.subarray(position, position + size), free]);
        moov.writeUInt32BE(size + bytes, 0);
        return Buffer.concat([data.subarray(0, position), moov, data.subarray(position + size)]);
      }
      position += size;
    }
    throw new Error("没有 moov");
  }

  test("识别 moov 比开头 64 KB 大的分段 MP4 和有多个 mdat 的 MP4，不把只有一个 mdat 的普通 MP4 当成要转换", { skip: !ffmpeg && "本机没有 ffmpeg" }, async () => {
    const work = tmp();
    try {
      execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "4", "-c:v", "libx264", "-g", "25",
        "-movflags", "frag_keyframe+empty_moov+default_base_moof", path.join(work, "frag.mp4")]);
      execFileSync(ffmpeg, ["-loglevel", "error", "-i", path.join(work, "frag.mp4"), "-c", "copy", "-movflags", "+faststart", path.join(work, "plain.mp4")]);
      const big = padMoov(fs.readFileSync(path.join(work, "frag.mp4")), 850 * 1024), bigPlain = padMoov(fs.readFileSync(path.join(work, "plain.mp4")), 850 * 1024);
      fs.writeFileSync(path.join(work, "big.mp4"), big); fs.writeFileSync(path.join(work, "big-plain.mp4"), bigPlain);
      assert.equal(isFragmented(big.subarray(0, 64 * 1024)), false);
      assert.equal(await fileIsFragmented(path.join(work, "big.mp4")), true);
      assert.equal(await fileIsFragmented(path.join(work, "big-plain.mp4")), false);
      assert.equal(await fileIsFragmented(path.join(work, "frag.mp4")), true);
      assert.equal(await fileIsFragmented(path.join(work, "plain.mp4")), false);
      // moov 之后有多个 mdat（每段音视频一个）的普通 MP4 也要转换；只有一个 mdat 的不转换。
      const multi = splitMdat(fs.readFileSync(path.join(work, "plain.mp4")), 4);
      fs.writeFileSync(path.join(work, "multi.mp4"), multi);
      assert.equal(await fileIsFragmented(path.join(work, "multi.mp4")), true);
      assert.match(spawnSync(ffmpeg, ["-hide_banner", "-i", path.join(work, "multi.mp4")]).stderr.toString(), /Video: h264/);
      // 转换后的文件能正常读出，且不再是分段文件。
      const { defragment } = await import("../dist/fetcher/mp4.js");
      await defragment({ ffmpeg, input: path.join(work, "big.mp4"), output: path.join(work, "out.mp4"), signal: new AbortController().signal });
      assert.equal(await fileIsFragmented(path.join(work, "out.mp4")), false);
      assert.match(spawnSync(ffmpeg, ["-hide_banner", "-i", path.join(work, "out.mp4")]).stderr.toString(), /Video: h264/);
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  });

  /** 模拟云端：path → { data, etag }，按 Range 返回，记录每次读取的字节数。 */
  function fakeCloud(files) {
    const reads = [];
    const cloud = async (remote, start, length) => {
      const file = files[remote];
      if (!file) return new Response(null, { status: 404 });
      const end = length === null ? file.data.length : Math.min(file.data.length, start + length);
      reads.push({ remote, start, bytes: end - start });
      const partial = start > 0 || end < file.data.length;
      return new Response(file.data.subarray(start, end), { status: partial ? 206 : 200,
        headers: { etag: `"${file.etag}"`, ...(partial ? { "content-range": `bytes ${start}-${end - 1}/${file.data.length}` } : {}) } });
    };
    return { cloud, reads };
  }

  test("优化视频：分块 MP4 下载转换后带 If-Match 覆盖原文件；结构正常的只读文件头就完成；云端已改动时不覆盖", { skip: !ffmpeg && "本机没有 ffmpeg" }, async () => {
    const work = tmp(), root = tmp();
    try {
      execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "4", "-c:v", "libx264", "-g", "25",
        "-movflags", "+faststart", path.join(work, "plain.mp4")]);
      const plain = fs.readFileSync(path.join(work, "plain.mp4")), multi = splitMdat(plain, 6);
      const files = {
        "videos/录像.mp4": { data: multi, etag: "a".repeat(32) },
        "videos/正常.mp4": { data: plain, etag: "b".repeat(32) },
        "videos/改过.mp4": { data: multi, etag: "c".repeat(32) },
      };
      const { cloud, reads } = fakeCloud(files);
      const { queue, uploads } = makeQueue(root, { cloud });
      queue.addRemux([
        { path: "videos/录像.mp4", etag: "a".repeat(32), size: multi.length, type: "video/mp4" },
        { path: "videos/正常.mp4", etag: "b".repeat(32), size: plain.length, type: "video/mp4" },
        { path: "videos/改过.mp4", etag: "d".repeat(32), size: multi.length, type: "video/mp4" },
      ]);
      await until(() => queue.list().every(item => item.status === "failed" || item.status === "done" || item.status === "uploading"), 60000);
      const byName = Object.fromEntries(queue.list().map(item => [item.name, item]));
      assert.equal(byName["录像.mp4"].status, "uploading");
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].path, "videos/录像.mp4");
      assert.equal(uploads[0].ifMatch, "a".repeat(32));
      assert.equal(isFragmented(uploads[0].data), false);
      assert.equal(await fileIsFragmented(uploads[0].local), false);
      assert.match(spawnSync(ffmpeg, ["-hide_banner", "-i", uploads[0].local]).stderr.toString(), /Video: h264/);
      // 结构正常：不需要优化，只读了文件头（不下载整个文件），也不上传。
      assert.deepEqual([byName["正常.mp4"].status, byName["正常.mp4"].phase], ["done", "unchanged"]);
      const plainRead = reads.filter(item => item.remote === "videos/正常.mp4").reduce((sum, item) => sum + item.bytes, 0);
      assert.ok(plainRead <= 1024 * 1024 + 64, `只读文件头，实际读了 ${plainRead} 字节`);
      // 云端版本与开始时不同：失败，不覆盖。
      assert.equal(byName["改过.mp4"].status, "failed");
      assert.match(byName["改过.mp4"].error, /已在别处修改/);
      assert.equal(byName["录像.mp4"].kind, "remux");
      assert.equal(byName["录像.mp4"].source_host, "云端文件");
      // 不接受私密空间与系统区的文件。
      assert.throws(() => queue.addRemux([{ path: ".tgdrive/private/a.mp4", etag: "e".repeat(32), size: 10 }]), /视频信息不正确/);
      queue.close();
    } finally { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("直链：分段 MP4 下载后转成普通 MP4 再上传，转换失败时按原文件上传", { skip: !ffmpeg && "本机没有 ffmpeg" }, async () => {
    const work = tmp();
    try {
      execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=f=440", "-t", "6",
        "-c:v", "libx264", "-g", "25", "-c:a", "aac", "-shortest", "-movflags", "frag_keyframe+empty_moov+default_base_moof", path.join(work, "frag.mp4")]);
      execFileSync(ffmpeg, ["-loglevel", "error", "-i", path.join(work, "frag.mp4"), "-c", "copy", "-movflags", "+faststart", path.join(work, "plain.mp4")]);
      const fragmented = fs.readFileSync(path.join(work, "frag.mp4")), plain = fs.readFileSync(path.join(work, "plain.mp4"));
      assert.equal(isFragmented(fragmented.subarray(0, 64 * 1024)), true);
      assert.equal(isFragmented(plain.subarray(0, 64 * 1024)), false);
      const src = await source({
        "/clip.mp4": { data: fragmented, type: "application/octet-stream" },
        "/plain.mp4": { data: plain, type: "video/mp4" },
      });
      for (const broken of [false, true]) {
        const root = tmp();
        const { queue, uploads } = makeQueue(root, broken ? { ffmpeg: path.join(work, "missing-ffmpeg") } : {});
        try {
          for (const name of ["clip.mp4", "plain.mp4"]) {
            const { candidates } = await queue.parse(`${src.base}/${name}`, "auto");
            queue.add([{ ticket: candidates[0].ticket, name }], "");
          }
          await until(() => uploads.length === 2 || queue.list().some(item => item.status === "failed"), 60000);
          assert.deepEqual(queue.list().map(item => item.error), [null, null]);
          const clip = uploads.find(item => item.path === "clip.mp4"), other = uploads.find(item => item.path === "plain.mp4");
          // 普通 MP4 原样上传。
          assert.equal(sha(other.data), sha(plain));
          if (broken) { assert.equal(sha(clip.data), sha(fragmented)); continue; }
          assert.equal(isFragmented(clip.data.subarray(0, 64 * 1024)), false);
          assert.equal(clip.type, "video/mp4");
          assert.equal(clip.size, clip.data.length);
          const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", clip.local]).stderr.toString();
          assert.match(probe, /Video: h264/);
          assert.match(probe, /Audio: aac/);
          // 临时文件已清理，只留成品。
          const dir = path.join(root, "fetch", queue.list().find(item => item.name === "clip.mp4").id);
          assert.deepEqual(fs.readdirSync(dir), ["out"]);
        } finally { queue.close(); fs.rmSync(root, { recursive: true, force: true }); }
      }
      await src.close();
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  });

  test("没有 FFmpeg 时解析 M3U8 给出明确提示", async () => {
    const src = await source({ "/v.m3u8": { type: "application/vnd.apple.mpegurl", data: Buffer.from("#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n") } });
    const root = tmp();
    try {
      const { queue } = makeQueue(root, { ffmpeg: null });
      await assert.rejects(queue.parse(`${src.base}/v.m3u8`, "auto"), /FFmpeg/);
      await assert.rejects(queue.parse("https://www.youtube.com/watch?v=x", "auto"), /无法下载 YouTube/);
      const { candidates, server } = await queue.parse("https://x.com/a/status/1", "auto");
      assert.equal(server, "platform"); assert.equal(candidates.length, 0);
      queue.close();
    } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("X Cookie 合并：保留现有登录凭据、文件原作用域和有效期", () => {
    const source = [["Cookie", "auth_token=fixture-login; ct0=fixture-csrf"]];
    const file = [
      "\ufeff# Netscape HTTP Cookie File",
      "#HttpOnly_x.com\tFALSE\t/specific\tTRUE\t0\tpreference\tfixture",
      ".unrelated.test\tTRUE\t/\tTRUE\t0\tnever_import\tfixture",
    ].join("\r\n");
    const merged = combineCookies(file, source, "x");
    assert.match(merged, /^\.x\.com\tTRUE\t\/\tTRUE\t0\tauth_token\tfixture-login$/m);
    assert.match(merged, /^\.x\.com\tTRUE\t\/\tTRUE\t0\tct0\tfixture-csrf$/m);
    assert.match(merged, /^#HttpOnly_x\.com\tFALSE\t\/specific\tTRUE\t0\tpreference\tfixture$/m);
    assert.doesNotMatch(merged, /never_import/);
    const imported = combineCookies(".x.com\tTRUE\t/\tTRUE\t0\tauth_token\tother-account", source, "x");
    assert.match(imported, /auth_token\tother-account/);
    assert.doesNotMatch(imported, /fixture-login|fixture-csrf/);
    assert.doesNotThrow(() => combineCookies("x.com\tFALSE\t/\tTRUE\t0\tauth_token\tfixture", [], "x"));
    assert.throws(() => combineCookies(".x.com\tTRUE\t/\tTRUE\t1\tauth_token\tfixture", [], "x"), /已过期/);
    assert.equal(combineCookies("", [["Authorization", "Bearer ignored"]], "x"), null);
  });

  test("X 本机解析保留访客诊断，失败后清理临时 Cookie", { skip: process.platform === "win32" && "用 shell 脚本模拟 yt-dlp" }, async () => {
    const root = tmp();
    try {
      const fake = path.join(root, "yt-dlp");
      fs.writeFileSync(fake, `#!/bin/sh
case "$*" in
  */status/1) echo "[twitter] 1: Downloading guest token" >&2;;
  */status/3) echo "ERROR: [twitter] 3: unknown https://fixture.test/?token=secret-fixture" >&2; exit 1;;
esac
echo "ERROR: [twitter] 1: No video could be found in this tweet" >&2
exit 1
`, { mode: 0o755 });
      const ytdlp = new YtDlp({ dir: root, fetcher: () => { throw new Error("不应联网"); }, node: null, ffmpeg: () => null, binary: fake });
      const cookies = { text: "auth_token=fixture-login; ct0=fixture-csrf", site: "x" };
      const info = id => ytdlp.info(parseRequests(`https://x.com/example/status/${id}`)[0], cookies);
      await assert.rejects(info(1), error => error instanceof XVideoNotFound && error.guest === true);
      await assert.rejects(info(2), error => error instanceof XVideoNotFound && error.guest === false);
      await assert.rejects(info(3), error => /无法读取 X 的媒体信息/.test(error.message) && !error.message.includes("secret-fixture"));
      assert.deepEqual(fs.readdirSync(path.join(root, "cookies")), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("平台视频：yt-dlp 解析清晰度并累计音视频进度，X 未识别视频时提供服务器转交，登录失败时提示本机重试", { skip: process.platform === "win32" && "用 shell 脚本模拟 yt-dlp" }, async () => {
    const { YtDlp, cookiesFile } = await import("../dist/fetcher/ytdlp.js");
    const root = tmp();
    try {
      // 模拟的 yt-dlp：-J 输出信息；下载时打印两段进度并生成文件；记录收到的参数。
      const fake = path.join(root, "yt-dlp");
      fs.writeFileSync(fake, `#!/bin/sh
echo "$@" >> "${root}/args.log"
public=0
for a in "$@"; do if [ "$a" = "twitter:api=syndication" ]; then public=1; fi; done
for a in "$@"; do
  case "$a" in
    *nophoto*) echo "ERROR: [twitter] 1: No video could be found in this tweet" >&2; exit 1;;
    *protected*|*/status/7102) echo "ERROR: [twitter] 1: You are not authorized to view this protected tweet" >&2; exit 1;;
    *sign-in*) echo "ERROR: [twitter] 1: Sign in to confirm your age" >&2; exit 1;;
    *status/7101|*status/7103) if [ "$public" = "0" ]; then echo "ERROR: [twitter] 1: No video could be found in this tweet" >&2; exit 1; fi;;
  esac
done
for a in "$@"; do if [ "$a" = "-J" ]; then echo '{"title":"示例 视频","formats":[{"vcodec":"avc1","height":1080,"filesize":900},{"vcodec":"avc1","height":720,"filesize":500},{"vcodec":"none","acodec":"mp4a","filesize":100}]}'; exit 0; fi; done
out=""; prev=""; for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done
dir=$(dirname "$out")
# 和真实的 yt-dlp 一样：--print 隐含 --quiet，没有 --progress 时不输出进度模板。
progress=0; for a in "$@"; do if [ "$a" = "--progress" ]; then progress=1; fi; done
if [ "$progress" = "1" ]; then echo "TESSERA 500 1000 NA 50"; echo "TESSERA 1000 1000 NA 50"; echo "TESSERA 100 200 NA 10"; echo "TESSERA 200 200 NA 10"; fi
printf 'MP4DATA' > "$dir/media.mp4"; echo "TESSERA-FILE $dir/media.mp4"
`, { mode: 0o755 });
      const ytdlp = new YtDlp({ dir: path.join(root, "tools"), fetcher: () => { throw new Error("不应下载"); }, node: "/usr/bin/node", ffmpeg: () => "/opt/ffmpeg", binary: fake });
      const uploads = [];
      const queue = new FetchQueue({
        db: path.join(root, "t.sqlite"), root: path.join(root, "fetch"), fetcher: (url, init) => fetch(url, init), ffmpeg: () => "/opt/ffmpeg", platform: ytdlp,
        settings: () => ({ limit: 0, tasks: 2, connections: 2 }), exists: async () => false,
        upload: item => { uploads.push({ ...item, data: fs.readFileSync(item.local, "utf8") }); return "b1"; }, uploadState: () => ({ status: "running", bytes: 0, size: 1, error: null }),
        uploadControl: () => undefined, privateAccess: () => null,
      });
      queue.start();
      const { candidates } = await queue.parse("https://www.youtube.com/watch?v=abc", "auto", "SID=1; HSID=2");
      assert.deepEqual(candidates.map(item => [item.variant, item.size, item.platform]), [["1080p", 1000, "youtube"], ["720p", 600, "youtube"]]);
      assert.equal(candidates[0].name, "示例 视频.mp4");
      queue.add([{ ticket: candidates[1].ticket }], "videos/");
      await until(() => uploads.length === 1);
      assert.equal(uploads[0].path, "videos/示例 视频.mp4");
      assert.equal(uploads[0].data, "MP4DATA");
      const args = fs.readFileSync(path.join(root, "args.log"), "utf8");
      assert.match(args, /-f bv\*\[height<=720\]\+ba\/b\[height<=720\]\/b/);
      assert.match(args, /--ffmpeg-location \/opt\/ffmpeg/);
      assert.match(args, /--js-runtimes node:\/usr\/bin\/node/);
      assert.match(args, /--cookies /);
      // 进度：音视频两段累计（1000 + 200），确实收到了 yt-dlp 的进度输出。
      const progress = [];
      const direct = path.join(root, "direct");
      fs.mkdirSync(direct);
      await ytdlp.download({ url: "https://www.youtube.com/watch?v=abc", headers: [] }, "b", direct, null, new AbortController().signal, value => progress.push(value));
      assert.ok(progress.length >= 4, "应收到进度");
      assert.deepEqual([progress.at(-1).downloaded, progress.at(-1).total], [1200, 1200]);
      // 临时的 cookies.txt 用完即删。
      assert.deepEqual(fs.readdirSync(path.join(root, "tools", "cookies")), []);
      const result = await queue.parse("https://x.com/a/status/nophoto", "auto");
      assert.equal(result.server, "images");
      await assert.rejects(queue.parse("https://x.com/a/status/protected", "auto"), /有访问权限的 X 账号 Cookie/);
      await assert.rejects(queue.parse("https://x.com/a/status/sign-in", "auto"), /有访问权限的 X 账号 Cookie/);
      await assert.rejects(queue.parse("https://youtu.be/a\nhttps://youtu.be/b", "auto"), /每次解析一个/);
      assert.match(cookiesFile("SID=1; HSID=2", "youtube.com"), /^\.youtube\.com\tTRUE\t\/\tTRUE\t\d+\tSID\t1$/m);
      const legacy = cookiesFile([
        "#HttpOnly_.twitter.com\tTRUE\t/\tTRUE\t0\tlegacy\tfixture",
        ".twitter.com\tTRUE\t/\tTRUE\t0\tauth_token\tlegacy",
        ".x.com\tTRUE\t/\tTRUE\t0\tauth_token\tcurrent",
        ".example.test\tTRUE\t/\tTRUE\t0\tunrelated\tfixture",
      ].join("\n"), "x.com");
      assert.match(legacy, /^#HttpOnly_\.x\.com\tTRUE\t\/\tTRUE\t0\tlegacy\tfixture$/m);
      assert.match(legacy, /auth_token\tcurrent/);
      assert.doesNotMatch(legacy, /auth_token\tlegacy|unrelated|twitter\.com/);

      const x = await queue.parse("curl 'https://x.com/a/status/7101' -A 'FixtureUA' -e 'https://x.com/a?discard=1' -o 'x.mp4'", "auto");
      assert.equal(x.candidates[0].name, "x.mp4");
      queue.add([{ ticket: x.candidates[0].ticket }], "videos/");
      await until(() => uploads.length === 2);
      await assert.rejects(queue.parse("https://x.com/a/status/7102", "auto"), /有访问权限的 X 账号 Cookie/);
      const withCookies = await queue.parse("curl 'https://x.com/a/status/7103' -H 'Authorization: Bearer test-auth' -b 'auth_token=test-cookie'", "auto");
      assert.equal(withCookies.server, "images");
      const twitter = fs.readFileSync(path.join(root, "args.log"), "utf8").split("\n");
      const publicCalls = twitter.filter(line => line.includes("/status/7101"));
      assert.equal(publicCalls.length, 3);
      assert.ok(publicCalls.every(line => line.includes("--add-headers=User-Agent:FixtureUA") && line.includes("--add-headers=Referer:https://x.com/") && !line.includes("discard=")));
      assert.doesNotMatch(publicCalls[0], /twitter:api=syndication/);
      assert.match(publicCalls[1], /twitter:api=syndication.* -J /);
      assert.match(publicCalls[2], /twitter:api=syndication.* -f /);
      assert.equal(twitter.filter(line => /\/status\/710[23]/.test(line)).length, 2);
      assert.doesNotMatch(twitter.join("\n"), /test-auth|test-cookie/);
      queue.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("请求参数加密保存：数据库里没有明文 Cookie，旧版明文任务启动时改为加密", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const root = tmp();
    const protect = { seal: text => Buffer.from(text).reverse().toString("base64"), open: text => Buffer.from(text, "base64").reverse().toString() };
    const src = await source({ "/a.bin": { data: randomBytes(4096), type: "application/octet-stream" } });
    try {
      let { queue } = makeQueue(root, { protect, start: false });
      const parsed = await queue.parse(`curl '${src.base}/a.bin' -H 'Cookie: session=secret-cookie'`, "auto");
      const [id] = queue.add([{ ticket: parsed.candidates[0].ticket }], "下载/");
      queue.close();
      const db = new DatabaseSync(path.join(root, "transfers.sqlite"));
      let row = db.prepare("SELECT source FROM fetches WHERE id=?").get(id);
      assert.ok(row.source.startsWith("sealed1:"));
      assert.doesNotMatch(row.source, /secret-cookie/);
      // 模拟旧版本留下的明文任务。
      db.prepare("UPDATE fetches SET source=? WHERE id=?").run(protect.open(row.source.slice(8)), id);
      db.close();
      ({ queue } = makeQueue(root, { protect, start: false }));
      queue.close();
      const again = new DatabaseSync(path.join(root, "transfers.sqlite"));
      row = again.prepare("SELECT source FROM fetches WHERE id=?").get(id);
      again.close();
      assert.ok(row.source.startsWith("sealed1:"), "启动时改为加密保存");
      assert.match(protect.open(row.source.slice(8)), /secret-cookie/, "解密后仍是原请求");
      // 能解密时照常下载并交给上传。
      ({ queue } = makeQueue(root, { protect }));
      try {
        const outcome = await until(() => {
          const task = queue.list()[0];
          return ["failed", "uploading"].includes(task?.status) && task;
        });
        assert.equal(outcome.status, "uploading", outcome.error ?? undefined);
      } finally { queue.close(); }
    } finally { await src.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("磁力下载", () => {
  const base = "magnet:?xt=urn:btih:" + "1".repeat(40);
  const vault = { seal: text => "v:" + text, open: text => text.slice(2) };

  test("infoHash、填充文件与 SOCKS4 识别", async () => {
    assert.equal(infoHashOf("magnet:?xt=urn:btih:" + "A".repeat(40)), "a".repeat(40));
    // base32 的 32 个 A 对应 20 个零字节。
    assert.equal(infoHashOf("magnet:?xt=urn:btih:" + "A".repeat(32)), "0".repeat(40));
    assert.ok(isPadding(".pad/1024"));
    assert.ok(isPadding("Show/_____padding_file_0_如果您看到此文件"));
    assert.ok(!isPadding("Show/episode.pad.mkv"));
    for (const rule of ["SOCKS 127.0.0.1:1080", "SOCKS4 127.0.0.1:1080"])
      await assert.rejects(torrentRoute("system", "", async () => rule, null).resolve("https://example.invalid/"), /SOCKS4/);
    await assert.rejects(torrentRoute("fixed", "socks://127.0.0.1:1080", async () => "DIRECT", null).resolve("https://example.invalid/"), /SOCKS4/);
    assert.equal(await torrentRoute("fixed", "socks5://127.0.0.1:1080", async () => "DIRECT", null).resolve("https://example.invalid/"), "socks5://127.0.0.1:1080");
  });

  test("代理拒绝全部 Tracker 时立即结束解析并说明原因；代理要求认证时提示填写账号", { timeout: 15000 }, async t => {
    for (const [status, pattern] of [[502, /无法通过代理访问这条链接的 Tracker/], [407, /账号密码/]]) {
      const proxy = http.createServer((req, res) => { res.writeHead(status); res.end(); });
      proxy.on("connect", (req, socket) => socket.end(`HTTP/1.1 ${status} No\r\n\r\n`));
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      t.after(() => proxy.close());
      const manager = new MagnetManager(() => torrentRoute("fixed", "127.0.0.1:" + proxy.address().port, async () => "DIRECT", null));
      const started = Date.now();
      await assert.rejects(manager.parse(base + "&tr=https://a.invalid/announce&tr=https://b.invalid/announce"), pattern);
      assert.ok(Date.now() - started < 10000);
    }
  });

  test("直接连接时可以使用 UDP Tracker（不会抛出未捕获的异常）", { timeout: 10000 }, async t => {
    const server = dgram.createSocket("udp4");
    server.bind(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const crashed = [];
    const onError = error => crashed.push(error);
    process.on("uncaughtException", onError);
    t.after(() => process.off("uncaughtException", onError));
    const received = once(server, "message");
    const manager = new MagnetManager(() => ({ direct: true }));
    const parsing = manager.parse(base + "&tr=" + encodeURIComponent("udp://127.0.0.1:" + server.address().port + "/announce"));
    parsing.catch(() => undefined);
    // UDP Tracker 发出了连接请求（协议魔数 0x41727101980）。
    const [packet] = await received;
    assert.equal(packet.readBigUInt64BE(0), 0x41727101980n);
    manager.cancelParse();
    await assert.rejects(parsing);
    assert.deepEqual(crashed, []);
  });

  test("直连的节点读取也经过共享限速", { timeout: 10000 }, async t => {
    const payload = Buffer.alloc(256 * 1024, 7);
    const server = net.createServer(socket => socket.end(payload));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    let taken = 0;
    const bucket = new TokenBucket(() => 0);
    const network = new TorrentNetwork({ direct: true }, undefined, async n => { taken += n; await bucket.take(n); });
    const peer = network.connectPeer({ host: "127.0.0.1", port: server.address().port });
    let received = 0;
    peer.on("data", chunk => { received += chunk.length; });
    await once(peer, "end");
    network.close();
    assert.equal(received, payload.length);
    assert.equal(taken, payload.length);
  });

  test("同一种子的两个文件共用连接下载，保存元数据，暂停后能干净退出", { timeout: 60000 }, async t => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-magnet-"));
    const content = path.join(work, "pack");
    fs.mkdirSync(path.join(content, "Season 1"), { recursive: true });
    const a = Buffer.alloc(700 * 1024), b = Buffer.alloc(300 * 1024);
    for (let i = 0; i < a.length; i++) a[i] = (i * 31) & 255;
    for (let i = 0; i < b.length; i++) b[i] = (i * 17 + 3) & 255;
    fs.writeFileSync(path.join(content, "Season 1", "e01.mkv"), a);
    fs.writeFileSync(path.join(content, "notes.txt"), b);
    const seeder = new WebTorrent({ dht: false, lsd: false, tracker: false, utp: false, natUpnp: false, natPmp: false, torrentPort: 0 });
    t.after(() => { if (!seeder.destroyed) seeder.destroy(); fs.rmSync(work, { recursive: true, force: true }); });
    const torrent = await new Promise(resolve => seeder.seed(content, { announce: [], pieceLength: 64 * 1024 }, resolve));
    await new Promise(resolve => seeder.listening ? resolve() : seeder.once("listening", resolve));
    const port = seeder.address().port;
    const magnet = `magnet:?xt=urn:btih:${torrent.infoHash}&x.pe=127.0.0.1:${port}`;

    const root = path.join(work, "fetch", "torrents");
    fs.mkdirSync(path.dirname(root), { recursive: true });
    const manager = new MagnetManager(() => ({ direct: true }), { root, vault });
    t.after(() => manager.closeAll());
    const parsed = await manager.parse(magnet);
    assert.deepEqual(parsed.files.map(file => file.path).sort(), ["pack/Season 1/e01.mkv", "pack/notes.txt"]);
    const sources = manager.selection(parsed.id, parsed.files.map(file => file.index));
    const [meta] = fs.readdirSync(root);
    assert.ok(fs.readFileSync(path.join(root, meta, "meta"), "utf8").startsWith("v:"));

    const results = await Promise.all(sources.map(async source => {
      const output = path.join(work, path.basename(source.file.path));
      let bytes = 0, baseline = -1;
      await manager.download(source, { output, signal: new AbortController().signal, progress: n => { bytes += n; }, base: n => { baseline = n; }, detail() {} });
      return { source, output, bytes, baseline };
    }));
    for (const { source, output, bytes, baseline } of results) {
      assert.deepEqual(fs.readFileSync(output), source.file.path.endsWith(".mkv") ? a : b);
      assert.equal(baseline + bytes, source.file.size);
    }

    // 再次下载：分片已在本机，进度全部计入基准、不计入新下载。中途取消不会卡住。
    const again = path.join(work, "again.mkv");
    let fresh = 0, baseline = 0;
    await manager.download(sources[0], { output: again, signal: new AbortController().signal, progress: n => { fresh += n; }, base: n => { baseline = n; }, detail() {} });
    assert.equal(fresh, 0);
    assert.equal(baseline, sources[0].file.size);
    seeder.destroy();
    const closed = new Promise(resolve => { manager.onIdle = resolve; });
    manager.closeAll();
    await closed;
    fs.rmSync(path.join(root, meta, "pieces"), { recursive: true, force: true });
    // 没有节点、分片也不在本机：任务停在等待节点，取消后立即结束。
    const controller = new AbortController();
    const details = [];
    const pending = manager.download(sources[1], { output: path.join(work, "stuck.txt"), signal: controller.signal, progress() {}, base() {}, detail: text => details.push(text) });
    setTimeout(() => controller.abort(), 800);
    const started = Date.now();
    await assert.rejects(pending, /已取消|aborted/i);
    assert.ok(Date.now() - started < 3000);
    assert.ok(details.includes("正在连接节点"));

    // 连接结束（写完分片）后通知队列清理；没有未完成任务的种子目录被删除。
    const idle = new Promise(resolve => { manager.onIdle = resolve; });
    manager.closeAll();
    await idle;
    await manager.gc([]);
    assert.deepEqual(fs.readdirSync(root), []);
  });
});

describe("磁力下载的网络", () => {
  const base = "magnet:?xt=urn:btih:" + "1".repeat(40);

  test("磁力代理不接受直连回退、UDP 发现或附加下载地址", async () => {
    assert.throws(() => cleanMagnet(base + "&tr=udp://example.invalid:80", false), /Tracker/);
    assert.equal(cleanMagnet(base + "&x.pe=127.0.0.1:8000&ws=http://example.invalid&xs=https://example.invalid", false),
      base + "&x.pe=127.0.0.1:8000");
    for (const rule of ["DIRECT", "DIRECT; PROXY localhost:9000", "UNKNOWN localhost:8000", ""]) {
      const route = torrentRoute("system", "", async () => rule, null);
      await assert.rejects(route.resolve("https://example.invalid/"), /阻止直连/);
    }
    const manager = new MagnetManager(() => ({ direct: true }));
    const job = { output: "/nonexistent", signal: new AbortController().signal, progress() {}, base() {}, detail() {} };
    await assert.rejects(manager.download({ magnet: base, proxyRequired: true, file: { index: 0, path: "a", size: 1, type: "" } }, job), /恢复代理/);
  });

  test("从 Tracker 获取 Peer 后首次连接和重连均走 CONNECT，取消时断开隧道", { timeout: 10000 }, async t => {
    // 两个目标都只在回环地址上。任何绕过代理的 TCP 连接都会被本机哨兵记录。
    let bypass = 0;
    const trap = () => net.createServer(socket => { bypass++; socket.destroy(); });
    const tracker = trap(), peer = trap(), disconnected = Promise.withResolvers();
    const endpoints = [], sockets = new Set();
    const proxy = http.createServer();
    const manager = new MagnetManager(() => torrentRoute("fixed", "127.0.0.1:" + proxy.address().port, async () => "DIRECT", null));
    t.after(() => {
      manager.cancelParse();
      for (const socket of sockets) socket.destroy();
      tracker.close();
      peer.close();
      proxy.close();
    });
    for (const server of [tracker, peer, proxy]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const port = peer.address().port, endpoint = "127.0.0.1:" + tracker.address().port;
    proxy.on("connect", (req, socket) => {
      endpoints.push(req.url);
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      socket.once("data", bytes => {
        if (req.url === endpoint) {
          assert.match(bytes.toString(), /^GET \/announce/);
          const body = Buffer.concat([Buffer.from("d8:intervali1800e5:peers6:"), Buffer.from([127, 0, 0, 1, port >> 8, port & 255, 101])]);
          socket.end(Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: " + body.length + "\r\n\r\n"), body]));
        } else {
          // 握手可能已加密。校验 Tracker 给出的目标和通道确实传输了数据。
          assert.ok(bytes.length);
          if (endpoints.length === 2) { socket.end(); return; }
          socket.once("end", () => disconnected.resolve());
          manager.cancelParse();
        }
      });
    });
    await assert.rejects(manager.parse(base + "&tr=http://" + endpoint + "/announce"));
    await disconnected.promise;
    assert.deepEqual(endpoints, [endpoint, "127.0.0.1:" + port, "127.0.0.1:" + port]);
    assert.equal(bypass, 0);
  });

  test("代理规则尚未返回时切换配置，旧 Peer 立即关闭", async () => {
    const rule = Promise.withResolvers();
    const network = new TorrentNetwork(torrentRoute("system", "", () => rule.promise, null));
    const peer = network.connectPeer({ host: "127.0.0.1", port: 8000 });
    const closed = once(peer, "close");
    network.close();
    rule.resolve("DIRECT");
    await closed;
    assert.ok(peer.destroyed);
  });
});
