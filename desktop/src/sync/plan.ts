// 三方对比（docs/folder-sync-design.md §2）：纯函数，输入本地、云端与基线的状态，输出要做的事。
import { isDir, sameContent, type BaseEntry, type LocalEntry, type Mode, type RemoteEntry } from "./types.js";

export type Action =
  | { do: "upload"; path: string }
  | { do: "download"; path: string }
  /** 两边都有内容且不同：保留两份。 */
  | { do: "conflict"; path: string }
  /** 内容已经一致，只更新基线。 */
  | { do: "settle"; path: string }
  | { do: "forget"; path: string }
  | { do: "trash-remote"; path: string }
  | { do: "trash-local"; path: string }
  /** 改名或移动：内容没变，只换位置。由 engine.ts 从一删一增里认出来。 */
  | { do: "move-remote"; path: string; from: string }
  | { do: "move-local"; path: string; from: string }
  | { do: "mkdir-remote"; path: string }
  | { do: "mkdir-local"; path: string };

/** 本地文件相对基线：changed 已经核对过内容，fingerprint 是它现在的指纹。 */
export type LocalState = { state: "absent" } | { state: "same" } | { state: "changed"; size: number; fingerprint: string | null };

export function planFile(mode: Mode, path: string, local: LocalState, base: BaseEntry | undefined, remote: RemoteEntry | undefined, propagateDeletes = false): Action | null {
  const up = mode === "upload-only";
  if (local.state === "absent") {
    if (!remote) return base ? { do: "forget", path } : null;
    if (!base) return up ? null : { do: "download", path };
    if (remote.etag === base.etag) return up && !propagateDeletes ? { do: "forget", path } : { do: "trash-remote", path };
    // 本地删了，云端却有新内容：保留修改过的。
    return up ? { do: "forget", path } : { do: "download", path };
  }
  if (local.state === "same") {
    if (!base) throw new Error("没有基线时本地状态只能是 changed");
    if (!remote) return up ? { do: "upload", path } : { do: "trash-local", path };
    if (remote.etag === base.etag) return null;
    if (sameContent(base, remote) === true) return { do: "settle", path };
    return up ? null : { do: "download", path };
  }
  if (!remote) return { do: "upload", path };
  if (base && remote.etag === base.etag) return { do: "upload", path };
  return sameContent(local, remote) === true ? { do: "settle", path } : { do: "conflict", path };
}

/** marker：云端有这个文件夹的标记；implied：没有标记，但里面有文件。 */
export type RemoteDir = "marker" | "implied" | undefined;

export function planDir(mode: Mode, path: string, local: boolean, base: boolean, remote: RemoteDir, propagateDeletes = false): Action | null {
  const up = mode === "upload-only";
  if (local) {
    if (remote === "marker") return base ? null : { do: "settle", path };
    // 云端整个文件夹都没有了，而它曾经同步过：本地跟着删除（仅当里面已经空了）。
    if (!remote && base && !up) return { do: "trash-local", path };
    // 补上标记，否则删掉最后一个文件时，云端的文件夹会一起消失。
    return { do: "mkdir-remote", path };
  }
  if (!remote) return base ? { do: "forget", path } : null;
  if (!base) return up ? null : { do: "mkdir-local", path };
  return up && !propagateDeletes ? { do: "forget", path } : { do: "trash-remote", path };
}

export const isDelete = (action: Action) => action.do === "trash-remote" || action.do === "trash-local";

/** 大量删除的门槛（§7）：total 是已同步的文件数，recent 是最近已经删除的文件数。 */
export function tooManyDeletes(count: number, total: number, recent = 0): boolean {
  const all = count + recent;
  return count > 0 && (all > 50 || (all >= 10 && all > (total + recent) * 0.2));
}

export type View = { local: Map<string, LocalEntry>; remote: Map<string, RemoteEntry>; base: Map<string, BaseEntry> };
export const files = <T>(map: Map<string, T>) => [...map.keys()].filter(key => !isDir(key));
