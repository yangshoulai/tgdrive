import { ipcRenderer } from "electron";

// 单向接收显示文案，不向提示页开放桌面桥或任何上传能力。
ipcRenderer.on("image-host:feedback", (_event, rows: { label: string; message: string; percent?: number; tone: string }[], dark: boolean) => {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const template = document.querySelector("template")!;
  document.querySelector("main")!.replaceChildren(...rows.map(row => {
    const node = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    node.className = row.tone;
    node.querySelector("strong")!.textContent = row.message;
    node.querySelector("small")!.textContent = row.label;
    if (row.percent !== undefined) {
      node.querySelector("span")!.textContent = row.percent + "%";
      node.querySelector("progress")!.value = row.percent;
    }
    return node;
  }));
});
