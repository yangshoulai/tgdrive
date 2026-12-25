/** 设置：通用、外观、通知、帮助与关于。 */
import { useEffect, useState } from "react";
import { BRAND } from "../brand";
import { Icon, LogoMark, Segmented, Switch, toast } from "../ui";
import { TypeIcon } from "./file-icon";
import { appSettings, platform, type AppSettings, type NotifyKind, type UpdateState } from "./native";
import { Choice, type SectionProps } from "./settings-fields";

const NOTIFY: [NotifyKind, string, string][] = [
  ["transfers", "文件传输完成", "文件已上传或下载到本机文件夹"],
  ["offline", "下载任务完成", "本机或服务器已完成链接下载"],
  ["failures", "任务失败", "文件传输或下载任务失败"],
  ["changes", "本机修改待上传", "在本机应用中保存修改后提醒上传"],
  ["assistant", "文件助手", "操作需要确认或长任务已完成"],
];

function Updates({ settings, update }: SectionProps) {
  const updates = appSettings?.updates;
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!updates) return;
    void updates.state().then(setState).catch(() => undefined);
    return updates.subscribe(setState);
  }, []);
  if (!updates) return null;
  const check = () => void updates.check().then(value => { if (value && !value.available && !value.error) toast.success(`已是最新版本（${settings.version}）`); }).catch(reason => toast.error(reason instanceof Error ? reason.message : "无法检查更新"));
  const install = state?.available && state.install?.version === state.available.version ? state.install : null;
  const status = state?.checking ? "正在检查…"
    : install?.phase === "downloading" ? `正在下载 ${install.version}（${install.percent}%）`
    : install?.phase === "ready" ? `${install.version} 已下载，重启后完成更新；也会在下次退出时自动安装`
    : install?.phase === "failed" || install?.phase === "manual" ? `有新版本 ${install.version} · ${install.error}`
    : state?.available ? `有新版本 ${state.available.version}` : state?.error ? state.error
    : state?.checkedAt ? `已是最新版本 · 检查于 ${new Date(state.checkedAt).toLocaleString("zh-CN", { hour12: false })}` : "尚未检查";
  const run = (action: () => Promise<unknown>) => void action().catch(reason => toast.error(reason instanceof Error ? reason.message : "更新失败"));
  return <>
    <h2 className="dk-settings-subhead">更新</h2>
    <div className="dk-settings-group">
      <Choice label="检查新版本" value={settings.updates} options={[["release", "正式版"], ["prerelease", "包含预发布版"], ["off", "不自动检查"]]}
        description={settings.updates === "off" ? "只在点击「检查更新」时检查新版本。" : "每天自动检查，下载完成后通知你重启更新。"} onChange={value => void update({ updates: value })} />
      <div className="dk-setting">
        <span><strong>更新状态</strong><small>{status}</small></span>
        <span className="dk-setting-actions">
          {install?.phase === "ready" && updates.install && <button type="button" className="dk-button is-primary" onClick={() => run(updates.install!)}>重启并更新</button>}
          {install?.phase === "failed" && updates.install && <button type="button" className="dk-button" onClick={() => run(updates.install!)}>重试</button>}
          {state?.available && (!install || install.phase === "failed" || install.phase === "manual") && <button type="button" className={`dk-button${install?.phase === "failed" ? "" : " is-primary"}`} onClick={() => void updates.open()}>打开下载页面</button>}
          <button type="button" className="dk-button" disabled={state?.checking} onClick={check}>检查更新</button>
        </span>
      </div>
    </div>
  </>;
}

export function General({ settings, update }: SectionProps) {
  const tray = platform === "mac" ? "菜单栏" : "系统托盘";
  return <div className="dk-settings-group">
    <Choice label="关闭窗口时" value={settings.closeToTray ? "tray" : "quit"} options={[["tray", `缩到${tray}`], ["quit", "退出 Tessera"]]}
      description={settings.closeToTray ? "传输、播放和文件助手继续在后台运行。" : "关闭主窗口时退出应用，本机传输暂停。"} onChange={value => void update({ closeToTray: value === "tray" })} />
    <Switch checked={settings.openAtLogin} onChange={value => void update({ openAtLogin: value })} label="开机时启动"
      description="登录电脑后在后台启动，继续未完成的传输。" />
    <Switch checked={settings.showResourceUsage !== false}
      onChange={value => void update({ showResourceUsage: value })} label="在状态栏显示 CPU 和内存占用"
      description="显示 Tessera 各进程的合计用量。窗口隐藏时暂停刷新。" />
    <Switch checked={settings.clipboardOffer} onChange={value => void update({ clipboardOffer: value })} label="提示下载剪贴板中的链接"
      description="返回应用时在本机检查链接，点击提示后才添加下载。" />
  </div>;
}

export function Notifications({ settings, update }: SectionProps) {
  return <>
    <p className="dk-settings-description">选择在后台运行时接收的系统通知。</p>
    <div className="dk-settings-group">
      {NOTIFY.map(([kind, label, description]) => <Switch key={kind} checked={settings.notify[kind]} label={label} description={description}
        onChange={value => void update({ notify: { [kind]: value } })} />)}
    </div>
  </>;
}

const APPEARANCES: [AppSettings["appearance"], string][] = [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]];

function ThemePreview({ theme }: { theme: "light" | "dark" }) {
  return <span className="dk-theme-preview" data-theme={theme} aria-hidden="true">
    <span className="dk-theme-mini-title"><i /><i /><i /><b /></span>
    <span className="dk-theme-mini-main"><span className="dk-theme-mini-nav"><i /><i /><i /></span><span className="dk-theme-mini-list"><i /><i /><i /></span></span>
  </span>;
}

export function Appearance({ settings, update }: SectionProps) {
  return <>
    <fieldset className="dk-theme-options">
      <legend>主题</legend>
      {APPEARANCES.map(([key, label]) => <label className="dk-theme-option" key={key}>
        <input type="radio" name="desktop-theme" value={key} checked={settings.appearance === key} onChange={() => void update({ appearance: key })} />
        <span className="dk-theme-swatch">
          {key !== "dark" && <ThemePreview theme="light" />}
          {key !== "light" && <ThemePreview theme="dark" />}
        </span>
        <span className="dk-theme-option-caption"><span>{label}</span><Icon name="check" size={14} /></span>
      </label>)}
    </fieldset>
    <div className="dk-settings-group">
      <div className="dk-setting dk-density-choice">
        <span><strong>列表密度</strong><small>下方预览与文件列表使用相同行高。</small></span>
        <Segmented label="列表密度" value={settings.density} showLabels
          options={[{ value: "standard", label: "标准" }, { value: "compact", label: "紧凑" }]}
          onChange={density => void update({ density })} />
      </div>
      <div className="dk-density-preview" aria-hidden="true">
        <span><TypeIcon kind="folder" />项目资料</span>
        <span><TypeIcon kind="pdf" />项目计划.pdf</span>
        <span><TypeIcon kind="text" />会议纪要.md</span>
      </div>
    </div>
  </>;
}

export function DiagnosticsButton() {
  const [exporting, setExporting] = useState(false);
  const exportReport = async () => {
    if (exporting || !appSettings) return;
    setExporting(true);
    try {
      if (await appSettings.exportDiagnostics()) toast.success("诊断信息已保存");
    } catch { toast.error("无法保存诊断信息，请选择可写入的文件夹。"); }
    finally { setExporting(false); }
  };
  return <button type="button" className="dk-button" disabled={exporting} aria-busy={exporting}
    title="将近期日志和运行状态保存到本机，不会自动上传" onClick={exportReport}>
    <Icon name="download" size={14} />{exporting ? "正在导出…" : "导出诊断信息"}
  </button>;
}

export function Advanced({ settings, update }: SectionProps) {
  return <>
    <div className="dk-settings-about"><LogoMark size={32} /><span><strong>{BRAND} 桌面版</strong><small>{settings.version}</small></span></div>
    <Updates settings={settings} update={update} />
    <h2 className="dk-settings-subhead">排查问题</h2>
    <div className="dk-settings-group">
      <Switch checked={settings.hardwareAcceleration} onChange={value => void update({ hardwareAcceleration: value })} label="硬件加速"
        description="画面闪烁或空白时可尝试关闭。重启后生效。" />
    </div>
    {<>
      <h2 className="dk-settings-subhead">重置</h2>
      <div className="dk-settings-group">
        <div className="dk-setting">
          <span><strong>重置应用</strong><small>退出登录并重启，清除这台电脑上的 Tessera 数据，确认前会列出范围。云端文件和已下载到文件夹的文件不受影响。</small></span>
          <span className="dk-setting-actions"><button type="button" className="dk-button is-danger" onClick={() => void appSettings!.reset!().catch(reason => toast.error(reason instanceof Error ? reason.message : "重置失败"))}>重置</button></span>
        </div>
      </div>
    </>}
  </>;
}
