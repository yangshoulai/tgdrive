"""助手可见的公共使用知识；与用户文档站同步维护，不读取管理员文档或部署信息。"""

from __future__ import annotations

import re
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..settings import normalize_origin


HELP = {
    "overview": ("入门", "/docs/quickstart", "Tessera 是加密文件空间，支持上传、文件夹、预览、公开分享、私密空间、离线下载、HTTP API 与 S3。"
                 "账号资料、登录密码和通行密钥在头像菜单的「设置」管理，程序凭据在「设置 → 访问密钥」管理。"),
    "passkeys": ("通行密钥", "/docs/account#passkeys", "从头像菜单进入「设置」，点击「添加通行密钥」，为设备命名，输入当前登录密码，"
                "点击「验证并添加」，按设备提示完成指纹、面容或 PIN 验证。最多 10 项，可重命名、移除；敏感操作需在本站确认密码。"
                "之后可在登录页用「通行密钥登录」，也可快捷解锁私密空间。需要支持的浏览器、设备锁屏和 HTTPS；本地开发可用 localhost。"
                "普通 HTTP 内网地址不支持，更换域名需重新绑定。密码只在本站表单输入，不要发给助手。"),
    "files": ("文件与私密空间", "/docs/files", "上传可用按钮或拖放；目录连续展示全部文件夹和文件，项目筛选与图片、视频、音频等类型可组合。"
              "常用文件夹可固定到侧栏「常用文件夹」（文件夹菜单「固定到侧栏」或拖到该区域），可拖动排序；文件可在菜单里「收藏」（快捷键 *），集中在侧栏「收藏夹」查看。文件菜单支持移动、重命名、分享与删除；删除进入回收站，30 天后清除。ZIP、7z、RAR、TAR（含 .tar.gz/.tar.bz2/.tar.xz）压缩包可在文件菜单「解压」在线解压，支持同名处理，可选解压后把压缩包移到回收站。7z 和 RAR 分卷在同一目录选齐所有卷，再点多选栏的「解压」，解出后保留全部分卷。7z 从 .7z.001 开始，RAR 从 .part1.rar 或旧式 .rar 开始。加密的 ZIP、7z 和 RAR 在对话框填写「压缩包密码」。文本、Markdown 与代码文件可在预览头部点「编辑」直接修改，⌘/Ctrl+S 按原编码覆盖保存，文件在别处被改过时提示冲突。封面由网页和桌面版生成（服务器不生成封面）：上传时用本地文件生成；离线下载、Telegram 机器人、访问密钥接口与 S3 写入的文件，在第一次浏览到时由当前页面补上。图片按原图缩放，音频使用文件内嵌的封面，视频优先用内嵌封面、没有时截取画面并避开空白片头（其他类型不生成），浏览器无法解码的格式（如部分 MKV、HEIC）不会有封面；新建离线任务时指定了封面就以指定的为准。文件菜单「设置封面／更新封面」依次提供内置封面（音视频）、本地图片、网络图片、截图生成（图片与视频）与在线查找（音视频）；助手生成封面时在当前页面进行，音视频用内嵌封面、视频没有时截取画面；「编辑信息」可一次修改文件名、信息、歌词、字幕与封面；在线获取的歌词／字幕保存为独立隐藏资源并计入配额，原文件不变，播放只读取已登记资源，同目录文件仅可手动导入（详见 /docs/files 的「歌词与字幕」）；用户要求补封面、歌词或字幕时调用 propose_media_assets（内置数据不准确时设 force_online），已有数据默认保留、由用户在卡片上选择是否覆盖；明确补图时调用 ui_generate_thumbnails，曾失败的文件也会重试；要求强制更新、重置已有封面或按当前规则重新获取时加 force=true，已有封面也会重新生成并覆盖，只有真实图片才算已有封面。列表小图、网格图与预览大图都计入已用空间（侧栏「已用空间」里单列为封面），空间已满时不生成新封面。私密空间用当前账号登录密码或账号通行密钥解锁，"
              "自动锁定时间在设置中选择 5、15、30、60、90、120 分钟。访问密钥和 S3 不能访问私密空间；"
              "管理员开放后，解锁私密空间即可让文件助手处理私密文件；涉及私密的对话保存在历史中，锁定后需解锁查看。详见 /docs/assistant#private。"),
    "library": ("媒体库与歌单", "/docs/files#playlists", "侧栏「媒体库」按音乐、相册、影视、书籍归类普通空间的文件，可用「收录规则」决定哪些文件夹展示。"
                "音乐页有「专辑」和「歌单」：歌单可以新建、改名、加歌、调整顺序、分享，只记录歌曲位置，不复制文件，歌曲移动或改名后仍在歌单里。"
                "助手可以查看媒体库、歌单和收藏，新建歌单、改名与增减歌曲（按访问模式确认）；删除歌单、调整顺序与分享在歌单页操作。"),
    "mcp": ("连接 AI 应用", "/docs/mcp", "Claude、Cursor 等支持 MCP 的应用可以只读访问普通文件，不能修改，也看不到私密空间。同一台电脑上在桌面版「设置 → 文件助手」打开「允许其他 AI 应用读取」，"
            "复制对应应用的配置，还能检索知识库；其他情况新建只读的访问密钥，地址是 网站地址/api/v1/mcp。claude.ai 网页版暂不支持。"),
    "desktop": ("桌面版", "/docs/desktop", "macOS 与 Windows 应用：文件列表显示仅云端／本机可用／始终保留，右键「保留在本机」完整保存文件或文件夹；"
                "右键「下载」保存到下载位置（文件夹保持目录结构），拖入窗口上传，任务在后台进行、退出重开后续传；右键「用本机应用打开」，保存修改后可上传为新版本；"
                "音乐播放器最小化后停靠为窗口底部的播放条，视频在独立窗口播放；Mac 上可用 Touch ID 解锁私密空间；⌘T 新建标签页、⌘W 关闭标签页、右键文件夹「在新标签页中打开」；右键「复制 Tessera 链接」生成 tessera:// 链接，在装有桌面版的电脑上点开即跳到对应位置，网页分享页可「在 Tessera 桌面版中打开」；复制网址后回到应用会提示「从剪贴板离线下载」；⌘, 打开设置；新版本在后台下载，重启或下次退出时自动安装。桌面版的文件助手另外能下载到这台电脑、管理本机存储与传输任务、在应用里播放音乐，上传本机文件时由用户在卡片里选择，或查看用户在「设置 → 文件助手」允许的本机文件夹（只有文件名，看不到内容）。"
                "断网时应用照常打开，可以浏览去过的文件夹、打开本机可用的文件，侧栏显示「离线」，连上后自动恢复；离线时的重命名、移动、移到回收站、新建文件夹记在「传输 → 待同步」，联网后按顺序提交，冲突时可重试或放弃。管理功能请在浏览器中使用。"),
    "knowledge": ("知识库与智能索引", "/docs/desktop#knowledge", "桌面版（macOS、Windows）的功能，网页版没有。智能索引在这台电脑上分析文件，之后可以按文档正文、图片里的文字、歌词字幕、录音里的话和图片画面查找；"
                  "在「设置 → 智能索引」点「启用智能索引」，选择文件夹后点「开始分析」，之后在侧栏「智能索引」查找，或按 ⌘K（Windows 为 Ctrl+K）。"
                  "图片文字识别、按意思查找、中文搜图和语音转文字各需要另外下载本机模型，在同一页安装。"
                  "知识库把几个普通文件夹组成一组资料，要先启用智能索引：侧栏「知识库」→「新建知识库」，选择文件夹、云端文件的处理方式（自动下载并分析、下载并保留在这台电脑、不下载）和助手的授权方式；"
                  "也可以在「全部文件」里右键文件夹选「用作知识库」。可读取 PDF、Word、Excel、PowerPoint、EPUB、文本与代码、图片文字和歌词字幕，旧版 DOC、XLS、PPT 需要另存为新格式。"
                  "提问时在文件助手输入框上方点「使用知识库」选用，回答会标出文件与页码，点开就是原文；「仅依据知识库」打开后只根据这些资料回答，不用附件、网页和其他文件工具。"
                  "没有选用知识库、只想让助手找本机内容时，打开输入框上方的「查询本机内容」。私密空间不参与。索引和知识库设置只保存在这台电脑，删除知识库不影响原文件。"),
    "sync": ("文件夹同步", "/docs/desktop#folder-sync", "桌面版（macOS、Windows）的功能，默认关闭：在「设置 → 文件夹同步」开启后侧栏出现「同步」，点「添加文件夹」依次选择本机文件夹和云端文件夹，"
             "核对要上传、下载的数量后开始；在另一台电脑上选同一个云端文件夹即可保持一致。每台电脑最多 5 个。"
             "「双向同步」让两边的新建、修改和删除互相跟随，「仅上传」只把本机的变化传到云端、不改动本机文件。"
             "两边都改过同一个文件时两份都保留，其中一份名称带「冲突」，在「需要处理」里选择；同步造成的删除进回收站，一次少了很多文件时会先询问。"
             "应用没有打开时不会同步，下次打开并联网后补上。同步不是备份，误删会跟着同步。临时文件、.git、node_modules 等默认不同步，可在「规则与方式」修改。"
             "只想在断网时打开文件、不需要出现在电脑文件夹里时，用右键「保留在本机」即可，不必同步。"),
    "cache": ("本机缓存", "/docs/account#local-cache", "看过的图片、音乐、视频片段和封面会加密缓存在当前浏览器，再次打开更快；只有登录本账号才能打开。"
              "在「设置 → 缓存设置」设置是否缓存、最多占用多少空间、是否自动缓存视频片段；文件菜单、右键或预览头部「缓存到本机」可完整缓存任意文件，勾选多个文件后选择栏也有「缓存到本机」；列表中手动缓存显示实心硬盘图标，自动缓存显示空心硬盘图标。"
              "私密文件需在这台设备开启私密缓存并在解锁时创建缓存任务；已经加入的任务在锁定后继续缓存，打开私密文件及其本机副本仍需解锁。右键菜单「清除本机缓存」删除单个文件的缓存，设置的「清理」可全部清理、清理普通缓存或清理私密缓存，也可重置所有设备的缓存；缓存不是备份，不占用账号空间。"
              "需要 HTTPS 与较新浏览器，无痕模式不可用；是否开启与容量由用户在各自设备上设置，管理员不做统一设置。"
              "助手可用 ui_cache_status 查询当前设备的缓存状态，用 ui_cache_files／ui_clear_cache 缓存或清除；审批模式显示卡片，完全访问下自动执行。"),
    "sharing": ("公开分享", "/docs/sharing", "文件或文件夹菜单选择「公开分享」，复制分享页链接；可设置有效期与访问密码。"
                "分享页为 /s/<令牌>，文件直链为 /p/<令牌>/<文件名>，直链支持 Range；文件夹分享包含子目录、访客只读。"
                "文件夹分享页可按当前目录名称与文件类型过滤，按名称、类型、大小、修改时间排序；手机和网格使用排序下拉框。全选针对筛选结果，「下载全部文件」不受筛选影响。"
                "侧栏「公开分享」管理已有链接。询问打开已有分享时调用 ui_open_share，给用户点击打开的卡片，不编造令牌。"
                "创建分享须用 propose_share 并由用户确认，密码只在确认卡片填写；停止分享后原链接失效。"),
    "api": ("对外 HTTP API", "/docs/api-basics", "脚本接口前缀 /api/v1，使用访问密钥，不使用网页 Cookie。"
            "认证为 Authorization: Bearer <AccessKeyId>:<SecretAccessKey>，也支持 HTTP Basic；不要把真实密钥发给助手。"
            "文件接口：GET /api/v1/list、GET /api/v1/folders、POST /api/v1/folders、GET/HEAD/PUT /api/v1/files?path=…、"
            "POST /api/v1/move、POST /api/v1/delete；分享接口见 /docs/api-sharing；"
            "离线下载：POST /api/v1/downloads/parse（批量用 /downloads/parse-batch）、POST /api/v1/downloads、GET /api/v1/downloads。"
            "密钥只访问所属用户、授权桶与路径的普通文件，分只读/读写，不能访问私密空间。"
            "完整文件接口见 /docs/api-files，授权说明见 /docs/api-permissions。"
            "网页 /api/user/v1 与 /api/admin/v1 使用 HttpOnly Cookie 与 CSRF，仅供本站网页使用，不用于外部脚本。"),
    "s3": ("S3 客户端", "/docs/s3", "可用 rclone、AWS CLI、boto3，使用「设置 → 访问密钥」创建的 AccessKeyId/SecretAccessKey。"
           "配置公开 S3 Endpoint、路径风格寻址、region=us-east-1；桶名称以账号页面实际显示为准，不猜测。"
           "支持对象上传、读取、Range、列表、复制、删除与分段上传等已文档化能力，不承诺完整 AWS S3 功能。私密空间不开放。"),
    "downloads": ("离线下载", "/docs/downloads", "在侧栏「下载任务」页点击「添加下载」提交直链或 curl/wget；按管理员开启的能力可解析 X 帖子；服务器不下载 M3U8 和 YouTube，这两种请在桌面版的「下载任务」里选择本机下载。"
                  "先解析，选择资源与保存目录，再创建任务，进度在下载任务页查看。桌面助手对网页相册、批量链接也优先在这台电脑上下载，完成后上传到 Tessera，支持的格式会补封面。"
                  "提交后默认不轮询。用户问进度时，本机任务用 local_fetch_status 查询，服务器任务用 list_downloads 或 get_download 查询（私密任务加 area=private）。"
                  "服务器下载可指定封面（本地图片或图片地址，助手用 propose_downloads 的 thumbnail／thumbnails 传图片地址）。"
                  "实际并发由资源配置决定，大文件流式处理，不经聊天正文传输。服务器任务在服务重启后自动继续，私密任务在锁定时照常下载。"
                  "本机任务随应用重开继续，保存到私密空间的任务需要解锁才能上传。"),
    "assistant": ("文件助手", "/docs/assistant", "助手可用 get_file_info 查看文件元信息（基础信息、已保存封面、尺寸，以及音视频实际可得的歌手、时长与已登记歌词／字幕元数据）。"
                  "list_folder／search_files 支持 has_cover=false 筛选无展示封面的文件，生成失败不算有封面；内嵌封面另行报告，未知或读取失败不能当成不存在。"
                  "也可以读取歌曲的歌词与视频已保存的字幕，或在线补全音视频的信息、封面、歌词与字幕：默认只补空缺的信息，生成确认卡片供挑选，不改动原文件。"
                  "用户要求删除时先查询完整范围，再调用 propose_trash，沿用当前审批或完全访问模式。"
                  "助手在服务端运行，网页提供聊天界面及浏览器操作桥接；HTTP 请求支持常用方法、请求头、查询参数和正文，审批模式下带认证或正文等请求先确认，完全访问下常规请求自动执行，DELETE 始终确认，响应中的同源凭据引用仅本轮有效；不携带浏览器登录状态。"
                  "HTTP 响应按统一工具结果预算分段，不使用 max_bytes 或独立响应上限；可用 next_offset 继续读取。inspect_page 查看通用网页的布局、标题、表格、链接和分页，不要求有图片，也不执行脚本。"
                  "多层网页可先用 collect_links 收集各页的相册链接，再用 collect_gallery(albums=…) 按同一规则分次抓取所有相册，下载默认按相册分子文件夹、按区间分批。长任务的进度写在计划的「进度记录」，较早结果可用 recall_result 按编号重新读取。"
                  "可以查询、整理普通文件、生成下载提议、打开已有分享与解答系统用法，具体以已启用工具为准。"
                  "审批模式需确认修改；提问和确认集中在输入框上方，一次处理一项，默认只显示要点，可展开详情或收起成一行；决定后在助手过程里对应的一步显示结果，不提供撤销入口。"
                  "长任务有计划时，单段调用次数、时间或预算用完而计划仍可继续，会在同一轮自动续跑下一段（段数由管理员设置）；中断后在顶部计划栏点「继续」。"
                  "任务按用户目标、范围与完成条件持续推进，不需要每完成一个阶段再说继续；运行状态不改变原要求。一个阶段成功不等于整个目标完成，进度记录应保留已确认结论、剩余工作与下一步。用户主动暂停或只问进度时不擅自续跑。"
                  "可以选择选项、直接输入回答或提交补充要求；补充会拒绝原方案并重新规划。文件操作 24 小时有效，HTTP 审批等待 30 分钟，人工等待不占执行预算。"
                  "完全访问模式下普通修改可自动执行；公开分享与彻底删除默认仍需确认（管理员可设为自动执行），需要访问密码的分享和跨私密空间移动始终需要确认，读取文件或网页不改变访问模式。"
                  "切换模式不中断当前运行，也不自动批准已有请求。文件操作确认完成后，在权限和额度允许时继续最新的原任务，已停止或被新任务替代的运行不恢复。"
                  "打开新页、下载到本机和复制通过用户点击卡片执行。不会获取 Tessera 登录密码、系统密钥或管理员配置。"
                  "只有一个助手：解锁私密空间后，助手也能处理私密文件（路径写作「私密:/…」，需管理员开放并使用允许私密的模型）；未解锁时界面会请用户解锁，解锁后自动继续。"
                  "涉及私密的对话标记为「私密」并保存在历史中，锁定或闲置自动锁定后关闭，需解锁才能查看、继续或下载。"
                  "对话历史里每个对话的菜单可下载为 Markdown 或 JSON（明文）。"
                  "助手处理私密文件时保持解锁，结束后恢复个人闲置计时；等待用户审批或回答不续期，手动锁定仍立即生效。"
                  "私密文件不能公开分享；移出私密空间要重新验证身份。可以用卡片把普通文件移入私密空间（解锁后可以指定目录）。"
                  "支持识图的模型能看到消息里 @ 或上传的图片（以预览图发送，每条最多 6 张），也可用 view_image 查看访问范围内的图片。"
                  "输入框可用回形针、粘贴或拖入添加附件（每条最多 10 个、单个 ≤64 MB）。附件属于对话，不出现在我的文件，"
                  "计入已用空间；删除对话时一起删除，不能单独删除；需要长期保留时在附件菜单「保存到我的文件」（或让助手提议保存）。"
                  "设置的「助手附件」可查看统计。PDF、Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx）的文字用 read_document 读取；扫描件、旧版 .doc/.xls/.ppt 与加密文档读不了。详见 /docs/assistant#images。"),
}

OVERVIEW = "\n".join(f"- {title}：{path}。{text}" for key, (title, path, text) in HELP.items() if key in ("overview", "passkeys", "api"))
BROWSERS = {"Chrome", "Chromium", "Edge", "Firefox", "Safari", "Opera", "其他"}
OPERATING_SYSTEMS = {"Windows", "macOS", "iOS", "Android", "Linux", "ChromeOS", "其他"}
CLIENTS = {"web", "desktop"}
# 桌面端能力（docs/desktop-client-design.md §7.8）：local_store 本机存储，transfers 传输队列，local_open 用本机应用打开，
# music 音乐播放器，upload 上传本机文件，fetch 本机下载任务，
# folder_sync 已开启文件夹同步，local_folders 可以请用户允许查看本机文件夹（preload v68），local_folder_upload 从中上传且保证只新建（v69），local_search 查询本机内容（直接给片段），
# local_search_off 装了智能索引但用户没有打开「查询本机内容」，knowledge 本条消息选用了个人知识库。
CAPABILITIES = ("local_store", "transfers", "local_open", "music", "upload", "fetch", "fetch_batch", "folder_sync", "local_folders", "local_folder_upload", "local_search", "local_search_off", "knowledge")


def client_environment(value: object) -> dict:
    """只接受低熵字段，拒绝任意文本进入提示词；客户端自报信息不参与权限判断。
    client 与 capabilities 只决定提供哪些客户端工具（§7.8），桌面工具的执行由应用主进程自己把关。"""
    if not isinstance(value, dict):
        return {}
    result: dict = {}
    if value.get("client") in CLIENTS:
        result["client"] = value["client"]
    if result.get("client") == "desktop" and isinstance(value.get("capabilities"), list):
        result["capabilities"] = [name for name in CAPABILITIES if name in value["capabilities"]]
    # 回答模式是用户按次选择的约束，不能因客户端列出了全部可用能力就自动开启。
    if result.get("client") == "desktop" and value.get("knowledge_only") is True:
        result["knowledge_only"] = True
    for name, allowed in (("browser", BROWSERS), ("os", OPERATING_SYSTEMS)):
        if isinstance(value.get(name), str) and value[name] in allowed:
            result[name] = value[name]
    for name, pattern in (("browser_version", r"[0-9]{1,3}"), ("language", r"[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8}){0,3}")):
        if isinstance(value.get(name), str) and re.fullmatch(pattern, value[name]):
            result[name] = value[name]
    timezone = value.get("timezone")
    if isinstance(timezone, str) and len(timezone) <= 64:
        try:
            ZoneInfo(timezone)
            result["timezone"] = timezone
        except (ZoneInfoNotFoundError, ValueError):
            pass
    origin = value.get("origin")
    if isinstance(origin, str) and len(origin) <= 2048 and not any(char.isspace() or ord(char) < 32 for char in origin):
        try:
            normalized = normalize_origin(origin, "站点地址")
            if normalized and re.fullmatch(r"[A-Za-z0-9.:-]{1,253}", urlsplit(normalized).hostname or ""):
                result["origin"] = normalized
        except ValueError:
            pass
    return result


def public_config(settings, environment: dict) -> dict:
    config = settings.public_config() if settings is not None else {}
    site = config.get("public_base_url") or environment.get("origin")
    return {"public_base_url": site, "s3_endpoint": config.get("s3_endpoint"),
            "http_api": f"{site or ''}/api/v1", "docs": f"{site or ''}/docs/quickstart"}
