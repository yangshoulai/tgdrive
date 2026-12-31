# 存储、传输与资源限制

- 桌面文件引擎在串行的媒体响应内复用完整副本的位图，部分副本仍查询最新索引。后台取块显式传入 `backgroundRun`，一块也按后台处理。

- 桌面网关对普通和私密目录、搜索、预览及相关元数据使用独立的内存 Session 连接池，与上传、下载、补图和后台缓存分开。普通和私密封面的 GET 回源、批量 POST 封面状态查询轮流使用两个单独的非持久分区。补封面读取文件内容（`cover_read=1`，视频截帧会连续发 Range 请求）单独使用 `tessera-cover-reads` 分区；窗口页面 `/desktop/` 与其脚本、样式走前台分区，设置窗口的入口和其他常驻窗口一样复用本机那份（`offline.ts` 的 `VIEWER_PAGE`）。页面取消读取时协议处理器只取消响应体、不中止 `request.signal`，网关的 `abortable` 在响应体取消时中止 `net.request`，否则连接一直被占用（回归 selftest「页面取消读取后释放服务器连接」「媒体元素卸下来源后释放服务器连接」）。所有分区共用同一 Cookie 罐、代理和连接世代，切换服务器或代理时一起关闭连接。代理首次认证后若有会话的 GET API 返回不带 Set-Cookie 的 401，仅在原账号及服务器仍有效时重试一次。回归见 `desktop/src/selftest.ts`。

- 桌面 `TaskTable` 首次布局时按实际行高和视口计算渲染范围。存储页的封面核对限挂载行，普通与私密请求分开，每批不超过 200；离开页面或锁定时取消旧请求。

- 桌面传输列表按文件类型、状态和关键词过滤，文件夹按一个任务处理。批量操作复用各自的下载、上传和临时文件接口，等待授权的任务不能批量继续。页面上传队列通过 `UploadsPage.fileFilter` 注入类型筛选，待同步操作按状态筛选并保留顺序提交。

- 桌面索引 `markBlock` 仅在本次新增的有效块使副本完整时返回 true。按实际已保存块数判断，避免乱序或重复写入导致状态提前变更。

- 桌面文件引擎的普通层密钥记录包含服务器确认的存储桶编号，用于完整本机副本的版本化预览。旧记录没有编号时保留原核对策略，成功联网后补全。

- 桌面端按服务器、命名空间和存储桶分目录存放传输及临时副本。旧共享记录无归属，不自动迁移。下载使用独占创建的临时文件，续传和取消要核对文件身份，完成时不可覆盖已存在的目标。系统应用只打开对应账号的受管临时文件。
- 外部编辑用 `OpenManager` 和 `OpenStorage`。先登记再下载，退出或切换账号时等待打开任务收尾，启动时登录前按账号恢复。独立系统密钥保护索引，按版本用新密钥分块加密，先回读校验、提交索引、复核工作文件再删明文。禁止依赖退出即删除的缓存密钥、重放旧打开任务或递归清空工作目录。回归见 `desktop/test/open-recovery.test.mjs`。
- 设置窗口 `store:disk` 仅接受分类和本次统计标识。按已验证账号绑定 `DiskSpace`，禁止页面传目录。应用共享日志由 `MainLog.clear` 排空写入队列后清理，HTTP 缓存只用 `Session.clearCache`，不清登录态。自动维护与手动清理互斥。回归见 `desktop/test/disk-space.test.mjs`。

- 目录浏览在 `/api/user/v1/list`、`/api/user/v1/private/list` 和 `/api/public/v1/folders/<令牌>/list` 使用 `stream=1`，不带 limit 或 cursor。服务端按键集分批查询并逐行发送 `application/x-ndjson`。各行使用原有目录字段，`done` 替代 `next_cursor`，最后一批为 true。首批失败返回 HTTP 错误，后续失败用 status 和 error 结束。客户端断开时取消生产。非浏览操作仍可进行有界查询，访问密钥 API 和 S3 不受影响。

- 本机存储的「下载连接数」也决定每个 YouTube／X 本机任务的分片并发数，具体行为见 [离线下载](offline.md)。

- 从传输页重试上传时同步关联下载任务，已完成的行不再显示旧错误。桌面传输的电源状态检查与进度通知合并，退出前关闭定时器。下载列表按正在运行的子任务一次汇总进度差和速度，完成的 Chromium 下载只留数据快照。导出诊断沿用上次本机用量，传输状态由独立只读线程重新汇总，超过 1.5 秒或失败时标为不可用。

- Electron 的 `FileEngine.scheduleEvict` 合并 100 毫秒内的空间检查。封面按时间分批淘汰，批内根据索引记录的字节数扣减，批次之间让出主线程。跨异步操作须先确认当前账号和私密空间仍然有效，再访问旧索引。
- 桌面外壳 v38 起，工作区通过 `transfer:activity` 读取活动计数，传输页才请求上传、下载和本机打开的明细，下载任务单独分页。状态栏不接收完整保留规则，状态相同不重绘。`useTransferList` 以主进程变更事件为主，有活动任务且一秒没有通知时再补读进度。隐藏后暂停读取，重新显示时刷新。连续读取失败时从 3 秒起逐步退避到 30 秒，期间忽略进度通知。手动重试或回到前台可立即再读。设置窗口只在进入或重开分区时读配置。主进程上传完成后逐项通知目录，每 500 毫秒合并已写入的目录，连续事件结束后再核对用量。

- 桌面任务表使用 `TaskAction` 描述操作，原生菜单只接收可序列化字段。执行前按任务键重新匹配当前操作，状态变化时旧动作失效。存储页用 `DeferredTaskRow` 提供排序字段，视口附近的行才调用 `render` 生成封面和按钮。
- Electron 的本机传输页分别显示进行中、需处理和已完成，任务用统一的平面列表展示，失败项显示原因与重试。传输设置和打开下载位置集中在标签栏右侧，打开下载位置只在下载标签显示。本机存储用强调色、中性灰和纹理区分保留、可用和剩余空间，并列出数值。传输和本机存储的设置入口进入独立设置窗口，经原传输或存储桥保存。

- 书籍封面经 `/media/cover` 按范围读取原图后由网页或桌面版缩放，CBR 解析在受限子进程中使用系统 libarchive。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。读取名额、并发上限、传输性能、秒传、内容类型识别、Telegram 分片上传、GC。

- 扫码投递限制全站 4 路、单链接 2 路在途请求。逐块校验实收大小，沿用既有加密、上传名额、上传限速和存储配额。类型限制依据内容嗅探，拒绝以扩展名或客户端声明代替内容证据。访客慢连接不占用播放读取名额。`ObjectService.put_object` 的 `commit_guard` 在对象提交事务内复核授权、类型和同名占用，并更新已收统计。近期幂等回执有独立的资源上限。
- 7z、RAR、XZ 与 ZIP LZMA 解压共用内存预算，复用 `ResourceSettings.detected.memory_bytes` 的主机和 cgroup 探测，调度和解码流程见 [文件页、预览与任务中心](files-ui.md)。
- 文件读取名额（`TransferSlots`，下载、预览、播放、S3 读取共用）由「系统设置 → 下载与资源」的 `transfer_concurrency`／`bucket_concurrency` 配置（`ResourceSettings`，1–32，启动参数 `--transfer-concurrency`／`--bucket-concurrency` 只作默认值，旧配置缺项时用启动值补齐），默认 8／6，`effective()` 只按内存收紧（每路 24 MB，最多占三分之一；不足 512 MiB 或未知时 3 路），不看 CPU 核数——「自动」因单核选了低资源档时读取仍按设置生效，只有管理员明确选择「低资源」才封顶 8 路，每账号不再减半，`app.apply_resources` 保存后立即生效；1.38 之前保存的旧默认值 4／2 由 `ResourceSettings.config` 一次性升级（settings `offline.resources.read_defaults`）。后台读取（本机缓存整文件，请求头 `X-Tessera-Background: cache` → `Scope.background` → `TransferSlots.slot(background=True)`）最多占 `work.background_limit(名额)`（名额减去三分之一、至少留一路给前台），有前台读取在排队（`_foreground_waiting`）时不取新名额；`/upload-config` 以 `cache_concurrency` 把这个数给浏览器。后台读取的解密走 `blobengine._BACKGROUND_THREADS`（4 线程），降低大文件读取对默认线程池的影响（回归 `tests/test_download_pipeline.py`）；排队等待 3 倍时间（90 秒，须短于反向代理的首字节超时），从 1 MiB 起步（1→4→8 MiB，不用前台的 256 KB 起步，也不直接取整个后端窗口，否则存储慢时首字节要等整个 8 MiB）；本机缓存的 Worker 收到 503 + Retry-After 时原地等待同一段，不计入失败重试；离线下载写入内存中的分段（`upload_part(..., buffered=True)`）不占这些读取名额，只受上传名额约束；播放与预览不要加这个标记。在线解压的对象写入沿用 `buffered=True`，解码仍按范围领取读取名额，暂存和直接流式解压每批最多读 8 MiB，读完先归还名额。写回受解压任务和上传名额限制，避免一个任务在上传时占着读取名额。
- 并发上限（`ResourceSettings.validate`）：离线下载 `concurrency` 1–16（内存 1 GiB 以上 `effective` 按每任务 `DOWNLOAD_MEMORY` 64 MB、最多占检测内存的 `download_memory_percent`（10–80，默认 60）封顶；64 MB 来自实测：直链任务正在写入时约 48 MB、排队等写入时约 16–20 MB，另留分片 MP4 转换与分配器余量，改下载或写入流程后重新测；这个上限只看内存、不看 CPU 核数——单核但内存充足的机器同样按比例计算，只有内存不足 1 GiB 或无法检测时沿用 1–4 档）；文件读取 1–32、写入分片 1–32、网页分段 1–16、网页同时上传文件 1–8（`uploads.tsx` 的 `uploadLimits` 同步上限）、缩略图读取 1–32。
- 传输性能：前端大文件（>64 MB）按服务端给出的 16 MB 分块上传，网页上传并发由管理员在「下载与资源」配置（`web_part_concurrency` 默认 4：所有网页上传同时在途的请求总数，分段与小文件共用，`effective` 封顶为 `upload_concurrency`；`web_file_concurrency` 已并入、只为兼容旧配置保留；`uploads.tsx` 用 `withRequestSlot` 共用一个名额池，同时处理的文件数取同一值、最多 8）。上传（非 `buffered`、非 `small` 的 `put_part`）在接收请求体时只占 `BlobEngine.upload_requests`（`upload_concurrency × 2`，排队 30 秒后 503），不占读取名额 `TransferSlots`（回归 `tests/test_download_pipeline.py` 的 `test_uploads_do_not_take_read_slots`），网页经 `GET /api/user/v1/upload-config` 读取（`web/src/user/uploads.tsx` 的 `uploadLimits`，每分钟最多刷新一次），不要再写死常量；写入存储由 `BlobEngine.upload_slots`（`Limiter`，`upload_concurrency` 默认 4，每个在途分片约 32 MB）与 `upload_rate`（`RateLimiter`，`upload_kib`，0 不限速）全局限制，每个 Bot 两次发送的最短间隔是 `bot_interval_ms`（`ConfiguredBlobStore.set_bot_interval` 同步到已建立的 `BotPool.min_interval`），都在 `app.apply_resources` 中随保存立即生效；服务端加解密放在 `asyncio.to_thread`，`BlobEngine.stream` 用 `read_ahead` 个窗口的流水线预读（`tests/test_download_pipeline.py`）。浏览器播放视频会连发开放式 Range 并很快中断大部分请求，所以远端读取的窗口从 256 KB 起每次放大 4 倍到后端窗口（Telegram 为 8 MB，见 `ConfiguredBlobStore.read_window`），预读深度随已交付窗口数逐步加深；`PooledTransport` 分段读取响应体，请求被取消时停止下载并丢弃连接。Telegram 的阻塞 HTTP 请求在 `telegram/client.py` 的专用线程池 `in_network_thread`（64 线程）里执行，不要改回 `asyncio.to_thread`：默认线程池只有「CPU 核数 + 4」个线程并与解密共用，小机器上几个长下载窗口就会让播放器跳转（如读取末尾的 moov）排队，表现为缓存了很多仍不能播放（`tests/test_network_threads.py`）。不要改回“一开始就按大窗口并行预读”，否则每个被中断的请求都会白白下载十几 MB。调大并行度前先估算内存：上传约 并行块数 × 2 × 16 MB，下载约 (read_ahead+1) × 读取窗口。
- 秒传（`tgdrive/fingerprint.py`、`ObjectService.instant_put`、`web/src/fingerprint.ts`）：指纹是 16 MiB 分块 SHA-256 的哈希树，算法是对外约定（见文档站 `/files/instant`），服务端和前端必须保持一致，改动会让已有指纹失效。指纹存在 `blobs.fingerprint`，写入时由 `put_part` 顺带计算（不重读数据）；分段上传只有除最后一段外每段都是 16 MiB 整数倍才有指纹。命中只在调用者自己的桶、授权前缀内查找，回收站前缀 `.tgdrive/` 不参与。新增会创建 Blob 的写入路径时要保证走 `put_part`，并在 `finalize` 后设置指纹。写入后合并：`put_object`（`small=False`）与 `complete_multipart` 调 `_commit_blob(..., dedupe=True)`，在提交事务内用 `_duplicate_blob` 找同桶同指纹的完整 Blob（范围同秒传，含私密、不含回收站与系统区），找到就改引用它、保留对象自己的 ETag，随后删除刚写入的 Blob（分段上传先把 `uploads.blob_uuid` 改指向它）；缩略图因此按内容共用。网页上传 ≥64 KiB 才做秒传探测（`INSTANT_MIN_SIZE`），同批同指纹的文件经 `sameContent` 排队，第一个上传完成后其余再探测秒传。测试中需要不同 Blob 时请写入不同内容。
- 文件类型以内容为准（`tgdrive/sniff.py`，schema v34 的 `blobs.sniffed`）：`BlobEngine._put_part` 写第 1 段时用开头 `HEAD_BYTES`（8 KiB）调用 `sniff`，记录「把握程度:类型」（exact／text／zip／ole／unknown／empty）；`ObjectService._commit_blob` 用 `sniff.resolve` 与上传方给出的类型合并（exact 直接采用，但同一容器的音频声明与相机 RAW 保留；text 保留文本类声明或按文件名推断文本类型；unknown 时声称有明确格式却认不出的改为通用二进制），覆盖网页上传、`/api/v1`、离线下载、秒传与解压等所有写入。S3 的 PUT／分段完成（`declared_type=True`）与复制（`declared=True`）保留客户端声明的类型。没有记录的旧数据沿用原类型。改名不改类型。类型分类（`filekinds.py` 的 `_RULES` 与前端 `getFileKind`，两边一致）改为具体的 MIME 优先：「通用」类型除空与 octet-stream 外还包括下载站的强制下载类（`filekinds.GENERIC_TYPES`：`application/force-download`、`application/x-download`、`application/unknown`、`binary/*` 等，前端 `GENERIC_TYPES` 同步），这些按扩展名判断；扩展名只在 MIME 缺失或通用二进制时生效，例外是音频扩展名配音视频 MIME（容器相同）与文本 MIME 下按扩展名细分源代码。ISO-BMFF 品牌不在列表里时看开头 `hdlr` 的处理器类型（`pict` 为图片、只有 `soun` 为音频），`miaf` 归图片，不能一律当成 MP4；内容认不出（unknown）而来源说是音视频、文件名是图片时按文件名的图片类型保存。维护步骤 `retype`（`maintenance.MediaRetyper`）修正已保存的：类型不是图片、文件名像图片、识别结果缺失或为 `exact:video/mp4`／`exact:audio/mp4`／`unknown:`／`exact:image/*` 的 Blob 重读开头 64 KiB（后台读取）重新识别，改成图片的同时删掉 `thumbnails` 里的 `none` 记录让封面重新生成；按 Blob 编号游标分批，扫完一遍记 `maintenance.retype_done`（版本 2），改规则后要递增 `VERSION` 才会重扫。测试里给媒体文件写占位内容时要带上对应的文件头（`tests/test_assistant.py` 的 `MEDIA_MAGIC`），或用 `declared_type=True`；回归 `tests/test_content_type.py`。
- Telegram 分片上传（`telegram/store.py` 的 `TelegramBlobStore.put`）：限流、5xx、网络、凭据与其他拒绝（400 等）都换 Bot 重试，每个 Bot 都试过后等 `RETRY_PAUSE` 再从头轮换（只有一个 Bot 时也会重试），最多 `MAX_UPLOAD_ATTEMPTS` 次；大文件有几百个分片，不能让一次偶发拒绝使整个文件失败。其他拒绝的说明写入日志（不含 token）。回归 `tests/test_telegram_store.py`。
- GC 失败队列跨重启保留，8 次失败后暂停。Telegram 删除仅在明确返回 400「message to delete not found」时按幂等成功处理。普通 404、频道、凭据或权限错误继续保留在队列。`maintenance.status` 的 `gc_failures` 通过 SQL 聚合为固定的原因、数量与建议，本轮报告另含 `delete_forbidden`，供维护页判断本轮是否有需要告警的失败。界面只读取脱敏计数与摘要。维护页以存储分片计数，待清除总数包含暂停项，手动和自动每轮最多尝试 500 个。「重新尝试」先重新入队再立即执行一轮，运行中禁止重复提交。回归 `tests/test_gc_failures.py` 与 `tests/test_telegram_store.py` 使用替身，不连接数据库或 Telegram。

- 浏览索引：v40 新增 `objects_by_modified(bucket_id, modified_at DESC, key)`，供「最近」「相册」视图键集分页。没有前缀和搜索条件时，`library.py` 把排序里的主键写成 `+o.key`，否则 SQLite 会改走主键索引并对全部文件排序；`test_recent_reads_only_the_newest_rows` 检查查询计划。
- 文件名与标签搜索（`UserApi.search`）：路径用 `LIKE … ESCAPE '\'`（不必先转换整个路径的大小写），标签用 `library.TAG_MATCH` 先从部分索引 `file_metadata_tags_*`（只收有标签的行，含拼好的小写文字，由 `ensure_tag_index` 按需建立）一次取出命中的编号。不要改回逐行关联 `file_metadata` 再解析 JSON：每个文件都有元数据行，10 万文件时少见词从约 20 ms 变成约 190 ms。

- 媒体资源位于 `.tgdrive/media/`，使用 ObjectService 加密、配额与引用回收；用量单列「媒体元数据」。复制增加目标引用及配额，回收站保留，永久删除释放。手动编辑不得回源读写完整媒体。 详见 [文件级元数据](../media-metadata.md)。
- 分段替换：`Metadata.replace_part` 在同一事务内现查该分段已有的分片引用并入 GC 队列（`old_refs` 参数已不再使用），同一分段并发重传（S3 客户端重试、网页分段重试）时先完成的那批分片不会删行却漏进 GC。不要改回「调用方开始时读旧列表」。回归：`tests/test_storage_resilience.py`。
- 系统小对象（封面大图、歌词与字幕资源）上限 `blobengine.SMALL_READ_LIMIT` = 2 MiB，必须不小于 `media.records.TEXT_LIMIT`；`put_part(small=True)` 与 `read_small` 共用它。
- 存储拒绝访问：Telegram 下载返回 401/403 或 `getFile` 报 `TelegramAuthError` 时抛 `errors.StorageAccessError`（不是 `BlobNotFound`）。巡检遇到它直接中止本轮、不移动游标，不把分片记成损坏。
- 巡检（`maintenance.Scrubber`）按每轮字节预算而不是文件数推进：预算是「下载与资源」的 `scrub_daily_mib`（默认 2048，0 关闭自动校验，调度器跳过；应用工厂注入 `Scrubber.budget_source`），每轮至少检查一个 Blob；`MaintenanceScheduler.scrub_batch`（5000）只是数量上限。报告带 `bytes`。读取遇到网络错误（`TelegramTransientError`／限流／`OSError`）时，同一 Blob 按 `NETWORK_RETRY_DELAYS`（15、60 秒）再试；仍失败则把游标停在最后检查完的 Blob 并抛出 `ScrubInterrupted`（中文说明含已检查数与原始错误，调度器只记一行警告不打印堆栈），已检查的文件下一轮不重读，也不记为损坏。回归 `tests/test_maintenance.py` 的 `test_scrub_network_interruption_keeps_progress`。
- 管理端概览的「运行健康」通过 `GET /api/admin/v1/health` 读取，只接受管理员会话与已解锁系统。不触发维护任务或远端请求。本机备份的时间来自现存备份，Telegram 最近成功以当前频道的发送记录为依据。尝试失败保留独立时间，避免覆盖上次成功。超期按已有成功或完成时间与调度周期计算，用于提示检查记录。文件校验使用既有结果和启用状态，资源压力复用 `ResourceSettings.pressure()`，GC 的可处理暂停数排除 `delete_forbidden`。
- `tgdrive verify-backup`（`backup_verify.py`）检查指定 v2 备份，不打开当前库或复用会写游标的日常巡检。在临时目录认证解密，冷快照用 `mode=ro&immutable=1` 打开。恢复与核验共用 SQLite 完整性、schema 支持范围、外键和密钥检查。分片按备份保留的引用抽样，使用当时的 KEK 及 DEK；Telegram 仅在显式传入 `--telegram` 时访问旧 Bot 的官方接口。报告仅返回各类数量与固定分类。
- 失效 Bot 的分片重新认领：`telegram/reclaim.py` 的 `BotReclaimer`。`TelegramRef` 已含频道与消息编号，旧数据无需迁移；另一个已启用的 Bot `forwardMessage` 到自己的存储频道，取得自己的 file_id 后按旧引用精确替换 `chunks.blob_ref`，原消息以「新 Bot + 原频道 + 原消息」入 GC；GC 队列里属于失效 Bot 的条目直接改由新 Bot 删除并清零失败次数。转发后核对 `file_unique_id`。接口 `GET/POST /api/admin/v1/bots/<id>/reclaim`（审计 `bot.reclaim`），控制台「存储通道」操作菜单「转交分片给其他 Bot」循环调用直到没有进展。
- 双频道副本（`replicas.py`，schema v57 的 `chunk_replicas`）：每个分片在另一个频道多存一份相同密文，主副本仍在 `chunks`。管理员在「存储通道」开启并选「全部文件」或「选定的文件夹」（设置键 `replicas.config`）；账号的文件夹存 `replicas.folders.<桶>`，在「目录统计」与桌面「显示信息」里开关，随文件夹移动改写。`Replicator` 是单个后台循环，有上传时让路，跳过封面与回收站，失败退避重试；统计有短时缓存，改设置或文件夹时经 `configure`／`wake` 清掉。读取顺序在 `BlobEngine._read_either`：主副本报 `READ_FAILURES` 时改读副本，凭据与频道类错误记住 `CHANNEL_RETRY_SECONDS` 秒内直接读副本；读不到或校验不符的分片进 `suspects`，由后台完整核对后用 `Metadata.promote_replica` 换成副本再补一份。完整性校验先用副本修复再报损坏，`scrub` 预算计入副本。`chunks` 行删除（含级联）时触发器 `chunk_replicas_follow` 把副本引用放进 GC 队列，新增删除分片的途径不需要另外处理。副本不计入用户配额，`storage_usage` 计入。转交失效 Bot 的分片时，没有第三个频道或转发失败就用已核对的副本顶替。回归：`tests/test_replicas.py`。
- 两份是否真的分开，一律按**数字频道 ID** 判断（schema v60 的 `telegram_bots.chat_id`，`telegram/places.py`）：`@用户名` 与 `-100…` 可能是同一个频道，不能比较填写的文字。检查连接与开启副本时由 `getChat` 核实；没核实的通道不作为第二份的目标，也不计入「已复制」（`unverified`）。已经落在同一频道的，在另一个频道补好一份后替换（`add_replica(replaces=)`）。转交失效 Bot 时排除副本所在频道的全部 Bot；没有第三个频道、副本又没通过校验时保留原来的引用并报告，不能退回到副本所在的频道。
- 复制失败按通道暂停（`Replicator._pause`，30 秒、2 分钟、10 分钟），其他通道继续。读与写分开记：`_paused` 是读不了的通道，`_refused` 是写不了的 Bot（由 `put(failures=)` 逐个报告），写不了的里面的分片仍可以复制到别处，也不要把写入失败记到分片所在的通道；复制不了的（`_stuck`）在查询里就排除；只有整体读不到状态时才整轮重试。上传提交后由 `objects.on_commit` 调用 `committed` 唤醒，不等下一次定时扫描。管理端的「只有一份的文件」按账号给数量（`GET /api/admin/v1/replicas/accounts`），不返回文件名。
- 元数据备份异地副本：`backup_remote.RemoteBackup`（`MaintenanceService.remote_backup`）使用**独立的备份 Bot 与频道**，与存储通道完全分开：「备份设置」填写备份 Bot token（KEK 子密钥 `backup-remote` 加密存在 settings `backup.remote` 的 `token` 字段，接口只返回 `bot` 用户名与 `has_token`）和备份频道（必填，`-100…` 或 `@用户名`，纯数字拒绝）。启用时 `configure` 调 Telegram 预检：`getMe`（token 有效）与 `getChatMember`（是管理员且能发布消息），并拒绝与存储通道相同的 Bot（按 token 冒号前的编号比较）。`MaintenanceService.backup()` 先写本机备份，再按 45 MB 分卷（`*.tgdbak.001…`）发送，频道里按 `keep`（1–100）轮换，旧分卷由备份 Bot 删除；发送失败只在结果写 `remote_error`。接口 `GET/POST /api/admin/v1/backups/remote`（审计 `backup.remote` 只记是否启用、份数与 Bot 用户名）。
- 设置项 JSON 里的密文（`assistant.search` 的 `key`、`backup.remote` 的 `token`）在 `KeyStore.rotate` 中与其他密钥一起重新加密；新增这类密文时必须同时加入 `json_secrets` 列表，否则更换加密口令后无法解开。
- 秒传预检：网页上传 8 MB 以上的文件、且同一批里没有同样大小的待传文件时，先调用 `POST /files/instant/probe`（`ObjectService.has_size_candidate`，范围与 `find_by_fingerprint` 相同：同一存储桶、授权前缀、排除系统区但私密授权时包含私密空间）；没有同样大小的文件就跳过计算完整指纹直接上传。不要改成跨存储桶判断（会泄露其他用户是否有同样大小的文件）。

## 桌面端传输和浏览（外壳 v44）

- 磁力任务按账号复用本机下载目录和上传队列，锁定私密空间时停止对应下载并隐藏名称及路径。同一种子的任务共用 `fetch/torrents/` 下的分片目录，恢复时重新校验数字分片。分片和待上传成品是临时明文，种子没有未完成的文件后清理，计入「本机存储」的传输占用。代理切换不删除可恢复分片。

外壳 v44 在 transfer/history-worker.ts 使用账号内 transfers.sqlite 的只读连接，按父项聚合，按组、查询与类型过滤，再排序和分页。主进程仅为当前页运行中的项目补充实时进度。清除和重试使用全量匹配编号快照，分批执行前重新检查状态和账号。普通浏览只取活动计数，旧客户端保留原有接口。线程空闲 30 秒退出。

## 桌面诊断与整理（外壳 v45）

上传批次、普通下载及本机下载任务的优先执行只调整当前进程排队次序，最新指定的在前。已执行的请求不被抢占。速度仅使用队列上报值。界面长任务按 50、100、200、500 毫秒分档，每 5 秒上报计数，慢事件按分钟汇总。


普通文件版本副本走 ObjectService.copy_version，提交前在 _commit_blob 事务中核对来源的桶、Blob、摘要和修改时间，并使用 if_absent 防止并发覆盖目标。批量重命名与撤销使用 move_many 的 expected，在每项保存点内比较 ETag。其他移动和复制接口保持原行为。

浏览器下载按 URL 跳转链判断是否来自私密空间，只保留分类。锁定后在查询之前遮蔽名称和路径，打开、定位、继续均在主进程复核。通知点击必须检查账号仍然有效，私密下载完成通知仅进入传输页。

桌面任务表容量列使用等宽字体。存储占用条按类别使用深浅色阶，数值和文字图例保留。

主进程上传完成后的封面队列归当前工作区所有。卸载时中止等待中的读取，私密空间锁定时取消对应处理。原生上传事件只用于当前会话。

任务进度条位于状态文字下方，标准和紧凑模式均沿用固定虚拟行高。可重试的失败行显示文字入口，仍使用原操作回调。

- 文件外链单文件上传沿用 UploadQueue，上传完成立即通知 ImageHost 复制链接，待本机导入结束后按文件身份清理暂存图片。失败保留原批次供重试。剪贴板文件只引用原件，绝不删除。文件外链记录通过图片字节摘要或文件路径与版本的组合摘要关联来源，不写入剪贴板原始路径。

- 剪贴板记录在读取图片或检查文件前按 fileType 过滤，变更类型立即清理不匹配的内存项并作废读取中的旧结果。主动选文件或上传当前剪贴板不受记录筛选限制。

- 助手核对知识库文件列表使用 `ObjectService.file_versions`，每页最多 100 个。逐项检查 Scope 后在专用查询线程按桶批量取 ETag 和大小，排除没有 Blob 的目录标记。回归见 `tests/test_objects.py`。

- 元数据 v53 的 index_changes 与对象操作同事务写入。对象增删改、媒体资料和附件变更由触发器登记，完整目录移动在 ObjectService._move 中另记一条。不能暴露 .tgdrive/ 下的系统文件、私密路径和临时移动键。新增写路径需同时考虑回滚与跨设备检索。

- 类型与书籍的表达式索引（`filekinds.KIND_INDEX`、`library.BOOK_INDEX`）：把「这个文件算哪一类」的判断放进索引，写入时算一次，筛选、媒体库与目录统计用 `objects_by_kind()`／`INDEXED BY` 直接定位。表达式必须与查询逐字相同且不含参数；索引名带规则摘要，改了识别规则后打开数据库时自动重建（10 万个文件约 1 秒），不升 schema 版本。每次改路径或类型都要重算，所以表达式先判断一次 MIME 是否通用再分支、不套 `lower()`（LIKE 已不区分大小写）；增加规则后用 `bench/` 的数据量一次文件夹改名。`ObjectService._move` 只在目标与未移走的源同名时才经临时名周转。回归：`tests/test_kind_filter.py`、`tests/test_book_index.py`、`tests/test_move.py`。
- 上传分片的内存：`BlobEngine._put_part` 直接写进 `bytearray(chunk_size)`，满了交给 `encrypt_chunk`（`AESGCM.encrypt_into` 直接写结果缓冲区，需要 cryptography ≥ 47），明文在加密后立即释放，写入后端期间只留密文；Telegram 的表单也只拼接一次。8 路并发上传 30 MB 文件时进程峰值由约 640 MB 降到约 408 MB（macOS，本机磁盘后端）。
