/**
 * 设置里的「位置」一行（本机存储位置、下载位置）：标题与操作同一行，路径单独一行显示成可点的路径框（点开在访达或资源管理器中显示）。
 * 操作最多两个：恢复默认（只在改过时出现）与更改，不会因为路径太长挤成两行按钮。
 */
import { Icon } from "../ui";
import { isMac } from "./native";

export function PathSetting({ label, path, onReveal, onChange, onReset, busy, changeLabel = "更改" }: {
  label: string; path: string; onReveal: () => void; onChange: () => void; onReset?: () => void; busy?: boolean; changeLabel?: string;
}) {
  const reveal = isMac ? "在访达中显示" : "在文件夹中显示";
  return <div className="dk-setting dk-path-setting">
    <strong>{label}</strong>
    <span className="dk-setting-actions">
      {onReset && <button type="button" className="dk-button is-ghost" disabled={busy} onClick={onReset}>恢复默认</button>}
      <button type="button" className="dk-button" disabled={busy} onClick={onChange}>{changeLabel}</button>
    </span>
    <button type="button" className="dk-path-field" title={`${path}\n${reveal}`} aria-label={`${label}：${path}，${reveal}`} onClick={onReveal}>
      <Icon name="folder" size={14} /><span><bdi>{path}</bdi></span><Icon name="external" size={13} />
    </button>
  </div>;
}
