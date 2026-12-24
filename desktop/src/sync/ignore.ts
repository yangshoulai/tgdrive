// 忽略规则（docs/folder-sync-design.md §8.1）。语法与 .gitignore 相同；目录被忽略时其中的内容全部忽略。
import { ancestors, isDir, parentOf } from "./types.js";

/** 同步自己的工作目录：标记与临时文件。任何规则都不能把它包含进来。 */
export const WORK = ".tessera-sync";

export const DEFAULT_RULES = [
  ".DS_Store", "Thumbs.db", "desktop.ini", "$RECYCLE.BIN",
  "~$*", "*.tmp", "*.crdownload", "*.part", "*.swp", ".~lock.*#",
  "*.dwl", "*.dwl2", "*.sv$", "*.ac$", "*.bak", "*.lck",
  ".git", "node_modules", "__pycache__", ".venv", "venv",
];
/** 系统自己生成的文件：删除只剩它们的文件夹时一起移走。 */
export const JUNK = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

type Rule = { test: RegExp; negate: boolean; dir: boolean };

function compile(line: string): Rule | null {
  let text = line.replace(/\r$/, "");
  if (!text.trim() || text.startsWith("#")) return null;
  text = text.replace(/(?<!\\)\s+$/, "");
  const negate = text.startsWith("!");
  if (negate) text = text.slice(1);
  text = text.replace(/^\\(?=[#!])/, "");
  const dir = text.endsWith("/");
  if (dir) text = text.slice(0, -1);
  if (!text) return null;
  const anchored = text.includes("/");
  text = text.replace(/^\//, "");
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "*") {
      if (text[i + 1] === "*") {
        const before = i === 0 || text[i - 1] === "/", after = text[i + 2];
        if (before && after === "/") { out += "(?:.*/)?"; i += 2; continue; }
        if (before && after === undefined) { out += ".*"; i++; continue; }
        while (text[i + 1] === "*") i++;
      }
      out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else if (ch === "[") {
      const end = text.indexOf("]", i + 2);
      if (end < 0) { out += "\\["; continue; }
      out += "[" + text.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]";
      i = end;
    } else if (ch === "\\" && i + 1 < text.length) out += text[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try { return { test: new RegExp(`^${anchored ? "" : "(?:.*/)?"}${out}$`), negate, dir }; } catch { return null; }
}

export class Ignore {
  private readonly base: Rule[];
  private readonly nested = new Map<string, Rule[]>();
  private readonly cache = new Map<string, boolean>();

  /** rules 为 null 时使用默认规则。 */
  constructor(rules: string[] | null = null) { this.base = (rules ?? DEFAULT_RULES).map(compile).filter(rule => rule !== null); }

  /** folder 里的 .gitignore（"" 为根目录）。 */
  add(folder: string, text: string) {
    this.nested.set(folder, text.split("\n").map(compile).filter(rule => rule !== null));
    this.cache.clear();
  }

  ignored(path: string): boolean {
    const known = this.cache.get(path);
    if (known !== undefined) return known;
    const parent = parentOf(path);
    const value = (parent !== "" && this.ignored(parent)) || this.match(path);
    if (isDir(path)) this.cache.set(path, value);
    return value;
  }

  private match(path: string): boolean {
    const dir = isDir(path), bare = dir ? path.slice(0, -1) : path;
    if (bare === WORK || bare.startsWith(WORK + "/")) return true;
    let out = false;
    const apply = (rules: Rule[], relative: string) => { for (const rule of rules) if ((!rule.dir || dir) && rule.test.test(relative)) out = !rule.negate; };
    // 由外到内，后面的规则优先，与 Git 一致。
    const levels = this.nested.size ? ["", ...ancestors(path).reverse()] : [];
    apply(this.base, bare);
    for (const folder of levels) { const rules = this.nested.get(folder); if (rules) apply(rules, bare.slice(folder.length)); }
    return out;
  }
}
