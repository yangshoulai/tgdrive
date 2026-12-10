// build-connect.mjs 打包时注入共用的 accentProperties。
// 首帧从主进程读取主题和系统强调色，随后响应它们的变化。
const desktop = window.tesseraDesktop;
const root = document.documentElement;
const appearance = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => { root.dataset.theme = appearance.matches ? "dark" : "light"; };
const applyAccent = color => {
  for (const [name, value] of accentProperties(color)) root.style.setProperty(name, value);
};
root.dataset.platform = desktop.platform === "darwin" ? "mac" : desktop.platform === "win32" ? "win" : "other";
applyTheme();
applyAccent(desktop.connect.initialAccent());
appearance.addEventListener("change", applyTheme);
desktop.onAccent(applyAccent);
