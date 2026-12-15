/**
 * 下载并安装新版本（docs/desktop-client-design.md §8「自动更新」）。不依赖 Electron，electron-updater 由调用方注入。
 *
 * 哪个版本可以更新由 update.ts 决定（只看 desktop-v 标签、按通道挑选）；这里把 electron-updater 指向该版本的发布附件
 * （generic：https://github.com/<仓库>/releases/download/desktop-v<版本>/，里面有 latest-mac.yml／latest.yml），
 * 由它在后台下载、按 sha512 校验，用户点「重启并更新」时安装。
 * macOS：Squirrel.Mac 要求新版本满足当前版本的签名要求（designated requirement）；发布版用一张固定的自签名证书签名，
 * 打包时写入 self-update 标记。没有标记（本地构建、临时签名）或在只读位置运行时只提示并打开下载页。
 */
import type { ReleaseInfo } from "./update.js";

export type InstallPhase = "idle" | "downloading" | "ready" | "failed" | "manual";
export type InstallState = { phase: InstallPhase; version: string | null; percent: number; error: string | null };

/** electron-updater 的 AppUpdater 中用到的部分。 */
export type Updater = {
  autoDownload: boolean; autoInstallOnAppQuit: boolean; allowPrerelease: boolean; allowDowngrade: boolean;
  disableDifferentialDownload?: boolean;
  setFeedURL(options: { provider: "generic"; url: string; channel?: string }): void;
  checkForUpdates(): Promise<{ downloadPromise?: Promise<unknown> | null } | null>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

export type InstallerOptions = {
  /** 不能自动安装时的原因；可以时为 null。 */ unsupported: () => string | null;
  updater: () => Updater;
  /** 发布附件所在地址：默认 GitHub 的 releases/download/<标签>/。 */ feed: (release: ReleaseInfo) => string;
  changed: (state: InstallState) => void;
  /** 新版本已下载完成，可以重启安装。 */ ready: (version: string) => void;
  log?: (level: "info" | "warn" | "error", text: string) => void;
};

export function githubFeed(repository: string) {
  return (release: ReleaseInfo) => `https://github.com/${repository}/releases/download/desktop-v${release.version}/`;
}

export class UpdateInstaller {
  state: InstallState = { phase: "idle", version: null, percent: 0, error: null };
  private updater: Updater | null = null;
  private attempt = 0;

  constructor(private readonly options: InstallerOptions) {}

  /** 开始下载 release；已在下载或已下载好同一版本时不重复。 */
  async prepare(release: ReleaseInfo): Promise<InstallState> {
    if (this.state.version === release.version && (this.state.phase === "downloading" || this.state.phase === "ready")) return this.state;
    const attempt = ++this.attempt;
    const reason = this.options.unsupported();
    if (reason) {
      this.set({ phase: "manual", version: release.version, percent: 0, error: reason });
      return this.state;
    }
    const updater = this.attach();
    this.set({ phase: "downloading", version: release.version, percent: 0, error: null });
    this.options.log?.("info", `开始下载新版本 ${release.version}`);
    try {
      updater.setFeedURL({ provider: "generic", url: this.options.feed(release) });
      // 通道由 update.ts 决定，这里只读 latest*.yml；设置 channel 会顺带打开 allowDowngrade，所以不设。
      updater.allowPrerelease = true;
      updater.allowDowngrade = false;
      const result = await updater.checkForUpdates();
      // 下载在检查完成后独立运行。error 事件可能已报告失败，重试时也不能覆盖新状态。
      void result?.downloadPromise?.catch(error => {
        if (attempt === this.attempt && this.state.phase === "downloading") this.fail(error);
      });
    } catch (error) {
      if (attempt === this.attempt && this.state.phase === "downloading") this.fail(error);
    }
    return this.state;
  }

  /** 重启并安装已下载的版本。 */
  install(): boolean {
    if (this.state.phase !== "ready" || !this.updater) return false;
    this.options.log?.("info", `重启并安装 ${this.state.version}`);
    this.updater.quitAndInstall(true, true);
    return true;
  }

  private attach(): Updater {
    if (this.updater) return this.updater;
    const updater = this.options.updater();
    updater.autoDownload = true;
    // 用户没点「重启并更新」时，下次退出应用时安装，下次打开就是新版本。
    updater.autoInstallOnAppQuit = true;
    // 每个版本的附件在不同的发布下，取不到旧版本的 blockmap，直接完整下载。
    updater.disableDifferentialDownload = true;
    updater.on("download-progress", (progress: { percent?: number }) => {
      if (this.state.phase === "downloading") this.set({ percent: Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0))) });
    });
    updater.on("update-downloaded", (info: { version?: string }) => {
      const version = typeof info?.version === "string" ? info.version : this.state.version;
      this.set({ phase: "ready", version, percent: 100, error: null });
      this.options.log?.("info", `新版本 ${version} 已下载`);
      if (version) this.options.ready(version);
    });
    updater.on("update-not-available", () => {
      if (this.state.phase === "downloading") this.fail(new Error("发布中没有这个平台的安装包"));
    });
    updater.on("error", (error: unknown) => this.fail(error));
    this.updater = updater;
    return updater;
  }

  private fail(error: unknown) {
    if (this.state.phase === "ready") return;
    const message = error instanceof Error ? error.message : String(error);
    this.options.log?.("warn", `下载新版本失败：${message}`);
    this.set({ phase: "failed", percent: 0, error: describe(message) });
  }

  private set(patch: Partial<InstallState>) {
    this.state = { ...this.state, ...patch };
    this.options.changed(this.state);
  }
}

/** 把常见的失败原因换成用户能看懂的说明。 */
function describe(message: string) {
  if (/code signature|designated requirement|signature/i.test(message)) return "新版本的签名与当前版本不一致，请在下载页面手动安装";
  if (/EACCES|EPERM|read-only|permission/i.test(message)) return "没有权限替换应用，请把 Tessera 放到「应用程序」文件夹后重试，或在下载页面手动安装";
  if (/sha512|checksum/i.test(message)) return "下载的安装包校验失败，请稍后重试";
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|net::|network/i.test(message)) return "网络连接失败，请稍后重试";
  return `更新失败：${message.slice(0, 200)}`;
}
