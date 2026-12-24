// 文件夹同步测试用的云端：与 src/tgdrive/folder_sync.py 同样的规则，内存实现。upstream 可直接交给引擎，serve() 供子进程访问。
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

const API = "/api/user/v1", BLOCK = 16 * 1024 * 1024;
export function fingerprint(data) {
  const leaves = [];
  for (let i = 0; i < data.length; i += BLOCK) leaves.push(createHash("sha256").update(data.subarray(i, i + BLOCK)).digest());
  const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(data.length));
  return createHash("sha256").update("tgdrive-fp-v1\n").update(size).update(Buffer.concat(leaves)).digest("hex");
}
const md5 = data => createHash("md5").update(data).digest("hex");

export class MockCloud {
  objects = new Map(); trash = []; journal = []; uploads = new Map(); bucket = 1; offline = false; calls = [];
  /** 按规则没有保留的旧版本：10 分钟内同一个文件只留一份。 */ skipped = [];
  hideFingerprints = false; before = null; page = 3; partSize = 64; loseReply = null;
  #serial = 0;
  /** 打开后提供事件流，模拟新服务器。 */ events = false; streams = new Set();

  /** 网页等其他入口直接覆盖：旧内容由那次操作替换，不由同步负责保留。 */
  overwrite(key, data) { const old = this.objects.get(key); if (old?.data) this.skipped.push(old.data.toString()); return this.put(key, data); }
  put(key, data, { fp = true } = {}) {
    this.objects.set(key, { data: Buffer.from(data), etag: md5(Buffer.concat([Buffer.from(data), Buffer.from(String(++this.#serial))])), at: Date.now() / 1000, fp });
    this.log(key); return this.objects.get(key);
  }
  folder(key) { this.objects.set(key, { dir: true }); this.log(key); }
  remove(key, { trash = true } = {}) {
    for (const [name, value] of [...this.objects]) if (name === key || (key.endsWith("/") && name.startsWith(key))) {
      if (trash && !value.dir) this.trash.push({ path: name, data: value.data }); this.objects.delete(name); this.log(name);
    }
  }
  tell(type) { for (const stream of this.streams) { try { stream.enqueue(Buffer.from(`data: {"type": "${type}"}\n\n`)); } catch { this.streams.delete(stream); } } }
  hangup() { for (const stream of this.streams) { try { stream.error(new Error("断开")); } catch { /* 已经关闭 */ } } this.streams.clear(); }
  log(key) { this.tell("change"); this.journal.push({ key, nonce: randomBytes(8).toString("hex") }); }
  cursor() { return this.journal.length ? `${this.journal.length}.${this.journal.at(-1).nonce}` : "0"; }
  tree(root) { return Object.fromEntries([...this.objects].filter(([key]) => key.startsWith(root) && key !== root).map(([key, value]) => [key.slice(root.length), value.dir ? null : value.data.toString()]).sort()); }
  contents() { return [...this.objects.values(), ...this.trash].filter(item => item.data).map(item => item.data.toString()); }

  #entry(key) { const value = this.objects.get(key); return value.dir ? { key } : { key, size: value.data.length, etag: value.etag, modified: value.at, fingerprint: value.data.length && value.fp && !this.hideFingerprints ? fingerprint(value.data) : null }; }
  #save(key, data, guard) {
    const old = this.objects.get(key);
    if (guard.if_absent && old) return this.#error(409, "version_conflict");
    if (guard.if_match) {
      if (old?.etag !== guard.if_match) return this.#error(409, "version_conflict");
      if (guard.keep_version !== "always" && this.trash.some(item => item.version && item.path === key)) this.skipped.push(old.data.toString());
      else this.trash.push({ path: key, data: old.data, version: true });
    }
    const saved = this.put(key, data);
    return this.#json({ key, etag: saved.etag, modified_at: saved.at });
  }
  #json(value, status = 200) { return new Response(value === null ? null : JSON.stringify(value), { status, headers: { "content-type": "application/json" } }); }
  #error(status, code) { return this.#json({ error: { code, message: code } }, status); }

  upstream = async (route, init = {}) => {
    if (this.offline) throw new TypeError("fetch failed");
    const url = new URL(route, "http://x"), method = init.method ?? "GET", headers = new Headers(init.headers);
    const data = init.body === undefined || init.body === null ? Buffer.alloc(0) : Buffer.from(await new Response(init.body).arrayBuffer());
    this.calls.push(`${method} ${url.pathname.replace(API, "")}`);
    const at = url.pathname.replace(API, "");
    if (this.before) { const early = await this.before(at, method, data); if (early) return early; }
    const response = this.#handle(url, method, headers, data);
    if (this.loseReply?.(at)) throw new TypeError("socket closed");
    return response;
  };

  #handle(url, method, headers, data) {
    if (url.pathname === "/api/auth/v1/me") return this.#json({ csrf_token: "c" });
    const route = url.pathname.replace(API, ""), body = () => JSON.parse(data.toString());
    if (method !== "GET" && headers.get("x-csrf-token") !== "c") return this.#error(403, "forbidden");
    if (route === "/sync/events" && this.events) {
      let own; return new Response(new ReadableStream({ start: stream => { own = stream; this.streams.add(stream); this.tell("ready"); }, cancel: () => { this.streams.delete(own); } }), { status: 200 });
    }
    if (route === "/sync/list") {
      const { root, cursor } = body(), keys = [...this.objects.keys()].filter(key => key.startsWith(root) && (!cursor || key > cursor)).sort();
      const rows = keys.slice(0, this.page);
      return this.#json({ bucket: this.bucket, entries: rows.map(key => this.#entry(key)), cursor: keys.length > this.page ? rows.at(-1) : null, ...(cursor ? {} : { journal: this.cursor() }) });
    }
    if (route === "/sync/changes") {
      const { root, journal } = body(), seq = Number(journal.split(".")[0]);
      if (seq > this.journal.length || (seq && this.journal[seq - 1].nonce !== journal.split(".")[1])) return this.#json({ bucket: this.bucket, reset: true, rewound: true });
      if (seq && this.journal[seq - 1].trimmed) return this.#json({ bucket: this.bucket, reset: true, rewound: false });
      const rows = this.journal.slice(seq, seq + this.page), keys = [...new Set(rows.map(row => row.key))].filter(key => key.startsWith(root));
      const last = seq + rows.length;
      return this.#json({ bucket: this.bucket, journal: last ? `${last}.${this.journal[last - 1].nonce}` : "0", more: last < this.journal.length,
        entries: keys.filter(key => this.objects.has(key)).map(key => this.#entry(key)), gone: keys.filter(key => !this.objects.has(key)) });
    }
    if (route === "/sync/trash") {
      const { items, folder } = body();
      const inside = folder === undefined ? [] : [...this.objects.keys()].filter(key => key.startsWith(folder));
      if (folder !== undefined && !inside.length) return this.#json({ folder: "gone", results: items.map(item => ({ path: item.path, status: "gone" })) });
      const expected = new Map(items.map(item => [item.path, item.etag]));
      if (folder !== undefined && inside.every(key => this.objects.get(key).dir || expected.get(key) === this.objects.get(key).etag)) {
        const results = items.map(item => ({ path: item.path, status: this.objects.has(item.path) ? "trashed" : "gone" }));
        this.remove(folder); return this.#json({ folder: "trashed", results });
      }
      return this.#json({ ...(folder === undefined ? {} : { folder: "kept" }), results: items.map(item => {
        const value = this.objects.get(item.path);
        if (!value) return { path: item.path, status: "gone" };
        if (value.etag !== item.etag) return { path: item.path, status: "conflict" };
        this.remove(item.path); return { path: item.path, status: "trashed" };
      }) });
    }
    if (route === "/folders") { this.folder(body().path + "/"); return this.#json({}, 201); }
    if (route === "/move-checked") {
      return this.#json({ results: body().items.map(({ from, to, etag }) => {
        const value = this.objects.get(from);
        if (!value || value.etag !== etag) return { from, error: "源文件已变化，未移动" };
        if (this.objects.has(to)) return { from, moved: 0, skipped: 1 };
        this.objects.delete(from); this.objects.set(to, value); this.log(from); this.log(to);
        return { from, moved: 1, skipped: 0 };
      }) });
    }
    if (route === "/files" && method === "PUT") return this.#save(url.searchParams.get("path"), data, { if_match: headers.get("if-match")?.replace(/"/g, ""), if_absent: headers.get("if-none-match") === "*", keep_version: headers.get("x-keep-version") });
    if (route === "/files/instant/probe") return this.#json({ candidates: [...this.objects.values()].some(item => item.data?.length === body().size) });
    if (route === "/files/instant") {
      const value = body(), source = [...this.objects.values()].find(item => item.data && fingerprint(item.data) === value.fingerprint);
      if (!source) return this.#json({ hit: false });
      const saved = this.#save(value.path, source.data, value);
      return saved.ok ? this.#json({ hit: true, etag: this.objects.get(value.path).etag, modified_at: this.objects.get(value.path).at }) : saved;
    }
    if (route === "/uploads") { const id = `u${++this.#serial}`; this.uploads.set(id, { path: body().path, parts: new Map() }); return this.#json({ upload_id: id, part_size: this.partSize }, 201); }
    const match = /^\/uploads\/(\w+)(?:\/(parts)\/(\d+)|\/(complete))?$/.exec(route);
    if (match) {
      const upload = this.uploads.get(match[1]);
      if (!upload) return this.#error(404, "not_found");
      if (match[2]) { upload.parts.set(Number(match[3]), data); return this.#json({ etag: md5(data) }); }
      if (match[4]) { const saved = this.#save(upload.path, Buffer.concat([...upload.parts].sort((a, b) => a[0] - b[0]).map(item => item[1])), body()); if (saved.ok) this.uploads.delete(match[1]); return saved; }
      if (method === "DELETE") { this.uploads.delete(match[1]); return this.#json(null, 204); }
      return this.#json({ path: upload.path, completed: false, parts: [...upload.parts].map(([part_no, part]) => ({ part_no, size: part.length, etag: md5(part) })) });
    }
    if (route === "/content") {
      const value = this.objects.get(url.searchParams.get("path"));
      if (!value || value.dir) return this.#error(404, "not_found");
      const range = headers.get("if-range") === `"${value.etag}"` ? /bytes=(\d+)-/.exec(headers.get("range") ?? "") : null, start = range ? Number(range[1]) : 0;
      return new Response(value.data.subarray(start), { status: range ? 206 : 200, headers: { etag: `"${value.etag}"` } });
    }
    return this.#error(404, "not_found");
  }

  async serve() {
    const server = http.createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      try {
        const response = await this.upstream(req.url, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
        res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer()));
      } catch { res.destroy(); }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
  }
}
