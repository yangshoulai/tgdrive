/** 用 Touch ID／Windows Hello 解锁私密空间与登录的接口。 */
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { BiometricUnlock } from "../biometric.js";
import type { BiometricLogin } from "../biometric-login.js";
import { guardedHandle } from "../ipc.js";
import type { Verifier } from "../verifier.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type PrivateIpcContext = {
  readonly biometric: BiometricUnlock | null;
  readonly login: BiometricLogin | null;
  readonly verifier: Verifier;
  readonly fromWorkspace: (event: IpcMainInvokeEvent) => boolean;
  readonly fromDesktop: (event: IpcMainInvokeEvent) => boolean;
  readonly fromDiagnose: (event: IpcMainInvokeEvent) => boolean;
  readonly desktopHandle: <A extends unknown[], R>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => R) => void;
};

export function registerPrivateIpc(ctx: PrivateIpcContext) {
  ctx.desktopHandle("private:biometric-status", async event => {
    return ctx.biometric ? ctx.biometric.status() : { supported: false, enabled: false };
  });
  ctx.desktopHandle("private:biometric-offer", async (event, password: unknown) => {
    return typeof password === "string" && ctx.biometric ? ctx.biometric.offer(password) : false;
  });
  ctx.desktopHandle("private:biometric-enable", async (event, password: unknown) => {
    if (!ctx.biometric) throw new Error("应用还没有准备好，请稍后重试");
    return ctx.biometric.enable(typeof password === "string" ? password : "");
  });
  ctx.desktopHandle("private:biometric-disable", event => {
    ctx.biometric?.disable();
  });
  ctx.desktopHandle("private:biometric-unlock", async event => {
    if (!ctx.biometric) throw new Error("应用还没有准备好，请稍后重试");
    return ctx.biometric.unlock();
  });
  ipcMain.handle("biometric", async (event, reason: unknown) => {
    if (!ctx.fromDesktop(event) && !ctx.fromDiagnose(event)) throw new Error("不允许的调用");
    if (!await ctx.verifier.available()) return { ok: false, reason: "unavailable" };
    return await ctx.verifier.verify(typeof reason === "string" && reason ? reason.slice(0, 100) : "解锁私密空间") ? { ok: true } : { ok: false, reason: "cancelled" };
  });
  // 登录（外壳 v67）：页面只看得到邮箱，密码不回到页面。登录页只在主窗口；开关在设置窗口。
  const ready = () => { if (!ctx.login) throw new Error("应用还没有准备好，请稍后重试"); return ctx.login; };
  const text = (value: unknown, limit: number) => { if (typeof value !== "string" || value.length > limit) throw new Error("参数不正确"); return value; };
  ctx.desktopHandle("login:biometric-status", () => ctx.login ? ctx.login.status() : { supported: false, enabled: false });
  ctx.desktopHandle("login:biometric-enable", (_event, password: unknown) => ready().enable(text(password, 1024)));
  ctx.desktopHandle("login:biometric-disable", () => ready().disable());
  const workspace = guardedHandle(ctx.fromWorkspace);
  workspace("login:biometric-list", () => ctx.login ? ctx.login.list() : []);
  workspace("login:biometric-offer", (_event, password: unknown) => ready().offer(text(password, 1024)));
  workspace("login:biometric-login", (_event, username: unknown, remember: unknown) => ready().login(text(username, 320), remember !== false));
  workspace("login:biometric-forget", (_event, username: unknown) => ready().forget(text(username, 320)));
}
