// 设备诊断：只调用 preload 暴露的本机文件路径和生物识别接口。
const $ = id => document.getElementById(id);
const desk = window.tesseraDesktop;
const show = files => {
  $("paths").textContent = [...files].map(file => {
    const localPath = desk.pathForFile(file);
    return `${file.name}（${file.size} 字节） → ${localPath || "没有本机路径"}`;
  }).join("\n");
};
const drop = $("drop");
drop.addEventListener("dragover", event => { event.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", event => { event.preventDefault(); drop.classList.remove("over"); show(event.dataTransfer.files); });
$("pick").addEventListener("change", event => show(event.target.files));
$("leave").addEventListener("click", () => void desk.leaveDiagnose?.());
$("bio").addEventListener("click", async () => {
  const output = $("bioResult");
  const button = $("bio");
  output.className = "";
  output.textContent = "等待验证…";
  button.disabled = true;
  try {
    const result = await desk.biometric("验证 Tessera 桌面端的 Touch ID");
    output.className = result.ok ? "ok" : "err";
    output.textContent = result.ok ? "验证通过" : ({ unsupported: "当前系统不支持 Touch ID", unavailable: "这台电脑没有可用的 Touch ID", cancelled: "已取消或验证失败" })[result.reason] ?? "无法完成验证";
  } catch {
    output.className = "err";
    output.textContent = "未能测试 Touch ID，请重试。";
  } finally {
    button.disabled = false;
  }
});
$("env").textContent = `接口版本 ${desk.version} · 平台 ${desk.platform} · ${navigator.userAgent}`;
