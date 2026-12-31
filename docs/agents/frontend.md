# 前端结构与界面组件

- 桌面版 v41 的 `app.resourceUsage` 由工作区底栏 `ResourceStatus` 调用。通用设置 `showResourceUsage` 默认关闭。旧外壳不展示此开关。设置广播与页面可见性控制采样，每三秒刷新该组件，不让整个文件列表跟着重绘。v42 起点底栏打开内存明细，只有展开时读取进程用途和主窗口资源。设置窗口「性能与诊断」用同一个 `MemoryPanel`（`workspace={false}`：不列主窗口资源缓存）在设置窗口内打开，`app:memory-details`／`app:release-memory` 也接受设置窗口（`settings.owns`），释放时主进程向主窗口发 `shell:command` 的 `memory:release` 清理主窗口缓存。关闭后退回汇总，旧版外壳继续仅显示数字。

- 本机存储页按 `localStore.page` 能力检测使用 preload v40 的分页接口，旧版继续本地筛选排序。存储线程的类型归类须与 `taskType(name)` 保持一致。进度变化不重取未变化的规则，授权变化立即失效，切页与换条件清空本页选择。

- 迷你卡片通过 `musicWindow.toTray` 特性检测显示收起按钮，macOS 文案为「移到菜单栏」，Windows 为「移到系统托盘」。旧外壳继续显示原控件。

- 桌面同步歌词的按钮悬停在 `45-viewer.css` 中覆盖共享底色与相邻行字色，仅对支持悬停的设备生效。
- `45-viewer.css` 只在覆盖行内样式（拖动的 `translate`、`files.tsx` 用 `setProperty` 写的 `--preview-*`、ArtPlayer 的行内变量与高度）或网页端已有的 `!important`（视频底栏渐变、窄画面隐藏音量）时使用 `!important`，每处都写明原因；其余靠选择器优先级（需要更低优先级时把 `:is()` 拆成选择器列表）。歌词当前句按 `--lyric-scale` 放大，同时把排版宽度除以同一倍数，避免行尾被裁。

- 桌面音乐的歌词开关由 `PreviewModal` 独立管理。`45-viewer.css` 在队列展开时为歌词预留空间，保持原歌词节点与滚动状态。网页播放器仍使用原有浮层布局。

- 目录页 `FileBrowser` 将筛选入口与筛选栏分别挂入 `actionsHost` 和 `filterHost`，两者均位于工作区滚动容器外。Ctrl+F／⌘F 应避开输入框、对话框和菜单。

- 目录查询的 `useDirectory.refresh(true)` 为后台核对。当前请求尚未完成时只记一次待刷新，手动刷新或切换目录仍取消旧请求。网页文件页切换查询条件时一起撤销旧的后台刷新计时器。

- 桌面封面首次显示分帧处理，右键期间暂缓新增解码，已加载的小图可直接复用。桌面虚拟列表的 `TypeIcon reuse` 与网格的 `FileThumbnail cache={gridCovers}` 共用可见区调度和按访问顺序淘汰的压缩封面。原规格和回看小图各最多 8192 张，压缩内容合计最多 96 MiB，其中小图最多 32 MiB。退出登录清空全部对象地址，私密锁定清空私密地址。网格只复用已有小图占位，不额外请求小图。

- 桌面助手用 `fetch_batch` 声明批量能力。本机下载卡片与自动执行共用 `fetchAdd`，按目录和每批 32 项提交。逐批复核私密授权与当前账号，提交中断时只报告已确认数量。显式等待只向助手返回对应任务的汇总。

- 桌面 `TaskPagination` 通过 `TaskPagerHost` 将分页放到工作区滚动容器外，使用共享 `Pagination` 的箭头模式。桌面 `TaskTable` 本地排序后分页，每页 50／100／200 条。下载任务已有外部分页，不能重复切片。表格仅渲染当前页视口附近的行。类型选择、全选和批量操作由 `task-batch.tsx` 提供。选择只记稳定行键，虚拟滚动不丢失选择。状态、类型、搜索、页码或授权变化时清空选择和确认框，刷新时剔除已消失的项。勾选后用批量工具栏替换表头列名。

- 桌面 `useLocalStates` 的复用条件包含本机变更序号、目录刷新批次、路径和 ETag。重新读取目录不依赖云端版本变化才能更新本机图标。

- `user/storage-usage.tsx` 供网页侧栏与桌面 `desktop/space-usage.tsx` 共用云端分类。桌面入口和头像菜单分开，明细 portal 到页面根部，仅打开时请求，收起后取消未完成请求。

- 视频进度条的鼠标拖动由共享引擎 `attachSeekPreview` 接管，`03-files.css` 在拖动期间用 `--seek-position` 覆盖播放进度。详见 [媒体播放](media.md)。

- 图片窗口在 `image:hidden` 后回到 idle。preload v37 起，提交空画布后跨两次动画帧回调向主进程确认隐藏编号。旧编号不生效，不依赖新图或画廊的加载结果。

- 预览子窗口用 `restoreSession(undefined, true)` 提示网关复用短期内已在线确认的同一会话。普通工作区不使用此提示，私密授权不共享。预览引擎静态文件按服务器、版本和内容摘要复用，入口 HTML 仅供本次工作区的预览窗口复用。

- 绘图结果是 `ToolEvent` 的 `image` 分支，`Thread` 在折叠过程之外渲染 `GeneratedImage`。服务端生成的附件没有浏览器预生成封面，卡片和预览直接使用受会话保护的附件原图。保存图标预选当前会话 scope，下载图标及对话下载卡片使用受保护的附件地址。绘图卡片的下载按钮在检查期间禁用，卸载时取消检查。管理端在共享工具参数中配置绘图模型。

- 桌面工作区向 `useDesktopAssistant` 传入当前会话。助手的本机操作统一经 `assistantLocal`，旧版外壳不回退到未校验的传输或网页缓存接口。等待目录就绪后重新核对会话与取消信号。

- 本机存储的连接数说明同时标明「始终保留」共用连接数和平台视频按任务使用分片并发的区别。
- 桌面「传输 → 本机打开」只从 `OpenedFile.encrypted` 判断是否为已封存草稿。旧外壳缺少该字段时不承诺加密。上传由主进程读取，显示文件时明确提示会解密。页面不接收工作路径或密钥。
- 外壳 v39 的 `store.disk` 在设置中挂载 `DiskPanel`。明细和清理确认复用设置分组、Modal 和 Checkbox，默认不勾选封面或文件副本。旧外壳不提供入口。管理按钮用主窗口命令跳转下载任务、本机存储或传输的本机打开标签。

- `useCursorPage` 的可选首页读取函数只用于首次挂载，命中后原地刷新，筛选、排序和手动重载仍重置游标。桌面下载页初次等待服务器时在本机行后显示加载提示，失败可单独重试。

- 桌面工作区将 `useMediaMemory` 的结果传给 `MediaLibraryView`。首页按种类、收录范围保存，详情最多保留 6 组，相册只保留首批和对应游标。30 秒后回访先展示上次内容再刷新，核对期间停用旧游标。搜索和单个歌单详情不复用。切换账号或服务器时由工作区卸载丢弃，文件、收录和歌单变动后更换记录，迟到的旧请求不能写回新记录。

- 目录的列表和网格只呈现完成排序的结果。`readDirectory` 和 `publicFolderList` 逐行解码 NDJSON，按到达数据重置空闲超时，切换目录使用 AbortSignal。请勿把中间批次直接加入可见列表。

- 播放器控制条和「播放设置」共用 `preview-media-engine.ts` 的 `setThumbnailAction`。调整入口时同步检查 `user/thumbnail-editor.tsx` 的手动截帧提示和使用说明。

- `web/src/brand-mark.js` 导出拼片与纸飞机路径、SVG、内嵌图标地址。网页、桌面和离线连接页共用，不能给登录页新增外部图像请求。改动后运行 `npm --prefix desktop run icons` 并重新构建网页和桌面端。分享预览图在 `web/assets/social-card.svg` 内保留标志起止注释。

- 桌面「帮助与关于」导出期间禁用再次点击，取消时恢复原态。主进程的托盘和帮助菜单可独立导出。页面错误只按异常类型和内置脚本位置记录，不要记录任意控制台消息和页面内容。

- `Modal.windowMaximize` 省略时控制页内弹层，传入宿主接口时由 `onMaximized` 同步菜单、由 `toggleMaximize` 执行操作。传入 `null` 表示宿主不支持最大化，仍可使用全屏。共享组件不访问 Electron。

- 桌面设置窗口各分区共用 `50-settings.css` 的居中内容列，宽度随右侧面板变化，最大 1040px。680 × 460 时仍可直达所有分区。外观页使用 `Segmented` 切换密度并复用 `TypeIcon` 和文件行高令牌。平台账号读取失败显示重试，清除前的确认先聚焦取消。
- 桌面顶栏左右两侧各自避让系统按钮。品牌右侧的后退、前进和快捷键共用 `shell.tsx` 的 `moveHistory`，只有 `navigate` 新增记录。历史按服务器和账号隔离，不写进网址和本机设置。桌面命令面板用 `fileResult` 注入文件图标、名称和短路径，读屏描述和悬停保留完整路径。切换页面后仅把侧栏当前项滚入可见区域。
- 图片、文档、视频、音乐和设置按需创建，各自复用。工作区不再请求预建窗口。主进程只在明确关闭后通过 `idleWindowTimers` 计时 3 分钟，再次打开立即取消。到期时与内存面板共用 `idleWindows()`，不得因最小化或隐藏而启动计时。
- Electron 桌面样式只随桌面入口构建。桌面令牌位于 `web/src/desktop/styles/00-tokens.css`，按钮、输入、导航、选中和焦点在 `05-controls.css`，复用业务页适配在 `35-pages.css`。登录通过 `LoginPage` 的宿主布局参数复用表单，查看器通过 `PreviewChrome` 注入差异。`desktop/scripts/build-connect.mjs` 将桌面令牌、认证样式、图标及共用的 `accentProperties` 打入安装包。连接与诊断页在首帧从主进程读取系统强调色，后续通过既有强调色事件更新。连接页用 `data-mode="edit"` 为编辑窗口固定操作区，表单与页脚仍在同一个 `<form>` 中。样式及窗口结构见 [桌面端设计规范](../../desktop/DESIGN.md)。
- `Modal.surface` 与 `OverlaySurface` 将预览表面的 `data-surface` 传给挂到 `body` 的菜单和子弹框。桌面令牌在表面内部重新绑定共享预览控件的 `--on-dark-*`。表面有两种：`preview`（图片、音视频，固定深色）与 `reader`（文档，跟随主题；网页端也用它，见 `styles/00-tokens.css`）。新的预览组件继续写 `--on-dark-*`、`--media-canvas`、`--code-*`，两种表面各自给出取值，不要写死深色。独立原生窗口使用对应表面的底色。深色令牌只写在 `data-surface="preview"` 上，不要写到图片、视频、音乐窗口的 `:root`：那样从这些窗口打开的编辑信息、分享设置会跟着变深；窗口里不在 `Modal` 内的加载与错误状态自己带 `data-surface="preview"`。PDF 页面、视频字幕及唱片材质单独保留内容颜色。网页端的媒体预览沿用自己的样式。
- 桌面页内标签栏在宽度不足时可横向滚动。选中线绘制在标签内侧，滚动条隐藏规则优先于桌面的通用滚动条样式。
- 桌面主窗口的骨架在 `desktop/shell.tsx`，部件各在一个文件：位置、浏览历史与标签 `places.ts`，侧栏 `sidebar.tsx`，工具栏部件与拖放目标 `workspace-toolbar.tsx`，状态栏 `status-bar.tsx`，上传入口 `workspace-upload.tsx`。侧栏通高（网格第一列，跨全部行），工具栏只占内容列，前进后退、标题与 `.dk-workspace-tools` 在同一行；样式在 `desktop/styles/10-shell.css`。窗口拖动区按 DOM 顺序计算：侧栏顶部的 `.dk-sidebar-top` 必须在工具栏之前，绝对定位的侧栏开关放在工具栏里，否则按钮会被拖动区吃掉点击；拖动层不要定位，否则会盖住按钮。工具栏高度保持 48px（`--toolbar-height`），已发布外壳的红绿灯位置按它对齐。当前页面按服务器和账号保存，首次读取时兼容旧版最后使用的标签位置。
- 桌面文件列表在 `desktop/files.tsx`（选择、键盘、拖动与渲染），数据读取与通知合并在 `file-listing.ts`，条目与排序在 `file-entries.ts`，回访记录在 `folder-memory.ts`，右键菜单的内容在 `file-actions.ts`（只生成菜单，不执行），弹窗在 `file-dialogs.tsx`（同一时间一个，按类型关闭），行与网格项在 `file-rows.tsx`，列宽在 `file-columns.ts`。设置窗口 `settings.tsx` 只有窗口骨架，目录与搜索在 `settings-catalog.ts`，各分区在 `settings-*.tsx`。
- 桌面启动：主进程由 `desktop/scripts/bundle-main.mjs` 合并成 `dist/app.js`（`package.json` 的 `main`），不常用的依赖用到时才加载；窗口建好之前 `desktop/src/warm.ts` 先取登录状态与上次停留的列表，页面请求时直接用（只用一次，10 秒过期，会话变化作废）。界面静态文件由 `offline.ts` 按「服务器标记 immutable 且文件名带哈希」判断可以直接用本机的，因此 `build-apps.mjs` 的文件名哈希必须保持 12 位小写（已发布的旧外壳按这个长度识别，改短会让它们每次重新下载）；`windowChunks()` 按 `?window=` 预加载该窗口要用的分块。
- `FileBrowser` 将各文件视图的排序与当前文件夹操作挂到工具栏。新建和上传共用一个带文字的操作组，上传用淡强调色。文件助手在操作组之后。
- `04-preview.css` 用 `:where(.share-status.is-public)` 控制规则优先级，网页版保留公开色，桌面版由 `05-controls.css` 的通用开关样式接管。
- Windows 文件、分享、回收站和任务表通过 `desktop/file-menu.tsx` 的 `useFileMenu` 复用操作菜单，无外壳预览同样可用。使用 `ContextMenu` 的 `beside` 与 `insetTop` 在指针旁显示文件菜单，样式为 `.dk-file-menu`。macOS 使用原生菜单。两者共用操作分组和目标。Windows 托盘仅监听右键并按需弹出原生菜单，不同时设置常驻菜单。
- 桌面头像菜单由 Electron 原生绘制。外壳 v18 起接受头像底部坐标，按平台的默认原生菜单行高估算弹出位置，屏幕边缘由系统避让。
- 独立设置窗口在 `50-settings.css` 统一配置分组与控件的底色。正文区 `.dk-settings-main` 是与主窗口 `.dk-main` 相同的内容面板，标题在面板内；面板里的分组用细线描边，不加投影。本机存储和传输嵌入设置窗口时也使用相同的配置分组底色，外观缩略图分别使用各自的主题令牌。
- 桌面标准弹框经 `05-controls.css` 统一居中、正文滚动、底部操作区、按钮高度和输入焦点，覆盖设置窗口宽度命中的网页窄屏样式。快速查看和预览仍由 `45-viewer.css` 提供窗口外框，独立的服务器连接窗口经 `52-auth.css` 与桌面弹框对齐。
- 编辑服务器连接时，内置页直接显示代理选择，通过 `connect:fit-editor` 上报标题、字段和操作的自然高度。主进程校验调用来源并按工作区限制窗口高度，旧外壳仍使用靠内容排列的表单和正文滚动。首次连接的高级网络仍可折叠。

- `preview-web-snapshot.tsx` 负责网页快照阅读、目录卡片、ZIP 条目读取和版本切换。卡片数据只读经过校验的可选 `layout.json`，外链仅通过用户点击打开。`markdown.tsx` 的 `localImagesOnly` 禁用正文中的远程和内嵌图片地址，只通过同包条目映射显示图片。
- 投递链接 `/drop#<令牌>` 由 `user.tsx` 在工作区会话加载前分流，访客页复用公开分享页的外壳。二维码只在有需要时通过 `qr-code.ts` 加载同源构建产物，由 `qr-code-engine.ts` 本地编码。`build-apps.mjs` 将二维码库的 MIT 许可并入 `preview-licenses.txt`。
- 新书籍上传通过 `bookCoverSource` 判断明确电子书／漫画格式，在已有生成票据内调用 `createBookThumbnails`：服务端提取原图，浏览器生成三尺寸。`ThumbnailEditor` 为这些格式显示「内置封面」，不增加在线查找或截图；PDF／TXT 不显示此来源。文件页和媒体库通过 `useThumbnailBackfill` 为可见的缺封面书籍补图。详见 [书籍封面读取](../book-covers.md)。

- 媒体库 `MediaItems` 的右键与更多菜单共用 `itemMenu`，照片／影视／书籍卡片及专辑／搜索／歌单曲目都可编辑信息。右键状态按文件 key 解析最新项，滚动或条目消失时关闭；菜单 portal 到页面根部。`MetadataEditor` 由外层 `MediaLibraryView` 持有，避免查询刷新卸载编辑器。歌单监听 `FILE_UPDATED_EVENT` 合并最新文件字段并保持顺序。
- 元数据字段的恢复操作复用 `Button size="sm" variant="ghost"` 与 `metadata-field-reset`，使用辅助文字色和恢复图标，不再用 `.link-button`；保留原有恢复后待保存的语义。

- 媒体库详情页头、曲目行与封面在 `18-library.css` 中统一。相册按 `dimensions` 等高排布，保留文件响应里的尺寸缺省情况；封面读取沿用媒体库提供的样本和既有规格。
- 桌面壳只在影视文件夹详情交由 `MediaLibraryView.folderLayout` 渲染页头，避免同时显示工作区标题。`35-pages.css` 的 `.is-workspace-folder` 负责操作换行、收录筛选和视频网格，详情仍共用媒体库的数据与播放入口。

- 桌面外壳 `.shell` 提供工作区底色，个人空间与系统管理的 `.main` 直接铺在该底色上，`.sidebar` 使用主题侧栏色与细分界线，内距和最大宽度由 `.main-inner` 管理。登录与初始化使用各自的内容表面。`01-base.css` 集中处理按钮、输入与组合框、菜单、弹窗和提示。公开页、任务、文档、助手和命令面板引用 `--surface-raised`、`--surface-inset`、`--edge-highlight`、`--shadow-workspace` 和 `--workspace-radius`。组件浮层保留独立定位和焦点管理。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。web/src 的组件、预览引擎、文档站、样式与主题。

- `SearchInput` 传入 `onSubmit` 时提供可点击的搜索按钮（`.search-submit`，在 `01-base.css` 里统一排到左侧当放大镜用，页面不要再单独覆盖它的样式），与回车走同一表单提交路径；即时筛选只传 `onChange`。通用 `Modal` 堆栈最底层负责全屏模糊，上层只叠轻遮罩。页面滚动锁同时约束文档根节点和 `body`，最后一个弹窗关闭时恢复页面位置。标准弹窗的正文滚动、底栏固定。危险确认无输入时先聚焦「取消」，未处理的提交失败留在弹窗。紧凑 `EmptyState` 沿用所在面板的边界，虚线只用于可拖放区。

- `thumbnails.ts`：网页上传优先从本地文件取内嵌封面，视频没有时按既有时间点截图并过滤空白画面；音频仍只取内嵌封面。预览页的 `videoPreviewThumbnails` 没有内嵌封面时返回 `null`、交还生成权，不能写入 `none` 阻止浏览补封面截图。详细约束见 [media.md](media.md)。

  - `ui.tsx`：设计系统基元（按钮、表单、弹窗、菜单、toast、格式化、配置页的 `SetupGuide` 配置指南）。新界面必须复用这里的组件。弹窗里再打开的 `Modal` 经 `ModalDepth` 上下文按嵌套层级排序（`--modal-depth` 提高 z-index，`modalStack` 按层级插入并由 `syncModalInert` 只让最上层可操作）：React 先挂载子组件，同一次渲染里同时打开的内外两层不能按挂载顺序叠放。列表行操作遵循 `DESIGN.md`「列表行操作规范」：一个快捷操作 + ⋯ 菜单，删除、禁用／启用等只放菜单末尾并确认。存储通道的指南步骤（`admin/bots.tsx` 的 `STORAGE_STEPS`）是管理员文档「存储通道」页的精简版，两处同步修改。
  - `shell.tsx`：应用外壳、登录页、首次初始化页。
  - `user/inbox.tsx`：从侧栏「收件箱」进入（`/?view=inbox`），读取当前账号的设置；目录可用时复用 `FilesView`，保留实际目录面包屑，打开其他目录走普通文件路由。收件箱设置是工具栏视图切换右侧的图标按钮（`FilesView` 的 `folderOptions`），复用 `FolderPicker`，加载、未设置和目录失效使用现有面板与空状态组件。文件变更与窗口重新聚焦触发可用性复查，收件箱设置保存成功时取消在途读取。
  - 菜单的二级菜单用 `MenuItem.children`（`ui.tsx` 的 `MenuList` 渲染，单独 portal 到页面根部）。文件页的「新建」菜单与空白处右键共用 `user/files.tsx` 的 `newItems`；可新建的文本类型在 `NEW_FILES` 里加一项即可（`api.createTextFile` 写空文件，打开预览时 `startEditing` 直接进入编辑）。空白处右键靠 `.files-view` 铺满一屏，行上的右键已 `preventDefault`，外层据此区分。
  - `files.tsx`：文件类型、预览入口与分享对话框。`preview-data.ts` 负责流式文本解码与 16 MiB 截断；`preview-text.tsx`、`preview-media.tsx`、`preview-image.tsx` 提供文本／音视频／图片界面（音乐用原生 `Audio` 自绘界面，动画是 `Turntable` 唱机（网易云式大唱片，封面占三分之二；转盘、光照层、轴心不随唱片转动；无封面时标签与背景用 `coverTint` 按文件名选的 `--series-*` 色调）：唱片用 JS 按速度缓动转动、唱针随播放落下／抬起，不接 Web Audio，所以 iOS 锁屏与后台播放不受影响；上一项／下一项、播放模式与列表按钮放在各播放器自己的控制条里）；`preview-*-engine.ts` 用 CodeMirror、markdown-it／DOMPurify、ArtPlayer、pdf.js 实现预览并按需加载；PDF 界面在 `preview-pdf.tsx`（只绘制视口附近的页并释放远处画布，文字层 CSS 取自 pdf.js 的 `.textLayer` 规则，改动时对照 `pdf_viewer.css`），pdf.js 的 Worker、字符映射、标准字体与解码器由 `build-apps.mjs` 复制到 `dist/pdfjs/<版本>/`，不加载外部资源（助手输入框 `composer-engine.ts` 同样单独打包）。同目录 LRC／SRT／VTT 查询沿用用户、管理员和公开文件夹的权限边界。
  - `markdown.tsx`：自带 Markdown 渲染器，直接产出 React 元素，不执行原始 HTML，链接只放行 http(s)/mailto；`highlight.ts`：正则语法高亮（每种语言一组规则，合并成一个正则扫描，规则内不得有捕获分组或后行断言）；`code.tsx`：带行号的代码块与 Markdown 围栏。新增语言只需在 `highlight.ts` 的 `RULES` 与 `ALIASES` 各加一项。
  - `user.tsx`（入口 `UserApp`，含移动对话框与拖放移动；「设置」不在侧栏，只从头像菜单进入，`user/account.tsx` 的 `UserSettingsPage` 分「账号」与「访问密钥」标签页，访问密钥是嵌入的 `KeysView embedded`，地址 `?view=account&tab=keys`，旧的 `?view=keys` 由 `readLocation` 兼容）；`user/folder-stats.tsx` 是目录统计弹窗（`GET /stats` 递归聚合，类型颜色用 `--series-*` 令牌）、`admin.tsx`（入口 `AdminRoute`，含系统设置）、`share.tsx`。
  - 文件助手：`assistant-api.ts`（接口类型与 SSE 订阅 `subscribeRun`）、`user/assistant.tsx`（右侧抽屉；右下角入口是 `user/assistant-launcher.tsx` 的 `AssistantLauncher`（只放助手），⌘/Ctrl+J，入口不在侧栏，见设计 §34；访问模式、浏览器工具执行）、`user/assistant-thread.tsx`（按轮分组的消息流：思考、工具时间线、各类卡片）、`user/assistant-bridge.ts`（文件页向助手暴露当前目录与选择）、`user/assistant-mentions.tsx`（@ 引用候选：由输入框报告 @ 片段，选中后经 `onPick` 插入 `@显示路径`（`mentionLabel`：普通 `/路径`，私密 `私密:/路径`），候选只来自当前目录及其子文件夹（搜索经 `api.searchFiles` 的 `prefix` 限定，范围由 `scopeOf` 统一计算），超出作用域时计算公共上级目录（只算普通引用）；已解锁时在私密空间页面或输入 `@私密:` 列出与搜索私密空间；候选保留文件记录以显示封面，宿主的 `fileIcon(kind, file)` 应在有封面时显示封面（桌面端用 `TypeIcon` + `rowCover`）；候选框是输入区的绝对定位子元素，`.assistant-composer > *` 的 `width: 100%` 必须由 `.assistant-composer > .assistant-mention-menu { width: auto }` 抵消，否则会超出右侧）、`user/assistant-composer.tsx`（输入框宿主，粘贴文件交给附件；粘贴的文字超过 `maxLength` 时经 `onPasteOverflow` 交给宿主转为文本附件，`composer-engine.ts` 的长度过滤器只拦截打字，粘贴不能走到它那里被静默丢弃）、`user/assistant-attachments.tsx`（聊天框附件：上传托盘、消息里的附件与「保存到我的文件」）、`admin/assistant.tsx`（控制台「文件助手」五个标签页（相关页面用分段切换，每段仍有 `/admin/assistant/<分段>` 地址）、模型选择与模型目录、用户策略对话框）。开关控件用 `ui.tsx` 的 `Switch`（表格行内用 `Switch compact`）。
  - 文档站位于 `web/src/docs/`：`docs.tsx`（外壳、`/docs/<页面>` 路由、完整目录、⌘K 搜索）、`docs-ui.tsx`（排版组件）、`docs-content.tsx`（使用指南与接口参考；示例地址取自 `/api/public/v1/config`）、`docs-admin-content.tsx`（部署与管理指南）。全部内容由主应用统一公开展示，无需登录或区分角色。修改接口、限制或 S3 兼容性时必须同步更新对应内容文件。
  - `styles/`（原 `styles.css`，按领域拆成多个文件，构建时拼接）：全部样式与设计令牌；只引用 CSS 变量，深色模式只覆盖令牌（`:root[data-theme="dark"]`，不要再用 `prefers-color-scheme` 媒体查询）。字号用 `--text-*` 阶梯（11/12/13/14/16/20/22/28），圆角用 `--radius-2xs…xl` 与 `--radius-pill`，不写半像素或裸值；令牌块之外不写十六进制或 `rgba()` 颜色，深色媒体画布用 `--on-dark-*`／`--shade-*`／`--dark-surface*`；内外边距与间隙按 4px 网格；文件图标保留统一折角形状和格式记号，文件工作区的 PDF／视频／音频／压缩包记号使用低饱和色，其余使用 `--glyph-mark`。表格数值列用 `cell-size`／`cell-count`（右对齐、等宽数字），指标卡片的数字交给 `Stat` 的 `formatCount`。设置类表单有未保存修改时调用 `ui.tsx` 的 `useUnsavedChanges(dirty)`，标签切换等应用内导航先 `await confirmLeave()`（`user.tsx` 的 `navigate` 已统一处理）；`useUnsavedChanges` 是 Hook，必须放在组件的提前返回之前。系统设置类卡片的表单加 `settings-form` 类即得到「灰色标题条 + 每项一行、控件靠右」的版式（`05-share-docs-admin.css`），里面的 `.form-row` 会被拆开；弹窗里的表单不要加。
  - `theme.ts`：明暗与配色分别存 `tessera-theme` 与 `tessera-color-theme`，写入 `data-theme` 和 `data-color-theme`，主站同源标签页同步。存储键、配色 ID 与回退规则和 `build-apps.mjs` 生成的首帧脚本保持一致。`user.tsx` 的 `ColorThemeDialog` 复用 Modal 与原生单选，窄屏使用紧凑的双列色样。默认配色为品牌蓝（`brand`），浅色与深色的令牌块分别兼作 `:root` 和 `:root[data-theme="dark"]` 的回退。没有保存配色或值无效时使用品牌蓝，已保存的有效 ID 优先。墨白（`white`）保留单色按钮和选中态，链接靠 `--link-underline` 常显下划线。其余配色为青金蓝（`lapis`）、松石绿（`teal`）、暖砂（`sand`）、鸢尾紫（`iris`）、蔷薇红（`rosewood`）和金桂（`osmanthus`）。各配色的浅色和深色令牌覆盖画布、内容面、线条、文字和强调色。新增配色时同步 `COLOR_THEMES` 与 `build-apps.mjs` 的 `colorThemes`，在 `00-tokens.css` 写齐浅色和深色两个令牌块（选择器同时带 `.color-theme-option[data-color-choice=…] > .color-theme-swatch`，色样直接取这些令牌），`tests/test_color_themes.cjs` 会校验 ID 一致与令牌齐全；对比度要求见 DESIGN.md。强调色实底上的文字用 `--on-primary`（随明暗切换），不要用固定白色的 `--on-accent`。工作区背景、侧栏与文件列表使用 `--workspace-*`／`--sidebar-surface`，页面与组件共用基础表面令牌。

- 文件页复用 `isArchive` 判断单包，在单选后的顶部操作栏、更多菜单和右键菜单提供「解压」，打开 `ExtractDialog`。本人文件预览也可打开同一对话框。7z 和 RAR 分卷从文件页多选栏或右键菜单进入同一弹窗，附带 `volumes`，显示卷数与合计大小，缺卷提示由后端返回。检查结果为 `format: "7z"` 或 `"rar"` 时显示密码输入，加密时填写。任务返回 `password_error` 时提供「重新输入密码」，保留保存位置和同名设置。进度未知时沿用任务进度条。
- 解压任务准备暂存时返回 `staging` 与压缩输入已读字节，`ExtractDialog` 显示准备进度。进入解压后沿用文件进度。
- 管理端 `admin/resources.tsx` 是一个表单分五个 `Panel`（资源模式、文件读写、离线下载、封面与服务器暂存、Telegram 与维护）；接口 `describe()` 返回启用中的账号数 `accounts`，只有一个账号时隐藏「每个账号同时读取数」并用 `normalized` 让它随「同时读取数」保存与比较。「文件读写」里用 `Field` 配置 7z、RAR、XZ 与 ZIP LZMA 共用的单任务解压内存。留空提交 `sevenzip_memory_mib: 0`，由服务器自动计算；「当前生效」读取 `effective.sevenzip_memory_mib`，配置被服务器预算收紧时显示实际值。
- 构建与分块（`build-apps.mjs`）：主应用用 Rollup 分块、esbuild 转译与压缩，`import("./x")` 就是按需分块，太小的分块会合并（`experimentalMinChunkSize`）；首屏需要的静态分块写进 `modulepreload`，浏览器一次并行取回。登录后的各页面、对话框（`user/dialogs.ts`）、预览窗口、文档站、系统管理、文件助手抽屉都是按需分块；设 `ANALYZE=1` 构建会列出首屏各模块的大小，改动后首屏变大先看它。页面用 `lazy.tsx` 的 `lazyView`／`lazyComponent`／`Loadable`（加载中显示 `FullPageLoading`，失败给「重新加载」，抽屉用 `fallback={null}` 静默）与 `preload`（空闲时预取）；分块与预览引擎一样保留旧文件，已打开的旧页面仍能加载。构建最后为 dist 下的 js／css／wasm／json／svg／txt 预生成 `.br` 与 `.gz`（文件名带哈希或在版本目录里的只压一次），`static.py` 按 `Accept-Encoding` 返回并带 `Vary`，`index.html` 由服务端改写、不预压缩（`tests/test_auth.py`）。轻量入口模块：`admin-modules.ts`（菜单清单）、`user/assistant-hooks.ts`（助手配置与 ⌘J），不要让外壳再静态导入分块里的重模块。
- 样式在 `web/src/styles/`：`00-tokens.css` 是全部令牌（含 `--z-*` 层级、`--leading-*` 行高、`--shadow-dark-*`），其余按领域编号；新页面的样式加新文件或放进对应领域文件，编号决定层叠顺序。断点只用 480／640／760／860／960／1100（高度 640／720），页面级层级只用 `--z-*`。
- 命令面板 `user/command-palette.tsx` 挂在 `PreviewHost` 内，从全站搜索按钮和 ⌘K／Ctrl+K 打开。网页命令来自 `user.tsx`，`preferredIds` 为当前场景配置常用项。桌面通过 `showAllByDefault` 默认列出全部命令，空查询时操作优先，传入 `showCloseButton={false}` 让搜索框占满整行。文件查找经 `api.searchFiles`（200 ms 防抖，8 项），输入后文件优先，失败时可重试并继续使用本地命令。手机首次打开时焦点留在弹窗，点输入框才弹键盘。桌面样式在 `desktop/styles/05-controls.css`。
- `Notice` 承载需要保留的状态、原因和重试入口。右上角 `Toaster` 用于短报，合并同文案、同语气且不带操作的提示，原始 ID 仍分开，私密锁定或离开时可精准撤掉提示和撤销回调。带操作的提示不合并，`toast.status(名称, 文案)` 供连续调速、调整歌词时间等原地更新。同类读屏播报与视觉列表分离，手机关闭和操作按钮使用 44px 命中区。
- 系统管理的文件助手页拆在 `admin/assistant/`（每个标签一个文件，`shared.tsx` 放共用常量与格式化），`admin/assistant.tsx` 只负责分发并转出 `AssistantPolicyDialog`／`price`／`tokens`。
- 媒体库 `user/library.tsx`：「最近」与「相册」（只含图片）「影视」（视频）「音乐」（音频）「书籍」（电子书）读 `GET /api/user/v1/library?view=recent|photos|videos|music|books`（`UserApi.library`，键集分页，只含普通文件；`q` 匹配授权前缀下的相对路径，音乐另匹配 `file_metadata` 的歌名、艺人、专辑；`folder` 只列该文件夹直接包含的文件，照片按拍摄时间、其余按路径，空值为根目录）。相册、影视与书籍首页按所在文件夹分组：`GET /library/folders`（`UserApi.library_folders`，只接受 photos／videos／books，`rtrim(key, replace(key,'/',''))` 取父目录、窗口函数给数量／大小／最近时间与 4 个样本，最多 `LIBRARY_FOLDER_LIMIT` 个文件夹，按最近时间倒序），打开文件夹的地址是 `?view=photos|videos|books&folder=<路径>`。音乐按专辑：`GET /library/albums`（`UserApi.library_albums`，`_ALBUM_SQL` 只按去掉首尾空白的专辑名归类、不区分艺人，没有专辑或没有标签记录的歌曲归为空串「无专辑」并排在最后；样本按 `_TRACK_SQL` 曲目号排序，第一首有封面的作专辑封面），`library?view=music&album=` 列一张专辑，地址 `?view=music&album=<专辑名>`。`location.prefix` 带前导 `/` 区分「无专辑／根目录」与未打开。搜索结果按文件夹（音乐按专辑）分段。影视／书籍文件夹与专辑打开时读完（上限 5000）并按曲目号／文件名自然排序；曲目行左侧显示列表内序号（`index + 1`，不显示标签里的原曲目号，合并或只收录部分曲目时会跳号）与每首自己的封面小图；预览用 `anyFolder` 让播放列表跨文件夹；打开专辑时为最多 60 首没有标签记录的歌曲补读 `/media/info`（补读后下次进入才会归到对应专辑）。样式类名用 `media-folder*`（`.folder-card`／`.folder-cover` 已被文件网格占用）。专辑与歌单卡片外层是 `.media-folder-card`：里面并排放打开详情的 `.media-folder` 按钮和 `CoverPlay` 播放键（按钮不能嵌套），播放键用 `albumTracks`／`playlistTracks` 读出全部曲目后经 `previewRequest` 打开播放器；专辑与歌单详情的页头传 `view="music"` 得到书页式版式（`.album-header.is-music`，样式在 `18-library.css` 的「纸本书卷版式」一节），总时长用 `totalTime` 格式化，曲目序号补成两位。补封面用 `user/thumbnail-backfill.ts` 的 `useThumbnailBackfill`／`useLibraryBackfill`（网页文件页、媒体库与桌面文件页共用）：列表里缺封面的图片（≤64 MiB）、视频、音频、书籍与 SVG 由浏览器生成并上传，借用 `/thumbnail/claim` 生成权互斥（没有写权限或别处正在生成时跳过），目录呈现后延迟开始，每次浏览最多 200 个、逐个读取，页面隐藏时不再开始新工作。回源用 `cover_read=1` 按后台名额处理。短期重试信息只存在内存，旧版写入 `localStorage` 的失败路径会清掉。回归 `tests/test_library.py`。星标视图与音乐歌单见 [telegram-stars-playlists.md](telegram-stars-playlists.md)。
- 媒体库分组接口（`library/folders`、`library/albums`）按 `offset`／`limit` 分段，返回 `total`、`files`、`next` 与 `snapshot`；第一段把排好的分组存成快照（`library_groups.Snapshots`，10 分钟不用过期，最多 32 份、合计 10 万组），续取带上 `snapshot`，不再重新汇总，翻页期间增删文件也不会漏掉或重复。快照失效时旧的 `offset` 不再有意义：服务器从头返回到同样的位置并标 `restarted`，页面整份替换，不能接在后面。一组的样本全被删除时按最新汇总换上这一组，确实空了才跳过（留 `count` 为 0 的空位，后面的位置不变）；`total`、`files` 与专辑数都从快照当前的分组算出，不要另存一份。第一段总是最新结果（内容没变时按 `Metadata.revision` 复用）；封面样本每段单独读取。首页每段 120 组，滚动到底部续取（`useMoreGroups`），已显示的数量记在 `groupsShown`，刷新与返回时按这个数量重新读取。数量一律用服务器给的合计，不要从已加载的分组累加。
- 媒体详情里的分隔线用 `--collection-rule`（`18-library.css`，半透明墨色），不要用不透明的 `--line`：它在光晕上会变成白线。
- 媒体详情的光晕（只在网页端，桌面端 `workspace` 时不渲染）与展开过渡：`Ambience` 用 `cover-tint.ts` 的 `useCoverPalette`（播放器的 `usePreviewCoverTint` 也在这里）从小图取两种颜色，只画静态渐变，不要改成大图模糊。卡片带 `data-place`，`user/cover-morph.ts` 用 View Transitions 把卡片封面和头图标成同一个 `collection-cover`；同一时刻只能有一个元素用这个名字，卡片只在过渡期间临时标记。详情读取完成前用 `opening` 里的卡片样本作封面。音乐没有专辑的歌曲：服务端 `library_albums` 的 `folders`，位置写成 `folder:<路径>`，读取时 `album=""` 与 `folder` 一起传。

- 脚本安全解锁页 `grabber-private.tsx` 是独立入口，`node build-apps.mjs` 默认同时构建 user 与 private，后者输出 `dist/grabber/index.html`；它不加载主站会话 Provider，不读 Cookie，以专用 MessagePort 接收当前脚本的密钥与安装标识，密码不离开 Tessera 来源。仅该 HTML 的响应允许跨站嵌入，主站保持 frame-ancestors none。表单复用 ui 基元及现有通行密钥验证，样式在 `18-grabber-private.css`，窄屏输入字号至少 16px。

- 「编辑信息」窗口为 `user/metadata-editor.tsx`（样式 `59-audio-editor.css`），由文件菜单、媒体库与 PreviewHost 打开，私密锁定时卸载。通过 `Modal.headerTools` 挂载页签。左栏为封面和文件摘要（外框比例由图片 `onLoad` 写入 `--cover-ratio`，底色用 `cover-tint.ts` 的 `useCoverPalette`），右栏为文件名与按类型显示的信息、歌词／字幕、封面。信息读取中也渲染同一组字段（禁用），不要换成单独的加载画面，否则读完版面会跳动。桌面端通用表单样式不能覆盖正文内距或歌词编辑区高度。底栏一个「保存」（流程见 [media.md](media.md)）；未保存修改用 useUnsavedChanges，关闭时确认。保存会轮询 `media/edit/jobs`，取消后检查是否已提交；成功后更新播放器、目录、专辑与缓存。在线歌词可写入文件的独立元数据，也可从编辑窗口选择候选。

- 元数据编辑器按音频／视频／其他文件显示相应页。切换标签保留草稿，底栏提示待保存的部分，封面沿用独立保存流程。在线信息对照优先显示不同字段，窄屏保留当前值；字幕空状态可直接查找、上传或从同目录导入。详见 [文件级元数据](../media-metadata.md)。
- 音乐的 `.audio-backdrop` 是沉浸式封面画布：封面 `blur(120px) saturate(1.4) brightness(.5)` 铺满整个播放器（无封面时用 `--preview-tint` 两团柔光），`.preview-player-audio::after` 叠暗角与底部压暗保证文字和控制条对比度；控制条不加分隔线和底色，与画布融为一体。同一份整图采样色经 `PreviewTintContext` 复用到音视频画布，并经 `Modal.backdropStyle` 传给外层遮罩、文件窗口与最小化小窗。内联媒体预览独立复用相同方法。模糊层外扩至少约 3σ，之后裁切边缘。音频队列是按当前色调压暗的半透明卡片，带圆角和投影。宽窗口与矮横屏在右侧留边悬浮，窄窗口在控制条上方留边悬浮。通过 portal 打开的菜单按预览类型选择深色表面。唱片投影要落在 `.audio-body` 的留白内。
- 音频控制条：播放模式、歌词、播放列表按钮在宽播放器上带短文字（`MediaButton` 的 `text`，容器宽度 ≤600px 时只留图标），开启状态只用颜色区分（开启纯白加粗、关闭半透明灰），不加底色，也不用图标下的小圆点。队列是独立滚动的浮层，打开时 `.audio-body` 内的唱片与歌词保持原位，键盘焦点进入被队列遮住的控件时收起队列并保留焦点。
- `preview-media.tsx` 的 `VolumeControl` 在网页完整播放器中水平显示，在桌面完整播放器中竖向显示，音频迷你播放器使用行内水平滑条。迷你状态行不可按歌词有无切换显隐。
- 播放模式菜单支持直接选择，主播放器与小窗都标明当前模式。歌词不用底框高亮：当前句 `--audio-ink` 加微光并放大 4%，未唱到的句子 `--on-dark-40`、已唱过的 `--on-dark-24`（悬停底色只在 `hover: hover` 设备上出现，触屏点过后不残留）。`centerLyric` 把当前句停在 `.audio-lyrics` 的 `--lyric-anchor` 处（宽播放器 .3，≤600px 容器 .4），`::before／::after` 留白按锚点计算；歌词区在宽画布上铺满右栏剩余高度，不再限高。矮窗口的唱片与标题并排布局只用于横向窗口（`orientation: landscape`），竖屏手机保持上下排列。歌词手动滚动后保留浏览位置，回到当前句后恢复自动跟随。视频字幕入口随 ArtPlayer 控制条布局，窄屏保留；菜单需要沿用预览的全屏挂载规则。

- 页头 `.page-header` 宽屏是网格（面包屑／标题／说明分三行），行距固定 8px，不要回退成沿用基础 `gap: 24px`（会让标题与说明、面包屑之间各空 24px）。媒体库里的无封面占位 `.library-view .tint-cover` 把 `--cover-tint` 与 `--surface-sunken` 混成低饱和色块；歌单详情的曲目面板与页头同宽，不再限制 960px。
- 骨架屏：`ui.tsx` 的 `SkeletonCards`／`SkeletonTracks` 与 `SkeletonRows` 共用 `.skeleton` 闪光（`02-layout.css`，减少动态效果时停止）。媒体库 `LibraryState` 的 `skeleton` 按视图传入同形骨架（`itemsSkeleton`／`foldersSkeleton`）。`FileThumbnail` 加载中（含等待重试，`useImageRetry` 的 `gaveUp` 才是放弃）铺 `.thumbnail-skeleton`，`FileVisual` 用 `is-loading` 闪光；加载状态按地址记录，不在 effect 里重置。歌单分享页 `/m/` 的页头不放进卡片，直接放在页面顶部的氛围底 `.playlist-stage` 上（第一张封面的大幅模糊叠歌单名色调光晕，向下渐隐），曲目在下方的 `.playlist-tracks-card` 里（桌面多一列专辑，≤860px 并回副标题），首屏是同形的 `PlaylistShareSkeleton`。分享页顶栏统一用 `share.tsx` 的 `ShareBar`：`position: sticky` 固定在顶部，页面有氛围底（`.share-page.has-stage`，文件分享页是很淡的 `.share-stage` 光晕）时在顶端透明、滚动后（`is-scrolled`）才加半透明模糊底与分隔线；歌单页用 IntersectionObserver 观察页头操作按钮，滚出顶栏后在顶栏中间显示封面、名称与播放按钮（`compact`／`compactVisible`），窄屏此时隐藏品牌名与分享类型。书籍网格最小列宽 116px（窄屏 3 列），书籍文件夹 136px。
- 媒体库收录设置：`user/library-policy.tsx` 复用 Modal、单选与 FolderPicker，文件／目录／多选入口共用。`library.tsx` 的上下文共享 included／excluded／all，查询、目录样本、专辑统计与全部播放采用同一范围；保存后广播 `LIBRARY_UPDATED_EVENT`。书籍使用 3:4 卡片，PDF／TXT 默认在未收录中，可按文件或目录加入。只改展示偏好；规则契约见 [媒体库与收录管理](../media-library.md)。

- 浮层退出动画在 `web/src/overlay-leave.ts`：`fadeOut` 在组件的布局清理阶段克隆 DOM 副本淡出，React 照常立即卸载，业务代码不需要等待动画。条件渲染的浮层用 `useFadeOutRef`。副本去掉 id、name、焦点和密码值，超过 1200 个节点或含 video／canvas／iframe 时跳过，减少动态效果时跳过。新增私密内容的清除路径时，确认触发了 `tessera:private-locked`。
- 桌面端的悬停提示由 `web/src/desktop/tooltip.ts` 接管 `title`，不要另写提示组件。它在悬停期间把 `title` 移走，离开时放回，给没有名称的图标按钮补 `aria-label`。

## 用词表

网页端与桌面端的用户可见文字统一使用下面的说法（新增界面、提示和助手公共知识时同样遵守）：

| 场景 | 统一为 | 不再使用 |
|---|---|---|
| 跳到云端文件所在的文件夹 | 打开所在文件夹 | 打开所在位置、在 Tessera 中显示 |
| 本机文件在系统文件管理器里显示 | 在访达中显示／在资源管理器中显示（`native.ts` 的 `revealLabel`） | 在文件夹中显示、打开所在位置 |
| 写入剪贴板 | 复制（复制链接、复制分享链接、复制应用内链接、复制失败原因） | 拷贝 |
| 打开文件 | 打开 | 打开预览、预览 |
| 本机列表中的任务：进行中 | 取消（菜单里可写「取消下载」「取消上传」） | — |
| 本机列表中的任务：已结束 | 移除（只去掉记录，不删文件） | 从列表中移除、删除任务 |
| 服务端保存的任务（离线下载） | 删除任务（服务端记录随之删除，需确认） | — |
| 编辑文件名、媒体信息与封面的窗口 | 编辑信息（非音视频文件在桌面右键里叫「设置封面」） | 编辑元数据 |

- 完成提示用「已…」开头：「已重命名为“x”」「已复制分享链接」「已移到回收站」；失败用「无法…」或「…失败：原因」，不要写「操作成功」「出错了」。
- 按钮直接写动作（不加「点击」）；确认框标题用问句，主按钮写具体动作（「移到回收站」「放弃修改」），不写「确定」。
- 菜单和按钮文字不加省略号（见 `DESIGN.md` 第 10 条）；菜单分组见 `DESIGN.md` 第 9 条与 `desktop/DESIGN.md`「右键菜单」。
- 任务状态分组统一为「全部／进行中／需处理／已完成」；离线下载沿用服务端的「已停止／失败」。

## 桌面端传输和浏览（外壳 v44）

桌面 preload v44 提供 transfers.history、retryFailed 与 fetch.search。页面按接口存在性决定是否用新路径。传输列表用 TaskTable 的受控排序和 TaskPagination，避免对当前页再次切片。旧外壳继续使用原列表逻辑。

## 桌面诊断与整理（外壳 v45）

设置性能页按 app.performance 能力显示。导出按钮由设置页头统一渲染，性能页不可用时回退到关于页，传输异常提示同步指向可用分区。数据每 3 秒采样，隐藏即停止。操作面板复用 Modal，异步请求检查组件存活与会话。桌面媒体库通过 thumbnailCache 注入封面复用与调度，共享组件不识别运行终端。

短设置窗口的导航要在 680×460 下核对首尾入口。不对所有滚动强行同步刷新，只有虚拟节点全部在视口外时才立即补齐。音乐库的播放按钮由当前范围的实际歌曲数量及搜索结果决定。

桌面间距使用 --space-xs 至 --space-xl。正文使用 --font，数据使用 --mono。手机触控高度不覆盖桌面控件。性能折线仅展示真实采样，隐藏时暂停。

主窗口内的预览和快速查看随视口变化。独立预览窗口由主进程按主窗口内容区决定初始尺寸，受显示器工作区限制，页面填充窗口。

桌面助手各视图共用主区内垂直居中的浮层，最大高度为 90dvh。欢迎页按 assistant-welcome 容器的实际可用高度排布，从顶部开始显示。欢迎区水平居中，顶部留白最多 56px 加滚动区内边距。小窗口压缩问候区和六个快捷入口间距，输入框固定在底部。

媒体滚动差异由 folderLayout="workspace" 传入。桌面 35-pages.css 分配剩余高度，首页搜索和集合页头在滚动区外，矮窗口压缩页头。

旧外壳升级页订阅 shell:update，区分准备、下载、等待重启、手动安装和重试。内存释放后的延迟查询不能重新打开已关闭的明细。

侧栏滚动渐隐以 10px 为限，定位时读取 scroll-padding，保留 12px。任务搜索与操作组在窄窗整体换行，弹出菜单继续使用 portal。

设置搜索仅索引静态标签和关键词，不读取配置值。新增设置时同步 SEARCH_ITEMS。高级诊断使用原生 details，内存趋势采样间隔过长时重新开始。

独立音乐窗口将最大化状态订阅经 audioPlayback 注入预览组件，复用 filePreview.onMaximized，只允许音乐窗口自身的主框架查询原生状态。

开发预览时先在 web 运行 `node build-apps.mjs`，再在 desktop 运行 `TESSERA_LOCAL_UI=1 TESSERA_DESKTOP_PROFILE="$(mktemp -d)" npm start -- --settings=image-host`。仅开发版从 web/dist 加载桌面与预览资源。未连接服务器也能查看设置，云端操作仍需连接并登录。

- 文件外链设置按 preload v46 显示。目录使用 FolderPicker，配置只在设置窗口读写，剪贴板记录由主进程管理。「最近复制」按上传状态显示标记，点击时重新判断，避免使用展开菜单时的旧状态。

- 文件外链上传提示使用独立沙箱预加载脚本，仅接收主进程的文案、状态和百分比，不加载工作区页面。

- preload v47 的 copyExternalLink 限主工作区调用，工作区设置只接收目录前缀，旧外壳隐藏类型选择与外链复制。保留 image-host 分区名兼容旧入口。

- 桌面下载表单由 preload v49 的 `transfers.fetch.magnet` 注入能力。输入有以 `magnet:?` 开头的行时强制本机并禁用执行位置，旧外壳与网页端拦截，不能转交服务器。确认页是 `web/src/user/magnet-review.tsx`（筛选、目录分组、默认勾选 `defaultMagnetSelection`），提交的是种子内的文件索引；返回或关闭对话框时取消未提交解析。

- 普通文件根目录的叫法：网页端「我的文件」，桌面端「全部文件」。网页与桌面共用的组件（媒体库、收录规则等）显示根目录时调用 `web/src/user/root-label.ts` 的 `rootLabel()`，桌面入口 `desktop/main.tsx` 启动时 `setRootLabel("全部文件")`；组件里不要写死「我的文件」，也不要判断是否桌面端。
- 按需加载用 `lazy.tsx` 的 `lazyView`：直接渲染还是经过加载包装在挂载时决定，之后不能切换，否则父组件重渲染会把组件卸载重建。加载失败的原因保留到重新挂载：渲染时清掉会让 React 的出错重试变成无限循环（表现为窗口空白、CPU 占满）。桌面各窗口的入口用 `windowChunk` 包一层：分块取不到时先向服务器取一次最新入口（外壳会复用内存里的旧入口页）再重新加载，30 秒内只换一次；服务器对不存在的带哈希文件返回 404，不退回首页。弹窗加载失败时提示并调用它的 `onClose`，下次点击会重试。工作区里能打开的页面和弹窗（`user/dialogs.ts` 的 `DIALOGS`）都在空闲时预先下载，新增的要列进去，否则服务器更新后仍开着的桌面版第一次打开它会失败。回归：`tests/test_lazy_view.cjs`。
- 文件类型图标：共用组件用 `files.tsx` 的 `FileGlyph`／`FileTile`；桌面入口启动时 `setFileGlyph(typeGlyph)` 换成桌面的彩色图标（`desktop/file-icon.tsx`），组件里不判断桌面端。
- 界面里动态的文件名、文件夹名统一用「」，不用“”。
- 桌面端页面级空状态（文件、分享、回收站、收件箱、任务页、媒体库、私密空间锁定页）统一用 `EmptyState`，位置由 `desktop/styles/05-controls.css` 的一条规则决定（所在区域顶部往下 12vh），不要在各页另写边距或居中；所有页面的标题都在同一行工具栏里，位置不随工具栏有无而变化。
- `MediaLibraryView` 的 `toolsHost`：工作区布局下把媒体首页的浏览工具传送到宿主工具栏（桌面传 `.dk-file-tools`）；`undefined` 时放在内容顶部（网页端），`null` 表示宿主页头尚未挂好、暂不渲染，避免工具先出现在内容里再跳走。页头里的排版规则在 `desktop/styles/35-pages.css` 末尾。

- 桌面独立播放器的普通播放队列最多传递 20000 项，窗口 IPC 载荷上限 32 MiB。当前文件不在刷新后的列表时，`previewQueue` 必须把当前文件放在队首，不能让播放窗口收到不含当前项的队列。

- 文件助手输入框和消息里的引用使用同一套行内布局（`.cx-chip`、`.md-mention`）。常规文件名连图标整项换行，超长文件名只在内部折行，保留完整路径提示和输入框原子删除行为。

### 桌面智能索引

- 外壳 v51 通过 `smartIndex` 暴露能力。未注入时隐藏侧栏、设置与助手开关。入口在 `desktop/smart-index.tsx`，沿用任务表，可见行按路径和 ETag 批量核对文件封面，外壳 v53 起支持本机临时小图。查询防抖 250 ms，30 项一页，旧请求不能覆盖新结果。窗口重置后清空搜索词、片段和授权。
- 智能索引保留 `TaskTable` 的虚拟行与检索快照，按页加载。切换条件或离开页面时取消旧请求。新外壳用 `fullPending` 标记待完整核对；知识库下载估算按目录与排除项绑定，修改范围后旧估算和确认失效。

- 独立视频窗口的采样回传使用一次性 token。主窗口只保留短期回调，视频窗口只上传当前画面的小 JPEG 和文件版本。任何窗口切换、锁定或文件替换都使旧 token 失效。

- 智能索引和知识库在可见时订阅 onIndexUpdated 并保留定时校对。知识库列表、片段和相近文件按 revision 刷新，范围改变丢弃旧页面状态。页码改变失败保留已加载列表。打开实时命中时要求当前 ETag，助手的历史引用仍可打开新版本并提示。

- 桌面外壳 v60 用 supportsIndexSearch 控制来源、精确查找与选段。索引高亮使用 index-files.tsx 的 ranges 对应原文偏移，不能直接显示归一化后的全文。助手的选段请求保留用户草稿并等待发送，切换对话或取消时移除引用。

- 知识库按名称和目录在已有列表中筛选，正文比例取 coverage，旧版只显示分析状态。卡片的打开按钮用 `::after` 铺满整张卡片，新增可点的内容要设 `z-index: 1` 才点得到。索引文件的类型图标一律经 `index-files.tsx` 的 `indexKind`。异常按钮打开详情时带入状态。索引摘要可用两行，虚拟行高度与 --task-row 同步。设置影响按相交目录和各库排除项计算。

- 智能索引设置的「运行诊断」和搜索项由 supportsIndexMetrics 控制，v61 起按需读取 metrics，不进进度轮询。无数据时保留暂无样本的说明，P95 必须标注样本量。


### 共享视觉和操作状态

- `styles/00-tokens.css` 定义控件尺寸、文字、选中、反馈与浮层，桌面同名令牌接入本机密度。离线连接页只加载桌面令牌和 52-auth.css，不可依赖网页样式提供的变量。改动后用完整构建和 Electron 自检复核。
- `ui.tsx` 的 LoadingState 用于等待反馈，行内状态传 inline。Button 文字加载时保留布局宽度。普通 toast 可暂停，私密锁定必须继续按 ID 撤下。颜色主题回归运行 tests/test_color_themes.cjs。
- 页码按钮、跳页输入和箭头均在 Pagination 内实现。避免在单个页面重写这些控件。桌面继续通过 TaskPagerHost 控制底栏位置，媒体翻章与文档上下篇保留独立导航。

- 公开分享页在 640px 及以下将「下载」保持为整行主操作，复制链接与保存入口并列放在次级操作行，分享权限、保存流程和桌面布局不变。
- 预览器在窄屏保持文件标题与窗口操作在首行，阅读工具独占下一行并可横向滚动；加载、失败和恢复动作留在内容区，不遮挡关闭与更多操作。系统设置保存栏在窄屏把未保存状态与操作分层，账号资料卡的头像操作独占下一行。
