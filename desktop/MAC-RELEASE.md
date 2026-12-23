# macOS 发布排队兜底

GitHub Actions 正常发布 macOS 和 Windows。若 macOS 作业创建后满 5 分钟仍在排队，已配置的发布机会自动从同一提交构建 Apple 芯片和 Intel 版本。Windows 与 Docker 工作流独立运行。云端 macOS 作业保留，任一方先完成即可发布。

## 发布机配置

使用登录中的 Mac，在维护者的常用仓库里执行。需要 Node.js 22.12 或以上、npm、Git、GitHub CLI 和已安装的签名版 `/Applications/Tessera.app`。先通过 `gh auth login` 登录有发布权限的账号。证书目录放在仓库外，包含已有的 `tessera-signing.p12` 和 `tessera-signing.password`，不要重新生成。

```sh
node desktop/scripts/install-mac-fallback.mjs "/原发布证书所在目录"
launchctl print "gui/$(id -u)/app.tessera.release-fallback"
tail -n 40 "$HOME/Library/Application Support/TesseraRelease/release.log"
```

安装程序复制脚本快照，记录当前仓库目录、Node 路径、证书目录及已安装应用的公开签名指纹。仅继承不带账号密码的本机 HTTP／HTTPS 代理地址。普通桌面用户不需要安装。发布脚本、仓库位置、Node 路径或本机代理变化后，在无发布运行时重新安装。可用以下命令停用，证书和历史记录会保留。

```sh
node desktop/scripts/install-mac-fallback.mjs --uninstall
```

## 自动触发

- 登录后由用户级 LaunchAgent 每 30 秒检查一次。Mac 关机、睡眠、退出登录或无法联网时由云端继续处理。正常发布仍按原流程推送标签并发布 GitHub Release。
- 检查 24 小时内本仓库的 `desktop-v*` 标签，要求版本号匹配、提交出现在本机 HEAD 最近 500 条提交操作记录内，且该版本的工作流已使用共用上传脚本。不会自动拉取远端代码，也不会替旧工作流补包。
- 核对 `desktop.yml` 的 release 事件、标签、提交及 macOS 作业。按作业的 `created_at` 计时，触发前再次确认仍在排队。已开始执行、已结束和手动构建均不触发，但附件没传齐时每 2 分钟再查一次：云端失败后重跑又排不到机器，同样按 5 分钟兜底。正常情况下，从排队起约 5 分至 5 分 30 秒开始兜底。
- 从 Git 提交导出源码，在独立目录运行 `npm ci`、编译、准备 FFmpeg 并用临时钥匙串签名。签名要求必须与安装时记录的一致。云端正常执行测试与网关自检。本地构建和上传最多尝试 3 轮。

## 防止重复上传

两端使用 `publish-mac.mjs`。若 9 个 macOS 附件已经齐全，直接结束。否则两端都先上传同名的 Apple 芯片 ZIP 的 blockmap，利用 [GitHub 拒绝同名附件](https://docs.github.com/en/rest/releases/assets#upload-a-release-asset) 保证只有一方能继续。上传者把该 Release 的编号记录在本次构建目录的 `.mac-upload-owner`，不会把它上传到 Release。另一端只等待读回结果，最长 15 分钟。macOS 上传禁止覆盖，更新清单 `latest-mac.yml` 最后上传。

上传失败时，原构建会核对已有附件的 SHA-256 后继续。若出现残缺附件或校验冲突，请先检查日志和 GitHub Release。只有原上传者可从保留的原构建目录补传，不能混入另一次构建。原构建已丢失且附件未传齐时，优先发布新版本。不要移动已发布标签。

```sh
node desktop/scripts/publish-mac.mjs "desktop-v<版本号>" "/原构建目录/desktop/release"
```

发布机的状态与未完成的构建在 `~/Library/Application Support/TesseraRelease/state/`。成功后移除自动创建的临时构建目录，保留检查记录。`launchctl print` 输出中的 `last exit code = 0`表示上次检查正常结束，两次检查之间进程不会常驻。
