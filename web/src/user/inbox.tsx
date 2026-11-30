import { useCallback, useEffect, useId, useRef, useState, type ComponentProps } from "react";

import * as api from "../api";
import { BRAND } from "../brand";
import { Button, EmptyState, Modal, Notice, PageHeader, Panel, SkeletonRows, toast, useDocumentTitle } from "../ui";
import { FilesView } from "./files";
import { FolderPicker } from "./folders";

const isInboxFolder = (path: string) => Boolean(path && !path.startsWith("/") && path !== ".tgdrive" && !path.startsWith(".tgdrive/"));

export function InboxView(props: Pick<ComponentProps<typeof FilesView>, "session" | "uploads" | "uploadRevision" | "onOpenFolder" | "onChanged">) {
  const [preference, setPreference] = useState<api.InboxPreference | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const inboxRequest = useRef<AbortController | null>(null);
  const refreshTimer = useRef<number>();
  const focusAfterSave = useRef(false);
  const triggerId = useId();
  const activePath = preference?.available && preference.path && isInboxFolder(preference.path) ? preference.path : null;
  useDocumentTitle(activePath ? null : `收件箱 · ${BRAND}`);
  const refreshInbox = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = undefined;
    inboxRequest.current?.abort();
    const controller = new AbortController();
    inboxRequest.current = controller;
    setError("");
    void api.getInbox(controller.signal).then(value => {
      if (!controller.signal.aborted) setPreference(value);
    }, reason => {
      if (!controller.signal.aborted) setError(api.errorMessage(reason, "收件箱加载失败，请稍后重试"));
    }).finally(() => {
      if (inboxRequest.current === controller) inboxRequest.current = null;
    });
  }, []);
  const scheduleRefresh = useCallback(() => {
    refreshTimer.current ??= window.setTimeout(refreshInbox, 250);
  }, [refreshInbox]);
  useEffect(() => {
    refreshInbox();
    window.addEventListener("tessera:files-mutated", scheduleRefresh);
    window.addEventListener("focus", refreshInbox);
    return () => {
      window.clearTimeout(refreshTimer.current);
      inboxRequest.current?.abort();
      window.removeEventListener("tessera:files-mutated", scheduleRefresh);
      window.removeEventListener("focus", refreshInbox);
    };
  }, [refreshInbox, scheduleRefresh]);
  const configuredPath = preference?.path;
  useEffect(() => {
    if (!configuredPath) return;
    const update = (event: Event) => {
      const detail = (event as CustomEvent<{ folders?: string[]; all?: boolean }>).detail;
      if (detail?.all || detail?.folders?.some(path => path.startsWith(configuredPath))) scheduleRefresh();
    };
    window.addEventListener("tessera:downloads-completed", update);
    window.addEventListener("tessera:files-added", update);
    return () => {
      window.removeEventListener("tessera:downloads-completed", update);
      window.removeEventListener("tessera:files-added", update);
    };
  }, [configuredPath, scheduleRefresh]);
  useEffect(() => {
    if (editing || !focusAfterSave.current) return;
    focusAfterSave.current = false;
    document.getElementById(triggerId)?.focus({ preventScroll: true });
    toast.success(preference?.path ? "收件箱已设置" : "收件箱已停用");
  }, [editing, preference, triggerId]);

  return <>
    {activePath ? <FilesView key={activePath} {...props} prefix={activePath} pageTitle="收件箱" archiveShortcuts
      headerActions={<Button id={triggerId} icon="settings" title="收件箱设置" aria-label="收件箱设置" onClick={() => setEditing(true)}
        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }} />} />
      : <>
        <PageHeader title="收件箱" />
        <Panel flush>
          {!preference ? error
            ? <EmptyState icon="alert" title="无法打开收件箱" description={error} action={<Button icon="refresh" onClick={refreshInbox}>重试</Button>} />
            : <SkeletonRows rows={3} />
            : <EmptyState icon="box" title={preference.path ? "收件箱文件夹不可用" : "选择收件箱文件夹"}
              description={preference.path
                ? <>原位置为 {api.privatePathLabel(preference.path)}。请选择一个可用的普通文件夹。</>
                : "把网页离线下载和发给 Telegram 机器人的文件、链接收在一个地方。"}
              action={<Button id={triggerId} icon="folder" variant="primary" onClick={() => setEditing(true)}>{preference.path ? "重新选择文件夹" : "选择文件夹"}</Button>} />}
        </Panel>
      </>}
    {editing && preference && <InboxFolderDialog initial={activePath} configured={Boolean(preference.path)} onClose={() => setEditing(false)}
      onSaved={value => {
        if (inboxRequest.current) refreshInbox();
        focusAfterSave.current = true;
        setPreference(value);
        setEditing(false);
      }} />}
  </>;
}

function InboxFolderDialog({ initial, configured, onClose, onSaved }: {
  initial: string | null; configured: boolean; onClose: () => void; onSaved: (value: api.InboxPreference) => void;
}) {
  const [folder, setFolder] = useState(initial ?? "");
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<"save" | "disable" | null>(null);
  const [error, setError] = useState("");
  const canSave = ready && isInboxFolder(folder) && folder !== initial;

  async function save(path: string | null) {
    if (pending) return;
    setPending(path === null ? "disable" : "save");
    setError("");
    try { onSaved(await api.setInbox(path)); }
    catch (reason) { setError(api.errorMessage(reason, "收件箱设置保存失败，请稍后重试")); }
    finally { setPending(null); }
  }

  return <Modal title="收件箱设置" icon="box" onClose={onClose} dismissible={!pending}
    description="选择一个未公开分享的普通文件夹。网页离线下载默认保存到这里，Telegram 保存位置也可以跟随收件箱。"
    footer={<>
      {configured && <Button variant="ghost" disabled={Boolean(pending)} loading={pending === "disable"} onClick={() => void save(null)}>停用收件箱</Button>}
      <Button disabled={Boolean(pending)} onClick={onClose}>取消</Button>
      <Button variant="primary" disabled={Boolean(pending) || !canSave} loading={pending === "save"} onClick={() => void save(folder)}>保存</Button>
    </>}>
    <fieldset className="settings-fieldset form" disabled={Boolean(pending)}>
      <FolderPicker value={folder} onChange={path => { setReady(false); setFolder(path); setError(""); }} onReady={setReady} blocked={path => !isInboxFolder(path)} />
      {configured && <p className="muted">更换或停用只影响之后的保存位置，已有文件留在原处。</p>}
      {error && <Notice tone="danger">{error}</Notice>}
    </fieldset>
  </Modal>;
}
