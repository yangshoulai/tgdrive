/** 设置窗口的文件夹同步分区 */
import { useState } from "react";
import { LoadingState, Switch, toast } from "../ui";
import { appSettings } from "./native";
import { MAX, explain, useFolderSyncEnabled } from "./sync";


/** 设置窗口里的开关。 */
export function SyncSettings() {
  const enabled = useFolderSyncEnabled();
  const [busy, setBusy] = useState(false);
  if (enabled === null) return <LoadingState label="正在读取设置…" />;
  const toggle = async (on: boolean) => { setBusy(true); try { await appSettings!.update({ folderSync: on }); } catch (reason) { toast.error(explain(reason)); } finally { setBusy(false); } };
  return <div className="dk-settings-group">
      <Switch checked={enabled} disabled={busy} onChange={on => void toggle(on)} label="启用文件夹同步（实验功能）"
        description={enabled ? "关闭后停止同步并隐藏入口，已添加的文件夹会保留，再次开启后继续。" : "让本机文件夹与云端文件夹自动保持一致，适合在几台电脑之间接着工作。需要服务器支持，建议先用不重要的文件夹试用。"} />
      {enabled && <div className="dk-setting"><span><strong>同步文件夹</strong><small>在主窗口的「同步」里添加和管理，最多 {MAX} 个。使用「下载与传输」里的限速。</small></span>
        <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings!.mainCommand("go:sync")}>打开</button></span></div>}
    </div>;
}
