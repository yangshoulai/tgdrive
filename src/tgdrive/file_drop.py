"""临时投递能力。令牌只存在单进程内，访客只能向指定的普通文件夹写入新文件。"""

from __future__ import annotations

import asyncio
import re
import secrets
import time
import unicodedata
from contextlib import contextmanager
from dataclasses import dataclass, field
from urllib.parse import unquote

from .api import UserApi, normalize_user_path
from .errors import NotFoundError, QuotaExceededError, VersionConflict
from .inbox import is_unshared_folder
from .objects import Scope
from .work import WorkBusyError


class FileDropError(Exception):
    """允许向访客展示的错误，消息不包含接收方状态的内部细节。"""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code = status, code


@dataclass
class FileDrop:
    id: str
    token: str
    user_id: int
    account_created_at: float
    bucket_id: int
    path: str
    marker_at: float
    expires_at: int
    max_bytes: int
    max_files: int
    used_bytes: int = 0
    completed: dict[str, tuple[str, int]] = field(default_factory=dict)
    pending: dict[str, int] = field(default_factory=dict)

    def public(self) -> dict[str, int]:
        return {"expires_at": self.expires_at, "max_bytes": self.max_bytes, "used_bytes": self.used_bytes,
                "max_files": self.max_files, "file_count": len(self.completed)}

    def owner(self) -> dict[str, object]:
        return {**self.public(), "id": self.id, "token": self.token, "path": self.path}


class FileDrops:
    MAX_LINKS = 1024
    MAX_OWNER_LINKS = 16
    MAX_TTL_SECONDS = 7 * 86400
    MIN_BYTES = 1024 * 1024
    MAX_BYTES = 20 * 1024 * 1024 * 1024
    DEFAULT_MAX_FILES = 200
    MAX_FILES = 1000
    MAX_FILE_RECORDS = MAX_LINKS * DEFAULT_MAX_FILES
    ACTIVE_LIMIT = 4
    ACTIVE_PER_LINK = 2
    MAX_UPLOAD_SECONDS = 3600
    BODY_IDLE_SECONDS = 30
    MAX_NAME_BYTES = 255

    def __init__(self, user: UserApi) -> None:
        self.user = user
        self.metadata = user.accounts.metadata
        self.links: dict[str, FileDrop] = {}
        self.pending_paths: set[tuple[int, str]] = set()

    def clear(self) -> None:
        self.links.clear()

    def revoke_owner(self, user_id: int) -> None:
        for drop in list(self.links.values()):
            if drop.user_id == user_id:
                self.links.pop(drop.id)

    def _prune_expired(self) -> None:
        now = time.time()
        for drop in list(self.links.values()):
            if drop.expires_at <= now:
                self.links.pop(drop.id)

    def _owner(self, token: str, csrf: str | None = None, *, mutation: bool = False):
        session = self.user._session(token, csrf=csrf, mutation=mutation)
        return self.user.accounts.account_for_session(session)

    @staticmethod
    def _folder_path(value: object) -> str:
        try:
            if isinstance(value, str):
                path = normalize_user_path(value, directory=True)
                if "//" not in path and len(path.encode("utf-8")) < 1024:
                    return path
        except (ValueError, PermissionError):
            pass
        raise ValueError("请选择一个普通文件夹")

    def _active_links(self, user_id: int, bucket_id: int, path: str | None = None) -> list[FileDrop]:
        self._prune_expired()
        active = []
        for drop in reversed(list(self.links.values())):
            if drop.user_id != user_id or drop.bucket_id != bucket_id or (path is not None and drop.path != path):
                continue
            try:
                self._check(drop)
            except FileDropError:
                continue
            active.append(drop)
        return active

    def list(self, token: str, path: str) -> dict[str, list[dict[str, object]]]:
        owner = self._owner(token)
        items = self._active_links(owner.id, owner.bucket_id, self._folder_path(path))
        return {"items": [drop.owner() for drop in items]}

    def create(self, token: str, csrf: str, path: object, ttl_seconds: object, max_bytes: object,
               max_files: object = DEFAULT_MAX_FILES) -> dict[str, object]:
        owner = self._owner(token, csrf, mutation=True)
        path = self._folder_path(path)
        if type(ttl_seconds) is not int or not 60 <= ttl_seconds <= self.MAX_TTL_SECONDS:
            raise ValueError("有效期需在 1 分钟至 7 天之间")
        if type(max_bytes) is not int or not self.MIN_BYTES <= max_bytes <= self.MAX_BYTES:
            raise ValueError("投递容量需在 1 MiB 至 20 GiB 之间")
        if type(max_files) is not int or not 1 <= max_files <= self.MAX_FILES:
            raise ValueError("最多接收的文件数需在 1 至 1000 之间")
        owner_links = self._active_links(owner.id, owner.bucket_id)
        if len(owner_links) >= self.MAX_OWNER_LINKS or len(self.links) >= self.MAX_LINKS:
            raise ValueError("活跃投递链接已达到上限，请关闭旧链接或等它到期")
        # 按各链接可保存的幂等回执总数预留，允许单链接增容并保持进程内存上限。
        if sum(drop.max_files for drop in self.links.values()) + max_files > self.MAX_FILE_RECORDS:
            raise ValueError("活跃投递链接可接收的文件总数已达到上限，请减少文件数或关闭旧链接")
        with self.metadata.transaction() as db:
            account = db.execute("SELECT created_at FROM users WHERE id=? AND bucket_id=? AND status='active'",
                                 (owner.id, owner.bucket_id)).fetchone()
            if account is None:
                raise NotFoundError("投递链接不可用")
            if not is_unshared_folder(db, owner.bucket_id, path):
                raise ValueError("请选择已存在且未公开分享的普通文件夹")
            marker = db.execute("SELECT modified_at,blob_uuid FROM objects WHERE bucket_id=? AND key=?",
                                (owner.bucket_id, path)).fetchone()
            if marker is not None:
                if marker["blob_uuid"] is not None:
                    raise ValueError("请选择一个普通文件夹")
                marker_at = marker["modified_at"]
            else:
                # 只有子项的隐式文件夹也可以投递。补齐目录标记以后，同名重建不会复用旧链接。
                marker_at = self.user.objects._write_directory_marker(Scope(owner.bucket_id, path), path).modified_at
        drop_id = secrets.token_hex(8)
        while drop_id in self.links:
            drop_id = secrets.token_hex(8)
        capability = f"{drop_id}-{secrets.token_urlsafe(24)}"
        drop = FileDrop(drop_id, capability, owner.id, account["created_at"], owner.bucket_id, path,
                        marker_at, int(time.time()) + ttl_seconds, max_bytes, max_files)
        self.links[drop_id] = drop
        return drop.owner()

    def revoke(self, token: str, csrf: str, drop_id: str) -> None:
        owner = self._owner(token, csrf, mutation=True)
        drop = self.links.get(drop_id)
        if drop is None or drop.user_id != owner.id or drop.bucket_id != owner.bucket_id:
            raise NotFoundError("投递链接不可用")
        self.links.pop(drop_id)

    @staticmethod
    def _unavailable() -> FileDropError:
        return FileDropError(410, "drop_unavailable", "这个投递链接已失效，请联系接收方获取新链接")

    def _check(self, drop: FileDrop) -> None:
        if self.links.get(drop.id) is not drop:
            raise self._unavailable()
        db = self.metadata.db
        if (drop.expires_at <= time.time() or not self.user.accounts.keystore.unlocked
                or db.execute("SELECT 1 FROM users WHERE id=? AND bucket_id=? AND created_at=? AND status='active'",
                              (drop.user_id, drop.bucket_id, drop.account_created_at)).fetchone() is None
                or not is_unshared_folder(db, drop.bucket_id, drop.path)
                or db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key=? AND modified_at=? AND blob_uuid IS NULL",
                              (drop.bucket_id, drop.path, drop.marker_at)).fetchone() is None):
            self.links.pop(drop.id)
            raise self._unavailable()

    def _resolve(self, authorization: str) -> FileDrop:
        match = re.fullmatch(r"(?i:Bearer) (([0-9a-f]{16})-[A-Za-z0-9_-]{32})", authorization)
        drop = self.links.get(match[2]) if match else None
        if drop is None or not secrets.compare_digest(drop.token, match[1]):
            raise self._unavailable()
        self._check(drop)
        return drop

    def info(self, authorization: str) -> dict[str, int]:
        return self._resolve(authorization).public()

    @classmethod
    def _name(cls, raw: str) -> tuple[str, str]:
        if not raw.isascii() or len(raw) > 3 * cls.MAX_NAME_BYTES or re.search(r"%(?![0-9A-Fa-f]{2})", raw):
            raise ValueError("文件名称无效")
        try:
            original = unquote(raw, encoding="utf-8", errors="strict")
        except UnicodeError:
            raise ValueError("文件名称无效") from None
        name = unicodedata.normalize("NFC", original)
        if (not name.strip() or name in (".", "..") or "/" in name or "\\" in name
                or any(unicodedata.category(ch) == "Cc" for ch in name) or len(name.encode("utf-8")) > cls.MAX_NAME_BYTES):
            raise ValueError("文件名称无效")
        return original, name

    def _target(self, drop: FileDrop, name: str) -> str:
        key = drop.path + name
        db = self.metadata.db
        reserved = {key for bucket, key in self.pending_paths if bucket == drop.bucket_id}
        if key in reserved or self.user.objects._file_or_folder_exists(db, drop.bucket_id, key):
            key = self.user.objects._free_name(db, drop.bucket_id, key, reserved, avoid_folders=True)
        if len(key.encode("utf-8")) > 1024:
            raise ValueError("文件名称过长，请缩短名称后重试")
        return key

    async def _bounded_body(self, drop: FileDrop, size: int, body):
        total = 0
        last_check = time.monotonic()
        source = aiter(body)
        while True:
            try:
                async with asyncio.timeout(self.BODY_IDLE_SECONDS):
                    chunk = await anext(source, None)
            except ConnectionError:
                raise FileDropError(400, "drop_interrupted", "上传连接已中断，请重试") from None
            if chunk is None:
                break
            total += len(chunk)
            if total > size:
                raise ValueError("文件大小与声明不一致")
            if time.monotonic() - last_check >= 1:
                self._check(drop)
                last_check = time.monotonic()
            yield chunk
        if total != size:
            raise ValueError("文件大小与声明不一致")

    @contextmanager
    def _commit(self, drop: FileDrop, upload_id: str, original: str, size: int, key: str):
        # 检查在对象的写事务内执行，防止目录改名、删除或公开与最后的对象写入交错。
        def check():
            self._check(drop)
            if self.user.objects._file_or_folder_exists(self.metadata.db, drop.bucket_id, key):
                raise VersionConflict("保存位置已有同名项目")

        yield check
        # 此处事务已提交且尚未让出事件循环，传输响应丢失时也能安全重试。
        drop.used_bytes += size
        drop.completed[upload_id] = (original, size)

    async def upload(self, authorization: str, upload_id: str, raw_name: str, raw_size: str, body) -> dict[str, str]:
        drop = self._resolve(authorization)
        if not re.fullmatch(r"[0-9a-f]{32}", upload_id):
            raise ValueError("上传编号无效")
        original, name = self._name(raw_name)
        if not re.fullmatch(r"[0-9]{1,12}", raw_size) or (size := int(raw_size)) == 0:
            raise ValueError("请选择有内容的文件，且必须提供文件大小")
        if (saved := drop.completed.get(upload_id)) is not None:
            if saved != (original, size):
                raise ValueError("上传信息已变更，请重新选择文件")
            return {"name": original}
        if drop.used_bytes + size > drop.max_bytes or len(drop.completed) >= drop.max_files:
            raise FileDropError(413, "drop_full", "文件超出投递链接的剩余容量或接收数量，请联系接收方")
        if (len(self.pending_paths) >= self.ACTIVE_LIMIT or len(drop.pending) >= self.ACTIVE_PER_LINK
                or upload_id in drop.pending or drop.used_bytes + sum(drop.pending.values()) + size > drop.max_bytes
                or len(drop.completed) + len(drop.pending) >= drop.max_files):
            raise WorkBusyError()
        key = self._target(drop, name)
        reserved = (drop.bucket_id, key)
        self.pending_paths.add(reserved)
        drop.pending[upload_id] = size
        try:
            async with asyncio.timeout(self.MAX_UPLOAD_SECONDS):
                scope = Scope(drop.bucket_id, drop.path, authorize=lambda: self._check(drop))
                await self.user.objects.put_object(scope, key, self._bounded_body(drop, size, body), size=size,
                                                   if_absent=True, buffered=True, commit_guard=self._commit(drop, upload_id, original, size, key))
        except TimeoutError:
            raise FileDropError(408, "drop_timeout", "上传等待时间过长，请重试") from None
        except QuotaExceededError:
            raise FileDropError(413, "drop_storage_full", "接收方的存储空间不足") from None
        except VersionConflict:
            raise FileDropError(409, "drop_retry", "暂时无法保存文件，请重试") from None
        except NotFoundError:
            raise self._unavailable() from None
        finally:
            self.pending_paths.remove(reserved)
            drop.pending.pop(upload_id)
        return {"name": original}
