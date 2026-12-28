import fs from "node:fs";
import path from "node:path";
import { isIP } from "node:net";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { normalPath } from "../assistant-access.js";
import { checkFile, directoryUnder, openExisting } from "../local-paths.js";
import { TorrentNetwork, type TorrentRoute } from "./torrent-network.js";
import type { Torrent, TorrentClient } from "./torrent-engine.cjs";
import { replace, replaceSync } from "../replace.js";

type Engine = { default: typeof TorrentClient };

export type MagnetFile = { index: number; path: string; size: number; type: string };
export type MagnetSource = { magnet: string; file: MagnetFile; proxyRequired: boolean; infoHash?: string };
/** 解析过程（界面显示）：Tracker 成败、已连接节点数。 */
export type MagnetProgress = { stage: "trackers" | "peers" | "metadata"; trackers: { total: number; ok: number; failed: number }; peers: number; via: string };
type Vault = { seal: (text: string) => string; open: (text: string) => string };
type Take = (bytes: number) => Promise<void>;
/** 一个下载任务交给磁力管理器的回调：progress 是新下载的字节，base 是已校验部分的字节，detail 是状态说明。 */
export type MagnetJob = {
  output: string; signal: AbortSignal; take?: Take;
  progress: (bytes: number) => void; base: (bytes: number) => void; detail: (text: string | null) => void;
};

const MINUTE = 60_000;
const IDLE_LIMIT = 2 * MINUTE;
const PARSE_LIMIT = 2 * MINUTE;
const LINGER = 15_000;
const METADATA_LIMIT = 16 * 1024 * 1024;

export function cleanMagnet(input: string, direct: boolean) {
  const value = input.trim();
  if (value.length > 8192 || !/^magnet:\?/i.test(value) || /[\r\n]/.test(value)) throw new Error("请一次输入一条磁力链接");
  const params = new URL(value).searchParams;
  const hash = params.getAll("xt").find(x => /^urn:btih:(?:[\da-f]{40}|[a-z2-7]{32})$/i.test(x));
  if (!hash) throw new Error("这不是有效的磁力链接（缺少 urn:btih 资源标识）");
  // 不传递 xs、ws、as 等外部 URL 或任意键。代理模式禁用 UDP 和 WebRTC。
  const sources = new Set<string>();
  for (const raw of params.getAll("tr")) {
    try {
      const tracker = new URL(raw);
      if (!tracker.hostname || tracker.username || tracker.password) continue;
      if (["http:", "https:"].includes(tracker.protocol) || (direct && tracker.protocol === "udp:"))
        sources.add("tr=" + encodeURIComponent(tracker.href));
    } catch { /* 忽略无效 Tracker */ }
    if (sources.size >= 24) break;
  }
  for (const peer of params.getAll("x.pe")) {
    const match = /^(?:([\d.]+)|\[([\da-f:]+)\]):(\d{1,5})$/i.exec(peer);
    if (match && isIP(match[1] || match[2]) && +match[3] > 0 && +match[3] <= 65535) sources.add("x.pe=" + peer);
    if (sources.size >= 48) break;
  }
  if (!direct && !sources.size)
    throw new Error("这条磁力链接只能通过 DHT 或 UDP Tracker 查找节点，经代理时无法使用。可在「设置 → 网络代理」允许磁力直接连接");
  return ["magnet:?xt=urn:btih:" + hash.slice(9), ...sources].join("&");
}

/** 磁力链接的 infoHash（40 位小写十六进制）。 */
export function infoHashOf(magnet: string) {
  const xt = new URL(magnet).searchParams.getAll("xt").find(x => /^urn:btih:/i.test(x))?.slice(9) ?? "";
  if (/^[\da-f]{40}$/i.test(xt)) return xt.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(xt)) throw new Error("磁力链接无效");
  let bits = 0, value = 0, hex = "";
  for (const char of xt.toUpperCase()) {
    value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char);
    bits += 5;
    while (bits >= 8) { bits -= 8; hex += ((value >> bits) & 255).toString(16).padStart(2, "0"); }
  }
  return hex;
}

/** BEP 47 的填充文件只用于对齐分片，不展示也不下载。 */
export function isPadding(file: string) {
  return /^\.pad\//.test(file) || /(^|\/)_____padding_file_/.test(file);
}

function filesOf(torrent: Torrent): MagnetFile[] {
  if (!torrent.files.length || torrent.files.length > 5000 || torrent.pieces.length > 500000 ||
      !Number.isSafeInteger(torrent.length) || torrent.pieceLength > 32 * 1024 * 1024 || torrent.pieceLength < 1)
    throw new Error("这个种子的文件数量或分片规格不受支持");
  const files: MagnetFile[] = [];
  for (const [index, file] of torrent.files.entries()) {
    const key = file.path.replaceAll("\\", "/").normalize("NFC");
    if (isPadding(key)) continue;
    if (!normalPath(key) || !key || key.endsWith("/") || /[\u0000-\u001f]/.test(key) ||
        Buffer.byteLength(key) > 1024 || !Number.isSafeInteger(file.length) || file.length < 0) throw new Error("种子中的文件信息不正确");
    files.push({ index, path: key, size: file.length, type: file.type });
  }
  if (!files.length) throw new Error("种子中没有可下载的文件");
  return files;
}

// WebTorrent 只读写由主进程指定的分片编号。种子内的目录名不参与本机路径拼接。
// 恢复时 WebTorrent 会重新校验已有块的哈希，未完整写入的块自然重下。
function pieceStore(directory: string | undefined, pending: Set<Promise<void>>) {
  const present = new Set(directory ? fs.readdirSync(directory) : []);
  const check = (dir: string) => directoryUnder(path.dirname(path.dirname(dir)), dir);
  type Callback = (err: Error | null, data?: Uint8Array) => void;
  return class Pieces {
    constructor(readonly chunkLength: number) {}
    get(index: number, options: { offset?: number; length?: number }, cb: Callback) {
      if (!directory || !Number.isSafeInteger(index) || !present.has(String(index))) return queueMicrotask(() => cb(new Error("尚无分片")));
      const file = path.join(directory, String(index));
      void (async () => {
        check(directory);
        const handle = await openExisting(file, fs.constants.O_RDONLY);
        try {
          if ((await handle.stat()).size > this.chunkLength) throw new Error("分片大小异常");
          const data = await handle.readFile();
          const start = options?.offset ?? 0;
          return data.subarray(start, start + (options?.length ?? data.length));
        } finally { await handle.close(); }
      })().then(data => cb(null, data), cb);
    }
    put(index: number, data: Uint8Array, cb: Callback) {
      if (!directory || !Number.isSafeInteger(index)) return cb(new Error("无效的分片"));
      const file = path.join(directory, String(index));
      const write = (async () => {
        check(directory);
        const replace = present.has(String(index));
        const handle = replace ? await openExisting(file, fs.constants.O_WRONLY)
          : await fs.promises.open(file, "wx", 0o600);
        try {
          if (replace) await handle.truncate(0);
          await handle.writeFile(data);
        } finally { await handle.close(); }
        present.add(String(index));
      })().then(() => cb(null), cb);
      pending.add(write);
      void write.finally(() => pending.delete(write));
    }
    close(cb: Callback) { cb(null); }
  };
}

/** 磁力连接结束的原因。retry 为 true 时稍后自动重连（没有节点、长时间无数据）。 */
export class SwarmStopped extends Error {
  constructor(message: string, readonly retry: boolean, readonly proxy = false) { super(message); }
}

// 一个 infoHash 一个网络上下文：同一种子的多个文件任务共用连接与分片，跨文件边界的分片只下载一次。
// 取消、更换代理时立即断开，包括尚未完成的代理握手。
class Swarm {
  readonly network: TorrentNetwork;
  readonly torrent: Torrent;
  readonly stopped = new AbortController();
  readonly done: Promise<void>;
  refs = 0;
  reason: SwarmStopped | null = null;
  private readonly client: TorrentClient;
  private readonly pending = new Set<Promise<void>>();
  private readonly announce: string[];
  private readonly ok = new Set<string>();
  private readonly failed = new Set<string>();
  private peers = 0;
  private activity = Date.now();
  private watchdog?: NodeJS.Timeout;
  private linger?: NodeJS.Timeout;
  private finish!: () => void;

  constructor(engine: Engine, magnet: string, readonly route: TorrentRoute,
    directory: string | undefined, metadata: Buffer | null, take: Take | undefined, private readonly onProgress?: (value: MagnetProgress) => void) {
    this.done = new Promise(resolve => { this.finish = resolve; });
    const params = new URL(magnet).searchParams;
    this.announce = params.getAll("tr");
    const peersOnly = params.has("x.pe");
    this.network = new TorrentNetwork(route, (url, ok) => {
      (ok ? this.ok : this.failed).add(url);
      if (ok) this.failed.delete(url);
      this.report("trackers");
      // 代理模式下全部 Tracker 都失败、又没有指定节点时，不再空等。
      if (!route.direct && !peersOnly && !this.ok.size && this.failed.size >= this.announce.length && this.peers === 0)
        this.stop(this.explain(false));
    }, take);
    this.client = new engine.default({
      dht: route.direct, lsd: false, utp: false, natUpnp: false, natPmp: false, webSeeds: false,
      torrentPort: randomInt(49152, 65536), maxConns: 32, downloadLimit: -1, uploadLimit: -1, seedOutgoingConnections: false,
      // socksProxy 必须显式为 null：bittorrent-tracker 的 UDP Tracker 在有 proxyOpts 时会 JSON 克隆它，undefined 会抛出未捕获的异常。
      tracker: { wrtc: false, proxyOpts: { httpAgent: this.network.tracker, httpsAgent: this.network.tracker, socksProxy: null } },
    });
    this.client.connectPeer = this.network.connectPeer;
    this.client.on("error", (error: unknown) => this.stop(new SwarmStopped(error instanceof Error ? error.message : "磁力下载出错", false)));
    // 下载期间向已连接的节点少量回传，对方才会持续分配带宽；不接受入站连接，完成后不做种。
    const options = { deselect: true, store: pieceStore(directory, this.pending), storeCacheSlots: 0, uploads: 4 };
    this.torrent = this.client.add(metadata ?? magnet, options);
    // 在发现节点之前恢复经过筛选的列表，拒绝依赖附加的其他 Tracker。
    this.torrent.once("infoHash", () => { this.torrent.announce = [...this.announce]; });
    if (metadata) for (const peer of params.getAll("x.pe")) this.torrent.once("ready", () => (this.torrent as unknown as { addPeer(p: string): void }).addPeer(peer));
    this.torrent.on("error", (error: unknown) => this.stop(new SwarmStopped(error instanceof Error ? error.message : "磁力下载出错", false)));
    this.torrent.on("wire", () => { this.peers++; this.activity = Date.now(); this.report("peers"); });
    this.torrent.on("download", () => { this.activity = Date.now(); });
    this.torrent.on("verified", () => { this.activity = Date.now(); });
    this.torrent.once("metadata", () => this.report("metadata"));
  }

  /** 没有新数据持续一段时间后断开，由任务稍后重连（重新向 Tracker 查找节点）。 */
  watch(limit: number) {
    clearInterval(this.watchdog);
    this.activity = Date.now();
    this.watchdog = setInterval(() => { if (Date.now() - this.activity > limit) this.stop(this.explain(true)); }, 5000);
    this.watchdog.unref?.();
  }

  get connected() { return (this.torrent as unknown as { numPeers?: number }).numPeers ?? 0; }

  explain(retry: boolean) {
    const problem = this.network.problem;
    if (problem) return new SwarmStopped(problem, retry, true);
    const total = this.announce.length;
    if (!this.route.direct && total && !this.ok.size && this.failed.size >= total && !this.peers)
      return new SwarmStopped("无法通过代理访问这条链接的 Tracker，请确认代理可以访问外网，或换一条带其他 Tracker 的链接", retry, true);
    if (!this.peers) return new SwarmStopped(this.route.direct ? "没有找到可用的节点，资源可能暂时无人做种"
      : "没有找到可用的节点。经代理时只能通过 HTTP(S) Tracker 和指定节点查找", retry);
    if (!this.torrent.files.length) return new SwarmStopped(`已连接 ${this.peers} 个节点，但没有取得文件列表`, retry);
    return new SwarmStopped(this.connected ? "节点长时间没有发送数据" : "节点已全部断开", retry);
  }

  private reportTimer?: NodeJS.Timeout;
  private report(stage: MagnetProgress["stage"]) {
    if (!this.onProgress || this.reportTimer) return;
    this.reportTimer = setTimeout(() => {
      this.reportTimer = undefined;
      if (this.stopped.signal.aborted) return;
      this.onProgress?.({ stage: this.torrent.files.length ? "metadata" : this.peers ? "peers" : stage === "metadata" ? "metadata" : "trackers",
        trackers: { total: this.announce.length, ok: this.ok.size, failed: this.failed.size }, peers: this.connected, via: this.network.via });
    }, 250);
  }

  /** 等到可以读取文件（元数据就绪、已有分片校验完）。连接结束时以结束原因拒绝。 */
  ready(event: "metadata" | "ready", signal: AbortSignal) {
    return new Promise<Torrent>((resolve, reject) => {
      const fail = () => reject(signal.aborted ? new Error("已取消") : this.reason ?? new SwarmStopped("磁力连接已结束", true));
      if (signal.aborted || this.stopped.signal.aborted) { fail(); return; }
      const done = () => { cleanup(); resolve(this.torrent); };
      const stop = () => { cleanup(); fail(); };
      const cleanup = () => {
        this.torrent.removeListener(event, done);
        signal.removeEventListener("abort", stop);
        this.stopped.signal.removeEventListener("abort", stop);
      };
      if (event === "ready" ? (this.torrent as unknown as { ready: boolean }).ready : this.torrent.files.length) { resolve(this.torrent); return; }
      this.torrent.once(event, done);
      signal.addEventListener("abort", stop, { once: true });
      this.stopped.signal.addEventListener("abort", stop, { once: true });
    });
  }

  hold() { clearTimeout(this.linger); this.refs++; }
  release() {
    if (--this.refs > 0 || this.stopped.signal.aborted) return;
    // 同一种子的下一个文件通常紧接着开始，稍等片刻再断开，避免重新查找节点。
    this.linger = setTimeout(() => { if (this.refs === 0) this.stop(new SwarmStopped("磁力连接已结束", true)); }, LINGER);
    this.linger.unref?.();
  }

  stop(reason: SwarmStopped) {
    if (this.stopped.signal.aborted) return;
    this.reason = reason;
    clearInterval(this.watchdog);
    clearTimeout(this.linger);
    clearTimeout(this.reportTimer);
    this.stopped.abort(reason);
    this.network.close();
    if (!this.client.destroyed) this.client.destroy();
    // 已在写盘的分片完成后才算结束，下一次连接才能读到完整的分片目录。
    void Promise.allSettled([...this.pending]).then(() => this.finish());
  }
}

export class MagnetManager {
  private parsing?: { controller: AbortController; swarm?: Swarm };
  private ticket?: { id: string; magnet: string; infoHash: string; files: MagnetFile[]; until: number; proxyRequired: boolean; metadata: Buffer | null };
  private readonly swarms = new Map<string, Swarm>();

  /** root 下每个种子一个目录（名称是 infoHash 的摘要）：pieces/ 放分片，meta 放加密保存的种子元数据。 */
  /** 某个种子的连接结束后调用（下载队列据此清理不再需要的种子目录）。 */
  onIdle?: () => void;

  constructor(private readonly route: () => TorrentRoute | Promise<TorrentRoute>,
    private readonly options: { root?: string; vault?: Vault | null } = {}) {}

  cancelParse() {
    this.parsing?.controller.abort();
    this.parsing?.swarm?.stop(new SwarmStopped("已取消", false));
    this.parsing = undefined;
    this.ticket = undefined;
  }

  /** 更换代理前调用：断开全部连接。 */
  closeAll() {
    this.cancelParse();
    for (const swarm of this.swarms.values()) swarm.stop(new SwarmStopped("网络设置已更改", false));
  }

  async parse(input: string, onProgress?: (value: MagnetProgress) => void) {
    this.cancelParse();
    const controller = new AbortController();
    const state: { controller: AbortController; swarm?: Swarm } = { controller };
    this.parsing = state;
    try {
      const route = await this.route();
      controller.signal.throwIfAborted();
      const magnet = cleanMagnet(input, route.direct);
      const { default: engine } = await import("./torrent-engine.cjs");
      controller.signal.throwIfAborted();
      const swarm = state.swarm = new Swarm(engine, magnet, route, undefined, null, undefined, onProgress);
      const timer = setTimeout(() => swarm.stop(swarm.explain(false)), PARSE_LIMIT);
      try {
        const torrent = await swarm.ready("metadata", controller.signal);
        const files = filesOf(torrent);
        controller.signal.throwIfAborted();
        const metadata = Buffer.from((torrent as unknown as { torrentFile?: Uint8Array }).torrentFile ?? []);
        const id = randomBytes(18).toString("base64url");
        this.ticket = { id, magnet, infoHash: torrent.infoHash.toLowerCase(), files, until: Date.now() + 30 * MINUTE, proxyRequired: !route.direct,
          metadata: metadata.length && metadata.length <= METADATA_LIMIT ? metadata : null };
        return { id, name: torrent.name, infoHash: torrent.infoHash, files, size: files.reduce((sum, file) => sum + file.size, 0), via: swarm.network.via };
      } finally {
        clearTimeout(timer);
        swarm.stop(new SwarmStopped("解析完成", false));
      }
    } finally { if (this.parsing === state) this.parsing = undefined; }
  }

  selection(id: string, indexes: unknown[]): MagnetSource[] {
    const ticket = this.ticket;
    if (!ticket || ticket.id !== id || ticket.until <= Date.now()) throw new Error("解析结果已过期，请重新解析磁力链接");
    if (!indexes.length || indexes.length > 500 || new Set(indexes).size !== indexes.length) throw new Error("每次请选择 1–500 个不同文件");
    const byIndex = new Map(ticket.files.map(file => [file.index, file]));
    const sources = indexes.map(index => {
      const file = typeof index === "number" && Number.isInteger(index) ? byIndex.get(index) : undefined;
      if (!file) throw new Error("磁力文件编号无效");
      return { magnet: ticket.magnet, file, proxyRequired: ticket.proxyRequired, infoHash: ticket.infoHash };
    });
    // 保存种子元数据：继续和重试时不必再从节点获取文件列表。
    if (ticket.metadata && this.options.root && this.options.vault) {
      try {
        const dir = this.dir(ticket.infoHash, true);
        const file = path.join(dir, "meta");
        if (fs.lstatSync(file, { throwIfNoEntry: false })) checkFile(file);
        fs.writeFileSync(file + ".tmp", this.options.vault.seal(ticket.metadata.toString("base64")), { mode: 0o600 });
        replaceSync(file + ".tmp", file);
      } catch { /* 没有元数据时从节点获取 */ }
    }
    return sources;
  }

  private dir(infoHash: string, create = false) {
    if (!this.options.root) throw new Error("磁力下载目录不可用");
    const dir = path.join(this.options.root, createHash("sha256").update(infoHash).digest("hex").slice(0, 32));
    directoryUnder(path.dirname(this.options.root), dir, create);
    return dir;
  }

  private metadata(infoHash: string): Buffer | null {
    if (!this.options.vault) return null;
    try {
      const file = path.join(this.dir(infoHash), "meta");
      checkFile(file);
      const data = Buffer.from(this.options.vault.open(fs.readFileSync(file, "utf8")), "base64");
      // 元数据必须与链接里的 infoHash 一致；不一致说明文件被替换，改为从节点获取。
      const info = locateInfo(data);
      return info && createHash("sha1").update(info).digest("hex") === infoHash ? data : null;
    } catch { return null; }
  }

  private async acquire(infoHash: string, magnet: string, route: TorrentRoute, take?: Take) {
    for (;;) {
      const current = this.swarms.get(infoHash);
      // 更换代理时 closeAll 会断开全部连接，仍在运行的连接一定使用当前的网络设置。
      if (current && !current.stopped.signal.aborted && current.route.direct === route.direct) { current.hold(); return current; }
      if (current) {
        // 换了网络设置或连接已结束：等旧连接写完分片后再建立新的。
        current.stop(current.reason ?? new SwarmStopped("网络设置已更改", true));
        await current.done;
        if (this.swarms.get(infoHash) === current) this.swarms.delete(infoHash);
        continue;
      }
      const { default: engine } = await import("./torrent-engine.cjs");
      if (this.swarms.has(infoHash)) continue;
      const dir = this.dir(infoHash, true), pieces = path.join(dir, "pieces");
      directoryUnder(path.dirname(dir), pieces, true);
      const swarm = new Swarm(engine, magnet, route, pieces, this.metadata(infoHash), take);
      this.swarms.set(infoHash, swarm);
      void swarm.done.then(() => {
        if (this.swarms.get(infoHash) === swarm) this.swarms.delete(infoHash);
        this.onIdle?.();
      });
      swarm.hold();
      swarm.watch(IDLE_LIMIT);
      return swarm;
    }
  }

  /** 下载一个文件。没有节点或长时间无数据时自动重连（间隔逐步加长），代理本身的问题连续出现三次后才失败。 */
  async download(source: MagnetSource, job: MagnetJob) {
    const infoHash = source.infoHash ?? infoHashOf(source.magnet);
    let failures = 0, backoff = 15_000;
    for (;;) {
      job.signal.throwIfAborted();
      const route = await this.route();
      if (source.proxyRequired && route.direct) throw new Error("这个任务是经代理添加的，不能改为直接连接。请恢复代理后继续，或删除后重新添加");
      const magnet = cleanMagnet(source.magnet, route.direct);
      job.detail("正在连接节点");
      const swarm = await this.acquire(infoHash, magnet, route, job.take);
      try {
        const torrent = await swarm.ready("ready", job.signal);
        await this.read(swarm, torrent, source, job);
        return;
      } catch (error) {
        if (job.signal.aborted) throw error;
        if (!(error instanceof SwarmStopped) || !error.retry) throw error;
        // 这一轮下载到了新数据：重新计算失败次数和重连间隔。
        if ((error as { fresh?: boolean }).fresh) { failures = 0; backoff = 15_000; }
        if (error.proxy && ++failures >= 3) throw new Error(error.message);
        job.detail(`${error.message}，${Math.round(backoff / 1000)} 秒后重新连接`);
        await sleep(backoff, job.signal);
        backoff = Math.min(backoff * 2, 5 * MINUTE);
      } finally {
        swarm.release();
      }
    }
  }

  private async read(swarm: Swarm, torrent: Torrent, source: MagnetSource, job: MagnetJob) {
    const selected = torrent.files[source.file.index];
    if (!selected || selected.path.replaceAll("\\", "/").normalize("NFC") !== source.file.path || selected.length !== source.file.size)
      throw new Error("磁力文件信息已改变，请重新添加");
    const length = torrent.pieceLength, start = selected.offset, end = selected.offset + selected.length;
    const bitfield = (torrent as unknown as { bitfield: { get(index: number): boolean } }).bitfield;
    // 已校验的分片计入进度但不计入速度。
    const had = new Set<number>();
    let base = 0;
    if (end > start) for (let piece = Math.floor(start / length); piece <= Math.floor((end - 1) / length); piece++) {
      if (!bitfield.get(piece)) continue;
      had.add(piece);
      base += Math.min(end, (piece + 1) * length) - Math.max(start, piece * length);
    }
    job.base(base);
    job.detail(base >= selected.length ? null : swarm.connected ? null : "正在等待节点");
    const tmp = job.output + ".part";
    if (fs.lstatSync(tmp, { throwIfNoEntry: false })) { checkFile(tmp); await fs.promises.unlink(tmp); }
    const handle = await fs.promises.open(tmp, "wx", 0o600);
    const iterator = (selected as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]() as AsyncIterator<Uint8Array> & { destroy?: () => void };
    // WebTorrent 的文件迭代器在客户端销毁后不会返回，等待时同时监听取消与连接结束。
    const stopped = AbortSignal.any([job.signal, swarm.stopped.signal]);
    const halt = new Promise<never>((_, reject) => {
      const fail = () => reject(job.signal.aborted ? new Error("已取消") : swarm.reason ?? new SwarmStopped("磁力连接已结束", true));
      if (stopped.aborted) fail(); else stopped.addEventListener("abort", fail, { once: true });
    });
    halt.catch(() => undefined);
    let position = 0, fresh = false;
    try {
      for (;;) {
        const next = await Promise.race([iterator.next(), halt]);
        if (next.done) break;
        const chunk = next.value;
        if (position + chunk.byteLength > selected.length) throw new Error("磁力文件长度异常");
        let added = 0, at = start + position, left = chunk.byteLength;
        while (left > 0) {
          const piece = Math.floor(at / length), take = Math.min(left, (piece + 1) * length - at);
          if (!had.has(piece)) added += take;
          at += take; left -= take;
        }
        await handle.write(chunk);
        position += chunk.byteLength;
        if (added) { fresh = true; job.detail(null); job.progress(added); }
      }
      if (position !== selected.length) throw new Error("磁力文件不完整");
      await handle.close();
      stopped.throwIfAborted();
      await replace(tmp, job.output);
      return fresh;
    } catch (error) {
      void iterator.return?.().catch(() => undefined);
      await handle.close().catch(() => undefined);
      if (error instanceof SwarmStopped && fresh) throw Object.assign(error, { fresh: true });
      throw error;
    }
  }

  /** 删除不再需要的种子目录（分片与元数据）。keep 是仍有未完成任务的 infoHash。 */
  async gc(keep: Iterable<string>) {
    const root = this.options.root;
    if (!root) return;
    const wanted = new Set<string>();
    for (const hash of [...keep, ...this.swarms.keys(), ...(this.ticket ? [this.ticket.infoHash] : [])])
      wanted.add(path.basename(this.dir(hash)));
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[\da-f]{32}$/.test(entry.name) || wanted.has(entry.name)) continue;
      const dir = path.join(root, entry.name);
      try { directoryUnder(path.dirname(root), dir); await fs.promises.rm(dir, { recursive: true, force: true }); } catch { /* 下次再清理 */ }
    }
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(new Error("已取消")); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
}

/** 在 .torrent 的 bencode 里找到 info 字典的原始字节（用来核对 infoHash）。 */
function locateInfo(data: Buffer): Buffer | null {
  let at = 0;
  const skip = (): void => {
    const c = data[at];
    if (c === 0x69) { const end = data.indexOf(0x65, at); if (end < 0) throw 0; at = end + 1; }
    else if (c === 0x6c || c === 0x64) { at++; while (data[at] !== 0x65) { if (at >= data.length) throw 0; skip(); } at++; }
    else if (c >= 0x30 && c <= 0x39) {
      const colon = data.indexOf(0x3a, at); if (colon < 0) throw 0;
      at = colon + 1 + Number(data.subarray(at, colon).toString()); if (at > data.length) throw 0;
    } else throw 0;
  };
  try {
    if (data[at] !== 0x64) return null;
    at++;
    while (data[at] !== 0x65) {
      const colon = data.indexOf(0x3a, at); if (colon < 0) return null;
      const size = Number(data.subarray(at, colon).toString());
      const key = data.subarray(colon + 1, colon + 1 + size).toString();
      at = colon + 1 + size;
      const begin = at;
      skip();
      if (key === "info") return data.subarray(begin, at);
    }
  } catch { /* 格式不正确 */ }
  return null;
}
