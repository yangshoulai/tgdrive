import type { DownloadItem } from "electron";
import fs from "node:fs";
import path from "node:path";
import { safeName, uniquePath } from "./downloads.js";

/** 重定向后只记来源分类。不把带临时授权的地址保存在下载记录里。 */
export function privateDownload(item: Pick<DownloadItem, "getURLChain">) {
  return item.getURLChain().some(value => {
    const url = URL.parse(value);
    return url?.pathname.startsWith("/api/user/v1/private/") || url?.searchParams.get("path")?.startsWith(".tgdrive/private/");
  });
}

/** will-download 必须同步决定是否交给系统询问。设置 setSavePath 会跳过另存为。 */
export function prepareBrowserDownload(item: DownloadItem, dir: string, askEveryTime: boolean) {
  const name = safeName(item.getFilename() || "下载");
  if (askEveryTime || item.getURLChain().some(url => URL.parse(url)?.searchParams.get("ask_save") === "1")) {
    item.setSaveDialogOptions({ title: "下载到", defaultPath: path.join(dir, name) });
    // 用户可能改名或取消，选定前不能把建议路径当作实际文件。
    return { name, target: "" };
  }
  fs.mkdirSync(dir, { recursive: true });
  const target = uniquePath(dir, name, false);
  item.setSavePath(target);
  return { name: path.basename(target), target };
}
