# 账号、分享与私密空间

- 私密对账和清单属于网页会话只读接口，授权由 `ClientCache._private_account` 在元数据线程查询前后校验，按当前桶限制私密前缀，排除私密回收站。不得根据客户端提供的桶号或设备号选择范围。普通后台核对不延长解锁时间。

- 桌面网关只用在线登录或恢复会话的响应绑定传输。换号、退出和更换服务器时关闭旧队列及其监听器，旧操作不能借用新 Cookie。用户名、同名路径或相同版本都不能证明传输归属。

给 AI 代理的模块细则（由根目录 AGENTS.md 索引）。公开分享与转存、公开链接令牌、访客注册、账号资料、私密空间。

- 文件列表的分享图标和信息弹框只表达已有的链接状态。过期时优先标明已过期，仍可进入分享设置，不改变链接、密码或访问授权。
- 桌面本机上传、下载任务和存储列表通过 `usePrivateUnlocked` 在锁定时立即遮蔽私密任务明细或隐藏私密文件。异步读取返回后不能重新展示已锁定内容。
- 桌面主窗口通过 `PrivateSpaceView.renderLocked` 提供居中的锁定状态和解锁入口，并传 `autoUnlock={false}` 不在进入时自动弹出解锁框（网页端默认仍自动弹出），验证与出错重试仍由 `PrivateUnlockDialog` 处理。
- 桌面登录表单通过 rememberHint 注入公共设备提醒，不改变登录期限。桌面设置窗口分别承载 `AccountSettings` 和 `KeysView`，注入 `layout="settings"`，复用网页的资料、认证及密钥操作逻辑。桌面账号页使用设置窗口的小号按钮，窄窗不套用手机触控高度，Telegram 和附件说明按 settings 布局精简。设置窗和主窗共用登录会话，各自读取其会话与私密授权状态；账号资料变更只广播刷新信号。私密访问策略变更、改密码及删除通行密钥经同源信号通知其他窗口重新读取授权。

- Electron 桌面登录通过宿主参数复用网页登录表单和认证接口，按服务器记住邮箱。已有连接另开本机窗口编辑，探测使用隔离网络会话。修改服务器地址前核对待同步、本机传输和打开的文件，并在保存新地址前清除旧登录会话。只改代理不要求重新登录。

- 扫码投递（`file_drop.py`、schema v48）：`/api/user/v1/file-drops` 使用 Cookie 会话与写请求的 CSRF，仅能管理当前账号的链接。创建接收 `ttl_seconds`（默认 604800，`null` 为长期）及 `kinds`（`KIND_GROUPS` 的多个选项，空数组为全部）。公开 `GET/PUT /api/public/v1/file-drops` 使用 `Authorization: Bearer`，页面地址用 `/drop#<令牌>`。GET 返回到期时间和文件类型，PUT 流式接收文件，请求头 `X-Upload-Name` 为百分号编码的 UTF-8 文件名，`X-Upload-Id` 为近期重试的幂等编号，`Content-Length` 为声明大小。链接绑定账号及普通目录标记，旧路径同名重建不能继承链接。令牌加密保存，轮换系统口令时重新封装。系统锁定暂停投递，重启和解锁后仍可使用有效链接。相关响应使用 `no-store` 和 `no-referrer`，审计只记录允许的字段。
- 文件夹也能公开：分享信息（令牌、有效期、密码、下载次数）保存在文件夹的**目录标记行**（以 `/` 结尾的对象）上，没有标记的隐式文件夹在分享时补一个。访客只读：`/s/<令牌>` 浏览（`?path=` 为相对路径），`/api/public/v1/folders/<令牌>/list` 列目录，`/p/<令牌>/<相对路径>` 读取文件；相对路径必须经 `ObjectService._public_relative` 校验，不得越出被分享的目录。重写目录标记（新建同名文件夹、移入回收站）时必须保留这些列，不能用新行覆盖。
- 仅直链的文件夹（schema v50，`objects.public_browse`，默认 1）：`public_browse=0` 时 `list_public_folder` 与 `save_public`（整体和按路径）返回 404，`/api/public/v1/objects/<令牌>` 只返回 `browse: false`、空名称且不含分享者，`_share_card` 只给通用标题；`/p/<令牌>/<相对路径>`、`preview-assets`、`asset` 照常可用。选项经 `browse` 传入（网页 `/api/user/v1/public` 与 `/api/v1/public` 共用 `apply_share`，在公开之前校验只能用于文件夹），列表 JSON 仅在为 false 时带 `public_browse: false`。关闭分享、移动时撤销分享都把它复位为 1；覆盖写入和重写目录标记保留原值。前端用 `files.tsx` 的 `sharePageAvailable`（已公开、未过期、不是仅直链的文件夹）决定是否给出「复制分享链接」「打开分享页」，新增这类入口时用它而不是只看 `shareHasExpired`；桌面文件列表的 `withShare` 要连同 `public_browse` 一起复制，否则分享窗口切换后不刷新。「我的分享」的状态列对仅直链的文件夹显示「仅直链」。回归：`tests/test_public_folders.py` 的 `test_direct_only_folder_hides_listing_but_keeps_direct_links`。
- 桌面目录从 `public_folders` 读取已有分享。未分享的目录用 `folderShareItem` 提供占位信息，提交路径保留末尾的 `/`。分享结果只更新目录的 `share`，不能将目录标记替换成普通文件。
- 文件和目录复用 `ShareDialog`，可从文件页和公开分享列表打开。摘要显示密码要求和有效期，目录提示新增文件会出现在分享页。过期时隐藏复制与打开入口，优先展开有效期设置，延期保留原分享令牌。
- 公开分享列表在窄屏把位置、大小、下载次数、时间及访问标记收进名称列，行尾保留快捷操作与更多菜单，无需横向滚动。
- 访客文件与歌单由 `usePublicShare` 统一管理加载、密码要求和错误。临时故障可原页重试，切换或卸载取消旧请求；两类访问凭证分别按分享令牌保存在当前标签页。
- 访客文件夹一次请求读取当前目录，服务端每批重新校验分享状态和口令授权。流中途失败时不可把部分内容当作完整结果，失效或无权访问时移除旧内容。子目录的复制链接只带相对路径，不带访问凭证。
- 链接预览（Open Graph）：返回 `/s/<令牌>`、`/m/<令牌>` 的 index.html 前，`TgDriveASGI._share_card` 在页面查询线程里读取分享名、分享者昵称、首曲或文件自己的封面（`poster` > `grid` > `thumb`，地址沿用 `/p/…?thumbnail=` 与歌单 `items/<编号>/content?thumbnail=`），`static.apply_share_card` 改写 `<title>`、description、og/twitter 标签；不含存放路径。设了访问密码只给「受密码保护的分享／歌单」，过期或失效只给通用标题且 og:url 保持首页（不反射无效令牌），系统未解锁或读取出错时保留站点默认卡片。回归：`tests/test_stars_playlists.py` 的 `test_share_pages_carry_link_preview_metadata`。
- 保存他人分享（`ObjectService.save_public`，网页入口 `/api/user/v1/shares/<令牌>/status|save`）：新对象直接引用来源 Blob（增加 refcount、计入保存者配额），不得复制来源的公开分享列；整个保存在一个事务内完成，相对路径必须经 `_public_relative` 校验；分享者本人保存返回 400，密码分享由路由层用 `share_access` 校验。
- 公开链接令牌存放在 `objects.public_token`：覆盖写入在 `_commit_blob` 中继承，移动随行保留；禁用账号或锁定系统时 `/p/` 不可访问。新增改写对象行的代码路径时需要保持这一语义。
- 删除账号时在同一事务清理最近离线下载位置。创建账号取得编号后也清理该编号遗留的偏好，避免复用编号时继承旧账号的普通或私密目录。
- 访客注册（`registration.py`／`mailer.py`，schema v27）：默认关闭，配置入口 `/admin/settings?tab=registration`，公共网页接口 `/api/auth/v1/registration`、`/registration/code`、`/register`。邮箱验证码与邀请码可单独或同时开放，同时开放时任选其一；邀请码单次核销与账号创建必须同事务。SMTP 密码和邀请码用 `registration-secret` 子密钥加密，改系统口令时在 `keystore.rotate` 一起重加密；验证码仅在内存中保留 HMAC 摘要。邀请链接用 `/register#invite=…`，前端只读固定邀请码，禁止把邀请码、验证码、SMTP 密码写入审计。邮件发送强制 TLS；测试必须替身发送，不得连接真实 SMTP。
- 账号资料（schema v19）：`users.username` 是登录邮箱，新账号经 `accounts.normalize_email` 校验并转小写，旧的非邮箱用户名保留并以 `needs_email` 标记，前端登录后强制设置邮箱；昵称在 `users.nickname`，头像在 `user_avatars`（随账号级联删除，进入备份）。改邮箱走 `AccountService.change_email`（确认密码 + `SessionManager.rename_user`），不要直接 UPDATE username。界面显示名统一用 `api.displayName`；公开分享页只通过 `AccountService.sharer` 展示昵称和头像，没有昵称时不显示，绝不能暴露邮箱。头像地址用 `api.avatarUrl` / `api.adminAvatarUrl`。后续邮箱验证码应接在 `change_email` 与新建账号流程上。
- 私密空间由 `private.py` 管理短期授权，使用账号当前登录密码或账号通行密钥，授权绑定会话、账号和密码版本，网页入口为 `/api/user/v1/private/`。闲置时间按用户保存在 `private_spaces.idle_seconds`，未设置默认 1800 秒，可选 300／900／1800／3600／5400／7200 秒（`IDLE_OPTIONS`，与前端 `PRIVATE_IDLE_MINUTES` 一致；v29 把旧的 60 秒改为 300 秒，v31 同步扩展数据库 CHECK 约束）；设置通过普通会话与 CSRF 调整自己的时间，不允许客户端指定其他用户。保存会撤销本账号旧私密授权与待验证解锁；当前会话已有有效授权时重新签发，未解锁时不签发。不存在管理员统一策略。同一普通会话共享一个授权，`/status` 可以恢复有效授权，空闲时不续期，助手执行中按 §30 保持解锁；前端 `user/private-session.ts` 的 Provider 挂在应用外壳，切页、刷新和新标签页不主动撤销授权，离开私密页面仍关闭私密预览；私密上传可从任何页面的上传弹窗发起，锁定时由应用外壳（`user.tsx` 监听 `tessera:private-locked`）统一取消。解锁表单 `PrivateUnlockForm` 与弹窗 `PrivateUnlockDialog` 在 `user/private-unlock.tsx`（位置选择器 `folders.tsx` 也用它，放在 `private-access.tsx` 会形成循环导入）；所有需要解锁的地方（私密空间页、移入移出、离线下载保存到私密目录、位置选择器、本机缓存、文件助手）都弹出 `PrivateUnlockDialog`，不要在页面或其他弹窗里直接内嵌 `PrivateUnlockForm`；解锁成功时调用方的界面常会立刻卸载弹窗，回调可能来不及触发，调用方要在授权出现时自行收起解锁状态；`FolderPicker` 的 `allowPrivate` 在未解锁时点「私密空间」弹出解锁，只能在 PrivateSessionProvider 内使用。手动锁定撤销该登录会话的全部私密授权与待验证解锁；退出、改密、禁用、系统锁定及重启使授权失效。凭据在设置中统一管理，接口为 `/api/auth/v1/passkeys`；未登录验签绑定固定来源和短期 HttpOnly Cookie，已登录敏感操作要求 CSRF 及登录密码确认。`Scope.private_access` 默认关闭，普通网页、管理文件、访问密钥和 S3 不得绕过 `.tgdrive/private/` 与 `.tgdrive/private-trash/` 的保护；内部账号删除和过期回收站维护可以显式授权。新增私密读取需禁用持久缓存（唯一例外：`GET /private/thumbnail` 成功时按版本长期私有缓存，地址不带 access，授权取 `session_grants[会话]`），异步写入提交前及文件流逐块重新校验授权，移入必须递归取消公开链接。

- 资源抓取脚本的私密授权由 `private_keys.py` 对接 `/api/v1/private/`：只有所属用户自己存储桶的根目录 rw 密钥可以发起，另需当前脚本安装的随机标识与密码或通行密钥验证；内部短期会话按「访问密钥 + 脚本安装」隔离，不签发 Cookie、不返回网页 token/CSRF，与主站登录会话独立。复用 PrivateSpace 的闲置设置和撤销规则，status 不续期，私密交互续期；实际流式写入及提交重验密钥和授权。密码仅在 Tessera 来源的独立解锁页输入，普通访问密钥与 S3 路径仍拒绝私密空间。详见 [grabber.md](grabber.md)。

- 公开文件、文件夹、歌单的元数据资源按源分享校验密码、有效期、账号和当前引用，隐藏路径不公开。私密资源异步读取后再次复核授权。 详见 [文件级元数据](../media-metadata.md)。

## 桌面诊断与整理（外壳 v45）

回收站 original 过滤只允许对应空间的合法文件路径，叠加在原账号、私密范围约束之上。统计缓存键包含该路径。仍使用既有还原接口和冲突自动改名规则，不在回收站元数据中推断删除原因。


普通空间的 /move-checked、/copy-checked 只接受当前登录会话及 CSRF，从会话推导桶，所有来源和目标均由 normalize_user_path 校验。新接口不加入私密空间白名单。

启用锁屏锁定时，主进程撤销私密传输访问，工作区通过共享授权组件发起服务器锁定，设置及图片窗口立即隐藏私密内容。锁定期间拒绝定位或继续系统私密下载，私密任务通知不包含名称与路径。已另存文件不在清理范围。

- 文件外链首次开启目录分享时保留现有密码和期限，只有明确确认后才移除密码或恢复过期分享。选择目录时默认勾选「仅提供直链」（提交 `browse: false`）；所选目录已是可浏览的分享时提示原分享页将不再列出文件。已设置的外链目录仍可浏览时，设置页显示「改为仅直链」。主进程的核验不要求仅直链，旧设置照常可用。上传和复制外链前按当前账号核验目录、令牌、密码及期限。

- 登录设备（schema v51 的 `sessions.device`）：`Session` 带 `created_at`、`device`（`authn.describe_device` 从 User-Agent 归纳为「客户端 · 系统」，原文与 IP 不保存）和 `listed`（Telegram 机器人、资源抓取脚本的代用会话为 False，不出现在列表里）。设备描述在 `TgDriveASGI._login` 里写入：`__call__` 把 User-Agent 放进 `_REQUEST_AGENT`（ContextVar），所有交互登录（密码、通行密钥、管理员）都经 `_login`。最近活动只在内存里记（`SessionManager._seen`，不为每个请求写库）。列表 `GET /api/user/v1/sessions` 合并内存会话与数据库里还没被再次使用的持久会话，编号是令牌 SHA-256 的前 16 位（`authn.session_id`）；`POST /sessions/<编号>/revoke`（不能是当前会话，用退出登录）与 `/sessions/revoke-others` 经 `SessionManager.revoke_id`（内部仍走 `revoke`，同时清内存与 `sessions` 表），并撤销私密空间的会话授权。审计动作 `session.revoke`、`session.revoke_others`。界面是 `user/account.tsx` 的 `LoginDevices`（网页与桌面设置共用）：每行显示登录时间、最近活动和到期时间，默认只列前 5 台（当前设备在最前），其余可展开。回归：`tests/test_remember_login.py` 的 `test_login_devices_can_be_listed_and_signed_out`。

- 私密解锁等待和登录设备读取使用行内 LoadingState。私密锁定时用原消息编号撤销反馈，包括处于悬停或键盘焦点中的提示。公开分享和账号表单使用共享输入、按钮和消息令牌。
