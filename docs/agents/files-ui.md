# 文件页、预览与任务中心

- 桌面底栏的 CPU、内存工作集显示 Electron 应用进程汇总值。外壳 v42 支持查看分进程内存并释放空闲资源。释放目录快照时保留当前文件列表与选择。独立窗口关闭 3 分钟后仅回收仍空闲的窗口，清屏中和等待编辑确认的窗口除外。窄窗口将活动入口折叠，保留离线和本机存储操作。

- 桌面文件页的 `useLocalStates` 仅在可见或选中条目有保存进度时响应纯进度事件。完成、移除、规则和授权变化仍需要刷新。新版外壳按页返回存储记录，共享 `TaskTable` 的选择与排序交互。

- 桌面文件菜单「下载到」向 `downloadEntries` 传 `ask=true`。普通文件走主进程队列，私密文件逐个通过带 `ask_save=1` 的内容链接下载。主进程在 `will-download` 中同时检查此标志与 `askEveryTime`，只从系统对话框取得用户所选路径。私密文件不进入持久队列。回归见 `desktop/test/transfer.test.mjs`。

- 桌面目录由 `directory-filter.tsx` 对完整排序结果做本地过滤。选择、全选、键盘范围、预览队列和页面桥只操作结果。切换条件清空选择，刷新保持条件，切换路径重置。目录快照、重名检查和补封面仍使用未过滤数据。

- 桌面设置的空间管理用 `go:opened` 直接进入「传输 → 本机打开」，副本和下载任务沿用 `go:storage` 与 `go:downloads`。

- 桌面 `FileBrowser` 的上传和下载完成通知按受影响的目录和上级目录合并，普通与私密分开判断。后台重读间隔至少 3 秒，不能打断当前读取或加载下一页，完成后最多跟进一次待处理的核对。用户主动刷新、离开目录或切换账号仍可立即中止旧请求。

- 同目录批量上传完成和媒体字段变更合并 120 毫秒后按路径更新。选中少量文件优先使用已有键索引，右键和拖动不重复扫描整份目录。

- 桌面文件列表与下载列表按带修订号的地址共享小图，列表可复用同一文件记录的网格图。网格首先复用当前版本的网格图，未命中时用已有小图或缩小图占位，高清图就绪后再替换。未知修订号不代替具体版本，下载任务页刷新时优先使用服务器已经返回的正式封面信息。

- 桌面压缩任务按压缩／解压与格式组合筛选。压缩生成 ZIP，解压按服务端 format。批量取消只处理活动任务，先统一确认，再逐项经 `useArchiveTasks` 原有的普通或私密队列提交，保留已经解出的文件。

- 桌面文件页的 `load(true)` 在发起目录刷新时同时更新本机查询批次，工具栏、快捷键和右键刷新都要重新查询当前可见及选中项。普通滚动继续复用上屏同版本结果。

- 桌面空格快速查看与独立预览都通过 `versionedContentUrl` 发送 preview、v、size 及普通空间的 bucket_id，保持原始下载地址不变。

- 独立图片和文档窗口由 `file-preview-window.tsx` 通过 `PreviewChrome.windowMaximize` 注入原生窗口操作。回归同时检查菜单、Shift+F、系统还原和隐藏后重开，核对原生窗口尺寸与菜单文案。普通网页和主窗口内预览沿用弹层最大化。

- 目录回访先显示内存记录再读服务器。只保留完整结果，每个目录最多 10000 项。网页只记当前账号的未筛选普通目录（60 秒，最多 24 个目录、合计 24000 项），桌面工作区最多 60 个目录、合计 60000 项。本机记录先显示时，网络结果到达后按路径保留仍在列表中的勾选和键盘位置。文件修改或会话结束时失效，私密锁定清除桌面端的私密目录快照。两端切换目录取消旧请求，冷加载的占位按列表或网格显示。短日期共用 formatFileDate，桌面网格文件名保留扩展名。

- 桌面端文件预览使用固定石墨色表面，包括空格快速查看、完整预览、独立视频及应用内公开分享的预览区。主窗口的快速查看与完整预览默认使用 960 × 600px 的外框，有限空间按视口收缩。`FilePreview.pdfFitPage` 使 PDF 默认整页可见，仍保留缩放和翻页。文档和结构化数据复用局部令牌，PDF 页面、封面及图像保留原始色彩。

- 网页快照以 `.tessera-page.zip` 进入阅读预览。重用已有 ZIP 浏览和条目读取接口，按 ETag 读取 `manifest.json`、`article.md`、可选 `layout.json` 与允许的栅格图片条目。卡片图片限于同包条目，点击卡片才打开已验证的网页地址。旧快照或无效的布局信息回退到 Markdown。读取历史版本只查当前父目录，打开版本时验证来源，保留普通 ZIP 的条目浏览和下载途径。
- 普通子目录的上传菜单提供「扫码投递」，收件箱沿用相同入口。弹窗显示目标路径、有效期和可多选的文件类型。生成后可查看二维码、链接设置和已收数量，复制区占整行。关闭链接需确认。访客上传独立于账号上传队列，允许多选文件，逐项显示结果；客户端提供类型选择提示，服务端按内容检验。
- 新电子书／漫画上传复用封面生成票据：后端提取内置图片、网页生成三尺寸；文件页也会为浏览到的缺封面书籍读取并生成封面。编辑信息中的书籍「内置封面」只预览，保存后才写入独立封面。详见 [书籍封面读取](../book-covers.md)。

- 普通文件、文件夹菜单与多选工具栏的「媒体库收录」共用 `user/library-policy.tsx`。文件选择跟随／收录／排除，文件夹包含子目录；PDF、TXT 指定收录后归书籍。私密空间不显示此入口。保存广播 `LIBRARY_UPDATED_EVENT`，不改原件或触发预览重读；语义见 [媒体库与收录管理](../media-library.md)。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。文件列表、预览宿主、快捷键、收藏、筛选、搜索、分页、文本与图片编辑、解压与压缩、更多预览格式、任务中心。

- 桌面版进入子目录时只在当前目录内存记录中保存子目录路径与相对视口的高度。返回祖先目录且目标仍存在时，等虚拟列表占位高度提交后恢复定位。操作键盘、滚轮或指针可取消等待，外部链接优先。不同侧栏页面不共享滚动容器。
- 桌面工作区的普通目录和私密目录用 `api.readDirectory` 发起一次流式请求。收到结束批次后才按用户当前排序展示，文件夹在前，自然排序同值时用完整路径决定顺序。读取中切换排序不重新请求。失败时保留上一次完整结果，没有完整结果时提示重试。只有最近和收藏通过滚动哨兵按需翻页。`desktop/file-viewport.ts` 按实测列数、行高和间距渲染大目录可见范围，滚动容器为 `.dk-content`。上下各预留半屏，在剩余不足四分之一屏时换批。普通行和网格卡片通过 `memo` 复用，事件从 `actions.current` 取当前处理函数，不能捕获上一次选择或拖放状态。选择、排序及快速查看用完整数据，跨屏定位走 `revealKey`。本机状态只查视口附近和已选项目，离线时查询整份列表。图片、视频和音乐在交给主进程前用 `previewQueue` 保留当前项附近最多 500 项。
- 分享和回收站沿用 `useDirectory` 加载数据，复用 `useFileViewport` 挂载可见行。操作栏与重试提示在滚动区外，`.dk-collection > .dk-files` 是实际滚动容器。右键、Shift+F10、Home、End 及选择行为由 `useFileMenu`、`useListSelection` 配合处理。刷新失败保留当前列表并展示 `partialError`。
- 桌面列表和命令面板中的文件名复用 `GridName` 保留尾部和短扩展名。文件和文件夹在列表、网格及信息弹框中通过 `shareHasExpired` 区分有效、需要密码和已过期的分享。单选工具栏和右键共用 `shareTarget`，有效链接可复制或打开，停止分享前须确认。信息弹框的「分享设置」打开原有的分享对话框。
- Electron 文件右键「显示信息」以菜单打开时的目标项为准，由对应 `FileBrowser` 打开 `Inspector` 弹框。详情关闭或文件列表退出时释放目标，预览仍由同一个文件列表打开。
- Electron 的 `FileBrowser`、分享与回收站使用桌面行样式，设置里的密度预览沿用同一行高令牌。列的响应以内容区宽度为准，工作区右侧面板打开后仍保留名称和对应状态。大小列的标题与数值右对齐，其余表头与本机状态图标左对齐。`FileBrowser` 的表头分隔线按相邻可见列的实测宽度调整，并保存列宽偏好。列表按来源排序和游标加载。工具栏承载路径、视图、排序和文件操作。选中操作在右键菜单和表头，底部状态栏显示数量和大小。桌面全选限当前已载入项目，有后续页时在状态栏明确表示。快速查看的焦点及收起音乐后的键盘处理见 [桌面端设计规范](../../desktop/DESIGN.md)。
- 文件区在进入目录时主动接收焦点，方便直接按方向键。焦点样式区分当前项目和无活动项目两种状态，后者只在键盘导航时显示局部短线。
- 桌面虚拟网格上下各保留至少两行，用于提前读取和解码封面。高清图就绪后直接替换已有小图，不在移除占位后淡入。桌面网格复用 `FileThumbnail` 的加载和失败状态，传入 `TypeIcon` 作为与无封面文件一致的默认图标。图片居中裁切，与默认图标和加载占位共用 `.dk-tile-cover` 的 96×96 px 方框，样式限定在桌面网格。

- 收件箱（`?view=inbox`，`user/inbox.tsx`）使用 `FilesView` 的 `pageTitle` 和 `folderOptions` 把收件箱名称与设置入口放入页头，文件操作与面包屑沿用实际普通目录。`GET/POST /api/user/v1/inbox` 通过当前账号的会话与写请求的 CSRF 校验，返回 `{path, available}`，`{path: null}` 停用。`src/tgdrive/inbox.py` 以 `settings` 中的 `inbox.<bucket_id>` 记录目录路径，接受目录标记和隐式目录，按当前目录和上级的公开分享状态判定可用性。改名和移动后保留旧配置，删除账号时同步清除配置。复用现有表结构。
- 收件箱的 `MoveDialog` 提供快捷归档位置，复用账号常用文件夹和浏览器按账号保存的一个最近目标。快捷项仅选择目标，确认后沿用现有批量移动与同名处理；根据实际移动数量更新最近位置。目标目录不存在、属于私密空间或不能接收所选项目时，继续通过原目录选择器选择其他位置。

- `PreviewHost` 为文件页、最近和媒体库等预览接入手动截帧。桌面独立播放器直接使用 `PreviewModal`，由 `desktop/video.tsx` 接入同一保存流程。按当前播放项的实际来源判断写权限，公开分享、自定义来源与回收站不显示入口。
- 视频预览补图只按范围提取内嵌封面，没有时交还生成权、不写入 `none`；上传与浏览补封面（`thumbnail-backfill.ts`）优先内嵌封面、没有时截图，详见 [media.md](media.md)。

- 文本编辑（`preview-text.tsx` 的 `TextEdit`、`preview-text-engine.ts` 的 `setEditable`／`text()`、`text-encoding.ts`）：只给 `PreviewModal` 里本人可写的文本／代码文件（`ownSource` 且不在系统区，私密空间除外），保存经 `api.saveTextFile` 以 `If-Match` 条件覆盖（`ObjectService.put_object(if_match=)` 先预检、再在 `_commit_blob` 事务内复核，不符抛 `VersionConflict` → 409 `version_conflict`），冲突后用 `GET /files/info` 取最新版本。按原编码写回：`decodeText` 记录 `encoding`／`bom`／`exact`（GB18030 回退也用 fatal 解码，失败即 `exact=false`，不可编辑），GB18030 编码表首次使用时由浏览器解码器反推（0xA3A0 与 0xA1A1 同解为 U+3000，写回为 0xA1A1）；编辑器按 CRLF-only 设 `lineSeparator`，保存用 `state.sliceDoc()` 保留换行。保存后 `announceFileUpdated` 广播 `tessera:file-updated`，`PreviewHost` 更新窗口文件、文件页按目录刷新；`PreviewModal` 记下自己保存产生的 ETag，不因此重新读取（`TextEditing.load` 只在换文件、外部改动、重新加载时递增），文本 `PreviewContent` 按文件路径而非地址作 key。未保存修改经 `useUnsavedChanges` 与关闭预览的 `confirmLeave` 拦截。回归：`tests/test_text_edit.py`、`node --test tests/test_text_encoding.cjs`。
- 文件页（`web/src/user/files.tsx`）有缺缩略图的媒体时用 `POST /thumbnail/status`（`UserApi.thumbnail_status`，最多 200 个路径）轮询这些文件，10 秒起加倍到 5 分钟、最长 1 小时，不要改成整页定时刷新；列表变化经 `preview.sync` 同步给已打开的预览（`usePreviewPlaylist` 成员固定、内容取最新）。桌面预览窗口可拖动四边与四角调整大小（`Modal` 的 `resizable`，透明命中区通过方向光标提示，固定对边／对角，尺寸按名称存 `localStorage` 的 `tessera:window-size:<名称>`，双击边角还原）；手机与窄屏按媒体及屏幕自动适配，不使用桌面的手动尺寸。文件页的键盘快捷键挂在 document 上，遇到输入控件、菜单、弹窗、托盘、侧栏必须让行，按钮上的空格／回车只在最近一次用 Tab 移入焦点（`tabbed`）时让行——鼠标点过的按钮会残留焦点，弹窗关闭（含 Esc）也会把焦点还给触发按钮，`:focus-visible` 无法区分；右键菜单与行尾菜单共用 `fileMenu`／`folderMenu`。侧栏导航由 `AppShell` 的 `hrefFor` 渲染成真实链接，普通点击用 `isPlainClick` 判断后走应用内路由。
- 打包下载 `GET /api/user/v1/archive`（`UserApi.archive` + `stream_zip(..., nested=True)`）：只有它允许 ZIP 内带目录的相对路径，访客文件夹下载仍是扁平文件名；条目必须经 `content` 读取以保留私密空间的逐块授权校验。
- 文件类型筛选（`tgdrive/filekinds.py` 的 `kind_clause`，`/list`、`/search` 与公开文件夹 `/api/public/v1/folders/<令牌>/list` 的 `kind` 参数；可多选，逗号分隔取并集，前端用 `api.kindValues`／`toggleKind` 维护固定顺序；目录统计 `/stats` 用同一规则的 `kind_case` 分组。`/list` 带 `folder_previews`（每个目录最多四张已有小图，只在前 `PREVIEW_SAMPLE`=64 个文件里找），网格文件夹卡片用 `files.tsx` 的 `FolderCover` 显示）把前端 `getFileKind` 的规则译成 SQL，按顺序“先命中优先”（明确的音频扩展名排在 video/* MIME 之前，前端 `audioName`、后端 `_RULES` 中仅含扩展名的 audio 规则；离线下载保存时 `offline/service.py` 的 `_stored_type` 也把音频文件名上的 video/* 改成音频类型）；响应文件内容时 `_stream_object` 用 `filekinds.served_type`（与 `cache-store.ts` 的 `servedType` 一致，本机缓存 Worker 构造响应时同样使用）把明确音频扩展名上的缺失、通用二进制、video/* 或非标准别名类型换成标准音频 MIME——iOS 的 Safari／Chrome 只按 Content-Type 判断能否播放，回归 `tests/test_audio_type.py`；修改任一边的扩展名或 MIME 列表时必须同步另一边，并更新 `tests/test_kind_filter.py`。按类型浏览只列当前目录的文件，同样用键集分页。
- 内容是文本的 `application/*` 类型（字幕、XML、YAML、TOML、SQL、JavaScript、shell）列在 `filekinds.py` 的 `TEXT_TYPES` 与 `files.tsx` 的 `TEXT_TYPES`，两份必须一致；改动后索引名随规则摘要变化，启动时自动重建。
- PDF 引擎（`preview-pdf-engine.ts`）：页面用软件画布（`willReadFrequently`）；文字层在脱离页面的容器里排好后一次放入，不要让 pdf.js 直接往页面里逐段插入——它每段都测量文字，会反复重算整页样式，一页能卡几秒。
- 播放器（ArtPlayer）的倍速文字在 `build-apps.mjs` 的 `artplayerCleanup` 里改为原值加「×」；右键菜单去掉版本链接与「关闭」。
- 快捷键优先级（`files.tsx` 的 `PreviewModal`）：文件助手 > 播放器 > 页面。音视频预览在 document 捕获阶段接手焦点不在播放器里的按键，转给同一个 `handleShortcut`（焦点在播放器内时仍由 `Modal` 的 `onKeyDownCapture` 处理）；最小化时只接手播放键（空格／K、J／L、方向键），多个播放器时展开的优先、其次 `ui.tsx` 的 `latestMinimized(".has-media-surface")`；`.assistant-drawer.is-open`／`.assistant-page`、其他未最小化弹窗、菜单与输入控件让行。页面快捷键见到 `defaultPrevented` 即让行，新增全局快捷键也要遵守这个顺序。
- 侧栏收藏（界面名「常用文件夹」，与文件的「收藏夹」区分；`tgdrive/favorites.py`、`web/src/user/favorites.tsx`）：按存储桶存在 settings `favorites.<bucket_id>`（最多 50 项 `{path, icon}`，私密文件夹带 `.tgdrive/private/` 前缀；旧版的纯路径字符串列表读取时兼容），接口 `GET/PUT /api/user/v1/favorites`（`UserApi.favorites`／`set_favorites`，PUT 用 `items` 整体保存顺序与图标，旧的 `paths` 只排序并沿用已有图标）。图标是 `ui.tsx` 的图标名，服务端只按 `favorites.icon_name` 校验格式，前端只认 `FAVORITE_ICONS` 里的名称，其余按默认（文件夹／私密锁形）显示；新增可选图标时在 `ui.tsx` 的 `ICONS` 与 `FAVORITE_ICONS` 各加一项。私密收藏锁定时也返回，带 `locked`（`_private_unlocked` 只复核不续期），锁定时可以排序或移除，未解锁新增私密收藏返回 423；点击锁定的私密收藏进入私密空间并广播 `tessera:private-unlock-request`，`PrivateSpaceView` 收到后重新弹出解锁框（本页手动锁定后不会自动弹出）。页面锁定事件早于服务端处理完锁定，`favorites.tsx` 的 `lockedHere` 在下次解锁前强制私密收藏按锁定显示，`refreshFavorites` 读取进行中再次请求时结束后重读。`ObjectService.move` 移动文件夹时在同一事务里调用 `favorites.moved` 改写前缀，移入回收站或系统区时移除，新增移动文件夹的路径不要绕过 `move`。前端共享状态在 `favorites.tsx`（`useFavorites`、`pinFolder`、`favoriteMenuItem`），侧栏由 `AppShell` 的 `slot`（插在「文件」分组后）渲染 `FavoritesNav`，桌面端由 `web/src/desktop/favorites.tsx` 的 `DesktopFavorites` 渲染（拖入固定用 `pinFolders`，排序用 `reorderFavorites`）；两端都要调用 `useFavoritesSync` 读取与同步列表，否则列表一直为空，打开收藏位置时 `activeHighlight=false`；文件列表拖动的 `effectAllowed` 是 `linkMove`（拖进文件夹为移动，拖到收藏为固定；拖放多项或含文件夹时由 `dragMove` 确认框确认后才调用 `moveEntries`）。移动结果的每一项带 `to`（实际位置，冲突改名后可能不同）与 `merged`（文件夹并入已有同名文件夹），`moveEntries` 据此在提示里提供「撤销」（`undoMove` 用 `skip` 移回，merged 项不撤销）。删除经 `requestTrash`：5 项及以上（`TRASH_CONFIRM_COUNT`）或含文件夹时先确认；Windows／Linux 的单按 Backspace 是返回上一级，不再删除。私密解锁时 `private-session.ts` 广播 `tessera:private-unlocked` 让侧栏重新读取。回归 `tests/test_favorites.py`。 锁形图标随解锁状态切换：侧栏「私密空间」菜单与私密常用文件夹（默认图标、自定义图标旁的小标记、命令面板）已解锁时用 `unlock`、锁定时用 `lock`；收藏按接口的 `locked` 字段（`favorites.tsx` 的 `privateIcon`），菜单项在 `PrivateSessionProvider` 之外，读 `private-session.ts` 的模块级 `usePrivateUnlocked()`（`adopt`／`drop`／卸载时更新）。
- 文件移动使用 `ObjectService.move`：不以 `/` 结尾的源精确匹配单个文件，以 `/` 结尾的源移动整个文件夹；禁止移入自身子文件夹；同名目录标记合并。批量移动用 `ObjectService.move_many`（同一事务、每项一个保存点、只通知一次，上限 `MOVE_BATCH_LIMIT`=1000），网页与 `/api/v1` 的 `POST /move` 传 `items: [{from,to}]` 即走批量（私密空间沿用 `/private/move`），前端 `api.moveFiles` 按上限分批，不要再逐项调用 `moveFile`（每项一次请求，条目多时很慢）；助手执行器本身在进程内逐项复核与移动，不经 HTTP。移入回收站也走它，所以按键查询必须带上界（文件用 `key=?`，文件夹用 `key>=? AND key<前缀+_PREFIX_END`），只写 `key>=?` 会让批量删除每一项都扫描整个桶。删除路径上按 `blob_uuid` 查引用依赖 v30 的 `objects_by_blob`／`uploads_by_blob` 索引（删除 `blobs` 行时 SQLite 的外键检查也靠它），移动时的下载任务查询依赖 `offline_by_key`；回归 `tests/test_delete_performance.py`。
- 在线解压（`src/tgdrive/extract.py` 的 `ArchiveService`，`TgDriveASGI.archives`；网页 `POST /api/user/v1[/private]/archive/inspect|extract`、`GET .../archive/jobs?ids=`、`POST .../archive/jobs/<id>/cancel`，前端 `web/src/user/extract.tsx` 的 `ExtractDialog`，单选后的顶部操作栏、文件更多菜单和右键菜单均提供「解压」）：`Source` 按字节范围经 `get_object` 读取（复核 ETag 与私密授权），解压输出逐块经 `put_object` 写回。DEFLATE、bzip2、LZMA 和 XZ 的每次输出限制 1 MiB，写回只占上传名额。ZIP 自己解析中央目录（ZIP64、UTF-8 标记／Unicode Path 扩展，否则 UTF-8→GB18030→CP437），每个条目是一段连续范围；方式只支持存储／Deflate／BZip2／LZMA，密码支持 ZipCrypto（纯 Python，放线程）与 WinZip AES（AE-1／AE-2，PBKDF2 + 小端计数 CTR + HMAC），输出超过声明大小立即停止（防压缩炸弹），结束校验 CRC／HMAC 与大小。TAR 顺序读（GNU 长名、PAX path/size，链接不解）；单个 .gz／.bz2／.xz 解出一个文件。7z 和 RAR 单包与分卷见下方。路径经 `safe_relative`（去盘符、`..` 跳过、`.tgdrive` 改名），`__MACOSX`／`.DS_Store` 忽略。ZIP 开始前按解压后大小与同名策略检查配额（`QuotaExceededError`），密码先 `check_zip_password`；同名 rename 用 `ObjectService._free_name`。`keep_archive=false` 只在全部成功且压缩包未变时 `objects.trash`。任务执行状态在内存（全站 `RUNNING`=2 路、每人最多 5 个进行中），有限任务摘要和重新发起参数保存到 SQLite，密码只留在任务协程里，不进审计（`archive.extract` 只记 conflict／keep／format）、日志或接口回显。私密空间走 `/private` 前缀与 `PrivateFiles._scope`，锁定后任务停止；普通接口看不到私密任务。回归 `tests/test_extract.py`。
- 压缩输入暂存：向 Telegram 写回的整包 ZIP、7z 和 RAR 在压缩大小达到 64 MiB 时尝试在数据目录创建匿名临时文件。`ArchiveStaging` 按所有任务尚未落盘的预约量和实际剩余空间判断，逐块复核既有 `reserve_mib`。暂存用任务临时密钥对 1 MiB 帧加密。空间不足或写暂存失败时，在写回任何解压输出之前释放文件并改用直接范围读取。顺序格式、ZIP 部分解压和本地存储写回直接流式处理。任务取消、失败和正常结束关闭描述符，进程退出由内核释放。
- `ArchiveService.stop` 开始时停止接单，已进入异步预检的请求在登记任务前再次检查。停机只收尾已经接收的任务。
- 7z 解压：普通 `.7z` 从文件菜单或本人文件预览解压，网页只传 `path`，后端按文件签名识别。分卷要多选同一目录下的一套 `.7z.001`、`.7z.002` 等文件。网页在 `/archive/inspect` 与 `/archive/extract` 附上 `volumes` 路径数组，`path` 是其中一卷。分卷按同一文件名前缀与从 001 起连续编号校验（最多 1000 卷）。单包与分卷均检查首部 CRC 和尾部目录所需大小，并记录各源文件 ETag。`VolumeSource` 将偏移映射到源文件，经 `Source` 有界读取；`sevenzip_worker` 未提供密码时走 libarchive，有密码时走固定版本 py7zr，支持 AES 内容和文件名加密。密码仅经进程内存和管道传递。py7zr 的成员编号对应管道写入器，文件大小和 CRC 校验成功后才结束上传，更新依赖时复验这条回调。有效路径、同名处理与逐文件配额沿用在线解压，保护所有源文件，取消时回收解码进程。单包全部成功后可移入回收站，分卷始终保留。缺少密码或解密失败的任务结果附 `password_error`。回归 `tests/test_extract_7z.py`。
- RAR 解压：后端按文件签名识别 RAR4／RAR5。分卷从首卷开始，支持 `.part1.rar`（含补零）与旧式 `.rar`、`.r00`、`.r01`，后端检查同目录、名称与连续编号。解码子进程里的 7-Zip 通过桥接库按卷请求字节，无法读取选择之外的对象，校验卷数和缺尾卷后才开始写入。支持内容与文件名加密，单条目在 CRC／哈希校验成功后才结束上传。沿用 7z 的配额、同名处理、源文件保护、取消和密码重试。镜像在 `rar-build` 阶段编译并携带上游源码及许可。
- 7z、RAR、XZ 及 ZIP 的 LZMA 共用的解码预算由 `sevenzip.py` 计算。`ArchiveService` 按主机或容器内存的一半为解码子进程分配额度，能同时再容纳一个任务时才启动，等内存的任务显示排队，可取消。取到预算前读取 `ResourceSettings` 的最新配置，运行中按取得的额度解码。XZ 检查 liblzma 的内存限制，ZIP LZMA 在分配字典前预检。Linux 的 7z 和 RAR 子进程限制 `RLIMIT_AS`，带密码的 7z 同时限制 `RLIMIT_DATA`，继承的更低限制优先。固定版本 py7zr 的文件输出块限制为 4 MiB，归档读取在预算内，管道请求保持 256 KiB。7z 和 RAR 按条目流式读取到结束，主进程同名路径索引按对象实际字节数限额。5 万条上限用于主进程列出的 ZIP 目录。
- 部分解压：`ArchiveService.start(..., selection)`（网页 `/archive/extract` 的 `entries`，为 `browse` 返回的 index）只解压选中的 ZIP 条目，此时强制 `keep_archive=True`（否则没解出的文件会随压缩包进回收站），只在选中项含加密文件时校验密码，`Job.partial` 标记、审计 `archive.extract` 记 `partial`；全部选中时网页不传 `entries`（空文件夹也照常创建）。网页的目录树与勾选逻辑在 `web/src/archive-selection.ts`（`archiveChildren`、`folderCounts` 一次统计各文件夹的选中数，不要改成逐行扫描全部条目），压缩包预览（`preview-archive.tsx`）的勾选经 `onExtract(picks)` 带进 `ExtractDialog`（`user/extract.tsx` 的 `ArchiveTree`）；`PreviewHost` 在页面没有提供 `onExtract` 时自己打开解压对话框。回归 `tests/test_extract.py` 的 `test_extract_selected_entries_keeps_archive`。
- 压缩包浏览与在线压缩（同在 `extract.py`）：`ArchiveService.browse`（`POST .../archive/browse`）只列 ZIP 全部条目（`index`、`safe_relative` 后的名称、大小、`_dos_time` 给出的不带时区的本地时间字符串、是否加密与压缩方式是否支持），中央目录按（桶、键、ETag）缓存在 `_directories`（8 个、10 分钟）；`entry`（`GET .../archive/entry?path&index&etag`，`asgi.py` 里在 JSON 请求体之前流式处理）用 `zip_entry_stream` 边读边解压一个条目，ETag 不符、目录、加密或不支持的方式返回 400，响应带 `Content-Security-Policy: sandbox`，不支持 Range。7z、TAR 与单文件压缩包返回 `listable=false`，预览可发起整包解压。在线压缩 `compress`（`POST .../archive/compress`，`paths` ≤200、`name`、`destination`、`compression` deflate／store）复用 `UserApi._archive_roots`／`archive`（条目逐个经 `content` 读取，私密逐块授权）与 `archive_totals`（SQL 汇总文件数与字节，开始前按原大小查配额），`stream_zip(..., deflate=True)` 的压缩写入放在线程里，输出直接 `put_object` 成网盘里的新文件，同名用 `_free_name` 改名，保存位置不能在被压缩的文件夹里；任务与解压共用 `Job`（`kind="compress"`，`archive` 为生成的压缩包）、`RUNNING` 与每人 5 个的限制，审计 `archive.compress` 只记数量与压缩方式。回归 `tests/test_extract.py`。
- 更多预览格式（`web/src/preview-formats.ts` 的 `textViewOf`／`fileFormatOf`，只按扩展名与 MIME 细分预览，不改文件类型）：文本类在 `TextPreview` 里多一种视图——CSV／TSV 表格（`preview-table.tsx`）、JSON／JSONC／JSONL／YAML 结构（`preview-tree.tsx`，YAML 由文本引擎 `parseYaml`（js-yaml，限制别名与深度）解析）、.ipynb 笔记本（`preview-notebook.tsx`，HTML 输出经文本引擎 `sanitizeHtml`）；纯解析函数在 `preview-parsers.ts`（`node --test tests/test_preview_parsers.cjs`）。字体（`preview-font.tsx`：`FontFace` 加载，name／maxp／cmap 自己解析，WOFF 用 `DecompressionStream` 解表，WOFF2 只显示样张）、EPUB（`preview-epub.tsx` + 单独打包的 `preview-book-engine.ts`：fflate 按需解出单个文件，章节经 DOMPurify 去掉脚本、表单与书里的样式，图片换成 Blob 地址，书内链接改为章节跳转；阅读位置按 ETag 存 `localStorage` 的 `tessera:epub-position`，私密文件只记在内存）与压缩包（`preview-archive.tsx`，只给本人文件，条目用 `FilePreview` 嵌套预览）都在 `PreviewContent` 里按格式分支；沉浸式窗口里表格／结构视图（`TextPreview` 的 `is-panel`）与字体、压缩包（`.preview-pane`）是浮动头部下方跟随界面明暗的卡片，不要套用代码编辑器的深色令牌（`is-code`）；电子书的章节提示与目录 portal 到 `.preview-stage`，不放在滚动的纸张里；`canPreview(kind, name, type)` 对字体与 EPUB 也返回真（分享页可预览）。HEIC：`ImageViewer` 的 `heic` 在原生 `<img>` 失败时交给 `heif.ts`（Worker `heif-worker.ts` 用 libheif-js 的 wasm 解码，wasm 由 `build-apps.mjs` 复制到 `dist/heif/<版本>/`，页面 CSP 因此带 `'wasm-unsafe-eval'`）。EPUB 归「文档」、.ipynb／.jsonl／.ndjson／.geojson 与 `application/*+json` 归「文本」，`filekinds.py` 与 `getFileKind` 同步；字体签名由 `sniff.py` 识别。SVG 的封面由浏览器栅格化（`thumbnails.ts` 的 `saveSvgThumbnail`，走自定义封面票据），上传后与预览时各尝试一次。
- 图片编辑（`web/src/user/image-editor.tsx` 的 `ImageEditorDialog`，文件菜单「编辑图片」与预览头部 `onEditImage`）：全部在浏览器里用 Canvas 完成（`createImageBitmap` 按 EXIF 摆正，HEIC 先经 `heif.ts` 解码），旋转／翻转／裁剪／缩放后 `toBlob`，经 `api.saveImageFile` 另存为新文件（`checkFiles` 找不重名的名称）或带 If-Match 覆盖原图（格式须与原图一致，冲突为 409 `version_conflict`）；保存后用导出的 Blob 生成封面、记录尺寸。EXIF 不保留。
- `PreviewModal` 通过 `onAudioVolume` 接收音频元素的音量和静音状态，最小化时通过 `MinimizedPlayback.sound` 控制同一实例。独立音乐窗口把同一状态放入 `PreviewAudioPlayback`。
- 文件预览统一由 `web/src/user/preview-host.tsx` 的 `PreviewHost`（挂在 `MainShell`）渲染，按类型分槽位（`slotOf`：视频／音频／图片／文档），同类替换、不同类型并存，打开另一类时经 `minimizeRequest` 把音视频收成小窗；`ui.tsx` 的 `minimizedStack` 让多个小窗向上排列、快捷键 I 只恢复最近一个；页面用 `usePreview().open(...)` 打开，不要在页面组件里直接渲染 `PreviewModal`，否则切换页面会中断播放。页面卸载时其回调（分享、补缩略图、私密活动）自动移除；私密空间、本机缓存和离线下载中的私密文件预览共用 `PreviewHost` 的授权判断（`user.tsx` 的 `privateAllowed`）。锁定或离开打开预览的页面时关闭窗口。音视频预览窗口带 `has-media-surface`（有封面再加 `has-cover`）并设置 `--preview-cover`／`--preview-tint`，播放列表、最小化小窗与播放器里弹出的菜单（`ui.tsx` 的 `mediaSurface` 在打开时读取这两个变量交给 portal 出去的 `MenuList`）据此铺模糊封面背景；快捷键说明不跟随。音乐、视频、图片、文本与代码预览是沉浸式的（`PreviewModal` 给窗口加 `is-immersive`，文本／代码另加 `is-reading`，并通过 `PreviewToolsContext` 把头部插槽交给 `TextPreview`，工具用 portal 渲染进头部；没有插槽的内嵌场景如分享页保留原工具栏）；音视频播放器通过 `PreviewMenuContext`（`preview-media.tsx`）把自己的菜单项（如音频的「音频信息」）交给预览右上角「更多操作」菜单，卸载时清空，没有该上下文时在播放器内显示原按钮：头部绝对定位浮在深色画布上，`resize` 发现头部是 `absolute` 时不再从画布高度里扣除，并写入 `--preview-header-height` 供播放器留白；视频、图片与文本静止后加 `is-chrome-idle` 隐藏头部（文本在选中文字、查找面板或目录打开时不隐藏）。宿主可以给 `PreviewHost`／`PreviewModal` 传 `chrome`（`files.tsx` 的 `PreviewChrome`，桌面端的查看器用）：通用桌面外框默认通过 `Modal` 的 `windowMenu={false}` 隐藏「更多」菜单（音视频的播放器菜单项仍在时保留）、只有音视频可最小化，头部是 `chrome.icon` 的类型图标、本类型工具、「用本机应用打开」（`chrome.openWith`）、下载与分享按钮。图片预览另有两项：`chrome.localCopies` 由宿主报告哪些图片在本机有完整副本（桌面端用本机存储的状态），这些图片按已缓存处理（`fullyCached`：不显示封面占位、不做淡入；结果按文件与版本记住，第一次结果回来之前 `localPending` 也不显示封面）；`chrome.preloadImages` 在当前原图显示后预读并解码前后几张（`PreviewModal` 的 `preloadAround`，保留 Image 对象，HEIC 不预读；私密图片也预读，锁定时预览关闭一并释放），左右切换走 `is-warm` 直接显示。没有封面占位时 `ImageViewer` 在新图就绪前保留上一张（`.image-held`），就绪后一次换上。网页端不传这两项。阅读等非媒体预览的底部是 `PreviewFooter`（位置、所在文件夹、与快捷键说明一致的提示）。桌面图片完整预览使用独立的底栏与「更多操作」菜单，网页端直接使用通用预览。播放列表（`PlaylistPanel`）是浮在右侧的抽屉，带文件名过滤，不改变播放器尺寸；点击抽屉外会收起，所以新的列表开关按钮要带 `playlist-toggle` 类（ArtPlayer 的 `art-control-playlist` 已排除）。离线下载的活动数量由 `web/src/user/download-activity.ts` 的 `useDownloadActivity` 轮询（读取全部进行中的任务并用 `ids` 补读已跟踪任务，不要改回只读第一页；完成时广播 `tessera:downloads-completed`），结果显示在侧栏「离线下载」的数量上。
- 目录浏览（`web/src/pagination.ts`）使用 `useDirectory` 的单次读取模式。我的文件、私密空间和访客文件夹通过 `api.ts` 在读取时报告进度，收齐后再按当前条件排序。搜索保留结果上限，其他独立集合与位置选择仍可按游标读取。长列表用 `web/src/virtual-blocks.tsx` 的 `Blocks`：不超过 120 项直接渲染，超过时每 48 项一块，只挂载视口上下 1200px 内的块，离开后换成等高占位（1 万个文件最多挂载约 150 行）。排序、全选和快捷键作用于完整数据；键盘移动按数据找下一项，用 `BlocksHandle.reveal` 先挂载目标再聚焦，不要用 DOM 兄弟节点推算。文件列表与网格、分享文件夹、媒体库的文件夹／专辑／影视／书籍网格都用它；`useRenderLimit` 只剩上传选择列表。新建、改名、移动、删除、上传完成后调用 `refresh`（原地替换、保留滚动与选择，会中断未完成的读取），不要用 `reload`（清空列表、跳回顶部），`reload` 只用于切换位置和失败重试。`refresh(true)` 是后台刷新：保留列表，连「刷新中」都不显示（`load` 的 `keep` 分支不得清空 `page`，否则会闪出骨架屏）。文件页的上传与离线下载刷新经 `scheduleRefresh` 合并（防抖 800 ms、最长 3 秒、间隔至少 3 秒）；离线下载完成由 `download-activity.ts` 广播 `tessera:downloads-completed`（`detail.folders`），文件页只在当前目录命中或搜索时刷新，不要让活动轮询直接触发整页刷新。搜索传 `maxPages` 设上限。后端接口仍是有界键集分页。
- 压缩与解压任务页（`user/archive-tasks.tsx`，`?view=archives`）：复用 `ArchiveService` 的账号／私密范围列表与取消接口，查询全部时省略 `ids`。任务历史使用 SQLite schema v47 的 `archive_jobs` 表，已结束记录最多保留七天，每账号最多 50 条。重启恢复时将未结束的记录标为 `interrupted`，已记录的进度仅供参考，实际产物以目标目录为准。历史包括状态、结果摘要与重新发起所需的来源、目标和设置，密码与私密授权留在原会话和任务内存中。私密记录仅在当前授权下请求，锁定或授权换代时停止请求并关闭详情与重新发起表单。后台运行提示可以跳转任务页，进度轮询遇到记录消失或会话、私密授权失效时终止。
- 「重新发起」复用现有启动表单与服务端预检，原来源缺失时提示找回，确认后以新任务从头执行。解压默认跳过同名文件并保留原包，部分 ZIP 按当前目录重选条目，加密包重新输入密码。检查保存位置可在重新发起前查看仍在目录中的产物。
- 压缩与解压任务表的表头可排序（文件、进度、保存到、状态；在页面内排序，全部记录已读到页面；第三次点击回到按时间从新到旧）。离线下载是服务端游标分页，排序在服务端做（`OfflineDownloads.list` 的 `sort`：new／old／large／small，工具栏「排序方式」菜单，选择记在 `tessera:download-sort`）；不开放按名称排序，因为私密空间锁定时会暴露隐藏名称的先后。
- 离线下载与压缩任务页的数据、操作和对话框分别在 `useDownloadTasks`（`user/downloads.tsx`）与 `useArchiveTasks`（`user/archive-tasks.tsx`）里，网页的 `DownloadsView`／`ArchiveTasksView` 与桌面端的 `desktop/downloads.tsx`／`desktop/archives.tsx` 共用；改动行为时改钩子，两端界面只负责列表。服务器下载首页的预读和统计见 [离线下载](offline.md)，本机和服务器任一端未读齐时不将单端数量当作全部。
- 压缩与解压任务刷新失败时保留已有记录，显示受影响的空间和就地重试，重试只读取失败的空间。首次读取失败且无可见记录时在列表内显示一个错误状态。未读齐统计范围时以破折号显示数量；取消请求失败由确认框报告，可在原处重试。
- 任务中心见 DESIGN.md「任务中心与助手入口」：侧栏个人空间的「任务中心」分组有上传任务（`?view=uploads`，`uploads.tsx` 的 `UploadsPage`）、离线下载（`?view=downloads`，`downloads.tsx` 的 `DownloadsView`）、本机缓存（`?view=cache[&tab=files]`，`cache.tsx` 的 `CachePage`：缓存任务与已缓存的文件两个标签；已缓存的文件分全部／普通／私密，Worker 的 `tessera-cache:items` 以 `all` 合并两层并给每项 `private` 标记，私密层只在已解锁且允许私密缓存时可读，锁定时用 `CacheUnlockDialog`（复用 `PrivateUnlockForm`）解锁后加载），都是正常页面，不再有托盘或任务弹窗（`task-center.tsx`、`tray.tsx`、`download-tray.tsx` 已删除）。三页共用 `task-list.tsx`：`useTaskList`（本机队列搜索、筛选计数、每页 50 项选择）、`TaskStats` 概览卡片（可点击切换筛选）、`TaskControls`、`useTransferRates`（1 秒采样估算速度）与 `LocationText`；表格统一用 `task-surface`／`task-table`／`task-item` 等 `task-*` 样式（由原下载页的 `download-*` 改名）。导航数量：上传取本页队列，下载取 `useDownloadActivity`，缓存由 `CacheTasksProvider` 的 `onActiveChange` 回报，进行中时 `NavItem.live` 让数量胶囊呼吸。离线下载页的概览数量来自服务端（每种状态 `limit: 1` 读 total），不要改成扫描全队列。缓存任务队列按账号（`bucket_id`）存在 `localStorage` 的 `tessera:cache-jobs:<owner>`（`user/cache.tsx` 的 `serializeQueue`／`parseQueue`／`persist`，变化后 1 秒内与 `pagehide` 时保存），刷新后进行中与排队的任务回到排队并从已缓存处续传，未列完的文件夹重新列出；私密任务不得以明文写入浏览器存储：经 Worker 的 `tessera-cache:private-queue-save|load` 用私密层密钥派生的队列密钥（`hkdf(K_tier, "tessera-cache-queue")`）AES-GCM 加密存在 IndexedDB meta 的 `private-queue/<命名空间>`，解锁后才读取并重新登记任务组，锁定期间不写入（保留上次记录），清除私密层或全部缓存时一起删除；退出登录或关闭本机缓存时删除记录，`pagehide` 停止后的空队列不得写回，私密记录读取完成前不得写入。缓存暂停保留已有块，删除任务记录与清除本机副本分开确认。
- 文件页搜索（`UserApi.search` 的 `prefix`，网页 `api.searchFiles(..., prefix)`）：在当前文件夹及其子文件夹中搜索，关键词只匹配该文件夹之下的相对路径（`instr(lower(substr(key, len(base)+1)), …)`），在根目录时为整个空间；文件助手的 @ 引用等其他入口不传 prefix。`/api/v1/search` 不变。改名（含扩展名）只改名称，不改对象的 `content_type`：实际类型来自上传时的内容类型，不能按新名称推断（`tests/test_kind_filter.py`）。文件助手的文件操作（`assistant.tsx` 的 `FILE_ACTION_KINDS`）到达终态（确认后执行或完全访问下自动执行）时广播 `tessera:files-added`（`detail.all`），文件页按 `scheduleRefresh` 刷新当前目录；刚打开对话时已有的终态不广播。
- 搜索关键词按空白拆成最多 8 个词，每个词都要命中：词可以出现在 base 之下相对路径的任意位置，或（普通空间的文件，`file_metadata` 左连接）出现在标签的歌名、艺人、专辑里（`_field_sql`）。私密空间不按标签匹配。仍按 `o.key` 键集分页，SQL 里 objects 的列要带 `o.` 前缀（连接后 `bucket_id` 有歧义）。没有用 FTS5 trigram：它要求至少 3 个字，常见的两字中文关键词会搜不到。回归：`tests/test_pagination.py` 的 `test_search_matches_every_word_and_media_tags`。
- 列表与分页：`ui.tsx` 的 `Pagination` 传 `goto` 时显示页码按钮（首尾页与当前页前后两页，中间省略号），只给能按偏移量跳页的本机列表用（`useTaskList`、已缓存的文件），游标分页（离线下载、文件页）不传。本机队列每页数量 `TASK_PAGE_SIZES`（50–500，按页面分别记住）；离线下载每页 20–500，服务端 `offline/service.py` 的 `PAGE_MAX`（500）同时限制列表每页、多选操作与更改保存位置；「清除全部已完成／失败的任务」由 `OfflineDownloads.clear` 按编号分批循环删完（网页请求超时 10 分钟），不要改回每次只删一批让用户反复点。长列表页（文件页 `FilesView`）有 `ui.tsx` 的 `BackToTop`（滚过 800px 出现，portal 到 body，位于文件助手入口上方）。桌面普通／私密文件行至少 48px、图标和封面底座 32px，手机保留 64px 的两行条目。桌面与手机都用对应端行高及 `contain-intrinsic-block-size` 记住实际布局。分享列表沿用 56px 行与 40px 图标底座，样式见 `styles/03-files.css`。

- 文件页头（`user/files.tsx`）将标题、操作菜单、新建和上传放在一行，`file-toolbar` 承载搜索、筛选和视图操作。工作区宽度不超过 640px 时，搜索与浏览工具分行。文件工作区通过 `FileFilters` 的 `compact` 属性把项目、类型、公开范围和本机缓存放进「筛选」菜单，按钮显示已启用的条件数。类型选项用 `menuitemcheckbox`，其它调用方可继续显示横向类型按钮；手机上的「上传」保留文字，「新建」使用有名称的图标按钮。批量操作与搜索共享槽位和高度，其他顶部控件保持原位；低频批量操作与多选右键共用菜单。列表与网格复选框都有独立的可点区域。网格卡片上已完成的自动缓存角标只在悬停时显示。
- 覆盖保存保留旧版本：网页 `PUT /files` 带 If-Match（文本编辑保存、图片编辑覆盖原图）时，`UserApi.put` 先调用 `ObjectService.keep_version` 把当前版本以引用同一 Blob 的方式放进回收站（条目原位置就是这个文件，还原后与新版本并存为「名称 (1)」），10 分钟内同一文件只保留一次（`VERSION_WINDOW`），写入失败时删除刚建的条目。回归 `tests/test_text_edit.py`。
- 所有预览在标题首行右侧复用「更多操作」与关闭。阅读类保留下载，`Modal.headerTools` 提供阅读工具的传送目标，窄窗口让工具独占第二行。Markdown、PDF 和 EPUB 目录按阅读舞台宽度分栏（>760px），宽窗口保留独立列，窄窗口浮层选择章节后还原焦点。PDF 的窄工具栏保留页码和缩放菜单。Markdown 与 EPUB 定位章节时读取系统减少动态效果偏好。加载或读取失败沿用同尺寸画布及重试／下载操作；压缩包可重试读取目录。
- PDF 的目录在自身阅读区分栏或浮层显示，ZIP 条目与公开分享也按自身宽度选择布局。窄屏目录收起后归还该 PDF 的工具按钮焦点。图片编辑在原图就绪后显示编辑参数，临时读取失败可从画布中重试。
- 播放列表打开时聚焦「收起播放列表」，触屏键盘仍需用户主动打开。列表里的 Esc 先清除搜索，再收起队列并归还焦点。窄视频没有独立列表按钮时，焦点回到「播放设置」。
- 上传任务没有记录时，空状态直接复用上传选择器；取消进行中的分段上传会放弃续传进度。
- 有上传进行时 `user.tsx` 注册 `beforeunload`，关闭或刷新页面前由浏览器确认。设置里的缓存标签页叫「缓存设置」，任务中心的页面仍叫「本机缓存」。

- 文件菜单或播放器的「编辑信息」保存独立字段和隐藏资源，原内容和 ETag 不变；播放只加载已登记歌词／字幕，同目录文件仅供手动导入。FILE_UPDATED_EVENT 更新目录和音乐库，MEDIA_ASSETS_EVENT 更新播放器；不发内容变更事件清缓存。详见 [media.md](media.md)。
- 桌面双击图片或从快速查看按回车后，经 `PreviewHost.intercept` 交给 `web/src/desktop/file-preview-window.tsx`。普通空间的自有图片经 preload v24 的 `image` 接口打开或复用 `?window=image` 的独立原生窗口，复用 `PreviewModal`，按原入口权限提供文件操作。私密图片由 v27 起的独立窗口自行确认授权。自定义来源、不支持私密图片的旧外壳继续使用工作区预览。空格快速查看由主窗口的 `QuickLook` 直接使用 `FilePreview`。独立看图窗口关闭时卸载旧预览并确认空画布，重开不能显示旧图片。回归需覆盖原生关闭、页面关闭、连续重开及清屏确认超时。
- 普通空间自有文档的完整预览经 `PreviewHost.intercept` 交给 `web/src/desktop/file-preview-window.tsx`，用 preload v25 的 `document` 接口打开或复用 `?window=document`。独立窗口复用 `PreviewHost`、`PreviewModal` 和各格式引擎，保留相对资源解析、文件操作权限、文本编辑与解压回调。缺少在线引擎时沿用预览的说明、下载和本机打开入口。窄窗仍可访问 `PreviewToolsContext` 工具与「更多操作」中的项目，保留直接全屏按钮和 F。换文件、关闭窗口时检查未保存修改。私密路径、自定义来源、依赖发起页面回调及旧外壳仍由工作区的 `PreviewHost` 渲染。
- 预览配色由 `files.tsx` 的 `previewSurface(kind)` 决定：图片、视频、音频为 `preview`（固定深色），其他类型为 `reader`（跟随主题）；完整预览、快速查看与分享页共用。PDF 页面保留文档原色。
- 桌面完整图片预览沿用 `ImageViewer` 的等比适应和 1:1。切图箭头在画布两侧，缩放工具和缩略图条在图片下方独立布局。底栏通过 `Modal.expandActionTarget` 接入全屏。画廊先保留可操作的按钮，首张原图就绪并留出绘制时间后才开始请求小图，慢图最多等 400ms。画廊沿用图片队列的顺序，独立横向滚动，当前图高亮并在滚动范围内居中。深色标题区可拖动窗口，「更多操作」保持可交互。指针或键盘操作唤起查看器控件。
- 网页图片查看器用 `.image-dock` 把图像工具与胶片放在同一区域：单张时是悬浮卡片，多图（`.has-strip`）时是无边框通栏，工具为居中胶囊、胶片铺满宽度，不要再给通栏加描边卡片；矮横屏横排。查看器默认高度直接用 `--preview-player-height`（窗口可用高度），不再限制为屏幕的 78%，多图时原图上下只留 8px。缩放、适应窗口与原始大小放在同组，旋转独立。工具或胶片聚焦时保持可见，触屏设备保留较大的操作区，胶片条仍沿用打开预览时的文件顺序。胶片条隐藏滚动条，按 `is-scroll-start`／`is-scroll-end` 给可继续滚动的一端加遮罩渐隐；鼠标竖向滚轮在胶片上转为横向滚动（非被动监听，触控板横向手势与 Ctrl 缩放不拦截）。当前项用留空 2px 的描边环标出，其余压暗到 50%；描边只加在当前项与焦点上，不要给全部缩略图设透明描边（半透明时 Chrome 会画出灰边）。
- 图片对比是 `preview-compare.tsx` 的 `ImageCompare`（按钮或 C 进入），两张共用一份缩放与位移；另一张来自胶片，需要 `PreviewStrip.url`，没有这个方法的来源不显示入口。压缩包预览左侧目录由 `preview-archive.tsx` 的 `folderTree` 从条目推出（没有目录条目的压缩包也能用），容器够宽才显示；解压前的同名文件由服务端 `conflict_names`（最多 `CONFLICT_NAMES` 个）给出。
- 文本阅读位置在 `text-position.ts`（localStorage `tessera:text-position`，按内容版本最多 200 个；私密文件只在内存），源码记行号、排版视图记滚动比例。「跳转到行」是 `preview-text-engine.ts` 自己的面板（顶部、`.cm-goto-line`），不用 CodeMirror 自带的；只读时选中整行，编辑时只放光标。
- 图片预览按当前文件版本判断本机缓存。已完整缓存时直接等原图解码，其他图片优先复用已加载的封面占位。只有实际转换 HEIC 时才需要转换提示。首张私密原图绘制后，用 `preparePrivateImageKeys` 为预览列表中已完整缓存的图片分批准备版本密钥，前后相邻版本优先。选中图片时才读取原图。`.preview-modal-image > .modal-body` 裁切画布外的溢出，网页和桌面完整预览的缩略图条独立横向滚动。全屏安全区与图片画布使用同一底色。
- 当前目录的「目录统计」「刷新」是工具栏视图切换右侧的图标按钮（`.file-view-tools`，标题旁不再有操作菜单）。收件箱经 `folderOptions` 传入「收件箱设置」，渲染为同组第一个图标按钮并使用传入的 `triggerId`，设置保存后焦点归还该按钮。
- 文件与文件夹网格的卡片、悬停、选中及键盘焦点共用 `03-files.css` 的样式。普通文件区桌面封面使用 7:5，与文件夹区共用列线，手机仍用 1:1，收藏与播放标记可同时显示。`06-responsive.css` 保持触屏可点的选择与更多操作。
- 手机网格的文件名单行显示：`GridName` 拆成主体、主体末四位与扩展名，主体过长时中间省略（如 `IMG_20…6000.png`），普通文件页字号 14px；名称与大小两行紧凑排列，「⋮」在两行间垂直居中，按钮点击区域向右溢出到卡片内边距。桌面网格仍按普通文本两行截断。
- 筛选标签条放不下时在可滚动的一侧渐隐（`01-base.css` 的滚动驱动动画 `chips-fade`）；不能滚动时不渐隐。
- 表头「大小」列的排序按钮是 `row-reverse` 的行内弹性盒，必须 `vertical-align: top`，否则基线取自排序图标，比其他列高约 1px。

## 桌面端传输和浏览（外壳 v44）

桌面传输通过独立 history 接口按全量历史筛选、排序和计数，勾选只在当前页有效。浏览器下载仅在原生对象仍允许恢复时提供继续或重试，清理已完成时保留失败项。下载任务两种来源能在单页显示时先统一时间单位再合并排序。

## 桌面诊断与整理（外壳 v45）

普通目录的 organize.tsx 按扩展名前的文件名应用字面替换和编号。批量重命名和撤销走 POST /move-checked，在事务内检查源 ETag 并跳过同名。保存或恢复手动副本走 POST /copy-checked，复核源版本并禁止覆盖。两条接口只用于普通空间，离线时不排队。文件版本通过 GET /trash?original= 精确查询，仍限制当前账号与空间，兼容旧服务端时客户端也校验路径。手动版本副本仅按同目录文件名识别。目录工具按当前列表 ETag 和大小比较重复文件，排除空文件。普通文件夹的新标签不持久化。

文件和任务虚拟列表记录当前已渲染范围。跨屏跳转使渲染范围与视口完全分离时才使用 flushSync，普通滚动沿用 requestAnimationFrame，卸载要对称解除事件和观察器。

桌面文件表和任务表共享 --table-head-bg 与 --rule-soft。图标与内边距在固定行高内调整，不改变虚拟行测量。

检查图片与文档查看器时覆盖主窗口缩小后重开、同屏手动缩放、隐藏后跨屏重开和负坐标副屏。工作区内快速查看仍保留边距。

任务范围选择按页、排序、筛选和授权隔离。压缩任务的侧栏计数在隐藏时取消，连续聚焦共用一次在途请求。验证键盘范围选择时包含无初始选择、反向收缩、取消和翻页。

桌面选择操作复用固定高度的列表表头，网格全选与筛选共用 filterHost，避免改变网格虚拟行定位。目录筛选在输入框尾显示匹配数。检查选中前后的工具与文件坐标、Esc 取消、全选范围和菜单。

文件右键「问助手」以菜单目标提供引用候选，不改动文件勾选。文件选择与已经加入本条消息的引用分别维护。

独立音频播放器底栏将最大化／还原与全屏分开。验证两种按钮及 Shift+F、F，检查退出全屏恢复原尺寸和位置、最大化后全屏再返回、关闭后复用。

FileBrowser 的 lead 仅用于定位，anchor 用于 Shift 勾选，selected 表示实际勾选。单击或双击文件主体不增删勾选。桌面端例外：⌘／Ctrl 单击增减一项，Shift 单击与 Shift+方向键／Home／End 用 `extendTo` 从 anchor 勾选一段（`locate(entry, event)`），输入字符由 `typeAhead` 把 `lead` 移到名称开头相同的项目，不改勾选。问助手的候选独立于勾选集合。

- 文件外链选择器复用普通空间 FolderPicker，禁止选择根目录。浏览路径独立于生效目录，取消不改变配置。

- 文件外链菜单仅对配置目录及子目录中的单个普通文件展示，直链与 Markdown 共用主进程校验，打开菜单时不发请求。

磁力任务复用下载表单与本机任务页。确认页按文件名展示、目录分组，多文件默认勾选主要视频，提交种子内的文件索引。完成后按实际文件类型显示图标和封面，锁定私密空间时遮蔽详情。

- 智能索引命中位置通过预览请求的 `position` 传入。仅带位置的请求在工作区打开，打开前复核文件和资源版本。普通双击沿用原来的独立查看器。文本按 1 起的行号定位源码，PDF 按 1 起的页码定位。

- 智能索引支持 EPUB 章节、网页快照正文和 ZIP/TAR 目录的只读解析。归档不递归解包，超限或异常压缩结果标记为不完整。结果页可以保存人工标签并按标签筛选，相似图片分组只提供整理参考。

- C 阶段索引可读取 DOCX、XLSX、PPTX 的 XML 文本层。宏、公式执行、外链、嵌入对象和隐藏脚本都不处理，解析结果显示为机器提取文本。

- OCR 命中片段保存归一化页面坐标与置信度。PDF 文字层为空的页面才进入按页 OCR，打开结果仍先复核 PDF 版本。

- index-context.tsx 在工作区显示已提取的上下文。带位置的 Office 请求定位到原段落、工作表或幻灯片，打开原件时去掉位置防止重复拦截。预览引擎收到归一化 rect 后用 PreviewMatch 描绘图片和扫描 PDF 的识别区域，旧版本历史引用不得在新原件上应用旧坐标。

- 知识库文件页复用 useTaskBatch 与 batchActions。选择键包含路径和版本，工具栏仅对本页生效。单行诊断与文件信息共用 IndexCard，原件打开、选择、诊断是三个独立的焦点。

- 列表按容器宽度收拢分页，只有提供 goto 的列表可输入页码。目录流、追加分页和本机任务表保留各自的读取方式。上传重名检查、解压和续读提示用 LoadingState，保留实际进度和就地重试。

- 网页文件列表在列表视图请求 `previews=0`，不计算文件夹拼图。切到网格时通过 `POST /folders/previews` 按当前目录的文件夹分批补取，保留已有列表与滚动位置。桌面端继续随目录读取封面。网页缺封面的媒体由 `useVisibleCoverPriority` 观察当前行或网格项，优先处理可见及附近文件，再按原有每轮 200 项的后台队列继续。补取逻辑在 `folder-previews.ts`：一批最多 200 个，合并后继续取下一批，临时失败重试两次。`folder_previews` 为 undefined 表示这次没有读取，与空数组（没有封面）不同；列表视图发起的刷新晚于切换返回时，`reconcileFilePage` 的 `keepPreviews` 保留网格已有的封面。接口按目录里的原始键返回，跳过网页不接受的名称。回归：`tests/test_folder_previews.cjs`。
- 应用内拖动文件的来源（网页 `user/files.tsx`、桌面 `desktop/files.tsx`）`effectAllowed` 必须是 `linkMove`：移动用 `move`，拖到侧栏「常用文件夹」固定用 `link`。两边对不上时浏览器不报错，只是不触发 `drop`，松手后没有任何反应。用 CDP 验证拖放时走 `Input.setInterceptDrags` 加 `Input.dispatchDragEvent`，合成的 `DragEvent` 测不出这个问题。
- 桌面端撤销在 `web/src/desktop/undo.ts`（测试 `tests/test_desktop_undo.cjs`）：提示、⌘Z／Ctrl+Z 与「最近操作」共用 `Journal`，记录放在 `shell.tsx`（普通与私密各一份）。新增会移动或删除文件的入口时，把成功的结果整理成 `Change` 经 `undoable()` 记录，并用它返回的操作作提示按钮；会覆盖内容的操作不要记录。规则见 UX-CONTRACT.md「桌面端撤销」。
