// 抓取脚本与桌面应用之间的一次性本机参数交接。
import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { downloadLink, HANDOFF_ID, HANDOFF_SECRET, type DownloadLink, type HandoffLink } from "./links.js";

const HOST = "127.0.0.1";
const PORT = 39769;
const TTL = 60_000;
const MAX_PENDING = 32;
const MAX_BODY = 256 * 1024;
const MAX_PAYLOAD = 128 * 1024;
const MAX_INPUT = 64 * 1024;
const MAX_COOKIES = 32 * 1024;
const TAG_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const READY = "/v1/download-handoff/ready";
const SEND = "/v1/download-handoff";
const hash = (value: string) => createHash("sha256").update(value, "ascii").digest("hex");

type Pending = { challenge: string; until: number; consumed: boolean };
type Options = {
  ready: () => boolean;
  deliver: (link: DownloadLink) => boolean;
  unavailable?: () => void;
  /** 测试可使用临时端口与可控时钟。 */
  port?: number;
  now?: () => number;
};

export class GrabberHandoff {
  private readonly pending = new Map<string, Pending>();
  private readonly port: number;
  private readonly now: () => number;
  private readonly server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => this.request(req, res));
  private starting = false;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: Options) {
    this.port = options.port ?? PORT;
    this.now = options.now ?? Date.now;
    this.server.maxConnections = 16;
    this.server.on("listening", () => { this.starting = false; });
    this.server.on("error", () => {
      this.starting = false;
      options.unavailable?.();
    });
    this.server.on("clientError", (_error, socket) => socket.destroy());
    this.server.setTimeout(5000, socket => socket.destroy());
  }

  get address() { return this.server.address(); }

  register({ id, challenge }: HandoffLink) {
    if (!HANDOFF_ID.test(id) || !HANDOFF_SECRET.test(challenge)) return;
    const now = this.now();
    this.expire(now);
    // 重复唤起不能替换挑战、延长期限或重新打开已消费的交接。
    if (this.pending.has(id) || this.pending.size >= MAX_PENDING) return;
    this.pending.set(id, { challenge, until: now + TTL, consumed: false });
    this.expiryTimer ??= setTimeout(() => this.expire(this.now()), TTL).unref();
    if (!this.server.listening && !this.starting) {
      this.starting = true;
      this.server.listen(this.port, HOST).unref();
    }
  }

  clear() {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.pending.clear();
  }

  private expire(now: number) {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    for (const [id, entry] of this.pending) if (entry.until <= now) this.pending.delete(id);
    const next = this.pending.values().next().value;
    if (next) this.expiryTimer = setTimeout(() => this.expire(this.now()), next.until - now).unref();
  }

  close() {
    this.clear();
    this.server.close();
    this.server.closeAllConnections();
  }

  private request(req: IncomingMessage, res: ServerResponse) {
    const address = this.server.address();
    const reply = (status: number, value?: object) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json", Connection: "close" });
      res.end(value ? JSON.stringify(value) : undefined);
    };
    if (!address || typeof address === "string" || req.headers.host !== `${HOST}:${address.port}`) return reply(400);
    if (req.url !== READY && req.url !== SEND) return reply(404);
    if (req.method !== "POST") return reply(405);
    if (req.headers["x-tessera-handoff"] !== "1" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) return reply(415);
    if (Number(req.headers["content-length"]) > MAX_BODY) return reply(413);

    const chunks: Buffer[] = [];
    let size = 0;
    req.on("error", () => { reply(400); });
    req.on("data", (chunk: Buffer) => {
      if (res.writableEnded) return;
      size += chunk.length;
      if (size > MAX_BODY) { chunks.length = 0; reply(413); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (res.writableEnded) return;
      try {
        const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return reply(400);
        const id = payload.id;
        if (typeof id !== "string" || !HANDOFF_ID.test(id)) return reply(400);
        const entry = this.pending.get(id);
        if (!entry || entry.consumed || entry.until <= this.now() || !this.options.ready()) return reply(404);
        if (req.url === READY) return reply(200, { ready: true, proof: hash("tessera-grabber-ready:" + entry.challenge) });

        const link = this.decode(payload.iv, payload.sealed, id, entry);
        if (!link) return reply(400);
        entry.consumed = true;
        entry.challenge = "";
        return reply(this.options.deliver(link) ? 204 : 409);
      } catch { return reply(400); }
    });
  }

  private decode(iv: unknown, sealed: unknown, id: string, entry: Pending) {
    if (typeof iv !== "string" || iv.length !== 16 || !BASE64URL.test(iv)
      || typeof sealed !== "string" || !BASE64URL.test(sealed)) return null;
    const encrypted = Buffer.from(sealed, "base64url");
    if (encrypted.length <= TAG_BYTES || encrypted.length > MAX_PAYLOAD + TAG_BYTES) return null;
    const decoder = createDecipheriv("aes-256-gcm", Buffer.from(entry.challenge, "base64url"), Buffer.from(iv, "base64url"));
    decoder.setAAD(Buffer.from(id, "ascii"));
    decoder.setAuthTag(encrypted.subarray(-TAG_BYTES));
    const plain = Buffer.concat([decoder.update(encrypted.subarray(0, -TAG_BYTES)), decoder.final()]);
    const params = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
    if (!params || typeof params !== "object" || Array.isArray(params)) return null;
    if (typeof params.secret !== "string" || !HANDOFF_SECRET.test(params.secret)
      || !timingSafeEqual(Buffer.from(id, "hex"), Buffer.from(hash(params.secret), "hex"))) return null;
    if (typeof params.input !== "string" || Buffer.byteLength(params.input) > MAX_INPUT
      || typeof params.server !== "string" || params.server.length > 4096
      || typeof params.private !== "boolean") return null;
    // 交接独立保存私密区内的相对目录。外部旧链接继续只可指向私密根目录。
    if (typeof params.path !== "string" || /\\|^[A-Za-z]:/.test(params.path)) return null;
    const link = downloadLink(params.server, params.input, params.path, false, MAX_INPUT);
    if (!link) return null;
    const cookies = params.cookies;
    if (cookies !== undefined && (typeof cookies !== "string" || Buffer.byteLength(cookies) > MAX_COOKIES
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(cookies))) return null;
    return { ...link, private: params.private as boolean, handoff: true as const, ...(cookies ? { cookies } : {}) };
  }
}
