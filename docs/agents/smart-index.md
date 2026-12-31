# 桌面端智能索引

完整方案与实施记录见 `docs/smart-index-design.md`（§13–§17，端到端验证与其中的修复见 §17.5）。这里只写改动时必须遵守的约束。

## 模块

- `desktop/src/indexing/catalog.ts`：加密目录（node:sqlite，`PRAGMA user_version=2`）。`files`（路径 HMAC → 加密记录、内容编号、聚合状态、`pending`）、`contents`、`results`（内容 × 分析器）、`grams`（二元组倒排表）、`vectors`（int8 向量）。
- `worker.ts`：工作线程。`full` 全量核对（间隔按文件数 30 分钟–6 小时，或上次中断时继续）、`changed` 登记待核对路径并由 `reconcile()` 处理（设计 §17.6）、`delta` 增量处理（服务器 `since` 清单 + `pending` 文件批量探测）、检索（按调用方 `ui`／`assistant` 分开计序号和快照）。
- `controller.ts`（主进程）：会话与授权、清单请求、`localChanged()` 合并本机副本变化、助手工具、播放采样 `capture`。
- `runtime.ts`：后台队列（解析、OCR、语音、视频采样、图像编码）与交互通道（检索的文字编码）。`inference.ts` 是 ONNX 子进程（请求带编号，每个模型各自常驻、闲置释放），`models.ts` 管理权重与 `verified.json`，四套模型是 `CLIP`、`MEANING`、`OCR`、`SPEECH`。
- `ocr.ts`（PP-OCR 的检测后处理、裁正与解码）、`speech.ts`（断句、声学特征、解码与时间戳）：只有数组运算，模型由调用方传入，可以直接用 Node 测试（设计 §19、§20）。`media.ts`：用随附的 FFmpeg 读本机副本（内置字幕、解码声音），新增需要 FFmpeg 的分析用 `runMedia`；写回多份输出时传 `outputs`（FFmpeg 不等回应就退出，不等齐会丢结果）。
- `desktop/indexing/reader.js`、`documents.js`、`legacy.js`、`plain.js`、`shared.js`：沙箱解析器。确定性的解析失败回报 `{unsupported:true}`，只有超时和进程退出算失败。
- 服务器：`client_cache.py` 的 `index_files`（`/api/user/v1/cache/index-files`，路径分页、路径核验、旧版 `since` 增量及按桶 `journal` 变更记录；`_index_kind` 细分 pdf／epub／snapshot／spreadsheet／presentation）。
- 界面：`web/src/desktop/smart-index.tsx`（设置、检索页、`usePlaybackCapture`），播放采样经 `video.tsx` 的 `setPlaybackSampler`／`attachPlaybackSampler` 与播放窗口的 `video:sample`。

- 使用入口：文件页的 `indexActions`（`files.tsx`）经 `shell.tsx` 的 `searchIndex`／`createBase` 带着文件夹或图片进入，离开页面后清掉。
- 知识库：`knowledge.ts`（定义校验、正文还原、关键词展开、片段打分、分页读取，纯函数）、`catalog.ts` 的 `passages`／`document`／`baseFiles`／`baseCounts`、`worker.ts` 的 `knowledge*` 操作、`controller.ts` 的 `knowledge()`（助手授权）与 `download()`；界面 `web/src/desktop/knowledge.tsx`、`styles/38-knowledge.css`。

## 约束

- 知识库不保存正文，只有定义（`settings` 的 `knowledge` 键）。`clear()` 保留它，账号密钥变化时才用 `clear(true)` 删除。
- 索引默认不下载原件，只有 `fetches()` 为真（文件属于 `origin="fetch"` 的知识库且 `downloadable()`）时才让 `input` 带上下载标记。下载只进内存，不写临时文件。
- 知识库的保存由工作区页面自己说明并确认，主进程不再弹框；助手没有新建、修改知识库的工具，不要添加。助手查询必须经 `controller.knowledge()` 核对授权，不要让助手直接调用 `knowledgeSearch`。
- `ask` 的确认按「对话＋知识库」记在内存，`revoke()` 统一清空。
- 助手不可用时，「问助手」显示服务器返回的 `config.reason`（未启用、未对账号开放、没有可用模型），不要写死成某一种原因；管理员另有「去配置」。不可用期间窗口重新获得焦点会重读助手配置（`shell.tsx`），配好后不用重启。
- 索引结果的原文预览 `IndexPeek`（`index-page.tsx`）只在页面宽 880px 以上出现，经 `TaskTable` 的 `peek` 属性接管单击行；上下文读取与显示共用 `index-context.tsx` 的 `useIndexContext`／`ContextBlocks`。筛选行平时只有「筛选」和已选条件；索引状态按钮 `.ix-status` 在搜索行，样式选择器同时覆盖 `.ix-filters` 与 `.ix-search-hero`。知识库的「问助手」只把问题填进助手输入框并选用这个知识库，不自动发送。
- 含义向量的段序号对应 `chunks(document(…))`：改动 `chunks`、`blocks`、`mergePages` 或 `document` 的顺序时提升 `MEANING_SCHEME`，否则向量会指到别的段落。新增会改变文字结果的写入路径要经过 `dropArtifacts`。含义只用于知识库，不要改成对全部索引文件计算。
- Word 标题与自动编号的规则与服务端 `doctext_worker.py` 的 `Word` 一致，两边一起改。Word、PDF、PPT、EPUB 的提取方式变化时提升 `LAYOUT`，只重读这几类。解析结果里标题行前的 `#` 只用来分段：`withSections()` 去掉它并记下 `level`，搜索结果在 `hit()` 里去掉，不要显示给用户。PDF 的版面还原是 `documents.js` 的纯函数 `pdfText()`，默认沿用文件里的顺序，只有同一行被打散的页面才由 `placed()` 按位置重排（设计 §44），不要改成全部重排；解析器判定空格的间距由 `build-index.mjs` 打补丁，升级 `pdfjs-dist` 后写法变了构建会报错，`reader.js` 只负责取文字块。章节路径与表头一样放在 `Chunk.lead` 里，只辅助排序。
- 查找精排（设计 §39）是可选的：`passages` 的 `judge` 返回 `undefined`（没装、超时、出错）时必须按原顺序返回，不能让查找失败。推理在 `runtime.run("rerank")`，不排后台队列。换模型或改 `refine()` 前后都要跑 `--rerank` 评测。
- 表格每行以行号开头、各列从 A 列起对齐、日期与百分比按样式显示，规则与服务端 `doctext_worker.py` 的 `Sheets` 一致，两边一起改。桌面端提取方式变化时提升 `catalog.ts` 的 `SHEETS`：只重读表格，不动其他文件。`withHeaders()` 给表头之后的行记下工作表名与列名，切分和续读时补在开头；`Chunk.lead` 是补上的长度，正文没有命中时不算结果，不要把它当成命中的原文。
- 整库查找用 `blend()` 合并关键词与含义：先看关键词第一段的覆盖率 `cover` 决定信哪一边（设计 §37），不要改回等权的名次融合；`fuse()` 只用于单个文件内的查找。没有含义模型时不经过它。
- 改动切分、排序、门槛或换含义模型前后，用 `desktop/eval/knowledge/run.mjs` 各跑一次再 `--compare`，把结果写进设计文档。资料与问题在 `corpus.mjs`、`cases.txt`，全部虚构；改资料要提升 `VERSION`。`holdout.txt`（`--holdout`）是留出的问题，只在改动定下来后跑一次作检验，不要看着它调参数。`--structure` 换成多章节、自动编号与表格的 Word 资料（`structure.mjs`）。它只衡量资料有没有找到，不衡量大模型的回答。
- PPT、Excel 的页号必须对应放映顺序和工作表顺序（`documents.js` 的 `ordered`），空页也要占位，否则引用会指错页。

- `Source.modified` 只用于排序和按时间筛选，不要放进 `revision()`；`record()` 在版本不变时只补写记录。`search()` 的 `sort`、`since` 变化要同时进 `coverage()` 的保存键。
- v60 工作区分页使用 PageRef，保留全量顺序和命中序号，仅按页重读摘要和核验。旧的无分页调用继续使用 RESULT_LIMIT。不要把分析结果的密文或整段原文保存在大快照中。
- 知识库的查找和相近文件先经 `baseScope()` 过滤，再解密正文。`RELATED`、`RELATED_GAP` 的依据见设计文档 §25，换含义模型要重测。
- 命令面板用 `quickSearch`（通道 `palette`），不要改用 `search`，否则会取消检索页的查询。界面在 `web/src/desktop/palette.tsx`，网页的 `CommandPalette` 只通过 `contentSearch` 属性接入。
- 全文使用 searchTerms，空格分词、双引号精确短语和减号排除共最多 8 项。查找、页内摘要与 places 共用 locations，来源筛选和排除条件也要覆盖。旧倒排已有同页汉字跨行字对，不更改 GRAM_SCHEME。
- 移到回收站的文件在 `parked` 表（`catalog.ts` 的 `removeFiles(…, park)`、`worker.ts` 的 `verifyParked`），以服务器的 `trashed` 查询为准，不按本机时间推断。判断内容能否清掉用 `referenced()`，不要只看 `files`。新增按范围或类型清理数据的路径时要同时处理 `parked`。空间检查用 `over()`。
- 从内存矩阵里去掉向量用 `bury()`（cid 置 -1），遍历矩阵时要跳过负数；不要为删除个别文件把 `matrix`、`meanings` 整体清空。`removeFiles` 默认只检查被删路径的内容，`sweep` 才扫描全表。
- 云端文件的提前读取（`readAhead`）得到的句柄必须被 `takeAhead` 取走或由 `dropAhead` 释放；`run` 结束与 `stop` 都会清空。
- 扫描途中插入的含义计算（`understand`）要还原 `mode`，算不出来时不能中断全量核对。
- 索引与知识库列表缺封面时由 `useIndexBackfill` 交给 `thumbnail-backfill.ts` 生成（只收屏幕附近的行），结果只更新对应的 `IndexIcon`，不发全局的 `FILE_UPDATED_EVENT`：这里的文件信息不完整，会覆盖其他列表里的字段。
- 检索页与知识库共用 `web/src/desktop/index-files.tsx` 的封面、高亮（`Highlight`）和右键菜单（`fileActions`），新增文件操作加在这里。索引里的文件只有路径、版本和大小，交给助手前用 `api.fileInfo` 取完整信息。

- 总开关按设备保存在 `GeneralConfig.smartIndex`，默认关闭。只能经 `smart-index:enable`（preload v52 的 `smartIndexEnable`）开关：开启前说明开销并确认（v54 起由设置页面的 `IndexSwitchDialog` 显示，确认后传 `confirmed`，主进程只接受设置窗口传来的；省略时弹系统对话框；`smart-index:request` 的 start、trial、install、removeModel、clear 同理，助手的确认不接受 `confirmed`），关闭时可勾选删除所有账号的索引和模型。`app:update-settings` 忽略页面传来的这一项。关闭时 `main.ts` 不调用 `createIndex`（没有控制器、工作线程、子进程和定时任务），`smart-index:request` 直接拒绝；网页用 `useSmartIndexEnabled()` 隐藏侧栏、命令面板、助手开关和播放采样。新增入口或后台任务也要受这个开关约束。

- 新增会改变普通文件的写接口时，要在 `changes.ts` 的 `indexChange()` 里登记（路径在请求体里的还要加进 `CHANGE_BODIES`），不经过网关的发送方用 `main.ts` 的 `indexed()` 包装，否则索引要等全量核对才知道。
- 歌词与字幕的来源见设计 §17.7。清单新增字段不要塞进 `assets`：旧桌面版只认 32 位编号，会把结果记成部分完成。提取内置字幕只读完整本机副本，明文不能写磁盘，`busy()` 为真时立即让路。
- 锁屏、睡眠用 `suspend()`／`wake()`，出错用内部的 `recover()`；两者都不停止模型下载，只有 `close()` 会。
- 交给模型的文字都经过 `knowledge.ts` 的 `mask()`：私钥（包括被片段切开的一半）、常见令牌和「密码：…」；「密码为空」「token: string」这类说明要原样保留。
- 读取原件一律经控制器的 `originals`（`originals.ts`，设计 §35）：先加密副本，再同步文件夹里的同一版本。不要直接调用 `store.indexInput`／`localCopy`，否则同步文件夹里的文件会被当成只在云端。同步文件夹的路径不能传给索引线程、页面或写进日志。回归：`desktop/test/synced-index.test.mjs`。
- 本机副本变化（`store:changed` 的 `entries` 与 `rules`）只能调用 `localChanged()`，不要触发全量核对：预览补块时这个通知每 500 ms 一次。引擎会把 500 ms 内的变化合并成级别最高的一种，所以只听 `entries` 会漏掉「保留文件夹 + 小文件随即下载完」。
- 视频采样经 `tessera-index://`：协议必须在 `main.ts` 顶层（就绪前）用 `registerSchemesAsPrivileged` 注册为 `stream`＋`corsEnabled`，响应带 `Access-Control-Allow-Origin`，解析器的 `<video>` 设 `crossOrigin`。少任何一步，画面都会被判为「不支持或过大」（自检「视频画面采样」会失败）。`registerSchemesAsPrivileged` 只能调用一次，新增特权协议要并到同一处。 协议处理器在解析分区里只注册一次，读模块级的 `playing`：解析窗口会随重新保存设置、开关和 5 分钟空闲而重建，重复 `protocol.handle` 会抛错并让之后全部解析失败（自检「解析窗口关闭后可重建」）。
- 文字统一按 NFKC＋小写规范化（`catalog.ts` 的 `normalize`）。改变倒排表的切分或规范化时提升 `GRAM_SCHEME`，启动时会从已保存结果重建，不要提升分析器版本来重做。
- 只有视频让索引暂停，听音乐不暂停（`main.ts` 的 `watching()`，设计 §28），不要改回 `nowPlaying()`。看本机已有的视频（`x-tessera-local` 为 `hit`／`synced`）也不暂停，由 `indexing/video-reads.ts` 按网关的 `onContent` 判断；新增不属于播放的视频读取要带 `cover_read` 或 `x-tessera-background`，否则会被当成正在看的视频。回归：`desktop/test/video-reads.test.mjs`。
- `controller.ts` 的 `pressure()` 返回非空时会启动 15 秒一次的条件检查，解除后自动 `refresh`；新增暂停条件放进 `blocked()`。
- 助手的确认框（`confirm(…, conversation)`）被拒绝后，同一对话 60 秒内直接回错误、不再弹窗；设置页的确认不传对话编号。
- 新增分析器：在 `ANALYZERS` 末尾追加（倒排表的文档号是 `cid*8 + 序号`，最多 8 个），给 `VERSIONS` 设版本，在 `scanAnalyzers`／`visibleAnalyzers` 里说明何时扫描、何时可见，并在 `worker.ts` 的 `analyze` 实现。提取逻辑变化时只提升对应分析器的版本，不要改 `user_version`。
- 结果写入只走 `Catalog.record()`：它在同一事务里更新结果、倒排表、向量和路径记录。没有数据的结果（等待、模型、失败）不会覆盖同版本已完成的结果。
- 检索命中只是候选：正文命中后必须解密逐字核对；返回前在线用清单核对版本，离线时只给完整本机副本。
- 每类派生数据一把子密钥，密文的附加数据绑定所在行（`Box`）。不要为每一项另外派生密钥（`hkdfSync`／`TierKeys` 构造开销会让写入慢几倍）。
- 设置变化不清空索引：`start` 调 `prune(next)` 撤下范围外的文件和已关闭分析的结果。设置页面的 `dropped()` 要与 `visibleAnalyzers` 一致，用来在保存前提示会清除哪些结果。只有「清除索引」和账号密钥变化才 `clear()`。
- 图片文字和语音的结果记着引擎（`Outcome.engine` → `results.input`）。装上模型后由 `worker.ts` 的 `upgraded()` 触发一次全量核对重做，期间旧结果可搜；卸载不重做。换模型时换 `ModelSet.folder` 即可，不用提升 `VERSIONS`；改识别逻辑仍要提升。
- 图片文字：装了模型用模型，macOS 没装时用系统识别；语音只有模型，不要加回 macOS Speech（设计 §20.1）。能不能识别用 `able()` 判断，不要写 `process.platform`。
- 一路音频分批送入推理进程（`Runtime.listen`），两批之间不能重启子进程（`speaking`）。
- OCR 只用原图（`indexInput(…, original=true)`），图像特征可以用网格图。
- 原件留在主进程：`controller.ts` 的 `input` 对非纯文本只返回 `{handle,size,head}`，处理请求用 `{handle}` 引用，`analyze` 结束时 `release`。不要把原件字节传回索引线程再发回主进程；新增需要原件的步骤（如 `ocrPages`）在主进程里串好再只交回结果。`Owned` 只用于发送方之后不再引用的新分配缓冲区，转移后原对象会被清空。
- macOS 小程序（`desktop/scripts/ocr-vision.swift`，`build-ocr.mjs` 编译到 `vendor/ocr/`）用 `JSONSerialization` 输出。打包时由 `after-pack.cjs` 单独签名。

## 中文搜图的相关性

- 门槛与两份固定向量在 `picture-match.ts`（设计 §22；找相似图片用 `likeness`，先扣掉共同部分再比较），只适用于当前的 CLIP 模型，换模型必须重新测量，不要凭感觉改数值。
- 结果的 `maybe` 表示把握不大。界面用 `split` 分开翻页，展开时带 `maybe:true`，不带 `split` 的旧界面仍要能翻到全部结果。

## 长文档与大文件（设计 §42）

- 本机文件不限大小、页数和字数，不要再加回截断；只有自动下载有上限：每个知识库的 `Base.limit`（MiB，用 `knowledge.ts` 的 `fetchLimit()` 读取，默认 `FETCH_DEFAULT` 64，最多 `FETCH_MAX` 1024，`originals.ts`），设计 §43。状态 `large` 只有旧外壳会产生。
- 超过 `catalog.ts` 的 `WHOLE`（500 页、200 万字、5 万段）时分卷：`Splitter` 切成卷，存进 `volumes` 表（每卷压缩、加密，带过滤表 `Sieve`），`results.data` 只存 `long`（各卷的页码范围、续读位置）。不超过的照旧整份存一行，两种都要能读：读取文字用 `volumes()`、`readyVolumes()`、`chunkAt()`，不要直接用 `stored().parts`；`document()` 会解密全部，只用于测试。
- 跨卷的序号是「卷号 × `SPAN` + 卷内序号」，用 `position(source, index)` 拆开，只有一卷时不拆。含义向量的 `seq`、知识库片段的 `index`、`read()` 的 `offset` 都是它。`SPAN` 不能调大：旧服务器只接受小于 1 亿的 `offset`。
- 每一卷存下开头所在的章节、表头（`Carry`），`arrange()` 用它单独还原一卷。改动 `withSections`、`withHeaders`、`withColumns` 时要保证分卷与整份的结果相同（测试里有逐字对比）。
- 查找先用过滤表排除，再由 `likely()` 核对原文里是否真有这个词。只靠过滤表不行：两字组合和两位数字几乎每一卷都有，会漏掉真正写着它的那一卷。
- 续读：PDF 从 `resume().read + 1` 页接着读；其他格式重新解析、跳过已存的卷，所以切分只能取决于内容，不能取决于批次大小和时间。改变提取方式后 `EDITION` 不同，会从头读。
- 识别扫描页时每 16 页追加一卷 `ocr`，不重写前面的；按页码范围并进正文的卷，只清掉那几卷的含义向量。
- `slow()` 的文件和待识别超过 `SLOW_PAGES` 页的扫描件先放进 `postponed`，其余文件和含义都做完后由 `catchUp()` 处理。试跑不推迟。

## 解析窗口

- `documents.js` 的 `documentBatches()` 与 `reader.js` 的 `pdf()` 都是逐批交回的生成器。第一次用 `process`／`document`，结果带 `next` 时用 `more` 接着取，不再需要时必须 `leave`。一次只有一份文档在读，打开下一份会放弃上一份。
- Word 正文、工作表和共享文字用 `sections()` 分段解析，不能整份 `read()`：几百 MB 的 XML 交给 DOMParser 会耗尽内存。`read()` 只用于小条目，上限 `ENTRY` 256 MiB。
- PDF 按范围读取（`PDFDataRangeTransport`），取过的内容留在解析线程里，超过 `REOPEN` 才重新打开；每次打开都要走一遍全部页面的目录，不能太勤。单页超过 `PAGE_TIME` 换新的解析线程，记进 `bad`，不影响其他页。
- 能不能自动下载只由 `worker.ts` 的 `fetches()` 判断：它读取当前的 `bases`，文件属于几个知识库时按最大的上限算，调整后正在进行的一轮也马上生效。`knowledgeSave` 只在自动下载的知识库调高上限时补做，走增量更新，不停下正在进行的分析，也不核对全部目录。估算对每一档上限各给一个结果（`steps`），页面切换上限时不重新统计。
- 下载只走 `downloadOriginal()`：断开时从断开处接着下，每次用 If-Range 核对版本；两次断开之间不到 8 MiB 才按失败退避。
- 超过 `WHOLE_LIMIT`（32 MiB）的文档和超过 `READ_LIMIT`（64 MiB）的图片由 `streamed()` 按块交给解析窗口；只在云端且允许下载时先取到主进程内存，再由 `parse`／`process` 同样按块提供。选哪一种由 `analyze` 的 `original()` 决定，正文与页面识别共用一份，不能各下载一次。超过 8 MiB 的纯文本由索引线程用 `slice` 分段取。
- `VideoSource` 带 `released` 时表示每一块都归它独占，换下后立即释放内存；`inMemory()` 的来源不能传，否则会把整份原件释放掉。
- 界面用 `limitText(base, list)` 显示自动下载上限，可选值来自 `knowledge` 的 `fetchLimits`；没有它的旧外壳全部知识库共用固定的 `downloadLimit`（再早的没有这一项，是 32 MB），不显示选择框。「等待本机内容」的说明随知识库的 `origin` 变化（`stateHint`）。
- 按块读取时 `reader.html` 的 `connect-src` 必须包含这个协议。读取中断回报 `unread`，按失败重试，不能记成 `unsupported`。
- Office 三类（`document`、`spreadsheet`、`presentation`）按内容识别，不看扩展名：复合文档走 `legacy.js`（`.doc`、`.xls`、`.ppt` 与 WPS 的 `.wps`、`.et`、`.dps`；Word 97、Excel 95、PowerPoint 97 及以后），RTF 走 `plain.js`，网页和 2003 XML 走 `documents.js` 的 `markup()`，OpenDocument 走 `openDocument()`。输出要与新版格式一致（标题写成 `#`、自动编号、行号、日期、放映顺序），共用部分在 `shared.js`。新增模块要加进 `build-index.mjs` 的复制清单。服务器会把 `.rtf` 归到文本、`.wps` 归到其他、`.xls` 归到文档，桌面端读取清单时由 `catalog.ts` 的 `officeKind()` 按扩展名统一细分，旧服务器也适用。能读的 Office 格式变多时提升 `catalog.ts` 的 `FORMATS`，只重试以前读不了的这三类。iWork 与 MHTML 不支持。服务端助手的 `read_document` 仍只读新版格式。回归：`desktop/test/office-formats.test.mjs`（`support/office/` 是 LibreOffice 与 xlwt 生成的真实文件）。
- 读不了的固定原因在 `REASONS` 里，会写进诊断日志的汇总。解析器支持的范围扩大时把 `catalog.ts` 的 `PARSER` 加一：只重试以前读不了（`unsupported`）和没读完（`partial`，用 `more` 标记，重读成功前保留已有文字）的文档，其余结果不动。
- EPUB 没有文字的章节（封面、插图页）不算没读完，整本都没有文字才是 `unsupported`。章节先按 XML 解析，失败再按网页解析，还读不出来的记进 `bad`；幻灯片同样。

## 诊断日志

- 步骤与原因经 `log.ts` 的 `IndexLog` 写进主进程诊断日志（设计 §21）：索引线程用 `rpc.notify("log", …)`，主进程侧用构造时传入的 `log`。新增分析步骤、模型或子进程时要记录失败、超时和意外退出。
- 不得记录文件名、路径、文件夹名、知识库名称、查询和识别出的文字。错误一律经 `cause()`；新的固定错误说明要加进 `KNOWN` 才会原样出现，含变量的说明不要加。`clean()` 只能挡住带斜杠或过长的文字，不能代替这条规则。
- 正常文件不逐个记录，用 `Round` 累加，每轮一条汇总。
- 导出诊断信息里的状态来自 `IndexController.snapshot()`，不能为它创建索引数据库。

## 回归

- `desktop/test/index-log.test.mjs`：错误归类、字段过滤、每轮汇总、暂停与中断的原因、模型下载记录，并确认日志不含文件名、正文和查询。

- `desktop/test/smart-index.test.mjs`：加密隔离、改名复用、OOXML 命名空间、NFKC 检索、视频 Range 与 CORS 头、移除模型清理临时文件、分析器逐项记录（OCR 检索、改选项补做、字幕与画面并存）、退避重试、播放采样、2 万项分页与增量不重扫、增量处理、中断续做与检索通道，应用内改名／移动／删除／编辑的即时更新，`indexChange` 映射，模型断线续传。
- `desktop/test/knowledge.test.mjs`：知识库定义、正文还原与分页、片段检索、自动加入范围、按需下载、版本核对、按意思查找与合并排序，章节与表头。
- `desktop/test/long-documents.test.mjs`：分卷与整份保存的结果逐字一致、续读、扫描页追加、含义只补需要的卷、大文本编码、分段解析 XML、ZIP64、升级。
- `desktop/test/rerank.test.mjs`：Unigram 分词、精排的合并规则、判断不了时保持原顺序。
- `desktop/test/recognize.test.mjs`：图片文字与语音的处理过程、FFmpeg 解码、换引擎规则。真实模型的两项默认跳过：先 `node scripts/fetch-models.mjs <目录>`，再用 `TESSERA_MODELS=<目录>/tools TESSERA_SPEECH_SAMPLE=<目录>/sample.wav` 运行。改动识别逻辑后必须跑一次；`desktop.yml` 在 macOS 和 Windows 上都会用真实模型运行，失败时不出安装包。
- `desktop/test/ocr-real.test.mjs`：macOS 小程序。
- `tests/test_client_cache.py`：清单接口（范围、版本、`since`、Office 细分）。
- 桌面自检：ONNX 运行时、沙箱 PDF 提取、按页渲染、不支持的图片、视频画面采样（需要 FFmpeg，没有时跳过）。

## 界面约束

- 设置页按「总开关 → 分析范围 → 内容识别 → 资源限制 → 中文搜图 → 本机索引数据」分段。范围列表使用带图标的路径行，类型使用一组复选框，分析按钮固定在底部并显示不可执行原因。
- 检索页只有一个主搜索框。目录、类型、标签、状态和智能文件夹是搜索框下面的一行小号筛选，选中后显示取值，可以一次清除。右侧显示完成数量或异常，展开后可按状态筛选。
- 检索页用 `TaskPagination` 分页：`search` 带 `offset` 与 `limit`（最多 200），只核对这一页，已失效的不用后面的补上，否则页码会错位；不带 `limit` 的旧界面和助手仍凑满 30 项。翻页沿用快照，过期时按同样条件重查当前页。知识库的 `knowledgeFiles` 每次最多 100 个，界面按页拼接。
- 检索页后台更新（`search` 的 `background`）必须重新查询，不带旧快照，否则新文件不出现、改过的文件会消失。行、选中与批量操作按文件路径认，不能用结果的 `ref`（每次查询都是新的随机编号，只供封面与授权）。`TaskTable` 的 `onHold` 在有选中项或右键菜单（含系统原生菜单，`useFileMenu` 的 `open`）打开时为真，这时和打开详情一样先不换列表，结束后再查。`useIndex` 的 `epoch` 只在换账号、锁定、离开页面和清除索引时递增，不能随轮询间隔变化。
- 窄窗口下主搜索框独占一行，筛选内容单列，结果表隐藏低优先级列。深色主题和 `prefers-reduced-motion` 需要保持同样的边界、焦点环和状态颜色。

- 文件信息里的索引状态（外壳 v58）：`indexInfo` 的字符串参数只读本机范围、状态和各项步骤，文件夹返回各状态数量；`indexInclude` 把文件夹加入分析范围，与保存知识库共用 `widened`／`widen`，在排除目录里时报错。界面在 `web/src/desktop/index-info.tsx`，状态名称与说明也在这里，不要在别处另写一份。
- 外壳 v53 的 localCover 只接收工作区检索快照和已经返回的候选编号，提取前后重新检查权限范围和版本。复用本机文件引擎及沙箱，图片缩放、PDF 首页与视频单帧只返回最多 128px 的小图，视频最多读取 16 个本机块。macOS 的 HEIC 回退调用系统图像解码，不做 OCR。关闭页面释放临时小图，不回源、不写封面。
- 资源统计：索引的请求用自己的 `createUpstream(…, "index")`，模型下载用 `netFetch` 的 `category: "model"`，不要共用传输的 upstream（会被算成上传／下载到本机）；识别进程名是 `resource-usage.ts` 的 `RECOGNIZER`，解析窗口的类型是 `indexReader`。FFmpeg 与 `tessera-ocr` 是普通子进程，不在 `getAppMetrics` 里，运行时间短，不计入内存。「释放空闲内存」经 `Runtime.release()` 关掉空闲的识别进程与解析窗口，有任务时不动。回归：`desktop/test/resource-usage.test.mjs`、`traffic.test.mjs`。
- `knowledgeFiles` 接受 `state` 筛选并返回 `etag`（beta.60 起）。旧外壳没有这两项：界面自己再筛一遍，没有 `etag` 时不显示本机状态列与本机操作。
- 主进程的确认框是 `desktop/src/windows/confirm.ts` 的 `ConfirmWindow`（页面 `connect/confirm.html`，文案由 `confirm-preload.cts` 写成纯文本）：页面不开放任何接口，只认 `isTrusted` 的点击和按键，弹出 400 ms 内的「允许」不算；会话失效时经 `AbortSignal` 关闭并按拒绝处理。`controller.confirm()` 排队，一次只显示一个。助手的确认不要改到工作区页面里显示。回归：自检「确认框只接受真实点击」。

### 已有索引与授权回归

- 兼容升级见设计 §29。不要提升 user_version 来切换附件标识。assets 的 input 必须是账号隔离的摘要，不能写原始列表。分离媒体副本时按新内容键重新封装，不能直接复制密文。验证旧库、WAL、删最后一个来源、共用原件的不同字幕及播放采样，见 smart-index.test.mjs。
- 主动 resume 核对完整目录，refresh 按周期选择。run 统一尊重已保存的暂停。知识库估算 includeKeep 返回整目录大小 keepBytes，和下载分析的 bytes 分开。助手的 knowledgeFiles 使用独立参数 assistant 触发联网核验，界面仍可浏览本机列表。回归见 knowledge.test.mjs。

### 变更同步与分批处理（设计 §30）

- v53 的服务端库与 v2 的本机库独立。首次读取通过 since 探测 journal，旧端继续使用原协议。游标与 dirty、知识库和分析范围一起提交。只有服务端确认无合并、无跳过的整目录移动才跟随，文件夹使用原编号，范围变化必须撤销助手授权。已暂停、试跑、休眠和总开关关闭时不得自动恢复分析。
- 知识库列表的有序行号只留在内存中，按路径和状态变化失效。正文、含义、识别进度改变时要更新 revision。外壳 v59 的 smart-index:updated 不传路径，只通知页面重新读取，不能代替清除授权的 smart-index:reset。
- 删库或缩小范围时在同一事务清理未被引用的语义向量。目录跟随先登记新位置，完成核对再清理。异步推理提交前校验仍为同一组知识库，不能复活已撤销的数据。
- 失败步骤按 retry 时间取到期路径。永久无法读取、立刻需要授权和次数耗尽的情况不自动重试。PDF 的已完成页号与文字一起加密保存，检查点在当前版本核验后提交，不能只以最后一页推断前面每页都已识别。
- 回归覆盖 tests/test_client_cache.py、desktop/test/knowledge.test.mjs、desktop/test/smart-index.test.mjs 和 tests/test_assistant_knowledge.cjs。大库验证要覆盖超过 65,536 个向量的最后一批。

### 片段与覆盖（设计 §31）

- 向量与文本段落顺序保持一致。命中行、时间和识别框可在排序后校准，不能改变向量序号。按独立内容先去重再分配候选。库内 IDF 不受其他目录文件数量影响。
- 只按有可读文字的结果统计正文，空白、画面和仅名称不能充当问答依据。写入和撤销要同步使 readable 失效。
- 选段由页面绑定本次运行，worker 的 focused 只接受授权范围内、版本与加密记录一致的段落，返回本机重新读取的文字。indexContext 属于本机界面，只能经专用的知识库工具向模型回传资料。


### 搜索与诊断（设计 §32）

- 设置的 status 请求通过 dependencies 取得目录定义，无需为每次进度刷新遍历全库。remainingSeconds 用同目录清单总数和本次运行速度推算，含义阶段独立采样。估算与诊断不修改数据库格式。
- canCheck 为真时可主动用 indexInfo 的路径和版本对象核对一次云端清单。versionedRedo 为真时 redo 接受至多 100 份带库编号的文件，按当前库范围和 ETag 复核，跳过变更项，整批一次入队。旧版单路径参数仍可用。回归见 desktop/test/knowledge.test.mjs。

- 设计 §33 的运行诊断通过 v61 外壳的 metrics 按需取样，只返回聚合数字和固定字段。knowledgeOutcome 仅接收工作区的核验布尔值。保留每类最近 128 次成功耗时，取消不算失败。锁定、切换账号、清除索引后重置。新旧桌面都使用本机 user_version 2，last-full 和 dirty-since 为可缺省的加密设置。

- 高频词按行号与分析器位图匹配，知识库先按内容与路径加分再读取前 120 份独立文档。界面只能复用 60 秒内同修订、同条件的排序，失效项仍需过滤。除了当前分页快照，最多保留前一次查询的 10 万项排序引用，不保留旧快照权限。语义矩阵超过 65,536 行时可保留前 30 个 2,048 行的批次，其余按批加载。改写、删库清理和释放向量后不得重新使用旧批次。
- 增量目录按页处理，旧引用在全部新位置核对完后才分批撤下。停止时先接回在途路径，未完成队列保留到下一次启动。手动暂停不能被自动恢复覆盖。连续三次原件网络下载失败后，后续读取逐步降速，成功后恢复。

- 状态栏的进度由 `status-bar.tsx` 的 `useIndexActivity` 单独读取 `status`（运行时 1.5 秒、空闲 10 秒，失败逐步退避），不要提到 `shell.tsx`，否则每次进度都会重绘工作区。文案在 `index-activity.ts`（纯函数，回归 `tests/test_index_activity.cjs`）。索引线程在一轮开始时也发 `updated`；`status` 的 `work`（当前阶段的 done／total）和 `built`（完整核对过）旧外壳没有，缺少时只写阶段名称。
- 智能索引、知识库加载和比对使用 LoadingState，运行阶段和可操作的异常仍留在页面原处。检索页的模式切换、主搜索框和知识库详情的搜索框使用标准控件高度，不单独改写；焦点样式、筛选控件和底部分页跟随桌面公共控件。
