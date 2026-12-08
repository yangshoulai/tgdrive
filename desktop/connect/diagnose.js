// M0 诊断页：手动验证本机路径与生物识别。只调用 preload 暴露的 tesseraDesktop。
const $ = id => document.getElementById(id);
const desk = window.tesseraDesktop;
const show = files => {
  $("paths").innerHTML = [...files].map(f => {
    const p = desk.pathForFile(f);
    return `<span class="${p ? "ok" : "err"}">${p ? "✓" : "✗"}</span> ${f.name}（${f.size} 字节）→ ${p || "没有本机路径"}`;
  }).join("\n");
};
const drop = $("drop");
drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); show(e.dataTransfer.files); });
$("pick").addEventListener("change", e => show(e.target.files));
$("bio").addEventListener("click", async () => {
  $("bioResult").textContent = "等待验证…";
  const r = await desk.biometric("验证 Tessera 桌面端的 Touch ID");
  $("bioResult").innerHTML = r.ok ? '<span class="ok">✓ 验证通过</span>' : `<span class="err">✗ ${({ unsupported: "当前系统不支持（Windows Hello 需要原生模块）", unavailable: "这台电脑没有可用的 Touch ID", cancelled: "已取消或验证失败" })[r.reason] ?? r.reason}</span>`;
});
$("env").textContent = `接口版本 ${desk.version} · 平台 ${desk.platform} · ${navigator.userAgent}`;
