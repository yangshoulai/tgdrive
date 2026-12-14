// 助手使用的对象键只交给服务器接口，绝不能拼接成本机路径。
import type { Upstream } from "./engine/keys.js";

export function normalPath(value: unknown, root = ""): value is string {
  if (typeof value !== "string" || value.length > 4096 || value.startsWith("/") || /[\\\0]/.test(value)
      || value.startsWith(".tgdrive/") || /^[a-z]:/i.test(value) || !value.startsWith(root)) return false;
  return !value || !value.replace(/\/$/, "").split("/").some(part => !part || part === "." || part === "..");
}

// shell.openPath 会按系统关联启动程序或解析快捷方式。助手仅能申请打开文档类临时副本，手动下载不受影响。
export function checkAssistantOpen(name: string) {
  if (/\.(?:exe|com|msi|msp|scr|pif|cpl|msc|hta|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|lnk|url|scf|app|command|workflow|scpt|applescript|pkg|webloc|desktop|appimage|sh|bash|zsh|jar)$/i.test(name))
    throw new Error("助手不能直接启动程序、脚本或快捷方式。请先下载并自行检查文件。");
}

export async function verifiedFiles(upstream: Upstream, value: unknown, current: () => boolean) {
  if (!Array.isArray(value) || value.length > 5000) throw new Error("文件列表不正确");
  const files = value.map(item => {
    if (!normalPath(item?.path) || !item.path || item.path.endsWith("/") || typeof item.etag !== "string" || !item.etag)
      throw new Error("请指定当前账号的普通文件");
    return { path: item.path as string, etag: item.etag as string, size: Number(item.size) };
  });
  // 复用按当前会话批量查询对象版本的接口。整批验证完成前不修改本机状态。
  for (let i = 0; i < files.length; i += 200) {
    if (!current()) throw new Error("账号已切换");
    const batch = files.slice(i, i + 200);
    const response = await upstream("/api/user/v1/thumbnail/status", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ paths: batch.map(file => file.path) }) });
    if (!response.ok) { await response.body?.cancel(); throw new Error("无法确认当前账号的文件"); }
    const result = await response.json() as { files?: Record<string, { etag: string; size: number }> };
    for (const file of batch) {
      const row = result.files?.[file.path];
      if (!row || row.etag !== file.etag || row.size !== file.size || !Number.isSafeInteger(row.size) || row.size < 0)
        throw new Error("文件不存在或版本已变化，请重新查询");
    }
  }
  if (!current()) throw new Error("账号已切换");
  return files;
}
