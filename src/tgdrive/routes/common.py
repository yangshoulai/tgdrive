"""各路由分组共用的请求对象、字节范围解析与日志。"""

from __future__ import annotations

import contextvars
import logging
import re
from dataclasses import dataclass

log = logging.getLogger("tgdrive.http")
# 当前请求的 User-Agent：登录成功时归纳为设备描述，写进会话（「登录设备」列表）。
_REQUEST_AGENT: contextvars.ContextVar[str] = contextvars.ContextVar("tgdrive_request_agent", default="")


class InvalidRange(ValueError):
    def __init__(self, size: int):
        super().__init__("请求的字节范围不可满足")
        self.size = size


def byte_range(value: str | None, size: int) -> tuple[int, int, bool]:
    if not value or "," in value:
        return 0, size, False
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", value.strip())
    if not match or size == 0:
        raise InvalidRange(size)
    left, right = match.groups()
    if not left:
        if not right or int(right) == 0:
            raise InvalidRange(size)
        return max(0, size - int(right)), size, True
    start = int(left)
    end = min(size, int(right) + 1) if right else size
    if start >= size or start >= end:
        raise InvalidRange(size)
    return start, end, True


class SharePasswordRequired(PermissionError):
    """带密码的分享缺少有效访问凭证。"""


@dataclass(slots=True)
class Call:
    """一次接口请求：各路由分组共用。"""

    method: str
    path: str
    query: dict
    payload: dict
    token: str
    csrf: str
    ip: str | None = None
    user: object = None
    private: bool = False
    access: str = ""
    origin: str | None = None
    passkey_browser: str = ""
    cache_task: str = ""
    route: str = ""
