/** 「保存两份」：把文件夹里的文件在另一个 Telegram 频道再存一份（服务端 replicas.py）。
 * 只在管理员选择「选定的文件夹」时显示；选择「全部文件」时不需要逐个设置。网页的目录统计与桌面端的信息窗口共用。 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { Switch, toast } from "../ui";

export function ReplicaFolderSwitch({ path }: { path: string }) {
  const [value, setValue] = useState<api.ReplicaFolders | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setValue(null);
    // 旧版服务器没有这个接口，或暂时连不上时不显示。
    if (path) void api.replicaFolders(controller.signal).then(setValue).catch(() => undefined);
    return () => controller.abort();
  }, [path]);
  if (!path || !value?.enabled || value.mode !== "folders") return null;
  const parent = value.paths.find(item => item !== path && path.startsWith(item));
  const checked = Boolean(parent) || value.paths.includes(path);
  async function change(enabled: boolean) {
    setBusy(true);
    try {
      setValue(await api.setReplicaFolder(path, enabled));
      toast.success(enabled ? "这个文件夹会在后台保存两份" : "新文件不再保存两份，已有的副本保留");
    } catch (reason) { toast.error(api.errorMessage(reason, "没有保存，请稍后重试")); }
    finally { setBusy(false); }
  }
  return <div className="replica-folder"><Switch checked={checked} disabled={busy || Boolean(parent)} onChange={value => void change(value)} label="保存两份"
    description={parent ? "上级文件夹已经设为保存两份。" : "在另一个 Telegram 频道再存一份，原频道出问题时自动改用第二份。包含子文件夹，不占用空间配额。"} /></div>;
}
