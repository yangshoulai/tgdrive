"""文件空间接口（网页会话）。"""

from __future__ import annotations

import re
import secrets
from urllib.parse import quote

from ..api import AdminApi
from ..errors import NotFoundError
from ..extract import MAX_VOLUMES
from ..file_drop import FileDrops
from ..inbox import inbox_state
from ..mcp import Access, tool_list, valid_zone
from ..objects import PRIVATE_PREFIX
from ..work import background_limit
from .common import SharePasswordRequired


class UserRoutes:
    async def _user_route(self, call):
        """文件空间接口：依次交给各分组，未匹配时返回 None。"""
        call.route = call.path[len("/api/user/v1"):]
        for handler in (self._registration_route, self._space_route, self._downloads_route, self._private_route, self._account_route, self._entries_route, self._library_route, self._browse_route):
            result = await handler(call)
            if result is not None:
                return result
        return None

    async def _registration_route(self, call):
        """注册与通行密钥。"""
        route, method, payload, token, csrf, ip, origin, passkey_browser = (
            call.route, call.method, call.payload, call.token, call.csrf, call.ip, call.origin, call.passkey_browser)
        if route == "/registration" and method == "GET":
            return 200, self.registration.public_config(), {}
        if route in ("/register", "/registration/code") and method == "POST":
            # 公共注册接口仅接受 JSON；浏览器跨站表单无法携带 JSON，且不开放 CORS。
            if origin is not None:
                from ..settings import normalize_origin
                expected = self.settings.get("public_base_url")
                if expected and normalize_origin(origin, "请求来源") != expected:
                    raise PermissionError("注册请求来源不匹配")
            if route == "/registration/code":
                return 200, await self.registration.send_code(payload.get("email"), ip), {}
            return 201, await self.registration.register(payload, ip), {}
        if route == "/passkeys/status" and method == "GET":
            return 200, self.passkeys.capability(None, origin), {"Cache-Control": "no-store"}
        if route == "/passkeys/login/options" and method == "POST":
            browser_token = secrets.token_urlsafe(32)
            result = self.passkeys.login_options(origin, browser_token, ip, remember=payload.get("remember") is True)
            cookie = f"tg_passkey={browser_token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age={self.passkeys.CHALLENGE_SECONDS}"
            if self.secure_cookies:
                cookie += "; Secure"
            return 200, result, {"Set-Cookie": cookie, "Cache-Control": "no-store"}
        if route == "/passkeys/login/verify" and method == "POST":
            session = await self.passkeys.login(passkey_browser, payload.get("request_id"), payload.get("credential"), origin, ip)
            return self._login(AdminApi._session_payload(session))
        if route == "/passkeys" and method == "GET":
            return 200, self.passkeys.list(token, origin), {"Cache-Control": "no-store"}
        if route == "/passkeys/register/options" and method == "POST":
            return 200, await self.passkeys.registration_options(token, csrf, payload.get("password"), payload.get("name"), origin, ip), {}
        if route == "/passkeys/register/verify" and method == "POST":
            return 201, await self.passkeys.register(token, csrf, payload.get("request_id"), payload.get("credential"), origin, ip), {}
        if route in ("/passkeys/rename", "/passkeys/delete", "/passkeys/enable-login") and method == "POST":
            return 200, await self.passkeys.manage(token, csrf, payload.get("password"), payload.get("id"),
                name=payload.get("name"), delete=route.endswith("/delete"), enable_login=route.endswith("/enable-login"), ip=ip), {}

    async def _space_route(self, call):
        """分享转存、用量、常用文件夹、收件箱、投递链接、本机缓存与上传配置。"""
        route, method, query, payload, token, csrf, ip, user, private, access, origin, cache_task = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.ip, call.user, call.private, call.access, call.origin, call.cache_task)
        shared = re.fullmatch(r"/shares/([A-Za-z0-9_-]{8,64})/(status|save)", route)
        if shared and shared[2] == "status" and method == "GET":
            return 200, user.share_status(token, shared[1]), {"Cache-Control": "no-store"}
        if shared and shared[2] == "save" and method == "POST":
            # 与访客读取文件一致：有密码的分享需要先在分享页通过验证，带上 access 令牌。
            _, password_hash = self._public_share(shared[1])
            if password_hash and not self.share_access.check(shared[1], password_hash, payload.get("access")):
                raise SharePasswordRequired("password required")
            return 200, await user.save_share(token, csrf, shared[1], payload.get("destination", ""), payload.get("paths")), {}
        if route == "/usage" and method == "GET" and not private:
            return 200, user.usage(token), {"Cache-Control": "no-store"}
        if route == "/favorites" and not private:
            if method == "GET":
                return 200, user.favorites(token), {"Cache-Control": "no-store"}
            if method == "PUT":
                return 200, user.set_favorites(token, csrf, payload.get("items"), payload.get("paths")), {"Cache-Control": "no-store"}
        if route == "/replica-folders" and not private:
            if method == "GET":
                return 200, user.replica_folders(token), {"Cache-Control": "no-store"}
            if method == "POST":
                return 200, user.set_replica_folder(token, csrf, payload.get("path"), payload.get("enabled")), {"Cache-Control": "no-store"}
        if route == "/inbox" and not private:
            if method == "GET":
                return 200, user.inbox(token), {"Cache-Control": "no-store"}
            if method == "POST":
                return 200, user.set_inbox(token, csrf, payload.get("path", "")), {"Cache-Control": "no-store"}
        if route == "/file-drops" and not private:
            if method == "GET":
                return 200, self.file_drops.list(token, query.get("path", [""])[0]), {}
            if method == "POST":
                drop = self.file_drops.create(token, csrf, payload.get("path"),
                                              payload.get("ttl_seconds", FileDrops.DEFAULT_TTL_SECONDS),
                                              payload.get("kinds", []))
                return 201, drop, {}
        revoke_drop = re.fullmatch(r"/file-drops/([0-9a-f]{16})/revoke", route)
        if revoke_drop and method == "POST" and not private:
            self.file_drops.revoke(token, csrf, revoke_drop[1])
            return 200, {}, {}
        if route.startswith("/cache/") and method == "POST" and not private:
            # 缓存响应一律不进入 HTTP 缓存。任务读取复用登录会话；
            # 创建私密任务要求当前已解锁，创建任务与重置纪元要求 CSRF。
            if route == "/cache/session":
                return 200, self.client_cache.session(token, payload.get("device")), {"Cache-Control": "no-store"}
            if route == "/cache/index-files":
                return 200, await self.client_cache.index_files(token, csrf, payload), {"Cache-Control": "no-store"}
            if route == "/cache/check":
                return 200, self.client_cache.check(token, payload.get("etags")), {"Cache-Control": "no-store"}
            if route == "/cache/reset":
                return 200, self.client_cache.reset(token, csrf), {"Cache-Control": "no-store"}
            if route == "/cache/tasks":
                return 201, self.client_cache.start_task(token, csrf, access,
                                                       payload.get("device"), payload.get("id"), payload.get("paths")), {"Cache-Control": "no-store"}
            if route == "/cache/tasks/keys":
                return 200, self.client_cache.task_key(token, cache_task,
                                                     payload.get("path"), payload.get("etag")), {"Cache-Control": "no-store"}
            if route == "/cache/tasks/release":
                return 200, self.client_cache.finish_task(token, cache_task), {"Cache-Control": "no-store"}
        if route == "/upload-config" and method == "GET" and not private:
            # 网页上传的并发由管理员在「下载与资源」配置；只返回这几个数值，不暴露其他资源配置。
            user._scope(token)
            effective = self.resources.effective() if self.resources is not None else {}
            # read_concurrency：每个账号同时读取的路数；cache_concurrency：其中本机缓存（后台读取）最多可用的路数，
            # 浏览器按它决定并行下载的段数，其余留给播放、预览与封面。
            reads = effective.get("bucket_concurrency", 2)
            # part_concurrency：网页上传同时在途的请求总数（分段与小文件共用）；file_concurrency 与它相同，只为旧页面保留。
            uploads = effective.get("web_part_concurrency", 4)
            return 200, {"part_concurrency": uploads, "file_concurrency": uploads,
                         "read_concurrency": reads, "cache_concurrency": background_limit(reads),
                         # diagnostics：管理员是否开放本机缓存与离线下载的诊断弹窗。
                         "diagnostics": effective.get("diagnostics", True)}, {"Cache-Control": "no-store"}
        if route.startswith("/mcp/") and not private:
            # 桌面应用把同一组只读工具提供给这台电脑上的其他 AI 应用（mcp.py）；是否开启由用户在桌面设置里决定。
            session = user._session(token, csrf=csrf, mutation=method != "GET")
            account = user.accounts.account_for_session(session)
            if route == "/mcp/tools" and method == "GET":
                return 200, {"tools": tool_list()}, {}
            if route == "/mcp/call" and method == "POST" and account.bucket_id is not None:
                return 200, await self.mcp.call(Access(f"user:{account.id}", account.bucket_id, "", account.id), payload.get("name"),
                                                payload.get("arguments", {}), valid_zone(payload.get("timezone"))), {"Cache-Control": "no-store"}
        if route.startswith("/assistant/") and self.assistant is not None:
            return await self._assistant_user(method, route[len("/assistant"):], query, payload, token, csrf,
                                              origin=origin, ip=ip)

    async def _downloads_route(self, call):
        """离线下载。"""
        route, method, query, payload, token, csrf, user, private = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.user, call.private)
        if route.startswith("/downloads") and self.offline is not None:
            session = user._session(token, csrf=csrf, mutation=method != "GET")
            account = user.accounts.account_for_session(session)
            private_scope = user._scope(token, csrf=csrf, mutation=method != "GET") if private else None
            if route == "/downloads/parse" and method == "POST":
                return 200, await self.offline.parse(account.id, payload.get("input"), download_type=payload.get("download_type", "auto"), cookies=payload.get("cookies", "")), {"Cache-Control": "no-store"}
            if route == "/downloads" and method == "GET":
                try:
                    ids = [int(value) for value in query["ids"][0].split(",") if value.strip()] if "ids" in query else None
                except ValueError as exc:
                    raise ValueError("ids 应为逗号分隔的任务编号") from exc
                return 200, self.offline.list(
                    account.id, cursor=int(query.get("cursor", ["0"])[0] or "0"), status=query.get("status", [""])[0],
                    query=query.get("q", [""])[0], limit=int(query.get("limit", ["50"])[0]), private_scope=private_scope,
                    ids=ids, sort=query.get("sort", ["new"])[0] or "new", include_counts=query.get("counts", ["0"])[0] == "1",
                    file_type=query.get("file_type", [""])[0],
                ), {"Cache-Control": "no-store"}
            if route == "/downloads" and method == "POST":
                tasks = self.offline.create(account.id, payload.get("items"), payload.get("destination", ""),
                                            private_scope=private_scope, require_inbox=payload.get("require_inbox", False))
                return 201, {"tasks": tasks}, {"Cache-Control": "no-store"}
            if route == "/downloads/destination" and method == "GET":
                destinations = self.offline.last_destination(account.id, private_scope=private_scope)
                destinations["inbox"] = inbox_state(user.objects.metadata, account.bucket_id)
                return 200, destinations, {"Cache-Control": "no-store"}
            cover = re.fullmatch(r"/downloads/(\d+)/cover", route)
            if cover and method == "POST":
                return 200, await self.offline.set_cover(account.id, int(cover[1]), payload.get("images"), private_scope=private_scope), {"Cache-Control": "no-store"}
            if route == "/downloads/clear" and method == "POST":
                return 200, await self.offline.clear(account.id, payload.get("status")), {"Cache-Control": "no-store"}
            if route == "/downloads/stop-all" and method == "POST" and not private:
                return 200, await self.offline.stop_all(account.id), {"Cache-Control": "no-store"}
            if route == "/downloads/batch" and method == "POST":
                return 200, await self.offline.batch(account.id, payload.get("action"), payload.get("ids"), private_scope=private_scope), {"Cache-Control": "no-store"}
            if route == "/downloads/move" and method == "POST":
                return 200, self.offline.relocate(account.id, payload.get("ids"), payload.get("destination", ""), private_scope=private_scope), {"Cache-Control": "no-store"}
            now = re.fullmatch(r"/downloads/(\d+)/now", route)
            if now and method in ("GET", "POST"):
                return 200, await self.offline.prioritize(account.id, int(now[1]), preview=method == "GET", private_scope=private_scope), {"Cache-Control": "no-store"}
            diagnose = re.fullmatch(r"/downloads/(\d+)/diagnose", route)
            if diagnose and method == "GET":
                if self.resources is not None and not self.resources.effective().get("diagnostics", True):
                    raise ValueError("管理员已关闭下载诊断")
                return 200, self.offline.diagnose(account.id, int(diagnose[1])), {"Cache-Control": "no-store"}
            source = re.fullmatch(r"/downloads/(\d+)/source", route)
            if source and method == "GET":
                return 200, self.offline.source(account.id, int(source[1]), private_scope=private_scope), {"Cache-Control": "no-store"}
            download = re.fullmatch(r"/downloads/(\d+)/(stop|resume|restart|delete|update)", route)
            if download and method == "POST":
                result = await self.offline.control(account.id, int(download[1]), download[2], item=payload.get("item"), private_scope=private_scope)
                return (204, None, {}) if result is None else (200, result, {"Cache-Control": "no-store"})

    async def _private_route(self, call):
        """私密空间的设置、解锁与授权。"""
        route, method, payload, token, csrf, ip, access, origin = (
            call.route, call.method, call.payload, call.token, call.csrf, call.ip, call.access, call.origin)
        if route == "/private/cache/session" and method == "POST":
            return 200, self.client_cache.private_session(token, access, payload.get("device"), payload.get("etags")), {}
        if route == "/private/cache/keys" and method == "POST":
            return 200, self.client_cache.private_keys(token, access, payload.get("device"), payload.get("etags")), {}
        if route == "/private/cache/check" and method == "POST":
            return 200, await self.client_cache.private_check(token, access, payload.get("etags")), {"Cache-Control": "no-store"}
        if route == "/private/cache/sync" and method == "POST":
            return 200, await self.client_cache.private_sync(token, access, payload.get("rules")), {"Cache-Control": "no-store"}
        if route == "/private/status" and method == "GET":
            return 200, self.private_space.status(token, origin), {}
        if route == "/private/passkeys" and method == "GET":
            self.private_space.require(token, access)
            return 200, self.passkeys.list(token, origin), {}
        if route.startswith("/private/passkeys/") and method == "POST":
            passkeys = self.private_space.passkeys
            if route == "/private/passkeys/unlock/options":
                return 200, passkeys.private_options(token, csrf, origin, ip), {}
            if route == "/private/passkeys/unlock/verify":
                return 200, await passkeys.private_unlock(token, csrf, payload.get("request_id"), payload.get("credential"), origin, ip), {}
        if route == "/private/setup" and method == "POST":
            return 201, await self.private_space.setup(token, csrf, payload["password"], payload.get("idle_seconds", self.private_space.DEFAULT_IDLE)), {}
        if route == "/private/unlock" and method == "POST":
            return 200, await self.private_space.unlock(token, csrf, payload["password"], ip), {}
        if route == "/private/lock" and method == "POST":
            self.private_space.lock(token, csrf, access)
            return 204, None, {}
        if route == "/private/activity" and method == "POST":
            return 200, self.private_space.activity(token, csrf, access,
                active=payload.get("active") is True, playing=payload.get("playing") is True), {}
        if route == "/private/settings" and method == "POST":
            return 200, await self.private_space.configure(token, csrf, access, payload.get("password"),
                payload.get("idle_seconds"), payload.get("new_password")), {}
        if route == "/private/transfer" and method == "POST":
            return 200, await self.private_space.transfer(token, csrf, access, payload["paths"],
                payload["destination"], payload["into"], payload.get("conflict", "rename")), {}

    async def _account_route(self, call):
        """登录会话与账号资料。"""
        route, method, payload, token, csrf, ip, user = call.route, call.method, call.payload, call.token, call.csrf, call.ip, call.user
        if method == "POST" and route == "/login":
            return self._login(await user.alogin(payload["username"], payload["password"], ip, bool(payload.get("remember"))))
        if method == "POST" and route == "/logout":
            user.accounts.sessions.require(token, csrf=csrf, mutation=True)
            user.logout(token)
            return 204, None, {"Set-Cookie": self._cookie("", expires=True)}
        if method == "GET" and route == "/me":
            return 200, {**user.me(token), **self.settings.public_config()}, {}
        if method == "GET" and route == "/sessions":
            return 200, user.list_sessions(token), {"Cache-Control": "no-store"}
        if method == "POST" and route == "/sessions/revoke-others":
            return 200, user.revoke_other_sessions(token, csrf), {}
        if method == "POST" and (revoking := re.fullmatch(r"/sessions/([0-9a-f]{16})/revoke", route)):
            user.revoke_session(token, csrf, revoking[1])
            return 204, None, {}
        if method == "POST" and route == "/password":
            await user.achange_password(token, csrf, payload["old_password"], payload["new_password"])
            return 204, None, {}
        if method == "POST" and route == "/profile":
            return 200, user.update_profile(token, csrf, payload.get("nickname")), {}
        if method == "POST" and route == "/email":
            return 200, await user.change_email(token, csrf, payload.get("password"), payload.get("email"), ip), {}
        if method == "POST" and route == "/avatar":
            return 200, user.set_avatar(token, csrf, payload.get("data")), {}
        if method == "POST" and route == "/avatar/delete":
            return 200, user.delete_avatar(token, csrf), {}

    async def _entries_route(self, call):
        """公开状态、回收站、同步、封面与上传。"""
        route, method, query, payload, token, csrf, user = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.user)
        if method == "GET" and route == "/public":
            return 200, await user.alist_public(token, limit=int(query["limit"][0]) if "limit" in query else None,
                cursor=query.get("cursor", [""])[0]), {}
        if method == "GET" and route == "/preview-assets":
            key = user._path(query.get("path", [""])[0])
            info = user.objects.head_object(user._scope(token), key)
            if self.media.kind(info):
                await self.media.ensure_metadata(user._scope(token), key)
            return 200, await user.preview_assets(token, key), {"Cache-Control": "no-store"}
        if method == "GET" and route == "/preview-list":
            return 200, await user.preview_list(token, query.get("path", [""])[0],
                                                    query.get("cursor", [None])[0] or None), {}
        if method == "POST" and route == "/public":
            paths = payload["paths"] if "paths" in payload else [payload["path"]]
            if not isinstance(paths, list):
                raise ValueError("paths 必须为数组")
            return 200, {"objects": await user.aset_public(token, csrf, paths, bool(payload["public"]), self._share_options(payload))}, {}
        if method == "GET" and route == "/trash":
            return 200, await user.alist_trash(token, limit=int(query["limit"][0]) if "limit" in query else None,
                cursor=query.get("cursor", [""])[0], original=query.get("original", [None])[0]), {}
        if method == "POST" and route == "/sync/list":
            return 200, await self.folder_sync.listing(token, csrf, payload), {"Cache-Control": "no-store"}
        if method == "POST" and route == "/sync/changes":
            return 200, await self.folder_sync.changes(token, csrf, payload), {"Cache-Control": "no-store"}
        if method == "POST" and route == "/sync/trash":
            return 200, await self.folder_sync.trash(token, csrf, payload), {"Cache-Control": "no-store"}
        if method == "POST" and route == "/trash":
            return 200, {"items": await user.trash(token, csrf, list(payload["paths"]))}, {}
        if method == "POST" and route == "/trash/restore":
            return 200, {"restored": user.restore_trash(token, csrf, list(payload["ids"]))}, {}
        if method == "POST" and route == "/trash/purge":
            ids = None if payload.get("all") else list(payload["ids"])
            return 200, {"purged": await user.purge_trash(token, csrf, ids)}, {}
        if method == "POST" and route == "/thumbnail":
            await user.set_thumbnail(token, csrf, payload["path"], payload.get("data"), str(payload.get("variant") or "thumb"),
                                     etag=payload.get("etag"), ticket=payload.get("ticket"))
            return 204, None, {}
        if method == "POST" and route == "/thumbnail/status":
            return 200, await user.objects.metadata.run_in_thread(user.thumbnail_status, token, payload.get("paths")), {"Cache-Control": "no-store"}
        if method == "POST" and route == "/thumbnail/claim":
            return 200, user.thumbnail_claim(token, csrf, payload["path"], str(payload["etag"]), bool(payload.get("force")),
                                             bool(payload.get("custom")), payload.get("ticket"), payload.get("takeover") is True), {"Cache-Control": "no-store"}
        if method == "POST" and route == "/thumbnail/release":
            user.thumbnail_release(token, csrf, payload["path"], str(payload["etag"]), str(payload["ticket"]), payload.get("variants"))
            return 204, None, {}
        if method == "POST" and route == "/thumbnail/fetch":
            data, mime = await user.thumbnail_fetch(token, csrf, payload.get("url"))
            return 200, data, {"Content-Type": mime, "Cache-Control": "no-store"}
        if method == "POST" and route == "/files/instant/probe":
            return 200, user.instant_probe(token, payload["path"], payload["size"]), {}
        if method == "POST" and route == "/files/instant":
            public = payload.get("public")
            return 200, user.instant_put(token, csrf, payload["path"], payload["size"], payload["fingerprint"],
                                              payload.get("content_type"), None if public is None else bool(public), **self._write_guard(payload)), {}
        if method == "POST" and route == "/uploads":
            return 201, await user.create_upload(token, csrf, payload["path"], payload.get("content_type")), {}
        upload_route = re.fullmatch(r"/uploads/([A-Za-z0-9_-]+)(/complete)?", route)
        if upload_route and method == "GET" and not upload_route.group(2):
            return 200, user.get_upload(token, upload_route.group(1)), {}
        if upload_route and method == "POST" and upload_route.group(2):
            public = payload.get("public")
            guard = self._write_guard(payload)
            return 200, await user.complete_upload(token, csrf, upload_route.group(1), list(payload["parts"]),
                                                        None if public is None else bool(public),
                                                        **guard), {}
        if upload_route and method == "DELETE" and not upload_route.group(2):
            await user.abort_upload(token, csrf, upload_route.group(1))
            return 204, None, {}

    async def _library_route(self, call):
        """媒体库、星标、歌单与 Telegram 绑定。"""
        route, method, query, payload, token, csrf, user, private = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.user, call.private)
        if method == "GET" and route == "/library":
            return 200, await user.library(token, query.get("view", [""])[0], query.get("cursor", [""])[0],
                                           int(query.get("limit", ["100"])[0]), query.get("q", [""])[0],
                                           query["folder"][0] if "folder" in query else None,
                                           query["album"][0] if "album" in query else None,
                                           query.get("collection", ["included"])[0]), {}
        if route == "/progress" and not private:
            if method == "GET":
                return 200, user.view_progress(token, query.get("etag", [""])[0]), {"Cache-Control": "no-store"}
            if method == "POST":
                return 200, user.save_view_progress(token, csrf, payload.get("items")), {"Cache-Control": "no-store"}
        if method == "GET" and route == "/progress/unfinished" and not private:
            return 200, await user.unfinished(token, query.get("view", ["recent"])[0], int(query.get("limit", ["12"])[0])), {"Cache-Control": "no-store"}
        if method == "GET" and route == "/library/albums":
            return 200, await user.library_albums(token, query.get("q", [""])[0], query.get("collection", ["included"])[0],
                                                   int(query.get("offset", ["0"])[0]), int(query.get("limit", ["2000"])[0]), query.get("snapshot", [""])[0]), {}
        if method == "GET" and route == "/library/folders":
            return 200, await user.library_folders(token, query.get("view", [""])[0], query.get("q", [""])[0], query.get("collection", ["included"])[0],
                                                   int(query.get("offset", ["0"])[0]), int(query.get("limit", ["2000"])[0]), query.get("snapshot", [""])[0]), {}
        if route == "/library/rules" and method == "GET" and not private:
            return 200, user.library_rules(token), {"Cache-Control": "no-store"}
        if route == "/library/policy" and not private:
            if method == "GET":
                return 200, await user.objects.metadata.run_in_thread(user.library_policy, token, query.get("path", [""])[0]), {"Cache-Control": "no-store"}
            if method == "POST":
                return 200, user.set_library_policy(token, csrf, payload.get("paths"), payload.get("policy")), {}
        if route.startswith("/telegram") and route in ("/telegram", "/telegram/link", "/telegram/unlink") and self.telegram_bot is not None:
            account = user.accounts.account_for_session(user._session(token, csrf=csrf, mutation=method != "GET"))
            if method == "GET" and route == "/telegram":
                return 200, self.telegram_bot.user_status(account.id), {"Cache-Control": "no-store"}
            if method == "POST" and route == "/telegram":
                return 200, self.telegram_bot.update_link(account.id, payload), {}
            if method == "POST" and route == "/telegram/link":
                return 200, self.telegram_bot.create_code(account.id), {"Cache-Control": "no-store"}
            if method == "POST" and route == "/telegram/unlink":
                self.telegram_bot.unlink(account.id)
                return 200, self.telegram_bot.user_status(account.id), {}
        if method == "POST" and route == "/star":
            return 200, await user.set_starred(token, csrf, payload.get("paths"), payload.get("starred", True)), {}
        if method == "GET" and route == "/starred":
            return 200, await user.starred(token, query.get("cursor", [""])[0], int(query.get("limit", ["100"])[0]),
                                           query.get("q", [""])[0], query.get("kind", [""])[0]), {"Cache-Control": "no-store"}
        if route == "/playlists" and method == "GET":
            return 200, await user.list_playlists(token), {"Cache-Control": "no-store"}
        if route == "/playlists" and method == "POST":
            return 201, await user.create_playlist(token, csrf, payload.get("name"), payload.get("paths")), {}
        if route == "/playlists/containing" and method == "POST":
            return 200, await user.playlists_containing(token, payload.get("paths")), {"Cache-Control": "no-store"}
        playlist_route = re.fullmatch(r"/playlists/(\d{1,12})(/delete|/share)?", route)
        if playlist_route and method == "POST" and playlist_route[2] == "/share":
            return 200, await user.share_playlist(token, csrf, int(playlist_route[1]), payload), {}
        playlist_share = re.fullmatch(r"/playlist-shares/([A-Za-z0-9_-]{8,64})/(status|save)", route)
        if playlist_share and playlist_share[2] == "status" and method == "GET":
            return 200, user.playlist_share_status(token, playlist_share[1]), {"Cache-Control": "no-store"}
        if playlist_share and playlist_share[2] == "save" and method == "POST":
            self._shared_playlist(playlist_share[1], payload.get("access"))
            return 200, await user.save_playlist_share(token, csrf, playlist_share[1], payload.get("destination", ""), payload.get("items")), {}
        if playlist_route and method == "GET" and not playlist_route[2]:
            return 200, await user.playlist(token, int(playlist_route[1]), query.get("cursor", [""])[0],
                                            int(query.get("limit", ["200"])[0])), {"Cache-Control": "no-store"}
        if playlist_route and method == "POST" and not playlist_route[2]:
            return 200, await user.update_playlist(token, csrf, int(playlist_route[1]), payload), {}
        if playlist_route and method == "POST" and playlist_route[2] == "/delete":
            await user.delete_playlist(token, csrf, int(playlist_route[1]))
            return 204, None, {}

    async def _browse_route(self, call):
        """搜索、列表、统计、媒体编辑、文件操作与访问密钥。"""
        route, method, query, payload, token, csrf, user, private = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.user, call.private)
        if method == "GET" and route == "/search":
            return 200, await user.search(token, query.get("q", [""])[0],
                query.get("cursor", [""])[0], int(query.get("limit", ["100"])[0]),
                public_only=query.get("public", ["0"])[0] == "1", kind=query.get("kind", [""])[0], prefix=query.get("prefix", [""])[0]), {}
        if method == "GET" and route == "/list":
            return 200, await user.list(token, prefix=query.get("prefix", [""])[0],
                                             cursor=query.get("cursor", [None])[0], limit=int(query.get("limit", ["1000"])[0]),
                                             public_only=query.get("public", ["0"])[0] == "1", kind=query.get("kind", [""])[0],
                                             include_folder_previews=query.get("previews", ["1"])[0] != "0"), {}
        if method == "POST" and route == "/folders/previews":
            return 200, await user.objects.metadata.run_in_thread(user.folder_previews, token, csrf, payload.get("paths")), {"Cache-Control": "no-store"}
        if method == "GET" and route == "/stats":
            return 200, await user.stats(token, query.get("prefix", [""])[0]), {"Cache-Control": "no-store"}
        if route.startswith("/archive/"):
            return await self._archive_route(user, method, route, query, payload, token, csrf, private)
        if route.startswith("/subtitles/") and not private and self.assistant is not None:
            return await self._subtitle_route(user, method, route, query, payload, token, csrf)
        if method == "POST" and route == "/media/size":
            return 200, user.set_media_size(token, csrf, payload), {}
        if route in ("/media/asset", "/media/import-files", "/media/info", "/media/lookup", "/media/fetch", "/media/preview", "/media/save", "/media/lyrics",
                     "/media/cover", "/media/edit", "/media/edit/jobs", "/media/edit/cancel"):
            return await self._media_route(user, method, route, query, payload, token, csrf)
        if method == "GET" and route == "/files/info":
            return 200, user.file_info(token, query.get("path", [""])[0]), {"Cache-Control": "no-store"}
        if method == "GET" and route == "/folders":
            return 200, await user.folders(token, prefix=query.get("prefix", [""])[0],
                cursor=query.get("cursor", [""])[0], limit=int(query.get("limit", ["50"])[0])), {}
        if method == "POST" and route == "/files/check":
            return 200, user.check_files(token, csrf, payload.get("paths", [])), {}
        if method == "POST" and route == "/folders":
            return 201, await user.folder(token, csrf, payload["path"]), {}
        if method == "POST" and route == "/delete":
            return 200, {"results": await user.delete(token, csrf, payload["paths"], bool(payload.get("recursive", False)))}, {}
        if method == "POST" and route in ("/move-checked", "/copy-checked"):
            return 200, await user.organize_files(token, csrf, payload.get("items"), copy=route == "/copy-checked"), {}
        if method == "POST" and route == "/move":
            if "items" in payload:
                return 200, await user.move_many(token, csrf, payload["items"], payload.get("conflict", "skip")), {}
            return 200, await user.move(token, csrf, payload["from"], payload["to"], payload.get("conflict", "skip")), {}
        if method == "POST" and route == "/copy":
            return 201, await user.copy(token, csrf, payload["from"], payload["to"]), {}
        if method == "GET" and route == "/clients":
            return 200, await user.alist_clients(token, limit=int(query["limit"][0]) if "limit" in query else None,
                cursor=int(query.get("cursor", ["0"])[0])), {}
        if method == "POST" and route == "/clients":
            return 201, user.create_client(token, csrf, payload["name"], payload.get("perms", "rw"), payload.get("prefix", "")), {}
        if method == "POST" and route == "/client-keys/disable":
            user.disable_client_key(token, csrf, payload["access_key_id"])
            return 204, None, {}
        if method == "POST" and route == "/client-keys/delete":
            user.delete_client_key(token, csrf, payload["access_key_id"])
            return 204, None, {}

    async def _assistant_user(self, method, route, query, payload, token, csrf, *, origin=None, ip=None):
        # 统一对话（文件助手设计 §37）：私密授权取自同一登录会话，涉及私密的对话在服务层校验（未解锁返回 423）。
        service = self.assistant
        no_store = {"Cache-Control": "no-store"}
        if route == "/config" and method == "GET":
            return 200, service.user_config(token), no_store
        if route == "/notice/ack" and method == "POST":
            service.ack_notice(token, csrf, private=payload.get("private") is True)
            return 204, None, {}
        if route == "/memories" and method == "GET":
            return 200, service.list_memories(token), no_store
        if route == "/memories/clear" and method == "POST":
            return 200, service.clear_memories(token, csrf), no_store
        memory = re.fullmatch(r"/memories/(\d{1,12})/delete", route)
        if memory and method == "POST":
            return 200, service.delete_memory(token, csrf, int(memory[1])), no_store
        if route == "/conversations" and method == "GET":
            return 200, service.list_conversations(token, cursor=query.get("cursor", [""])[0],
                                                   archived=query.get("archived", ["0"])[0] in ("1", "true")), no_store
        if route == "/conversations" and method == "POST":
            return 201, service.create_conversation(token, csrf, payload), no_store
        match = re.fullmatch(r"/conversations/([A-Za-z0-9_-]{4,40})(?:/(update|delete|messages|retry|share-link|export))?", route)
        if match and match[2] is None and method == "GET":
            return 200, service.conversation(token, match[1], before=int(query.get("before_seq", ["0"])[0])), no_store
        if match and match[2] == "update" and method == "POST":
            return 200, service.update_conversation(token, csrf, match[1], payload), no_store
        if match and match[2] == "delete" and method == "POST":
            service.delete_conversation(token, csrf, match[1])
            return 204, None, {}
        if match and match[2] == "messages" and method == "POST":
            return 201, await service.send(token, csrf, match[1], payload), no_store
        if match and match[2] == "retry" and method == "POST":
            return 201, await service.retry(token, csrf, match[1], payload), no_store
        if match and match[2] == "export" and method == "GET":
            # 下载对话的明文留痕；涉及私密的对话由服务层要求已解锁（423）。审计只记格式与消息数。
            fmt = query.get("format", ["markdown"])[0]
            name, content_type, content, count = service.export_conversation(token, match[1], fmt, query.get("tz", [""])[0][:64])
            session = self.admin.accounts.sessions.peek(token)
            try:
                self.audit.record("assistant.conversation.export", actor_type=session.role if session else "user",
                                  actor=session.username if session else None, ok=True, target=match[1],
                                  detail={"format": fmt, "messages": count}, ip=ip)
            except Exception:
                pass
            return 200, content, {"Content-Type": content_type, "Cache-Control": "no-store",
                                  "Content-Disposition": f"attachment; filename=\"conversation.{'md' if fmt == 'markdown' else 'json'}\"; filename*=UTF-8''{quote(name, safe='')}"}
        if match and match[2] == "share-link" and method == "GET":
            return 200, service.share_link(token, match[1], query.get("path", [""])[0]), no_store
        match = re.fullmatch(r"/runs/([A-Za-z0-9_-]{4,40})/(stop|client-results|unsteer)", route)
        if match and method == "POST":
            if match[2] == "stop":
                service.stop(token, csrf, match[1])
            elif match[2] == "unsteer":
                await service.unsteer(token, csrf, match[1], payload)
            else:
                service.client_result(token, csrf, match[1], payload)
            return 204, None, {}
        match = re.fullmatch(r"/scope-requests/([A-Za-z0-9_-]{4,40})/(confirm|reject)", route)
        if match and method == "POST":
            return 200, await service.decide_scope(token, csrf, match[1], match[2] == "confirm"), no_store
        match = re.fullmatch(r"/actions/([A-Za-z0-9_-]{4,40})/media/(\d{1,3})/(\d{1,3})", route)
        if match and method == "GET":
            data, content_type = await service.action_media(token, match[1], int(match[2]), int(match[3]), full=query.get("full", [""])[0] == "1")
            return 200, data, {"Content-Type": content_type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
                               "Content-Security-Policy": "sandbox"}
        match = re.fullmatch(r"/actions/([A-Za-z0-9_-]{4,40})/text/(\d{1,3})", route)
        if match and method == "GET":
            return 200, await service.action_text(token, match[1], int(match[2])), no_store
        match = re.fullmatch(r"/actions/([A-Za-z0-9_-]{4,40})(?:/(items|confirm|reject|cancel|undo))?", route)
        if match and match[2] is None and method == "GET":
            return 200, service.action_detail(token, match[1]), no_store
        if match and match[2] == "items" and method == "GET":
            offset = query.get("offset", ["0"])[0]
            return 200, service.action_items(token, match[1], int(offset) if offset.isdigit() else 0), no_store
        if match and match[2] in ("confirm", "reject") and method == "POST":
            return 200, await service.decide_action(token, csrf, match[1], match[2] == "confirm", payload,
                                                    origin=origin, ip=ip), no_store
        if match and match[2] == "cancel" and method == "POST":
            return 200, service.cancel_action(token, csrf, match[1]), no_store
        if match and match[2] == "undo" and method == "POST":
            return 200, await service.undo_action(token, csrf, match[1]), no_store
        if route == "/attachments/stats" and method == "GET":
            return 200, service.attachment_stats(token), no_store
        if route == "/attachments/discard-pending" and method == "POST":
            return 200, service.discard_pending_attachments(token, csrf), no_store
        match = re.fullmatch(r"/attachments/([0-9a-f]{32})/(thumbnails|discard|save)", route)
        if match and method == "POST":
            if match[2] == "thumbnails":
                await service.attachment_thumbnail(token, csrf, match[1], payload.get("data"), str(payload.get("variant") or "thumb"))
                return 204, None, {}
            if match[2] == "discard":
                service.discard_attachment(token, csrf, match[1])
                return 204, None, {}
            return 200, service.save_attachment(token, csrf, match[1], payload), no_store
        match = re.fullmatch(r"/conversations/([A-Za-z0-9_-]{4,40})/snapshots", route)
        if match and method == "POST":
            return 201, service.upload_snapshot(token, csrf, match[1], payload), no_store
        raise NotFoundError("资源不存在")

    async def _subtitle_route(self, user, method, route, query, payload, token, csrf):
        """字幕翻译（assistant/subtitles.py）。只提供给普通空间。"""
        service, no_store = self.assistant.subtitles, {"Cache-Control": "no-store"}
        scope = user._scope(token, csrf=csrf, mutation=method != "GET")
        path = lambda source: user._path(source) if source else ""
        if route == "/subtitles/options" and method == "GET":
            return 200, service.options(token), no_store
        if route == "/subtitles/estimate" and method == "GET":
            return 200, await service.estimate(token, scope, path(query.get("path", [""])[0]), query.get("asset", [""])[0]), no_store
        if route == "/subtitles/jobs" and method == "GET":
            return 200, {"jobs": service.jobs(token, scope, path(query.get("path", [""])[0]))}, no_store
        if route == "/subtitles/translate" and method == "POST":
            return 202, await service.start(token, csrf, scope, path(payload.get("path", "")), payload), no_store
        match = re.fullmatch(r"/subtitles/jobs/([0-9a-f]{24})/(cancel|resume)", route)
        if match and method == "POST":
            return 200, service.control(token, csrf, match[1], match[2]), no_store
        raise NotFoundError("资源不存在")

    async def _media_route(self, user, method, route, query, payload, token, csrf):
        """媒体元数据（media/service.py）：文件信息、在线查找、读取与保存候选、内嵌歌词与字幕。
        私密空间走 /private 前缀，范围与授权来自当前解锁的私密会话。"""
        # 查找、读取候选会访问第三方，按修改操作要求 CSRF；封面预览图是 <img> 的 GET 请求，凭只发给本人的候选令牌读取。
        scope = user._scope(token, csrf=csrf, mutation=method != "GET")
        no_store = {"Cache-Control": "no-store"}
        source = payload if method == "POST" else {key: values[0] for key, values in query.items()}
        if route == "/media/edit/jobs" and method == "GET":
            return 200, {"jobs": self.media.editor.status(scope, source.get("ids", "").split(","))}, no_store
        if route == "/media/edit/cancel" and method == "POST":
            return 200, self.media.editor.cancel(scope, source.get("id")), no_store
        path = user._path(source.get("path", ""))
        if route == "/media/asset" and method == "GET":
            data, mime, _ = await user.objects.file_metadata.read_asset(scope, path, source.get("id", ""))
            return 200, data, {"Content-Type": mime, **no_store, "X-Content-Type-Options": "nosniff"}
        if route == "/media/import-files" and method == "GET":
            return 200, await user.objects.metadata.run_in_thread(user.objects.related_media_files, scope, path), no_store
        if route == "/media/edit":
            if method == "GET":
                return 200, await self.media.editor.info(scope, path), no_store
            if method == "POST":
                return 202, await self.media.editor.start(scope, path, payload), no_store

        def text_response(value, mime):
            return 200, value.encode("utf-8"), {"Content-Type": mime, **no_store, "X-Content-Type-Options": "nosniff"}

        if route == "/media/info" and method == "GET":
            return 200, await self.media.info(scope, path), no_store
        if route == "/media/lookup" and method == "POST":
            only = payload.get("providers")
            only = [item for item in only if isinstance(item, str)][:20] if isinstance(only, list) else None
            overrides = payload.get("query") if isinstance(payload.get("query"), dict) else None
            return 200, await self.media.lookup(scope, path, str(payload.get("want", "")), overrides, only), no_store
        if route == "/media/fetch" and method == "POST":
            fetched = await self.media.fetch(scope, path, str(payload.get("token", "")))
            if fetched.data is not None:
                return 200, fetched.data, {"Content-Type": fetched.mime or "application/octet-stream", **no_store}
            return 200, {"text": fetched.text, "format": fetched.format, "name": fetched.name}, no_store
        if route == "/media/preview" and method == "GET":
            data, mime = await self.media.preview(scope, path, source.get("token", ""))
            return 200, data, {"Content-Type": mime, "Cache-Control": "private, max-age=600"}
        if route == "/media/save" and method == "POST":
            language = payload.get("language")
            return 201, await self.media.save(scope, path, str(payload.get("token", "")), language=language if language else None,
                                              overwrite=payload.get("overwrite") is True), no_store
        if route == "/media/lyrics" and method == "GET":
            return text_response(await self.media.embedded_lyrics(scope, path, source.get("etag", ""), background=source.get("background") == "1"), "text/plain; charset=utf-8")
        if route == "/media/cover" and method == "GET":
            data, mime = await self.media.embedded_cover(scope, path, source.get("etag", ""), background=source.get("cover_read") == "1")
            return 200, data, {"Content-Type": mime, **no_store}
        raise NotFoundError("资源不存在")

    async def _archive_route(self, user, method, route, query, payload, token, csrf, private):
        """在线解压（extract.py）：预览压缩包、开始解压、查看与取消任务。私密空间走 /private 前缀，按当前解锁授权读写。"""
        scope = user._scope(token, csrf=csrf, mutation=method != "GET")
        account = user.accounts.account_for_session(user._session(token))
        no_store = {"Cache-Control": "no-store"}

        def destination(value):
            if not isinstance(value, str):
                raise ValueError("保存位置不正确")
            if private:
                return user._path(value or PRIVATE_PREFIX, directory=True)
            return user._path(value, directory=True) if value else ""

        def password():
            value = payload.get("password")
            if value is not None and (not isinstance(value, str) or len(value) > 1024):
                raise ValueError("密码不正确")
            return value or None

        def source():
            path = payload.get("path")
            if not isinstance(path, str):
                raise ValueError("请选择一个压缩包文件")
            volumes = payload.get("volumes")
            if volumes is not None:
                if (not isinstance(volumes, list) or not 1 <= len(volumes) <= MAX_VOLUMES
                        or any(not isinstance(part, str) for part in volumes)):
                    raise ValueError(f"请选择一套压缩包分卷，一次最多 {MAX_VOLUMES} 卷")
                volumes = [user._path(part) for part in volumes]
            return user._path(path), volumes

        if route == "/archive/inspect" and method == "POST":
            target = payload.get("destination")
            path, volumes = source()
            return 200, await self.archives.inspect(scope, path, None if target is None else destination(target), password(), volumes=volumes), no_store
        if route == "/archive/browse" and method == "POST":
            return 200, await self.archives.browse(scope, user._path(payload.get("path", ""))), no_store
        if route == "/archive/extract" and method == "POST":
            path, volumes = source()
            return 201, await self.archives.start(account.id, scope, path, destination(payload.get("destination", "")),
                                                  password(), payload.get("conflict", "rename"), payload.get("keep_archive", True),
                                                  payload.get("entries"), volumes=volumes), no_store
        if route == "/archive/compress" and method == "POST":
            # 在线压缩：把所选文件与文件夹打包成 ZIP 保存到网盘（默认放在第一项所在的文件夹）。
            roots, files, total = await user.archive_totals(token, payload.get("paths"))
            folder = destination(payload["destination"]) if payload.get("destination") is not None else roots[0][:roots[0].rstrip("/").rfind("/") + 1]
            if any(root.endswith("/") and folder.startswith(root) for root in roots):
                raise ValueError("压缩包不能保存到要压缩的文件夹里面")
            name = payload.get("name")
            if not isinstance(name, str) or not name.strip() or "/" in name or "\\" in name or len(name.encode()) > 220 or any(ord(c) < 32 for c in name):
                raise ValueError("压缩包名称不正确")
            name = name.strip()
            if not name.lower().endswith(".zip"):
                name += ".zip"
            _, entries = await user.archive(token, payload.get("paths"))
            return 201, await self.archives.compress(account.id, scope, folder + name, lambda: entries, files, total,
                                                     payload.get("compression", "deflate") == "deflate", paths=roots), no_store
        if route == "/archive/jobs" and method == "GET":
            ids = [value for value in query["ids"][0].split(",") if value] if "ids" in query else None
            return 200, {"jobs": await self.archives.list(account.id, scope, ids)}, no_store
        action = re.fullmatch(r"/archive/jobs/([0-9a-f]{16})/(cancel|retry)", route)
        if action:
            if action[2] == "cancel" and method == "POST":
                return 200, await self.archives.cancel_for_scope(account.id, scope, action[1]), no_store
            if action[2] == "retry" and method == "GET":
                return 200, await self.archives.retry_plan(account.id, scope, action[1]), no_store
        raise NotFoundError("资源不存在")
