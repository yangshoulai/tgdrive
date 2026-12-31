# 封面、媒体元数据与播放

- `folder_previews` 仍只检查每个文件夹的有限样本，最多四项，附上已有网格图的修订号。自定义封面缺少网格图时沿用自定义小图。桌面大网格或显示像素不足时优先网格图。批量 `thumbnail/status` 只附带类型与封面字段，不查询媒体尺寸与标签。

- 桌面下载任务和目录列表通过 `desktop/cover-cache.ts` 复用当前会话的封面。按规格、版本、存储桶和空间分开，最多同时读取 16 张。文件浏览以实际滚动容器为根，上下提前 320px 观察封面，连续滚动时延后 32ms 确认。任务表等其他场景沿用 80px 和 72ms，最后一个读者卸载就取消。补图后若临时地址没有修订号，则按响应 ETag 对齐服务端版本。桌面列表经 `rowCover` 优先使用当前文件的列表规格，也能复用该记录明确给出的网格规格。网格用已加载的小图或当前版本的压缩回看图占位，继续读取高清规格。仅从已显示封面在空闲时串行生成 96px 方形 WebP，不添加额外的封面请求。

- 视频窗口创建时经 `loadMediaEngine` 与登录检查并行加载播放器。字幕、封面和媒体信息不应阻塞本机副本首帧。音乐只有结束播放会话后进入备用状态，视频只有卸下播放内容后才可回收。迷你播放、画中画和最小化不启动回收。

- 视频截帧和自动采用的视频内嵌图按长边最多 832px／1280px 生成网格图和预览大图。编码超限时退到 640px／960px，不放大小图。自动流程遇到不足 640px 的内嵌图会尝试截取更大的有效画面，无法截取时保留内嵌图。已保存的封面不会自动替换。共享 `FileThumbnail` 对持有的图片对象同时限制数量和总像素，解码采用异步方式。
- 图片条按动画帧合并滚动更新。播放列表在搜索前记录原序号，不要在每行对全列表做 `indexOf`。

- 视频设置和 Shift+F 通过 `PreviewChrome.windowMaximize` 切换独立窗口大小。旧外壳不显示无效的网页全屏项，页内预览仍保留网页全屏。播放与音量的外层点击只处理图标未覆盖的留白，音量为零时取消静音恢复上次非零值。没有字幕操作时桌面端收起字幕入口，字幕偏移随字幕加载状态显示。

- `preview-image.tsx` 的 `ImageStrip` 按按钮实测宽度和间距渲染可见区域及两侧各半屏，跳转与缩放后按全队列索引定位。桌面图片只查询当前 8 张及前后各 2 张的本机状态，首次查询超过 80 毫秒允许先显示封面。原图就绪后低优先级预读相邻原图，按已知尺寸和当前图估算，预算 1600 万像素，跳过大于 32 MiB 的文件及 HEIC。关闭时撤销未完成的预读。独立查看器标题跟随当前文件。
- `MediaLibraryContent` 的桌面收录说明使用可展开按钮。搜索无结果时可清除，状态栏同步显示匹配数。音乐搜索的播放操作按当前关键词和收录范围请求，用 AbortController 撤销过期请求，清空输入时立即清除查询。文件夹与专辑名最多两行，窄窗把播放操作排到标题下。
- Electron 的视频查看器沿用网页的封面取色与深色衬底。没有封面时，按文件名从固定的深色配色中选取色调。音乐在深色画布上使用网页端的 `usePreviewCoverTint` 对整张封面取色；缺少有效封面时回退到中性深色。取样 RGB 随 `music:report` 的同一份曲目快照转发给迷你播放器。普通音乐由 `player.tsx` 的 `interceptAudio` 交给独立窗口，复用 `PreviewHost` 与 `Turntable`。preload v23 以 `music:report` 同步播放快照，工作区小窗经 `music:control` 控制原实例，文件列表仍处理自身的空格和方向键。私密或自定义来源与旧版外壳沿用页面预览。独立音乐的原生窗口按钮叠在画布顶部，底部集中切歌、播放、进度、歌词、队列、迷你播放器及全屏入口。歌词在曲名下方显示，可同步高亮并逐行跳转。原生窗口隐藏后继续播放，主进程以显式迷你状态通知工作区。独立视频的控制条和队列叠在画面上，打开队列时保留画布尺寸。

- 共享唱机的 SVG 金属渐变在两种不透明材质色间混合，不能使用带透明度的白色作为渐变色标。

- 桌面音乐默认在画面内显示自动选中的歌词，保留键盘和滚轮浏览但隐藏滚动条。通过底栏图标或 C 键切换歌词。歌词与队列独立开关，展开队列时歌词保持挂载，继续跟随或保留手动浏览状态。Esc 沿用预览窗口的操作。桌面歌词与队列开关仅显示图标，用 `aria-pressed` 表达开关状态，键盘聚焦使用中性轮廓。网页歌词菜单保持来源选择。
- 桌面音乐队列的相邻曲目固定间隔 4px，选中和悬停时保持行位置。
- 桌面 v43 的 `music:tray` 共用现有播放窗口与原生托盘。收起期间不向工作区逐帧发送进度，但 `music:state` 仍可按需查询。只在曲目、播放状态、静音、失败或窗口位置变化时更新菜单，恢复和放回操作不重建播放器。

- 独立音乐的迷你播放器通过封面和曲目信息区捕获指针，把卡片的偏移限制在主窗可用区域内。切换回完整窗口后保留偏移，关闭播放器后复位。进度、播放与窗口按钮各自接收指针事件。
- 迷你播放器的 `CyclePlaybackMode` 按 `PLAYBACK_MODES` 的顺序循环切换，经现有 `nav.onMode` 更新播放实例。完整播放器仍使用 `PlaybackModeMenu`。迷你播放器的歌词或状态行始终占位，切歌、间奏、缓冲及重试不改变行高。`VolumeControl` 的 mini 布局向左展开，主窗口及置顶小窗只转发操作。独立音乐窗口通过 `onAudioVolume` 报告实际音量，`music:control` 的 `toggleMute` 和 `volume` 复用原播放器。未收到音量的旧外壳不展示按钮。
- 桌面完整音乐播放器用原生竖向 `range` 调节音量，浮层定位在静音按钮上方。按 Tab 进入后可用方向键调整，音量继续沿用播放器的保存逻辑。
- Electron 独立视频窗口由主进程按显示宽高和所在屏幕的 `workArea` 计算尺寸。`file.dimensions` 用于初始布局，缺省以 960 × 540px 过渡。播放器报告解码尺寸或画面旋转后，播放窗口以实际显示宽高调用 `video:fit`，原始分辨率仍按视频本身记录。首次读到实际尺寸时替换过渡大小，用户手动调整过且实际宽高比相同时保留手动尺寸。全屏、最大化与最小化期间的尺寸变更留到普通窗口处理。页面内视频预览仍由 `Modal` 计算宽高。
- 独立视频通过 `PreviewChrome.windowed` 简化预览头部，只显示文件名、视频信息及原生窗口按钮。桌面标题、ArtPlayer 的左右控制组和短提示在 `45-viewer.css` 按透明叠层处理。标题与控制条用浅灰前景和边缘渐变，Windows 原生按钮区域保持透明，设置、音量和字幕浮层使用固定的深色预览配色。ArtPlayer 的细进度条维持播放宽度，控制组之间的画面仍可点击。竖屏窗口高度充足时，`45-viewer.css` 将右侧队列加宽并限制在画面下部，文件名可换为两行，播放按钮、字幕及播放设置放在队列上方。

- 书籍封面入口为 `media/book_covers.py` 与受限 `book_cover_worker.py`，支持 EPUB、MOBI／AZW／AZW3、FB2、CBZ／CBR；CBR 依赖系统 libarchive（Docker 已包含）。网页上传与浏览补封面经 `/media/cover` 提取原图后在浏览器缩放保存。PDF 首页不生成。读取后复核版本及私密授权，不支持、损坏、超限和加密不能记成无图。格式、资源限制与验证见 [书籍封面读取](../book-covers.md)。

- 元数据编辑入口也包含媒体库文件的右键与更多菜单；歌单保存后按 `FILE_UPDATED_EVENT` 刷新文件字段但不重排。字段恢复操作使用小号弱化按钮与恢复图标，仍在保存时通过 null 去掉手动覆盖，不立即写入。

- 恢复标记与表单草稿一起维护。手动修改或通过在线查找回填的字段应清掉各自的待恢复标记，避免保存时写入 null。封面使用独立保存流程，切页保留各部分草稿，保存完成只清除已提交的部分。空字幕页可以直接查找或导入，成功读取后再建立字幕轨。视频字幕按钮和快捷键使用同一选轨、偏移状态，分享场景只提供可用字幕的播放控制。

- 媒体库收录由 `library.py` 处理，schema v46 增加 `file_metadata.library_policy`；不修改格式、媒体标签或原件。目录规则按桶存 settings，文件决定优先，列表／分组／统计统一 SQL 筛选。书籍按目录浏览，EPUB 等明确电子书自动收录，PDF／TXT 需明确加入；不做语义识别或 AI 扫描。详见 [媒体库与收录管理](../media-library.md)。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。缩略图（封面）流水线、封面来源、自定义封面、媒体标签与歌词字幕、显示尺寸、视频旋转、缓冲速度。

- 文件级自定义封面一次提交 thumb/grid/poster 整组，任一规格失败保留上一代。自动补图和旧版升级不得覆盖文件级自定义封面。只有明确无内嵌封面的结果才允许保存 none，解码能力、网络和画面质量失败只做会话退避。

- 封面分规格保存时小图最后写（`thumbnails.ts` 的 `saveThumbnails`：网格图与预览图并行，5xx 或断网再试一次）。`thumb` 是整套完成的标志：`thumbnail_versions` 把只有 `grid`／`poster` 的记录当作没有封面，生成权、列表、`/thumbnail/status` 与助手的 `has_cover` 一致。不要改回先写小图，否则别的页面在保存途中读到半套结果，网格会一直用 160px 小图放大。回归：`tests/test_cover_save_order.cjs`、`test_thumbnails.py` 的 `test_partial_set_…`。
- 缩略图（`objects.py` 的 thumbnail 系列方法、`web/src/thumbnails.ts`）：按 Blob 记录在 `thumbnails` 表（schema v23），规格 `thumb`（列表小图，约 160px，旧版 320px，≤96 KB）、`grid`（网格图，图片 640px、视频 832px，≤160 KB）、`poster`（预览封面，图片 960px、视频 1280px，≤320 KB）与 `none`（客户端已确认没有封面）。升级旧版后，服务器旧的空 MIME 标记在读取时按缺少封面处理，允许客户端补一次，无需迁移。三种规格（`STORED_THUMBNAILS`）都经 `_store_thumbnail` → `put_object` 存为系统区对象 `.tgdrive/thumbnails/<blob>/<规格>`，表中只记 `bucket_id`／`object_key`（`data` 为空），计入所在桶的配额，`/usage` 单列 `thumbnails`；不要再把图片写进 `thumbnails.data`，那会让 `meta.db` 随文件数线性增长（约 10 KB／张）。缩略图写入走 `put_object(..., small=True)` → `put_part(small=True)`，只受上传名额约束、不占 `TransferSlots`（每张图片三次写入，占名额会让同桶的离线下载等待超时）。空间已满时保存失败（不记 `none`），浏览时再生成。`_release_blob(..., bucket_id)` 在某个桶不再引用源 Blob 时经 `_hand_over_thumbnails` 把该桶里的缩略图对象改归另一个仍引用它的桶（改对象行与两边 `used_bytes`，不重新上传），没有其他引用时才删除（`_drop_thumbnail_objects`），新增删除或覆盖对象的路径必须传入 bucket_id；`_commit_blob` 对 `used_bytes` 用相对更新，不能改回写绝对值。读取按 `THUMBNAIL_FALLBACK` 退回（grid→poster→thumb，前后端一致），对象缺失时删除记录。旧版内联在 `data` 里的加密图片（以前的列表小图与封面）仍可读取，由维护任务 `migrate_thumbnails` 按时间片（每轮 240 秒，速度受 Bot 发送间隔限制）逐张转存为对象，游标存 settings `thumbnails.migrate_cursor`；配额满时小图保留在表里、下一遍再试，大图直接删除；进度见 `inline_thumbnails()`／控制台「数据库中待转存」。维护步骤 `compact`（`Metadata.compact`）在空闲页超过 64 MiB 且占四分之一时整体 VACUUM 一次并改为 `auto_vacuum=INCREMENTAL`，之后每轮限时增量回收，删除数据才会真正缩小数据库文件；`sweep_thumbnail_objects` 清理一小时以上未登记的对象（缩略图表不进入备份）。2.0 起服务端不生成封面（没有 FFmpeg；`thumbnail_cache.py`、生成队列、补图、`/thumbnail/generate|progress|cancel` 与 `/maintenance/thumbnails` 都已删除），`thumbnails.py` 的 `ThumbnailService` 只发放生成权并保存结果：网页与桌面端在上传后（`generateLoadedThumbnails` + `createThumbnails`，`uploads.tsx`、桌面 `transfers.tsx` 的 `afterUpload`）或浏览到缺封面的文件时（`web/src/user/thumbnail-backfill.ts` 的 `useThumbnailBackfill`／`useLibraryBackfill`，文件页、媒体库与桌面文件页接入；按列表顺序每次最多 200 个、同时 2 个，页面隐藏时暂停、换列表时停止；这个浏览器确定生成不了的文件——格式不支持（`MediaError` 4 且来源 1 字节 Range 可读，排除网络与服务器繁忙）、解码失败（`MediaError` 3）、候选画面都过黑过白、读到完整内容的图片解码失败——由 `createThumbnails` 的 `onFailure(message, permanent)` 报告，补封面时写入 `none`（`thumbnail_status: "unavailable"`），按 Blob 记录，所有设备不再尝试，内容变了就是新的 Blob；网络、超时等临时故障只在内存退避，不写入任何记录。桌面端经 `setCoverReporter` 把后台补封面没完成的情况（跳过、记为没有封面、失败及原因、扩展名、类型、大小、耗时，不含文件名和路径）以 `[tessera:cover] ` 前缀的 `console.info` 交给主进程，`runtime-diagnostics.ts` 用 `diagnostics.ts` 的 `parseCoverReport` 按白名单取字段后写入日志（每窗口每分钟约 20 条），网页端不设置。视频截帧失败时 `createThumbnails` 的 `onFailure` 第三个参数带技术细节（停在哪一步、`readyState`／`networkState`、已缓冲区间、`video-fragments.ts` 的 `describeLayout` 给出的开头顶层 box 类型与大小），报告的 `detail` 经 `parseCoverReport` 按字符白名单保留；主进程 `cover-trace.ts` 在网关 `send()` 里逐个记录 `cover_read` 读取内容的请求（起点、状态、首字节耗时、收到字节、持续时间、完成／取消／错误），补封面失败时按报告的耗时与文件大小挑出附在同一条日志的 `requests`（回归 `desktop/test/cover-trace.test.mjs`）。不在本机记录路径（私密文件名不落盘），旧版写过的 `tessera:cover-failed` 在加载时清除）生成三种规格并上传。生成前经 `/thumbnail/claim` 取得同 Blob 的生成权（`CLIENT_TIMEOUT` 90 秒，浏览器每 30 秒续期），别处正在生成、已有封面（除非 force）或没有写权限时得到 `token: null` 跳过；用户手动生成（`generateCover`：文件助手的卡片与完全访问下的工具）带 `takeover`，读取文件用 `cover_read=2`（后台补封面是 `cover_read=1`；服务器只把 1 当后台读取，本机缓存 Worker、桌面网关与文件引擎对两者都不保存、不预读，否则截一帧会把整个视频下载到本机），接管别处正在进行的普通生成权（不接管自定义封面），被接管的一方续期或保存失败后停止，否则会一直撞上读取超时的后台补封面；后台补封面同一文件连续失败时按 `FAILED_STEPS`（15 分钟、1 小时、6 小时）与 `ERROR_STEPS`（30 秒、5 分钟、30 分钟）加长重试间隔，成功后清零（回归 `tests/test_thumbnail_claim.py`）；保存带 ETag 与票据，`/thumbnail/release` 主动交还，过期结果不能写入。写入方已指定封面时用 `Scope.custom_cover` 提交。浏览器视频截帧前用 `videoFrameUsable` 检查黑白像素占比、灰度方差、相近亮度集中程度与细节分布；预览页只提取内嵌封面，用户手动保存当前帧时三个规格复用同一张固定画面。文件助手的「生成封面」（`ui_generate_thumbnails`）由页面用 `thumbnail-backfill.ts` 的 `generateCover` 逐个生成（同时 2 个）。列表接口用 `UserApi._objects_json` 批量附带 `thumbnails` 状态，新增返回文件列表的接口时不要逐项查询。网页缩略图地址按内容版本标识（`api.thumbnailUrl` 生成 `?etag=&variant=&v=&bucket_id=`，不含路径；服务端 `get_thumbnail_by_etag` 经 `objects_by_etag` 索引查找；内容相同的文件 ETag 相同，没有内容指纹时却是各自的 Blob、各有封面（例如同一部电影下载两次），所以 `get_thumbnail_by_etag` 用地址里的 `v`（封面版本）优先选中版本相同的那份，网页保存自定义封面后立即经 `/thumbnail/status` 换上正式版本，并用 `accept=self._path` 与 `_check_scope` 复核和按路径读取相同的边界），不要改回带路径的地址，否则移动后浏览器缓存全部失效；`grid`／`poster` 对象用 `BlobEngine.read_small`（独立通道 `small_reads`，`Limiter`，并发由「下载与资源」的 `thumbnail_concurrency` 设置，1–32、默认 16，`app.apply_resources` 保存后立即生效；排队超过 60 秒返回 503）读取，不要改回 `engine.read`（会占用传输名额，网格视图批量请求会 503）。缩略图路由用 `_until_disconnect` 包裹：浏览器放弃的请求（滚走、重新排序、离开目录）立即停止读取并释放通道；If-None-Match 命中当前版本时 `read_thumbnail(known=…)` 不读图片直接回 304。网页的 `FileVisual`／`ThumbnailImage` 读取失败后按 `THUMBNAIL_RETRIES`（3／10／30 秒）重新挂载同一地址再试，几次后仍失败才显示类型图标，不要给地址加破坏缓存的参数。网格卡片只请求网格图，`files.tsx` 的 `loadedPlaceholder` 只在本页资源计时里有该列表小图（已加载过、来自内存缓存）时才拿它占位，不要改回每张卡片都同时请求小图与网格图（读取量翻倍、挤占同一通道）。公开分享通过 `/p/<令牌>/<路径>?thumbnail=thumb|grid|poster` 读取，沿用分享的权限并且不计下载次数。旧版存在 `user_meta` 里的明文缩略图在 v12 迁移时移到 `thumbnail_legacy`，转存前直接读取，解锁后由维护任务 `adopt_legacy_thumbnails` 写成列表小图对象并删除明文。
- 封面来源（浏览器 `createThumbnails(input, source, mode)`）：`auto`（上传）与 `smart`（补封面、文件助手）图片按原图、音视频优先用内嵌封面，视频没有时截帧；`capture`（「截图生成」）视频直接截帧。远端视频截帧前先读开头 256 KiB（moov 更大时一次读到 moov 之后且至少 4 MiB，moov 超过 16 MiB 不读），moov 在前且其后是分段（moov 带 `mvex`，或跳过填充紧接着 `moof`）或有两个以上 `mdat`（有的录制工具每段音视频写一个 mdat，几百个顶层 box）的 MP4 由 `fragmentedPrefix`（解析在 `web/src/video-fragments.ts`，回归 `tests/test_video_fragments.cjs`）只取到至少 4 MiB 的完整 mdat（分段时连同其 moof）（单段过大最多读 48 MiB）拼成 Blob 交给 `<video>`；直接用远端地址时浏览器会逐段跳读整个文件的段头建索引，每跳一次等一次往返，大文件在 120 秒时限内读不完。拼出的开头几段截帧失败时（报了失败）退回原地址再试，以那次结果为准，不会因拼接问题记为没有封面。音频没有内嵌封面记 `none`，其他类型不生成；书籍用 `createBookThumbnails`（服务器 `/media/cover` 按范围提取原图，浏览器缩放）。`videoPreviewThumbnails` 只读内嵌封面，没有时返回 `null` 交还生成权，不写入 `none`。服务器不再做在线查找补封面（`best_cover` 只供「设置封面 → 在线查找」与 `propose_media_assets`）。离线任务附带的封面地址由 `_apply_cover` 读取，不缩放：大小在各规格上限内时原图直接使用，否则留给浏览时生成。回归 `tests/test_thumbnails.py`、`tests/test_offline_covers.py`。
- 编辑封面时，新封面与尺寸标签配对使用 `--primary` 和 `--on-primary`，随明暗与配色切换。当前封面的标签使用深色遮罩和白色文字。
- 自定义缩略图（取代原「视频候选画面」，`video_candidates.py` 与 `/thumbnail/candidates*`、管理员 `candidate_count` 均已删除）：文件菜单「设置／更新封面」对所有文件类型可用，`user/thumbnail-editor.tsx` 的来源依次为内置封面（音视频，`api.embeddedCover`，失败时 `readEmbeddedCover` 页面解析）、本地图片、网络图片、截图生成（图片与视频）、在线查找（音视频，`MediaCoverSearch` 不含内置数据）（`useImagePicker`／`LocalImageButton`／`ImageUrlForm` 与离线下载的 `CoverPickerDialog` 共用），浏览器 `saveImageThumbnail` 缩放为三种规格后保存，原图不入库。「截图生成」在页面里用 `generateLoadedThumbnails`（force）读取文件生成，关闭窗口即停止。图片地址经 `POST /thumbnail/fetch`（`ThumbnailService.fetch_image`：只收 http(s)，走离线下载的 `SafeHttpClient`，30 秒、50 MiB，按文件头只放行 JPEG／PNG／WebP／GIF／BMP／AVIF，`no-store` 原样返回，服务器不解码不保存）。写入先 `/thumbnail/claim` 带 `custom`（`_custom_claim`：不要求媒体类型，拒绝目录与非私密系统区，收回旧票据），再沿用带 ETag 与票据的 `POST /thumbnail` 和带 variants 的 `/thumbnail/release`；播放器「将当前画面设为封面」（`saveCurrentVideoThumbnail`）同样走自定义票据。非媒体文件不参与自动生成（`_eligible` 只认图片／视频／音频／书籍），用户设置的图存在后自动流程跳过。回归 `tests/test_thumbnails.py`。
- 音视频缓冲速度：`preview-media.tsx` 的 `useBufferSpeed` 只在加载／缓冲时每 0.5 秒读媒体元素的 `buffered`（视频经引擎的 `media()`，音乐用 `element`），按当前缓冲段末尾增长 × 平均码率估算最近 3 秒的速度，跳转或段合并时重新计时；经 `onBufferSpeed` 交给 `PreviewModal` 给最小化小窗。不要改成服务端统计发送字节（试过：系统缓冲与反向代理会吞下数 MB，测得的速度与浏览器实际收到的差几十倍）。
- 视频画面旋转：`preview-media-engine.ts` 的设置项 `rotation` 与 `setRotation`，`<video>` 在 `.art-video-player.is-rotated(-quarter)` 下用 CSS 旋转（四分之一圈时宽高取播放器的 `--art-frame-height`／`--art-frame-width`，由 ResizeObserver 同时观察容器与播放器以覆盖原生全屏），`--preview-video-ratio` 按旋转后比例；`onVideoSize` 仍回报原始尺寸（记录分辨率不能受旋转影响）。ArtPlayer 的「画面比例」会在 `<video>` 上写内联宽高与外边距：旋转时 `applyRotation` 把 `player.aspectRatio` 恢复为 default，旋转样式用 `!important` 覆盖内联尺寸；旋转中再选画面比例（`aspectRatio` 事件）经 `onRotate(0)` 取消旋转。手动调过大小的窗口经 `ui.tsx` 的 `fitAspect` 按面积换算到新比例，缩小时的边距必须与样式一致（背景层四周 24px、`.modal` 最高为可视高度减 48px），否则高度被样式截短、宽度不变，竖屏画面两侧留黑边。角度由 `files.tsx` 的 `PreviewModal` 按 ETag 记住（`videoRotation`／`rememberRotation`，`localStorage` 的 `tessera:video-rotation`，私密文件只放内存 `sessionRotations`），快捷键 R；没有 `onRotate` 的场景（分享页）由 `MediaPreview` 本地保存。手动「将当前画面设为封面」经 `saveCurrentVideoThumbnail(..., rotation)` 按旋转后的方向保存，自动截帧不旋转。
- 图片／视频显示尺寸（schema v32 的 `blobs.media_width`／`media_height`，按内容记录，副本共用）：网页上传后由浏览器读本地元信息（`thumbnails.ts` 的 `readVideoSize`／`readImageSize`）、离线下载经 `_stage_video` 转封装时从 moov 的 tkhd 取（`offline/mp4.py` 的 `video_size`）、本人文件首次播放或预览原图读到实际尺寸时补记（`files.tsx` 的 `recordSize`），均经 `POST /api/user/v1[/private]/media/size`／`ObjectService.set_media_size`（只写入 ETag 仍相同的对象）。图片查看器 `ImageViewer` 也收 `size`（`FilePreview` 的 `videoSize`，分享页传 `file.dimensions`）：显示尺寸依次取原图实际尺寸、已记录分辨率、封面尺寸，所以有记录时封面与原图从第一帧就在最终位置；`.image-canvas` 的网格行必须是 `minmax(0, 1fr)`，否则未定尺寸的图片会按原始高度撑高网格、溢出到底部，封面在算出尺寸前隐藏（`.image-poster:not(.is-sized)`）。列表类接口经 `_objects_json` 带 `dimensions: {width, height}`（公开分享文件信息同样带，`/api/v1` 不变）；分辨率只显示在预览头部（`api.formatDimensions`）与分享页文件信息里，不进文件列表，`PreviewModal` 有尺寸时一开始就按它设窗口比例，播放器引擎收到 `known` 后不再用封面比例过渡；`onVideoSize` 的第三个参数标明来源（stored／cover／video）。回归 `tests/test_media_size.py`。
- 元数据独立于原媒体，契约见 [文件级元数据](../media-metadata.md)。schema v43 的 objects.metadata_id（v44 为升级前的对象补建记录：有 media_info 的复制为首次字段并标记 ready，没有的音视频标记 pending，created_at=0 排在新文件之后） 随改名、移动、私密空间、回收站保留；file_metadata 分初始字段和手动覆盖，file_media_assets 只存资源引用。正文经对象服务加密写 `.tgdrive/media/<id>/` 并计费，不入 SQLite。自动封面沿用 Blob 缓存及三种规格，手动封面是文件级覆盖，列表和读图使用 file_thumbnail_versions。提供者保留 Provider、SafeHttpClient、候选令牌、秘密加密、独立来源查询及每分钟 120 次额度；自动初始化不受在线「内置数据」开关影响。

- 音视频当前封面经 `usePreviewCoverTint` 在 24×24 的画布上采整图色，封面缺失或不能取色时回退到 `coverTint` 的文件名色调。取色仅在内存中，换源不会沿用上一文件的结果。弹框外层遮罩、窗口、播放器与最小化小窗共用 `--preview-tint` 和压暗的 `--preview-media-base`。音频画布保留原有封面模糊层，队列为取当前色调的深色半透明圆角卡片，宽窗口与矮横屏从右侧浮出，窄窗口在控制条上方留边悬浮。队列独立滚动，唱片和歌词保持原位，键盘焦点进入被队列遮住的控件时收起队列并保留焦点。头部左侧保留曲目来源，右侧「更多操作」与「关闭」对齐窗口右内边。外置操作菜单继续用实底保证可读。视频只着色窗口与画面衬底，保留视频内容颜色。
- 播放器补充：`media-session.ts` 接管系统媒体控制（锁屏、耳机线控、媒体键，最近开始播放的播放器拥有它，卸载时只清理自己设置的内容）；音乐播过一半或剩 30 秒时 `AudioPlayer.prepare` 用备用 `<audio>` 预缓冲下一首（`usePreviewPlaylist.upcoming`，随机模式预先定下同一首），切歌时换用备用元素；浏览器拒绝备用元素播放（`NotAllowedError`，iOS）时退回用户操作过的元素。播放快捷键（M、C、G／H、0–9、Shift+< >、视频的 , .）在 `preview-keys.ts`（`tests/test_preview_keys.cjs`）；歌词偏移在 `MediaPreview` 的 `lyricOffset`，字幕偏移用 ArtPlayer 的 `subtitleOffset`（开启了设置菜单的「字幕偏移」），换文件归零。
- 列表经 `_objects_json` 批量附带 `file_media_fields`（`records.LIST_FIELDS`，只含非空值，非音视频不返回）：手动字段 > 首次解析字段，不再回退到 `media_info`。音乐库（`UserApi._field_sql`、`_ALBUM_SQL`、`_TRACK_SQL`）与歌单时长只连接 `file_metadata`，时长取 `auto_fields.duration`；`media_info` 只是解析缓存。不因元数据变动清除原内容缓存。回归 `tests/test_file_metadata.py`、`tests/test_library.py`。
- 照片拍摄时间（schema v40 的 `blobs.taken_at`）：`BlobEngine._put_part` 写第 1 段时调用 `exif.taken_at`（JPEG APP1、HEIC 的 Exif 条目与 TIFF 结构，DateTimeOriginal → DateTimeDigitized → DateTime），与 `sniffed` 一起写入。一律把拍摄地的墙上时间记为 UTC，不按照片里的时区换算（换算会让清晨的照片归到前一天），取用时按 UTC 显示。`blobs.taken_checked`（schema v56）为 0 的是旧版本保存的记录：没有拍摄时间、换算过时区，或是当时不支持的 HEIC；由 `photo_time.taken` 在整理照片时按需补读一次并记下，不扫描全库。没有记录的照片，相册按修改时间排列。回归 `tests/test_library.py`。

- 统一入口为 `user/metadata-editor.tsx` 的「编辑信息」：左栏封面，右栏音频显示信息／歌词／封面，视频显示信息／字幕／封面，其他只显示文件名与封面。一个「保存」按顺序做封面（`saveImageThumbnail`）→ 信息（`saveAudioMetadata`，原路径）→ 改名（`api.moveFile(..., "skip")`，最后做，避免用旧路径再存）；中途失败时已完成的步骤保留、窗口不关，错误写「封面已保存；…」，再次保存只做剩下的部分。改名成功发 `announceFileRenamed(from, file)`（`FILE_RENAMED_EVENT` + `FILE_UPDATED_EVENT`），桌面文件列表按它原位替换。封面页用 `ThumbnailEditor` 的挑选模式（`onPick` 报告 `CoverPick`，候选图片复用 `picked.url`，不另行读取。内置封面在右侧预览，点「使用这张」才更新左栏并计入草稿。挑选模式不显示独立保存栏，截图生成仍立即执行并经 `onSaved` 通知）。桌面端经 `fileIcon` 注入没有封面时的图标，文件右键菜单提供「编辑信息／设置封面／编辑图片」。文件菜单不再单列更新封面、查找歌词、查找字幕或「封面」分组标题。播放器入口与缺少素材时的快捷入口都打开此窗口相应页。
- `media/editor.py` 保留 AudioEditor 名称和任务路由；编辑所有已识别音频／视频的独立元数据不依赖 FFmpeg、不读写完整媒体、不改 Blob／ETag／大小／修改时间。音频增加作曲、说明，视频增加导演、演员、简介，其他文件仅封面。文本支持本地、同目录手动导入、粘贴、在线；字幕最多 32 条，含名称、语言、默认项及删除。
- GET/POST `/api/user/v1[/private]/media/edit`、GET `/media/edit/jobs`、POST `/media/edit/cancel` 沿用；POST 同时检查源 etag 和独立 revision，subtitles 用 upsert/remove 增量。每份文本最多 2 MiB，请求最多 8 MiB；字段最多 512 字节，演员 4096，简介 16384。`/media/asset?path=&id=` 按源文件授权，`/media/import-files` 仅供手动导入。删除、移动、覆盖、授权失效与版本冲突均阻止提交；失败回收暂存资源，崩溃残留超过一小时由后台有界清理。
- 首次解析（`MediaService.ensure_metadata` → `_initialize`）只写字段：经 `_record` 复用 `media_info` 解析缓存，缓存缺失或解析器版本变化时按后台读取（`background=True`）读文件头，同一文件的并发请求共用一个任务（`_initializing`）。`_extract_commits` 只是唤醒信号，实际按 `FileMetadataStore.pending()` 新文件优先（`created_at DESC`）逐个处理，处理后无论字段是否已由按需请求写好都把状态置 ready，避免空转；系统锁定时不取记录（每 5 秒检查一次），处理途中被锁定则记为 retry 并只推迟 5 秒，否则重启后、解锁前会把所有待解析文件推迟 5 分钟（回归 `test_locked_system_does_not_postpone_pending_metadata`）。不要在上传时提取歌词或字幕（以前对每个 MKV 都要把整个视频从存储读一遍）。
- 回退：`MediaService.info` 给出 `lyrics`／`subtitles`（已保存资源）与 `embedded_lyrics`（没有保存且 `manual_lyrics=0`）、`file_lyrics`（文件本身是否带歌词）。2.0 起服务器不提取视频容器里的字幕轨（`/media/extract`、`/media/subtitle`、`/media/jobs` 与 `embedded_subtitles` 已删除，内置数据来源不再提供字幕候选）；以前提取并保存为元数据的字幕照常可用。`/media/lyrics` 不受在线「内置数据」来源开关影响。编辑器仍接受 `subtitles.exclude`（兼容旧客户端）。手动修改优先，删除的歌词／字幕不能被回退恢复。回归 `tests/test_file_metadata.py`。
- 查找信息：`/media/lookup` 的 `want=info` 复用各提供者的封面或歌词搜索（`Provider.info_want`，结果缓存共用），只取带 `Candidate.fields`（`base.info_fields` 整理，`INFO_FIELDS`）的结果并按字段去重；`embedded` 提供者返回文件自带标签。信息候选不登记读取令牌（`token` 为空）。新增提供者时在搜索结果里填 `fields` 并设 `info = True`。
- `tags.PARSER_VERSION=3` 令旧缓存按需重读，保留 GB18030／UTF-8／UTF-16 兼容，补充作曲、简介、导演、演员及 MP4 mdta 键。编辑值以 Unicode 字段和 UTF-8 资源保存，不经 FFmpeg 标签重编码。
- `ThumbnailEditor inline` 保留内置、本地、网络、截图、在线来源，音频也使用独立封面。custom claim 租约传至保存和 finish；浏览器截图写文件级覆盖。保存封面后，未保存字段回信息页继续编辑。
- 播放：`api.mediaAssets` 合并已保存资源（`source: metadata`）与回退的内置歌词（`source: embedded`），`preview-media.tsx` 的 `pickAsset` 先在已保存资源里按默认项 → 中文字幕／同步歌词 → 第一项选；没有已保存歌词时可用文件内置歌词；不再轮询初始化状态。分享页只用已保存资源，公开接口的 `tags` 只含展示字段。公开文件／文件夹／歌单读取复核密码、有效期、账号与引用；私密读取后复核授权。保存仅广播 FILE_UPDATED_EVENT、MEDIA_ASSETS_EVENT；审计不含字段或正文。助手与 /media/save 同样写隐藏资源。回归覆盖原件不变、计费、复制隔离、生命周期、版本、取消、私密、分享、多轨及封面来源。
- 恢复为文件自带值：编辑接口 `fields` 中值为 `null` 的字段去掉手动覆盖（`validate_fields` 保留 `None`，`commit_edit` 合并后丢弃）；`editor.info` 返回 `auto_fields`（自动解析值）与 `overridden`（已覆盖字段），编辑器据此在字段下显示「恢复为文件自带值」。
- 字幕数量上限 `ASSET_LIMIT`（32）：`commit_edit` 只拒绝让轨道数量继续增长的编辑，旧版本已超限的文件仍能修改其他字段。
- 播放位置、阅读位置与视频旋转的键是「存储桶编号:etag」（`local-records.ts`、`api.localRecordKey`），按账号分开；旧记录归给更新后第一个登录的账号。
- 续播：`media-resume.ts`，按内容版本（etag，宿主经 `positionKey` 传入）记在 `localStorage` 的 `tessera:media-position`（最多 300 项），私密文件只记在内存。只对 ≥2 分钟的视频与 ≥10 分钟的音频生效；播放超过 15 秒才记、离结尾不到 20 秒清除；取得时长后跳到上次位置一次，并提示「已从 mm:ss 继续播放」带「从头播放」。每 5 秒、暂停、换文件与关闭时保存。
- 跨设备续播（`progress.py`，schema v58 的 `view_progress`，按「桶 + etag」）：`GET/POST /api/user/v1/progress`、`GET /progress/unfinished?view=recent|videos|music|books`，只接受普通空间里存在的内容。前端 `view-progress.ts` 的 `createProgressSync` 把本机进度攒批上传、失败留待下次，客户端传「多少秒以前」而不是时刻，较新的生效；位置 0 表示看完或移除：本机同样保留这条带时间的 0（`writeResume` 返回它，`mergeResume` 按时间比较），否则旧设备上较早的位置会重新出现；只是打开、停在开头时不上传，避免断网打开时清掉其他设备的进度。待发记录一次送完，失败后 30 秒、2 分钟再试；比服务器新的待发记录优先于查询结果。PDF 页码在 `pdf-position.ts`。打开文件时本机与服务器取较新的一份（`mergeResume`）。「继续观看／继续阅读」条是 `user/continue-strip.tsx`，它的宽度跟随容器（`width: 0; min-width: 100%`），否则窄屏会被横向列表撑宽。回归：`tests/test_view_progress.py`、`tests/test_view_progress.cjs`。从条上移除可以撤销；同名或没有封面时标题带上文件夹名；触屏一直显示移除按钮。
- 「继续观看」卡片（`user/continue-strip.tsx`）：列数按容器宽度算出写进 `--continue-columns`，保证一屏都是整张卡片；标题规则在 `continueTitles`（同名、`BARE_NUMBER` 只有集数、没有封面时加所在文件夹）。桌面端的 `html[data-shell] *` 会恢复滚动条，隐藏滚动条要在 `05-controls.css` 再写一次。
- 视频字幕全文在 `preview-transcript.tsx`，挂到 `.preview-stage` 上，沿用播放列表面板的样式与手机排版（`07-code-preview.css` 用 `:has(> .preview-transcript)`）。触屏设备上 ArtPlayer 不建右键菜单（`isMobile`），操作 `player.contextmenu` 前先确认菜单项存在，否则整个播放器打不开。回归：`tests/test_viewer_tools.cjs`。
- 双语字幕（`subtitle-merge.ts`）：前端把两条字幕按时间合成一条 WebVTT，第二字幕挂到重叠过半的第一字幕上、时间以第一字幕为准，行首带不可见标记 `SECOND_MARK`，`preview-media-engine.ts` 在 `subtitleAfterUpdate` 给这些行加 `is-second`。偏好 `tessera-bilingual-captions` 只记开关，具体哪一条由 `pickSecond` 按语言挑。回归：`tests/test_subtitle_merge.cjs`。
- 字幕翻译（`assistant/subtitles.py`，schema v59 的 `subtitle_jobs`，设计见 `docs/subtitle-design.md` §3）：时间行原样保留，只把编号文字分批（40 条，前后各 6 条上下文，同时 3 批）交给模型，不带工具；缺失编号拆小重试，仍缺的保留原文并计入 `missed`，过半缺失不保存。断点（术语表与已完成译文）用留痕密钥加密存 `state_enc`，完成后清空；锁定时退回排队，重启时 running→queued。用量、额度、可用模型与渠道并发沿用文件助手，且总给助手对话留一路。译文以 `source=translated:<原文编号>:<语言>` 保存，再次翻译替换旧的，不改默认项。私密空间不支持。界面在 `user/subtitle-translate.tsx`、`user/subtitle-jobs.ts`（只在有任务时每 2 秒轮询）与 `user/subtitle-jobs-dialog.tsx`（全部任务：继续、放弃、打开影片并选中译文），入口在播放器字幕菜单、编辑信息的字幕页与桌面播放窗口；有未完成的任务时，网页任务中心与桌面状态栏的「活动」显示入口。`user_jobs` 总是返回全部进行中的任务，条数上限只作用于已结束的，页面据此把缺席的当作已取消。`subtitle-jobs.ts` 的请求一律经 `own()` 发出，切换账号时 `reset()` 取消并作废在途请求；新增会写入任务列表的异步操作也要经过它（提交与继续用 `trackSubtitleJob(() => 请求)`）。读取列表用 `read()`，写入用 `put(任务, sent)`：查询与用户操作按发出的先后编号，更早发出的查询晚到时不能覆盖较新的状态（几轮查询会重叠）；「缺席即取消」只对发出查询时已在跟踪的任务成立。每次请求模型前和保存译文的事务里都核对原文版本（`_same_source`、`commit_edit(verify=)`），原文改过就停下，不保存旧译文。回归：`tests/test_subtitle_translate.py`、`tests/test_subtitle_jobs.cjs`。
- 播放界面：音频的「音频信息」（文件页放在预览右上角「更多操作」菜单，经 `PreviewMenuContext` 由播放器交给宿主；没有宿主菜单时回退为歌名下方的按钮）展示格式、时长、文件大小与估算码率，无封面时可进入原元数据查找流程。同步歌词用亮度与字重区分已唱、待唱和当前句，保留逐句跳转和跟随。完整与迷你播放器共用播放按钮、状态文案和缓冲反馈。视频底栏保持时长、字幕、设置与原生全屏，窄时从设置打开播放列表。「播放设置」保留受支持的全屏、画中画和有写权限时的「将当前画面设为封面」。控制条的图片按钮与设置项共用同一次截帧、忙碌状态和换源校验。宽度不足时优先收起图片按钮，设置项仍可操作。图片使用低对比度灰度虚化背景，完整预览局部工具与窗体共用桌面空闲状态，触屏保留缩放、旋转和关闭。
- 播放队列和 ArtPlayer 画面是同级元素。从视频画面自身的原生或网页全屏打开队列，先退出画面全屏，再显示列表并把焦点移入。外层预览窗口全屏时直接打开队列。队列切换复用 ArtPlayer 列表按钮，保证关闭后还可归还焦点。矮画布的播放设置面板按画布高度限制最大高度，在面板内滚动。
- 睡眠定时（只有音频播放器）：控制条左侧月亮按钮，15／30／45／60／90 分钟后暂停或「播完本首后暂停」（拦截本首的 onEnded，不自动播放下一首）；开启时按钮显示剩余分钟数。
- 进度条悬停预览（视频）：`preview-media-engine.ts` 的 `attachSeekPreview` 在鼠标停留 100 毫秒后才用隐藏 video 截帧，定位中只保留最后的目标，预览随画面旋转。捕获主键按下，拖动只移动进度指示，松手时只提交一次跳转，避免 ArtPlayer 在每次移动及末尾单击时重复解码。失焦、换源和销毁时撤销拖动，触屏沿用原手势。
- 视频倍速按设备记住（`playback-rate.ts`，`tessera:video-rate`），打开播放器与切换视频时沿用：`playbackRate` 与 `defaultPlaybackRate` 要一起改，否则换源后会还原成 1×。触屏长按快进不记；音乐不沿用。回归：`tests/test_playback_rate.cjs`。
- 播放设置、字幕菜单或右键菜单开着时点画面，只收起菜单，不切换播放（`preview-media-engine.ts` 的 `pressed`／`dismiss`）。ArtPlayer 先处理画面点击、字幕菜单在按下时就收起，所以要在 window 捕获阶段记住，不要改成监听 `setting` 事件。
- 视频「进度在走、画面和声音都停了」由 `video-stall.ts` 检测并从当前位置恢复：先原地跳转，再重新加载，最多三次，恢复不了就停手。只用于 Chromium，页面不可见、画中画、投屏、缓冲时不判断；低帧率与静止画面靠声音仍在解码区分，没有声音的视频不处理。经 `playback-report.ts` 写进桌面端诊断日志（「视频画面停住…」，只有扩展名与播放器状态，`diagnostics.ts` 的 `parseVideoReport`）。真正的触发原因还没有重现，查问题时先看这条日志。回归：`tests/test_video_stall.cjs`。

## 桌面端传输和浏览（外壳 v44）

补封面没有取得生成权时不能就此放弃（`useThumbnailBackfill`）：列表可能是在别处生成完之前读取的，要用 `coverElsewhere` 查一次服务器上的结果并更新列表；别处正在生成时按 `BUSY_STEPS` 再看，对方放弃后由这里接手。图片第一次读取失败时 30 秒后在当前页面再试一次。到期重试由 `run` 结束时统一安排，不要依赖用户刷新或切换目录。回归：`tests/test_cover_backfill.cjs`。

文件工作区补封面以当前可见区及预读区为先，每次开始生成前重新取优先项。保留每轮的 200 项上限。120 毫秒内的结果合并，按原文件对象应用展示字段并更新目录内存快照，不改变排序、筛选和选择索引。重命名、版本或元信息替换仍走原目录更新路径。

## 桌面诊断与整理（外壳 v45）

桌面媒体库目录、专辑和歌曲封面共用 gridCovers，只用已有小图作为占位，关闭页面时解绑观察。图片及视频的预览耗时是从主进程接收打开指令到原图 load 或视频 loadeddata 后下一绘制帧的近似值。

音乐专辑和搜索列表分别报告可播放状态，切换视图或无结果时重置。保留当前播放会话，空列表不会发起新的播放请求。

桌面播放时间使用 --mono。真实封面保留原色，缺图时由 TypeIcon 按文件类型绘制彩色图标。

视频窗口按主窗口内容区等比适配，手动调整后同屏复用，不让迟到的媒体尺寸覆盖手动选择。音乐主窗口默认 1000×660，小屏按工作区缩小，可最大化或全屏。迷你播放器独立。

工作区的 LibraryResults 只包裹媒体首页和文件夹的结果，LoadMore 用最近的结果滚动区作为观察根。网页保持视口观察。曲目详情只在 .track-list 内滚动，表头、多选操作与封面均在外层。

桌面图片上传生成封面时通过 onImageSize 复用位图尺寸，已有封面或未获生成权时仍独立补尺寸。音乐主窗按当前播放清单复用已核对的曲目，置顶小窗播放进度只发给小窗。

音乐窗口保留原生缩放能力，仅限制普通状态的手动拖边。不要用 setResizable(false) 或延时锁定干扰系统全屏、最大化和还原。

- 媒体库影视、书籍和专辑详情使用键集分页。加载更多后要同步更新 `MediaMemory.details` 的 items 与 cursor，回到详情页不能退回第一批。

- 智能索引仅从已登记歌词与字幕提取时间点，用户单独开启后才联网读取这些资源。检索不申请音视频原件。带时间点的命中在工作区预览中定位，0 秒也是有效位置。自定义封面不作为原图推理来源。

- C 阶段索引的视频采样只使用完整本机副本或播放器当前已解码帧。每 30 秒最多一个时间格，后台每批最多 8 帧，不能通过索引路径静默回源或建立第二路播放。采样与字幕定位保留原文件版本和实际时间点。

- 独立视频窗口可按索引授权回传当前已解码帧，主进程核对窗口来源、token、文件 ETag 与 JPEG 大小后才交给本机索引。不会回传视频原件或凭据。

- 语音转写使用本机模型 SenseVoice（`docs/smart-index-design.md` §20），音频和影片都需要完整本机副本，已有歌词或字幕的跳过。

- 智能索引任务行复用 storageCovers 批量核对已保存封面。仅在线时请求状态，按文件路径与 ETag 匹配后用 rowCover 选择规格。没有封面的本机图片、视频和 PDF 可按当前检索编号提取临时小图。

- OCR 高亮在 preview-match.tsx 中按图片或 PDF 页的归一化坐标显示。图片框复用原件的显示尺寸、缩放和平移旋转，坐标无效时忽略。媒体的精确文字命中优先使用匹配句的秒数，语义匹配仍使用片段起点。

- 媒体库搜索框与专辑操作使用共享控件。图片与 PDF 等待标识使用共享转速和间距，亮色纸张与深色画布继续各自指定文字前景。

- ArtPlayer 5.4 把 `fullscreenchange`／`fullscreenerror` 直接加在 document 上且销毁时不移除，会把整个播放器留在内存里（每次约 500 个节点、150 个监听）。`build-apps.mjs` 的 `artplayerCleanup` 在打包时改成它自带的 `proxy`（随 `destroy` 移除）；升级 ArtPlayer 后构建若报「写法已变化」，先确认新版是否已修复。

- 文件工作区补封面以当前可见区及预读区为先，每次开始生成前重新取优先项。网页端由 `useVisibleCoverPriority`（`visible-keys.ts`）观察当前列表或网格中已挂载的项目，可见范围只记在集合里，由队列在选取下一个文件时读取，不要放进 React 状态（滚动时会让整个文件页每帧重绘）。桌面端沿用可见范围队列。保留每轮的 200 项上限。桌面端 120 毫秒内的结果合并，按原文件对象应用展示字段并更新目录内存快照，不改变排序、筛选和选择索引。重命名、版本或元信息替换仍走原目录更新路径。
