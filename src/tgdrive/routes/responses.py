"""响应输出：JSON、流式文件、封面、目录流与错误映射。"""

from __future__ import annotations

import asyncio
import json
import re
from urllib.parse import quote

from ..assistant.service import AssistantDenied
from ..authn import AuthenticationError, CsrfError, SessionExpired, TooManyAttempts
from ..client_cache import CacheTaskGone
from ..errors import IntegrityError, NotFoundError, NotReadyError, QuotaExceededError, ShareExpiredError, VersionConflict, WrongPassphrase
from ..file_drop import FileDropError
from ..filekinds import served_type
from ..keyapi import KeyAuthError
from ..media.service import AssetExists
from ..private import PrivateLocked
from ..work import WorkBusyError
from .common import InvalidRange, SharePasswordRequired, byte_range, log


class Responses:
    @staticmethod
    def _avatar_cache_control(query) -> str:
        # 地址带头像版本时内容不变，可长期私有缓存；否则每次协商。
        return "private, max-age=31536000, immutable" if query.get("v") else "private, no-cache"

    async def _content(self, send, method, token, query, headers, *, user=None, private=False):
        user = user or self.user
        path = query.get("path", [""])[0]
        info, _ = await user.content(token, path)
        # 后台补封面包括浏览器自己的视频 Range 请求，无法为 video.src 设置请求头。
        background = headers.get("x-tessera-background") == "cache" or query.get("cover_read") == ["1"]
        opener = lambda start, end: user.content(token, path, start, end, background=background)
        if "bucket_id" in query and int(query["bucket_id"][0]) != info.bucket_id:
            raise PermissionError("文件缓存不属于当前账号")
        # 缓存必须同时绑定存储桶与内容版本，不能在切换账号后复用同路径的内容。
        mime = (info.content_type or "").split(";", 1)[0].strip().lower()
        image = mime.startswith("image/") or (mime in ("", "application/octet-stream")
            and re.search(r"\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|heic)$", info.key, re.IGNORECASE))
        media = mime.startswith(("video/", "audio/")) or (mime in ("", "application/octet-stream")
            and re.search(r"\.(?:mp4|m4v|mov|webm|mkv|avi|ogv|mp3|m4a|m4b|ogg|oga|opus|wav|flac|aac)$", info.key, re.IGNORECASE))
        cache_control = "no-store" if private else "private, no-cache" if image or media else "private"
        if (not private and (image or media) and query.get("download", ["0"])[0] != "1"
                and query.get("bucket_id", [""])[0] and info.etag and query.get("v", [""])[0] == info.etag):
            cache_control = "private, max-age=604800, immutable"
        await self._stream_object(send, method, info, opener, query, headers, cache_control)

    @staticmethod
    def _thumbnail_cache_control(query, etag: str) -> str:
        parts = etag.rsplit("-", 2)
        if len(parts) != 3:
            return "private, no-cache"
        source, variant, revision = parts
        # 只有带存储桶、且匹配实际图片版本的地址允许长期缓存，旧地址继续回源验证。
        if (query.get("bucket_id", [""])[0] and query.get("variant", ["thumb"])[0] == variant
                and query.get("v", [""])[0] == f"{source}.{variant}.{revision}"):
            return "private, max-age=31536000, immutable"
        return "private, no-cache"

    @staticmethod
    def _validators(headers) -> frozenset[str]:
        """If-None-Match 里的 ETag（去掉引号与弱标记），读取缩略图前用来判断能否直接回 304。"""
        return frozenset(value.strip().removeprefix("W/").strip('"') for value in headers.get("if-none-match", "").split(",") if value.strip())

    async def _send_thumbnail(self, send, headers, data: bytes, mime: str, etag: str, cache_control: str):
        validators = [value.strip().removeprefix("W/") for value in headers.get("if-none-match", "").split(",")]
        if f'"{etag}"' in validators or "*" in validators:
            await self._send(send, 304, None, {"ETag": f'"{etag}"', "Cache-Control": cache_control})
            return
        await self._send_raw(send, 200, {"Content-Type": mime, "ETag": f'"{etag}"', "Cache-Control": cache_control,
                                         "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox"}, data)

    @staticmethod
    async def _until_disconnect(receive, response):
        """浏览器停止预加载或 Range 读取后，取消响应并释放分片预读与传输名额。"""
        async def disconnected():
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                # GET 的初始 http.request 不表示断连；让响应任务也有执行机会。
                await asyncio.sleep(0)

        producer = asyncio.create_task(response)
        listener = asyncio.create_task(disconnected())
        try:
            done, _ = await asyncio.wait((producer, listener), return_when=asyncio.FIRST_COMPLETED)
            if producer in done:
                return await producer
            await listener
        finally:
            for task in (producer, listener):
                if not task.done():
                    task.cancel()
            await asyncio.gather(producer, listener, return_exceptions=True)

    async def _stream_object(self, send, method, info, opener, query, headers, cache_control):
        etag = f'"{info.etag}"'
        if headers.get("if-none-match") in (etag, "*"):
            await self._send(send, 304, None, {"ETag": etag, "Cache-Control": cache_control})
            return
        requested = headers.get("range") if method == "GET" else None
        if headers.get("if-range") and headers["if-range"] != etag:
            requested = None
        start, end, partial = byte_range(requested, info.size)
        content_type = served_type(info.key, info.content_type)
        inline = content_type in {
            "image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon",
            "video/mp4", "video/webm", "video/quicktime", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav",
            "audio/flac", "audio/aac", "application/pdf", "text/plain",
        } and query.get("download", ["0"])[0] != "1"
        disposition = "inline" if inline else "attachment"
        filename = quote(info.key.rsplit("/", 1)[-1], safe="")
        response_headers = {
            "Content-Type": content_type, "ETag": etag, "Content-Length": str(end - start),
            "Accept-Ranges": "bytes", "Cache-Control": cache_control, "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox", "Content-Disposition": f"{disposition}; filename*=UTF-8''{filename}",
        }
        if partial:
            response_headers["Content-Range"] = f"bytes {start}-{end - 1}/{info.size}"
        if method == "HEAD":
            await self._send(send, 200, None, response_headers)
            return
        _, stream = await opener(start, end)
        iterator = stream.__aiter__()
        try:
            # 首个窗口解密成功后才提交响应头；后续完整性失败使连接终止。
            first = await anext(iterator, b"")
            await send({"type": "http.response.start", "status": 206 if partial else 200,
                        "headers": self._headers(response_headers)})
            await send({"type": "http.response.body", "body": first, "more_body": True})
            async for chunk in iterator:
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
            await send({"type": "http.response.body", "body": b""})

        finally:
            if hasattr(iterator, "aclose"):
                await iterator.aclose()

    async def _send_events(self, send, events):
        """Server-Sent Events：首个事件就绪前若出错，仍按普通 JSON 错误返回。"""
        iterator = events.__aiter__()
        try:
            first = await anext(iterator, None)
            await send({"type": "http.response.start", "status": 200, "headers": self._headers({
                "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store",
                "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff"})})
            event = first
            while event is not None:
                if event.get("type") == "ping":
                    data = b": ping\n\n"
                else:
                    data = f"id: {event.get('seq', 0)}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n".encode()
                await send({"type": "http.response.body", "body": data, "more_body": True})
                event = await anext(iterator, None)
            await send({"type": "http.response.body", "body": b""})
        finally:
            await iterator.aclose()

    @staticmethod
    def _headers(headers):
        return [(k.lower().encode("ascii"), v.encode("latin-1")) for k, v in headers.items()]

    async def _send(self, send, status, result, extra=None):
        headers = dict(extra or {})
        # bytes 结果原样发送（如对话导出），由调用方在 extra 里给出 Content-Type。
        data = b"" if result is None or status in (204, 304) else result if isinstance(result, bytes) \
            else json.dumps(result, ensure_ascii=False).encode()
        if data:
            headers.setdefault("Content-Type", "application/json; charset=utf-8")
        if status != 304:
            headers.setdefault("Content-Length", str(len(data)))
        headers.setdefault("X-Content-Type-Options", "nosniff")
        await send({"type": "http.response.start", "status": status, "headers": self._headers(headers)})
        await send({"type": "http.response.body", "body": data})

    async def _directory_stream(self, path, query, token, user, private):
        """一次请求返回一个目录。按路径键集续读，每批沿用原路由的登录、私密和分享授权检查。"""
        cursor = None
        params = {**query, "limit": ["1000" if path == "/api/user/v1/list" else "500"]}
        while True:
            try:
                _, batch, _ = await self._route("GET", path, params, {}, token, "", user=user, private=private)
                following = batch.pop("next_cursor")
                if following is not None and (not following or cursor is not None and following <= cursor):
                    raise ValueError("目录读取未能继续，请刷新后重试")
                # 不把真实游标（可能含分享根目录的完整路径）发送给客户端。
                batch["done"] = following is None
                data = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
            except Exception as exc:
                # 首批失败仍使用标准 HTTP 错误。之后已发送响应头，只能在流内明确报告失败。
                if cursor is None:
                    raise
                status, result, _ = self._error(exc)
                if status == 500:
                    log.error("directory_stream_failed error_type=%s", type(exc).__name__)
                yield json.dumps({"status": status, "error": result["error"]}, ensure_ascii=False).encode() + b"\n"
                return
            yield data
            if following is None:
                return
            cursor = following
            params["cursor"] = [cursor]

    async def _send_stream(self, send, status, headers, stream, method):
        iterator = stream.__aiter__()
        try:
            # 首个窗口解密成功后才提交响应头；之后的失败只能中断连接。
            first = b"" if method == "HEAD" else await anext(iterator, b"")
            await send({"type": "http.response.start", "status": status,
                        "headers": self._headers({str(k): str(v) for k, v in headers.items()})})
            await send({"type": "http.response.body", "body": first, "more_body": method != "HEAD"})
            if method == "HEAD":
                return
            async for chunk in iterator:
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
            await send({"type": "http.response.body", "body": b""})

        finally:
            if hasattr(iterator, "aclose"):
                await iterator.aclose()

    async def _send_raw(self, send, status, headers, data):
        response_headers = {str(key): str(value) for key, value in headers.items()}
        response_headers.setdefault("Content-Length", str(len(data)))
        await send({"type": "http.response.start", "status": status, "headers": self._headers(response_headers)})
        await send({"type": "http.response.body", "body": data})

    @staticmethod
    def _error(exc):
        extra = {}
        if isinstance(exc, PrivateLocked):
            status, code, message = 423, "private_locked", str(exc)
        elif isinstance(exc, ShareExpiredError):
            status, code, message = 410, "share_expired", "分享链接已过期"
        elif isinstance(exc, SharePasswordRequired):
            status, code, message = 403, "password_required", "该分享需要访问密码"
        elif isinstance(exc, KeyAuthError):
            status, code, message = 401, "invalid_key", str(exc)
            # 使用 Bearer 质询，避免浏览器直接访问时弹出 Basic 登录框。
            extra["WWW-Authenticate"] = 'Bearer realm="tgdrive"'
        # 口令错误不是会话失效：返回 400，避免前端把管理员登出。
        elif isinstance(exc, WrongPassphrase): status, code, message = 400, "wrong_passphrase", "加密口令不正确"
        elif isinstance(exc, TooManyAttempts):
            status, code = 429, "too_many_attempts"
            message = str(exc) if str(exc).startswith(("访问密码", "登录", "验证", "通行密钥", "注册")) else "登录失败次数过多，请 15 分钟后再试"
        elif isinstance(exc, (AuthenticationError, SessionExpired)): status, code, message = 401, "unauthorized", "登录已过期，请重新登录"
        elif isinstance(exc, AssistantDenied): status, code, message = 403, "assistant_unavailable", str(exc) or "文件助手不可用"
        elif isinstance(exc, CacheTaskGone): status, code, message = 410, "cache_task_gone", str(exc)
        elif isinstance(exc, FileDropError): status, code, message = exc.status, exc.code, str(exc)
        elif isinstance(exc, (CsrfError, PermissionError)): status, code, message = 403, "forbidden", "没有权限执行这个操作"
        elif isinstance(exc, WorkBusyError):
            status, code, message = 503, "transfer_busy", "传输繁忙，请稍后重试"
            extra["Retry-After"] = "5"
        elif isinstance(exc, NotReadyError): status, code, message = 503, "locked", "服务正在等待管理员完成启动，请稍后重试"
        elif isinstance(exc, NotFoundError): status, code, message = 404, "not_found", "要找的内容不存在，可能已被移动或删除"
        elif isinstance(exc, InvalidRange):
            status, code, message = 416, "range_not_satisfiable", "请求的字节范围不可满足"
            extra["Content-Range"] = f"bytes */{exc.size}"
        elif isinstance(exc, IntegrityError): status, code, message = 500, "integrity_error", "文件完整性校验失败"
        elif isinstance(exc, AssetExists): status, code, message = 409, "asset_exists", str(exc)
        elif isinstance(exc, VersionConflict): status, code, message = 409, "version_conflict", "文件已在别处修改，请重新加载后再保存"
        elif isinstance(exc, QuotaExceededError): status, code, message = 413, "quota_exceeded", "空间不足，请先清理不需要的文件或联系管理员扩容"
        elif isinstance(exc, ValueError):
            status, code, message = 400, "bad_request", str(exc) or "请求参数不合法"
        elif isinstance(exc, (KeyError, TypeError)): status, code, message = 400, "bad_request", "请求参数不合法"
        else: status, code, message = 500, "internal_error", "服务出现问题，请稍后重试"
        return status, {"error": {"code": code, "message": message}}, extra
