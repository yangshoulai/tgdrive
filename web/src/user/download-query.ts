/** 离线下载列表的分页、排序记忆与首页读取。 */
import * as api from "../api";

/** 网页每页最多 500 个任务（服务端 OfflineDownloads.list 的上限）。 */
export const DOWNLOAD_PAGE_SIZES = [20, 50, 100, 200, 500];
export const DOWNLOAD_SORT_KEY = "tessera:download-sort";
export const DOWNLOAD_PAGE_SIZE_KEY = "tessera-download-page-size";
export const parentFolder = (key: string) => key.includes("/") ? key.slice(0, key.lastIndexOf("/")) + "/" : "";
export const hasVisibleDownloadPath = (task: api.DownloadTask) => !task.key.startsWith(".tgdrive/") || task.private && api.isPrivatePath(task.key);
export function hasPrivateAccess(scope: string) {
  return Boolean(scope && scope === api.getPrivateAccess() && Date.now() < api.getPrivateAccessExpires());
}
export function readDownloadSort(): api.DownloadSort {
  try { const value = localStorage.getItem(DOWNLOAD_SORT_KEY); return value === "old" || value === "large" || value === "small" ? value : "new"; } catch { return "new"; }
}

/** 只保留工作区当前账号、当前授权下的未筛选首页。预读与页面共用在途请求，不把任务写入本机存储。 */
export function createDownloadFirstPage() {
  let saved: { sort: api.DownloadSort; limit: number; page: api.DownloadPage } | undefined;
  let pending: { sort: api.DownloadSort; limit: number; controller: AbortController; result: Promise<api.DownloadPage> } | undefined;
  const clear = () => {
    saved = undefined;
    pending?.controller.abort();
    pending = undefined;
  };
  const read = (sort: api.DownloadSort, limit: number) => {
    const access = api.getPrivateAccess();
    if (access && !hasPrivateAccess(access)) return null;
    return saved?.sort === sort && saved.limit === limit ? saved.page : null;
  };
  const load = (sort: api.DownloadSort, limit: number) => {
    if (pending?.sort === sort && pending.limit === limit) return pending.result;
    pending?.controller.abort();
    const controller = new AbortController();
    const access = api.getPrivateAccess();
    const result = api.listDownloads(null, "", controller.signal, "", { sort, limit, counts: true }).then(page => {
      controller.signal.throwIfAborted();
      if (access ? hasPrivateAccess(access) : !api.getPrivateAccess()) saved = { sort, limit, page };
      return page;
    }).catch(reason => {
      if (!controller.signal.aborted && reason instanceof api.ApiError && ([401, 403, 423].includes(reason.status) || reason.code === "locked")) saved = undefined;
      throw reason;
    }).finally(() => { if (pending?.controller === controller) pending = undefined; });
    pending = { sort, limit, controller, result };
    return result;
  };
  return { clear, read, load };
}
