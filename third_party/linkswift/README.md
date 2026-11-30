# 内置 LinkSwift 取链适配

Tessera 资源抓取脚本的九个网盘适配器改编自 [LinkSwift](https://github.com/hmjz100/LinkSwift)，作者为油小猴、hmjz100。上游脚本标注 `AGPL-3.0-or-later`；完整文本见 [LICENSE](LICENSE)。

当前基线为开发版 1.1.4，提交 [`8ec812da153f1cf02957d6c8b5ea3cb4ec85e003`](https://github.com/hmjz100/LinkSwift/commit/8ec812da153f1cf02957d6c8b5ea3cb4ec85e003)，适配日期 2026-11-30。首次引入的基线为 `8283da03`，涵盖 123 云盘 v2 API、夸克取链和光鸭云盘。文件路径、SHA-256 和函数对应关系见 [UPSTREAM.json](UPSTREAM.json)。

`upstream.user.js` 是未经修改的原始快照，仅用于溯源和更新比对，**不安装、不加载、不执行**。实际运行代码位于 `userscripts/tessera-grabber.user.js` 的「内置网盘适配」区域；用户仍只安装该单文件，无构建步骤、无运行时 CDN 依赖。

## 支持范围

| 网盘 | 我的网盘 | 分享页 |
| --- | --- | --- |
| 百度网盘 | 支持，首次需用户在百度页面确认 OAuth 授权 | 复用已打开并完成提取码验证的分享列表 |
| 阿里云盘 | 列表／网格视图选择文件 | 先转存至自己的网盘，再从「打开我的网盘」进入自盘选择 |
| 中国移动云盘 | 支持 | 先转存至自己的网盘 |
| 天翼云盘 | 支持 | 复用已打开的文件列表或单文件详情 |
| 迅雷云盘 | 支持 | 先转存至自己的网盘 |
| 光鸭云盘 | 支持 | 使用分享令牌取链 |
| 夸克网盘 | 支持 | 使用 stoken、share_fid_token 与 __pugs |
| UC 网盘 | 支持 | 使用 stoken 与 share_fid_token |
| 123 云盘 | 使用 v2 下载接口 | 使用 v2 分享下载接口 |

“支持”表示已实现相应页面状态读取和接口适配，并通过不联网的模拟回归。网盘页面结构、接口、会员权限、流量额度、来源 IP、Cookie 和签名链接有效期以服务商为准。脚本允许批量勾选并自动分批提交。百度、夸克、UC 的自盘与分享页，以及阿里、123、天翼、迅雷的自盘，可以在树形列表里挑选文件夹内容并保留目录结构。移动和光鸭请打开文件夹后选择文件。

## 与上游的差异

- 迁入文件选择、请求签名、取链和结果处理；不迁入 jQuery、SweetAlert2、页面美化、本地分块下载、其他下载器或初始化协议界面。
- 0.16.1 保留 `@inject-into content`，页面状态不可见时通过一次性页面脚本读取白名单文件字段，再从共享 DOM 属性取回 JSON；不向页面暴露 GM、Tessera 设置、密钥或网络代理。优先使用管理器的 `GM_addElement`，Userscripts 无此 API 时使用 DOM 创建脚本；页面策略阻止读取时明确报错。React 读取覆盖组件 state、多个列表容器及阿里网格，测试将页面与脚本放在不同 VM 环境。
- 通过 Tessera 的 GM 兼容层发起来源请求，兼容同步 GM 与异步 GM；来源请求不携带 Tessera 密钥，下载任务只使用原有访问密钥接口。来源 OAuth、刷新令牌不作为下载请求头转交服务器。
- 0.17.0 起取链方式与上游对齐：取链请求使用上游的客户端身份（百度自盘 `pan.baidu.com`，夸克、UC、123 的 PC 客户端 User-Agent 与 `Sec-Ch-Ua`，其余网盘保持浏览器身份），Origin／Referer 为网盘站点；按上游的批量与节奏取链（夸克／UC 每请求 15 个文件、百度自盘 50 个、阿里 3 路并行、其余 15 路并行、百度分享逐个，批间 1 秒）；接口返回错误状态时仍读取服务商的代码与说明，并沿用上游对常见代码的提示。差异：多文件请求失败时逐个重试，避免一个文件拖累整批；下载所需的 UA 与 Cookie 仍只放进服务器下载用的 curl。iOS Userscripts 等管理器若不允许改写请求的 User-Agent，相应网盘可能仍按网页版限制返回错误。
- 本地提供 MD5 签名实现，不加载上游的 js-md5 / js-sha256 CDN。中国移动随机串先初始化，修复上游 `undefined` 前缀；阿里下载结果按文件分别关联，避免批次结果覆盖其他文件。
- 百度 OAuth 由用户点击授权，绑定一次性 state 和十分钟有效期；不后台代替用户确认授权。令牌保存在脚本管理器存储，回调捕获后移除地址栏片段。使用的是固定上游 OAuth client_id，授权应用与权限以百度页面为准。
- 每项在确认页取链并经服务器解析；取链失败可重试，服务器任务失败后重试会重新获取直链与票据、创建新任务，保留用户修改的保存名。未增加原服务器任务的更新接口，也不承诺换链接断点续传。
- 私密空间仍转交 Tessera 页面解锁并确认；网盘取链结果仅进入服务器下载流程，不走浏览器 64 MiB 上传流程。
- 0.23.2 起百度自盘的图片分类等视图在上游的三个读取来源都失败时，从页面 Vue 组件与 Vuex 状态中找名字含 select／check 的网盘文件数组（上游没有这一步）。
- 0.23.1 参考 [#557](https://github.com/hmjz100/LinkSwift/pull/557)（yyan160）支持百度新版分享页的 DOM 勾选和页面签名。0.27.0 同步上游正式实现的 Vue 3 列表勾选和单文件预览读取，保留 DOM 和 `locals.file_list` 回退。分享参数兼容 `locals.get()`／`yunData`，优先复用页面已有签名。[上游百度适配](https://github.com/hmjz100/LinkSwift/commit/4f0c814011abf0bcb2b2ee6db743b361e62f3f06)
- 0.27.0 同步光鸭新版列表与服务商大小限制提示，以及中国移动、天翼的备用勾选来源。开启脚本的「携带 Cookie」设置时，来源 Cookie 仅用于受支持的 HTTPS UC 下载域。[光鸭列表修复](https://github.com/hmjz100/LinkSwift/commit/fec83c23203d0cd5e553b92aa086f546139c9c6d) · [列表回退](https://github.com/hmjz100/LinkSwift/commit/094a28272f435991156fec8b0cd0296ca476d9c7) · [UC 下载修复](https://github.com/hmjz100/LinkSwift/commit/8ec812da153f1cf02957d6c8b5ea3cb4ec85e003)
- 签名地址和登录凭据仅在内存中流转；已发送记录使用不带签名、提取码或文件名的选择标识。除百度 OAuth 外，不在脚本管理器存储另建网盘账号凭据副本。

## 跟进更新

1. 从上游明确的提交下载新版原始脚本到 `output/`，记录该提交 SHA。不要将浮动的 `main` / `dev` 分支作为运行时依赖。
2. 检查当前基线并比对：

   ```bash
   node third_party/linkswift/compare.mjs --verify
   node third_party/linkswift/compare.mjs output/linkswift-new.user.js --diff
   ```

   工具验证原始快照哈希，列出变化区域并可打印完整 diff，只读取文件，不执行上游脚本、不覆盖适配器。区域比较包含 UI 变化，不能替代人工判断；配置和共享工具变化也需要检查。
3. 按 `UPSTREAM.json` 的函数映射检查受影响网盘，迁移 API、参数、签名、页面选择器及请求头变化。保持 Tessera 的 DOM、GM、凭据隔离和私密空间边界。
4. 更新模拟夹具并运行 `node --test tests/test_grabber.cjs`，覆盖同步与异步管理器、实际选中文件、请求凭据隔离、分享和失败重试。使用真实账号验证受影响网盘；不要将真实 Cookie、签名 URL 或令牌写入测试、日志或快照。
5. 同一变更更新原始快照、`UPSTREAM.json` 的版本 / 提交 / SHA-256、脚本中的来源注释和脚本版本，并维护支持范围、修改说明与许可证声明。

上游更新不会自动进入已安装的 Tessera 插件；维护者比对、适配并发布后，用户更新 Tessera 插件获得修复。无需用户另装 LinkSwift，也不要求上游维护 Tessera 专用入口。
