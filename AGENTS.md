# AGENTS.md

给 AI 代理的项目说明。产品对外名称是 **Tessera**（界面、文档、标题），`tgdrive` 只是仓库、Python 包、命令行、环境变量和镜像的技术名称，不要混用；改名只需改 `web/src/brand.ts`（`BRAND`、标语 `TAGLINE`、说明 `STORY`；`build-apps.mjs` 用正则从这里读取三者生成 `<title>` 与 OG／Twitter 元信息，所以必须保持 `export const 名称 = "…";` 的写法）与 `build-apps.mjs` 里的网页图标；链接预览封面是 `web/assets/social-card.svg` 渲染出的 `social-card.png`（1200×630，可用 Chrome headless 截图生成），文案变化时一起更新。分享链接 `/s/<令牌>`、`/m/<令牌>` 的 index.html 由服务端按分享内容改写标题、说明与封面（`routes/public.py` 的 `_share_card` + `static.py` 的 `apply_share_card`），设了密码、失效或系统未解锁时不透露名称与封面。人类读者请先看 `README.md`。

## 项目概览

Tessera（仓库名 tgdrive）：基于 Telegram Bot + 私有频道的加密分片对象存储。Python 3.12 后端（无 Web 框架，自写 ASGI 适配器）+ React 18/TypeScript 前端（两个独立站点：用户端、管理端）。界面文案为简体中文。

## 目录

- `src/tgdrive/`：后端（src 布局，导入名仍为 `tgdrive`；改动后需 `pip install -e .` 重新安装）。`metadata.py`（SQLite 访问层，当前 schema v60）、`migrations.py`（每个版本一个 `_to_N` 迁移函数）、`filekinds.py`／`library.py`（类型与书籍的表达式索引，见 [存储](docs/agents/storage.md)）、`library_groups.py`（媒体库分组的快照翻页）、`compression.py`（JSON 按 `Accept-Encoding` 流式 gzip）、`objects.py`（对象/公开链接）、`api.py`（网页会话服务层，按角色校验 Cookie 会话与 CSRF）、`private.py`（私密空间访问授权）、`passkeys.py`（账号登录与私密解锁共用的通行密钥挑战及验签）、`offline/`（受控来源请求、持久下载队列与资源预算，服务器只下载直链与 X；平台解析子进程的网络经主进程转发）、`keyapi.py`（`/api/v1` 访问密钥 API）、`mcp.py`（供其他 AI 应用只读访问的 MCP 端点 `/api/v1/mcp`，见 `docs/mcp-design.md`）、`asgi.py`（请求入口、生命周期与分派）、`routes/`（按领域拆分的 HTTP 路由：`user`、`admin`、`public`、`keys`，响应与审计在 `responses`、`audit_log`）、`app.py`（应用工厂与 CLI）、`assistant/`（AI 文件助手：渠道与模型、模型目录 `catalog.py`、识图 `vision.py`、Agent 循环、工具、浏览器工具 `client_tools.py`、公共 HTTP 查询 `http_tools.py`、工具按需加载 `toolkits.py`、字幕翻译工具 `subtitle_tools.py`、桌面端本机文件夹与同步工具 `desktop_tools.py`、PDF 与 Office 文字 `document_tools.py`（解析在 `doctext.py`／`doctext_worker.py` 子进程）、公共使用知识与客户端环境 `knowledge.py`、秘密保护 `guard.py`、留痕与调用日志）、`media/`（媒体元数据：`tags.py` 纯 Python 解析标签与内嵌歌词／封面／字幕轨，`records.py` 文件级字段与隐藏资源，`editor.py` 独立元数据编辑，`providers/` 提供者接口与各来源，`service.py` 统一服务、`query.py` 查询条件、`text.py` 歌词字幕规范化）、`playlists.py`（音乐歌单）、`replicas.py`（双频道副本）、`progress.py`（跨设备续播）、`assistant/subtitles.py`（字幕翻译任务）、`backup_remote.py`（加密元数据备份分卷发到 Telegram 频道）、`s3/`、`telegram/`（存储通道的 Bot 客户端与配置；`bot.py` 是用户私聊用的交互机器人，`reclaim.py` 让其他 Bot 重新认领失效 Bot 的分片，`places.py` 判断各通道实际对应哪个数字频道）。
- `web/src/`：前端源码（主应用、系统管理、文档站，界面组件与设计系统见 [前端结构](docs/agents/frontend.md)）。样式按领域拆在 `web/src/styles/`（编号决定层叠顺序，令牌在 `00-tokens.css`），构建时拼成一个样式表。
- `tests/`：按功能命名的 `unittest` 回归测试，覆盖加密、认证、对象、S3、分页、Telegram、维护任务、公开链接、审计和公开文档访问。
- `docs/architecture-v2.md`：架构设计记录。`docs/assistant-design.md`：AI 文件助手设计（P1–P5 已实现，§15.1 与 §19 记录实现与偏离；后续改动以它为准，偏离先改文档）。`docs/subtitle-design.md`：字幕翻译（阶段 1 已实现）与自动生成（后期规划）。`docs/mcp-design.md`：让其他 AI 应用读取文件与知识库（服务器端点与桌面端本机服务 `desktop/src/mcp/`，preload v68；协议在 Python 与 TypeScript 各一份，要一起改）。`docs/folder-sync-design.md`：桌面端文件夹同步设计（默认关闭，在设置里启用，preload v63）。`docs/desktop-client-design.md`：桌面端设计（多账号切换见 §7.10，按账号保存的文件要分开；M0–M4 已实现，Windows 上的实际验证待做；Electron，桌面端有独立的界面与设计语言（`web/src/desktop/`，由服务器在 `/desktop/` 提供），经固定虚拟地址 `https://tessera.localhost` 加载；本机副本与传输由主进程管理，与域名无关）；桌面端视觉规范在 `desktop/DESIGN.md`（令牌 `web/src/desktop/styles/00-tokens.css`），与网页端的 `DESIGN.md` 相互独立。主进程由 `desktop/scripts/bundle-main.mjs` 合并成 `dist/app.js` 运行，源码按职责拆成模块：`desktop/src/main.ts` 只负责组装与启动顺序，`desktop/src/main/` 放各职责的工厂函数（连接、存储、索引、私密、应用等 IPC，菜单、托盘、深层链接、网络、更新、账号切换），共享状态经参数里的存取器传入，不互相导入。桌面外壳最低版本是 `web/src/desktop/native.ts` 的 `MIN_SHELL_VERSION`（v65，1.0.0-beta.71）：更早的外壳只显示更新提示，v65 及以前的接口一律视为存在，不再写特性检测；之后新增的接口才需要检测。主进程的独立窗口（音乐与置顶小窗、图片与文档、视频、设置）各是 `desktop/src/windows/` 下的一个模块，公共依赖由 `main.ts` 组装成 `windows/context.ts` 的 `WindowContext` 注入，模块自带对应的 IPC 注册；新增 IPC 用 `desktop/src/ipc.ts` 的 `guardedHandle` 做来源校验。桌面界面由 `build-apps.mjs` 的 `desktop` 目标构建到 `web/dist/desktop/`（样式＝网页样式＋`src/desktop/styles/`；预览引擎清单只在完整构建时生成，所以用不带参数的 `node build-apps.mjs`），`static.py` 对 `/desktop/…` 返回它的 index.html，没有该产物时退回网页端。桌面界面复用网页组件时只通过属性注入差异（如 `AssistantDrawer` 的 `portal`、`client`、`fileIcon`，`MediaLibraryView` 的 `folderLayout`、`onStats`、`useBadges`），网页组件里不判断是否桌面端；助手的工具按终端注册（网页、桌面应用、Telegram 各自的工具与提示词，`ToolSpec.clients`、`tools.tools_for`，见 `docs/assistant-design.md` §19.7），桌面工具由 `web/src/desktop/assistant-tools.tsx` 执行；预览窗口沿用网页的 PreviewModal，桌面端只用 `web/src/desktop/styles/45-viewer.css` 改成统一的查看器外观（选择器以 `:root[data-shell] .modal.preview-modal` 开头，才能压过网页端沉浸式预览的深层规则）；音乐播放沿用网页预览窗口，最小化后由 `web/src/desktop/styles/40-player.css` 停靠成播放条，菜单栏的播放控制经 `media-session.ts` 的 `mediaAction` 执行（`web/src/desktop/player.tsx`）；视频经 `PreviewHost` 的 `intercept` 交给独立播放窗口（`web/src/desktop/video.tsx`，同一页面加 `?window=video`）；普通空间的图片与文档（preload v27 起私密空间的图片也是）通过 `PreviewHost.intercept` 分别打开原生查看器（均由 `web/src/desktop/file-preview-window.tsx` 实现，图片为 `?window=image`、preload v24 `image`，文档为 `?window=document`、preload v25 `document`）。两个查看器共用原生窗口外框，继续使用 `PreviewHost` 与原有预览引擎。图片窗口第一次打开时创建，关闭时主进程只隐藏并发 `image:hidden`，页面回到 idle 但保留登录与私密授权，闲置一段时间后由 `idleRelease` 回收（不再预先建好：新建到可见约 0.2–0.4 秒，预建会让空闲内存多出几个渲染进程）；退出登录、切换服务器、系统锁定与主窗口关闭时销毁。私密空间的文件不进主进程的传输队列：下载由页面发起（`downloadEntries` 分流），不提供「用本机应用打开」。私密图片窗口不传凭据：窗口与主窗口共用登录会话，自己挂 `PrivateSessionProvider` 向服务器取授权，任一窗口锁定（`BroadcastChannel`）、闲置到期或主进程的 `private:revoked` 时关闭；播放、文档与音乐窗口同样每种类型只有一个窗口（`video:payload`／`video:hidden`、`document:hidden`／`document:close-request`、`music:hidden`），第一次打开时创建，后打开的文件替换前一个，关闭只隐藏（页面卸下播放器、停止播放；文档窗口有未保存的编辑时先询问），页面关闭窗口要经主进程的 close 接口（renderer 的 `window.close()` 会直接销毁窗口），退出登录、切换服务器与主窗口关闭时销毁；私密视频（preload v33）同样进独立播放窗口（`video.tsx` 的 `PrivateVideo`，锁定、睡眠锁定、退出登录与主窗口关闭时由主进程 `closePrivateVideos()` 关闭）；私密的文档与音频、自定义来源和依赖发起页回调的文件使用工作区预览，空格快速查看仍在主窗口。退出登录或切换服务器时关闭独立查看器，系统锁定时关闭独立图片窗口，切换文档或关闭前检查未保存的编辑；设置窗口同样复用桌面入口（`?window=settings`，`web/src/desktop/settings.tsx`，应用自己的设置在 `config.ts` 的 `GeneralConfig`；与图片窗口一样关闭只隐藏、闲置后回收，再次打开发 `settings:shown` 让页面刷新当前分区，退出登录、切换服务器与主窗口关闭时销毁）；私密解锁表单经 `QuickUnlockContext` 注入 Touch ID／Windows Hello（`desktop/src/biometric.ts`，主进程用保存的密码自己提交解锁）；登录同样可以用它（preload v67，`biometric-login.ts`），两者共用 `verifier.ts`，Windows 由 `desktop/native/hello.cpp` 编译出的小程序弹出验证。用 `TESSERA_DESKTOP_PROFILE=<目录>` 启动应用可使用独立的应用数据目录做验证；验证下载前先在该目录的 `settings.json` 设 `transfer.downloadDir`，默认仍会写进用户真实的「下载」文件夹。应用名决定默认数据目录与钥匙串项「<应用名> Safe Storage」：安装版是 `Tessera`（`desktop/package.json` 的 `productName`），开发运行（`electron .`）由 `main.ts` 固定为 `tessera-desktop`，两者互不影响；发布后不要再改安装版的名字，否则用户的数据和登录状态会找不到。桌面端不使用 Service Worker：文件的本机保存、读取与「始终保留」由主进程的本机文件引擎负责（`desktop/src/engine/`，不依赖 Electron，经 `desktop/src/store.ts` 接到网关与 preload 的 `store` 接口），桌面界面的本机状态、「本机」卡片与本机存储页在 `web/src/desktop/local.tsx`；下载、上传（preload 只接受 File 对象并自行取本机路径，页面不能传入路径字符串）与用本机应用打开在 `desktop/src/transfer/`、`open.ts`（均不依赖 Electron，原生对话框由 `transfers.ts` 注入），界面在 `web/src/desktop/transfers.tsx`（下载、上传、本机打开、待同步与本机存储的文件列表共用 `task-table.tsx` 的筛选栏和只渲染可见行的单行任务表，新增任务类列表也用它）；主进程发出的请求体一律分块发送（`net.request` 不接受手动设置的 Content-Length）；界面用词是「仅云端／本机可用／始终保留」，不出现「缓存」。预览同步文件夹里的文件由 `desktop/src/synced-files.ts` 在引擎之前直接读原件；本机下载任务（桌面端把「离线下载」叫作「下载任务」，网页端文案不变）在 `desktop/src/fetcher/`：直链、M3U8 与平台视频（YouTube、X 视频：`ytdlp.ts`，yt-dlp 官方单文件版第一次使用时下载到应用数据的 `tools/` 并校验，不打进安装包，JS 运行时用应用自身的 `ELECTRON_RUN_AS_NODE`）在本机下载（M3U8 用随安装包附带的 FFmpeg 9.1 复制编码为 MP4，FFmpeg 由 `desktop/scripts/fetch-ffmpeg.mjs` 按固定地址与 SHA-256 下载到不入库的 `desktop/vendor/ffmpeg/`，许可说明在 `desktop/licenses/ffmpeg/`，升级时同步脚本与说明），完成后交给上传队列，封面由页面的 `afterUpload` 生成；preload v29 的 `transfers.fetch`（平台登录：preload v31，`desktop/src/fetcher/logins.ts` 与 `platform-login.ts`，本机解析没有提供 Cookie 时自动使用保存的 X／YouTube 登录），执行位置经 `useDownloadTasks` 的 `local` 属性注入网页的新建对话框（docs/desktop-client-design.md §7.9）。代理在设置窗口的「网络代理」分区单独设置（preload v30 的 `app.proxy`／`app.saveProxy`），启用后应用的所有出站请求都要经过它：主进程新增的外部请求用 `gateway.ts` 的 `netFetch`（能回答代理认证），不要用 `session.fetch`；自己启动的子进程（如 yt-dlp）要显式传入代理。断网使用由 `desktop/src/offline.ts` 负责（界面静态文件与启动必需的账号记录留在本机、在线状态与退避探测，不依赖 Electron；网关在连不上服务器或收到反向代理的非 JSON 502–504 时返回本机这份，Tessera 自己的 JSON 503 不算离线），新增启动时必需的只读接口要加进它的 `RECORD_PATHS`；离线时的改名、移动、移到回收站、新建文件夹由 `desktop/src/pending.ts` 排队（网关叠加到文件夹列表，联网后按顺序提交，冲突停下由「传输 → 待同步」处理），新增可排队的写操作要同时补上它的预期结果与列表叠加。桌面端独立发版：版本号在 `desktop/package.json`，标签 `desktop-v<版本>`，更新记录在 `desktop/CHANGELOG.md`（某个平台在发布时构建失败，修好后手动运行 `desktop.yml`，填 `tag` 与 `upload` 把该平台的安装包补传到原 Release，不要移动标签）；自动更新：`desktop/src/update.ts` 挑版本（仓库取自 `desktop/package.json` 的 `tessera.releases`，只认 `desktop-v*` 标签），`installer.ts` 用 electron-updater 从该发布下载安装；macOS 发布版必须用固定的自签名证书签名（`desktop/scripts/after-pack.cjs`，证书由 `make-signing-cert.sh` 生成、存在 Actions 机密），不要改成临时签名或换证书，否则已安装的版本不能更新、钥匙串会弹窗；主进程日志与诊断导出在 `desktop/src/diagnostics.ts`（导出前脱敏），重置应用在下次启动时由 `main.ts` 的 `finishReset()` 删除数据；文档站的使用说明是 `docs-content.tsx` 的「桌面版」页（slug `desktop`），桌面端功能变化时一起更新；应用图标 `desktop/build/icon.png` 由同目录的 `icon.svg` 生成（1024px、四周透明），macOS 菜单栏图标是 `desktop/assets/trayTemplate*.png`（单色模板图），Windows 托盘图标是彩色的 `desktop/assets/tray-win.ico`（由 `desktop/scripts/make-tray-icon.py` 生成）。
- `Dockerfile` / `docker-compose.yml`：多阶段镜像，用户端在根路径，管理端在 `/admin/`。2.0 起服务端不使用 FFmpeg（不生成封面、不下载 M3U8／YouTube、不提取视频字幕轨），镜像不含 FFmpeg，不要再加回：默认目标为基础镜像，`--target platform` 只额外安装 X 的解析组件（gallery-dl、yt-dlp）；`/app` 不做 `chown -R`（只需可读，避免复制整层）。`.github/workflows/docker.yml`（基础与 `-platform` 两个变体）仅在发布关联 `v*` 标签的 GitHub Release 时构建并发布镜像（`release.published`，含预发布），单独推送标签或保存 Release 草稿不会构建，不要添加其他触发条件；它会校验标签与 `pyproject.toml` 版本一致，并发布 `<完整版本>`、`<主>.<次>`、`<主>`（v0 除外）与 `latest` 标签。
- 版本与发布：1.0.0 起遵循语义化版本，版本号的唯一来源是 `pyproject.toml`（运行时由 `tgdrive/version.py` 读取，`tgdrive --version`、管理员接口 `/api/admin/v1/version` 与控制台概览显示；公开接口不暴露版本）。发布时同时更新 `pyproject.toml`、`web/package.json`（含 lock）、`CHANGELOG.md`，再推送 `v<版本>` 标签并发布对应的 GitHub Release，以触发镜像构建。数据库、`/api/v1`、S3 网关、秒传指纹的不兼容变更只能进入新的主版本，并在 CHANGELOG 写明升级步骤。
- `.github/workflows/test.yml`：推送到 main 与提交 PR 时在 macOS、Windows 上跑桌面端测试与自检，在 Linux 上跑前端与服务端测试；不用机密、不发布。测试等待用「轮询到条件成立、上限放宽」，不要固定等几十毫秒：CI 的 Windows 机器慢得多。
- 桌面端主进程里「写临时文件再改名」一律用 `desktop/src/replace.ts` 的 `replace`／`replaceSync`：Windows 上刚写完的文件会被杀毒软件或索引服务短暂占用，直接 `rename` 会报 EPERM。
- `DESIGN.md`：视觉规范；`UX-CONTRACT.md`：交互与路由契约。改动 UI 时同步更新。
- `docs/agents/`：各模块给 AI 代理的细则（见下方「模块细则」）。

## 模块细则

每个模块的约束、数据流与回归测试写在下面的专题文件里；改动某个模块前先读对应文件，改完同步更新它。

- [前端结构与界面组件](docs/agents/frontend.md)：web/src 的组件、预览引擎、文档站、样式与主题。
- [文件页、预览与任务中心](docs/agents/files-ui.md)：文件列表、预览宿主、快捷键、收藏、筛选、搜索、分页、文本与图片编辑、解压与压缩、更多预览格式、任务中心。
- [封面、媒体元数据与播放](docs/agents/media.md)：缩略图（封面）流水线、封面来源、自定义封面、媒体标签与歌词字幕、显示尺寸、视频旋转、缓冲速度。
- [存储、传输与资源限制](docs/agents/storage.md)：读取名额、并发上限、传输性能、秒传、内容类型识别、Telegram 分片上传、GC。
- [离线下载](docs/agents/offline.md)：队列、访问密钥创建任务、封面与保存位置、多连接、诊断、保存位置与优先级、出站请求、视频封装。
- [本机缓存](docs/agents/cache.md)：Service Worker 缓存、缓存任务与已缓存文件、缓存筛选、自动与手动缓存、读取与预览预读。
- [文件助手](docs/agents/assistant.md)：Agent 循环、工具、确认坞、长任务、识图与附件、本机缓存工具、私密对话、思考程度、P5、媒体与文本工具、桌面端工具。
- [资源抓取脚本](docs/agents/grabber.md)：userscripts/tessera-grabber.user.js：兼容层、iframe、批次、网盘取链与网盘文件夹。
- [账号、分享与私密空间](docs/agents/accounts.md)：公开分享与转存、公开链接令牌、访客注册、账号资料、私密空间。
- [Telegram 交互机器人、收藏夹（星标）与歌单](docs/agents/telegram-stars-playlists.md)：机器人绑定、长轮询、离线下载与文件保存、助手对话与确认按钮、下载提醒；文件星标；音乐歌单。
- [文件夹同步](docs/agents/folder-sync.md)：三方对比引擎与调度（`desktop/src/sync/`）、改名识别、变化通知、误删保护、冲突、界面接口、服务器 `/sync/*` 接口与中断测试。
- [桌面端智能索引](docs/agents/smart-index.md)：本机加密索引（`desktop/src/indexing/`）、分析器逐项记录、倒排表与向量、全量核对与增量处理、播放采样、服务器清单接口；个人知识库。

## 常用命令

`.venv-net` 是指向本机虚拟环境的符号链接；它失效时用任意已 `pip install -e .` 本仓库的虚拟环境（如 `.venv-operations`）运行同样的命令。

```bash
.venv-net/bin/python -m unittest discover -s tests            # 后端测试
.venv-net/bin/python tests/eval/assistant_eval.py --label <名称>   # 文件助手真实模型评测（需独立实例与模型渠道，见 docs/agents/assistant.md）
.venv-net/bin/python tests/eval/toolkit_report.py             # 工具按需加载的离线估算（不调用模型，几秒完成）
cd web && node node_modules/typescript/bin/tsc -p tsconfig.app.json   # 前端类型检查（strict）
cd web && node build-apps.mjs                                  # 构建到 web/dist（压缩、分块并预压缩 .br/.gz）
.venv-net/bin/python bench/library_paging.py <目录>             # 媒体库分组翻页的耗时与内存（目录由 bench/seed.py 生成）
zsh bench/test-backend.sh; zsh bench/test-node.sh               # 同样的后端与 Node 测试，按文件并行
.venv-net/bin/python bench/seed.py <目录>                       # 合成 10 万条记录的测试数据；bench/server.py 测延迟与内存
.venv-net/bin/python bench/stress.py <目录> <端口>              # 压力与异常：并发读写校验、断开、锁定、强制结束后重启（会写入该目录）
for f in tests/*.cjs; do node --test "$f"; done              # 前端与抓取脚本的 Node 回归测试
cd desktop && npm run selftest                                 # 桌面端网关自检（Electron + 本机模拟服务器，记录见 desktop/M0.md）
cd desktop && node eval/knowledge/run.mjs --models <目录> --label <名称>   # 知识库检索评测（不调用大模型；--compare 对比两次，见 docs/agents/smart-index.md）
cd desktop && npm test                                         # 桌面端本机文件引擎的行为测试（Node，记录见 desktop/ENGINE.md）
cd desktop && npm run dist                                     # 桌面端安装包（electron-builder，输出到 desktop/release/；CI 见 .github/workflows/desktop.yml）
.venv-net/bin/tgdrive --data-dir .local-data --port 8000 --static-dir web/dist --insecure-cookies   # 单进程单端口，同一个应用
```

验证 UI 时请使用独立数据目录（如 `/tmp/tgdrive-verify-data`）和其他端口，不要动用户的 `.local-data`（会触发 schema 迁移）。`.claude/launch.json` 的 `verify` 配置在 8100 端口同时提供用户端和控制台。验证截图、浏览器日志等放在 `output/`（已被 `.gitignore` 忽略，不入库）；README 等文档要长期引用的截图放在 `docs/screenshots/`。

## 约定

- 封面只在网页与桌面端生成（上传时，或浏览到缺封面的文件时由 `web/src/user/thumbnail-backfill.ts` 补上），服务端的 `thumbnails.py` 只发放生成权并保存结果；新增写入文件的途径不需要通知服务端生成封面。
- 界面文案统一把用户看到的缩略图称为「封面」（「设置封面」「更新封面」「封面读取并发」等，三种尺寸叫列表小图、网格图、预览大图）；代码标识（`thumbnail_*`、`ui_generate_thumbnails`、接口路径）与注释里的「缩略图」保持不变。新增或修改用户可见的提示、错误信息（含服务端返回给网页的 ValueError、生成进度说明）时用「封面」。
- `build-apps.mjs`：三个入口（用户端、脚本解锁页、桌面端）用 Rollup 分块、esbuild 转译与压缩，`import("./x")` 就是按需分块；主应用只允许相对导入和 React。预览引擎单独用 esbuild 打包 npm 依赖（引擎之间共享分块），生成本地 `preview-*.js/css` 与许可证清单，按需加载；ArtPlayer 的全屏监听在这里打补丁（`artplayerCleanup`），升级后写法变了构建会报错。其他模块不要直接导入 npm 运行时依赖。前端没有开发服务器：重新构建后刷新页面即可（API 进程直接读 `web/dist`）。
- 角色权限：整个站点是同一个应用和同一个登录页（`/api/auth/v1/login`），全站一个会话 Cookie `tg_session`（Path=/api），账号角色保存在服务端会话里。侧栏的「系统管理」分组和 `/admin/...` 页面只对 `role=admin` 显示，但这只是体验层：所有 `/api/admin/v1` 接口都必须用 `sessions.require(token, role="admin")` 校验，角色不够返回 403（不是 401，401 会让前端当成会话过期而退出）。文件空间接口（`/api/user/v1`）接受任何角色，管理员也有自己的存储桶。系统锁定时只有管理员能登录（用来解锁）。新增管理功能时：先加服务端角色校验，再在 `admin.tsx` 加页面，最后才是菜单。
- `/docs` 的全部使用、接口与部署管理文档均公开，目录、正文和搜索不读取登录会话或按角色筛选；`/admin/docs` 旧地址统一跳转到 `/docs`，管理功能的接口权限保持独立校验。
- 不加载外部字体或 CDN 资源。
- 弹出层（菜单、浮层）必须 portal 到 `document.body`（`ui.tsx` 的 `Menu`／`ContextMenu` 共用 `MenuList`，已如此；全屏时挂到全屏元素内）：文件列表的行设置了 `content-visibility: auto`，它会让行成为 `position: fixed` 的包含块并裁剪溢出，放在行里的浮层会被裁掉看不见。窄屏下表格靠 `.file-surface` 横向滚动，每行最后一列（操作按钮）用 `position: sticky` 固定在右侧，表格自身不要再设 `overflow`。
- 认证边界：`/api/user/v1`、`/api/admin/v1` 只供网页使用（HttpOnly Cookie + `X-CSRF-Token`）；`/api/v1` 与 S3 只接受访问密钥（`Authorization: Bearer AK:SECRET` / Basic、SigV4），不读取 Cookie。两者授权都走 `ClientAuthStore`（存储桶 + 前缀 + ro/rw），所属用户被禁用时密钥失效。新增程序可调用的能力应加在 `/api/v1`，不要让脚本依赖网页接口。
- 业务校验失败返回 `ValueError`（400），不要用 `AuthenticationError`（401 会让前端登出）。
- 新的数据库字段通过在 `migrations.py` 末尾追加 `_to_N` 函数添加，并提升 `metadata.py` 的 `SCHEMA_VERSION`；只加速查询的索引（类型、书籍）由代码在打开数据库时按需建立，不占用版本号。
- 对外地址（公开访问地址、S3 Endpoint）由 `tgdrive/settings.py` 的 `SystemSettings` 管理，存 `settings` 表，优先级：控制台设置 > 启动参数 > 前端推断。S3 路由主机名每个请求从它读取（带缓存）。前端统一通过 `api.userSiteOrigin()` / `api.s3Endpoint()` / `api.publicLinks()` 取地址，不要在组件里自行拼接 `window.location`。
- Docker：镜像入口是 `docker-entrypoint.sh`（以 root 启动 → 数据目录属主不是 10001 时一次性 `chown -R` → `setpriv` 降权运行 `tgdrive`），不要在 Dockerfile 里写 `USER`，否则旧数据卷和宿主机挂载目录会因为权限问题启动失败（sqlite 报 unable to open database file）。`create_app` 会在数据目录不可写时给出明确的错误提示。
- 单进程部署：普通会话、登录失败计数、Telegram 客户端池都在进程内存中，不要使用多个 uvicorn worker 或多实例共享数据目录。登录页勾选“30 天内保持登录”的会话例外：它们额外持久化在 `sessions` 表（只存令牌的 SHA-256，由 `accounts.MetadataSessionStore` 管理），服务重启后在系统解锁时恢复；退出、改密码（保留当前会话）、禁用账号、删除账号、管理员重置密码、锁定系统都必须同时清掉这张表里的对应记录（`SessionManager.revoke/clear/clear_user` 已统一处理，新增注销路径时不要绕过）。
- 大数据量：请求体与对象内容一律以流处理，不要在内存中拼接完整对象。`BlobEngine.put_part` 把每个分片直接写进一块固定大小的缓冲区，写满即交给加密并放弃引用；不要改成追加后 `del buf[:n]`（常驻内存会随上传量涨到 GB 级），也不要先攒片段再拼接（多占一份分片）。列表、搜索、管理端文件列表都用 SQL 键集分页，不要先取全量再在 Python 里过滤。
- 页面查询与传输线程隔离：`Metadata.run_in_thread` 使用进程共用的 4 线程专用池，保留请求上下文与 WAL 独立连接；不要改回 `asyncio.to_thread`，否则离线下载加密或本机缓存的磁盘读写占满默认线程池时，目录、搜索与管理页会排队，虽已切页却一直加载。它不增加文件读取、写入或离线下载的并发。回归：`tests/test_request_responsiveness.py`。
- S3 请求体校验在 `tgdrive/s3/payload.py`：签名只覆盖声明的负载哈希，实际内容在读取时校验；新增读取请求体的 S3 操作必须走 `S3Gateway._body`。
- 审计日志（`tgdrive/audit.py`，路由表在 `routes/audit_log.py` 的 `AuditRoutes._AUDITED`）只写入逐项挑选的字段，新增审计动作时不得记录密码、口令、token 或 Secret。
