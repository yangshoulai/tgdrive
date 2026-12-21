/**
 * 收件箱的桌面设计（docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」）。
 * 设置了收件箱文件夹时，直接用桌面文件列表显示那个文件夹，顶部一条说明与「收件箱设置…」；没有设置或文件夹不可用时显示选择文件夹。
 * 收件箱的读取与设置沿用网页端（api.getInbox／setInbox、InboxFolderDialog）。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import * as api from "../api";
import { EmptyState, Icon, SkeletonRows, toast } from "../ui";
import { InboxFolderDialog, isInboxFolder } from "../user/inbox";

export function DesktopInbox({ browser, onStats }: { browser: (prefix: string) => ReactNode; /** 没有显示文件列表时由收件箱自己给状态栏一句说明（有列表时由列表报告数量）。 */ onStats?: (text: string) => void }) {
  const [preference, setPreference] = useState<api.InboxPreference | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const refresh = useCallback(() => {
    const controller = new AbortController();
    setError("");
    void api.getInbox(controller.signal).then(setPreference, reason => { if (!controller.signal.aborted) setError(api.errorMessage(reason, "收件箱加载失败，请稍后重试")); });
    return () => controller.abort();
  }, []);
  useEffect(refresh, [refresh]);
  const active = preference?.available && preference.path && isInboxFolder(preference.path) ? preference.path : null;
  const status = active || !preference ? null : preference.path ? "收件箱文件夹不可用" : "未设置收件箱文件夹";
  useEffect(() => { if (status) onStats?.(status); }, [status, onStats]);

  let body: ReactNode;
  if (active) body = <>
    <div className="dk-page-note">
      <span>下载任务与发给 Telegram 机器人的文件、链接保存在 <strong>/{active.replace(/\/$/, "")}</strong>。</span>
      <button type="button" className="dk-button" onClick={() => setEditing(true)}>收件箱设置</button>
    </div>
    {browser(active.endsWith("/") ? active : active + "/")}
  </>;
  else if (!preference) body = error
    ? <EmptyState icon="alert" title="无法打开收件箱" description={error} action={<button type="button" className="dk-button" onClick={refresh}>重试</button>} />
    : <div className="dk-files-loading"><SkeletonRows rows={4} /></div>;
  else body = <EmptyState icon="box" title={preference.path ? "收件箱文件夹不可用" : "选择收件箱文件夹"}
    description={preference.path ? `原位置为 ${api.privatePathLabel(preference.path)}，请选择一个可用的普通文件夹。` : "把下载任务和发给 Telegram 机器人的文件、链接收在一个地方。"}
    action={<button type="button" className="dk-button is-primary" onClick={() => setEditing(true)}>{preference.path ? "重新选择文件夹" : "选择文件夹"}</button>} />;

  return <div className="dk-page">
    {body}
    {editing && preference && <InboxFolderDialog initial={active} configured={Boolean(preference.path)} onClose={() => setEditing(false)}
      onSaved={value => { setPreference(value); setEditing(false); toast.success(value.path ? "收件箱已设置" : "收件箱已停用"); }} />}
  </div>;
}
