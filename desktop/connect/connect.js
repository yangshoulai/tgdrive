// 连接页只经 preload 与主进程通信。连接失败时保留用户输入和原连接。
const $ = id => document.getElementById(id);
const api = window.tesseraDesktop.connect;
const form = $("form");
const fields = $("fields");
const serverInput = $("server");
const rulesInput = $("rules");
const submit = $("submit");
const cancel = $("cancel");
const advanced = $("advanced");
const proxySelect = $("proxy");
const proxyModeLabel = $("proxy-mode-label");
let existing = false;
let busy = false;
let fitToContent;

function display(id, message) {
  const element = $(id);
  element.textContent = message;
  element.hidden = !message;
}

function renderProxy() {
  $("fixed").hidden = proxySelect.value !== "fixed";
  if (!existing) proxyModeLabel.textContent = proxySelect.selectedOptions[0]?.textContent ?? "";
  if (proxySelect.value !== "fixed") clearFieldError(rulesInput);
  fitToContent?.();
}

function fitEditor() {
  if (!api.fitEditor) return;
  const titlebar = document.querySelector(".dk-auth-titlebar");
  const heading = document.querySelector(".dk-connection-heading");
  const body = document.querySelector(".dk-connection-body");
  const footer = document.querySelector(".dk-connection-footer");
  let lastHeight = 0;
  let lastViewport = 0;
  let canShrink = false;
  const fit = () => {
    if (document.hidden) return;
    const padding = getComputedStyle(body);
    const inset = parseFloat(padding.paddingBlockStart) + parseFloat(padding.paddingBlockEnd);
    const height = Math.ceil([titlebar, heading, fields, footer].reduce((total, element) => total + element.getBoundingClientRect().height, inset));
    if (height === lastHeight && innerHeight === lastViewport) return;
    lastHeight = height;
    lastViewport = innerHeight;
    // 初始窗口已按代理模式给定高度，避免在 macOS 刚挂载附属窗口时提前收缩。
    if (height > innerHeight + 1 || canShrink && height < innerHeight - 1) api.fitEditor(height, innerHeight);
  };
  const observer = new ResizeObserver(fit);
  for (const element of [titlebar, heading, fields, footer]) observer.observe(element);
  fitToContent = () => {
    canShrink = true;
    fit();
  };
  fit();
}

function clearFieldError(input) {
  if (!input.hasAttribute("aria-invalid")) return;
  input.removeAttribute("aria-invalid");
  display("error", "");
}

serverInput.addEventListener("input", () => clearFieldError(serverInput));
rulesInput.addEventListener("input", () => clearFieldError(rulesInput));
proxySelect.addEventListener("change", renderProxy);

api.get().then(config => {
  existing = Boolean(config.server);
  if (existing) {
    document.body.dataset.mode = "edit";
    document.title = $("heading").textContent = "服务器连接";
    $("intro").textContent = "更换服务器后需要重新登录。";
    advanced.replaceWith($("proxy-fields"));
    serverInput.value = config.server;
    cancel.hidden = false;
    submit.textContent = "测试并保存";
  }
  const proxy = config.proxy;
  proxySelect.value = proxy.mode;
  if (proxy.mode === "fixed") {
    rulesInput.value = proxy.rules;
    $("bypass").value = proxy.bypass ?? "";
    $("username").value = proxy.username ?? "";
    if (proxy.hasPassword) $("password").placeholder = "已保存";
  }
  renderProxy();
  submit.disabled = false;
  if (existing) fitEditor();
}).catch(() => display("error", "无法读取连接设置，请关闭窗口后重试。"));

cancel.addEventListener("click", () => {
  if (busy) return;
  void api.cancel().catch(() => display("error", "无法关闭连接设置，请重试。"));
});
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && existing && !busy) cancel.click();
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (busy || submit.disabled) return;
  fitToContent?.();
  display("error", "");
  serverInput.removeAttribute("aria-invalid");
  rulesInput.removeAttribute("aria-invalid");
  const server = serverInput.value.trim(), mode = proxySelect.value;
  if (!server) {
    display("error", "请填写服务器地址。");
    serverInput.setAttribute("aria-invalid", "true");
    serverInput.focus();
    return;
  }
  if (mode === "fixed" && !rulesInput.value.trim()) {
    display("error", "请填写代理地址。");
    if (!existing) advanced.open = true;
    rulesInput.setAttribute("aria-invalid", "true");
    rulesInput.focus();
    return;
  }
  const focusedControl = form.contains(document.activeElement) ? document.activeElement : submit;
  const controls = form.querySelectorAll("button, input, select");
  busy = true;
  fields.setAttribute("aria-busy", "true");
  for (const element of controls) element.disabled = true;
  display("status", "正在测试连接…");
  try {
    const proxy = mode === "fixed" ? { mode, rules: rulesInput.value, bypass: $("bypass").value, username: $("username").value, password: $("password").value } : { mode };
    await api.save({ server, proxy });
  } catch (error) {
    const message = String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    display("error", message);
  } finally {
    busy = false;
    fields.removeAttribute("aria-busy");
    display("status", "");
    for (const element of controls) element.disabled = false;
    if (!$("error").hidden && document.activeElement === document.body) focusedControl.focus({ preventScroll: true });
  }
});
