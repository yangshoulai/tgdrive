/** 设置：文件外链。 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { FILE_TYPES } from "./task-batch";
import { Checkbox, ConfirmDialog, Icon, Modal, Notice, Segmented, Switch, toast } from "../ui";
import { FolderPicker } from "../user/folders";
import { appSettings, platform } from "./native";
import { type SectionProps } from "./settings-fields";

export function ImageHostSection({ settings, update, signedIn }: SectionProps & { signedIn: boolean }) {
  const host = settings.imageHost;
  const types = host.types;
  const [picker, setPicker] = useState(false);
  const [folder, setFolder] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState<api.FileItem | null>(null);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(String(host.maxItems));
  useEffect(() => setLimit(String(host.maxItems)), [host.maxItems]);
  // 外链默认只提供直链：一条外链泄露时，别人不能借同一个令牌打开分享页浏览整个目录（含其他剪贴板截图）。
  const [directOnly, setDirectOnly] = useState(true);
  const [browsable, setBrowsable] = useState(false);
  useEffect(() => {
    setBrowsable(false);
    if (!signedIn || !host.folder || !host.shareToken) return;
    const controller = new AbortController();
    void api.fileInfo(host.folder, controller.signal)
      .then(info => setBrowsable(info.public_token === host.shareToken && info.public_browse !== false)).catch(() => undefined);
    return () => controller.abort();
  }, [signedIn, host.folder, host.shareToken]);
  // 选中已公开且可浏览的目录时提示：勾选「仅直链」会让原分享页不再列出文件。
  const [sharedFolder, setSharedFolder] = useState(false);
  useEffect(() => {
    setSharedFolder(false);
    if (!picker || !ready || !folder || !signedIn) return;
    const controller = new AbortController();
    void api.fileInfo(folder, controller.signal)
      .then(info => setSharedFolder(Boolean(info.public_token) && info.public_browse !== false)).catch(() => undefined);
    return () => controller.abort();
  }, [picker, ready, folder, signedIn]);
  async function restrict() {
    if (!host.folder || busy) return;
    setBusy(true);
    try {
      await api.setPublic([host.folder], true, { browse: false });
      setBrowsable(false);
      toast.success("外链目录已改为仅直链，已复制的外链继续可用");
    } catch (reason) { toast.error(api.errorMessage(reason, "无法更改目录分享，请重试")); }
    finally { setBusy(false); }
  }
  const set = (patch: Partial<typeof host>) => void update({ imageHost: patch });
  const change = (path: string) => { setReady(false); setFolder(path); setError(""); };
  async function enable(confirmed?: api.FileItem) {
    if (!folder || !ready || busy || !signedIn || folder.startsWith(".tgdrive/")) return;
    setBusy(true); setError(""); setWarning(null);
    try {
      // 重复开启保留原密码。只在用户确认后提交需要变更的字段。
      const options: api.ShareOptions = {};
      if (confirmed?.public_has_password) options.password = null;
      if (confirmed?.public_expires_at && confirmed.public_expires_at <= Date.now() / 1000) options.expires_at = null;
      if (directOnly) options.browse = false;
      const result = await api.setPublic([folder], true, options);
      const shared = result.objects.find(item => item.key === folder);
      if (!shared?.public_token) throw new Error("未能确认目录分享状态");
      if (shared.public_has_password || (shared.public_expires_at && shared.public_expires_at <= Date.now() / 1000)) {
        setWarning(shared);
        return;
      }
      await appSettings!.update({ imageHost: { folder, shareToken: shared.public_token } });
      setPicker(false);
      toast.success("已设置外链目录");
    } catch (reason) { setError(api.errorMessage(reason, "设置文件外链失败，请重试")); }
    finally { setBusy(false); }
  }
  const expired = !!warning?.public_expires_at && warning.public_expires_at <= Date.now() / 1000;
  return <>
    <div className="dk-settings-group dk-host">
      <div className="dk-setting">
        <span><strong>外链目录</strong><small className="dk-host-folder"><Icon name="folder" size={14} />{host.folder ? api.privatePathLabel(host.folder) : "尚未选择"}</small></span>
        <button type="button" className="dk-button is-primary" onClick={() => { change(host.folder || ""); setPicker(true); }}>{host.folder ? "更换目录" : "选择目录"}</button>
      </div>
      {browsable && <div className="dk-setting">
        <span><strong>目录可被浏览</strong><small>持任意一条外链的人都能打开分享页，看到这个目录里的全部文件。</small></span>
        <button type="button" className="dk-button" disabled={busy} onClick={() => void restrict()}>改为仅直链</button>
      </div>}
      <div className="dk-setting"><span><strong>链接格式</strong><small>上传成功后自动复制到剪贴板</small></span>
        <Segmented label="链接格式" disabled={!signedIn} showLabels value={host.linkFormat} options={[{ value: "direct", label: "直链" }, { value: "markdown", label: "Markdown" }]}
          onChange={value => set({ linkFormat: value })} /></div>
    </div>
    <h2 className="dk-settings-subhead">{platform === "mac" ? "菜单栏" : "系统托盘"}记录</h2>
    <div className="dk-settings-group dk-host">
      <Switch checked={host.monitor} disabled={!signedIn} onChange={monitor => set({ monitor })} label="记录剪贴板"
        description="仅在本机保留图片和文件，点选才上传。锁屏或退出时清空。" />
      {types && <div className="dk-setting dk-host-types">
        <span><strong id="host-types-label">记录类型</strong>
          <small>{types.length ? "取消勾选会移除该类型的剪贴板记录，已上传文件不受影响。" : "未选择类型，暂停记录。"}</small></span>
        <div role="group" aria-labelledby="host-types-label">
          {Object.entries(FILE_TYPES).map(([type, label]) => <label key={type}>
            <Checkbox label={label} checked={types.includes(type)} disabled={!signedIn}
              onChange={checked => set({ types: checked ? [...types, type] : types.filter(t => t !== type) })} />{label}
          </label>)}
        </div>
      </div>}
      <div className="dk-setting"><span><label htmlFor="host-limit">记录数量</label><small>两份列表分别保留，最多 500 条</small></span>
        <span className="dk-host-count"><input id="host-limit" disabled={!signedIn} className="input" type="number" min={1} max={500} value={limit}
          onChange={e => setLimit(e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
          onBlur={() => {
            const n = Number(limit);
            if (Number.isInteger(n) && n >= 1 && n <= 500 && n !== host.maxItems) set({ maxItems: n });
            else setLimit(String(host.maxItems));
          }} />条</span>
      </div>
    </div>
    <p className="dk-settings-description dk-host-note"><Icon name="info" size={14} />{signedIn
      ? "在「文件外链 → 最近复制」中点选上传。标有「✓ 已上传」的项目点击即可复制外链。" : "登录后可选择云端目录、记录剪贴板和上传文件。"}</p>
    {picker && <Modal title="选择外链目录" icon="folder" className="dk-host-picker" dismissible={!busy} onClose={() => setPicker(false)}
      footer={<><button type="button" className="dk-button is-ghost" disabled={busy} onClick={() => setPicker(false)}>取消</button>
        {signedIn && <button type="button" className="dk-button is-primary" disabled={!folder || !ready || busy} onClick={() => void enable()}>
          {busy ? "正在设置…" : "分享并使用此目录"}</button>}</>}>
      {signedIn ? <>
        <fieldset className="dk-host-browser" disabled={busy}><FolderPicker value={folder} onChange={change} onReady={setReady} /></fieldset>
        <label className="dk-host-direct"><Checkbox label="仅提供直链" checked={directOnly} onChange={setDirectOnly} />
          <span><strong>仅提供直链（推荐）</strong><small>访客只能打开收到的链接，不能浏览目录里的其他文件。</small></span></label>
        {directOnly && sharedFolder && <Notice tone="warning">这个目录已经公开分享。继续后，原分享页将不再列出文件，已发出的文件直链不受影响。</Notice>}
        <p className="dk-host-note"><Icon name="globe" size={15} />{directOnly ? "目录以公开分享的方式提供外链。建议新建专用文件夹。"
          : "持任意一条外链的人都可以浏览整个目录，包括子目录和以后新增的文件。建议新建专用文件夹。"}</p>
        {error && <Notice tone="danger">{error}</Notice>}
      </> : <div className="dk-host-empty"><Icon name="folder" size={32} /><strong>登录后选择外链目录</strong>
        <span>请先在主窗口连接服务器并登录。</span><button className="dk-button" onClick={() => { setPicker(false); void appSettings?.mainCommand("go:files"); }}>打开主窗口</button></div>}
    </Modal>}
    {warning && <ConfirmDialog title={warning.public_has_password ? "移除分享密码？" : "分享已过期"}
      description={<>「{warning.key}」{warning.public_has_password ? "已设置访问密码。" : ""}{expired ? "继续将把分享改为永久有效。" : ""}继续后，持有原链接的人无需密码即可{directOnly ? "访问目录中的文件" : "访问目录和子目录中的所有文件"}。</>}
      confirmLabel={warning.public_has_password ? "移除密码并使用" : "永久分享并使用"} cancelLabel="换一个目录"
      onConfirm={() => enable(warning)} onClose={() => { setWarning(null); change(""); }} />}
  </>;
}
