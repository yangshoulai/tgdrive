/** 离线下载的状态判断与首页预取，供侧栏与页面共用。 */
import { useEffect, useLayoutEffect, useMemo } from "react";
import * as api from "../api";
import { readPageSize } from "../pagination";
import { DOWNLOAD_PAGE_SIZES, DOWNLOAD_PAGE_SIZE_KEY, parentFolder, hasVisibleDownloadPath, readDownloadSort, createDownloadFirstPage } from "./download-query";

export const isActiveDownload = (task: api.DownloadTask) => ["queued", "running", "interrupted"].includes(task.status);
export const downloadTaskFolder = (task: api.DownloadTask) => task.private && !api.isPrivatePath(task.key) ? api.PRIVATE_PREFIX : hasVisibleDownloadPath(task) ? parentFolder(task.key) : "";

export function useDownloadFirstPage(enabled: boolean, online: boolean, privateUnlocked: boolean) {
  const firstPage = useMemo(() => enabled ? createDownloadFirstPage() : undefined, [enabled]);
  useLayoutEffect(() => {
    if (!firstPage) return;
    let access = api.getPrivateAccess();
    const changed = () => {
      // 授权续期也会广播 private-access，同一份授权不必丢掉列表。
      if (access === api.getPrivateAccess()) return;
      access = api.getPrivateAccess();
      firstPage.clear();
    };
    const events = ["tessera:private-locked", "tessera:logout", "tgdrive:session-expired", "tessera:downloads-changed"];
    window.addEventListener("tessera:private-access", changed);
    for (const event of events) window.addEventListener(event, firstPage.clear);
    return () => {
      window.removeEventListener("tessera:private-access", changed);
      for (const event of events) window.removeEventListener(event, firstPage.clear);
      firstPage.clear();
    };
  }, [firstPage]);
  useEffect(() => {
    if (!firstPage || !online) return;
    const size = readPageSize(DOWNLOAD_PAGE_SIZE_KEY, DOWNLOAD_PAGE_SIZES, 50);
    void firstPage.load(readDownloadSort(), size).catch(() => undefined);
  }, [firstPage, online, privateUnlocked]);
  return firstPage;
}

/**
 * 离线下载任务的数据、操作与对话框（网页与桌面端共用）：服务端分页、筛选、排序、搜索、多选批量操作、预览成品、
 * 停止／继续／重新下载／删除确认、新建与更新参数、更改保存位置、立即下载、诊断与清理。界面只负责列表本身。
 */
/** 带入新建对话框的内容：剪贴板网址，或桌面版收到的下载链接（附带保存位置，并在本机执行）。 */
export type DownloadPrefill = { input: string; nonce: number; destination?: { path: string; private: boolean }; local?: boolean; cookies?: string; handoff?: true };
