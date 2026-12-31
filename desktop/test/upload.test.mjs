// 主进程上传的行为测试（docs/desktop-client-design.md §4.2、§7.4）。不需要 Electron：npm test。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { UploadQueue, fingerprintFile } from "../dist/transfer/uploads.js";

const MiB = 1024 * 1024;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function mockServer() {
  const state = { files: new Map(), fingerprints: new Map(), uploads: new Map(), puts: 0, partPuts: [], deletes: [], published: [], csrf: "c1", access: "grant", partDelay: 0, instantCalls: 0 };
  let nextUpload = 1;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const body = () => new Promise(resolve => { const chunks = []; req.on("data", c => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks))); });
    if (url.pathname === "/api/auth/v1/me") return json(200, { csrf_token: state.csrf });
    if (url.pathname === "/api/user/v1/upload-config") return json(200, { part_concurrency: 3 });
    let route = url.pathname;
    if (route.startsWith("/api/user/v1/private/")) {
      if (req.headers["x-private-access"] !== state.access) return json(423, { error: { code: "private_locked", message: "私密空间已锁定" } });
      route = "/api/user/v1/" + route.slice("/api/user/v1/private/".length);
    }
    if (req.method !== "GET" && req.headers["x-csrf-token"] !== state.csrf) return json(403, { error: { code: "forbidden", message: "CSRF token invalid" } });
    // If-Match（单次上传的请求头、分段完成的 if_match）：与云端当前版本不符时 409，不覆盖。
    const etagOf = key => state.files.has(key) ? createHash("md5").update(state.files.get(key).data).digest("hex") : null;
    const conflict = (key, expected) => expected && expected.replace(/"/g, "") !== etagOf(key);
    state.matches = state.matches ?? [];
    state.absent = state.absent ?? [];
    const taken = (key, absent) => absent && state.files.has(key);
    if (route === "/api/user/v1/files/info") {
      const key = url.searchParams.get("path"), file = state.files.get(key);
      return file ? json(200, { key, size: file.data.length, etag: file.etag ?? etagOf(key) }) : json(404, { error: { code: "not_found", message: "文件不存在" } });
    }
    const save = (key, data, type) => { state.files.set(key, { data, type }); state.fingerprints.set(fingerprint(data), data); return { key, etag: createHash("md5").update(data).digest("hex"), size: data.length }; };
    if (route === "/api/user/v1/files" && req.method === "PUT") {
      if (req.headers["if-match"]) state.matches.push(["put", req.headers["if-match"]]);
      if (req.headers["if-none-match"] === "*") state.absent.push("put");
      if (taken(url.searchParams.get("path"), req.headers["if-none-match"] === "*")) return void body().then(() => json(409, { error: { code: "version_conflict", message: "保存位置已有同名文件" } }));
      if (conflict(url.searchParams.get("path"), req.headers["if-match"])) return void body().then(() => json(409, { error: { code: "version_conflict", message: "文件已在别处修改" } }));
      return void body().then(async data => { state.puts++; await state.beforePut?.();
        // 传输期间别处写入了同名文件：提交时再核对一次。
        if (taken(url.searchParams.get("path"), req.headers["if-none-match"] === "*")) return json(409, { error: { code: "version_conflict", message: "保存位置已有同名文件" } });
        if (state.loseReply) { state.loseReply = false; save(url.searchParams.get("path"), data, "x"); return req.socket.destroy(); }
        json(200, { ...save(url.searchParams.get("path"), data, req.headers["content-type"]), public: url.searchParams.get("public") }); });
    }
    if (route === "/api/user/v1/files/instant/probe") return void body().then(data => { const { size } = JSON.parse(data); json(200, { candidates: [...state.fingerprints.values()].some(item => item.length === size) }); });
    if (route === "/api/user/v1/files/instant") return void body().then(data => {
      state.instantCalls++;
      const { path: key, fingerprint: fp, if_absent } = JSON.parse(data);
      const existing = state.fingerprints.get(fp);
      if (if_absent) state.absent.push("instant");
      if (existing && taken(key, if_absent)) return json(409, { error: { code: "version_conflict", message: "保存位置已有同名文件" } });
      json(200, existing ? { hit: true, ...save(key, existing, "x") } : { hit: false });
    });
    if (route === "/api/user/v1/uploads" && req.method === "POST") return void body().then(data => {
      const { path: key } = JSON.parse(data);
      const id = `u${nextUpload++}`;
      state.uploads.set(id, { path: key, parts: new Map() });
      json(200, { upload_id: id, part_size: MiB });
    });
    const part = /^\/api\/user\/v1\/uploads\/(u\d+)\/parts\/(\d+)$/.exec(route);
    if (part) return void body().then(data => {
      const upload = state.uploads.get(part[1]);
      const etag = createHash("md5").update(data).digest("hex");
      upload.parts.set(Number(part[2]), { data, etag });
      state.partPuts.push(Number(part[2]));
      setTimeout(() => json(200, { part_no: Number(part[2]), size: data.length, etag }), state.partDelay);
    });
    const one = /^\/api\/user\/v1\/uploads\/(u\d+)$/.exec(route);
    if (one && req.method === "GET") { const upload = state.uploads.get(one[1]); return json(200, { upload_id: one[1], path: upload.path, completed: false, parts: [...upload.parts].map(([n, p]) => ({ part_no: n, size: p.data.length, etag: p.etag })) }); }
    if (one && req.method === "DELETE") { state.deletes.push(one[1]); state.uploads.delete(one[1]); res.writeHead(204).end(); return; }
    const complete = /^\/api\/user\/v1\/uploads\/(u\d+)\/complete$/.exec(route);
    if (complete) return void body().then(async data => {
      const upload = state.uploads.get(complete[1]);
      const { parts, if_match, if_absent } = JSON.parse(data);
      await state.beforeComplete?.(upload.path);
      if (if_absent) state.absent.push("complete");
      if (taken(upload.path, if_absent)) return json(409, { error: { code: "version_conflict", message: "保存位置已有同名文件" } });
      if (if_match) state.matches.push(["complete", if_match]);
      if (conflict(upload.path, if_match)) return json(409, { error: { code: "version_conflict", message: "文件已在别处修改" } });
      json(200, save(upload.path, Buffer.concat(parts.map(([n]) => upload.parts.get(n).data)), "x"));
    });
    if (route === "/api/user/v1/public") return void body().then(data => { state.published.push(JSON.parse(data).paths); json(200, { objects: [] }); });
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = (p, init = {}) => fetch(base + p, { method: init.method ?? "GET", headers: init.headers, body: init.body, signal: init.signal, ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}) });
  return { state, upstream, close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

/** 测试用的指纹实现（模拟服务器侧）：与正式实现分开写，交叉核对。 */
function fingerprint(data) {
  const leaves = [];
  for (let i = 0; i < Math.max(1, Math.ceil(data.length / (16 * MiB))) && (data.length || i === -1); i++) leaves.push(createHash("sha256").update(data.subarray(i * 16 * MiB, (i + 1) * 16 * MiB)).digest());
  const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(data.length));
  return createHash("sha256").update("tgdrive-fp-v1\n").update(size).update(Buffer.concat(leaves)).digest("hex");
}

async function setup(options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-upload-"));
  const server = await mockServer();
  const done = [], finished = [];
  const open = () => {
    const queue = new UploadQueue({ db: path.join(base, "t.sqlite"), upstream: server.upstream, settings: () => ({ limit: 0 }), multipartThreshold: options.threshold ?? 64 * MiB,
      onDone: (job, result) => done.push({ job, result }), onFinished: summary => finished.push(summary) });
    queue.start();
    return queue;
  };
  const t = { base, server, done, finished, queue: open(), open,
    file: (name, data) => { const p = path.join(base, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); const stat = fs.statSync(p); return { local: p, size: stat.size, mtime: stat.mtimeMs }; },
    cleanup: async () => { try { t.queue.close(); } catch {} await server.close(); fs.rmSync(base, { recursive: true, force: true }); } };
  return t;
}
const until = async (check, ms = 15000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) { if (Date.now() > deadline) throw new Error("等待超时"); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const statusOf = (queue, id) => queue.list().find(batch => batch.id === id)?.status;

test("指纹与服务端算法一致（含跨 16 MiB 分块与空文件）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-fp-"));
  try {
    for (const size of [0, 1000, 16 * MiB, 16 * MiB + 3]) {
      const file = path.join(dir, `f${size}`);
      fs.writeFileSync(file, randomBytes(size));
      const ours = await fingerprintFile(file, size);
      const python = fs.existsSync(path.join(repo, "src", "tgdrive", "fingerprint.py"))
        ? execFileSync("python3", ["-I", "-c", "import sys;sys.path.insert(0,sys.argv[1]);import importlib.util as u;s=u.spec_from_file_location('fp',sys.argv[1]+'/tgdrive/fingerprint.py');m=u.module_from_spec(s);s.loader.exec_module(m);h=m.BlockHasher();d=open(sys.argv[2],'rb').read();h.update(d);print(m.combine(len(d),h.finish()))", path.join(repo, "src"), file]).toString().trim()
        : fingerprint(fs.readFileSync(file));
      assert.equal(ours, python, `大小 ${size}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("小文件：单次上传，带 CSRF、类型与公开设置", async () => {
  const t = await setup();
  try {
    const f = t.file("a.txt", "你好");
    const id = t.queue.add([{ ...f, path: "docs/a.txt", type: "text/plain", public: true }], "docs/");
    await until(() => statusOf(t.queue, id) === "done");
    assert.equal(t.server.state.files.get("docs/a.txt").data.toString(), "你好");
    assert.equal(t.server.state.files.get("docs/a.txt").type, "text/plain");
    assert.equal(t.done[0].result.public, "1");
    assert.equal(t.finished.length, 1);
  } finally { await t.cleanup(); }
});

test("秒传：存储桶里已有相同内容时不传输数据", async () => {
  const t = await setup();
  try {
    const data = randomBytes(9 * MiB);
    t.server.state.fingerprints.set(fingerprint(data), data);
    const f = t.file("big.bin", data);
    const id = t.queue.add([{ ...f, path: "copy.bin" }], "");
    await until(() => statusOf(t.queue, id) === "done");
    assert.equal(t.server.state.puts, 0);
    assert.ok(t.server.state.files.get("copy.bin").data.equals(data));
    assert.equal(t.queue.list()[0].instantFiles, 1);
    // 大小没有候选：跳过指纹计算，直接上传。
    const other = t.file("other.bin", randomBytes(9 * MiB + 1));
    const id2 = t.queue.add([{ ...other, path: "other.bin" }], "");
    await until(() => statusOf(t.queue, id2) === "done");
    assert.equal(t.server.state.instantCalls, 1, "预检没有候选时不请求秒传");
  } finally { await t.cleanup(); }
});

test("分段上传：并行分段；退出后重开只上传缺的分段", async () => {
  const t = await setup({ threshold: MiB });
  try {
    const data = randomBytes(6 * MiB + 77);
    const f = t.file("v.mkv", data);
    t.server.state.partDelay = 150;
    const id = t.queue.add([{ ...f, path: "v.mkv" }], "");
    await until(() => t.server.state.partPuts.length >= 3);
    t.queue.close();
    await new Promise(resolve => setTimeout(resolve, 300));
    const before = t.server.state.partPuts.length;
    t.server.state.partDelay = 0;
    t.queue = t.open();
    await until(() => statusOf(t.queue, id) === "done");
    assert.ok(t.server.state.files.get("v.mkv").data.equals(data));
    const after = t.server.state.partPuts.length - before;
    assert.ok(after <= 7 - 3 + 1, `续传应只上传缺的分段，实际又上传了 ${after} 段`);
  } finally { await t.cleanup(); }
});

test("源文件在排队后被修改：失败并说明原因", async () => {
  const t = await setup();
  try {
    const f = t.file("x.txt", "1");
    fs.writeFileSync(f.local, "22");
    const id = t.queue.add([{ ...f, path: "x.txt" }], "");
    await until(() => statusOf(t.queue, id) === "failed");
    assert.match(t.queue.list()[0].error, /被修改/);
    const g = t.file("y.txt", "1");
    fs.rmSync(g.local);
    const id2 = t.queue.add([{ ...g, path: "y.txt" }], "");
    await until(() => statusOf(t.queue, id2) === "failed");
    assert.match(t.queue.list()[0].error, /移动或删除/);
  } finally { await t.cleanup(); }
});

test("私密空间：没有凭据时暂停，解锁后继续；锁定时暂停", async () => {
  const t = await setup();
  try {
    const f = t.file("s.txt", "secret");
    const id = t.queue.add([{ ...f, path: ".tgdrive/private/s.txt" }], ".tgdrive/private/");
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(statusOf(t.queue, id), "paused");
    assert.equal(t.queue.list()[0].waitingAccess, true);
    t.queue.setPrivateAccess("grant");
    await until(() => statusOf(t.queue, id) === "done");
    assert.equal(t.server.state.files.get(".tgdrive/private/s.txt").data.toString(), "secret");
    // 服务器那边已锁定（凭据失效）：暂停并等待重新解锁，不算失败。
    t.server.state.access = "grant-2";
    const g = t.file("t.txt", "more");
    const id2 = t.queue.add([{ ...g, path: ".tgdrive/private/t.txt" }], ".tgdrive/private/");
    await until(() => statusOf(t.queue, id2) === "paused");
    t.queue.setPrivateAccess("grant-2");
    await until(() => statusOf(t.queue, id2) === "done");
  } finally { await t.cleanup(); }
});

test("上传后公开文件夹：全部成功后公开顶层文件夹", async () => {
  const t = await setup();
  try {
    const a = t.file("相册/a.jpg", "a"), b = t.file("相册/2024/b.jpg", "b");
    const id = t.queue.add([{ ...a, path: "共享/相册/a.jpg" }, { ...b, path: "共享/相册/2024/b.jpg" }], "共享/", { share: ["共享/相册/"] });
    await until(() => statusOf(t.queue, id) === "done" && t.server.state.published.length === 1);
    assert.deepEqual(t.server.state.published[0], ["共享/相册/"]);
    assert.equal(t.queue.list()[0].name, "相册");
  } finally { await t.cleanup(); }
});

test("取消：放弃服务端没有完成的分段上传", async () => {
  const t = await setup({ threshold: MiB });
  try {
    const f = t.file("big.iso", randomBytes(8 * MiB));
    t.server.state.partDelay = 200;
    const id = t.queue.add([{ ...f, path: "big.iso" }], "");
    await until(() => t.server.state.partPuts.length >= 1);
    await t.queue.cancel(id);
    await until(() => t.server.state.deletes.length === 1);
    assert.equal(t.queue.list().length, 0);
  } finally { await t.cleanup(); }
});

test("CSRF 令牌失效时重新读取一次", async () => {
  const t = await setup();
  try {
    const f = t.file("c.txt", "1");
    const id = t.queue.add([{ ...f, path: "c.txt" }], "");
    await until(() => statusOf(t.queue, id) === "done");
    t.server.state.csrf = "c2";
    const g = t.file("d.txt", "2");
    const id2 = t.queue.add([{ ...g, path: "d.txt" }], "");
    await until(() => statusOf(t.queue, id2) === "done");
  } finally { await t.cleanup(); }
});

test("带 If-Match 覆盖：单次上传带请求头、分段上传在完成时带 if_match，云端已改动时失败且不覆盖，不走秒传", async () => {
  const t = await setup({ threshold: MiB });
  try {
    const etag = data => createHash("md5").update(data).digest("hex");
    const original = randomBytes(1000), big = randomBytes(3 * MiB + 5);
    t.server.state.files.set("v/small.mp4", { data: original, type: "video/mp4" });
    t.server.state.files.set("v/big.mp4", { data: original, type: "video/mp4" });
    // 秒传候选里有同样内容也不走秒传（秒传不检查版本）。
    t.server.state.fingerprints.set(fingerprint(big), big);
    const small = t.file("small.mp4", randomBytes(500)), large = t.file("big.mp4", big);
    const id = t.queue.add([{ ...small, path: "v/small.mp4", type: "video/mp4", ifMatch: etag(original) }, { ...large, path: "v/big.mp4", type: "video/mp4", ifMatch: etag(original) }], "v/");
    await until(() => statusOf(t.queue, id) === "done");
    assert.deepEqual(t.server.state.matches.map(([kind]) => kind).sort(), ["complete", "put"]);
    assert.ok(t.server.state.files.get("v/big.mp4").data.equals(big));
    assert.equal(t.server.state.instantCalls, 0);
    // 云端已被改动：失败，原文件不变。
    const again = t.file("again.mp4", randomBytes(300));
    const id2 = t.queue.add([{ ...again, path: "v/small.mp4", type: "video/mp4", ifMatch: etag(original) }], "v/");
    await until(() => statusOf(t.queue, id2) === "failed");
    assert.match(t.queue.list().find(batch => batch.id === id2).error, /已在别处修改/);
    assert.equal(t.server.state.files.get("v/small.mp4").data.length, 500);
  } finally { await t.cleanup(); }
});

test("只新建的上传（助手发起）：单次、秒传与分段提交都不替换云端已有的文件", async () => {
  const t = await setup({ threshold: MiB });
  try {
    const { state } = t.server, other = Buffer.from("别处写入的内容"), add = (name, data, ifAbsent = "skip") => t.queue.add([{ ...t.file(name, data), path: "d/" + name, ifAbsent }], "d/");
    // 开始前就有同名文件：不传输数据。
    state.files.set("d/a.txt", { data: other });
    const before = add("a.txt", Buffer.from("新的内容"));
    await until(() => statusOf(t.queue, before) === "failed");
    assert.match(t.queue.list()[0].error, /同名文件，没有覆盖/);
    assert.equal(state.puts, 0);
    // 传输期间出现同名文件：单次上传与分段提交都由服务端拒绝。
    state.beforePut = () => { state.beforePut = null; state.files.set("d/b.txt", { data: other }); };
    const single = add("b.txt", Buffer.from("b"));
    await until(() => statusOf(t.queue, single) === "failed");
    state.beforeComplete = key => { state.beforeComplete = null; state.files.set(key, { data: other }); };
    const parts = add("c.bin", randomBytes(2.5 * MiB));
    await until(() => statusOf(t.queue, parts) === "failed");
    assert.equal(state.deletes.length, 1, "放弃没有提交的分段上传");
    // 秒传命中时同样只新建。
    const data = randomBytes(100_000);
    state.fingerprints.set(fingerprint(data), data);
    const instant = add("d.bin", data);
    await until(() => statusOf(t.queue, instant) === "done");
    assert.deepEqual(["a.txt", "b.txt", "c.bin"].map(name => state.files.get("d/" + name).data.toString()), [other, other, other].map(String));
    assert.deepEqual(new Set(state.absent), new Set(["put", "instant", "complete"]));
    // 用户自己的上传仍然替换。
    t.queue.add([{ ...t.file("a.txt", Buffer.from("用户上传")), path: "d/a.txt" }], "d/");
    await until(() => state.files.get("d/a.txt").data.toString() === "用户上传");
  } finally { await t.cleanup(); }
});

test("只新建的上传：重名时改名，退出重开后仍不替换，回应丢失时不误报重名", async () => {
  const t = await setup({ threshold: MiB });
  try {
    const { state } = t.server, other = Buffer.from("已有");
    state.files.set("d/报告.pdf", { data: other }); state.files.set("d/报告 (1).pdf", { data: other });
    const batch = t.queue.add([{ ...t.file("报告.pdf", Buffer.from("新报告")), path: "d/报告.pdf", ifAbsent: "suffix" }], "d/");
    await until(() => statusOf(t.queue, batch) === "done");
    assert.equal(state.files.get("d/报告 (2).pdf").data.toString(), "新报告");
    assert.equal(t.done.at(-1).job.path, "d/报告 (2).pdf");
    // 服务端已经保存、但回应没有送到：重试时认出是同一个文件。
    state.loseReply = true;
    const lost = t.queue.add([{ ...t.file("e.txt", Buffer.from("只传一次")), path: "d/e.txt", ifAbsent: "skip" }], "d/");
    await until(() => ["done", "failed"].includes(statusOf(t.queue, lost)));
    assert.deepEqual([statusOf(t.queue, lost), state.files.has("d/e (1).txt")], ["done", false]);
    // 分段上传到一半退出，重开前别处写入了同名文件。
    state.partDelay = 400;
    const parts = t.queue.add([{ ...t.file("f.bin", randomBytes(6 * MiB)), path: "d/f.bin", ifAbsent: "skip" }], "d/");
    await until(() => t.queue.jobs(parts)[0].parts.length >= 1);
    t.queue.close();
    state.files.set("d/f.bin", { data: other });
    t.queue = t.open();
    await until(() => statusOf(t.queue, parts) === "failed");
    assert.equal(state.files.get("d/f.bin").data, other);
  } finally { await t.cleanup(); }
});
