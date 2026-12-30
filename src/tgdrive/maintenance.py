"""维护任务：GC、scrub、清理、加密元数据备份与后台调度。

每个任务都是幂等的 ``run_once`` 调用；``MaintenanceScheduler`` 在服务进程内按固定间隔
调用它们，管理员也可以在控制台手动触发。备份只包含 SQLite 元数据：密文分片仍保存在
Telegram 频道（或本地 BlobStore）中，恢复时两者都必须可用。
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import json
import logging
import math
import os
import re
import secrets
import sqlite3
import tempfile
import threading
import time
from contextlib import closing
from dataclasses import asdict, dataclass
from pathlib import Path

from .audit import AuditLog
from .blobengine import BlobEngine
from .blobstore import BlobStore
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from .crypto import KdfParams, derive_kek, derive_subkey, open_sealed, verify_check_blob
from .keystore import KeyStore
from .metadata import Metadata
from .telegram import TelegramRateLimitError, TelegramTransientError

log = logging.getLogger("tgdrive.maintenance")


@dataclass(frozen=True)
class GcReport:
    processed: int
    deleted: int
    failed: int
    dead: int = 0
    delete_forbidden: int = 0


@dataclass(frozen=True)
class ScrubReport:
    checked: int
    bad: list[tuple[str, list[tuple[int, int]]]]
    wrapped: bool = False
    bytes: int = 0
    repaired: int = 0


@dataclass(frozen=True)
class CleanupReport:
    aborted_uploads: int
    stale_blobs: int
    expired_upload_records: int


def _get_state(metadata: Metadata, key: str, default=None):
    row = metadata.db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    if row is None:
        return default
    try:
        return json.loads(row["value"])
    except ValueError:
        return default


def _set_state(metadata: Metadata, key: str, value) -> None:
    with metadata.transaction() as db:
        db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                   (key, json.dumps(value, ensure_ascii=False, separators=(",", ":"))))


class GarbageCollector:
    # 失败超过这个次数的条目不再重试，避免永久失败的条目堵住队列头部。
    MAX_ATTEMPTS = 8
    # 只返回固定分类与处理建议，不把分片引用、文件标识或错误中的凭据交给界面。
    FAILURE_REASONS = (
        ("message_missing", "远端消息已不存在", "可重新尝试；已不存在的消息将按已清理处理。",
         ("message to delete not found",)),
        ("delete_forbidden", "Telegram 拒绝删除消息",
         "可能超过 Bot API 的 48 小时删除时限，或缺少频道删除权限；请先核实，反复重试无法解除这些限制。",
         ("message can't be deleted", "message cannot be deleted", "message_delete_forbidden")),
        ("storage_unavailable", "原存储通道或分片引用不可用",
         "请检查并恢复原 Bot 与频道配置；配置不可用时仍会保留清理记录。",
         ("unknown bot:", "需要解锁并保留对应 bot 配置", "invalid telegram blob reference",
          '"v":1,"bot":', '"v": 1, "bot":')),
        ("channel_unavailable", "无法访问原频道", "请确认原频道仍存在，且原 Bot 仍在频道中。",
         ("chat not found", "bot was kicked", "bot is not a member", "channel_private")),
        ("permission", "Bot 凭据或权限不可用", "请检查 Bot token 和原频道管理员权限后重试。",
         ("unauthorized", "forbidden", "not enough rights", "chat_admin_required")),
        ("rate_limit", "Telegram 暂时限流", "请等待限流解除后重试，避免连续重复提交。",
         ("too many requests", "retry after", "限流")),
        ("network", "连接存储服务失败", "请检查服务器网络与代理，恢复连接后重试。",
         ("timed out", "timeout", "connection", "network", "name or service not known", "temporary failure")),
    )

    def __init__(self, metadata: Metadata, store: BlobStore) -> None:
        self.metadata, self.store = metadata, store

    def dead_count(self) -> int:
        return int(self.metadata.db.execute("SELECT COUNT(*) FROM gc_queue WHERE attempts >= ?",
                                            (self.MAX_ATTEMPTS,)).fetchone()[0])

    @classmethod
    def _failure_reason(cls, error: str) -> str:
        message = error.lower()
        for reason, _, _, patterns in cls.FAILURE_REASONS:
            if any(pattern in message for pattern in patterns):
                return reason
        return "other"

    def failure_summary(self) -> list[dict[str, object]]:
        # 在 SQL 中聚合为有限个分类，避免把大量分片引用或逐项错误读入内存。
        cases, params = [], []
        labels = {"other": ("其他存储删除错误", "失败记录已保留，请检查原存储配置；重试后仍失败时继续排查。")}
        for reason, label, hint, patterns in self.FAILURE_REASONS:
            cases.append("WHEN " + " OR ".join("INSTR(LOWER(COALESCE(last_error,'')),?)>0" for _ in patterns) + " THEN ?")
            params.extend(patterns)
            params.append(reason)
            labels[reason] = (label, hint)
        params.append(self.MAX_ATTEMPTS)
        rows = self.metadata.db.execute(
            "SELECT CASE " + " ".join(cases) + " ELSE 'other' END AS reason,COUNT(*) AS count,"
            "SUM(CASE WHEN attempts>=? THEN 1 ELSE 0 END) AS dead "
            "FROM gc_queue WHERE attempts>0 GROUP BY reason ORDER BY count DESC,reason", params).fetchall()
        return [{"reason": row["reason"], "count": int(row["count"]), "dead": int(row["dead"]),
                 "label": labels[row["reason"]][0], "hint": labels[row["reason"]][1]} for row in rows]

    async def run_once(self, *, limit: int = 100) -> GcReport:
        if limit <= 0:
            raise ValueError("limit must be positive")
        # 按失败次数优先处理新条目：失败过的条目排在后面，不会挡住其他分片的回收。
        rows = self.metadata.db.execute(
            "SELECT id,blob_ref FROM gc_queue WHERE attempts < ? ORDER BY attempts, id LIMIT ?",
            (self.MAX_ATTEMPTS, limit),
        ).fetchall()
        deleted = failed = delete_forbidden = 0
        for row in rows:
            try:
                await self.store.delete(row["blob_ref"])
            except Exception as exc:
                error = str(exc)[:1000]
                failed += 1
                if self._failure_reason(error) == "delete_forbidden":
                    delete_forbidden += 1
                with self.metadata.transaction() as db:
                    db.execute("UPDATE gc_queue SET attempts=attempts+1,last_error=? WHERE id=?",
                               (error, row["id"]))
            else:
                deleted += 1
                with self.metadata.transaction() as db:
                    db.execute("DELETE FROM gc_queue WHERE id=?", (row["id"],))
        return GcReport(len(rows), deleted, failed, self.dead_count(), delete_forbidden)

    def retry_dead(self) -> int:
        """把放弃重试的条目重新放回队列（例如修复了 Bot 配置之后）。"""
        with self.metadata.transaction() as db:
            return db.execute("UPDATE gc_queue SET attempts=0 WHERE attempts >= ?", (self.MAX_ATTEMPTS,)).rowcount


class ScrubInterrupted(RuntimeError):
    """巡检因网络持续中断而提前结束；已检查的进度已保存，下次从中断处继续。"""


class Scrubber:
    """巡检：按每轮字节预算（而不是文件数）读取分片并校验。视频库里一个文件可能有几 GB，按文件数巡检会让每天的
    Telegram 读取量不可控。每轮至少检查一个 Blob，保证游标总能前进。"""
    CURSOR_KEY = "maintenance.scrub_cursor"
    DEFAULT_BUDGET = 2 * 1024 ** 3  # 每轮（默认每天）2 GiB
    # 存储层对单次读取只重试约 3 秒；巡检一轮要读几千个分片，偶尔断网几十秒不该让整轮作废。
    # 同一个文件遇到网络错误时按这些间隔（秒）再试，仍失败就保存进度、提前结束本轮。
    NETWORK_RETRY_DELAYS = (15.0, 60.0)

    def __init__(self, metadata: Metadata, engine: BlobEngine) -> None:
        self.metadata, self.engine = metadata, engine
        # 由应用工厂注入：返回「下载与资源」里的每日读取量（字节，0 为关闭）。未注入时用默认值。
        self.budget_source = None

    def budget(self) -> int:
        if self.budget_source is None:
            return self.DEFAULT_BUDGET
        value = self.budget_source()
        return value if type(value) is int and value >= 0 else self.DEFAULT_BUDGET

    async def run_once(self, *, limit: int = 100, deep: bool = False, budget: int | None = None) -> ScrubReport:
        """从上次停下的位置继续检查，检查到末尾后从头开始，保证所有文件轮流被覆盖。

        limit 是一轮最多检查的 Blob 数，budget 是一轮最多读取的密文字节数（默认取设置）。
        存储拒绝访问（StorageAccessError）时停止本轮、不移动游标，也不把分片记成损坏。
        网络中断（连接被关闭、超时、限流）时先等待重试同一个文件；仍失败则把游标停在最后检查完的文件，
        抛出 ScrubInterrupted（中文说明 + 原始错误），已检查的文件不会在下一轮重复读取。"""
        if limit <= 0:
            raise ValueError("limit must be positive")
        budget = self.budget() if budget is None else budget
        cursor = _get_state(self.metadata, self.CURSOR_KEY)
        args: tuple = (limit,)
        where = "status='complete'"
        if cursor:
            where += " AND (created_at, uuid) > (?, ?)"
            args = (cursor[0], cursor[1], limit)
        rows = self.metadata.db.execute(
            "SELECT uuid, created_at, COALESCE(size,0) + (SELECT COALESCE(SUM(c.cipher_size),0) FROM chunk_replicas r JOIN chunks c "
            "ON c.blob_uuid=r.blob_uuid AND c.part_no=r.part_no AND c.sub_idx=r.sub_idx WHERE r.blob_uuid=blobs.uuid) AS size "
            f"FROM blobs WHERE {where} ORDER BY created_at, uuid LIMIT ?", args).fetchall()
        bad: list[tuple[str, list[tuple[int, int]]]] = []
        checked = spent = repaired = 0
        last = None
        for row in rows:
            if checked and spent + int(row["size"]) > budget:
                break
            try:
                failures = await self._scrub_blob(row["uuid"], deep)
                if failures:
                    # 有第二份副本的先修复，只有修不好的才报告为损坏。
                    remaining = await self.engine.repair(row["uuid"], failures)
                    repaired += len(failures) - len(remaining)
                    failures = remaining
            except (TelegramRateLimitError, TelegramTransientError, OSError) as exc:
                if last is not None:
                    _set_state(self.metadata, self.CURSOR_KEY, [last["created_at"], last["uuid"]])
                detail = (str(exc) or exc.__class__.__name__)[:200]
                log.warning("文件校验因网络中断提前结束：已检查 %d 个文件，%s", checked, detail)
                raise ScrubInterrupted(f"读取 Telegram 时网络中断，本轮已检查 {checked} 个文件，下次从中断处继续（{detail}）") from exc
            if failures:
                bad.append((row["uuid"], failures))
            checked += 1
            spent += int(row["size"])
            last = row
        wrapped = checked == len(rows) and len(rows) < limit
        if wrapped:
            _set_state(self.metadata, self.CURSOR_KEY, None)
        elif last is not None:
            _set_state(self.metadata, self.CURSOR_KEY, [last["created_at"], last["uuid"]])
        return ScrubReport(checked, bad, wrapped, spent, repaired)

    async def _scrub_blob(self, blob_uuid: str, deep: bool) -> list[tuple[int, int]]:
        for delay in (*self.NETWORK_RETRY_DELAYS, None):
            try:
                return await self.engine.scrub(blob_uuid, deep=deep)
            except (TelegramRateLimitError, TelegramTransientError, OSError):
                if delay is None:
                    raise
                await asyncio.sleep(delay)
        raise AssertionError("unreachable")


class MediaRetyper:
    """修正类型不是图片的图片：内容识别（sniff.py）上线前保存的文件、引用它们的秒传副本，以及按旧规则把陌生品牌的
    ISO-BMFF 图片认成 MP4 的文件，类型可能是 video/*（显示为视频却无法播放）或来源给的 application/force-download 等
    （显示为「其他文件」不能预览）。只检查文件名像图片、类型不是图片、内容识别结果缺失或可能误判的 Blob：重读开头 64 KiB 重新识别，改正后清掉「无法生成封面」的记录让封面重新生成。
    按 Blob 编号游标分批处理，扫完一遍记下版本，之后不再重复读取（新写入的文件已在写入时按新规则识别）。"""
    CURSOR_KEY = "maintenance.retype_cursor"
    DONE_KEY = "maintenance.retype_done"
    VERSION = 2  # 2：从「类型是音视频」扩大到「类型不是图片」
    HEAD = 64 * 1024
    _IMAGE_NAMES = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".heic", ".heif", ".bmp", ".tif", ".tiff", ".jxl")

    def __init__(self, metadata: Metadata, engine: BlobEngine) -> None:
        self.metadata, self.engine = metadata, engine

    async def run_once(self, *, limit: int = 40) -> dict[str, object]:
        from . import exif
        from .sniff import HEAD_BYTES, resolve, sniff
        if _get_state(self.metadata, self.DONE_KEY) == self.VERSION:
            return {"done": True}
        cursor = _get_state(self.metadata, self.CURSOR_KEY) or ""
        names = " OR ".join("lower(o.key) LIKE ?" for _ in self._IMAGE_NAMES)

        def candidates():
            return self.metadata.db.execute(
                "SELECT o.blob_uuid AS blob, MIN(o.bucket_id) AS bucket_id, b.size AS size FROM objects o JOIN blobs b ON b.uuid=o.blob_uuid "
                "WHERE o.blob_uuid > ? AND b.status='complete' AND coalesce(o.content_type,'') NOT LIKE 'image/%' "
                f"AND (b.sniffed IS NULL OR b.sniffed IN ('exact:video/mp4', 'exact:audio/mp4', 'unknown:') OR b.sniffed LIKE 'exact:image/%') AND ({names}) "
                "GROUP BY o.blob_uuid ORDER BY o.blob_uuid LIMIT ?",
                (cursor, *[f"%{suffix}" for suffix in self._IMAGE_NAMES], limit)).fetchall()
        rows = await self.metadata.run_in_thread(candidates)
        checked = fixed = failed = 0
        for row in rows:
            checked += 1
            try:
                head = b"".join([piece async for piece in self.engine.stream(row["blob"], 0, min(row["size"] or 0, self.HEAD),
                                                                               bucket_id=row["bucket_id"], background=True)])
            except Exception:  # 读不到（已删除、存储暂时不可用）就跳过，不影响其他文件
                failed += 1
                continue
            detected = sniff(head[:HEAD_BYTES])

            def apply(blob=row["blob"], detected=detected, taken=exif.taken_at(head)) -> int:
                changed = 0
                with self.metadata.transaction() as db:
                    db.execute("UPDATE blobs SET sniffed=?, taken_at=COALESCE(?, taken_at) WHERE uuid=?", (detected, taken, blob))
                    for item in db.execute("SELECT bucket_id, key, content_type FROM objects WHERE blob_uuid=? "
                                           "AND coalesce(content_type,'') NOT LIKE 'image/%'", (blob,)).fetchall():
                        value = resolve(detected, item["content_type"], item["key"])
                        if value and value.startswith("image/"):
                            db.execute("UPDATE objects SET content_type=? WHERE bucket_id=? AND key=?", (value, item["bucket_id"], item["key"]))
                            changed += 1
                    if changed:
                        db.execute("DELETE FROM thumbnails WHERE blob_uuid=? AND variant='none'", (blob,))
                return changed
            fixed += await self.metadata.run_in_thread(apply)
        if len(rows) < limit:
            _set_state(self.metadata, self.DONE_KEY, self.VERSION)
            _set_state(self.metadata, self.CURSOR_KEY, None)
        elif rows:
            _set_state(self.metadata, self.CURSOR_KEY, rows[-1]["blob"])
        return {"checked": checked, "fixed": fixed, "failed": failed, "done": len(rows) < limit}


class Cleaner:
    """回收中断或放弃的写入：未完成的分段上传、崩溃遗留的临时 Blob、过期的分段上传记录。"""

    def __init__(self, metadata: Metadata, *, upload_ttl: float = 7 * 86400, stale_blob_ttl: float = 2 * 86400) -> None:
        self.metadata, self.upload_ttl, self.stale_blob_ttl = metadata, upload_ttl, stale_blob_ttl

    def _discard_blob(self, db, blob_uuid: str, now: float) -> None:
        db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at) SELECT blob_ref,? FROM chunks WHERE blob_uuid=?", (now, blob_uuid))
        db.execute("DELETE FROM blobs WHERE uuid=?", (blob_uuid,))

    def run_once(self, *, now: float | None = None, limit: int = 500) -> CleanupReport:
        if limit < 1:
            raise ValueError("limit must be positive")
        now = time.time() if now is None else now
        aborted = stale = expired = 0
        with self.metadata.transaction() as db:
            for row in db.execute("SELECT upload_id, blob_uuid FROM uploads WHERE completed_at IS NULL AND last_activity < ? "
                                  "AND NOT EXISTS (SELECT 1 FROM offline_tasks t WHERE t.upload_id=uploads.upload_id AND t.status IN ('queued','running','interrupted')) ORDER BY last_activity LIMIT ?",
                                  (now - self.upload_ttl, limit)).fetchall():
                db.execute("DELETE FROM uploads WHERE upload_id=?", (row["upload_id"],))
                self._discard_blob(db, row["blob_uuid"], now)
                aborted += 1
            # 已完成的记录只用于幂等重试；过期后删除记录本身，Blob 由对象继续引用。
            expired = db.execute("DELETE FROM uploads WHERE upload_id IN (SELECT upload_id FROM uploads WHERE completed_at IS NOT NULL AND completed_at < ? ORDER BY completed_at LIMIT ?)",
                                 (now - self.upload_ttl, limit)).rowcount
            for row in db.execute(
                    "SELECT uuid FROM blobs b WHERE status='uploading' AND created_at < ? AND refcount = 0 "
                    "AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.blob_uuid=b.uuid) ORDER BY created_at,uuid LIMIT ?",
                    (now - self.stale_blob_ttl, limit)).fetchall():
                self._discard_blob(db, row["uuid"], now)
                stale += 1
        return CleanupReport(aborted, stale, expired)


def _snapshot_kek(passphrase: str, salt: bytes, params: dict[str, int]) -> bytes:
    # 备份头只有在派生密钥后才能认证。先约束其声明的 Argon2 资源消耗。
    kdf = KdfParams(**params)
    if (not isinstance(salt, bytes) or len(salt) != 16
            or any(type(value) is not int for value in kdf.as_dict().values())
            or not 1 <= kdf.lanes <= 16 or not 1 <= kdf.iterations <= 10
            or not 8 * kdf.lanes <= kdf.memory_kib <= 256 * 1024):
        raise ValueError("备份的密钥参数超出支持范围")
    return derive_kek(passphrase, salt, kdf)


class EncryptedSnapshotStore:
    MAGIC = b"TGD-SNAPSHOT-1\x00"
    # v2 在明文头部携带 KDF 盐与参数，因此只凭加密口令就能解密，不依赖被备份的数据库本身。
    MAGIC_V2 = b"TGD-SNAPSHOT-2\x00"
    AAD = b"tgdrive-snapshot-v1"

    def __init__(self, metadata: Metadata, keystore: KeyStore) -> None:
        self.metadata, self.keystore = metadata, keystore

    def _capture(self, target: sqlite3.Connection) -> tuple[dict, bytes]:
        # WAL 读事务固定数据库版本；仅捕获版本和 KEK 时持锁，复制期间允许正常读写。
        if self.metadata.path == ":memory:":
            with self.keystore.consistency_lock:
                row = dict(self.metadata.get_key_row())
                kek = self.keystore.require_kek()
                self.metadata.db.backup(target)
                return row, kek
        source = sqlite3.connect(self.metadata.path)
        source.row_factory = sqlite3.Row
        try:
            with self.keystore.consistency_lock:
                source.execute("BEGIN")
                row = dict(source.execute("SELECT * FROM keys WHERE id=1").fetchone())
                kek = self.keystore.require_kek()
            source.backup(target, pages=256)
            return row, kek
        finally:
            source.close()

    def create(self, destination: str | Path) -> Path:
        """固定密钥与快照版本，分块加密并原子发布；继续使用兼容的 v2 格式。"""
        destination = Path(destination).expanduser()
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_name(f".{destination.name}.{secrets.token_hex(6)}.tmp")
        try:
            with tempfile.TemporaryDirectory(prefix="tgdrive-snapshot-") as workdir:
                plain_path = Path(workdir) / "meta.db"
                target = sqlite3.connect(plain_path)
                try:
                    row, kek = self._capture(target)
                    # 缩略图是可再生的展示缓存，不进入备份；恢复后由后台生成器或浏览器补生成。
                    # 文件助手调用日志只是运维元数据，同样不进入备份。
                    tables = {name for (name,) in target.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                    skipped = ("thumbnails", "thumbnail_legacy", "assistant_calls")
                    if tables & set(skipped):
                        for table in skipped:
                            if table in tables:
                                target.execute(f"DELETE FROM {table}")
                        target.commit()
                        target.execute("VACUUM")
                finally:
                    target.close()
                header = json.dumps({"kdf_salt": base64.b64encode(row["kdf_salt"]).decode(),
                                     "kdf_params": json.loads(row["kdf_params"]), "key_version": row["version"],
                                     "created_at": time.time()}, separators=(",", ":")).encode()
                nonce = os.urandom(12)
                encryptor = Cipher(algorithms.AES(derive_subkey(kek, "snapshot")), modes.GCM(nonce)).encryptor()
                encryptor.authenticate_additional_data(self.AAD + header)
                # 创建时即限制权限，避免写完之前存在可读窗口。
                with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
                    output.write(self.MAGIC_V2 + len(header).to_bytes(4, "big") + header + nonce)
                    with plain_path.open("rb") as source:
                        while chunk := source.read(1024 * 1024):
                            output.write(encryptor.update(chunk))
                    output.write(encryptor.finalize())
                    output.write(encryptor.tag)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, destination)
            return destination
        finally:
            temporary.unlink(missing_ok=True)

    @classmethod
    def _parse(cls, payload: bytes) -> tuple[dict | None, bytes, bytes]:
        if payload.startswith(cls.MAGIC_V2):
            body = payload[len(cls.MAGIC_V2):]
            size = int.from_bytes(body[:4], "big")
            header_bytes = body[4:4 + size]
            return json.loads(header_bytes), cls.AAD + header_bytes, body[4 + size:]
        if payload.startswith(cls.MAGIC):
            return None, cls.AAD, payload[len(cls.MAGIC):]
        raise ValueError("不是 tgdrive 备份文件")

    def open(self, snapshot: str | Path) -> bytes:
        """用当前已解锁的 KEK 解密（口令未更换过时可用）。"""
        _, aad, sealed = self._parse(Path(snapshot).read_bytes())
        return open_sealed(derive_subkey(self.keystore.require_kek(), "snapshot"), sealed, aad)

    @classmethod
    def open_with_passphrase(cls, snapshot: str | Path, passphrase: str) -> bytes:
        """只凭备份文件和备份时的加密口令解密，用于灾难恢复。"""
        header, aad, sealed = cls._parse(Path(snapshot).read_bytes())
        if header is None:
            raise ValueError("旧格式备份不包含密钥参数，无法仅凭口令恢复")
        kek = _snapshot_kek(passphrase, base64.b64decode(header["kdf_salt"], validate=True), header["kdf_params"])
        try:
            return open_sealed(derive_subkey(kek, "snapshot"), sealed, aad)
        except Exception as exc:
            raise ValueError("加密口令不正确，或备份文件已损坏") from exc

    @classmethod
    def decrypt_to(cls, snapshot: str | Path, destination: str | Path, passphrase: str,
                   *, kind: str | None = None) -> None:
        """分块解密至新的临时文件；认证失败不留下部分明文。"""
        destination = Path(destination)
        created = False
        try:
            with Path(snapshot).open("rb") as source:
                if source.read(len(cls.MAGIC_V2)) != cls.MAGIC_V2:
                    raise ValueError("备份不包含密钥参数，无法仅凭口令恢复")
                header_size = int.from_bytes(source.read(4), "big")
                if not 0 < header_size <= 65536:
                    raise ValueError("备份头部损坏")
                header_bytes = source.read(header_size)
                header = json.loads(header_bytes)
                if header.get("kind") != kind:
                    raise ValueError("归档类型与操作不匹配")
                kek = _snapshot_kek(passphrase, base64.b64decode(header["kdf_salt"], validate=True), header["kdf_params"])
                nonce = source.read(12)
                start = source.tell()
                source.seek(0, os.SEEK_END)
                remaining = source.tell() - start - 16
                if remaining < 0:
                    raise ValueError("备份文件已截断")
                source.seek(-16, os.SEEK_END)
                decryptor = Cipher(algorithms.AES(derive_subkey(kek, "snapshot")), modes.GCM(nonce, source.read(16))).decryptor()
                decryptor.authenticate_additional_data(cls.AAD + header_bytes)
                source.seek(start)
                descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                created = True
                with os.fdopen(descriptor, "wb") as output:
                    while remaining:
                        chunk = source.read(min(remaining, 1024 * 1024))
                        if not chunk:
                            raise ValueError("备份文件已截断")
                        output.write(decryptor.update(chunk))
                        remaining -= len(chunk)
                    output.write(decryptor.finalize())
                    output.flush()
                    os.fsync(output.fileno())
        except FileExistsError:
            raise
        except Exception as exc:
            if created:
                destination.unlink(missing_ok=True)
            raise ValueError("加密口令不正确，或备份文件已损坏") from exc


class BackupService:
    NAME = re.compile(r"tgdrive-\d{8}-\d{6}(?:-\d+)?\.tgdbak")
    KEEP_KEY = "backup.keep"

    def __init__(self, snapshots: EncryptedSnapshotStore, directory: str | Path, *, keep: int = 14) -> None:
        self.snapshots, self.directory = snapshots, Path(directory)
        saved = _get_state(snapshots.metadata, self.KEEP_KEY, keep)
        self.keep = saved if type(saved) is int and 1 <= saved <= 1000 else keep
        self._lock = threading.Lock()

    def settings(self) -> dict[str, int]:
        return {"keep": self.keep}

    def configure(self, keep: int) -> dict[str, int]:
        if type(keep) is not int or not 1 <= keep <= 1000:
            raise ValueError("备份最大数量必须是 1–1000 的整数")
        with self._lock:
            _set_state(self.snapshots.metadata, self.KEEP_KEY, keep)
            self.keep = keep
            return self.settings()

    def create(self) -> dict[str, object]:
        # 手动与定时备份串行发布和保留，避免同时清理对方刚生成的文件。
        with self._lock:
            return self._create()

    def _create(self) -> dict[str, object]:
        stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
        path = self.snapshots.create(self.directory / f"tgdrive-{stamp}-{time.time_ns()}.tgdbak")
        for old in self.list()[self.keep:]:
            (self.directory / str(old["name"])).unlink(missing_ok=True)
        return {"name": path.name, "size": path.stat().st_size, "created_at": path.stat().st_mtime}

    def list(self) -> list[dict[str, object]]:
        if not self.directory.is_dir():
            return []
        items = []
        # 列表不等待耗时的快照创建；并发删除或轮换时跳过已经移除的文件。
        for path in sorted(self.directory.iterdir(), key=lambda item: item.name, reverse=True):
            if not self.NAME.fullmatch(path.name) or path.is_symlink() or not path.is_file():
                continue
            try:
                info = path.stat()
            except FileNotFoundError:
                continue
            items.append({"name": path.name, "size": info.st_size, "created_at": info.st_mtime})
        return items

    def path(self, name: str) -> Path:
        if not self.NAME.fullmatch(name) or (self.directory / name).is_symlink() or not (self.directory / name).is_file():
            raise FileNotFoundError(name)
        return self.directory / name

    def delete(self, name: str) -> dict[str, str]:
        with self._lock:
            self.path(name).unlink()
        return {"name": name}


def open_snapshot_database(path: Path) -> sqlite3.Connection:
    """只打开独立的明文快照。它没有 WAL，检查期间也没有其他写入者。"""
    db = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro&immutable=1", uri=True)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA trusted_schema=OFF")
    except sqlite3.Error:
        db.close()
        raise
    return db


def validate_snapshot_database(db: sqlite3.Connection, passphrase: str) -> tuple[int, bytes]:
    """检查备份的 SQLite 结构、版本、外键和密钥，返回 schema 版本与 KEK。"""
    try:
        result = db.execute("PRAGMA integrity_check(1)").fetchone()
        if not result or result[0] != "ok":
            raise ValueError("备份中的数据库未通过完整性检查")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if not 0 < version <= Metadata.SCHEMA_VERSION:
            raise ValueError(f"备份的数据库版本 {version} 不在程序支持范围内")
        if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise ValueError("备份中的数据库存在不完整的关联记录")
        key_row = db.execute("SELECT kdf_salt, kdf_params, check_blob FROM keys WHERE id=1").fetchone()
    except sqlite3.DatabaseError as exc:
        raise ValueError("备份中的数据库无法读取或结构不完整") from exc
    if key_row is None:
        raise ValueError("备份缺少加密密钥记录")
    try:
        kek = _snapshot_kek(passphrase, key_row["kdf_salt"], json.loads(key_row["kdf_params"]))
        verify_check_blob(kek, key_row["check_blob"])
    except (TypeError, ValueError) as exc:
        raise ValueError("备份中的密钥参数无效") from exc
    return version, kek


def restore_backup(backup: str | Path, passphrase: str, data_dir: str | Path) -> Path:
    """把备份恢复为数据目录中的 meta.db。原数据库移到 meta.db.before-restore-*，不会被覆盖。

    必须在服务停止时执行。
    """
    data_dir = Path(data_dir).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    staging = data_dir / f".restore-{secrets.token_hex(6)}.db"
    try:
        EncryptedSnapshotStore.decrypt_to(backup, staging, passphrase)
        with closing(open_snapshot_database(staging)) as check:
            validate_snapshot_database(check, passphrase)
        target = data_dir / "meta.db"
        if target.exists():
            os.replace(target, data_dir / f"meta.db.before-restore-{time.time_ns()}")
        for suffix in ("-wal", "-shm"):
            (data_dir / f"meta.db{suffix}").unlink(missing_ok=True)
        os.replace(staging, target)
        return target
    finally:
        staging.unlink(missing_ok=True)


class MaintenanceService:
    STATUS_KEY = "maintenance.last"

    def __init__(self, metadata: Metadata, engine: BlobEngine, store: BlobStore, keystore: KeyStore,
                 *, backup_dir: str | Path | None = None, audit_retention_days: int = 0) -> None:
        if audit_retention_days < 0:
            raise ValueError("审计保留天数不能为负数")
        self.metadata, self.keystore = metadata, keystore
        self.audit_retention_days = audit_retention_days
        self.audit_directory = Path(metadata.path).parent / "audit-archives"
        self.gc = GarbageCollector(metadata, store)
        self.scrub = Scrubber(metadata, engine)
        self.cleaner = Cleaner(metadata)
        self.retyper = MediaRetyper(metadata, engine)
        self.snapshots = EncryptedSnapshotStore(metadata, keystore)
        self.backups = BackupService(self.snapshots, backup_dir or Path(metadata.path).parent / "backups")
        self.trash_purger = None  # 由应用工厂注入：async (now) -> int
        self.thumbnail_migrator = None  # 由应用工厂注入：async () -> dict，旧版内联缩略图转存为系统区对象并清理未登记的对象
        self.assistant_cleaner = None  # 由应用工厂注入：async (now) -> dict，按保留期清理助手留痕与调用日志
        self.assistant_catalog = None  # 由应用工厂注入：async (now) -> dict，每天同步一次模型目录
        self.remote_backup = None  # 由应用工厂注入：backup_remote.RemoteBackup，把备份发到 Telegram 频道

    async def backup(self) -> dict[str, object]:
        """生成本机备份，启用时再发到 Telegram 频道。发送失败不删除本机备份，结果中带上错误说明。"""
        try:
            result = await asyncio.to_thread(self.backups.create)
        except Exception:
            self.record_health_attempt("backup_local", {"failed": True})
            raise
        self.record_health_attempt("backup_local", {"failed": False})
        if self.remote_backup is not None:
            channel = None
            try:
                config = self.remote_backup.settings()
                channel = config["channel"] if config["enabled"] else None
                remote = await self.remote_backup.upload(self.backups.directory / str(result["name"]))
                if remote is not None:
                    result["remote"] = remote
                    self.record_health_attempt("backup_telegram", {"channel": remote["channel"], "failed": False})
            except Exception as exc:
                log.warning("备份发送到 Telegram 失败：%s", type(exc).__name__)
                result["remote_error"] = f"发送到 Telegram 频道失败：{str(exc)[:200]}"
                if channel is not None:
                    self.record_health_attempt("backup_telegram", {"channel": channel, "failed": True})
        return result

    def _last(self) -> dict:
        state = _get_state(self.metadata, self.STATUS_KEY, {})
        return state if isinstance(state, dict) else {}

    def _gc_pending(self) -> int:
        return int(self.metadata.db.execute("SELECT COUNT(*) FROM gc_queue WHERE attempts < ?",
                                            (GarbageCollector.MAX_ATTEMPTS,)).fetchone()[0])

    def status(self) -> dict[str, object]:
        state = self._last()
        state.pop("health", None)
        state["gc_pending"] = self._gc_pending()
        state["gc_dead"] = self.gc.dead_count()
        state["gc_failures"] = self.gc.failure_summary()
        return state

    @staticmethod
    def _time(value) -> float | None:
        return float(value) if type(value) in (int, float) and math.isfinite(value) and value > 0 else None

    def health(self, *, backup_interval: float | None, scrub_interval: float | None) -> dict[str, object]:
        """只汇总当前目录和已登记的维护结果，不读取备份内容或联系 Telegram。"""
        now = time.time()
        state = self._last()
        attempts = state.get("health") or {}

        def overdue(at, interval):
            return at is not None and interval is not None and interval > 0 and now - at >= interval * 2

        def backup_summary(success_at, attempt, interval):
            attempt_at = self._time(attempt.get("at"))
            status = "failed" if attempt.get("failed") else "succeeded"
            if success_at is not None and (attempt_at is None or success_at > attempt_at):
                attempt_at, status = success_at, "succeeded"
            return {"last_success_at": success_at, "last_attempt_at": attempt_at,
                    "last_attempt_status": status if attempt_at is not None else None,
                    "overdue": overdue(success_at, interval)}

        local_success = max(filter(None, (self._time(item["created_at"]) for item in self.backups.list())), default=None)
        legacy_backup = state.get("backup") or {}
        local_attempt = attempts.get("backup_local") or {"at": legacy_backup.get("at"), "failed": "error" in legacy_backup}

        remote_settings = self.remote_backup.settings() if self.remote_backup is not None else {}
        remote_enabled = bool(remote_settings.get("enabled"))
        channel = remote_settings.get("channel")
        remote_success = None
        if channel and self.remote_backup is not None:
            remote_success = max(filter(None, (self._time(item.get("uploaded_at")) for item in self.remote_backup.items()
                                               if item.get("channel") == channel)), default=None)
        remote_attempt = attempts.get("backup_telegram") or {}
        if remote_attempt.get("channel") != channel:
            remote_attempt = {}

        legacy_scrub = state.get("scrub") or {}
        scrub = attempts.get("scrub") or {"at": legacy_scrub.get("at"), "failed": "error" in legacy_scrub,
                                           "bad": legacy_scrub.get("bad", 0)}
        completed = scrub.get("completed_at") if scrub.get("failed") else scrub.get("at")
        scrub_enabled = scrub_interval is not None and scrub_interval > 0 and self.scrub.budget() > 0
        failures = self.gc.failure_summary()
        return {
            "local_backup": backup_summary(local_success, local_attempt, backup_interval),
            "telegram_backup": {"enabled": remote_enabled,
                                **backup_summary(remote_success, remote_attempt, backup_interval if remote_enabled else None)},
            "scrub": {"enabled": scrub_enabled, "last_at": self._time(scrub.get("at")), "failed": bool(scrub.get("failed")),
                      "bad": scrub.get("bad", 0), "overdue": scrub_enabled and overdue(self._time(completed), scrub_interval)},
            "gc": {"pending": self._gc_pending(), "paused": sum(item["dead"] for item in failures),
                   "actionable": sum(item["dead"] for item in failures if item["reason"] != "delete_forbidden")},
        }

    def record_health_attempt(self, task: str, result: dict[str, object]) -> None:
        try:
            self.record(task, result, health_only=True)
        except sqlite3.Error as exc:
            # 磁盘已满或数据库不可写时，也要保留原维护流程的结果与错误。
            log.warning("保存维护健康记录失败：%s", type(exc).__name__)

    def record(self, task: str, result: dict[str, object], *, health_only: bool = False) -> None:
        state = self._last()
        at = time.time()
        if task == "scrub":
            health = state.setdefault("health", {})
            if "error" in result:
                previous = health.get(task)
                if previous is None:
                    legacy = state.get(task) or {}
                    previous = {"completed_at": None if "error" in legacy else legacy.get("at"), "bad": legacy.get("bad", 0)}
                health[task] = {**previous, "at": at, "failed": True}
            else:
                health[task] = {"at": at, "failed": False, "bad": result.get("bad", 0), "completed_at": at}
        elif health_only:
            state.setdefault("health", {})[task] = {"at": at, **result}
        if not health_only:
            state[task] = {"at": at, **result}
        _set_state(self.metadata, self.STATUS_KEY, state)


class MaintenanceScheduler:
    """在服务进程内定期运行维护任务。系统锁定时跳过，单个任务失败不影响其他任务。"""

    def __init__(self, service: MaintenanceService, *, interval: float = 600, scrub_every: float = 86400,
                 scrub_batch: int = 5000, backup_every: float = 86400) -> None:
        self.service, self.interval = service, interval
        self.scrub_every, self.scrub_batch, self.backup_every = scrub_every, scrub_batch, backup_every
        self._task: asyncio.Task | None = None

    def _due(self, task: str, every: float, now: float) -> bool:
        last = (self.service.status().get(task) or {}).get("at")
        return last is None or now - float(last) >= every

    async def tick(self, *, now: float | None = None) -> dict[str, object]:
        if not self.service.keystore.unlocked:
            return {}
        now = now or time.time()
        done: dict[str, object] = {}
        steps = [
            ("cleanup", lambda: self._cleanup(now)),
            ("gc", lambda: self._gc()),
        ]
        if self.service.audit_retention_days:
            steps.append(("audit_archive", lambda: self.service.metadata.run_in_thread(
                AuditLog(self.service.metadata).archive, self.service.audit_directory, self.service.keystore,
                days=self.service.audit_retention_days, now=now)))
        if self.service.trash_purger is not None:
            steps.append(("trash", lambda: self._purge(now)))
        if self.service.thumbnail_migrator is not None:
            steps.append(("thumbnails", lambda: self.service.thumbnail_migrator()))
        if self.service.assistant_cleaner is not None:
            steps.append(("assistant", lambda: self.service.assistant_cleaner(now)))
        if self.service.assistant_catalog is not None:
            steps.append(("assistant_catalog", lambda: self.service.assistant_catalog(now)))
        if self._due("scrub", self.scrub_every, now) and self.service.scrub.budget() > 0:
            steps.append(("scrub", lambda: self._scrub()))
        if self._due("backup", self.backup_every, now):
            steps.append(("backup", lambda: self.service.backup()))
        steps.append(("retype", lambda: self.service.retyper.run_once()))
        steps.append(("compact", lambda: self.service.metadata.run_in_thread(self.service.metadata.compact)))
        for name, step in steps:
            try:
                result = await step()
                done[name] = result
                self.service.record(name, result)
            except Exception as exc:  # 记录后继续执行其他任务
                if not isinstance(exc, ScrubInterrupted):  # 网络中断已记一行警告，不必再打印堆栈
                    log.exception("maintenance task %s failed", name)
                self.service.record(name, {"error": str(exc)[:500]})
        return done

    async def _cleanup(self, now: float) -> dict[str, object]:
        return asdict(await self.service.metadata.run_in_thread(self.service.cleaner.run_once, now=now))

    async def _gc(self) -> dict[str, object]:
        return asdict(await self.service.gc.run_once(limit=500))

    async def _purge(self, now: float) -> dict[str, object]:
        return {"purged": await self.service.trash_purger(now)}

    async def _scrub(self) -> dict[str, object]:
        report = await self.service.scrub.run_once(limit=self.scrub_batch)
        return {"checked": report.checked, "bytes": report.bytes, "bad": len(report.bad), "repaired": report.repaired,
                "bad_blobs": [uuid for uuid, _ in report.bad][:20], "wrapped": report.wrapped}

    async def run_forever(self) -> None:
        while True:
            await asyncio.sleep(self.interval)
            await self.tick()

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.get_running_loop().create_task(self.run_forever())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
