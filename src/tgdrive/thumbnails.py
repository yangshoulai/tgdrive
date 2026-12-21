"""封面（代码里称缩略图）的协调：服务端不生成封面，只为客户端发放生成权、保存结果。

网页与桌面端在上传后、或浏览到缺封面的文件时，在浏览器里生成三种规格并上传（web/src/thumbnails.ts、
web/src/user/thumbnail-backfill.ts）。生成权（claim）保证同一份内容同一时间只由一个页面生成；用户指定的封面
（上传图片、图片地址、播放器当前画面）用自定义生成权，覆盖已有封面。生成权只在进程内存中，超时自动失效。
"""

from __future__ import annotations

import asyncio
import re
import secrets
import time
from dataclasses import dataclass, replace

from .filekinds import kind_of
from .library import book_type
from .objects import PRIVATE_PREFIX, ObjectInfo, Scope


MIB = 1024 * 1024
# 浏览器生成期间每 30 秒续期一次；页面关闭后最长 90 秒交还。
CLIENT_TIMEOUT = 90
# 自定义缩略图可以填写图片地址，由服务器经受控出站客户端读取原始字节，交给网页缩放。
FETCH_LIMIT = 50 * MIB
FETCH_TIMEOUT = 30


def source_kind(info: ObjectInfo) -> str | None:
    """可以由客户端生成封面的文件类型。"""
    kind = kind_of(info.key, info.content_type)
    if not info.blob_uuid or not info.size or info.key.endswith("/"):
        return None
    if book_type(info.key, info.content_type):
        return "book"
    return kind if kind in ("image", "video", "audio") else None


def image_mime(data: bytes) -> str | None:
    """按文件头判断图片类型；不信任来源声明的 Content-Type，也不在服务端解码。"""
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:2] == b"BM" and len(data) > 26:
        return "image/bmp"
    if data[4:8] == b"ftyp" and data[8:12] in (b"avif", b"avis"):
        return "image/avif"
    return None


@dataclass
class _Lease:
    info: ObjectInfo
    token: str
    until: float
    custom: bool = False


class ThumbnailService:
    """生成权与自定义封面；不读取文件内容、不调用解码器。"""

    def __init__(self, accounts, objects, resources):
        self.accounts, self.objects, self.resources = accounts, objects, resources
        self.metadata = objects.metadata
        objects.thumbnail_service = self
        self._leases: dict[str, _Lease] = {}
        self._fetches = asyncio.Semaphore(2)
        self._http = None

    def start(self):
        pass

    async def stop(self):
        self._leases.clear()

    @staticmethod
    def _eligible(info):
        return source_kind(info) is not None and (not info.key.startswith(".tgdrive/") or info.key.startswith(PRIVATE_PREFIX))

    def _has_thumbnail(self, blob):
        # 旧版的 none 可能只是服务器解码失败，允许客户端补一次；已有真实封面或客户端确认无封面的文件直接跳过。
        return bool(self.objects.thumbnail_versions([blob]))

    def _expire_clients(self):
        now = time.monotonic()
        for blob, lease in list(self._leases.items()):
            if lease.until <= now:
                self._leases.pop(blob)

    def claim(self, scope, key, etag, *, force=False, custom=False, ticket=None, takeover=False):
        """取得或续期生成权。已有封面（除非 force）、不能生成封面的类型或别处正在生成时返回 {"token": None}。
        takeover：用户手动生成（文件助手的卡片）时接管别处正在进行的自动生成，避免一直排在超时重试的后台补封面后面；
        不接管自定义封面的生成权。被接管的一方续期或保存时失败并停止。"""
        self._expire_clients()
        info = self.objects.head_object(scope, key)
        self.objects._check_scope(scope, key, write=True)
        if info.etag != etag:
            raise ValueError("文件内容已变化，请刷新后重试")
        if ticket is not None:
            lease = self.check_claim(info, ticket)
            lease.until = time.monotonic() + CLIENT_TIMEOUT
            return {"token": lease.token, "expires_in": CLIENT_TIMEOUT}
        if custom:
            return self._custom_claim(info)
        if not self._eligible(info):
            return {"token": None, "reason": "unsupported"}
        # 自动补缺、重试和旧规格升级都不得覆盖已指定的文件封面。
        if self.objects.file_metadata.cover_versions([info]) or (not force and self._has_thumbnail(info.blob_uuid)):
            return {"token": None, "reason": "exists"}
        lease = self._leases.get(info.blob_uuid)
        if lease is not None and lease.until > time.monotonic() and (lease.custom or not takeover):
            return {"token": None}
        lease = _Lease(info, secrets.token_urlsafe(24), time.monotonic() + CLIENT_TIMEOUT)
        self._leases[info.blob_uuid] = lease
        return {"token": lease.token, "expires_in": CLIENT_TIMEOUT}

    @staticmethod
    def _check_target(info):
        if info.key.endswith("/") or not info.blob_uuid:
            raise ValueError("只有文件可以设置封面")
        if info.key.startswith(".tgdrive/") and not info.key.startswith(PRIVATE_PREFIX):
            raise ValueError("系统文件不能设置封面")

    def _custom_claim(self, info):
        """用户指定的封面适用于任何文件，优先于正在进行的自动生成：收回旧的生成权，发放自定义生成权。"""
        self._check_target(info)
        lease = _Lease(info, secrets.token_urlsafe(24), time.monotonic() + CLIENT_TIMEOUT, custom=True)
        self._leases[info.blob_uuid] = lease
        return {"token": lease.token, "expires_in": CLIENT_TIMEOUT}

    def check_claim(self, info, token):
        lease = self._leases.get(info.blob_uuid)
        if lease is None or not secrets.compare_digest(lease.token, token) or lease.until <= time.monotonic() or (
                lease.info.bucket_id, lease.info.key, lease.info.etag) != (info.bucket_id, info.key, info.etag):
            raise ValueError("封面生成授权已失效，结果已丢弃")
        return lease

    def release(self, scope, key, etag, token):
        info = self.objects.head_object(scope, key)
        if info.etag != etag:
            raise ValueError("文件内容已变化，结果已丢弃")
        self.check_claim(info, token)
        self._leases.pop(info.blob_uuid, None)

    async def fetch_image(self, url):
        """读取用户填写的图片地址，只返回受支持的图片原始字节，由网页缩放后按普通流程保存。
        连接经离线下载的受控客户端（拒绝内网地址、遵循出站代理），不转发任何登录凭据。"""
        from .offline.http import SafeHttpClient
        from .offline.request import DownloadRequest
        if not isinstance(url, str) or not url.strip() or len(url) > 4096:
            raise ValueError("请填写图片地址")
        url = url.strip()
        if not re.match(r"https?://", url, re.IGNORECASE):
            raise ValueError("图片地址必须以 http:// 或 https:// 开头")
        if self._http is None:
            self._http = SafeHttpClient(proxy=lambda: self.resources.config().get("proxy") or "")
        request = DownloadRequest(url, headers=[("Accept", "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8")])
        async with self._fetches:
            try:
                async with asyncio.timeout(FETCH_TIMEOUT):
                    async with self._http.open(request, identity=True) as response:
                        if response.status != 200:
                            raise ValueError(f"图片地址无法访问（HTTP {response.status}）")
                        if response.size is not None and response.size > FETCH_LIMIT:
                            raise ValueError("图片超过 50 MB，请换一张较小的图片")
                        pieces, size = [], 0
                        async for piece in response.stream():
                            size += len(piece)
                            if size > FETCH_LIMIT:
                                raise ValueError("图片超过 50 MB，请换一张较小的图片")
                            pieces.append(piece)
            except TimeoutError:
                raise ValueError("读取图片超时，请检查地址或稍后重试") from None
        data = b"".join(pieces)
        mime = image_mime(data)
        if mime is None:
            raise ValueError("地址返回的不是受支持的图片（JPEG、PNG、WebP、GIF、BMP 或 AVIF）")
        return data, mime

    async def apply_custom(self, scope: Scope, key: str, images: dict[str, bytes]):
        """服务端直接保存已经是各规格大小的图片（离线任务附带的封面、媒体查找的候选）：收回生成权、
        保存后清除没有更新的旧规格。images 是 {规格: 图片字节}。"""
        info = self.objects.head_object(scope, key)
        self._check_target(info)
        self._leases.pop(info.blob_uuid, None)
        scope = replace(scope, custom_cover=True)
        await self.objects.file_metadata.set_covers(scope, key, images)
        saved = [variant for variant in ("thumb", "grid", "poster") if variant in images]
        return saved
