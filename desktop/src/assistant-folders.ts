// 允许文件助手查看的本机文件夹（docs/desktop-client-design.md §7.12）。不依赖 Electron，选择窗口由外壳注入。
//
// 文件夹只能由用户在系统窗口里选择，助手与页面只拿到编号和名称，看不到完整路径。
// 只提供文件名、大小和修改时间；内容只有上传到 Tessera 之后才能读取。这里没有任何写入、移动或删除本机文件的功能。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_RULES } from "./sync/ignore.js";
import { directoryUnder } from "./local-paths.js";
import { replaceSync } from "./replace.js";

export type AssistantFolder = { id: string; path: string; added: number };
export type FolderFilter = {
  dir?: string; recursive?: boolean; query?: string; extensions?: string[]; min_size?: number; max_size?: number; after?: number; before?: number;
};
export type FolderFile = { path: string; size: number; modified: number };
export type FolderScan = { files: FolderFile[]; folders: string[]; total: number; bytes: number; incomplete: boolean };
type Sort = "name" | "size" | "modified";

const MAX_FOLDERS = 20, MAX_ENTRIES = 50_000, MAX_SECONDS = 15, MAX_DEPTH = 24;
/** 看起来是文件夹、其实是一个整体的包，不进入。 */
const BUNDLES = /\.(?:app|bundle|framework|photoslibrary|musiclibrary|tvlibrary|fcpbundle|imovielibrary|pkg|xcodeproj)$/i;
const IGNORED = new Set(DEFAULT_RULES.filter(rule => !rule.includes("*")));
const hidden = (name: string) => name.startsWith(".") || name.startsWith("~$") || IGNORED.has(name);
const inside = (parent: string, child: string) => { const rel = path.relative(parent, child); return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)); };

export class AssistantFolders {
  private items: AssistantFolder[] = [];
  constructor(private readonly options: { file: string; home: string; protectedPaths: () => string[] }) {
    try {
      const saved = JSON.parse(fs.readFileSync(options.file, "utf8")) as unknown;
      if (Array.isArray(saved)) this.items = saved.filter((item): item is AssistantFolder => typeof item?.id === "string" && /^[a-f0-9]{12}$/.test(item.id)
        && typeof item.path === "string" && path.isAbsolute(item.path)).slice(0, MAX_FOLDERS);
    } catch { /* 还没有授权过，或文件损坏：当作没有授权 */ }
  }

  /** full 只给设置窗口：用户自己的界面显示完整位置。交给助手的列表没有路径。 */
  list(full = false) {
    return this.items.map(item => ({ id: item.id, name: path.basename(item.path), available: Boolean(this.root(item)), ...(full ? { path: item.path } : {}) }));
  }

  /** target 必须来自系统选择窗口。 */
  add(target: string) {
    const real = fs.realpathSync(target);
    if (!fs.statSync(real).isDirectory()) throw new Error("请选择文件夹");
    const known = this.items.find(item => item.path === real);
    if (known) return { id: known.id, name: path.basename(real) };
    if (path.dirname(real) === real || inside(real, this.options.home)) throw new Error("范围太大，请选择其中的某个文件夹");
    if (this.options.protectedPaths().some(item => inside(item, real) || inside(real, item))) throw new Error("这个位置属于系统或应用数据，请选择其他文件夹");
    if (path.relative(this.options.home, real).split(path.sep).some(part => part !== ".." && part.startsWith("."))) throw new Error("不能选择隐藏文件夹");
    if (this.items.length >= MAX_FOLDERS) throw new Error(`最多允许 ${MAX_FOLDERS} 个文件夹，请先在设置里移除不用的`);
    const item = { id: randomBytes(6).toString("hex"), path: real, added: Date.now() };
    this.save([...this.items, item]);
    return { id: item.id, name: path.basename(real) };
  }

  remove(id: unknown) { this.save(this.items.filter(item => item.id !== id)); }

  async scan(id: unknown, filter: FolderFilter, options: { sort?: Sort; descending?: boolean; offset?: number; limit?: number } = {}, signal?: () => boolean): Promise<FolderScan> {
    const root = this.require(id), start = this.directory(root, filter.dir ?? "");
    const query = filter.query?.trim().toLocaleLowerCase(), extensions = filter.extensions?.length ? new Set(filter.extensions.map(item => item.toLowerCase())) : null;
    const found: FolderFile[] = [], folders: string[] = [], deadline = Date.now() + MAX_SECONDS * 1000;
    let seen = 0, incomplete = false;
    const queue: [string, number][] = [[start, 0]];
    for (let at = 0; at < queue.length && !incomplete; at++) {
      const [dir, depth] = queue[at];
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch (error) { if (dir === start) throw new Error("没能打开这个文件夹，可能已移走或没有访问权限"); incomplete ||= (error as NodeJS.ErrnoException).code !== "ENOENT"; continue; }
      if (signal && !signal()) throw new Error("登录状态已改变");
      for (const entry of entries) {
        if (++seen > MAX_ENTRIES || Date.now() > deadline) { incomplete = true; break; }
        if (hidden(entry.name) || entry.isSymbolicLink()) continue;
        const file = path.join(dir, entry.name), relative = path.relative(root, file).split(path.sep).join("/");
        if (entry.isDirectory()) {
          if (BUNDLES.test(entry.name)) continue;
          if (dir === start && folders.length < 200) folders.push(relative + "/");
          if (filter.recursive && depth < MAX_DEPTH) queue.push([file, depth + 1]);
          continue;
        }
        if (!entry.isFile() || query && !relative.toLocaleLowerCase().includes(query)
          || extensions && !extensions.has(path.extname(entry.name).slice(1).toLowerCase())) continue;
        const stat = await fs.promises.lstat(file).catch(() => null);
        if (!stat?.isFile()) continue;
        const modified = Math.floor(stat.mtimeMs / 1000);
        if (stat.size < (filter.min_size ?? 0) || stat.size > (filter.max_size ?? Infinity) || modified < (filter.after ?? 0) || modified >= (filter.before ?? Infinity)) continue;
        found.push({ path: relative, size: stat.size, modified });
      }
    }
    const sort = options.sort ?? "name", sign = options.descending ? -1 : 1;
    found.sort((a, b) => sign * (sort === "name" ? 0 : a[sort] - b[sort]) || a.path.localeCompare(b.path, "zh-CN", { numeric: true }) * (sort === "name" ? sign : 1));
    const offset = options.offset ?? 0;
    return { files: found.slice(offset, offset + (options.limit ?? 200)), folders: folders.sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true })),
      total: found.length, bytes: found.reduce((sum, item) => sum + item.size, 0), incomplete };
  }

  /** 上传前逐个核对：仍在授权的文件夹里、不经过符号链接、是普通文件。返回的本机路径只在主进程里使用。 */
  resolve(id: unknown, files: unknown) {
    const root = this.require(id);
    if (!Array.isArray(files) || !files.length || files.length > 1000) throw new Error("文件列表不正确");
    return files.map(value => {
      const parts = this.parts(value);
      if (!parts.length) throw new Error("请指定文件");
      const local = path.join(root, ...parts);
      directoryUnder(root, path.dirname(local));
      const stat = fs.lstatSync(local, { throwIfNoEntry: false });
      if (!stat) throw new Error(`找不到「${parts.at(-1)}」，请重新查看文件夹`);
      if (!stat.isFile()) throw new Error(`「${parts.at(-1)}」不是可以上传的文件`);
      return { local, path: parts.join("/"), size: stat.size, modified: Math.floor(stat.mtimeMs / 1000) };
    });
  }

  private parts(value: unknown) {
    if (typeof value !== "string" || value.length > 4096 || /[\\\0]/.test(value)) throw new Error("文件路径不正确");
    const parts = value.replace(/\/$/, "").split("/").filter((part, index, all) => part || all.length > 1 && index > 0);
    if (parts.some(part => !part || part === "." || part === ".." || hidden(part) || process.platform === "win32" && part.includes(":"))) throw new Error("文件路径不正确");
    return parts;
  }
  private directory(root: string, value: string) {
    const dir = path.join(root, ...this.parts(value));
    directoryUnder(root, dir);
    return dir;
  }
  private root(item: AssistantFolder) {
    try { return fs.realpathSync(item.path) === item.path && fs.statSync(item.path).isDirectory() ? item.path : null; } catch { return null; }
  }
  private require(id: unknown) {
    const item = this.items.find(entry => entry.id === id);
    if (!item) throw new Error("用户没有允许查看这个文件夹");
    const root = this.root(item);
    if (!root) throw new Error("这个文件夹现在打不开，可能已移走、改名或磁盘没有连接");
    return root;
  }
  private save(items: AssistantFolder[]) {
    this.items = items;
    const temporary = this.options.file + ".tmp";
    fs.mkdirSync(path.dirname(this.options.file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(items), { mode: 0o600 });
    replaceSync(temporary, this.options.file);
  }
}
