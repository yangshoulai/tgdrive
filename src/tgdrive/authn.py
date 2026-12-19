"""账号口令和内存会话。"""

from __future__ import annotations

import hashlib
import hmac
import re
import os
import secrets
import time
from dataclasses import dataclass, replace

from cryptography.exceptions import InvalidKey
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id

from .errors import TgDriveError


class AuthenticationError(TgDriveError):
    pass


class CsrfError(TgDriveError):
    pass


class SessionExpired(TgDriveError):
    pass


def hash_password(password: str, *, min_length: int = 8) -> str:
    if len(password) < min_length:
        raise ValueError(f"密码至少需要 {min_length} 个字符")
    return Argon2id(salt=os.urandom(16), length=32, iterations=3,
                    memory_cost=65536, lanes=4).derive_phc_encoded(password.encode())


def verify_password(password: str, encoded: str) -> bool:
    try:
        Argon2id.verify_phc_encoded(password.encode(), encoded)
        return True
    except (InvalidKey, ValueError):
        return False


@dataclass(frozen=True)
class Session:
    token: str
    csrf_token: str
    user_id: int
    username: str
    role: str
    expires_at: float
    remember: bool = False
    # 登录设备（「浏览器 · 系统」或「Tessera 桌面版 · macOS」）与登录时间，供「登录设备」列表显示；
    # listed=False 为程序代用的会话（Telegram 机器人、资源抓取脚本），不出现在列表里。
    created_at: float = 0.0
    device: str = ""
    listed: bool = True


def session_id(token: str) -> str:
    """登录设备列表里的编号：令牌 SHA-256 的前 16 位，不能反推令牌。"""
    return hashlib.sha256(token.encode()).hexdigest()[:16]


def describe_device(user_agent: str | None) -> str:
    """把 User-Agent 归纳为「客户端 · 系统」，只保留这句描述，不保存原文。"""
    ua = (user_agent or "")[:512]
    system = ("iPadOS" if "iPad" in ua else "iOS" if "iPhone" in ua else "Android" if "Android" in ua
              else "macOS" if "Macintosh" in ua or "Mac OS X" in ua else "Windows" if "Windows" in ua
              else "Linux" if "Linux" in ua else "")
    if re.search(r"\b(?:Tessera|tessera-desktop)/\d", ua) and "Electron/" in ua:
        client = "Tessera 桌面版"
    elif "Edg/" in ua:
        client = "Edge"
    elif "Firefox/" in ua:
        client = "Firefox"
    elif "Chrome/" in ua or "CriOS/" in ua:
        client = "Chrome"
    elif "Safari/" in ua:
        client = "Safari"
    else:
        client = "浏览器" if ua.startswith("Mozilla/") else "其他客户端"
    return f"{client} · {system}" if system else client


class TooManyAttempts(AuthenticationError):
    """同一来源连续登录失败过多，暂时拒绝。HTTP 层映射为 429。"""


class SessionManager:
    """会话默认只保存在进程内存里（12 小时）；勾选“保持登录”的会话额外持久化到数据库（只存令牌哈希），
    有效期更长，服务重启或重新部署后仍然有效。"""

    REMEMBER_TTL = 30 * 24 * 60 * 60

    def __init__(self, *, ttl: float = 12 * 60 * 60, max_failures: int = 5, failure_window: float = 15 * 60, store=None) -> None:
        self.ttl, self.max_failures, self.failure_window = ttl, max_failures, failure_window
        self.store = store
        self._sessions: dict[str, Session] = {}
        self._seen: dict[str, float] = {}  # 最近一次使用（只在内存里，不为每个请求写数据库）
        self._failures: dict[str, tuple[int, float]] = {}

    def record_failure(self, identity: str) -> None:
        now = time.monotonic()
        if len(self._failures) >= self.MAX_TRACKED_FAILURES and identity not in self._failures:
            # 随机用户名的失败请求不能让计数表无限增长：先清理过期项，仍超限则丢弃最早的记录。
            for key, (_, first) in list(self._failures.items()):
                if now - first > self.failure_window:
                    self._failures.pop(key, None)
            while len(self._failures) >= self.MAX_TRACKED_FAILURES:
                self._failures.pop(min(self._failures, key=lambda key: self._failures[key][1]))
        count, first = self._failures.get(identity, (0, now))
        if now - first > self.failure_window:
            count, first = 0, now
        self._failures[identity] = (count + 1, first)

    def clear_failures(self, identity: str) -> None:
        self._failures.pop(identity, None)

    def is_rate_limited(self, identity: str, *, limit: int | None = None) -> bool:
        item = self._failures.get(identity)
        if item is None:
            return False
        count, first = item
        if time.monotonic() - first > self.failure_window:
            self._failures.pop(identity, None)
            return False
        return count >= (limit or self.max_failures)

    # 会话与失败计数只保存在本进程内：tgdrive 设计为单进程部署（不要用多个 worker 或多实例运行同一个数据目录）。
    MAX_TRACKED_FAILURES = 10_000

    def create(self, user_id: int, username: str, role: str, *, remember: bool = False, listed: bool = True) -> Session:
        now = time.time()
        # 顺带清理过期会话，避免从未再次访问的会话长期驻留内存。
        for token, item in list(self._sessions.items()):
            if item.expires_at <= now:
                self._sessions.pop(token, None)
                self._seen.pop(token, None)
        persistent = remember and self.store is not None
        session = Session(secrets.token_urlsafe(32), secrets.token_urlsafe(32), user_id, username, role,
                          now + (self.REMEMBER_TTL if persistent else self.ttl), persistent, now, "", listed)
        self._sessions[session.token] = session
        if persistent:
            self.store.save(session)
        return session

    def _find(self, token: str) -> Session | None:
        """先查内存；未命中再查持久化的“保持登录”会话（例如服务重启之后）。过期的一律丢弃。"""
        session = self._sessions.get(token)
        if session is None and self.store is not None and token:
            session = self.store.load(token)
            if session is not None:
                self._sessions[token] = session
        if session is not None and session.expires_at <= time.time():
            self.revoke(token)
            return None
        if session is not None:
            self._seen[token] = time.time()
        return session

    def peek(self, token: str) -> Session | None:
        """不做任何校验地查看会话，仅用于审计日志记录操作者。"""
        return self._find(token)

    def require(self, token: str, *, role: str | None = None, csrf: str | None = None, mutation: bool = False) -> Session:
        session = self._find(token)
        if session is None:
            raise SessionExpired("session is expired")
        if role is not None and session.role != role:
            # 已登录但角色不够：HTTP 层映射为 403，而不是 401，避免前端把它当成会话过期而强制退出。
            raise PermissionError("insufficient role")
        if mutation and (csrf is None or not hmac.compare_digest(csrf, session.csrf_token)):
            raise CsrfError("invalid CSRF token")
        return session

    def revoke(self, token: str) -> None:
        self._sessions.pop(token, None)
        self._seen.pop(token, None)
        if self.store is not None:
            self.store.delete(token)

    def describe(self, token: str, device: str) -> None:
        """登录成功后记下设备描述（持久会话同时写入数据库）。"""
        session = self._sessions.get(token)
        if session is None:
            return
        self._sessions[token] = replace(session, device=device[:80])
        if session.remember and self.store is not None:
            self.store.describe(token, device[:80])

    def list_user(self, user_id: int, current: str | None = None) -> list[dict[str, object]]:
        """某个账号的登录设备：内存中的会话，加上服务重启后还没被再次使用的「保持登录」会话。"""
        now = time.time()
        items: dict[str, dict[str, object]] = {}
        for token, session in list(self._sessions.items()):
            if session.user_id != user_id or not session.listed or session.expires_at <= now:
                continue
            items[session_id(token)] = {"id": session_id(token), "device": session.device, "created_at": session.created_at or None,
                                        "last_active_at": self._seen.get(token), "expires_at": session.expires_at,
                                        "remember": session.remember, "current": token == current}
        for row in (self.store.list_user(user_id) if self.store is not None else []):
            if row["id"] not in items and row["expires_at"] > now:
                items[row["id"]] = {**row, "last_active_at": None, "remember": True, "current": False}
        return sorted(items.values(), key=lambda item: (not item["current"], -(item["last_active_at"] or item["created_at"] or 0)))

    def revoke_id(self, user_id: int, ident: str) -> str | None:
        """按列表编号退出某个设备；返回被注销的内存令牌（供调用方清理附带的授权），只在数据库里时返回空串。"""
        for token, session in list(self._sessions.items()):
            if session.user_id == user_id and session.listed and session_id(token) == ident:
                self.revoke(token)
                return token
        if self.store is not None and self.store.delete_id(user_id, ident):
            return ""
        return None

    def clear(self) -> None:
        self._sessions.clear()
        self._seen.clear()
        if self.store is not None:
            self.store.delete_all()

    def rename_user(self, user_id: int, username: str) -> None:
        """登录名变更后同步内存中的会话；持久化会话不保存用户名，恢复时从数据库读取。"""
        for token, session in list(self._sessions.items()):
            if session.user_id == user_id:
                self._sessions[token] = replace(session, username=username)

    def clear_user(self, user_id: int, *, keep: str | None = None) -> None:
        """注销某个账号的全部会话；keep 指定要保留的那一个（例如正在修改密码的当前会话）。"""
        for token, session in list(self._sessions.items()):
            if session.user_id == user_id and token != keep:
                self._sessions.pop(token, None)
                self._seen.pop(token, None)
        if self.store is not None:
            self.store.delete_user(user_id, keep=keep)
