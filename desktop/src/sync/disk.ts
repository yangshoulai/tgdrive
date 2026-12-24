// 对本机同步目录的所有写入（docs/folder-sync-design.md §4）。先写临时文件再一次替换；动手前重新核对，被改过就放弃。
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fingerprintFile } from "../transfer/uploads.js";
import { JUNK, WORK } from "./ignore.js";
import { Blocked, Pause, Stale, parentOf, sameStamp, type LocalEntry, type Stamp } from "./types.js";

/** 超过这个大小、又不能克隆时直接读取原文件，提交前再核对一次。 */
const COPY_LIMIT = 64 * 1024 * 1024;
const BUSY = new Set(["EBUSY", "EPERM", "EACCES", "ETXTBSY"]);
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? "";
const stampOf = (stat: fs.Stats): Stamp => ({ size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs });

export type Snapshot = { file: string; verify: () => Promise<void>; release: () => Promise<void> };

type RootMark = { id: string; dev: string; ino: string };

export class Disk {
  readonly tmp: string;
  private readonly mark: string;
  /** 本机文件系统不区分大小写。 */ caseless = false;

  constructor(readonly root: string, private readonly id: string, private readonly trashItem: (file: string) => Promise<void>) {
    this.tmp = path.join(root, WORK, "tmp");
    this.mark = path.join(root, WORK, "id");
  }

  private async rootStat(): Promise<fs.Stats> {
    const stat = await fs.promises.lstat(this.root).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Pause("root", "同步文件夹已被替换，请重新选择这个文件夹");
    return stat;
  }

  private markOf(stat: fs.Stats): RootMark { return { id: this.id, dev: String(stat.dev), ino: String(stat.ino) }; }

  private parseMark(value: string | null): RootMark | null {
    if (value === null) return null;
    try {
      const parsed = JSON.parse(value) as Partial<RootMark>;
      if (parsed && typeof parsed.id === "string" && typeof parsed.dev === "string" && typeof parsed.ino === "string") return parsed as RootMark;
    } catch { /* 旧版本只保存了 id */ }
    const id = value.trim();
    return id ? { id, dev: "", ino: "" } : null;
  }

  private verifyMark(mark: RootMark | null, stat: fs.Stats): boolean {
    if (!mark || mark.id !== this.id) return false;
    return (!mark.dev && !mark.ino) || mark.dev === String(stat.dev) && mark.ino === String(stat.ino);
  }

  private async writeMark(stat: fs.Stats, exclusive = false) {
    const handle = await fs.promises.open(this.mark, exclusive ? "wx" : "w");
    try { await handle.writeFile(JSON.stringify(this.markOf(stat))); await handle.sync(); } finally { await handle.close(); }
  }

  /** 第一次同步：写入标记。之后标记不见了就说明目录不是原来那个。 */
  async create() {
    const stat = await this.rootStat();
    const existing = this.parseMark(await fs.promises.readFile(this.mark, "utf8").catch(() => null));
    if (existing) {
      if (!this.verifyMark(existing, stat)) throw new Pause("root", "这个位置已经是另一个同步文件夹");
      await fs.promises.mkdir(this.tmp, { recursive: true });
      if (!existing.dev && !existing.ino) await this.writeMark(stat);
    } else {
      await fs.promises.mkdir(this.tmp, { recursive: true });
      try { await this.writeMark(stat, true); }
      catch (error) {
        if (code(error) !== "EEXIST") throw this.explain(error);
        const raced = this.parseMark(await fs.promises.readFile(this.mark, "utf8").catch(() => null));
        if (!this.verifyMark(raced, stat)) throw new Pause("root", "这个位置已经是另一个同步文件夹");
      }
    }
    if (process.platform === "win32") execFile("attrib", ["+h", path.dirname(this.mark)], () => undefined);
  }
  /** 不再同步：只删除自己建的标记与临时文件，用户的文件都不动。编号不符时说明目录已换成别的，不删。 */
  async forget() {
    const stat = await fs.promises.lstat(this.root).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
    const mark = this.parseMark(await fs.promises.readFile(this.mark, "utf8").catch(() => null));
    if (!this.verifyMark(mark, stat)) return;
    await fs.promises.rm(this.mark, { force: true });
    const tmp = path.dirname(this.tmp);
    for (const name of await fs.promises.readdir(this.tmp).catch(() => [] as string[])) {
      if (/^(?:dl|snap|cmp|case)-/.test(name)) await fs.promises.rm(path.join(this.tmp, name), { recursive: true, force: true });
    }
    if (!(await fs.promises.readdir(this.tmp).catch(() => ["kept"])).length) await fs.promises.rm(this.tmp, { recursive: true, force: true });
    if (!(await fs.promises.readdir(tmp).catch(() => ["kept"])).length) await fs.promises.rm(tmp, { recursive: true, force: true });
  }
  /** 云端改了名：本机跟着改。目标已有文件时不覆盖。sameName 表示只改了大小写，磁盘上是同一个文件。 */
  async move(from: LocalEntry, key: string, sameName: boolean): Promise<LocalEntry> {
    await this.expect(from.real, from);
    await this.parent(key);
    const real = key.split("/").join(path.sep), source = this.at(from.real), target = this.at(real);
    try {
      if (sameName) await fs.promises.rename(source, target);
      else {
        let linked = true;
        try { await fs.promises.link(source, target); } catch (error) {
          if (code(error) === "EEXIST") throw new Stale();
          linked = false;
        }
        if (linked) {
          // 删不掉旧名称（文件正在使用）时撤回新名称，保持原样。
          try { await fs.promises.unlink(source); } catch (error) { await fs.promises.unlink(target); throw error; }
        } else { await this.expect(real, null); await fs.promises.rename(source, target); }
      }
    } catch (error) { throw error instanceof Stale ? error : code(error) === "ENOENT" ? new Stale() : this.explain(error); }
    return { ...stampOf(await fs.promises.lstat(target)), real };
  }
  /** 读取文本用于对比；不是文本或太大时为 null。 */
  async text(file: string, limit: number): Promise<string | null> {
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat?.isFile() || stat.size > limit) return null;
    const data = await fs.promises.readFile(file);
    if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
    if (data.includes(0)) return null;
    for (const encoding of ["utf-8", "gb18030"]) { try { return new TextDecoder(encoding, { fatal: true }).decode(data); } catch { /* 换一种编码 */ } }
    return null;
  }
  async rename(real: string, key: string) {
    if (!await this.gone(key)) throw new Stale();
    try { await fs.promises.rename(this.at(real), this.at(key)); } catch (error) { throw this.explain(error); }
  }
  async check() {
    const stat = await this.rootStat();
    const mark = this.parseMark(await fs.promises.readFile(this.mark, "utf8").catch(() => null));
    if (!mark) throw new Pause("root", "找不到这个文件夹，请检查磁盘是否已连接");
    if (!this.verifyMark(mark, stat)) throw new Pause("root", "这个位置已经是另一个同步文件夹");
    if (!mark.dev && !mark.ino) await this.writeMark(stat);
  }
  /** 清理上次留下的临时文件；没下完的保留 7 天，用来继续下载。 */
  async prepare() {
    await fs.promises.mkdir(this.tmp, { recursive: true });
    for (const name of await fs.promises.readdir(this.tmp)) {
      const file = path.join(this.tmp, name), stat = await fs.promises.stat(file).catch(() => null);
      if (!/^(?:dl|snap|cmp|case)-/.test(name)) continue;
      if (!stat || Date.now() - stat.mtimeMs > 7 * 86400_000) await fs.promises.rm(file, { force: true });
    }
    const probe = path.join(this.tmp, "case-" + randomBytes(4).toString("hex"));
    await fs.promises.writeFile(probe, "");
    this.caseless = await fs.promises.access(path.join(this.tmp, path.basename(probe).toUpperCase())).then(() => true, () => false);
    await fs.promises.rm(probe, { force: true });
  }

  at(real: string) { return path.join(this.root, real); }
  temp(prefix: string) { return path.join(this.tmp, `${prefix}-${randomBytes(6).toString("hex")}`); }
  async stamp(real: string): Promise<Stamp | null> {
    try { const stat = await fs.promises.lstat(this.at(real)); if (!stat.isFile()) throw new Stale(); return stampOf(stat); } catch (error) {
      if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return null;
      throw error;
    }
  }
  private async expect(real: string, stamp: Stamp | null) {
    const now = await this.stamp(real);
    if (stamp ? !now || !sameStamp(now, stamp) : now) throw new Stale();
  }

  /** 内容指纹；读取前后文件不能变化。 */
  async hash(entry: LocalEntry, signal?: AbortSignal): Promise<string> {
    await this.expect(entry.real, entry);
    let value: string;
    try { value = await fingerprintFile(this.at(entry.real), entry.size, undefined, signal); } catch (error) {
      if (code(error) === "ENOENT") throw new Stale();
      if (BUSY.has(code(error))) throw new Blocked("busy", "文件正在使用，关闭后会自动继续");
      throw error;
    }
    await this.expect(entry.real, entry);
    return value;
  }

  /** 固定一份内容用于上传或另存：能克隆就克隆，小文件复制，大文件直接读并在提交前核对。 */
  async snapshot(entry: LocalEntry): Promise<Snapshot> {
    const source = this.at(entry.real), file = this.temp("snap");
    const release = () => fs.promises.rm(file, { force: true });
    try {
      let copied = await fs.promises.copyFile(source, file, fs.constants.COPYFILE_FICLONE_FORCE).then(() => true, () => false);
      if (!copied && entry.size <= COPY_LIMIT) { await fs.promises.rm(file, { force: true }); await fs.promises.copyFile(source, file); copied = true; }
      await this.expect(entry.real, entry);
      if (copied) return { file, verify: async () => undefined, release };
      await release();
      return { file: source, verify: () => this.expect(entry.real, entry), release: async () => undefined };
    } catch (error) {
      await release();
      if (code(error) === "ENOENT") throw new Stale();
      throw this.explain(error);
    }
  }

  /** 逐级确认上层是真正的文件夹：不经过符号链接写到同步目录外面。 */
  async parent(key: string) {
    let at = this.root;
    for (const part of parentOf(key).split("/").filter(Boolean)) {
      at = path.join(at, part);
      const stat = await fs.promises.lstat(at).catch(error => { if (code(error) === "ENOENT") return null; throw error; });
      if (!stat) await fs.promises.mkdir(at).catch(error => { throw code(error) === "EEXIST" ? new Stale() : this.explain(error); });
      else if (!stat.isDirectory()) throw new Blocked("special", "上层位置被文件或符号链接占用");
    }
  }
  async mkdir(key: string) { await this.parent(key + "x"); }

  /** 把临时文件放到目标位置。expected 为 null 表示那里应当没有文件；否则必须还是核对过的那一份。返回写入后的状态。 */
  async place(file: string, key: string, expected: LocalEntry | null): Promise<LocalEntry> {
    await this.parent(key);
    const real = expected?.real ?? key.split("/").join(path.sep), target = this.at(real);
    const handle = await fs.promises.open(file, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    try {
      if (!expected) {
        // 硬链接在目标已存在时会失败，不会覆盖刚刚出现的文件；文件系统不支持时退回先查再改名。
        try { await fs.promises.link(file, target); await fs.promises.unlink(file); } catch (error) {
          if (code(error) === "EEXIST") throw new Stale();
          await this.expect(real, null);
          await fs.promises.rename(file, target);
        }
      } else {
        await fs.promises.chmod(file, (await fs.promises.stat(target)).mode & 0o777).catch(() => undefined);
        await this.expect(real, expected);
        await fs.promises.rename(file, target);
      }
    } catch (error) { throw error instanceof Stale ? error : code(error) === "ENOENT" ? new Stale() : this.explain(error); }
    const stat = await fs.promises.lstat(target);
    return { ...stampOf(stat), real };
  }

  /** 移到系统废纸篓；失败时保留原文件，不会直接删除。 */
  async trash(real: string, expected: Stamp | null) {
    if (expected) await this.expect(real, expected);
    try { await this.trashItem(this.at(real)); } catch (error) { throw this.explain(error, "没能移到废纸篓"); }
    if (await fs.promises.lstat(this.at(real)).catch(() => null)) throw new Blocked("failed", "没能移到废纸篓");
  }

  /** 文件夹里除了允许的内容还有没有别的东西。allow 返回 false 就停下。 */
  async contains(real: string, allow: (real: string, directory: boolean) => Promise<boolean>): Promise<boolean> {
    for (const entry of await fs.promises.readdir(this.at(real), { withFileTypes: true })) {
      if (entry.isFile() && JUNK.has(entry.name)) continue;
      const child = path.join(real, entry.name);
      if (!(entry.isDirectory() || entry.isFile()) || !await allow(child, entry.isDirectory())) return false;
      if (entry.isDirectory() && !await this.contains(child, allow)) return false;
    }
    return true;
  }

  /** 确实不在了：只有明确的「不存在」才算，权限不足、磁盘错误都不算。 */
  async gone(key: string): Promise<boolean> {
    try { await fs.promises.lstat(this.at(key.replace(/\/$/, ""))); return false; } catch (error) {
      if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return true;
      throw this.explain(error);
    }
  }

  async room(size: number) {
    const stat = await fs.promises.statfs(this.tmp).catch(() => null);
    if (stat && stat.bavail * stat.bsize < size + 200 * 1024 * 1024) throw new Pause("disk", "这台电脑的空间不足");
  }

  private explain(error: unknown, prefix = "没能写入"): Error {
    if (error instanceof Error && ["Stale", "Blocked", "Pause"].includes(error.name)) return error;
    if (["ENOSPC", "EDQUOT"].includes(code(error))) return new Pause("disk", "这台电脑的空间不足");
    if (code(error) === "EROFS") return new Pause("root", "这个磁盘是只读的");
    if (BUSY.has(code(error))) return new Blocked("busy", "文件正在使用或没有权限，稍后自动重试");
    return new Blocked("failed", `${prefix}：${code(error) || String(error)}`);
  }
}
