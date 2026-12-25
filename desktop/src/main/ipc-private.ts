/** Touch ID 解锁私密空间的接口。 */
import { ipcMain, systemPreferences, type IpcMainInvokeEvent } from "electron";
import { BiometricUnlock } from "../biometric.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type PrivateIpcContext = {
  readonly biometric: BiometricUnlock | null;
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
    if (!ctx.biometric) throw new Error("这台电脑不能使用 Touch ID");
    return ctx.biometric.enable(typeof password === "string" ? password : "");
  });
  ctx.desktopHandle("private:biometric-disable", event => {
    ctx.biometric?.disable();
  });
  ctx.desktopHandle("private:biometric-unlock", async event => {
    if (!ctx.biometric) throw new Error("这台电脑不能使用 Touch ID");
    return ctx.biometric.unlock();
  });
  ipcMain.handle("biometric", async (event, reason: unknown) => {
    if (!ctx.fromDesktop(event) && !ctx.fromDiagnose(event)) throw new Error("不允许的调用");
    if (process.platform !== "darwin") return { ok: false, reason: "unsupported" };
    if (!systemPreferences.canPromptTouchID()) return { ok: false, reason: "unavailable" };
    try {
      await systemPreferences.promptTouchID(typeof reason === "string" && reason ? reason.slice(0, 100) : "解锁私密空间");
      return { ok: true };
    } catch {
      return { ok: false, reason: "cancelled" };
    }
  });
}
