/** 切换账号、移除账号与更换服务器前的收尾。 */
import { app, BrowserWindow, session, type Session } from "electron";
import fs from "node:fs";
import path from "node:path";
import { Accounts, MAX_ACCOUNTS } from "../accounts.js";
import type { BiometricLogin } from "../biometric-login.js";
import { CookieJar } from "../cookies.js";
import { Connectivity, OfflineShelf } from "../offline.js";
import { PendingQueue } from "../pending.js";
import { type DesktopLink } from "../links.js";
import { GrabberHandoff } from "../grabber-handoff.js";
import { createUpstream } from "../gateway.js";
import type { PairView } from "../sync/host.js";
import { LocalStore } from "../store.js";
import { Transfers } from "../transfers.js";
import { MainLog } from "../diagnostics.js";
import { DESKTOP_URL } from "./paths.js";
import type { createFilePreviewWindow, DocumentPayload, ImagePayload } from "../windows/file-preview.js";
import type { createVideo } from "../windows/video.js";
import type { createMusic } from "../windows/music.js";
import type { createSettings } from "../windows/settings.js";
import type { NowPlaying, PlaybackOwner } from "./tray.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type AccountSwitchContext = {
  readonly log: MainLog;
  readonly win: BrowserWindow | null;
  readonly ses: Session;
  readonly foreground: Session;
  readonly covers: Session[];
  readonly coverReads: Session;
  readonly store: LocalStore | null;
  lastUsage: Record<string, unknown> | null;
  readonly cookiesJar: CookieJar | null;
  readonly accounts: Accounts | null;
  readonly login: BiometricLogin | null;
  readonly accountSlot: string;
  readonly transfers: Transfers | null;
  readonly syncViews: PairView[];
  readonly detachTransfers: () => Promise<void>;
  readonly connectivity: Connectivity | null;
  readonly shelf: OfflineShelf | null;
  readonly pending: PendingQueue | null;
  connecting: boolean;
  switchingServer: boolean;
  readonly changingStoreLocation: boolean;
  connectionVersion: number;
  readonly currentConnection: () => number;
  readonly activeServer: () => string | null;
  readyLink: DesktopLink | { kind: "conversation"; id: string } | null;
  grabberSupported: boolean;
  readonly clearGrabberLink: () => void;
  readonly grabber: GrabberHandoff;
  readonly updatePlayback: (owner: PlaybackOwner, next: NowPlaying | null) => void;
  readonly updateTray: () => void;
  readonly imageWindow: ReturnType<typeof createFilePreviewWindow<ImagePayload>>;
  readonly documentWindow: ReturnType<typeof createFilePreviewWindow<DocumentPayload>>;
  readonly videoWindow: ReturnType<typeof createVideo>;
  readonly music: ReturnType<typeof createMusic>;
  readonly settings: ReturnType<typeof createSettings>;
};

export function createAccountSwitch(ctx: AccountSwitchContext) {

  const slotted = (name: string) => name + (ctx.accountSlot && "-" + ctx.accountSlot) + ".json";

  /** 更换服务器或切换账号前：旧页面、独立窗口及连接先退出，避免它们随后访问新的地址或账号。结束后要把 switchingServer 改回来。 */
  async function leaveWorkspace() {
    ctx.switchingServer = true;
    // 有没保存的编辑时用户可以留在页面，这一步会失败，后面的都不做。
    await ctx.win?.loadURL("about:blank");
    ctx.connectionVersion++;
    ctx.grabberSupported = false;
    ctx.clearGrabberLink();
    ctx.grabber.clear();
    ctx.music.destroy();
    ctx.imageWindow.destroy();
    ctx.documentWindow.destroy();
    ctx.videoWindow.destroy();
    await Promise.all([ctx.ses, ctx.foreground, ...ctx.covers, ctx.coverReads].map(pool => pool.closeAllConnections()));
  }

  /** 切换到保存过的账号；null 为打开登录页添加账号。原账号的传输、下载任务和同步停在原处，切换回来后继续。 */
  async function switchAccount(target: number | null) {
    if (!ctx.accounts || !ctx.cookiesJar || !ctx.store) throw new Error("应用还没有准备好，请稍后重试");
    if (target !== null && !ctx.accounts.get(target)) throw new Error("这个账号已经移除");
    if (target !== null && target === ctx.accounts.active) return;
    if (target === null && ctx.accounts.list().length >= MAX_ACCOUNTS) throw new Error(`最多保存 ${MAX_ACCOUNTS} 个账号，请先移除不用的`);
    if (ctx.connecting || ctx.switchingServer) throw new Error("正在切换，请稍候");
    ctx.connecting = true;
    try {
      if (ctx.connectivity?.online === false) throw new Error("连不上服务器，恢复连接后再切换账号");
      if (ctx.changingStoreLocation) throw new Error("正在更换本机存储位置，请完成后再切换账号");
      if (ctx.transfers?.preparingSubmission) throw new Error("正在准备上传或下载，请完成后再切换账号");
      await ctx.pending?.flush();
      if (ctx.pending?.size) throw new Error("还有离线时的操作没有提交，请先在「传输 → 待同步」处理");
      try { await leaveWorkspace(); }
      catch (error) { ctx.switchingServer = false; throw error; } // 有没保存的编辑，选择了留在页面
      ctx.shelf?.forgetRecords();
      await ctx.detachTransfers();
      await ctx.store.logout();
      const cookies = await ctx.accounts.leave(ctx.cookiesJar.all(), target);
      await ctx.cookiesJar.replace(cookies);
      ctx.settings.destroy();
      ctx.readyLink = null;
      ctx.lastUsage = null;
      ctx.updatePlayback("workspace", null);
      ctx.log.write("info", "已切换账号", { count: ctx.accounts.list().length });
    } finally {
      ctx.connecting = false;
      if (ctx.switchingServer) { ctx.switchingServer = false; ctx.updateTray(); void ctx.win?.loadURL(DESKTOP_URL); }
    }
  }

  /** 从列表移除没有在使用的账号，并让服务器上的登录失效。本机的传输记录与同步列表保留，重新登录后可用。 */
  async function removeAccount(id: number) {
    const account = ctx.accounts?.get(id);
    if (!ctx.accounts || !account || id === ctx.accounts.active) throw new Error("请先切换到其他账号，或直接退出登录");
    if (account.cookies.length) {
      const jar = CookieJar.memory();
      await jar.replace(account.cookies);
      const upstream = createUpstream(ctx.ses, jar, ctx.activeServer, ctx.currentConnection);
      try {
        const me = await upstream("/api/auth/v1/me");
        if (me.ok) await upstream("/api/auth/v1/logout", { method: "POST", headers: { "x-csrf-token": String((await me.json() as { csrf_token?: unknown }).csrf_token ?? "") } });
      } catch { /* 离线时只从这台电脑移除，服务器上的登录到期后失效 */ }
    }
    const profile = path.join(app.getPath("userData"), "profiles", "default"), suffix = (account.slot && "-" + account.slot) + ".json";
    for (const name of ["platform-logins", "private-unlock"]) fs.rmSync(path.join(profile, name + suffix), { force: true });
    await session.fromPartition("persist:platform-x" + (account.slot && "-" + account.slot)).clearStorageData();
    ctx.login?.forget(account.username);
    await ctx.accounts.remove(id);
  }

  function checkServerChange() {
    if (ctx.changingStoreLocation) throw new Error("正在更换本机存储位置，请完成后再更换服务器地址。");
    if (ctx.transfers?.preparingSubmission) throw new Error("正在准备上传或下载，请完成后再更换服务器地址。");
    if (ctx.syncViews.some(view => view.pending)) throw new Error("还有文件没有同步到云端，请等待完成或先暂停文件夹同步，再更换服务器地址。");
    if (ctx.pending?.size) throw new Error("还有操作待同步。请先在「传输 → 待同步」处理，再更换服务器地址。");
    if (ctx.transfers?.fetches.hasUnfinished()) throw new Error("请先在「下载任务」处理未完成的本机任务，再更换服务器地址。");
    const tasks = ctx.transfers?.list();
    if (tasks?.opens.some(item => !item.encrypted || item.status === "uploading") || tasks?.downloads.some(task => task.status !== "done") || tasks?.uploads.some(task => task.status !== "done")) {
      throw new Error("请先在「传输」处理未完成的任务和用本机应用打开的文件，再更换服务器地址。");
    }
  }

  return {
    slotted,
    leaveWorkspace,
    switchAccount,
    removeAccount,
    checkServerChange,
  };
}
