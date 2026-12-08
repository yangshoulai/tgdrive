// 预加载脚本：只向页面暴露白名单接口 window.tesseraDesktop（docs/desktop-client-design.md §7.7）。
// 沙箱中的预加载脚本必须是 CommonJS，所以用 .cts 编译为 preload.cjs。
import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("tesseraDesktop", {
  /** 接口版本：桌面界面按它做特性检测，兼容较旧的应用外壳。 */
  version: 1,
  platform: process.platform,
  /** 拖入或选择的文件对应的本机路径；不是本机文件时为空字符串。 */
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  /** 生物识别验证（M0：仅 macOS Touch ID）。 */
  biometric: (reason: string) => ipcRenderer.invoke("biometric", reason) as Promise<{ ok: boolean; reason?: string }>,
  connect: {
    get: () => ipcRenderer.invoke("connect:get"),
    save: (value: unknown) => ipcRenderer.invoke("connect:save", value),
    open: () => ipcRenderer.invoke("connect:open"),
  },
});
