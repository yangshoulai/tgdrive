import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("reader", {
  receive(fn: (value: unknown) => void) { ipcRenderer.on("extract", (_, value) => fn(value)); },
  reply(value: unknown) { ipcRenderer.send("extracted", value); },
});
