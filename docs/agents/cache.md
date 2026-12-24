# 本机缓存

- 私密层通过 `/private/cache/session` 的 `sync_version: 1` 协商桌面能力。新外壳只在已解锁的私密空间使用批量 `/private/cache/check` 和 `/private/cache/sync`。版本核对必须检查返回集合完整、互斥，清单摘要只在当前解锁周期内复用。旧端继续使用 `keys` 和原有列表接口。禁止把摘要和解密路径写入磁盘。回归见 `tests/test_client_cache.py`、`desktop/test/private-sync.test.mjs` 和 `desktop/test/engine.test.mjs`。

- 桌面版由 `desktop/src/engine/client.ts` 启动独立 Worker，`worker.ts` 持有唯一 FileEngine。系统密钥保管、会话、网络均留在主进程。跨线程读写保持流式、有界、可取消。缓存格式和索引版本不变，先写块再记位图。保留操作按时间和数量分段提交，事务中不等待网络。后台核对、规则分组、恢复队列和目录移除须在让出后复核空间。回归见 `desktop/test/engine.test.mjs`，合成基准见 `desktop/scripts/bench-storage.mjs`。

- `FileEngine.diskUsage` 分开统计文件、封面与目录，锁定后不包含私密副本。`reclaim` 按主键每批最多 64 条，跳过活跃、已保留或统计后更新的文件。封面使用已有索引删除逻辑，不执行压缩。清除私密副本只可操作当前账号的 p 目录。

- 桌面文件引擎显式标记始终保留、播放预读和相邻预取为后台请求，不能用取块长度猜测优先级。用户当前预览的缺块及版本核对走前台连接，已有相同块的在途请求继续合并。

- 桌面索引在首次计算后增量维护封面字节数，写入替换、删除及清空时一并更新。状态只读条目状态和块计数。存储页按主键每 128 条解密后让出事件循环，锁定或换号时丢弃旧结果。

- 手动释放空闲内存时保留屏幕上与排队绘制的封面，不取消在途读取。桌面虚拟列表与网格的封面内存复用只保存压缩内容，超过预算继续走网关的加密副本。回看小图使用完整资源地址和原有有效期，锁定或退出后的异步编码结果不得写回。本机存储按空间、存储桶、路径和 ETag 在会话中保留已核对的封面规格，最多 8192 条、60 秒，换页不清除，不能跨路径猜测自定义封面。退出登录、会话失效或私密锁定时同时清理对应的观察项、等待队列、在途请求和对象地址。

- 桌面外壳 v36 的 `local_cover=1` 仅查当前账号、空间与规格下的加密封面，缺失返回 204，绝不回源。本机存储页先显示已有图片，再按可见行分批核对版本。自动小图的修订号索引与图片共用加密存储及淘汰策略，文件级自定义封面不可按内容版本跨文件复用。

- 桌面本机存储列表以 ETag 与路径共同标识选中版本。保留、取消保留与移除经现有 store 接口每批最多提交 500 项。取消保留仅处理具有单独文件规则的项，父文件夹的保留规则不受影响。

- 桌面预览的自动保存、按需补块和预读经 `FileEngine.writeBlock` 写入。索引首次补齐整个版本时触发合并的 `store:changed` 通知，损坏降级和淘汰也通知。不要用图片显示或封面加载成功推断原图已保存。

- 侧栏空间明细的本机部分复用工作区已有的 `useStoreUsage`，普通文件占用从总量中扣除私密层和普通封面与目录。私密层锁定时立刻隐藏该项大小并从本机合计排除，不能将浏览器缓存统计代入桌面。

- 完整本机音视频跨块读取在单次 Range 响应内复用密文缓冲与条目密钥，逐块验证 GCM 标签，取消时释放占用。勿跨流共享可写缓冲。

- 桌面普通文件的完整副本预览按当前密钥所属桶、路径映射、ETag 和大小核对，匹配后不等待网络，不能更新路径确认时间。未带版本或副本不完整的读取沿用原核对策略，私密授权单独检查。测试见 `desktop/test/engine.test.mjs`。

- 桌面助手不走网页缓存队列。主进程在线核对存储桶、命名空间和密钥指纹，按云端路径与版本复核本机索引，只能逐文件处理普通副本。离线密钥不能作为助手操作凭据。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。Service Worker 缓存、缓存任务与已缓存文件、缓存筛选、自动与手动缓存、读取与预览预读。

- 手动缓存文件数由设备设置 `manualFiles` 控制（1–8，默认 3），页面按此补位，Worker 跨标签页执行同一个上限。调整并发只重新读取设置，已经启动的任务继续。后台回源仍按现有分段预算。容量统计由 Worker 首次读取索引，后续按已提交的 IndexedDB 事务增量累计，只有实际超出预算才读取具体条目按旧规则淘汰。手动任务在容量检查时原子预留剩余空间。多个小文件完成时缓存通知合并，列表通过按文件的任务索引更新缓存标记。
- 刷新后的任务恢复先用 Worker 的新索引核对同层、同版本且同尺寸的已完整手动缓存，直接标记完成。恢复文件夹用同一索引过滤，并保留已记录的暂停及失败状态。普通队列保存至 IndexedDB 的 `normal-queue/<bucket_id>`，首读兼容旧 localStorage，成功提交后移除旧快照。私密队列仍由 Worker 加密保存。
- 手动任务进行期间，音视频和原图继续优先读可用的本地块，缺块按需回源，跳过自动写盘。自动预读让出未完成的分段并在手动任务闲时恢复。已提交的加密块和私密校验沿用原规则。

- 文件夹清除本机缓存：`CacheTasksProvider` 的 `removeFolders(prefixes, files?)` 经 `cachedItems({ prefix, private })` 从 Worker 缓存索引按完整路径前缀分页读出已缓存文件（私密文件夹读私密层，需已解锁且开启私密缓存），加上这些前缀下排队／进行中的任务，确认后 `forget` 并停止完全落在其中的文件夹缓存任务；不向服务器列目录。文件页文件夹菜单与多选工具栏／右键共用（`clearSelectedCache`）。
- 本机缓存页的缓存任务与已缓存的文件显示封面并可点击封面或文件名预览（`user/cache.tsx` 的 `useCoverStates` 按当前页经 `/thumbnail/status` 查询封面状态，普通与私密分开、每次 ≤200；`useOpenCached` 只打开点击的文件（私密记录须当前会话已解锁，`allowed` 按 `usePrivateAccess().grant` 判断），`playlistFiles: [file]`，不带播放列表）；只缓存了封面的记录（`kind: "thumb"`）不提供预览。
- 本机缓存任务页区分设备关闭、缓存服务暂时不可用、任务恢复失败和读取完成后的空列表。暂时故障可原页重试，恢复完成后才显示空态。
- 「已缓存的文件」按页码、筛选、排序与私密可见范围识别当前结果。同一范围刷新失败保留已有行与选择，提示重试并暂时关闭按筛选范围批量清除。切换范围后只展示新结果，锁定立即隐藏旧私密行与相关清除确认。
- 「已缓存的文件」的继续缓存：Worker 的 `allItems`／`privateItems` 列表项带内容版本 `etag` 与 `type`，页面用它们组成 `CacheFile` 交给 `enqueueMany`（`CachedFileList` 的 `resume`），不另开 Worker 消息。
- 文件页的本机缓存筛选（`files.tsx` 的 `CacheFilter`／`FileFilters` 的 `cache`、`user/files.tsx` 的 `cacheFilter`）只在浏览器里按 `useCacheQueue().cached` 索引（`cacheFileId` → `complete`）过滤已读完的目录，不新增接口、不逐个查询 Worker；分享页不传 `onCacheChange` 就不显示。
- 本机缓存（`sw/cache-worker.ts`、`cache-store.ts`、`user/cache.tsx`，设计见 `docs/client-cache-design.md`）：缓存完全由用户在自己的设备上设置（开关、容量、是否缓存私密文件、本地文件夹），没有管理员策略：旧的 `/api/admin/v1/client-cache`、`client_cache.policy` 与私密缓存保留天数已移除，`ClientCache.policy()` 固定返回全部允许，私密副本只在用户关闭本机私密缓存时清除，不要再加回服务端开关；手动缓存优先于自动缓存——`evict` 先按 LRU 淘汰自动缓存，只有全部自动缓存移除后仍超出才动手动缓存；`startManual` 在同层其他手动缓存加本文件超过上限时抛 `CacheFatal`，浏览器配额不足时 `reserveQuota` 只移除自动缓存，仍不够也抛 `CacheFatal`。Worker 回复的 `fatal` 标记经 `isFatalCacheError` 传给页面：致命错误直接失败，其余由 `CacheTasksProvider` 按 `RETRY_DELAYS` 自动重试续传（有新进度时清零计数）。私密缓存任务（`ClientCache._tasks`）只在服务端内存中，服务重启后旧编号返回 410 `cache_task_gone`（`CacheTaskGone`），Worker 以 `gone` 标记回复，页面 `renewGroup` 在已解锁时用当前授权重新登记同一组路径（5 秒内只登记一次、每个文件最多 3 次，不计入失败重试），锁定时提示解锁后重试；不要把它改回普通 403 或可重试错误。手动缓存的回源请求全局共用 `manualSlot`（`min(MANUAL_MAX=8, /upload-config 的 cache_concurrency)` 路；旧服务器没有该字段时按 `backgroundLimit(read_concurrency)` 自算，与服务端 `work.background_limit` 一致）：`stepManual` 每步排的段数按正在缓存的文件数平分（`parallel × 2 / 文件数`），否则先开始的文件排满空位、其他文件干等；`manualSlot` 另按文件公平分配（`slotUsers`、`fairShare`：每个文件最多 ceil(总路数 / 正在用或等通道的文件数) 路，文件离开时唤醒等待者；网络慢时一段要下好几分钟，所以有文件不足份额而通道已满时，`rebalance` 从超出份额的文件收回最近取得的一路（`slotHolders`，以 `SlotYield` 中断，已写入的块保留，不算失败），否则先开始的文件一轮排满就能占住全部通道；排队等空位时每 15 秒经 `alive` 续期并给页面发进度，否则页面 120 秒无进度就报「本机缓存没有响应」；释放时唤醒全部等待者各自重查。缓存诊断：Worker 在 `Manual.segments` 记录每个进行中分段的阶段（queued／waiting／busy／receiving／encrypting／writing）、HTTP 状态、已收到与已写入字节和时间，`tessera-cache:diagnose` 返回，页面任务行菜单「查看缓存诊断」（`CacheDiagnosisDialog`，界面组件在 `user/diagnosis.tsx`，与离线下载共用）每秒刷新；只含字节数与时间，不含地址或内容。浏览器限制单个 Service Worker 事件约 5 分钟、超时直接终止 Worker（内存中的任务与任务组全部丢失），所以 `stepManual` 只等一轮（`roundManual`，存在 `Manual.round`）最多 `STEP_LIMIT`（60 秒）就回复当前进度，下一次 step 接着等同一轮，失败原因经 `endedRounds` 交给下一次 step；不要把整轮下载绑在一条消息上。Worker 端手动任务的租期（`renewManual`，120 秒）只由页面的 start／step 续期，记在 `Manual.stepped`；分段看门狗与排队等通道的 `alive` 只给页面发进度，不得续期，否则页面刷新或关闭后遗留的任务会无限占着同一文件，新页面一直显示「其他页面正在缓存」。`startManual` 先接管同页面同编号的旧任务，再经 `dropOrphanManuals` 停掉发起页面已不存在（`clients.get(owner)` 为空）或超过 `ORPHAN_AFTER`（90 秒）没有推进的任务，已提交的块保留。Worker 里找不到任务组（被重启或更新）时 `getBackground` 抛 `CacheTaskGone`，页面照常重新登记。`/cache/check` 核对（`reconcile`）只在 Worker 启动后、距上次超过 `RECONCILE_INTERVAL`（10 分钟）或文件改动的 nudge 时触发，不要在每次重取会话时触发。进度只在写满 1 MiB 时更新，所以 `fetchSegmentOnce` 的看门狗每 15 秒续期（`renewManual` + 给页面发进度），只有超过 `SEGMENT_STALL`（180 秒）既无响应也无新数据才中断这一段并按暂时故障重试；不要改回只在写入块时续期，否则慢速网络会被判为「本机缓存没有响应」。进度经 `manualProgress` 带 `pending`（各段已收到、未凑满 1 MiB 块的字节），收到数据时最多每 `PROGRESS_INTERVAL`（250 ms）通知一次；页面只把 pending 加进任务进度，文件缓存状态仍按已写入的块；块大小 `BLOCK`（1 MiB）是加密与存储单位，不要为了进度改小。默认上限普通 10 GB／私密 2 GB，选项 `SIZE_CHOICES` 到 500 GB；设置页经 `sizeChoices` 只列出不超过浏览器配额的选项，Worker 的 `currentSettings` 与页面统一用 `effectiveMiB` 把容量截断到配额（已保存的超额旧值标注并按配额生效）；缓存文件夹句柄（`directoryRoot`）：拿到过可用目录后一直沿用，权限每 60 秒在后台复核、读取不等待；复核时读设置、`queryPermission` 或打开子文件夹超过 `STORAGE_STALL` 时沿用旧句柄并 5 秒后再查，只有从未成功时才按暂不可用（回源）——几个手动缓存同时写文件夹时这些调用会排队好几秒，若按不可用处理，已完整缓存在文件夹里的文件会全部回源，服务器名额被缓存占满时连已缓存的文件也打不开（回归 `tests/test_client_cache.cjs`「已可用的缓存文件夹在复核卡住时继续使用」）；`preferredStore` 先看 `directoryRoot`。本地缓存目录（桌面 Chrome／Edge，`directoryAvailable` 按 `showDirectoryPicker` 特性检测，不按浏览器名称）：用户选择的 `FileSystemDirectoryHandle` 存 IndexedDB meta 的 `directory`，数据块写在其中 `tessera-cache/<命名空间>/<层>/<条目编号>/<块序号>`（内容是加密块，文件名不可逆），条目元数据仍在 IndexedDB，`EntryRecord.store === "dir"` 表示块在目录中；`getBlock`／`putBlock`／`deleteEntries` 按 store 分流，`preferredStore` 决定新条目位置（配置了目录但未授权时为 null：自动缓存直接回源、手动缓存报需重新授权），目录条目在未授权时回源而不删除。Worker 只能 `queryPermission`，重新授权必须在页面点击中调用 `requestPermission`（设置页、本机缓存页提示与每次登录一次的 toast）。目录已授权时容量不按浏览器配额截断（`cacheQuota` 返回 null）。更换文件夹或「改回浏览器存储」经 `tessera-cache:directory-off` 删除目录条目与文件，`tessera-cache:directory` 让 Worker 重读配置并 `sweepDirectory` 清理残留。预览预读（`startPreviewPrefetch` → Worker 的 `startPrefetch`／`runPrefetch`，见 `docs/client-cache-design.md` §9）：预览音视频期间从播放位置往后多段并行补齐自动缓存，复用手动缓存的 `fetchSegment` 与 `manualSlot` 并发上限，关闭预览（`prefetch-stop`）、60 秒未续期或缓存设置变化时立即中止；条目必须由播放器的第一次读取建立，预读不自己登记，不要绕过自动缓存的视频开关与单文件一半容量上限。回归 `node --test tests/test_client_cache_worker.cjs`（测试替身里的 `evict` 要与 `cache-store.ts` 排序一致，`state.store` 模拟目录状态）。
- 自动转手动缓存：`enqueueMany` 入队即停止并移除对应自动记录，保留进度；`mergeCacheJobs` 按「层:ETag」抑制旧自动快照，同一内容版本只展示接管后的手动任务。Worker 的 `startManual` 也移除自动记录，已标记手动的条目不另起自动预读，补全与暂停由手动队列负责；已提交的块不清空、不重复下载。回归 `tests/test_cache_jobs.cjs`、`tests/test_client_cache_worker.cjs`。
- 本机缓存读取：已有条目的尾部 Range（`bytes=-N`）经 `resolveRange` 按已知大小解析，不能绕过完整缓存直接回源。`produce` 在请求范围内使用固定读取窗口（图片最多四块，其余最多两块在途），取消或撤权后停止，不能把播放器跳转变成整文件读入内存；`createBlockReader` 在单个响应内复用本地条目目录，不跨响应保留句柄。预读块损坏在消费该块时从未交付位置回源，取消读取不能误删正常缓存。回归 `tests/test_client_cache.cjs`、`tests/test_client_cache_worker.cjs`。
- 完整条目读取经 `currentPreferences` 检查设备开关，按条目的存储位置检查目录授权。`currentSettings` 估算配额的结果用于补写和管理容量，不能阻塞完整缓存命中。
- 私密上下文经 `/private/cache/session` 独立验证会话和私密授权。首次读取时可同时传 `etags` 取得当前版本的条目基密钥，旧版服务端仍走 `/private/cache/keys`。私密图片预览从本机索引筛出列表内的完整缓存版本，按 `PRIVATE_CACHE_KEY_BATCH`（500）分批准备密钥，共用 Worker 按授权复用的密钥与取钥批次。
- 本机缓存「预览时自动缓存」：`DeviceSettings.auto`（默认 true，旧设置缺项按开启处理，Worker 里只认 `auto === false`）关闭时不新建自动缓存条目（封面照常）、已有的自动缓存照常命中但不再补块（`build` 的 cap 设为已缓存字节）、不做预览预读；统计 `stats()` 给普通与私密层各自的 `manual`／`auto` 字节与条数；`clear("auto")` 删除当前账号两层的全部非手动条目（含封面，私密副本只删密文、不需要解锁）；`removeItems` 按传入的范围（含私密层）清除筛选结果。`stats().stores` 按数据块位置（浏览器存储／本地文件夹，含其他账号的条目）统计，`clear("browser")` 只删 `store !== "dir"` 的条目，给改用本地文件夹后清理浏览器里留下的旧缓存用。回归 `tests/test_client_cache_worker.cjs` 末尾的用例。
- 手动检查本机缓存（设置 → 缓存设置 →「检查本机缓存」，`local-cache.tsx` 的 `StaleCacheCheck`）：Worker 的 `checkCache` 只检查不删除——普通层解密条目信息后按 `/cache/check` 核对，私密层只在私密授权有效时按 `/private/cache/keys` 核对（锁定时返回 `privateSkipped`），解不开的条目算作 `broken`；结果按大小排序、最多返回 500 项，并在 Worker 内存 `lastCheck` 记下全部可清理的编号。`cleanStale` 只接受上次检查结果里的编号（`all` 为全部），停止相关自动／手动任务后删除，并 `sweepDirectory` 清理本地缓存文件夹里没有记录的残留文件。不改变定期自动核对（`reconcile`）。
- 持久存储：`cache-client.requestPersistentStorage()`。`startLocalCache` 对已开启缓存的设备在启动时申请一次（缓存默认开启时用户可能从未切换开关），`saveSettings` 开启时也申请；设置页「浏览器占用」在未持久时提供「申请持久保存」。
- 网页分段上传的续传记录 `tgdrive:resume:*` 存为 `{id, at}`（旧版只存上传 ID，读到时补上当前时间），超过 7 天（与服务端清理未完成上传一致）在 `uploads.tsx` 加载时清除。≤64 MB 的单次上传（`uploadSingle`）同样对网络中断与 5xx 自动重试 4 次。
- 浏览器存储卡住时不挂起（Chrome 已下载更新、等待重启时，`navigator.storage.estimate()`、IndexedDB 与文件夹访问都可能一直不回应）：`cache-store.ts` 的 `within(work, STORAGE_STALL=3s, fallback)` 给存储调用设期限，`openDb` 超时拒绝、不缓存失败的打开、迟到的连接直接关闭；`directoryPermission` 超时按 `prompt`、`directoryRoot` 打开 `tessera-cache` 子文件夹超时按 null（目录暂不可用：条目保留、读取回源、不写新块）；Worker 的 `storageEstimate()` 超时按配额未知（容量只按设置），页面 `cache-client.storageEstimate` 同样处理。页面向 Worker 的 `ask` 超时带 `stalled` 标记（`isCacheStalled`），`cacheStats` 改用 `CACHE_STALLED_MESSAGE`。`CacheTasksProvider` 识别设置读取超时与其它读取失败，保留上次读到的开关并在 15 秒后重试；已确认设备关闭时才显示「已关闭」。新增浏览器存储调用时同样包上 `within`。回归 `tests/test_client_cache.cjs` 末尾三条。
- 媒体元数据副本（`docs/client-cache-design.md` §10）：手动缓存的本人音视频附带媒体信息、已保存的歌词与字幕、内置歌词的加密副本。页面 `media-cache.ts`（`mediaAssetsWithCache` 代替文件页播放器的 `api.mediaAssets`，`rememberMediaCopy` 在手动缓存完成后调用）生成 JSON，Worker 的 `tessera-cache:media-read`／`media-write` 保存为附属条目（键为内容条目键 + `MEDIA_SUFFIX`）。`deleteEntries` 级联删除附属条目，新增删除路径不必单独处理；新增遍历条目的列表、索引或统计时用 `isAttachment` 跳过副本（测试替身的 `deleteEntries`、`putEntry` 要与 `cache-store.ts` 一致）。有副本时先显示副本、后台核对，变化时以 `source: "local-cache"` 广播 `MEDIA_ASSETS_EVENT`；其他来源的该事件让文件下次先问服务器。回归 `tests/test_client_cache_worker.cjs` 末尾三项、`tests/test_media_cache.cjs`。
- 私密密钥复用：Worker 重启后第一次读取若地址已带授权，会直接向服务端取密钥、同时向页面恢复授权期限；`material()` 在这次请求结束时若期限已恢复，就把取到的密钥留给后续读取（条件同 `reusablePrivate`），避免第二次读取再请求一次。回归：`tests/test_client_cache_worker.cjs`「Worker 重启后向页面恢复有效授权，后续读取复用密钥」。

## 桌面端传输和浏览（外壳 v44）

LocalStore 监听存储线程异常退出，60 秒内最多尝试三次重建。已绑定的账号须重新核对登录代数、桶和命名空间，禁止在身份不符时写入密钥。重建不恢复私密授权，换号、退出和迁移时中止进行中的恢复。正常关闭不触发重建。

## 桌面诊断与整理（外壳 v45）

本机存储页提供手动同步入口。与自动同步同一空间共享正在进行的工作，任一组失败保留其余文件夹检查结果并向界面返回失败数量。该功能只检查既有保留规则，不监控用户磁盘目录。

桌面端的始终保留状态显示实心主题色圆勾，本机可用显示圆勾。保存中继续显示进度环，状态仍由文件引擎判定。

### 智能索引与本机副本

- `/cache/index-files` 使用普通账号会话及 CSRF，经元数据专用线程按对象键取至多 200 项，指定路径时用于复核。严禁混入私密区和系统文件。桌面文件引擎只给专用线程派生密钥，`indexInput` 只读完整副本或自动网格图，不触发补块。模型和索引分开管理，数据库只保存在当前账号目录。回归见 `desktop/test/smart-index.test.mjs`、`tests/test_client_cache.py`。

- 智能索引列表仅为已返回的普通文件结果生成本机预览，离线时只查本机封面或已授权的本机副本。临时小图按路径和索引修订号区分，限 256 张，离开页面或授权重置时释放。

- 普通空间 /cache/index-files 的 journal 游标与浏览器缓存、私密对账游标相互独立。只读当前登录桶的普通路径变更，每页最多 200 条，游标未知或保留窗口已过返回 reset。旧的 since 与路径核验继续支持。

- 普通空间清单按每批 64 个媒体前缀查询同名歌词和字幕。每个前缀独立限定当前桶和目录，按键取前 32 个候选再校验语言，不合并同名音视频的扩展名规则。回归见 tests/test_client_cache.py。
