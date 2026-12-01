"""访客只能凭投递令牌，向接收方指定的普通文件夹写入新文件。"""

from __future__ import annotations

import asyncio
import re
import secrets
import time
import unicodedata
from collections import OrderedDict
from contextlib import contextmanager
from sqlite3 import Connection, Row
from urllib.parse import unquote

from .api import UserApi, normalize_user_path
from .crypto import derive_subkey, open_sealed, seal
from .errors import NotFoundError, QuotaExceededError, VersionConflict
from .filekinds import KIND_GROUPS, kind_of
from .inbox import is_unshared_folder
from .objects import Scope
from .sniff import HEAD_BYTES, sniff
from .work import WorkBusyError


class FileDropError(Exception):
    """允许向访客展示的错误，消息不包含接收方状态的内部细节。"""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code = status, code


class FileDrops:
    MAX_LINKS = 1024
    MAX_OWNER_LINKS = 16
    DEFAULT_TTL_SECONDS = 7 * 86400
    MAX_TTL_SECONDS = DEFAULT_TTL_SECONDS
    ACTIVE_LIMIT = 4
    ACTIVE_PER_LINK = 2
    MAX_UPLOAD_SECONDS = 3600
    BODY_IDLE_SECONDS = 30
    MAX_NAME_BYTES = 255
    MAX_RECEIPTS = 2048
    RECEIPT_SECONDS = 900

    def __init__(self, user: UserApi) -> None:
        self.user = user
        self.metadata = user.accounts.metadata
        self.lock_generation = 0
        self.pending_paths: set[tuple[int, str]] = set()
        self.pending_uploads: set[tuple[str, str]] = set()
        self.receipts: OrderedDict[tuple[str, str], tuple[float, str, int]] = OrderedDict()

    def pause(self) -> None:
        # 锁定后重新解锁可继续使用链接，但锁定前正在上传的请求必须重新开始。
        self.lock_generation += 1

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

    @staticmethod
    def _validate_kinds(kinds: object) -> str:
        if (not isinstance(kinds, list) or len(kinds) > len(KIND_GROUPS)
                or any(not isinstance(kind, str) or kind not in KIND_GROUPS for kind in kinds)):
            raise ValueError("请选择有效的文件类型")
        return ",".join(kind for kind in KIND_GROUPS if kind in kinds)

    @staticmethod
    def _public(drop: Row) -> dict[str, object]:
        return {"expires_at": drop["expires_at"], "kinds": drop["kinds"].split(",") if drop["kinds"] else []}

    def _token_key(self) -> bytes:
        return derive_subkey(self.user.accounts.keystore.require_kek(), "file-drop-token")

    def _token(self, drop: Row) -> str:
        return open_sealed(self._token_key(), drop["token_enc"], f"file-drop:{drop['id']}").decode("ascii")

    def _owner_link(self, drop: Row) -> dict[str, object]:
        return {**self._public(drop), "id": drop["id"], "token": self._token(drop), "path": drop["path"],
                "file_count": drop["file_count"]}

    def list(self, token: str, path: str) -> dict[str, list[dict[str, object]]]:
        owner = self._owner(token)
        path = self._folder_path(path)
        rows = self.metadata.db.execute("SELECT * FROM file_drops WHERE user_id=? AND bucket_id=? AND path=? "
                                        "AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at DESC,id",
                                        (owner.id, owner.bucket_id, path, time.time())).fetchall()
        return {"items": [self._owner_link(row) for row in rows if self._folder_available(row)]}

    def create(self, token: str, csrf: str, path: object, ttl_seconds: object, kinds: object) -> dict[str, object]:
        owner = self._owner(token, csrf, mutation=True)
        path = self._folder_path(path)
        if ttl_seconds is not None and (type(ttl_seconds) is not int or not 60 <= ttl_seconds <= self.MAX_TTL_SECONDS):
            raise ValueError("有效期需在 1 分钟至 7 天之间，或选择长期有效")
        allowed = self._validate_kinds(kinds)
        now = time.time()
        expires_at = int(now) + ttl_seconds if ttl_seconds is not None else None
        with self.metadata.transaction() as db:
            account = db.execute("SELECT 1 FROM users WHERE id=? AND bucket_id=? AND status='active'",
                                 (owner.id, owner.bucket_id)).fetchone()
            if account is None:
                raise NotFoundError("投递链接不可用")
            if not is_unshared_folder(db, owner.bucket_id, path):
                raise ValueError("请选择已存在且未公开分享的普通文件夹")
            db.execute("DELETE FROM file_drops WHERE expires_at<=?", (now,))
            if (db.execute("SELECT COUNT(*) FROM file_drops WHERE user_id=?", (owner.id,)).fetchone()[0] >= self.MAX_OWNER_LINKS
                    or db.execute("SELECT COUNT(*) FROM file_drops").fetchone()[0] >= self.MAX_LINKS):
                raise ValueError("活跃投递链接已达到上限，请关闭旧链接或等它到期")
            marker = db.execute("SELECT modified_at,blob_uuid FROM objects WHERE bucket_id=? AND key=?",
                                (owner.bucket_id, path)).fetchone()
            if marker is not None:
                if marker["blob_uuid"] is not None:
                    raise ValueError("请选择一个普通文件夹")
                marker_at = marker["modified_at"]
            else:
                # 为隐式目录补齐标记，后续同名重建或移入其他目录不会继承这条投递链接。
                marker_at = self.user.objects._write_directory_marker(Scope(owner.bucket_id, path), path).modified_at
            drop_id = secrets.token_hex(8)
            while db.execute("SELECT 1 FROM file_drops WHERE id=?", (drop_id,)).fetchone() is not None:
                drop_id = secrets.token_hex(8)
            capability = f"{drop_id}-{secrets.token_urlsafe(24)}"
            encrypted = seal(self._token_key(), capability.encode("ascii"), f"file-drop:{drop_id}")
            db.execute("INSERT INTO file_drops(id,token_enc,user_id,bucket_id,path,marker_at,created_at,expires_at,kinds) "
                       "VALUES(?,?,?,?,?,?,?,?,?)",
                       (drop_id, encrypted, owner.id, owner.bucket_id, path, marker_at, now, expires_at, allowed))
        return {"id": drop_id, "token": capability, "path": path, "file_count": 0,
                "expires_at": expires_at, "kinds": allowed.split(",") if allowed else []}

    def revoke(self, token: str, csrf: str, drop_id: str) -> None:
        owner = self._owner(token, csrf, mutation=True)
        with self.metadata.transaction() as db:
            deleted = db.execute("DELETE FROM file_drops WHERE id=? AND user_id=? AND bucket_id=?",
                                 (drop_id, owner.id, owner.bucket_id))
            if not deleted.rowcount:
                raise NotFoundError("投递链接不可用")

    @staticmethod
    def _unavailable() -> FileDropError:
        return FileDropError(410, "drop_unavailable", "这个投递链接已失效，请联系接收方获取新链接")

    def _require_unlocked(self, generation: int | None = None) -> None:
        if not self.user.accounts.keystore.unlocked or (generation is not None and generation != self.lock_generation):
            raise FileDropError(423, "drop_locked", "接收方服务已锁定，请稍后重试")

    def _folder_available(self, drop: Row) -> bool:
        db = self.metadata.db
        bucket, path = drop["bucket_id"], drop["path"]
        return (is_unshared_folder(db, bucket, path)
                and db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key=? AND modified_at=? AND blob_uuid IS NULL",
                               (bucket, path, drop["marker_at"])).fetchone() is not None)

    def _active(self, drop: Row | None) -> Row:
        if (drop is None or (drop["expires_at"] is not None and drop["expires_at"] <= time.time())
                or not self._folder_available(drop)):
            raise self._unavailable()
        return drop

    def _record(self, drop_id: str) -> Row | None:
        return self.metadata.db.execute(
            "SELECT d.* FROM file_drops d JOIN users u ON u.id=d.user_id AND u.bucket_id=d.bucket_id "
            "WHERE d.id=? AND u.status='active'", (drop_id,)).fetchone()

    def _resolve(self, authorization: str) -> Row:
        self._require_unlocked()
        match = re.fullmatch(r"(?i:Bearer) (([0-9a-f]{16})-[A-Za-z0-9_-]{32})", authorization)
        drop = self._record(match[2]) if match else None
        if drop is None or not secrets.compare_digest(self._token(drop), match[1]):
            raise self._unavailable()
        return self._active(drop)

    def _check(self, drop_id: str, generation: int) -> None:
        self._require_unlocked(generation)
        self._active(self._record(drop_id))

    def info(self, authorization: str) -> dict[str, object]:
        return self._public(self._resolve(authorization))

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

    def _target(self, drop: Row, name: str) -> str:
        bucket, key = drop["bucket_id"], drop["path"] + name
        db = self.metadata.db
        reserved = {path for bucket_id, path in self.pending_paths if bucket_id == bucket}
        if key in reserved or self.user.objects._file_or_folder_exists(db, bucket, key):
            key = self.user.objects._free_name(db, bucket, key, reserved, avoid_folders=True)
        if len(key.encode("utf-8")) > 1024:
            raise ValueError("文件名称过长，请缩短名称后重试")
        return key

    @staticmethod
    def _require_kind(kinds: set[str], sniffed: str | None) -> None:
        # 列表的扩展名回退不用于准入。尚未识别的容器不能仅凭扩展名变成某种文件。
        certainty, _, mime = (sniffed or "").partition(":")
        if certainty == "text":
            kind = "text"
        elif certainty in ("exact", "zip"):
            kind = {"video/mp2t": "video", "application/x-xz": "archive"}.get(mime) or kind_of("", mime)
        else:
            kind = None
        if kind not in kinds:
            raise FileDropError(415, "drop_kind", "这份文件的类型不在接收方允许的范围内")

    async def _bounded_body(self, size: int, body, authorize):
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
                authorize()
                last_check = time.monotonic()
            yield chunk
        if total != size:
            raise ValueError("文件大小与声明不一致")

    async def _verified_body(self, body, size: int, kinds: set[str]):
        # 只缓存嗅探所需的前缀，避免等完整上传后才告知类型不匹配。
        prefix = bytearray()
        remaining = min(size, HEAD_BYTES)
        async for chunk in body:
            if not remaining:
                yield chunk
                continue
            consumed = min(remaining, len(chunk))
            prefix.extend(chunk[:consumed])
            remaining -= consumed
            if not remaining:
                self._require_kind(kinds, sniff(bytes(prefix)))
                yield bytes(prefix)
                if consumed < len(chunk):
                    yield chunk[consumed:]

    def _receipt(self, receipt_id: tuple[str, str], original: str, size: int) -> bool:
        saved = self.receipts.get(receipt_id)
        if saved is None:
            return False
        expires, saved_name, saved_size = saved
        if expires <= time.monotonic():
            self.receipts.pop(receipt_id)
            return False
        if (saved_name, saved_size) != (original, size):
            raise ValueError("上传信息已变更，请重新选择文件")
        return True

    @contextmanager
    def _commit(self, receipt_id: tuple[str, str], original: str, size: int, key: str, bucket: int,
                kinds: set[str], authorize):
        def check(db: Connection, sniffed: str | None) -> None:
            authorize()
            if kinds:
                self._require_kind(kinds, sniffed)
            if self.user.objects._file_or_folder_exists(db, bucket, key):
                raise VersionConflict("保存位置已有同名项目")
            db.execute("UPDATE file_drops SET file_count=file_count+1 WHERE id=?", (receipt_id[0],))

        # 授权、目录有效性、类型及计数与对象在同一事务提交。回执在成功后同步登记。
        yield check
        now = time.monotonic()
        while self.receipts and (len(self.receipts) >= self.MAX_RECEIPTS or next(iter(self.receipts.values()))[0] <= now):
            self.receipts.popitem(last=False)
        self.receipts[receipt_id] = (now + self.RECEIPT_SECONDS, original, size)

    async def upload(self, authorization: str, upload_id: str, raw_name: str, raw_size: str, body) -> dict[str, str]:
        drop = self._resolve(authorization)
        if not re.fullmatch(r"[0-9a-f]{32}", upload_id):
            raise ValueError("上传编号无效")
        original, name = self._name(raw_name)
        if not re.fullmatch(r"[0-9]{1,18}", raw_size) or (size := int(raw_size)) == 0:
            raise ValueError("请选择有内容的文件，且必须提供文件大小")
        receipt_id = (drop["id"], upload_id)
        if self._receipt(receipt_id, original, size):
            return {"name": original}
        if (len(self.pending_uploads) >= self.ACTIVE_LIMIT or receipt_id in self.pending_uploads
                or sum(active[0] == drop["id"] for active in self.pending_uploads) >= self.ACTIVE_PER_LINK):
            raise WorkBusyError()
        key = self._target(drop, name)
        bucket, generation = drop["bucket_id"], self.lock_generation
        reserved = (bucket, key)
        kinds = set(drop["kinds"].split(",")) if drop["kinds"] else set()

        def authorize():
            self._check(drop["id"], generation)

        self.pending_paths.add(reserved)
        self.pending_uploads.add(receipt_id)
        try:
            async with asyncio.timeout(self.MAX_UPLOAD_SECONDS):
                scope = Scope(bucket, drop["path"], authorize=authorize)
                stream = self._bounded_body(size, body, authorize)
                if kinds:
                    stream = self._verified_body(stream, size, kinds)
                await self.user.objects.put_object(scope, key, stream, size=size, if_absent=True, buffered=True,
                                                   commit_guard=self._commit(receipt_id, original, size, key, bucket, kinds, authorize))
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
            self.pending_uploads.remove(receipt_id)
        return {"name": original}
