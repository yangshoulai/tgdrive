"""ASGI 入口：解析请求、分派到各路由分组；上传与下载通过异步迭代器传递背压。"""

from __future__ import annotations

import json
import logging
import re
import secrets
import time
import traceback
from pathlib import Path
from urllib.parse import parse_qs, quote

from .api import AdminApi, UserApi
from .archive import stream_zip
from .archive_history import ArchiveHistory
from .archive_staging import ArchiveStaging
from .audit import AuditLog
from .authn import describe_device
from .client_cache import ClientCache
from .compression import accepts_gzip, gzip_send
from .context import AppContext
from .errors import NotFoundError
from .extract import ArchiveService, _content_type as _archive_type
from .file_drop import FileDrops
from .filekinds import served_type
from .folder_sync import FolderSync
from .keyapi import KeyApi
from .media.service import MediaService
from .metrics import TrafficMetrics
from .private import PrivateAccessLogFilter, PrivateSpace
from .private_keys import KeyPrivateAccess
from .registration import RegistrationService
from .settings import SystemSettings
from .sevenzip import MIB
from .share import ShareAccess
from .work import WorkBusyError
from .routes.common import Call, SharePasswordRequired, _REQUEST_AGENT, log
from .routes.admin import AdminRoutes
from .mcp import McpService
from .routes.audit_log import AuditRoutes
from .routes.keys import KeyRoutes
from .routes.public import PublicRoutes
from .routes.responses import Responses
from .routes.user import UserRoutes
from .static import StaticFiles


class TgDriveASGI(AdminRoutes, UserRoutes, PublicRoutes, KeyRoutes, AuditRoutes, Responses, StaticFiles):
    def __init__(self, admin: AdminApi, user: UserApi, *, secure_cookies: bool = True,
                 json_limit: int = 1024 * 1024, s3=None, s3_host: str | None = None,
                 static_dir: str | Path | None = None,
                 public_base_url: str | None = None, settings: SystemSettings | None = None,
                 keys: KeyApi | None = None, scheduler=None, metrics: TrafficMetrics | None = None,
                 context: AppContext | None = None, offline=None, resources=None, assistant=None, thumbnails=None,
                 telegram_bot=None) -> None:
        self.scheduler = scheduler
        self.replicator = None  # 双频道副本的后台复制（replicas.py），由应用工厂注入
        self.admin, self.user, self.s3 = admin, user, s3
        # 对外地址也是通行密钥的固定来源，不能由任意请求头决定。
        self.settings = settings or SystemSettings(admin.accounts.metadata, {"public_base_url": public_base_url})
        self.private_space = PrivateSpace(user, self.settings)
        # 大包在 Telegram 写回时可以借用数据目录的剩余空间暂存输入。
        memory_bytes = resources.detected["memory_bytes"] if resources is not None else None
        archive_memory = (lambda: resources.config()["sevenzip_memory_mib"]) if resources is not None else None
        staging = None
        if resources is not None:
            remote = getattr(user.objects.engine.store, "writes_to_telegram", None)
            if remote is not None:
                staging = ArchiveStaging(resources.data_dir, lambda: resources.config()["reserve_mib"] * MIB, enabled=remote)
        self.archives = ArchiveService(user.objects, memory_bytes=memory_bytes, sevenzip_memory_mib=archive_memory, staging=staging,
                                       history=ArchiveHistory(admin.accounts.metadata, admin.accounts.keystore))
        # 媒体元数据：文件自带的标签、内嵌歌词与字幕，以及可在系统设置中开关的第三方提供者（封面、歌词、字幕）。
        self.media = MediaService(user.objects, admin.accounts.keystore, resources)
        # 写入完成后读取媒体信息（封面由客户端生成，见 thumbnails.py）。
        user.objects.on_commit = self.media.committed
        self.mcp = McpService(user.objects, self.media)
        self.passkeys = self.private_space.passkeys
        self.client_cache = ClientCache(user, self.private_space)
        self.folder_sync = FolderSync(user)
        self.file_drops = FileDrops(user)
        self.registration = RegistrationService(user.accounts)
        user.private_space = self.private_space
        admin.private_space = self.private_space
        access_logger = logging.getLogger("uvicorn.access")
        if not any(isinstance(item, PrivateAccessLogFilter) for item in access_logger.filters):
            access_logger.addFilter(PrivateAccessLogFilter())
        # /api/v1 只认访问密钥；未注入时使用用户 API 的对象服务与密钥存储。
        self.keys = keys or (KeyApi(user.objects, user.clients) if user.clients is not None else None)
        self.key_private = KeyPrivateAccess(self.keys, self.private_space) if self.keys is not None else None
        self.audit = AuditLog(admin.accounts.metadata)
        self.share_access = ShareAccess(admin.accounts.keystore)
        self.s3_host = s3_host.split(":", 1)[0].lower() if s3_host else None
        self.static_dir = Path(static_dir).expanduser().resolve() if static_dir else None
        self.secure_cookies, self.json_limit = secure_cookies, json_limit
        self.metrics = metrics
        self.context = context
        self.offline, self.resources = offline, resources
        self.thumbnails = thumbnails
        self.assistant = assistant
        # Telegram 交互机器人（telegram/bot.py）：绑定与解绑由机器人在私聊里完成，审计由这里写入。
        self.telegram_bot = telegram_bot
        if telegram_bot is not None:
            def audit_bot(action: str, user_id: int, detail: dict) -> None:
                row = admin.accounts.metadata.db.execute("SELECT username FROM users WHERE id=?", (user_id,)).fetchone()
                self.audit.record(action, actor_type="user", actor=row["username"] if row else None, ok=True, detail=detail)
            telegram_bot.on_audit = audit_bot
        if assistant is not None:
            def audit_auto(action: str, user_id: int, detail: dict) -> None:
                row = admin.accounts.metadata.db.execute("SELECT username FROM users WHERE id=?", (user_id,)).fetchone()
                self.audit.record(action, actor_type="user", actor=row["username"] if row else None, ok=True, detail=detail)
            assistant.on_audit = audit_auto
            # 私密对话（docs/assistant-design.md §24）：授权由私密空间管理，撤销时清除对话。
            assistant.private_space = self.private_space
            assistant.media = assistant.executor.media = self.media
            # 助手的解压与压缩（propose_extract／propose_compress）沿用网页的任务队列与并发限制。
            assistant.executor.archives = self.archives
            self.private_space.assistant_busy = assistant.private_busy
            self.private_space.listeners.append(assistant.on_private_forget)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            while True:
                message = await receive()
                if message["type"] == "lifespan.startup":
                    if self.thumbnails is not None:
                        self.thumbnails.start()
                    self.media.start()
                    if self.offline is not None:
                        self.offline.start()
                    if self.telegram_bot is not None:
                        self.telegram_bot.start()
                    if self.scheduler is not None:
                        self.scheduler.start()
                    if self.replicator is not None:
                        self.replicator.start()
                    if self.assistant is not None:
                        self.assistant.subtitles.start_loop()
                    await send({"type": "lifespan.startup.complete"})
                elif message["type"] == "lifespan.shutdown":
                    if self.assistant is not None:
                        await self.assistant.subtitles.stop_loop()
                    await self.archives.stop()
                    if self.telegram_bot is not None:
                        await self.telegram_bot.stop()
                    if self.offline is not None:
                        await self.offline.stop()
                    if self.thumbnails is not None:
                        await self.thumbnails.stop()
                    await self.media.stop()
                    if self.replicator is not None:
                        await self.replicator.stop()
                    if self.scheduler is not None:
                        await self.scheduler.stop()
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if scope["type"] != "http":
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        _REQUEST_AGENT.set(headers.get("user-agent", ""))
        cookies = {part.strip().split("=", 1)[0]: part.strip().split("=", 1)[1]
                   for part in headers.get("cookie", "").split(";") if "=" in part}
        path, method = scope.get("path", ""), scope.get("method", "GET").upper()
        # 全站只有一个会话 Cookie；账号的角色保存在服务端会话里，由每个接口按角色校验。
        token = cookies.get("tg_session", "")
        # /api/auth/v1/* 是登录、退出、当前会话与改密的统一入口，实现与 /api/user/v1/* 相同。
        if path.startswith("/api/auth/v1/"):
            path = "/api/user/v1/" + path[len("/api/auth/v1/"):]
        # 只压缩读取：上传等写操作的答复很小。HEAD 没有内容。
        if method == "GET" and accepts_gzip(headers.get("accept-encoding", "")):
            send = gzip_send(send)
        csrf = headers.get("x-csrf-token", "")
        host = headers.get("host", "localhost").split(":", 1)[0].lower()
        query = parse_qs(scope.get("query_string", b"").decode(), keep_blank_values=True)
        started = False
        private_response = (path.startswith("/api/user/v1/private/") or path.startswith("/api/v1/private/") or path.startswith("/api/user/v1/passkeys")
                            or path.startswith("/api/user/v1/cache/tasks")
                            or path.startswith("/api/user/v1/file-drops")
                            or path in ("/drop", "/drop/", "/api/public/v1/file-drops")
                            or path in ("/api/user/v1/inbox", "/api/v1/inbox", "/api/admin/v1/health")
                            or path.startswith("/api/user/v1/registration") or path == "/api/user/v1/register"
                            or path.startswith("/api/admin/v1/registration"))
        request_id = secrets.token_hex(8)
        request_start = time.monotonic()

        async def tracked_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                if private_response:
                    # 覆盖所有分支（流、上传和错误，含私密缩略图），避免浏览器 HTTP 缓存或中间代理保存私密明文；
                    # 需要本机缓存时由 Service Worker 加密保存（docs/client-cache-design.md）。
                    message["headers"] = [(k, v) for k, v in message.get("headers", [])
                                          if k.lower() not in (b"cache-control", b"referrer-policy")]
                    message["headers"].extend([(b"cache-control", b"no-store"), (b"referrer-policy", b"no-referrer")])
                message["headers"] = [*message.get("headers", []), (b"x-request-id", request_id.encode())]
            elif message["type"] == "http.response.body" and self.metrics is not None:
                self.metrics.record_out(len(message.get("body", b"")))
            await send(message)

        async def body_stream():
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    raise ConnectionError("上传连接已中断")
                if message["type"] != "http.request":
                    continue
                if message.get("body"):
                    if self.metrics is not None:
                        self.metrics.record_in(len(message["body"]))
                    yield message["body"]
                if not message.get("more_body", False):
                    return

        try:
            if path == "/healthz" and method in ("GET", "HEAD"):
                if method == "HEAD":
                    await self._send_raw(tracked_send, 200, {"Content-Type": "application/json; charset=utf-8"}, b"")
                else:
                    await self._send(tracked_send, 200, {"status": "ok"})
                return
            if headers.get("service-worker") == "script" and path != "/sw.js":
                # 浏览器注册 Service Worker 时会带这个请求头。用户上传的 .js 与站点同源，不能被注册成常驻脚本。
                await self._send(tracked_send, 403, {"error": {"code": "forbidden", "message": "不允许注册为 Service Worker"}})
                return
            # 公开直链优先于 S3 路径路由；桶名至少 3 个字符，因此 /p/ 不会与桶冲突。
            if path.startswith("/p/") and method in ("GET", "HEAD"):
                await self._until_disconnect(receive, self._public_content(tracked_send, method, path, query, headers))
                return
            # 管理员配置的 S3 Endpoint 优先于启动参数 --s3-host。
            s3_host = self.settings.s3_hostname() or self.s3_host
            s3_request = self.s3 is not None and not path.startswith("/api/") and (
                (s3_host is None and self.static_dir is None) or
                (s3_host is not None and host == s3_host)
            )
            if s3_request:
                # 请求体以流交给网关，由它边读边校验签名与哈希；响应体同样流式发送。
                scheme = scope.get("scheme", "http")
                query_text = scope.get("query_string", b"").decode("latin-1")
                url = f"{scheme}://{host}{path}" + (f"?{query_text}" if query_text else "")
                response = await self.s3.handle(method, url, headers, body_stream())
                if response.stream is not None:
                    try:
                        await self._send_stream(tracked_send, response.status, response.headers, response.stream, method)
                    except WorkBusyError:
                        if started:
                            raise
                        busy = self.s3._error("SlowDown", "transfer capacity is busy; retry later", 503)
                        await self._send_raw(tracked_send, busy.status, {**busy.headers, "Retry-After": "5"}, busy.body)
                else:
                    await self._send_raw(tracked_send, response.status, response.headers, response.body)
                return
            if self.static_dir is not None and method in ("GET", "HEAD") and not path.startswith("/api/"):
                https = scope.get("scheme") == "https"
                await self._static(tracked_send, path, method, https=https,
                                   origin=f"{scope.get('scheme', 'http')}://{headers.get('host', 'localhost')}",
                                   accept_encoding=headers.get("accept-encoding", ""))
                return
            if path in {"/api/admin/v1/objects", "/api/admin/v1/content", "/api/admin/v1/thumbnail",
                        "/api/admin/v1/preview-assets", "/api/admin/v1/preview-list", "/api/admin/v1/objects/public"}:
                # 旧管理入口显式拒绝访问，避免只隐藏菜单后仍能枚举或读取用户文件。
                session = self.admin.accounts.sessions.require(token, role="admin")
                self.admin.accounts.account_for_session(session)
                raise PermissionError("系统管理不提供用户文件访问，请在我的空间管理自己的文件")
            if path.startswith("/api/v1/"):
                await self._key_api(tracked_send, method, path[len("/api/v1"):], query, headers, body_stream,
                                    (scope.get("client") or [None])[0])
                return
            if path in ("/api/user/v1/cache/tasks/content", "/api/user/v1/cache/tasks/list") and method in ("GET", "HEAD"):
                cache_user = self.client_cache.task_files(token, headers.get("x-tessera-cache-task", ""))
                if path.endswith("/content"):
                    await self._until_disconnect(receive, self._content(tracked_send, method, token, query, headers, user=cache_user, private=True))
                else:
                    prefix = query.get("prefix", [""])[0]
                    if not prefix.endswith("/"):
                        raise ValueError("缓存目录必须以 / 结尾")
                    result = await cache_user.list(token, prefix=prefix, cursor=query.get("cursor", [None])[0], limit=200)
                    await self._send(tracked_send, 200, result)
                return
            file_user = self.user
            private = path.startswith("/api/user/v1/private/")
            access = headers.get("x-private-access", query.get("access", [""])[0])
            if not access and private and method == "GET" and path == "/api/user/v1/private/thumbnail" and token:
                # 私密缩略图地址不带解锁令牌，同一版本在多次解锁之间地址不变（便于本机加密缓存按版本命中）；授权取自同一登录会话当前的私密授权。
                access = self.private_space.session_grants.get(token, "")
            audit_path = path
            if private and path.startswith("/api/user/v1/private/assistant/"):
                # 私密对话已并入统一助手接口（文件助手设计 §37），旧地址不再提供。
                raise NotFoundError("资源不存在")
            elif private:
                route = path[len("/api/user/v1/private"):]
                controls = {"/status", "/setup", "/unlock", "/lock", "/activity", "/settings", "/transfer", "/cache/session", "/cache/keys",
                            "/cache/check", "/cache/sync",
                            "/passkeys", "/passkeys/unlock/options", "/passkeys/unlock/verify"}
                allowed = {"/list", "/search", "/stats", "/folders", "/folders/previews", "/files", "/files/check", "/files/info", "/files/instant", "/files/instant/probe", "/media/size", "/media/asset", "/media/import-files", "/media/info", "/media/lookup", "/media/fetch", "/media/preview", "/media/save",
                           "/media/lyrics", "/media/cover", "/media/edit", "/media/edit/jobs", "/media/edit/cancel", "/move", "/archive",
                           "/archive/inspect", "/archive/extract", "/archive/jobs", "/archive/browse", "/archive/entry", "/archive/compress",
                           "/copy", "/delete", "/thumbnail", "/thumbnail/status", "/thumbnail/claim", "/thumbnail/release",
                           "/thumbnail/fetch", "/content", "/preview-assets", "/preview-list",
                           "/trash", "/trash/restore", "/trash/purge", "/uploads",
                           "/downloads", "/downloads/clear", "/downloads/batch", "/downloads/destination", "/downloads/move"}
                if route not in controls:
                    if route not in allowed and not re.fullmatch(r"/uploads/[A-Za-z0-9_-]+(?:/complete|/parts/\d+)?|/downloads/\d+/(?:stop|resume|restart|delete|update|source|cover|now)|/archive/jobs/[0-9a-f]{16}/(?:cancel|retry)", route):
                        raise NotFoundError("资源不存在")
                    file_user = self.private_space.files(token, access)
                    path = "/api/user/v1" + route
                if query.get("public", ["0"])[0] in ("1", "true"):
                    raise PermissionError("私密空间不能公开分享")
            if (method == "GET" and query.get("stream", [""])[0] == "1"
                    and (path == "/api/user/v1/list" or re.fullmatch(r"/api/public/v1/folders/[A-Za-z0-9_-]+/list", path))):
                if "cursor" in query or "limit" in query:
                    raise ValueError("流式目录不接受分页参数")
                stream = self._directory_stream(path, query, token, file_user, private)
                await self._until_disconnect(receive, self._send_stream(tracked_send, 200, {
                    "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store",
                    "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff",
                }, stream, method))
                return
            if path == "/api/public/v1/file-drops":
                authorization = headers.get("authorization", "")
                if method == "GET":
                    await self._send(tracked_send, 200, self.file_drops.info(authorization))
                elif method == "PUT":
                    result = await self.file_drops.upload(authorization, headers.get("x-upload-id", ""),
                                                          headers.get("x-upload-name", ""), headers.get("content-length", ""),
                                                          body_stream())
                    await self._send(tracked_send, 201, result)
                else:
                    raise NotFoundError("资源不存在")
                return
            if path == "/api/user/v1/files" and method == "PUT":
                size = int(headers["content-length"]) if "content-length" in headers else None
                public = query.get("public", [None])[0]
                # If-Match：文本编辑保存时带上打开时的 ETag，文件已在别处改动则返回 409，不覆盖。
                if_match = headers.get("if-match", "").strip().removeprefix("W/").strip('"') or None
                result = await file_user.put(token, csrf, query.get("path", [""])[0], body_stream(),
                                              headers.get("content-type"), size,
                                              None if public is None else public in ("1", "true"), if_match=if_match,
                                              if_absent=headers.get("if-none-match", "").strip() == "*",
                                              keep_always=headers.get("x-keep-version") == "always")
                await self._send(tracked_send, 200, result)
                return
            part_route = re.fullmatch(r"/api/user/v1/uploads/([A-Za-z0-9_-]+)/parts/(\d+)", path)
            if part_route and method == "PUT":
                size = int(headers["content-length"]) if "content-length" in headers else None
                result = await file_user.upload_part(token, csrf, part_route.group(1), int(part_route.group(2)), body_stream(), size)
                await self._send(tracked_send, 200, result)
                return
            if path == "/api/user/v1/thumbnail" and method == "GET":
                bucket_id = int(query["bucket_id"][0]) if "bucket_id" in query else None

                async def thumbnail():
                    data, mime, etag = await file_user.thumbnail(token, query.get("path", [""])[0], query.get("variant", ["thumb"])[0],
                                                                 bucket_id=bucket_id, etag=query.get("etag", [""])[0],
                                                                 known=self._validators(headers), version=query.get("v", [""])[0])
                    # 私密空间的缩略图同样按版本地址长期缓存：只有授权通过才会返回，删除或覆盖后地址随内容版本变化。
                    await self._send_thumbnail(tracked_send, headers, data, mime, etag, self._thumbnail_cache_control(query, etag))
                # 列表滚走、重新排序或离开目录时浏览器会放弃还没返回的缩略图请求：随之停止读取，释放小读取通道，
                # 否则这些没人要的请求会占满通道，让当前可见的缩略图排队超时（503）。
                await self._until_disconnect(receive, thumbnail())
                return
            if path == "/api/user/v1/avatar" and method == "GET":
                data, mime, etag = self.user.avatar(token)
                await self._send_thumbnail(tracked_send, headers, data, mime, etag, self._avatar_cache_control(query))
                return
            avatar_route = re.fullmatch(r"/api/admin/v1/users/(\d+)/avatar", path)
            if avatar_route and method == "GET":
                data, mime, etag = self.admin.user_avatar(token, int(avatar_route.group(1)))
                await self._send_thumbnail(tracked_send, headers, data, mime, etag, self._avatar_cache_control(query))
                return
            if path == "/api/user/v1/archive" and method == "GET":
                name, entries = await file_user.archive(token, query.get("path", []))
                await self._send_stream(tracked_send, 200, {"Content-Type": "application/zip", "Cache-Control": "no-store",
                    "Content-Disposition": f"attachment; filename=\"files.zip\"; filename*=UTF-8''{quote(name, safe='')}",
                    "X-Content-Type-Options": "nosniff"}, stream_zip(entries, nested=True), "GET")
                return
            if path == "/api/user/v1/archive/entry" and method == "GET":
                # 在线浏览压缩包：边读边解压其中一个文件（只支持 ZIP；不支持分段读取）。
                try:
                    index = int(query.get("index", [""])[0])
                except ValueError:
                    raise ValueError("条目编号不正确") from None
                name, size, stream = await self.archives.entry(file_user._scope(token), file_user._path(query.get("path", [""])[0]),
                                                               index, query.get("etag", [""])[0])
                disposition = "attachment" if query.get("download", ["0"])[0] == "1" else "inline"
                await self._until_disconnect(receive, self._send_stream(tracked_send, 200, {
                    "Content-Type": served_type(name, _archive_type(name)) or "application/octet-stream", "Content-Length": str(size),
                    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox",
                    "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(name, safe='')}"}, stream, "GET"))
                return
            if path == "/api/user/v1/content" and method in ("GET", "HEAD"):
                await self._until_disconnect(receive, self._content(tracked_send, method, token, query, headers, user=file_user, private=private))
                return
            if path.startswith("/api/admin/v1/backups/") and path not in ("/api/admin/v1/backups/settings", "/api/admin/v1/backups/remote") and method == "GET":
                await self._backup_download(tracked_send, token, path.rsplit("/", 1)[-1])
                return
            attachment = re.fullmatch(r"/api/user/v1/assistant/attachments(?:/([0-9a-f]{32})/(content|thumbnail))?", path)
            if attachment and self.assistant is not None and (method == "PUT" or attachment[1]):
                # 对话附件（§22.5）：上传与读取是流式的，不经过 JSON 请求体。
                if attachment[1] is None:
                    size = int(headers["content-length"]) if "content-length" in headers else None
                    result = await self.assistant.upload_attachment(token, csrf, query.get("name", [""])[0], headers.get("content-type"),
                                                                    body_stream(), size)
                    await self._send(tracked_send, 201, result)
                elif attachment[2] == "content" and method in ("GET", "HEAD"):
                    attachment_id = attachment[1]
                    info, _ = await self.assistant.attachment_content(token, attachment_id)
                    opener = lambda start, end: self.assistant.attachment_content(token, attachment_id, start, end)
                    await self._until_disconnect(receive, self._stream_object(tracked_send, method, info, opener, query, headers, "private, no-cache"))
                elif attachment[2] == "thumbnail" and method == "GET":
                    data, mime, etag = await self.assistant.read_attachment_thumbnail(token, attachment[1], query.get("variant", ["thumb"])[0])
                    await self._send_thumbnail(tracked_send, headers, data, mime, etag, "private, no-cache")
                else:
                    raise NotFoundError("资源不存在")
                return
            if path == "/api/user/v1/sync/events" and method == "GET":
                await self._until_disconnect(receive, self._send_events(tracked_send, self.folder_sync.events(token)))
                return
            run_events = re.fullmatch(r"/api/user/v1/assistant/runs/([A-Za-z0-9_-]{4,40})/events", path)
            if run_events and method == "GET" and self.assistant is not None:
                after = query.get("after", ["0"])[0]
                events = self.assistant.events(token, run_events[1], int(after) if after.isdigit() else 0)
                await self._until_disconnect(receive, self._send_events(tracked_send, events))
                return
            sharer_avatar = re.fullmatch(r"/api/public/v1/objects/([A-Za-z0-9_-]+)/avatar", path)
            if sharer_avatar and method == "GET":
                info, password_hash = self._public_share(sharer_avatar.group(1))
                if password_hash and not self.share_access.check(sharer_avatar.group(1), password_hash, query.get("access", [None])[0]):
                    raise SharePasswordRequired("password required")
                sharer = self.user.accounts.sharer(info.bucket_id)
                if sharer is None or not sharer["avatar_version"]:
                    raise NotFoundError("头像不存在")
                data, mime, etag = self.user.accounts.avatar(int(sharer["user_id"]))
                await self._send_thumbnail(tracked_send, headers, data, mime, etag, self._avatar_cache_control(query))
                return
            playlist_media = re.fullmatch(r"/api/public/v1/playlists/([A-Za-z0-9_-]+)/(avatar|items/([0-9a-f]{20})/(content|assets/(\d{1,3})))", path)
            if playlist_media and method in ("GET", "HEAD"):
                await self._until_disconnect(receive, self._playlist_media(tracked_send, method, playlist_media, query, headers))
                return
            folder_download = re.fullmatch(r"/api/public/v1/folders/([A-Za-z0-9_-]+)/download", path)
            if folder_download and method == "POST":
                if headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/x-www-form-urlencoded":
                    raise ValueError("下载请求必须使用表单编码")
                data = bytearray()
                async for chunk in body_stream():
                    if len(data) + len(chunk) > self.json_limit:
                        await self._send(tracked_send, 413, {"error": {"code": "body_too_large", "message": "所选文件过多，请分批下载"}})
                        return
                    data.extend(chunk)
                form = parse_qs(data.decode("utf-8"), keep_blank_values=True, max_num_fields=1003)
                await self._public_folder_download(tracked_send, folder_download.group(1), form)
                return
            data = bytearray()
            # 抓取脚本转交的页面快照最多 2 MB（JSON 编码后略大），其余接口沿用通用上限。
            body_limit = max(self.json_limit, 3 * 1024 * 1024) if re.fullmatch(
                r"/api/user/v1/assistant/conversations/[A-Za-z0-9_-]{4,40}/snapshots", path) else self.json_limit
            if path in ("/api/user/v1/media/edit", "/api/user/v1/private/media/edit"):
                # 最多 5 MB 的 base64 封面，加上歌词与 JSON 编码开销；不放宽其他接口。
                body_limit = max(body_limit, self.media.editor.REQUEST_LIMIT)
            async for chunk in body_stream():
                if len(data) + len(chunk) > body_limit:
                    await self._send(tracked_send, 413, {"error": {"code": "body_too_large", "message": "JSON 请求体过大"}})
                    return
                data.extend(chunk)
            if method == "POST" and path in ("/api/user/v1/register", "/api/user/v1/registration/code"):
                if headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
                    raise ValueError("注册请求必须使用 JSON 格式")
            payload = json.loads(data) if data else {}
            if not isinstance(payload, dict):
                raise ValueError("JSON 请求体必须为对象")
            if private and payload.get("public"):
                raise PermissionError("私密空间不能公开分享")
            audit = self._audit_entry(method, audit_path, payload, token, scope)
            try:
                status, result, extra = await self._route(method, path, query, payload, token, csrf,
                    ip=(scope.get("client") or [None])[0], user=file_user, private=private, access=access,
                    origin=headers.get("origin") or (f"{scope.get('scheme', 'http')}://{headers.get('host', '')}" if method == "GET" else None),
                    passkey_browser=cookies.get("tg_passkey", ""), cache_task=headers.get("x-tessera-cache-task", ""))
            except Exception as exc:
                if audit:
                    self._write_audit(audit, ok=False, error=exc)
                raise
            if audit:
                self._write_audit(audit, ok=True, result=result)
            if private:
                extra.update({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
            await self._send(tracked_send, status, result, extra)
        except Exception as exc:
            error = self._error(exc)
            if error[0] == 500:
                # 只记录类型与调用位置，异常字符串、URL、查询参数都可能包含秘密。
                frames = traceback.extract_tb(exc.__traceback__)
                category = "admin" if path.startswith("/api/admin/") else "user" if path.startswith("/api/user/") else "key" if path.startswith("/api/v1/") else "public" if path.startswith("/p/") or path.startswith("/api/public/") else "other"
                log.error("request_failed id=%s method=%s category=%s elapsed_ms=%.0f error_type=%s stack=%s",
                          request_id, method, category, (time.monotonic() - request_start) * 1000, type(exc).__name__,
                          ";".join(f"{Path(frame.filename).name}:{frame.lineno}:{frame.name}" for frame in frames))
            if started:
                # 流已开始时交给 ASGI 服务器关闭连接，不能再发送第二个响应头。
                raise
            await self._send(tracked_send, *error)

    async def _route(self, method, path, query, payload, token, csrf, ip=None, *, user=None, private=False, access="", origin=None, passkey_browser="", cache_task=""):
        call = Call(method, path, query, payload, token, csrf, ip, user or self.user, private, access, origin, passkey_browser, cache_task)
        if path.startswith("/api/admin/v1/"):
            result = await self._admin_route(call)
        elif path.startswith("/api/user/v1/"):
            result = await self._user_route(call)
        else:
            result = await self._public_route(call)
        if result is None:
            raise NotFoundError("接口不存在")
        return result

    def _login(self, result):
        token = result["session"]
        self.user.accounts.sessions.describe(token, describe_device(_REQUEST_AGENT.get()))
        account = self.user.accounts.account_for_session(self.user.accounts.sessions.require(token))
        result = {**result, **self.user.accounts.profile(account.id)}
        # 会话 ID 仅放 HttpOnly Cookie，浏览器脚本只需要 CSRF token。
        # “保持登录”的会话用持久 Cookie（与服务端有效期一致）；普通会话 12 小时。
        return 200, {**{k: v for k, v in result.items() if k != "session"}, "bucket_id": account.bucket_id}, {"Set-Cookie": self._cookie(token, max_age=round(result["expires_at"] - time.time()))}

    @staticmethod
    def _write_guard(payload) -> dict[str, object]:
        """请求体里的写入条件：if_match 只覆盖这个版本，if_absent 只新建，keep_version=always 必定保留旧版本。"""
        if_match = payload.get("if_match")
        return {"if_match": if_match.strip('"') if isinstance(if_match, str) and if_match else None,
                "if_absent": payload.get("if_absent") is True, "keep_always": payload.get("keep_version") == "always"}

    def _cookie(self, value, *, expires=False, max_age: int | None = None):
        return (f"tg_session={value}; HttpOnly; SameSite=Strict; Path=/api"
                + ("; Secure" if self.secure_cookies else "")
                + ("; Max-Age=0" if expires else f"; Max-Age={max_age if max_age is not None else int(self.admin.accounts.sessions.ttl)}"))
