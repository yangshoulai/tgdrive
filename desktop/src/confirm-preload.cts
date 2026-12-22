import { ipcRenderer } from "electron";

type Question = { title: string; detail: string; items?: { label: string; text: string }[]; accept?: string };
const theme = (dark: boolean) => { document.documentElement.dataset.theme = dark ? "dark" : "light"; };

ipcRenderer.on("confirm:theme", (_event, dark: boolean) => theme(dark));
// 不向页面开放任何接口：文案一律写成纯文本，只有用户真实的点击和按键才算数。
ipcRenderer.once("confirm:show", (_event, question: Question, dark: boolean) => {
  theme(dark);
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  $("title").textContent = question.title;
  $("detail").textContent = question.detail;
  const list = $("items");
  list.hidden = !question.items?.length;
  for (const item of question.items ?? []) {
    const name = document.createElement("dt"), text = document.createElement("dd");
    name.textContent = item.label; text.textContent = item.text;
    list.append(name, text);
  }
  const accept = $<HTMLButtonElement>("accept"), cancel = $<HTMLButtonElement>("cancel");
  accept.textContent = question.accept ?? "允许";
  // 刚弹出时的点击和按键可能是冲着别处来的，不当作同意。
  const shown = performance.now();
  accept.addEventListener("click", event => { if (event.isTrusted && performance.now() - shown > 400) ipcRenderer.send("confirm:answer", true); });
  cancel.addEventListener("click", event => { if (event.isTrusted) ipcRenderer.send("confirm:answer", false); });
  addEventListener("keydown", event => { if (event.isTrusted && event.key === "Escape") ipcRenderer.send("confirm:answer", false); });
  cancel.focus({ preventScroll: true });
  // 按完整内容测量：窗口撑开前的高度限制会带出滚动条，让文字提前换行。
  const box = $("dialog");
  box.style.maxHeight = "none";
  const height = Math.ceil(box.getBoundingClientRect().height);
  box.style.maxHeight = "";
  ipcRenderer.send("confirm:size", height);
});
