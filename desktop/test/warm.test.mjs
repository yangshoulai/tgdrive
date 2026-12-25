import assert from "node:assert/strict";
import { test } from "node:test";
import { WarmRequests } from "../dist/warm.js";

test("启动预取：同一会话内只能取用一次，失败时由页面照常请求", async () => {
  let cookie = "tg_session=a", sent = 0;
  const warm = new WarmRequests(() => cookie);
  const send = async request => { sent++; if (request.path === "/bad") throw new Error("断网"); return new Response(request.path); };
  warm.start([{ method: "GET", path: "/api/auth/v1/me" }, { method: "GET", path: "/bad" }, { method: "GET", path: "/list" }], send);
  assert.equal(await (await warm.take("GET", "/api/auth/v1/me")).text(), "/api/auth/v1/me");
  assert.equal(warm.take("GET", "/api/auth/v1/me"), null);
  assert.equal(await warm.take("GET", "/bad"), null);
  assert.equal(warm.take("POST", "/list"), null);
  cookie = "tg_session=b";
  assert.equal(warm.take("GET", "/list"), null, "换了账号不能用之前账号的内容");
  assert.equal(sent, 3);
  warm.clear();
});

test("启动预取：过期或清除后取消未使用的响应", async () => {
  let now = 0, cancelled = 0;
  const warm = new WarmRequests(() => null, () => now);
  const send = async () => new Response(new ReadableStream({ cancel() { cancelled++; } }));
  warm.start([{ method: "GET", path: "/a" }, { method: "GET", path: "/b" }], send);
  now = 60_000;
  assert.equal(warm.take("GET", "/a"), null);
  warm.clear();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(cancelled, 2);
  assert.equal(warm.take("GET", "/b"), null);
});
