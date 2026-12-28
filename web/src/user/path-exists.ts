/** 回复里以 / 开头的行内代码不一定是用户的文件（也可能是接口地址、系统路径）：先向服务器核对，确实存在才显示成可点击的路径。
 *  同一时刻出现的路径合并成一次查询；存在的结果留到页面关闭，不存在的过一会儿再看（可能刚建好）。 */
import { useEffect, useState } from "react";
import * as api from "../api";

const BATCH = 200, MISSING_FOR = 20_000, LIMIT = 2000;
const known = new Map<string, { found: boolean; until: number }>();
const waiting = new Map<string, Set<(found: boolean) => void>>();
let timer: ReturnType<typeof setTimeout> | undefined;
if (typeof window !== "undefined") for (const event of ["tessera:logout", "tgdrive:session-expired"]) window.addEventListener(event, () => known.clear());

/** 查询用的路径：文件夹常不带结尾 /，没有扩展名的名字也可能是文件，两种都查。 */
export function pathCandidates(path: string): string[] {
  const key = path.replace(/^\//, "");
  if (!key || key.length > 1000 || /[\u0000-\u001f\\]/.test(key) || key.startsWith(".tgdrive") || key.replace(/\/$/, "").split("/").some(part => !part || part === "." || part === "..")) return [];
  return key.endsWith("/") ? [key] : [key, key + "/"];
}

async function flush() {
  timer = undefined;
  const paths = [...waiting.keys()].slice(0, BATCH / 2);
  if (!paths.length) return;
  const settled = new Map(paths.map(path => [path, waiting.get(path)!]));
  paths.forEach(path => waiting.delete(path));
  if (waiting.size) timer = setTimeout(flush, 0);
  const wanted = paths.flatMap(pathCandidates);
  // 查询失败（离线、旧服务器）时按原来的方式显示成路径，不影响使用，也不记住结果。
  const found = await api.checkFiles(wanted).then(result => new Set(result.paths), () => null);
  for (const [path, listeners] of settled) {
    const exists = !found || pathCandidates(path).some(item => found.has(item));
    if (found) {
      known.delete(path); known.set(path, { found: exists, until: exists ? Infinity : Date.now() + MISSING_FOR });
      if (known.size > LIMIT) known.delete(known.keys().next().value!);
    }
    listeners.forEach(listener => listener(exists));
  }
}

const cached = (path: string) => {
  if (path === "/" || !path.startsWith("/")) return true;  // 根目录，以及明确写着「私密:」的路径
  if (!pathCandidates(path).length) return false;
  const value = known.get(path);
  return value && value.until > Date.now() ? value.found : null;
};

/** 正在核对时返回 false（先按普通代码显示）。 */
export function usePathExists(path: string): boolean {
  const [found, setFound] = useState(() => cached(path));
  useEffect(() => {
    const value = cached(path);
    setFound(value);
    if (value !== null) return;
    const listeners = waiting.get(path) ?? new Set();
    listeners.add(setFound);
    waiting.set(path, listeners);
    timer ??= setTimeout(flush, 60);
    return () => { listeners.delete(setFound); };
  }, [path]);
  return found === true;
}
