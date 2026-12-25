/** 外部带来的内容：tessera:// 链接、抓取脚本的下载请求与剪贴板里的网址，等界面就绪后交给它。 */
import { app, BrowserWindow, clipboard, dialog, shell } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type AppConfig } from "../config.js";
import { findLink, parseLink, sameServer, type DesktopLink } from "../links.js";
import { GrabberHandoff } from "../grabber-handoff.js";
import { MainLog } from "../diagnostics.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type DeepLinksContext = {
  readonly log: MainLog;
  readonly config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly activeServer: () => string | null;
  readonly showWindow: () => void;
  readonly isDesktopPath: (pathname: string) => boolean;
};

export function createDeepLinks(ctx: DeepLinksContext) {

  // tessera:// 链接（§4.9 [2]）：macOS 经 open-url（冷启动时在就绪前到达），Windows 经命令行参数（首次启动与 second-instance）。
  // 就绪前收到的先记下，创建窗口后再处理；交给页面的链接由页面挂载或收到通知后取走（shell:take-link）。
  let earlyLink: DesktopLink | null = null;
  let readyLink: DesktopLink | { kind: "conversation"; id: string } | null = null;
  let grabberLink: { link: Extract<DesktopLink, { kind: "download" }>; until: number } | null = null;
  let grabberTimer: ReturnType<typeof setTimeout> | undefined;
  let grabberSupported = false;
  function clearGrabberLink() {
    clearTimeout(grabberTimer);
    grabberTimer = undefined;
    grabberLink = null;
  }
  const grabber = new GrabberHandoff({
    // 等已登录的新界面主动声明支持，避免脚本提示成功后由旧界面丢弃参数。
    ready: () => app.isReady() && Boolean(ctx.win) && grabberSupported,
    unavailable: () => ctx.log.write("warn", "无法监听抓取脚本的本机交接端口"),
    deliver: link => {
      if (!sameServer(link.server, ctx.activeServer()) || grabberLink) return false;
      grabberLink = { link, until: Date.now() + 60_000 };
      grabberTimer = setTimeout(clearGrabberLink, 60_000);
      grabberTimer.unref();
      ctx.showWindow();
      const contents = ctx.win?.webContents;
      if (contents && ctx.isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:link-available");
      return true;
    },
  });
  app.on("open-url", (event, url) => { event.preventDefault(); receiveLink(url); });
  app.on("second-instance", (_event, argv) => {
    const link = findLink(argv);
    if (link) receiveLink(link);
    else if (ctx.win) ctx.showWindow();
  });
  { const initial = findLink(process.argv); if (initial) receiveLink(initial); }

  // 已经提示过的剪贴板网址（只存摘要，最多 50 个），同一网址只提示一次，重启后也不再提示。
  const clipboardFile = () => path.join(app.getPath("userData"), "profiles", "default", "clipboard-seen.json");
  const clipboardDigests = new Set<string>();
  const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
  { try { for (const item of JSON.parse(fs.readFileSync(clipboardFile(), "utf8")) as string[]) clipboardDigests.add(item); } catch { /* 没有记录 */ } }
  const clipboardSeen = (url: string) => clipboardDigests.has(digest(url));
  function rememberClipboard(url: string) {
    clipboardDigests.add(digest(url));
    const list = [...clipboardDigests].slice(-50);
    try { fs.mkdirSync(path.dirname(clipboardFile()), { recursive: true }); fs.writeFileSync(clipboardFile(), JSON.stringify(list)); } catch { /* 下次再写 */ }
  }
  /** 剪贴板里是一个 http(s) 网址时返回它（去掉首尾空白），否则 null。 */
  async function clipboardUrl() {
    const text = (await clipboard.readText()).trim();
    if (!text || text.length > 4096 || /\s/.test(text)) return null;
    try { const url = new URL(text); return url.protocol === "https:" || url.protocol === "http:" ? text : null; } catch { return null; }
  }
  /**
   * direct：从菜单栏点的，直接打开新建表单；否则在窗口里显示一条可关闭的提示。
   * 先暂存再通知页面来取（启动时窗口获得焦点早于页面挂载，直接发送会丢）。
   */
  let clipOffer: { url: string; direct: boolean } | null = null;
  function offerClipboard(url: string, direct: boolean) {
    clipOffer = { url, direct };
    const contents = ctx.win?.webContents;
    if (contents && ctx.isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:clipboard-available");
  }

  function receiveLink(raw: string) {
    const link = parseLink(raw);
    if (!link) { console.warn("忽略无法识别的 tessera:// 链接"); return; }
    if (link.kind === "download-handoff") {
      grabber.register(link);
      if (ctx.win) ctx.showWindow();
      return;
    }
    if (!app.isReady() || !ctx.win) { earlyLink = link; return; }
    void deliverLink(link);
  }

  async function deliverLink(link: DesktopLink) {
    ctx.showWindow();
    if (!ctx.config.server) {
      await dialog.showMessageBox(ctx.win!, { type: "info", message: "还没有连接服务器", detail: "先在连接页填写服务器地址并登录，再打开这个链接。", buttons: ["好"] });
      return;
    }
    if (!sameServer(link.server, ctx.config.server)) {
      const browser = link.kind === "share" ? `${link.server}/s/${link.token}` : null;
      const { response } = await dialog.showMessageBox(ctx.win!, {
        type: "info", message: "这个链接来自另一个服务器",
        detail: `链接指向 ${link.server}，Tessera 当前连接的是 ${ctx.config.server}。同时连接多个服务器以后支持。`,
        buttons: browser ? ["在浏览器中打开", "好"] : ["好"], defaultId: 0, cancelId: browser ? 1 : 0,
      });
      if (browser && response === 0) void shell.openExternal(browser);
      return;
    }
    readyLink = link;
    const contents = ctx.win?.webContents;
    if (contents && ctx.isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:link-available");
  }

  return {
    get earlyLink() { return earlyLink; },
    set earlyLink(value) { earlyLink = value; },
    get readyLink() { return readyLink; },
    set readyLink(value) { readyLink = value; },
    get grabberLink() { return grabberLink; },
    get grabberSupported() { return grabberSupported; },
    set grabberSupported(value) { grabberSupported = value; },
    clearGrabberLink,
    grabber,
    clipboardSeen,
    rememberClipboard,
    clipboardUrl,
    get clipOffer() { return clipOffer; },
    set clipOffer(value) { clipOffer = value; },
    offerClipboard,
    deliverLink,
  };
}
