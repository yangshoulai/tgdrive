/** 设置窗口的分区目录与搜索。 */
import { type IconName } from "../ui";
import { assistantFolders, biometricLabel, biometricLogin, folderSync, smartIndex, type AppSettings } from "./native";

export const SETTINGS_GROUPS: { label: string; items: { key: string; label: string; icon: IconName }[] }[] = [
  { label: "应用", items: [
    { key: "general", label: "通用", icon: "settings" },
    { key: "appearance", label: "外观", icon: "palette" },
    { key: "notifications", label: "通知", icon: "bell" },
  ] },
  { label: "文件与传输", items: [
    ...(folderSync ? [{ key: "sync", label: "文件夹同步", icon: "refresh" as const }] : []),
    { key: "storage", label: "本机存储", icon: "hardDrive" },
    { key: "transfers", label: "下载与传输", icon: "download" },
    { key: "image-host", label: "文件外链", icon: "link" as const },
  ] },
  ...(smartIndex || assistantFolders ? [{ label: "搜索与助手", items: [
    ...(smartIndex ? [{ key: "index", label: "智能索引", icon: "search" as const }] : []),
    ...(assistantFolders ? [{ key: "assistant", label: "文件助手", icon: "sparkle" as const }] : []),
  ] }] : []),
  { label: "连接", items: [
    { key: "network", label: "服务器连接", icon: "server" },
    { key: "proxy", label: "网络代理", icon: "globe" },
    { key: "platforms", label: "平台账号", icon: "at" },
  ] },
  { label: "Tessera 账号", items: [
    { key: "account", label: "账号", icon: "user" },
    { key: "keys", label: "访问密钥", icon: "key" },
    { key: "private", label: "私密空间", icon: "lock" },
  ] },
  { label: "支持", items: [{ key: "performance", label: "性能与诊断", icon: "pulse" as const }, { key: "advanced", label: "帮助与关于", icon: "info" }] },
];

export const SECTIONS = SETTINGS_GROUPS.flatMap(group => group.items);

// 只索引静态标签，不搜索或保存用户输入、路径和账号值。第二列是可选的同义词。
const SEARCH_ITEMS: Record<string, [string, string?][]> = {
  general: [["关闭窗口时", "托盘 菜单栏 退出"], ["开机时启动", "自启动"], ["在状态栏显示 CPU 和内存占用", "资源用量"], ["提示下载剪贴板中的链接", "复制"]],
  appearance: [["主题", "深色 浅色 暗色 系统"], ["列表密度", "紧凑 行高"]],
  notifications: [["文件传输完成"], ["下载任务完成"], ["任务失败"], ["本机修改待上传"], ["文件助手"]],
  assistant: [["允许查看的本机文件夹", "授权 权限 目录 电脑"], ["允许其他 AI 应用读取", "MCP Claude Cursor 知识库 连接"]],
  index: [["分析范围", "文件夹 搜索 正文"],["中文搜图", "模型 相似图片"],["资源限制", "线程 电池"],["运行诊断","索引 核对 检索 重试 耗时"] as [string,string]],
  sync: [["启用文件夹同步", "双向 备份 电脑之间 目录"]],
  storage: [["预览时自动保存", "缓存 离线"], ["私密文件也保存到本机"], ["最多占用", "容量 上限"], ["下载连接数", "并发 分片"], ["存储位置", "搬移 路径"]],
  transfers: [["下载位置", "目录 路径"], ["每次询问保存位置"], ["下载限速", "速度"], ["上传限速", "速度"], ["有任务时阻止电脑睡眠", "休眠"]],
  "image-host": [["外链目录", "剪贴板 图床"], ["记录类型", "图片 视频 文档 压缩包 音频 代码"], ["记录数量"], ["记录剪贴板", "最近复制"], ["链接格式"]],
  network: [["当前服务器", "编辑连接 地址"], ["连接状态", "重连"]],
  proxy: [["使用代理服务器", "代理端口 SOCKS HTTP PAC"]],
  account: [["登录方式", "邮箱 密码"], ["通行密钥", "passkey"], ["私密空间", "自动锁定时间"], ["Telegram", "机器人 绑定"]],
  private: [["锁屏或睡眠时锁定", "休眠"]],
  performance: [["内存趋势", "释放 内存明细 CPU"], ["高级诊断", "P95 延迟 卡顿 封面 读取 预览"]],
  advanced: [["硬件加速", "GPU 显卡"], ["重置应用", "清空数据 卸载 删除索引 模型"]],
};

export function searchSettings(query: string, settings: AppSettings) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return SECTIONS.flatMap(section => {
    const items: [string, string?][] = [[section.label], ...(SEARCH_ITEMS[section.key] ?? [])];
    if (section.key === "private" && settings.biometricSupported) items.push([`用 ${biometricLabel} 解锁`, "指纹 面容 PIN"]);
    if (section.key === "account" && biometricLogin && settings.biometricSupported) items.push([`用 ${biometricLabel} 登录`, "指纹 面容 PIN 免密码"]);
    if (section.key === "storage") items.push(["本机占用", "清理 日志 临时文件 缓存"]);
    if (section.key === "platforms") items[0][1] = "YouTube X Cookies";
    if (section.key === "keys") items[0][1] = "S3 API";
    if (section.key === "account") items[0][1] = "头像 昵称";
    if (section.key === "advanced") items.push(["检查新版本", "更新"]);
    if (section.key === ("performance"))
      items.push(["导出诊断信息", "日志"]);
    return items.filter(([label, aliases]) => {
      const haystack = [section.label, label, aliases].join(" ").toLowerCase();
      return words.every(word => haystack.includes(word));
    }).map(([label]) => ({ section, label }));
  });
}
