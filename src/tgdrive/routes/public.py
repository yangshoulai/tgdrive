"""公开分享：访客页面、直链、歌单与链接预览。"""

from __future__ import annotations

import re
from urllib.parse import quote

from ..archive import stream_zip
from ..authn import TooManyAttempts, verify_password
from ..errors import NotFoundError, NotReadyError, ShareExpiredError
from ..objects import Scope
from .common import SharePasswordRequired, log


class PublicRoutes:
    async def _public_route(self, call):
        """访客接口：分享信息、解锁与文件夹浏览。"""
        method, path, query, payload, token, ip, user, access = call.method, call.path, call.query, call.payload, call.token, call.ip, call.user, call.access
        if path == "/api/public/v1/config" and method == "GET":
            return 200, self.settings.public_config(), {}
        elif re.fullmatch(r"/api/public/v1/objects/[A-Za-z0-9_-]+/(preview-assets|asset)", path) and method == "GET":
            share_token = path.split("/")[5]
            def authorize():
                current, password = self._public_share(share_token)
                if current.key.endswith("/"):
                    raise NotFoundError("资源不存在")
                if password and not self.share_access.check(share_token, password, query.get("access", [None])[0]):
                    raise SharePasswordRequired("password required")
                return current
            info = authorize()
            scope = Scope(info.bucket_id, authorize=authorize)
            if path.endswith("/asset"):
                data, mime, _ = await user.objects.file_metadata.read_asset(scope, info.key, query.get("id", [""])[0])
                return 200, data, {"Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
            media = await self.media.info(scope, info.key) if self.media.kind(info) else None
            # 分享页只需要播放器显示的标签，不返回来源配置、外部条目编号等内部信息。
            tags = {name: media.get(name) for name in ("title", "artist", "album", "album_artist", "track", "year", "genre", "duration")} if media else None
            return 200, {"assets": await user.objects.apreview_assets(scope, info.key), "tags": tags}, {"Cache-Control": "no-store"}
        elif re.fullmatch(r"/api/public/v1/objects/[A-Za-z0-9_-]+/unlock", path) and method == "POST":
            token = path.split("/")[5]
            info, password_hash = self._public_share(token)
            limiter, key = user.accounts.sessions, f"share:{token}|{ip or '-'}"
            def check_attempts():
                if limiter.is_rate_limited(key):
                    raise TooManyAttempts("too many attempts")
            check_attempts()
            if not password_hash or not await user.accounts.password_work.run(verify_password, str(payload.get("password", "")), password_hash, before=check_attempts):
                limiter.record_failure(key)
                raise ValueError("访问密码不正确")
            _, current_hash = self._public_share(token)
            if current_hash != password_hash:
                raise ValueError("分享设置已更改，请重新输入访问密码")
            access, expires = self.share_access.grant(token, password_hash)
            return 200, {"access": access, "expires_at": expires}, {}
        elif (shared_playlist := re.fullmatch(r"/api/public/v1/playlists/([A-Za-z0-9_-]+)(/unlock|/items/([0-9a-f]{20})/assets)?", path)):
            return await self._public_playlist(method, shared_playlist, query, payload, ip)
        elif path.startswith("/api/public/v1/objects/") and method == "GET":
            token = path[len("/api/public/v1/objects/"):]
            info, password_hash = self._public_share(token)
            if password_hash and not self.share_access.check(token, password_hash, query.get("access", [None])[0]):
                return 200, {"token": token, "password_required": True}, {}
            sharer = user.accounts.sharer(info.bucket_id)
            sharer = {"nickname": sharer["nickname"], "avatar_version": sharer["avatar_version"]} if sharer else None
            if info.key.endswith("/"):
                if not info.public_browse:
                    # 只提供直链的文件夹：分享页只说明情况，不给出文件夹名、分享者和时间。
                    return 200, {"token": info.public_token, "kind": "folder", "browse": False, "name": "", "password_required": False,
                                 "modified_at": 0, "public_at": None, "expires_at": None, "sharer": None}, {}
                return 200, {"token": info.public_token, "kind": "folder", "name": info.key.rstrip("/").rsplit("/", 1)[-1],
                             "password_required": False, "modified_at": info.modified_at, "public_at": info.public_at,
                             "expires_at": info.public_expires_at, "sharer": sharer}, {}
            thumbnails = user.objects.file_thumbnail_versions([info])[(info.bucket_id, info.key)]
            dimensions = user.objects.media_sizes([info.blob_uuid]).get(info.blob_uuid or "")
            return 200, {"token": info.public_token, "kind": "file", "name": info.key.rsplit("/", 1)[-1], "size": info.size,
                         "content_type": info.content_type, "etag": info.etag, "password_required": False,
                         **user.objects.thumbnail_fields(thumbnails),
                         **({"dimensions": {"width": dimensions[0], "height": dimensions[1]}} if dimensions else {}),
                         "modified_at": info.modified_at, "public_at": info.public_at,
                         "expires_at": info.public_expires_at, "sharer": sharer}, {}
        elif re.fullmatch(r"/api/public/v1/folders/[A-Za-z0-9_-]+/(list|preview-assets|asset)", path) and method == "GET":
            token = path.split("/")[5]
            info, password_hash = self._public_share(token)
            if password_hash and not self.share_access.check(token, password_hash, query.get("access", [None])[0]):
                raise SharePasswordRequired("password required")
            if path.endswith(("/preview-assets", "/asset")):
                root, file = user.objects.public_folder_file(token, query.get("path", [""])[0])
                def authorize():
                    current, password = self._public_share(token)
                    if password and not self.share_access.check(token, password, query.get("access", [None])[0]):
                        raise SharePasswordRequired("password required")
                    user.objects.public_folder_file(token, query.get("path", [""])[0])
                scope = Scope(root.bucket_id, prefix=root.key, authorize=authorize)
                if path.endswith("/asset"):
                    data, mime, _ = await user.objects.file_metadata.read_asset(scope, file.key, query.get("id", [""])[0])
                    return 200, data, {"Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
                if self.media.kind(file):
                    await self.media.ensure_metadata(scope, file.key)
                return 200, await user.objects.apreview_assets(scope, file.key), {"Cache-Control": "no-store"}
            return 200, await user.objects.list_public_folder(
                token, query.get("path", [""])[0], query.get("cursor", [None])[0] or None, int(query.get("limit", ["200"])[0]),
                query.get("kind", [""])[0]), {}
        return None

    @staticmethod
    def _share_options(payload):
        return {name: payload[name] for name in ("expires_at", "password", "browse") if name in payload}

    def _shared_playlist(self, token: str, access: str | None):
        """分享的歌单行；有访问密码时校验访问凭证（凭证按「playlist:令牌」签发，与文件分享的令牌互不通用）。"""
        if not self.user.accounts.keystore.unlocked:
            raise NotReadyError("system is locked")
        row = self.user.playlists.public(token)
        if row["share_password"] and not self.share_access.check(f"playlist:{token}", row["share_password"], access):
            raise SharePasswordRequired("password required")
        return row

    async def _public_playlist(self, method, match, query, payload, ip):
        token, action = match[1], match[2] or ""
        user = self.user
        if action == "/unlock" and method == "POST":
            if not user.accounts.keystore.unlocked:
                raise NotReadyError("system is locked")
            row = user.playlists.public(token)
            limiter, key = user.accounts.sessions, f"share:playlist:{token}|{ip or '-'}"
            def check_attempts():
                if limiter.is_rate_limited(key):
                    raise TooManyAttempts("too many attempts")
            check_attempts()
            if not row["share_password"] or not await user.accounts.password_work.run(
                    verify_password, str(payload.get("password", "")), row["share_password"], before=check_attempts):
                limiter.record_failure(key)
                raise ValueError("访问密码不正确")
            if user.playlists.public(token)["share_password"] != row["share_password"]:
                raise ValueError("分享设置已更改，请重新输入访问密码")
            access, expires = self.share_access.grant(f"playlist:{token}", row["share_password"])
            return 200, {"access": access, "expires_at": expires}, {}
        if method != "GET":
            raise NotFoundError("接口不存在")
        access = query.get("access", [None])[0]
        if action.endswith("/assets"):
            row = self._shared_playlist(token, access)
            item = user.playlists.public_item(row, match[3])
            def authorize():
                current = self._shared_playlist(token, access)
                user.playlists.public_item(current, match[3])
            scope = Scope(row["bucket_id"], authorize=authorize)
            await self.media.ensure_metadata(scope, item["key"])
            assets = await user.objects.apreview_assets(scope, item["key"])
            # 歌词、字幕附件只给出名称与类型，地址按序号读取，不暴露存放路径。
            return 200, [{**{name: value for name, value in asset.items() if name != "path"}, "path": f"{match[3]}/{index}"}
                         for index, asset in enumerate(assets)], {"Cache-Control": "no-store"}
        try:
            row = self._shared_playlist(token, access)
        except SharePasswordRequired:
            return 200, {"token": token, "password_required": True}, {"Cache-Control": "no-store"}
        def read():
            items = user.public_playlist_items(row)
            sharer = user.accounts.sharer(row["bucket_id"])
            return {"token": token, "password_required": False, "name": row["name"], "shared_at": row["share_at"],
                    "updated_at": row["updated_at"], "expires_at": row["share_expires_at"], "download": bool(row["share_download"]),
                    "save": bool(row["share_save"]), "items": items, "duration": sum((item.get("media") or {}).get("duration") or 0 for item in items),
                    "sharer": {"nickname": sharer["nickname"], "avatar_version": sharer["avatar_version"]} if sharer else None}
        return 200, await user.objects.metadata.run_in_thread(read), {"Cache-Control": "no-store"}

    async def _playlist_media(self, send, method, match, query, headers):
        """分享歌单里的歌曲、封面、歌词附件与分享者头像。都按当前歌单内容校验：歌曲移出歌单、关闭分享或改了密码后立即失效。"""
        token = match[1]
        row = self._shared_playlist(token, query.get("access", [None])[0])
        objects = self.user.objects
        if match[2] == "avatar":
            sharer = self.user.accounts.sharer(row["bucket_id"])
            if sharer is None or not sharer["avatar_version"]:
                raise NotFoundError("头像不存在")
            data, mime, etag = self.user.accounts.avatar(int(sharer["user_id"]))
            await self._send_thumbnail(send, headers, data, mime, etag, self._avatar_cache_control(query))
            return
        item = objects._object(self.user.playlists.public_item(row, match[3]))
        scope = Scope(row["bucket_id"])
        if match[5] is not None:
            assets = await objects.apreview_assets(scope, item.key)
            index = int(match[5])
            if index >= len(assets):
                raise NotFoundError("附件不存在")
            def authorize():
                current = self._shared_playlist(token, query.get("access", [None])[0])
                self.user.playlists.public_item(current, match[3])
            data, mime, etag = await objects.file_metadata.read_asset(Scope(row["bucket_id"], authorize=authorize), item.key, assets[index]["id"])
            await self._send_thumbnail(send, headers, data, mime, etag, "no-store")
            return
        elif "thumbnail" in query:
            data, mime, etag = await objects.read_thumbnail(item, query["thumbnail"][0])
            await self._send_thumbnail(send, headers, data, mime, etag, "public, no-cache")
            return
        if query.get("download", ["0"])[0] == "1" and not row["share_download"]:
            raise PermissionError("分享者没有允许下载这个歌单里的歌曲")
        await self._stream_object(send, method, item, lambda start, end: objects.get_object(scope, item.key, start, end),
                                  query, headers, "public, no-cache")

    def _public_share(self, token: str):
        """返回 (info, 密码哈希)。过期抛 ShareExpiredError，不存在抛 NotFoundError。"""
        if not self.user.accounts.keystore.unlocked:
            raise NotReadyError("system is locked")
        row = self.user.objects.public_row(token)
        info = self.user.objects.resolve_public(token)
        return info, row["public_password"]

    @staticmethod
    def _card_size(size: int) -> str:
        value = float(size)
        for unit in ("B", "KB", "MB", "GB", "TB"):
            if value < 1024 or unit == "TB":
                return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
            value /= 1024
        return ""

    @staticmethod
    def _card_cover(thumbnails) -> str | None:
        """链接预览用的封面规格：优先预览大图；没有封面时为 None（保留站点默认卡片）。"""
        return next((name for name in ("poster", "grid", "thumb") if name in (thumbnails or ())), None)

    async def _share_card(self, path: str) -> dict | None:
        """分享链接的预览卡片（Open Graph）：标题用分享名，封面取分享内容自己的封面。

        与分享页同一权限边界：设了访问密码、已过期、已失效或系统未解锁时，只给出通用标题，不透露名称、分享者与封面。"""
        match = re.fullmatch(r"/(s|m)/([A-Za-z0-9_-]{8,64})/?", path)
        if not match:
            return None
        kind, token = match.groups()
        page = f"/{kind}/{token}"
        noun = "歌单" if kind == "m" else "分享"

        def read() -> dict | None:
            if not self.user.accounts.keystore.unlocked:
                return None
            try:
                if kind == "m":
                    row = self.user.playlists.public(token)
                    password = row["share_password"]
                else:
                    row = self.user.objects.public_row(token)
                    info = self.user.objects.resolve_public(token)
                    password = row["public_password"]
            except ShareExpiredError:
                # 令牌无效时不把请求路径写回页面（og:url 保持站点首页）。
                return {"title": "这个链接已过期", "description": "分享者设置的有效期已过。"}
            except NotFoundError:
                return {"title": "这个链接已失效", "description": "分享者可能已关闭分享，或链接输入有误。"}
            if password:
                return {"title": f"受密码保护的{noun}", "description": "输入访问密码后即可查看。", "path": page}
            if kind == "s" and info.key.endswith("/") and not info.public_browse:
                return {"title": "这个文件夹不提供浏览", "description": "分享者只提供其中文件的直接链接。", "path": page}
            sharer = self.user.accounts.sharer(row["bucket_id"])
            by = f"{sharer['nickname']} 分享的" if sharer else "分享的"
            if kind == "m":
                items = self.user.public_playlist_items(row)
                seconds = int(sum((item.get("media") or {}).get("duration") or 0 for item in items))
                length = f"{seconds // 3600} 小时 {seconds % 3600 // 60} 分钟" if seconds >= 3600 else f"{seconds // 60} 分钟" if seconds >= 60 else ""
                cover = next(((item["id"], variant) for item in items if (variant := self._card_cover(item.get("thumbnails")))), None)
                return {"title": row["name"], "path": page,
                        "description": " · ".join(part for part in (f"{by}歌单", f"{len(items)} 首", length) if part),
                        "image": f"/api/public/v1/playlists/{token}/items/{cover[0]}/content?thumbnail={cover[1]}" if cover else None}
            name = info.key.rstrip("/").rsplit("/", 1)[-1]
            if info.key.endswith("/"):
                return {"title": name, "description": f"{by}文件夹", "path": page}
            variant = self._card_cover(self.user.objects.thumbnail_fields(
                self.user.objects.file_thumbnail_versions([info])[(info.bucket_id, info.key)])["thumbnails"])
            media = (info.content_type or "").split("/", 1)[0]
            return {"title": name, "path": page, "description": f"{by}文件 · {self._card_size(info.size)}",
                    "image": f"/p/{token}/{quote(name)}?thumbnail={variant}" if variant else None, "large": media in ("image", "video")}

        try:
            return await self.user.objects.metadata.run_in_thread(read)
        except Exception:
            # 预览信息只是锦上添花：读取出错时照常返回页面，使用站点默认卡片。
            log.exception("share card failed for %s", page)
            return None

    async def _public_content(self, send, method, path, query, headers):
        # 文件分享：/p/<token> 与 /p/<token>/<文件名> 等价，文件名只用于让链接更易读。
        # 文件夹分享：/p/<token>/<文件夹内的相对路径> 指向其中的某个文件。
        token, _, rest = path[len("/p/"):].partition("/")
        info, password_hash = self._public_share(token)
        if password_hash and not self.share_access.check(token, password_hash, query.get("access", [None])[0]):
            raise SharePasswordRequired("password required")
        root = info
        if info.key.endswith("/"):
            root, info = self.user.objects.public_folder_file(token, rest)
        if "thumbnail" in query:
            # 缩略图沿用分享的权限边界（密码、目录范围、账号状态），不计入下载次数。
            data, mime, etag = await self.user.objects.read_thumbnail(info, query["thumbnail"][0])
            await self._send_thumbnail(send, headers, data, mime, etag, "public, no-cache")
            return

        def opener(start, end):
            # 从头开始的完整读取计为一次下载；Range 续传与预览拖动不重复计数。
            if start == 0:
                self.user.objects.count_public_download(root.bucket_id, root.key)
            return self.user.objects.get_object(Scope(info.bucket_id), info.key, start, end)
        # 允许 CDN/浏览器存储，但每次使用前必须回源验证（ETag → 304）。关闭分享后回源即得到 404，链接立即失效。
        await self._stream_object(send, method, info, opener, query, headers, "public, no-cache")

    async def _public_folder_download(self, send, token, form):
        root, password_hash = self._public_share(token)
        access = form.get("access", [None])[0]
        if password_hash and not self.share_access.check(token, password_hash, access):
            raise SharePasswordRequired("password required")
        if not root.key.endswith("/"):
            raise NotFoundError("not a shared folder")
        objects = self.user.objects
        relative = objects._public_relative(form.get("path", [""])[0])
        if relative and not relative.endswith("/"):
            relative += "/"
        prefix, scope = root.key + relative, Scope(root.bucket_id, root.key, "ro")
        selected = list(dict.fromkeys(form.get("files", [])))
        all_files = form.get("all", ["0"])[0] == "1"
        if not all_files and (not selected or len(selected) > 1000):
            raise ValueError("请选择 1 至 1000 个文件")
        keys = []
        for path in selected:
            path = objects._public_relative(path)
            if not path.startswith(relative) or not path[len(relative):] or "/" in path[len(relative):] or "\\" in path:
                raise ValueError("只能选择当前分享目录中的文件")
            keys.append(root.key + path)
        # 所选文件预先校验，避免请求包含不存在的文件时生成不完整下载。
        chosen = None if all_files else await objects.metadata.run_in_thread(
            lambda: [objects.head_object(scope, key) for key in keys])

        async def files():
            if chosen is not None:
                for info in chosen:
                    yield info
                return
            cursor = None
            while True:
                page = await objects.metadata.run_in_thread(lambda: objects.list_objects(scope, prefix, "/", cursor, 200))
                for info in page.objects:
                    if info.key != prefix and not info.key.endswith("/"):
                        yield info
                if not page.next_cursor:
                    return
                cursor = page.next_cursor

        async def entries():
            found = False
            async for info in files():
                current, current_hash = self._public_share(token)
                if (current.bucket_id, current.key) != (root.bucket_id, root.key):
                    raise NotFoundError("shared folder changed")
                if current_hash and not self.share_access.check(token, current_hash, access):
                    raise SharePasswordRequired("password required")
                actual, stream = await objects.get_object(scope, info.key)
                if not found:
                    objects.count_public_download(root.bucket_id, root.key)
                    found = True
                yield actual.key[len(prefix):], actual.size, actual.modified_at, stream
            if not found:
                raise ValueError("当前目录没有可下载的文件")

        name = (prefix.rstrip("/").rsplit("/", 1)[-1] or "files") + ".zip"
        await self._send_stream(send, 200, {"Content-Type": "application/zip", "Cache-Control": "no-store",
            "Content-Disposition": f"attachment; filename=\"files.zip\"; filename*=UTF-8''{quote(name, safe='')}",
            "X-Content-Type-Options": "nosniff"}, stream_zip(entries()), "GET")
