// 看视频时智能索引是否让路（docs/smart-index-design.md §28）：以网关实际交付的读取为准。
import assert from "node:assert/strict";
import { test } from "node:test";
import { VideoReads, videoRead } from "../dist/indexing/video-reads.js";

const read = (local, { key = "影片/a.mp4", type = "video/mp4", status = 206, query = "", headers = {}, path = "/api/user/v1/content" } = {}) => {
  const url = new URL(`https://tessera.localhost${path}?path=${encodeURIComponent(key)}${query}`);
  return videoRead(new Request(url, { headers }), url, new Response("x", { status, headers: { "content-type": type, etag: '"v1"', "content-range": "bytes 0-9/5000", ...(local ? { "x-tessera-local": local } : {}) } }));
};
const never = () => Promise.reject(new Error("不应核对"));

test("本机副本与同步文件夹里的视频不让路，要联网的才让路，切换后立即更新", () => {
  const reads = new VideoReads();
  assert.equal(reads.networked(never), false, "还没有读取");
  for (const mark of ["", "partial", "stored"]) { reads.note(read(mark)); assert.equal(reads.networked(never), true, mark || "回源"); }
  for (const mark of ["hit", "synced"]) { reads.note(read("")); reads.note(read(mark)); assert.equal(reads.networked(never), false, mark); }
});

test("封面、后台预读、下载、失败的读取和其他类型不影响判断", () => {
  for (const options of [{ query: "&cover_read=1" }, { query: "&download=1" }, { headers: { "x-tessera-background": "cache" } }, { status: 404 },
    { key: "a.mp3", type: "audio/mpeg" }, { path: "/api/user/v1/thumbnail" }]) assert.equal(read("", options), null, JSON.stringify(options));
  assert.deepEqual(read("hit", { key: "a.mkv", type: "application/octet-stream" }), { file: { key: "a.mkv", etag: "v1", size: 5000 }, local: true });
  assert.equal(read("hit", { path: "/api/user/v1/private/content" }).local, true);
});

test("边看边存完以后不再让路；核对有间隔，换了视频后迟到的结果不算", async () => {
  let now = 0, asked = 0, answer;
  const reads = new VideoReads(() => now), probe = file => { asked++; assert.equal(file.size, 5000); return new Promise(done => { answer = done; }); };
  reads.note(read("stored"));
  assert.equal(reads.networked(probe), true); assert.equal(asked, 0, "刚读过不核对");
  now = 11_000;
  assert.equal(reads.networked(probe), true); assert.equal(reads.networked(probe), true); assert.equal(asked, 1);
  answer(false); await Promise.resolve();
  now = 22_000; reads.networked(probe); assert.equal(asked, 2);
  reads.note(read("", { key: "影片/b.mp4" }));
  answer(true); await Promise.resolve(); await Promise.resolve();
  assert.equal(reads.networked(probe), true, "旧视频的结果不影响新视频");
  now = 33_000; reads.networked(probe); answer(true); await Promise.resolve(); await Promise.resolve();
  assert.equal(reads.networked(never), false);
});
