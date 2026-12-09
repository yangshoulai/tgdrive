// 连接页：读取与保存服务器地址和代理。只通过 preload 暴露的 tesseraDesktop.connect 与主进程通信。
const $ = id => document.getElementById(id);
const api = window.tesseraDesktop.connect;

$("proxy").addEventListener("change", () => $("fixed").classList.toggle("hidden", $("proxy").value !== "fixed"));

api.get().then(config => {
  if (config.server) $("server").value = config.server;
  $("proxy").value = config.proxy.mode;
  if (config.proxy.mode === "fixed") {
    $("rules").value = config.proxy.rules;
    $("username").value = config.proxy.username ?? "";
    if (config.proxy.hasPassword) $("password").placeholder = "已保存";
    $("fixed").classList.remove("hidden");
  }
});

$("form").addEventListener("submit", async event => {
  event.preventDefault();
  $("error").textContent = "";
  $("submit").disabled = true;
  $("submit").textContent = "正在连接…";
  const mode = $("proxy").value;
  try {
    await api.save({ server: $("server").value, proxy: mode === "fixed" ? { mode, rules: $("rules").value, username: $("username").value, password: $("password").value } : { mode } });
  } catch (error) {
    $("error").textContent = String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    $("submit").disabled = false;
    $("submit").textContent = "连接";
  }
});
