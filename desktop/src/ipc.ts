import { ipcMain, type IpcMainInvokeEvent } from "electron";

/**
 * 只接受指定来源的 IPC 处理器（docs/desktop-client-design.md §7.2）：来源不符时抛出「不允许的调用」，处理函数不会执行。
 * 例如 guardedHandle(fromDesktop) 只接受桌面页面（https://tessera.localhost/desktop/…）的调用。
 * 需要更细的条件（指定窗口、参数类型）时，在处理函数里继续校验。
 */
export function guardedHandle(allow: (event: IpcMainInvokeEvent) => boolean) {
  return <A extends unknown[], R>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => R) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!allow(event)) throw new Error("不允许的调用");
      return run(event, ...(args as A));
    });
}
