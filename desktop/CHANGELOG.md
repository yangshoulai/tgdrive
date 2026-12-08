# Tessera 桌面端更新记录

桌面端独立发版，标签为 `desktop-v<版本>`，版本号的唯一来源是 `desktop/package.json`（见 `docs/desktop-client-design.md` §8）。

## 未发布

- 应用外壳：固定虚拟地址 `https://tessera.localhost`、本机网关与 Cookie 罐（修改服务器地址后登录状态保留）、连接页与代理设置。
- 桌面界面：侧栏、工具栏、状态栏、文件列表与网格、框选、拖动移动、信息面板、分享、原生右键菜单与菜单栏命令、助手栏；其余页面先复用网页组件。
- 菜单栏（托盘）图标，关闭窗口时缩到菜单栏。
- 安装包：macOS dmg（Apple 芯片与 Intel，未签名），Windows 安装程序。
