// 状态栏速度的流量计数（src/traffic.ts）。
import test from "node:test";
import assert from "node:assert/strict";
import { TrafficMeter } from "../dist/traffic.js";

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
