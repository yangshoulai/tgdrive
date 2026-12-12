import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { GrabberHandoff } from "../dist/grabber-handoff.js";
import { parseLink, sameServer } from "../dist/links.js";

const sha = value => createHash("sha256").update(value, "ascii").digest("hex");
const server = "https://drive.example.com";
const input = "curl 'https://x.com/example/status/1234' -L \\\n  -H 'Referer: https://x.com/'";
const cookies = "auth_token=synthetic-cookie; ct0=synthetic-csrf";
function offer() {
  const secret = randomBytes(32).toString("base64url");
  const id = sha(secret), challenge = randomBytes(32).toString("base64url");
  return { id, challenge, secret, link: parseLink(`tessera://download-handoff?id=${id}&challenge=${challenge}`) };
}

function seal({ id, challenge, secret }, value = {}) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(challenge, "base64url"), iv);
  cipher.setAAD(Buffer.from(id, "ascii"));
  const plaintext = JSON.stringify({ secret, server, input, path: "视频/", private: false, cookies, ...value });
  const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { id, iv: iv.toString("base64url"), sealed: sealed.toString("base64url") };
}

async function setup(t) {
  let now = Date.now();
  let ready = false;
  const received = [];
  const handoff = new GrabberHandoff({ port: 0, now: () => now, ready: () => ready, deliver: link => {
    if (!sameServer(link.server, server)) return false;
    received.push(link);
    return true;
  } });
  t.after(() => handoff.close());
  const pending = offer();
  handoff.register(pending.link);
  for (let tries = 0; !handoff.address && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  const address = handoff.address;
  assert.equal(address.address, "127.0.0.1");
  const send = (data, { path = "/v1/download-handoff", method = "POST", headers = {} } = {}) => new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const req = request({
      hostname: "127.0.0.1", port: address.port, path, method, headers: {
        "Content-Type": "application/json", "X-Tessera-Handoff": "1", "Content-Length": Buffer.byteLength(body), ...headers,
      },
    }, res => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
  return { handoff, pending, send, received, ready: () => { ready = true; }, expire: () => { now += 60_001; } };
}

test("本机准备状态验证挑战，交付参数只消费一次", async t => {
  const { handoff, pending, send, received, ready } = await setup(t);
  const poll = { path: "/v1/download-handoff/ready" };
  assert.equal((await send({ id: pending.id }, poll)).status, 404);
  ready();
  assert.equal((await send({ id: offer().id }, poll)).status, 404);
  const response = await send({ id: pending.id }, poll);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text), { ready: true, proof: sha("tessera-grabber-ready:" + pending.challenge) });
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal((await send(seal(pending, { private: true }))).status, 204);
  assert.deepEqual(received, [{ kind: "download", server, input, path: "视频/", private: true, handoff: true, cookies }]);
  handoff.register(pending.link);
  assert.equal((await send(seal(pending))).status, 404);
  assert.equal(received.length, 1);
});

test("本机交接拒绝无效来源、篡改、错密钥、重放与过期", async t => {
  const { handoff, pending, send, received, ready, expire } = await setup(t);
  ready();
  const body = seal(pending);
  assert.equal((await send(body, { headers: { Host: "other.example" } })).status, 400);
  assert.equal((await send(body, { method: "OPTIONS" })).status, 405);
  assert.equal((await send(body, { headers: { "X-Tessera-Handoff": "" } })).status, 415);
  const other = offer();
  assert.equal((await send(seal({ ...pending, challenge: other.challenge }))).status, 400);
  assert.equal((await send(seal(pending, { secret: other.secret }))).status, 400);
  assert.equal((await send({ ...body, iv: "A".repeat(16) })).status, 400);
  assert.equal((await send(seal(pending, { path: "../outside/" }))).status, 400);
  assert.equal((await send(seal(pending, { path: ".tgdrive/private/", private: true }))).status, 400);
  assert.equal((await send(seal(pending, { path: "C:\\Users\\", private: true }))).status, 400);
  assert.equal((await send({ ...body, sealed: "A".repeat(256 * 1024) })).status, 413);
  assert.equal((await send(seal(pending, { server: "https://other.example" }))).status, 409);
  assert.equal((await send(body)).status, 404);
  handoff.register(other.link);
  expire();
  assert.equal((await send(seal(other))).status, 404);
  assert.deepEqual(received, []);
});
