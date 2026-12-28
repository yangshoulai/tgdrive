// 对本机同步目录的所有写入（docs/folder-sync-design.md §4）。先写临时文件再一次替换；动手前重新核对，被改过就放弃。
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fingerprintFile } from "../transfer/uploads.js";
import { JUNK, WORK } from "./ignore.js";
import { Blocked, Pause, Stale, parentOf, sameStamp, type LocalEntry, type Stamp } from "./types.js";
import { replace } from "../replace.js";

/** 超过这个大小、又不能克隆时直接读取原文件，提交前再核对一次。 */
const COPY_LIMIT = 64 * 1024 * 1024;
const BUSY = new Set(["EBUSY", "EPERM", "EACCES", "ETXTBSY"]);
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? "";
const stampOf = (stat: fs.Stats): Stamp => ({ size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs });

export type Snapshot = { file: string; verify: () => Promise<void>; release: () => Promise<void> };

/** ino：根目录的文件编号，用来发现目录被整个换掉。不记设备号：重启或重新接上磁盘后会变。pid：正在使用它的进程。 */
type RootMark = { id: string; ino: string; pid: number };
/** 这个进程里正在使用的根目录 → 同步编号。 */
const owners = new Map<string, string>();
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return code(error) === "EPERM"; } };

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
    if (!stat) throw new Pause("root", "找不到这个文件夹，请检查磁盘是否已连接");
    if (!stat.isDirectory()) throw new Pause("root", "这个位置已经不是文件夹，请恢复原来的文件夹，或移除后重新添加");
    return stat;
  }

  private async readMark(): Promise<RootMark | null> {
    const value = await fs.promises.readFile(this.mark, "utf8").catch(() => "");
    try {
      const parsed = JSON.parse(value) as Partial<RootMark>;
      if (typeof parsed?.id === "string") return { id: parsed.id, ino: String(parsed.ino ?? ""), pid: Number(parsed.pid) || 0 };
    } catch { /* 旧版本只保存了编号 */ }
    return value.trim() ? { id: value.trim(), ino: "", pid: 0 } : null;
  }
  /** 先写临时文件再替换：写到一半中断时标记不会变空。 */
  private async writeMark(stat: fs.Stats) {
    const mark: RootMark = { id: this.id, ino: String(stat.ino), pid: process.pid }, file = this.temp("mark");
    await fs.promises.writeFile(file, JSON.stringify(mark), { flush: true });
    await replace(file, this.mark);
    owners.set(this.root, this.id);
  }

  /** 第一次同步：写入标记。之后标记不见了就说明目录不是原来那个。 */
  async create() {
    const stat = await this.rootStat(), old = await this.readMark();
    // 正在被另一个同步使用时不接管；那边已经退出（重置应用、换了账号）时可以重新添加。
    if (old && old.id !== this.id && (old.pid === process.pid ? owners.get(this.root) === old.id : old.pid > 0 && running(old.pid))) throw new Pause("root", "这个文件夹正在被另一个 Tessera 同步，请先在那边移除");
    await fs.promises.mkdir(this.tmp, { recursive: true });
    await this.writeMark(stat);
    if (process.platform === "win32") execFile("attrib", ["+h", path.dirname(this.mark)], () => undefined);
  }
  /** 停止使用这个目录，别的同步可以接管。 */
  release() { if (owners.get(this.root) === this.id) owners.delete(this.root); }
  /** 不再同步：只删除自己建的标记与临时文件，用户的文件都不动。编号不符时说明目录已换成别的，不删。 */
  async forget() {
    if (!(await fs.promises.lstat(this.root).catch(() => null))?.isDirectory() || (await this.readMark())?.id !== this.id) return;
    await fs.promises.rm(this.mark, { force: true });
    const tmp = path.dirname(this.tmp);
    for (const name of await fs.promises.readdir(this.tmp).catch(() => [] as string[])) {
      if (/^(?:dl|snap|cmp|case|mark)-/.test(name)) await fs.promises.rm(path.join(this.tmp, name), { recursive: true, force: true });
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
  /** 确认还是原来的目录。编号相同、但目录被整个换掉（从备份恢复、复制回来）时调用 replaced，由它决定怎么继续。 */
  async check(replaced: () => void = () => { throw new Pause("root", "同步文件夹刚刚被替换，稍后重新核对"); }) {
    const stat = await this.rootStat(), mark = await this.readMark();
    if (!mark) throw new Pause("root", "找不到这个文件夹，请检查磁盘是否已连接");
    if (mark.id !== this.id) throw new Pause("root", "这个位置已经是另一个同步文件夹");
    if (mark.ino && mark.ino !== String(stat.ino)) replaced();
    else if (mark.ino && mark.pid === process.pid && owners.get(this.root) === this.id) return;
    await fs.promises.mkdir(this.tmp, { recursive: true });
    await this.writeMark(stat);
  }
  /** 清理上次留下的临时文件；没下完的保留 7 天，用来继续下载。 */
  async prepare() {
    await fs.promises.mkdir(this.tmp, { recursive: true });
    for (const name of await fs.promises.readdir(this.tmp)) {
      const file = path.join(this.tmp, name), stat = await fs.promises.stat(file).catch(() => null);
      if (!/^(?:dl|snap|cmp|case|mark)-/.test(name)) continue;
      if (!name.startsWith("dl-") || !stat || Date.now() - stat.mtimeMs > 7 * 86400_000) await fs.promises.rm(file, { force: true });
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

  /** 要在云端删除的这一项确实已经不在：同一位置换成了另一种（文件变文件夹，或反过来）也算。 */
  async vanished(key: string): Promise<boolean> {
    if (await this.gone(key)) return true;
    try { return (await fs.promises.lstat(this.at(key.replace(/\/$/, "")))).isDirectory() !== key.endsWith("/"); } catch (error) { throw code(error) === "ENOENT" ? new Stale() : this.explain(error); }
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
