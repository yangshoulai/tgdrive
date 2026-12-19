import assert from "node:assert/strict";
import { once } from "node:events";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import WebTorrent from "webtorrent";
import { MagnetManager, infoHashOf, isPadding } from "../dist/fetcher/magnet.js";
import { torrentRoute, TorrentNetwork } from "../dist/fetcher/torrent-network.js";
import { TokenBucket } from "../dist/transfer/throttle.js";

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
