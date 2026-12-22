// 状态栏速度的流量计数（src/traffic.ts）。
import test from "node:test";
import assert from "node:assert/strict";
import { TrafficMeter, classify, legacyUses } from "../dist/traffic.js";

test("按最近 2 秒平均，只算已经结束的格子", () => {
  let now = 10_000;
  const meter = new TrafficMeter(() => now);
  for (let i = 0; i < 8; i++) { meter.record("download", 250_000); meter.record("upload", 25_000); now += 250; }
  // 最近 7 个完整的 250 ms 格子，每格 250 KB：1 MB/s。
  assert.deepEqual(meter.rates(), { download: 1_000_000, upload: 100_000 });
});

test("停止收发后速度归零，时间跳过很久也不残留", () => {
  let now = 0;
  const meter = new TrafficMeter(() => now);
  meter.record("download", 1_000_000);
  now += 250;
  assert.ok(meter.rates().download > 0);
  now += 2_000;
  assert.equal(meter.rates().download, 0);
  meter.record("download", 500);
  now += 60_000;
  assert.deepEqual(meter.rates(), { download: 0, upload: 0 });
});

test("忽略 0 和非法的字节数", () => {
  let now = 0;
  const meter = new TrafficMeter(() => now);
  meter.record("upload", 0); meter.record("upload", -5); meter.record("upload", Number.NaN);
  now += 250;
  assert.deepEqual(meter.rates(), { download: 0, upload: 0 });
});

test("按用途分开统计，进行中的请求结束后不再列出", () => {
  let now = 0;
  const meter = new TrafficMeter(() => now);
  const end = meter.begin("preview");
  meter.begin("cover");
  meter.record("download", 500_000, "preview");
  meter.record("upload", 50_000, "upload");
  now += 250;
  const items = Object.fromEntries(meter.snapshot().map(item => [item.category, item]));
  assert.equal(items.preview.active, 1);
  assert.ok(items.preview.download > 0);
  assert.equal(items.cover.active, 1, "还没有流量、在排队的请求也要列出");
  assert.ok(items.upload.upload > 0);
  assert.deepEqual(meter.rates(), { download: items.preview.download, upload: items.upload.upload });
  end(); end();
  now += 3_000;
  assert.deepEqual(meter.snapshot().map(item => item.category), ["cover"]);
  now += 11 * 60_000;
  assert.deepEqual(meter.snapshot(), [], "一直没结束的请求超时后不再算进行中");
});

test("按发起方与地址判断用途", () => {
  const url = path => new URL("https://x.example" + path);
  assert.equal(classify("page", "GET", url("/api/user/v1/content?path=a.mp4&preview=1"), {}), "preview");
  assert.equal(classify("page", "GET", url("/api/user/v1/private/content?path=a.mp4&cover_read=2"), {}), "cover");
  assert.equal(classify("page", "GET", url("/api/user/v1/content?path=a&download=1"), {}), "download");
  assert.equal(classify("page", "GET", url("/api/user/v1/thumbnail?etag=1"), {}), "covers");
  assert.equal(classify("page", "POST", url("/api/user/v1/thumbnail"), {}), "cover");
  assert.equal(classify("page", "GET", url("/api/user/v1/list?prefix=a/"), {}), "browse");
  assert.equal(classify("page", "PUT", url("/api/user/v1/files?path=a"), {}), "upload");
  assert.equal(classify("page", "POST", url("/api/user/v1/assistant/chat"), {}), "assistant");
  assert.equal(classify("engine", "GET", url("/api/user/v1/content?path=a"), { "x-tessera-background": "cache" }), "save");
  assert.equal(classify("engine", "GET", url("/api/user/v1/content?path=a"), {}), "preview");
  assert.equal(classify("engine", "POST", url("/api/user/v1/private/cache/sync"), {}), "sync");
  assert.equal(classify("transfers", "GET", url("/api/user/v1/content?path=a"), { "x-tessera-background": "cache" }), "download");
  assert.equal(classify("transfers", "POST", url("/api/user/v1/uploads/abc/parts"), {}), "upload");
  for (const [method, path] of [["POST", "/api/user/v1/cache/index-files"], ["GET", "/api/user/v1/content?path=a"], ["GET", "/api/user/v1/media/lyrics?path=a"]])
    assert.equal(classify("index", method, url(path), { "x-tessera-background": "cache" }), "index", "索引的请求不算上传或下载到本机");
  const item = (category, download) => ({ category, download, upload: 1, active: 1 });
  assert.deepEqual(legacyUses([item("index", 5), item("other", 2), item("model", 3), item("save", 4)]),
    [{ category: "other", download: 7, upload: 2, active: 2 }, item("fetch", 3), item("save", 4)], "旧界面只会收到它认识的用途");
  assert.equal(classify("fetch", "GET", url("/whatever"), {}), "fetch");
  assert.equal(classify("page", "GET", url("/api/auth/v1/me"), {}), "other");
});
