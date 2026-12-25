"""JSON 响应的即时压缩：目录、搜索与媒体库列表里字段名大量重复，压缩后传输量约为原来的几十分之一。

文件内容、封面与已预压缩的静态资源不经过这里（类型不匹配或已有 Content-Encoding）。
"""

from __future__ import annotations

import math
import zlib

COMPRESSIBLE = (b"application/json", b"application/x-ndjson")
# 更小的响应压缩后省不下一个数据包，不值得占用 CPU。
MIN_SIZE = 1400
# 1 级在目录列表上已接近更高级别的体积，耗时约为一半。
LEVEL = 1


def accepts_encoding(value: str, coding: str) -> bool:
    """按 Accept-Encoding 判断某种编码是否可用。

    显式列出的编码优先于通配符。参数顺序不影响 q 值解析，非法 q 值按 0 处理。
    """
    explicit: dict[str, float] = {}
    wildcard: float | None = None
    for item in value.split(","):
        name, *parameters = item.strip().split(";")
        name = name.strip().lower()
        if not name:
            continue
        quality = 1.0
        for parameter in parameters:
            key, separator, raw = parameter.strip().partition("=")
            if key.strip().lower() != "q" or not separator:
                continue
            try:
                parsed = float(raw.strip())
            except ValueError:
                parsed = 0.0
            quality = parsed if math.isfinite(parsed) and 0 <= parsed <= 1 else 0.0
            break
        if name == "*":
            wildcard = quality
        else:
            explicit[name] = quality
    return explicit.get(coding.lower(), wildcard if wildcard is not None else 0.0) > 0


def accepts_gzip(value: str) -> bool:
    return accepts_encoding(value, "gzip")


def gzip_send(send):
    """包装 ASGI send：响应头等到第一段内容再决定是否压缩；流式响应逐段刷新，浏览器仍能边收边显示。"""
    start = None
    encoder = None

    async def wrapped(message):
        nonlocal start, encoder
        if message["type"] == "http.response.start":
            headers = {name.lower(): value for name, value in message.get("headers", [])}
            if headers.get(b"content-type", b"").startswith(COMPRESSIBLE) and b"content-encoding" not in headers:
                start = message
                return
            await send(message)
            return
        if message["type"] != "http.response.body":
            await send(message)
            return
        body, more = message.get("body", b""), message.get("more_body", False)
        if start is not None:
            pending, start = start, None
            if body and (more or len(body) >= MIN_SIZE):
                encoder = zlib.compressobj(LEVEL, zlib.DEFLATED, 31)
                headers = [(name, value) for name, value in pending["headers"] if name.lower() != b"content-length"]
                pending = {**pending, "headers": [*headers, (b"content-encoding", b"gzip"), (b"vary", b"Accept-Encoding")]}
                if not more:
                    data = encoder.compress(body) + encoder.flush()
                    encoder = None
                    pending["headers"].append((b"content-length", str(len(data)).encode()))
                    await send(pending)
                    await send({**message, "body": data})
                    return
            await send(pending)
        if encoder is not None:
            data = encoder.compress(body)
            data += encoder.flush(zlib.Z_SYNC_FLUSH if more else zlib.Z_FINISH)
            message = {**message, "body": data}
            if not more:
                encoder = None
        await send(message)

    return wrapped
