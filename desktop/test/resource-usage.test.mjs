import test from "node:test";
import assert from "node:assert/strict";
import { RECOGNIZER, memoryDetails, windowKind } from "../dist/resource-usage.js";

test("内存明细：智能索引的识别进程和解析窗口单独标明，并计入总量", () => {
  assert.equal(windowKind("file:///Applications/Tessera.app/Contents/Resources/app.asar/dist/indexing/reader.html"), "indexReader");
  assert.equal(windowKind("file:///x/connect/index.html"), "connect");
  const metric = (pid, type, mb, more = {}) => ({ pid, type, cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: mb * 1024 }, ...more });
  const reader = { isDestroyed: () => false, webContents: { isDestroyed: () => false, getOSProcessId: () => 3, getURL: () => "file:///x/dist/indexing/reader.html" } };
  const { rows, memoryBytes } = memoryDetails([metric(1, "Browser", 100), metric(2, "Utility", 900, { name: RECOGNIZER }), metric(3, "Tab", 80), metric(4, "Utility", 10)], [reader], []);
  assert.deepEqual(rows.map(row => row.kinds), [["recognizer"], ["main"], ["indexReader"], ["helper"]]);
  assert.equal(memoryBytes, 1090 * 1024 ** 2);
});
