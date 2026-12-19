import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { cleanMagnet, MagnetManager } from "../dist/fetcher/magnet.js";
import { torrentRoute, TorrentNetwork } from "../dist/fetcher/torrent-network.js";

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
