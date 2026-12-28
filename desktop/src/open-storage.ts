// 外部应用编辑的工作副本。草稿密钥独立于退出登录即清除的缓存密钥，仅在系统保护的账号索引中保存。
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BLOCK_SIZE, TAG_SIZE, openBlock, sealBlock } from "./engine/crypto.js";
import { checkFile, directoryUnder, fileIdentity, openExisting } from "./local-paths.js";
import { safeName } from "./transfer/downloads.js";
import { normalPath } from "./assistant-access.js";
import type { OpenRecord } from "./open.js";
import { replaceSync } from "./replace.js";

export type Protection = { seal(text: string): Buffer; open(data: Buffer): string };
type Draft = { key: string; id: string; bytes: number; stamp: string };
export type WorkingCopy = OpenRecord & { stamp?: string; draft?: Draft };
const ID = /^[A-Za-z0-9_-]{12}$/;
const MAGIC = Buffer.from("TesseraOpen1\n");
const randomId = () => randomBytes(9).toString("base64url");
const exists = (file: string) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));

function stamp(stat: fs.BigIntStats) {
  return [fileIdentity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function unlink(file: string) {
  if (!exists(file)) return;
  checkFile(file);
  fs.unlinkSync(file);
}

// 原子替换。新索引持久化以前，旧索引、旧草稿与工作文件都仍可恢复。
export function atomicWrite(file: string, value: Buffer, committed?: () => void) {
  if (exists(file)) checkFile(file);
  const tmp = file + "." + randomId() + ".tmp";
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    replaceSync(tmp, file);
  }
  catch (error) { unlink(tmp); throw error; }
  committed?.();
  if (process.platform !== "win32") {
    const dir = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}

async function readExact(file: fs.promises.FileHandle, size: number) {
  const data = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(data, offset, size - offset, null);
    if (!bytesRead) throw new Error("文件不完整");
    offset += bytesRead;
  }
  return data;
}

export class OpenStorage {
  readonly records: WorkingCopy[];
  readonly root: string;
  private readonly owner: string;
  constructor(root: string, private readonly state: string, private readonly protection: Protection) {
    this.owner = path.basename(path.dirname(state));
    if (!exists(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory()) throw new Error("临时目录不安全");
    this.root = fs.realpathSync.native(root);
    if (!exists(state)) { this.records = []; return; }
    checkFile(state);
    const raw = fs.readFileSync(state);
    const encrypted = raw.subarray(0, MAGIC.length).equals(MAGIC);
    const parsed = encrypted ? this.unwrap(raw.subarray(MAGIC.length)) : JSON.parse(raw.toString("utf8"));
    if (!Array.isArray(parsed)) throw new Error("临时文件索引损坏");
    const ids = new Set<string>();
    for (const r of parsed as WorkingCopy[]) {
      if (!r || typeof r.id !== "string" || !ID.test(r.id) || ids.has(r.id) || !normalPath(r.path) || !r.path || r.path.endsWith("/")
        || typeof r.name !== "string" || safeName(r.name) !== r.name || typeof r.etag !== "string"
        || !["opening", "open", "modified", "uploading"].includes(r.status)
        || (r.status === "opening" && (r.file || r.draft))
        || (r.file !== null && r.file !== path.join(this.root, r.id, r.name))
        || (r.job !== null && (typeof r.job !== "string" || !ID.test(r.job)))
        || (r.draft && (!encrypted || typeof r.draft.id !== "string" || !ID.test(r.draft.id)
          || !Number.isSafeInteger(r.draft.bytes) || r.draft.bytes < 0 || Buffer.from(r.draft.key, "base64url").length !== 32)))
        throw new Error("无法确认临时文件记录");
      ids.add(r.id);
    }
    this.records = parsed;
  }

  private unwrap(data: Buffer): WorkingCopy[] {
    const value = JSON.parse(this.protection.open(data));
    if (value.owner !== this.owner || !Array.isArray(value.records)) throw new Error("草稿账号不匹配");
    return value.records;
  }

  save(committed?: () => void) {
    if (!this.records.length) { unlink(this.state); committed?.(); return; }
    const plain = JSON.stringify({ owner: this.owner, records: this.records });
    const data = this.protection.seal(plain);
    if (this.protection.open(data) !== plain) throw new Error("无法校验临时文件索引");
    atomicWrite(this.state, Buffer.concat([MAGIC, data]), committed);
  }

  private draftPath(draft: Draft) { return path.join(path.dirname(this.state), draft.id + ".edit"); }

  private dir(r: WorkingCopy) {
    if (fs.realpathSync.native(this.root) !== this.root) throw new Error("临时目录已改变");
    const dir = path.join(this.root, r.id);
    directoryUnder(this.root, dir);
    return dir;
  }

  inspect(r: WorkingCopy) {
    if (!r.file || r.file !== path.join(this.dir(r), r.name)) throw new Error("无法确认临时文件的位置");
    const stat = fs.lstatSync(r.file, { bigint: true });
    return { stamp: stamp(stat), identity: fileIdentity(stat), size: Number(stat.size), mtimeMs: Number(stat.mtimeNs) / 1e6 };
  }

  changed(r: WorkingCopy) {
    if (!r.file) return false;
    const now = this.inspect(r);
    return r.stamp ? now.stamp !== r.stamp : now.size !== r.size || fs.statSync(r.file).mtimeMs !== r.mtimeMs;
  }

  /** 每次保存生成全新密钥。长度由加密索引保护，顺序及空文件也要通过块认证。 */
  async *read(draft: Draft) {
    const file = await openExisting(this.draftPath(draft), fs.constants.O_RDONLY);
    const key = Buffer.from(draft.key, "base64url");
    try {
      const blocks = Math.max(1, Math.ceil(draft.bytes / BLOCK_SIZE));
      if ((await file.stat()).size !== draft.bytes + blocks * TAG_SIZE) throw new Error("修改草稿长度不正确");
      for (let i = 0; i < blocks; i++) {
        const length = Math.min(BLOCK_SIZE, draft.bytes - i * BLOCK_SIZE);
        const plain = openBlock(key, i, await readExact(file, length + TAG_SIZE));
        if (!plain) throw new Error("修改草稿校验失败");
        yield plain;
      }
    } finally { key.fill(0); await file.close(); }
  }

  async verify(draft: Draft) {
    for await (const _block of this.read(draft)) { /* 逐块回读认证，不保留完整明文。 */ }
  }

  /** 文件仍在写入或换成了新版本时，不用这次快照清理原件。 */
  async backup(r: WorkingCopy) {
    const before = this.inspect(r);
    if (r.draft?.stamp === before.stamp) {
      try { await this.verify(r.draft); return; }
      catch { /* 工作文件仍在，重新生成损坏的草稿。 */ }
    }
    const key = randomBytes(32);
    const next = { key: key.toString("base64url"), id: randomId(), stamp: before.stamp, bytes: before.size };
    const source = await openExisting(r.file!, fs.constants.O_RDONLY, before.identity);
    const target = this.draftPath(next);
    let created = false;
    try {
      const output = await fs.promises.open(target, "wx", 0o600);
      created = true;
      try {
        for (let i = 0; i < Math.max(1, Math.ceil(next.bytes / BLOCK_SIZE)); i++) {
          const data = await readExact(source, Math.min(BLOCK_SIZE, next.bytes - i * BLOCK_SIZE));
          await output.writeFile(sealBlock(key, i, data));
        }
        await output.sync();
      } finally { await output.close(); }
      await this.verify(next);
      if (this.inspect(r).stamp !== before.stamp) throw new Error("临时文件仍在修改");
    } catch (error) {
      if (created) unlink(target);
      throw error;
    } finally { key.fill(0); await source.close(); }
    const previous = r.draft;
    r.draft = next;
    r.status = "modified";
    let committed = false;
    try { this.save(() => { committed = true; }); } catch (error) {
      // rename 后目录同步也可能失败。索引若已切换，不能删除它指向的新草稿。
      if (!committed) { r.draft = previous; unlink(target); }
      throw error;
    }
    if (previous) unlink(this.draftPath(previous));
  }

  /** 仅用户主动打开、定位草稿时还原。校验未通过之前不把文件交给系统应用。 */
  async restore(r: WorkingCopy) {
    if (!r.draft || r.file) return;
    const dir = this.dir(r);
    directoryUnder(this.root, dir, true);
    const target = path.join(dir, r.name);
    const staging = path.join(dir, ".restore-" + r.draft.id);
    const file = await fs.promises.open(staging, "wx", 0o600);
    const identity = fileIdentity(await file.stat({ bigint: true }));
    try {
      try {
        for await (const block of this.read(r.draft)) await file.writeFile(block);
        await file.sync();
      } finally { await file.close(); }
      checkFile(staging, identity);
      if (exists(target)) throw new Error("已有同名工作文件，请先重新启动以恢复");
      replaceSync(staging, target);
      r.file = target;
      r.stamp = this.inspect(r).stamp;
      r.draft.stamp = r.stamp;
      this.save();
    } catch (error) {
      if (!r.file) { checkFile(staging, identity); fs.unlinkSync(staging); }
      throw error;
    }
  }

  dropDraft(r: WorkingCopy) {
    const old = r.draft;
    if (!old) return;
    delete r.draft;
    try { this.save(); } catch (error) { r.draft = old; throw error; }
    unlink(this.draftPath(old));
  }

  remove(r: WorkingCopy) {
    const index = this.records.indexOf(r);
    if (index < 0) return;
    const dir = this.dir(r);
    if (r.status === "opening") {
      // 尚未交给外部应用，下载可能在写出 .part 或发布成品时被中断。
      const name = path.join(dir, r.name);
      unlink(name + ".part");
      unlink(name);
    } else if (r.file) unlink(r.file);
    try { fs.rmdirSync(dir); } catch { /* 不递归删除第三方应用的文件 */ }
    this.records.splice(index, 1);
    if (r.draft) {
      // 先提交索引变更，不能让崩溃留下指向已删除草稿的记录。
      let committed = false;
      try { this.save(() => { committed = true; }); }
      catch (error) {
        if (!committed) { r.file = null; this.records.splice(index, 0, r); }
        throw error;
      }
      unlink(this.draftPath(r.draft));
    }
  }

  async clean() {
    let failures = 0;
    for (const r of [...this.records]) {
      try {
        const dir = this.dir(r);
        const name = path.join(dir, r.name);
        if (r.status === "opening") { this.remove(r); continue; }
        if (!r.file && r.draft) {
          r.status = "modified";
          unlink(path.join(dir, ".restore-" + r.draft.id));
          if (!exists(name)) continue;
          // 上次还原已完成但还没登记，或外部应用再次保存。保留原草稿，另行收存可能的新修改。
          checkFile(name);
          this.records.push({ ...r, id: randomId() });
          r.file = name;
          delete r.draft;
          this.save();
        }
        if (!r.file || !exists(r.file)) {
          if (r.draft) { r.file = null; r.status = "modified"; }
          else if (r.status === "open") this.remove(r);
          else throw new Error("未找到未上传的修改");
          continue;
        }
        if (r.status === "open" && !r.draft && !this.changed(r)) { this.remove(r); continue; }
        r.status = "modified";
        const old = r.draft;
        await this.backup(r);
        // 复用快照也要确认密钥和索引仍能持久化，再移除唯一明文。
        if (old === r.draft) this.save();
        if (!r.draft || this.inspect(r).stamp !== r.draft.stamp) throw new Error("临时文件仍在修改");
        fs.unlinkSync(r.file);
        r.file = null;
        try { fs.rmdirSync(dir); } catch { /* 只移除空目录 */ }
      } catch { failures++; }
    }
    if (this.records.length || exists(this.state)) this.save();
    if (failures) throw new Error("部分临时文件未能加密或清理");
  }
}

/** 无需登录即可处理上次崩溃留下的临时文件。只认预期目录中的账号索引。 */
export async function recoverOpenFiles(userData: string, protection: (accountDir: string) => Promise<Protection>) {
  const accounts = path.join(userData, "profiles", "default", "accounts");
  directoryUnder(userData, accounts);
  if (!exists(accounts)) return 0;
  let failures = 0;
  for (const owner of fs.readdirSync(accounts)) {
    if (!/^[a-f0-9]{64}$/.test(owner)) continue;
    try {
      const state = path.join(accounts, owner, "opens.json"), root = path.join(userData, "open", owner);
      directoryUnder(userData, path.dirname(state));
      directoryUnder(userData, root);
      if (!exists(state)) continue;
      const keys = await protection(path.dirname(state));
      await new OpenStorage(root, state, keys).clean();
    } catch { failures++; }
  }
  return failures;
}
