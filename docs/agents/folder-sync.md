# 文件夹同步

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。设计见 [folder-sync-design.md](../folder-sync-design.md)。桌面端功能（`GeneralConfig.folderSync`，preload v65），默认关闭，在设置里启用，不再标为实验功能。设计的三个阶段都已实现，两台真实电脑的长期试用与 Windows 实机操作待做。

- 正确性只依赖两点：基线在操作得到确认后才写；所有写入都带版本条件或先核对本机文件。不要加「操作日志」来恢复，重启后重新对比即可。
- `desktop/src/sync/`（不依赖 Electron）：`plan.ts` 三方对比（纯函数，改动规则先改这里和设计 §2 的表）、`engine.ts` 一轮的流程、`disk.ts` 对本机目录的全部写入、`cloud.ts` 协议、`state.ts` 基线与云端视图、`scanner.ts`、`ignore.ts`、`names.ts`、`pairs.ts` 数量与位置限制。
- 路径是相对根目录的 NFC 形式，文件夹以 `/` 结尾；同名的文件与文件夹是两个键。打开本机文件用 `LocalEntry.real`。
- 根目录标记记录同步编号、根目录的文件编号（ino）和使用它的进程（pid）。不要记设备号：重启或重新接上磁盘后会变。编号相同但 ino 变了（从备份恢复、复制回来）时清空基线重新合并，不推断删除。标记属于另一个还在运行的同步时不接管，那边已退出时可以重新添加。根目录自身是符号链接时必须暂停，不能读写链接目标。
- 同一个本机文件夹只能属于一个账号。`SyncHost.foreign()` 读取同级账号目录的 `pairs.json` 找出重叠的文件夹，`preview`、`add` 默认拒绝，带 `takeover` 时由 `takeOver()` 去掉原账号的记录与标记。同一时间只有当前账号的同步线程在运行，才可以这样修改别的账号的文件，不要改成多个账号同时同步。
- 云端同时存在同名文件与文件夹时，两项都列为名称问题并暂停该路径，不能把 `Stale` 当作普通重试。本机刚把文件换成同名文件夹（或反过来）不算，见 `swapped` 与 `Disk.vanished`。
- 错误分三种：`Pause` 停下整个目录，`Blocked` 只跳过这个文件并退避重试，`Stale` 表示两边又有变化、下一轮重新对比。不要把读取失败当成「文件不存在」。同一个文件连续三次 `Stale`、两边却都没变时，`engine.repeated` 把它转成 `Blocked`，否则界面会一直显示「等待文件停止变化」。
- 下载文件内容一律带 `Range`、`If-Range` 和 `Accept-Encoding: identity`，从头下载也一样：反向代理压缩文本时会改写或去掉 ETag（设计 §17）。
- 冲突处理先另存本机那份，再替换原文件；顺序反过来时，中断后会被当成删除。文件自己不算自己的冲突副本。
- 新增会写本机或云端的步骤时，前后都调用 `step()`，逐步强制中断的测试才能覆盖到。
- `host.ts` 的 `SyncHost` 管理一个账号的全部文件夹：列表存 `accounts/<账号>/sync/pairs.json`，每个文件夹一个 `<编号>.sqlite`。它在工作线程里运行（`worker.ts`，主进程一侧是 `client.ts`），上传下载、废纸篓经主进程；测试直接使用 `SyncHost`。触发同步的有：本机监听（`watcher.ts`）、云端变化通知（`listen`，`GET /sync/events`）与定时查询（`engine.poll`，没有变化就不扫描；通知连着时 5 分钟一次，断开时 45 秒一次）、`Outcome.next`、6 小时一次全量核对，以及联网、唤醒和应用内的文件操作（`wake`）。
- 改名与移动（`engine.ts` 的 `moved`）：从「一删一增」里按大小、修改时间与指纹认出，两边都只换位置，不算删除，不触发大量删除确认。新旧位置必须一起等稳定（`settling` 的 `moved`），一轮里所有判断共用同一个 `now`，不要逐个取当前时间：旧位置先到时间会被单独当成删除。认不准或移动失败（`unmovable`）时退回一删一增。
- 事件流由服务器 `FolderSync.events` 提供，只说明有变化、不含路径；每次唤醒重新核对登录。`app.py` 的 `Server.handle_exit` 在收到退出信号时先结束它们，否则服务停不下来。桌面端用单独的连接池（`coverReads`）。
- 手动传输优先：主进程的 `syncLimits()` 把剩余限速和 `yielding` 发给工作线程，`yieldTurn` 让同步只留一路。等待条件必须包含「还有剩余的事情」，否则会一直等。
- 内存：`client.ts` 用 `resourceLimits` 缩小临时区，10 万个文件时进程占用约 160 MB（不限制时约 320 MB）。不要去掉。
- 冲突对比：`engine.compare` 只返回 1 MB 以内的文本，逐行差异在 `web/src/desktop/line-diff.ts`（测试 `tests/test_line_diff.cjs`）。
- 托盘菜单在 `sync/tray.ts`（纯函数，测试 `desktop/test/sync-tray.test.mjs`），`main.ts` 的 `syncTrayMenu` 注入操作。需要处理的文件夹（冲突、出错、待确认删除，见 `trouble()`）各占第一层一行，点击 `open(id)` 回到主窗口；其余合并成「文件夹同步（N 个已同步）」一个子菜单，里面是打开各文件夹、立即检查、暂停同步与查看。只展开一层，不要再嵌套（三层菜单悬停时容易收起）。只在 `syncMenuKey` 变化时重建，不要加进度数字。破坏性操作只跳到主窗口。
- 同步测试的临时目录在全部测试结束后才删：Windows 不能删除打开着的数据库，清理报错会跳过后面的 `t.after`，进程不退出。
- 监听事件只表示「可能有变化」，不要根据事件内容直接操作文件。
- 用户的操作（处理冲突、预览）与同步共用引擎内的队列；处理冲突会先打断当前这轮传输，之后接着传。大量删除的确认要带回 `Held.token`，列表变了就不生效。
- `ipc.ts`：本机路径只能来自系统选择窗口，页面只拿到一次性凭据，不要新增接受路径字符串的接口。日志只记数量与类别，不记文件名和路径。
- 主进程（`main.ts`）：登录后由 `applySync()` 启动，退出登录、切换服务器、关闭开关时 `stopSync()`；同一账号重新启动前必须等旧线程放开数据库（`syncClosing`）。
- 界面在 `web/src/desktop/sync-page.tsx`（列表卡片 `PairCard`、详情概况的 `SyncEnd`／`Direction`，添加向导的确认页复用这两个；状态钩子在 `sync.tsx`，样式 `39-sync.css`），设置开关是 `SyncSettings`。最近活动的筛选与搜索经 `toolsHost` 传送到页签那一行。文件列表的标记经 `SyncedFolders` 上下文注入。首次预览可展开忽略和无法同步清单，最近活动用共用的 `TaskTable`（`batch` 为空时不显示勾选列，`columns.place` 单独给出时显示所在位置），可打开本机废纸篓或云端回收站。详情里的封面与大小来自云端记录：`useSyncFiles` 按路径批量查 `/thumbnail/status`（同一路径有新的活动才重查），缺封面的交给 `useThumbnailBackfill` 生成。
- 服务器：`src/tgdrive/folder_sync.py` 的 `/api/user/v1/sync/list`、`/sync/changes`、`/sync/trash`。变更记录复用 `index_changes`；schema v54 起也记录文件夹标记，智能索引的接口会过滤掉。写入条件：`PUT /files` 的 `If-Match`／`If-None-Match: *`／`X-Keep-Version: always`，秒传与分段完成的 `if_match`／`if_absent`／`keep_version`。
- 测试：`desktop/test/sync-host.test.mjs`（监听、轮询、暂停、移除、确认删除、冲突、工作线程）、`desktop/test/sync.test.mjs`（对比表、误删保护、随机双机、逐步 SIGKILL；`SYNC_SEEDS=1,2,3` 指定随机种子）、`desktop/test/sync-server.test.mjs`（对接真实服务器，没有 `.venv-net` 时跳过；其中「连续使用」随机操作并反复强制结束服务器，默认 5 秒，`SYNC_SOAK=<秒数>`、`SYNC_SOAK_SEED=<种子>` 跑久一些或重现）、`tests/test_folder_sync.py`。模拟云端 `test/support/sync-cloud.mjs` 的规则要与服务器一致。改动引擎后用至少 1,000 个种子跑一次随机测试。
- 预览经 `synced-files.ts` 直接读取同步文件夹里的原件（设计 §16），同样由 `SyncHost.locate` 核对版本；对不上时返回 `null`，交给引擎处理，不要报错。回归：`desktop/test/synced-files.test.mjs`。
- 智能索引经 `SyncHost.locate` 读取同步文件夹里的原件：只返回基线确认过、之后没有动过的文件，只读。改基线的写入时机或 `Stamp` 的含义时要同时看 `desktop/src/indexing/originals.ts` 与 `desktop/test/synced-index.test.mjs`。
- 同步下载先用本机存储里同一版本的完整副本（`engine.ts` 的 `fromLocal`），「始终保留」、下载到文件夹和用本机应用打开先用同步文件夹的原件（`SyncedFiles.copy`），设计 §18。副本必须过指纹核对才能放进同步文件夹；新增读取原文件的途径也要先看这两处，不要直接下载。回归：`desktop/test/local-reuse.test.mjs`，随机双机测试也会混入残缺和损坏的副本。
- 文件助手的 `sync_status`、`sync_control`（`src/tgdrive/assistant/desktop_tools.py`）只读状态、立即检查、暂停与继续，不能处理冲突或确认删除。改动 `SyncPair`、`SyncDetail` 的字段时一起更新，回归见 `tests/test_assistant_desktop_tools.py`。
