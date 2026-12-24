# 离线下载

- 桌面下载空状态按本机能力展示支持的链接，只有服务器模式提示退出后继续下载。

- 直链任务在异步磁盘余量检查后复核取消和关闭状态。旧队列关闭时不能与同目录的恢复任务争用 data.part。回归覆盖加密请求恢复和暂停续传。

- 存储管理只检查当前账号的 fetch 目录。任务显示完成至导入结束之间由 `importing` 保护，暂停、失败、排队及未完成上传引用的任务不可清理。成品必须匹配已完成任务的文件名。无任务记录的目录及分片均超过 24 小时才可清理识别出的下载器临时文件。

- 桌面端监听 `tessera:downloads-completed`，按受影响的目录合并刷新。下载和上传完成不能取消用户正在等待的目录读取。网关的前台连接池不用于下载程序的请求。

- 桌面下载任务页仅在服务端尚未返回封面时使用页面刚补好的临时规格。服务器返回修订号后，文件夹与下载任务页使用相同的小图地址。

- 助手的下载进度只在明确要求等待且已自动入队时按本批编号读取。服务器复用 `status_of`，本机通过 `local_fetch_status` 过滤本批编号，缺失项不能推断为完成。等待不影响后台任务，记录与权限见助手设计 §19.7.1。

- 下载任务的可选 `file_type` 按目标文件名分类，HLS 归视频。服务器在游标分页和计数前筛选，锁定时排除私密项，`counts` 仍是账号概览。筛选结果不得复用未筛选首页。桌面批量操作区分本机与服务器编号，本机串行经外壳提交，服务器当前页复用 `batchDownloads`，POST 继续或重试须逐项确认。

- 本机下载与解析票据归当前传输实例，切换账号后不能复用。任务目录只由主进程生成，子目录不跟随符号链接，外部名称只作为安全文件名。外部请求及每次重定向仅允许 HTTP(S)。

- YouTube 和 X 本机下载由 `main.ts` 向 `YtDlp` 注入当前 `config.store.connections`。仅 `fetchMedia` 传 `--concurrent-fragments`，解析和自更新不传。DASH／原生 HLS 使用 1–16 路（默认 4），不套用直链至少 2 路的规则。

- 本机直链失败或暂停时，`runHttp` 在所有并发连接退出后补记节流窗口内完成的块。只统计位图中完整分块的字节，退回单连接时清空待保存的位图。传输页重试上传要通知 `FetchQueue.uploadResumed`，任务完成以关联成品路径为准。启动时核对旧版遗留的失败状态，已完成的关联上传不重复通知。

- 桌面 M3U8 续传通过 `inspectTrack` 异步扫描已完成文件，再逐块写入临时分片，校验范围后提交。网络重试和取消应回退本次未提交字节。列表刷新只复用普通下载任务的来源主机名和平台类型，不留存解密后的请求，私密任务仍按当前授权判断可见性。

桌面版的本机任务用 `desktop/src/fetcher/` 下载，再共用本机上传队列与客户端封面生成。并发任务查完云端同名文件后，还要同步预留目标路径；开始分段直链请求时用来源可用的版本校验值，逐段核对返回范围。本机和服务器各自排序，合计超过一页且两边均有结果时按执行位置切换，默认本机。详情见 [桌面端设计 §7.9](../desktop-client-design.md#79-本机下载)。

- 「下载与资源」的 `ResourceSettings` 在原有配置 JSON 保存 `sevenzip_memory_mib`。0 为自动，手动值为 128–8192 MiB。`effective` 返回按当前环境封顶的值，供管理页展示。7z、RAR、XZ 与 ZIP LZMA 解压任务读取同一配置和探测值。在线解压暂存复用 `reserve_mib`，按 [文件页、预览与任务中心](files-ui.md) 的预算调度。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。队列、访问密钥创建任务、封面与保存位置、多连接、诊断、保存位置与优先级、出站请求、视频封装。

- 桌面工作区在 `web/src/desktop/styles/35-pages.css` 统一任务统计条、筛选和列表样式。窄窗隐藏次要列时保留全选、任务状态和可用操作。
- 本机解析 X 返回 `server: "images"` 表示未识别到可下载的视频，无法据此确认帖子的媒体类型。「重试本机解析」和「交给服务器解析」是底栏独立操作，本机重试为主操作。更新 Cookie 时撤销旧的解析提示。确认转交立即切换当前执行位置并保留默认位置偏好，失败提示标明解析发生的一端。导入 Cookie 文件时保留文件名供核对，文件内容在当前对话框内供解析使用。
- 本机平台解析将表单和命令里的 Cookie 合并成 yt-dlp 的临时文件，保留适用域、路径与有效期，供解析和随后下载共用。X 的公开嵌入查询若遇到超时或 X 明确报错，保留本机解析错误。只有两条路径均未给出视频结果才显示未识别。

- 桌面下载任务无记录时只保留一个添加入口和刷新。筛选无匹配时保留筛选器并可清除条件。添加弹框的执行位置与下载类型同排，`data-initial-focus` 使链接文本框优先得到焦点。平台登录区在短窗口中并排显示文本框与导入操作。服务器的 X 能力按当前响应显示。
- 桌面下载任务的行菜单与更多按钮共用 `TaskTable` 的操作。按完成目标路径复用本机文件信息，锁定私密空间时立即隐藏本机私密任务名称、来源和路径，并丢弃旧的文件信息响应。退出会话清空记录。
- 外壳 v38 起，下载页通过 `fetch:page` 读取本机任务，并按 `fetch:changed` 合并刷新。上传阶段还订阅传输进度。普通翻页最多 500 条，名称、来源与类型筛选分段按主键读取并在界面匹配，私密任务先遮蔽。旧外壳仍使用原列表。服务器任务由 `useDownloadTasks` 处理。桌面工作区用 `useDownloadFirstPage` 预读当前排序和每页数量下的未筛选首页，与页面共用正在进行的请求。只在会话内存中保留一页，私密授权变化、锁定、退出及任务操作使旧快照失效，过期响应不能写回。
- 网页和桌面列表通过 `GET /api/user/v1[/private]/downloads?counts=1` 一并读取账号概览。`total` 仍为筛选后的数量，`counts` 不受搜索、状态和分页影响。活动包括排队、运行、等待恢复。速度与剩余字节只读取运行中任务的进度字段，不额外解密来源。托盘按编号跟踪及助手限定空间查询不返回账号概览。
- 离线下载列表的手动刷新与后台轮询共用 `useCursorPage.refresh`，保留当前页、列表和仍在其中的选择。首次读取失败用空态，已有列表的刷新失败用可重试提示条，成功读取后清除提示。添加下载的来源说明与选项沿用任务列表返回的 `capabilities`；尚未读到能力时，文案提示直链与 curl，显式来源选项保持可用。编辑和脚本转交保留原有参数与流程。
- 已完成任务的成品仍可访问且格式支持时，文件名与更多菜单的「预览」复用全局文件预览器。点击后通过 `api.fileInfo` 读取当前对象，并核对任务列表中记录的文件版本。目录入口保持独立。私密任务的预览沿用授权与窗口关闭规则，见 [文件页、预览与任务中心](files-ui.md)。

- 网页 `GET /downloads/destination` 在原有最近位置之外附加 `inbox: {path, available}`。新建普通任务优先预填有效收件箱，失效时沿用上次位置，上次位置属于失效收件箱时回到根目录。自动预填收件箱的请求带 `require_inbox: true`，`OfflineDownloads.create` 在创建任务的事务内复查路径和可用性，复查失败保留候选。上次使用私密空间、脚本转交或用户手动选择的位置维持原有流程。资源抓取、访问密钥和现有任务仍按明确提交的目录处理。

- 离线队列不设每账号未完成任务上限（原 `MAX_PENDING_TASKS` 已删除），同名检查用 `offline/service.py` 的 `_PendingKeys` 按需逐个查询（`offline_by_key` 索引），不要改回读出全部未完成任务的路径；网页与访问密钥的单次解析／创建由 `MAX_CREATE_ITEMS`（1000）限制；创建保留整批校验与事务。助手按 `actions.DOWNLOAD_BATCH` 自动分批入队并检查进度、取消与授权，不向模型暴露内部批次，不提高实际下载并发。浏览器工具作用于私密空间（`area=private` 或 `私密:/` 路径）时只有私密目录与私密回收站两个页面（后端 `PRIVATE_VIEWS`，前端 `executeClientTool` 也拒绝），锁定时前端拒绝私密导航；隐藏抽屉拒绝新的 `client_call`。
- 访问密钥创建离线任务（`KeyApi.download_owner`／`download_scope` + `OfflineDownloads.create(key_scope=...)`）：只接受属于用户的密钥，任务归该用户、写入其存储桶，普通接口的保存目录必须在密钥的读写授权前缀内，不能写入私密空间；脚本专用 `/api/v1/private/downloads` 需所属用户根目录 rw 密钥、脚本安装标识与有效短期私密授权，创建时传入 `private_scope`，状态查询 `status_of(..., private_scope=...)` 只返回该用户已授权的私密任务、且不续期；私密任务不依赖网页解锁（与缩略图后台任务一样用系统密钥写入，`_task_scope` 只复核账号可用），锁定后照常下载、重启后自动继续，停止／继续／重新下载／删除都不需要解锁；创建到私密目录、查看名称与来源、「更新下载参数」仍需当前会话已解锁；审计记为 `download.create`、操作者类型 `key`。
- 离线任务的缩略图（封面）与保存位置：网页在创建任务后 `POST /downloads/<id>/cover`（浏览器缩放好的 thumb/grid/poster，base64），`OfflineDownloads.set_cover` 把它们暂存为系统区对象 `.tgdrive/offline-covers/<任务>/<规格>`（计入配额，不写进数据库，也不会被当作媒体生成缩略图），任务已完成时直接设置。暂存与读取按任务串行，列表小图最后写入；没有指定封面的任务无需调度读取。文件助手（`propose_downloads` 的 `thumbnail`／`thumbnails`）与访问密钥 API 在创建条目里带 `cover: {url}`，记在加密来源参数里。`_finish` 后台调度 `_apply_cover`：优先暂存图片，否则 `ThumbnailService.fetch_image` 读取图片地址，服务端不缩放：JPEG／PNG／WebP 且不超过各规格大小上限时原图直接使用，否则不用（留给客户端浏览时生成），经 `apply_custom` 保存；封面只用一次，失败不影响任务。删除任务时清理暂存。注意下载循环会整体重写来源参数，创建后提交的封面不能写进来源参数。保存位置：`create` 在同一事务里把本次目录记到 settings `offline.destination.<用户>`（普通、私密分开，`area` 为最近一次），`last_destination` 只在私密授权有效时返回私密目录；网页按上文的收件箱与私密位置优先级选择默认目录，旧脚本转交的私密任务解锁后用记住的私密目录；新脚本使用面板选择并记住的私密相对目录直接提交。回归 `tests/test_offline_covers.py`。
- 离线下载的多连接（`tests/test_offline_connections.py`）：`download_connections`（1–8，默认 4，内存不足 1 GiB 时最多 2；`effective` 的每任务内存估算 `DOWNLOAD_MEMORY + (连接数 − 1) × CONNECTION_MEMORY`，32 MiB 来自实测，改流程后重测）由 `OfflineDownloads._connections()` 取用。共用 `offline/parallel.py` 的 `ordered(items, fetch, concurrency)`：最多 concurrency 个并行、按顺序交出、关闭时取消未完成的读取。直链：`_parallel_ok`（GET、200、大小已知且超过 16 MiB、`Accept-Ranges: bytes`、不在 `_single`）时 `state["ranges"]=True`，`_parallel` 按 `PART_SIZE` 切段，首段沿用已打开的响应，其余 `_range_part` 各开连接（核对 206、范围、总长、ETag，`PART_RETRIES` 次原地重试，失败的读取从进度里减回），每段先拼成一整段再 `upload_part(..., buffered=True)`；中断后 `_parts_valid` 通过且有 ETag 时只补缺的分段。来源不按请求返回范围抛 `_RangeRefused` → `_http` 清掉分段、记入 `_single`、单连接从头下载。分片 MP4 仍走单连接的 `_stage_video`。X 的单个媒体：`track_stream(connections=)` 读完第一段知道总长度后其余分段经 `_read_range` 并行（预读 ≤ `PREFETCH_BYTES` 64 MiB）。离线下载的分段写入（已在内存中）用 `upload_part(..., buffered=True)`，不占文件读取名额，只受上传名额 `upload_slots` 约束。
- 离线下载诊断（`offline/diagnostics.py`、`GET /api/user/v1/downloads/<id>/diagnose`、网页 `downloads.tsx` 的 `DownloadDiagnosisDialog`）：`_run` 为任务设置 `diagnostics.CURRENT`（ContextVar，子任务继承），`SafeHttpClient.open` 只在有记录器时登记连接（请求范围、状态、收到字节、首字节与空闲时间），`_write_part` 登记分段写入；只记字节数、状态、范围与时间，不记地址、请求头、文件名或内容，任务结束即移除。诊断入口由「下载与资源」的 `diagnostics` 开关（默认开启，经 `/upload-config` 下发，`api.diagnosticsEnabled`）控制，关闭时接口返回 400。
- 离线任务的「更改保存位置」与「立即下载」（`tests/test_offline_priority.py`）：`OfflineDownloads.relocate`（`POST /downloads/move`，ids 1–100）只改未完成任务的目录、文件名不变，在一个事务里同时改 `offline_tasks.key` 与未提交的 `uploads.key`，运行中的任务不中断（目标路径只在 `_begin`／`_finish` 读取最新值，新增读取路径时也必须读最新行）；普通与私密任务不能互相改到对方区域，私密目录需解锁。`prioritize`（`GET /downloads/<id>/now` 预览、`POST` 执行）给排队／等待恢复／停止／失败的任务设 `priority = 最大值 + 1`（schema v33，`offline_priority` 部分索引），调度器先取 `priority>0` 的任务再按 id；没有空位时 `_yield_plan` 只从同一用户运行中的非 POST 任务里选进度最小的一个，`_yield_slot` 把它放回 queued（不是 stopped），不会暂停其他用户的任务；必须先释放该任务的操作锁再让出（调度器跳过持锁任务，否则空位会被刚暂停的任务占回）。手动停止清零 priority。
- 离线下载的所有出站请求（直链、平台解析子进程、媒体轨）必须经 `offline/http.py` 的 `SafeHttpClient`，不要另开 socket 或让解析库自行联网：直连时它固定公网 IP，配置出站代理（`ResourceSettings` 的 `proxy`）时改由 `proxied_host` 拦截内网字面地址与内部主机名。连接阶段的网络抖动（含 DNS 查询失败）抛 `TransientError`（可重试），内容、认证、证书错误用普通 `DownloadError`。`_run` 兜底的未知异常不写异常信息（可能含 URL），只把类型与 `_where` 给出的本项目代码位置写进日志与任务错误；配额不足（`QuotaExceededError`）指账号存储桶配额而非磁盘，`_quota_message` 在失败信息里给出配额、已用（含回收站与封面）与本文件已写入量。代理密码不得出现在审计、接口回显（用 `mask_proxy`）或错误信息中。解析直链时的文件信息探测（`_parse_request` 的 `probe`）每次最多 `PROBE_TIMEOUT`（10 秒），超时或 `TransientError` 时间隔 `PROBE_RETRY_DELAY` 重试，最多 `PROBE_ATTEMPTS` 次、总计 `PROBE_BUDGET`（24 秒）；所有用户共用的同时解析数是 `_parse_slots`（`Limiter`，每次解析时按「下载与资源」的 `parse_concurrency` 调整，1–16、默认 6）。批量解析 `OfflineDownloads.parse_batch`（`/api/v1/downloads/parse-batch`，1–`PARSE_BATCH_MAX`=50 项，每项等同一次 `parse`）逐项返回 `candidates` 或 `error`，`Paused` 仍让整个请求失败；整个请求最多 `PARSE_BATCH_BUDGET`（90 秒），未完成的项取消并返回 `retry: true`（脚本的批量请求超时 150 秒），回归 `tests/test_offline_probe.py`。来源的 408/425/429/5xx 用 `status_error` 归为可重试，写入时 `WorkBusyError`（传输名额等待超时）与存储通道的 `TelegramError`（400 等拒绝，错误里带 Telegram 的代码与说明；`TelegramAuthError` 直接失败并提示检查存储通道）同样按 `RETRY_DELAYS` 自动重试，只有 `QuotaExceededError` 直接失败，任务层由 `OfflineDownloads._run` 自动重试；不要把临时故障当成“文件已变化”清理断点。平台任务复用 `platform_source.entry`，只有 `ExpiredMedia` 时才重新解析。下载任务列表（`OfflineDownloads.list`）按添加时间倒序、同一批（`create` 共用一个 `created_at`）按编号正序排列，游标仍是上一页最后一个任务的编号，按它的 `created_at` 键集续读（v37 索引 `offline_owner_time`），网页在名称下显示添加时间；列表只带去掉查询串的来源地址（`source`）与完成文件的缩略图状态（`file`，`_attach_files` 每页批量查询），不得加入请求头、Cookie 或查询串；移入回收站的成品保留内部关联供还原跟踪，但列表 key／搜索与重新下载使用删除前路径，`trashed` 时不附带 file，也不允许打开目录；私密回收站沿用私密任务授权。完整参数只经 `/downloads/<id>/source`（`command_text` 还原成可再解析的 curl）给任务所有者，私密任务需已解锁。批量操作 `batch` 逐项复用 `control` 的校验，继续时跳过 POST 任务。
- 2.0 起服务端没有 FFmpeg：M3U8（`hls.py` 已删除）与 YouTube 在解析时抛 `ValueError(LOCAL_ONLY)`（「M3U8／YouTube 请在桌面版的下载任务里本机下载」），网页、`/api/v1`、Telegram 机器人与文件助手都经 `parse`。选 `download_type=http` 可将 M3U8 清单作为普通文本下载。旧票据不能新建已迁移的任务类型，旧任务可以查看、复制来源和删除，禁止重新排队、更新参数或更改保存位置，也不占用新建任务的文件名。调度器把遗留的 `kind=hls` 或 `platform=youtube` 任务标为失败（schema v49 迁移也会一次性处理）。平台媒体只接受单个非 HLS 轨（X）。资源设置的 `hls_enabled`、`youtube_*`、`platform_max_mib`、`video_concurrency`、`thumbnail_cache_mib` 在 `resources.REMOVED` 里，旧配置读取时丢弃。分片 MP4 直链：分片 MP4 不能直接保存：即使带 sidx，Chrome 每次拖动进度都要扫描整个文件。`OfflineDownloads._stage_video` 用 `offline/mp4.py` 的 `Defragmenter` 边收边转成普通 MP4：丢弃 moof／mdat 头只转发音视频数据（从第 2 段起上传），记录每个样本的大小、时长、关键帧和位置；结束后生成完整 moov（stts／ctts／stss／stsz／stsc／stco 或 co64，修正 elst 与各级时长），与内存中暂留的开头 16 MB 数据合成第 1 段最后上传；数据超过 4 GB 时用 co64 与 64 位 mdat 头（`header` 直接选 co64，不能先按 stco 试算，否则 `array("I")` 溢出，回归 `tests/test_mp4_index.py`）。直链下载（`_http`，从头下载时）先用 `_peek` 读开头 64 KB，`mp4.is_fragmented` 判定为分片 MP4 就同样交给 `_stage_video`（回归 `tests/test_offline_fragmented.py`），已保存的文件不做转换。新增输出分片 MP4 的路径时必须经过 `_stage_video`，不要改用临时文件（磁盘小）；验证时用 AVFoundation（Safari 的媒体栈）和 Chrome 分别看时长、音轨与拖动读取量。

- 文件级元数据独立保存后，离线任务附带的自定义封面同样写 `.tgdrive/media/`，三种规格和配额规则不变；任务列表用 file_thumbnail_versions 批量读取文件级封面，不能只查 Blob 默认图。所有完成的上传仍经 on_commit 初始化字段和资源，编辑不重写下载成品。
- 自动重试（`OfflineDownloads._run`）：`RETRY_DELAYS` = 10 秒、30 秒、90 秒、5、10、20 分钟；本次运行有新进度（`_stats` 的 `received` 超过开始值或有完成的分段）时先清零计数，偶发抖动不会累计到失败。存储通道（`TelegramError`）写入失败时设置 `_storage_paused_until`，调度循环在此之前不启动新任务，避免故障期间队列逐个耗尽重试；用户手动继续、立即下载会清除暂停。
- 续传校验值：优先强 ETag；来源没有强 ETag 但有 IMF-fixdate 格式的 `Last-Modified` 且长度已知时，用它作为 `If-Range`（`_validator`／`_unchanged`），响应的修改时间、总长度与地址都一致才追加，否则清理断点。回归：`tests/test_offline.py` 的 `test_last_modified_resume_without_etag`。
- 续传缓存的清理：`OfflineDownloads._drop_segments` 在任务完成、失败、删除、重新开始或更新参数时删除 `hls-<任务>` 与 `tracks-<任务>`；`start()` 时 `_sweep_segments` 删掉已不在排队／运行／等待恢复／已暂停状态的任务目录（`clear_cache` 只清 `task-*`，续传目录可跨重启保留）。回归：`tests/test_offline_hls.py` 的 `test_segment_cache_resumes_without_redownloading`、`tests/test_offline_tracks_resume.py`。（2.0 之后不再产生这两种目录，清理只为删除旧版本遗留的缓存）
- 列表排序：`GET /api/user/v1[/private]/downloads` 的 `sort` 只接受 `new`（默认，添加时间新的在前）、`old`、`large`、`small`（大小未知按 -1 排在最小一端），列名来自服务端固定表 `LIST_SORTS`。游标仍是上一页最后一个任务的编号，按（排序列，编号正序）键集分页。不开放按名称排序：私密空间锁定时名称被隐藏，排序结果会暴露其先后。回归：`tests/test_offline.py` 的 `test_list_sorts_by_time_and_size_across_pages`。

## 桌面端传输和浏览（外壳 v44）

外壳 v44 的 fetch:search 在主进程按主键分批读取候选，按名称、目录和来源匹配，跨批主动让出主线程，筛选时不再把每批明细送给界面。只在内存复用最近一组匹配编号，结构变化、授权切换时失效。来源仅在名称和目录未命中时按需解密，锁定的私密任务不匹配原名、类型和来源。

## 桌面诊断与整理（外壳 v45）

外壳 v45 提供本机排队下载任务优先执行。暂停和取消时移除临时标记，不改动来源和添加时间，不自动切换执行位置。

桌面任务行仅在原快捷动作是重试时显示重试文字，保留原有授权和二次确认条件。压缩失败显示详情入口。

## 桌面磁力下载（preload v49）

- 磁力只经主窗口 IPC 解析（`magnet:parse`，进度经 `magnet:progress` 推送）、取消、选取和查询线路（`magnet:route`）。原始输入不进服务器解析、上传参数、日志或任务摘要。选择后按文件进入账号的 `FetchQueue`，复用分页、进度、暂停、重试、重启和上传交接。种子文件名只能参与云端路径，BEP 47 填充文件（`.pad/…`、`_____padding_file_…`）不展示也不下载。
- 连接按 infoHash 共用（`MagnetManager` 的 `Swarm`）：同一种子的多个文件任务共享节点连接和 `fetch/torrents/<infoHash 摘要>/pieces/`，跨文件边界的分片只下载一次；最后一个任务结束后保留 15 秒再断开。解析得到的种子元数据加密保存为同目录的 `meta`（≤16 MB，读取时核对 infoHash），继续时不必再从节点获取。没有未完成任务（`status!='done' AND output=0`）的种子目录由 `FetchQueue.magnetGc()` 删除，触发点是启动、任务完成或删除、连接结束（`onIdle`）。
- 限速与直链共用 `FetchQueue` 的令牌桶，作用在节点连接的读取上（`TorrentNetwork` 的 `take`）；下载时给 4 个回传名额，不接受入站、完成后不做种。已校验的分片计入进度（`base`）但不计入速度。
- 下载阶段没有节点或 2 分钟无数据时不失败，断开后按 15 秒起、最长 5 分钟的间隔重连，`detail` 显示原因；代理本身的问题（无法连接代理、需要认证、SOCKS4）连续 3 次才失败。解析阶段 2 分钟超时，代理模式下全部 Tracker 都失败且没有指定节点时立即结束。失败原因区分代理、Tracker、无节点、无元数据。
- 等待分片不能直接 `for await` WebTorrent 的文件迭代器（客户端销毁后不会返回），`read()` 手动驱动迭代器并与取消竞争。
- `desktop/scripts/build-magnet.mjs` 单独构建锁定版本的 WebTorrent，接管 TCP 拨号、Tracker 请求并关闭入站，同时生成 `dist/fetcher/torrent-engine.LICENSES.txt`（打包进引擎的第三方许可证）。升级时必须核查这几个入口，禁止全局改写 net。
- 网络线路由主进程 `magnetRoute()` 决定：设置「磁力下载 → 连接方式」（`general.magnetNetwork`，默认 `proxy`）为仅通过代理时，应用为直接连接或系统未设置代理就拒绝并说明去哪里改；`direct` 时直连并启用 DHT。代理模式拒绝直连例外、代理失败回退、UDP 发现和 SOCKS4（PAC 的 `SOCKS`、`socks://`）。更换代理或连接方式前 `pauseMagnets()` 断开全部连接，应用后 `resumeMagnets()` 继续这些任务；经代理添加的任务不能降级为直连。
- 在 desktop 下执行 `npm run build && node --test test/magnet-proxy.test.mjs test/magnet-download.test.mjs`：前者用回环地址验证 Tracker、Peer 隧道和取消；后者在本机做种，验证共用连接下载两个文件、元数据保存、进度基准、等待中取消、失败原因与共享限速。

- 桌面下载列表首次读取使用 LoadingState。页码输入仅用于支持偏移量跳页的列表，服务端下载游标继续用前后翻页。
