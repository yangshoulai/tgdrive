"""使用备份中的索引检查元数据和储存分片，工作副本与运行目录隔离。"""

from __future__ import annotations

import asyncio
import hashlib
import http.client
import json
import os
import re
import sqlite3
import stat
import tempfile
import threading
from collections.abc import Awaitable, Callable, Mapping
from contextlib import closing
from dataclasses import dataclass, field
from itertools import groupby, zip_longest
from pathlib import Path
from typing import BinaryIO

from .blobengine import BlobEngine
from .crypto import FORMAT_VERSION, HEADER_SIZE, SALT_SIZE, FileKey, cipher_range, cipher_size, decrypt_range
from .crypto import derive_subkey, open_sealed, unwrap_dek
from .errors import IntegrityError, NotFoundError, StorageAccessError
from .maintenance import EncryptedSnapshotStore, open_snapshot_database, validate_snapshot_database
from .telegram.client import (
    HttpResponse,
    PooledTransport,
    TelegramClient,
    TelegramError,
    TelegramNotFoundError,
)
from .telegram.pool import BotPool, PoolBot
from .telegram.store import TelegramBlobStore, TelegramRef

MAX_SAMPLE = 20
MAX_CHUNK_BYTES = 32 * 1024**2
MAX_TOTAL_BYTES = 128 * 1024**2
MAX_API_RESPONSE = 64 * 1024
LOCAL_REF = re.compile(r"[0-9a-f]{32}")
BOT_TOKEN = re.compile(r"[0-9]{6,20}:[A-Za-z0-9_-]{20,}")
SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass
class StorageVerificationReport:
    total: int = 0
    passed: int = 0
    missing: int = 0
    corrupt: int = 0
    unavailable: int = 0
    oversized: int = 0
    budget_limited: bool = False

    @property
    def checked(self) -> int:
        return self.passed + self.missing + self.corrupt + self.unavailable


@dataclass
class BackupVerificationReport:
    schema_version: int
    incomplete_blobs: int = 0
    invalid_references: int = 0
    telegram_without_bot: int = 0
    object_record_errors: int = 0
    local: StorageVerificationReport = field(default_factory=StorageVerificationReport)
    telegram: StorageVerificationReport = field(default_factory=StorageVerificationReport)

    @property
    def ok(self) -> bool:
        return not (self.incomplete_blobs or self.invalid_references or self.telegram_without_bot
                    or self.object_record_errors or any(
            group.missing or group.corrupt or group.unavailable for group in (self.local, self.telegram)
        ))


class _BudgetExhausted(Exception):
    pass


class _ReadBudget:
    """本地和 Telegram 共用读取预算，失败重试收到的响应也计入。"""

    def __init__(self) -> None:
        self.remaining = MAX_TOTAL_BYTES
        self.lock = threading.Lock()

    def reserve(self, size: int) -> None:
        with self.lock:
            if self.remaining < size:
                raise _BudgetExhausted
            self.remaining -= size

    def release(self, size: int) -> None:
        with self.lock:
            self.remaining += size

    def read(self, source: BinaryIO, size: int) -> bytes:
        self.reserve(size)
        data = source.read(size)
        self.release(size - len(data))
        return data


class _SampleTransport(PooledTransport):
    """服务可能返回整片或多次重试，直接限制每次 HTTP 读取与累计读取量。"""

    def __init__(self, chunk_size: int, budget: _ReadBudget) -> None:
        super().__init__(timeout=8)
        self.chunk_size, self.budget = chunk_size, budget
        # 每片使用独立传输，getFile 与文件下载在同一任务内顺序发送。
        self.download = False
        self.budget_exhausted = False

    def _request_sync(self, method: str, url: str, headers: Mapping[str, str], body: bytes | None,
                      cancel: threading.Event | None = None) -> HttpResponse:
        self.download = method == "GET"
        self.budget_exhausted = False
        response = super()._request_sync(method, url, headers, body, cancel)
        if self.budget_exhausted:
            raise _BudgetExhausted
        if self.download and 300 <= response.status < 500 and response.status not in (401, 403, 404, 429):
            raise StorageAccessError("Telegram 拒绝读取分片")
        return response

    def _read_body(self, response: http.client.HTTPResponse, cancel: threading.Event | None) -> bytes | None:
        if cancel is not None and cancel.is_set():
            return None
        limit = self.chunk_size if self.download and response.status < 400 else MAX_API_RESPONSE
        remaining = limit + 1
        try:
            self.budget.reserve(remaining)
        except _BudgetExhausted:
            # 让连接池先关闭未读取的响应连接，再向调用方报告预算已用尽。
            self.budget_exhausted = True
            response.will_close = True
            return b""
        pieces = []
        while remaining:
            if cancel is not None and cancel.is_set():
                self.budget.release(remaining)
                return None
            piece = response.read(min(self.READ_PIECE, remaining))
            if not piece:
                break
            pieces.append(piece)
            remaining -= len(piece)
        self.budget.release(remaining)
        if not remaining:
            # 响应可能还有未读内容，连接不能回到复用池。
            response.will_close = True
        return b"".join(pieces)


def _storage(ref: str) -> TelegramRef | str | None:
    if not isinstance(ref, str):
        return None
    if LOCAL_REF.fullmatch(ref):
        return "local"
    # 合法 Telegram 引用一定是 JSON 对象，避免数组等非对象值进入旧解码逻辑。
    if not ref.lstrip().startswith("{"):
        return None
    try:
        data = json.loads(ref)
        bot, message, file_id, chat = data["bot"], data["msg"], data["fid"], data["chat"]
        if (type(data["v"]) is int and data["v"] == 1 and re.fullmatch(r"[1-9][0-9]{0,18}", str(bot))
                and re.fullmatch(r"[1-9][0-9]{0,18}", str(message)) and type(chat) in (int, str)
                and isinstance(file_id, str) and file_id and not any(ch.isspace() for ch in file_id)):
            return TelegramRef(str(bot), chat, int(message), file_id)
    except (ValueError, KeyError, RecursionError):
        pass
    return None


def _validate_chunk_layout(row: sqlite3.Row) -> None:
    frame_size, plain_size, encrypted_size = row["frame_size"], row["plain_size"], row["cipher_size"]
    salt, digest = row["salt"], row["cipher_sha256"]
    if (type(frame_size) is not int or not 0 < frame_size <= 0xFFFFFFFF
            or type(plain_size) is not int or plain_size < 0
            or type(encrypted_size) is not int or cipher_size(plain_size, frame_size) != encrypted_size
            or not isinstance(salt, bytes) or len(salt) != SALT_SIZE
            or not isinstance(digest, str) or not SHA256.fullmatch(digest)):
        raise IntegrityError("分片帧布局不一致")


def _inspect_index(db: sqlite3.Connection, report: BackupVerificationReport, sample: int,
                   verify_telegram: bool) -> tuple[list[sqlite3.Row], list[sqlite3.Row]]:
    # 按各 Blob 的明文偏移顺序遍历。候选优先选不同对象，每类只保留有界数量的行。
    referenced_objects = ""
    if report.schema_version >= 3:
        referenced_objects = "OR b.uuid IN (SELECT DISTINCT blob_uuid FROM objects WHERE blob_uuid IS NOT NULL) "
        report.object_record_errors = db.execute(
            "SELECT COUNT(*) FROM objects o LEFT JOIN blobs b ON b.uuid = o.blob_uuid "
            "WHERE typeof(o.size) != 'integer' OR o.size < 0 "
            "OR (o.blob_uuid IS NULL AND o.size != 0) "
            "OR (o.blob_uuid IS NOT NULL AND b.size IS NOT o.size)"
        ).fetchone()[0]
    bot_ids = {str(row[0]) for row in db.execute("SELECT id FROM telegram_bots")} if report.schema_version >= 6 else set()
    rows = db.execute(
        "SELECT b.uuid, b.size, b.status, b.frame_size, b.wrapped_dek, "
        "c.offset, c.plain_size, c.cipher_size, c.cipher_sha256, c.salt, c.blob_ref "
        "FROM blobs b LEFT JOIN chunks c ON c.blob_uuid = b.uuid "
        f"WHERE b.refcount > 0 {referenced_objects}"
        "ORDER BY b.uuid, c.offset, c.part_no, c.sub_idx"
    )
    groups = {"local": report.local, "telegram": report.telegram}
    picked: dict[str, list[sqlite3.Row]] = {"local": [], "telegram": []}
    extra: dict[str, list[sqlite3.Row]] = {"local": [], "telegram": []}
    last_picked = {"local": None, "telegram": None}
    for blob_uuid, chunks in groupby(rows, key=lambda row: row["uuid"]):
        complete = True
        expected_offset = 0
        size = None
        for row in chunks:
            size = row["size"]
            plain_size = row["plain_size"]
            if (row["status"] != "complete" or row["offset"] != expected_offset
                    or type(plain_size) is not int or plain_size < 0):
                complete = False
            if type(plain_size) is int:
                expected_offset += plain_size
            ref = row["blob_ref"]
            if ref is None:  # LEFT JOIN 中没有对应分片。
                continue
            location = _storage(ref)
            if location is None:
                report.invalid_references += 1
                continue
            name = "local" if location == "local" else "telegram"
            has_bot = not isinstance(location, TelegramRef) or location.bot in bot_ids
            if not has_bot:
                report.telegram_without_bot += 1
            group = groups[name]
            group.total += 1
            try:
                _validate_chunk_layout(row)
            except IntegrityError:
                complete = False
                continue
            if row["cipher_size"] > MAX_CHUNK_BYTES:
                group.oversized += 1
                continue
            if not complete or not has_bot or name == "telegram" and not verify_telegram or len(picked[name]) >= sample:
                continue
            if last_picked[name] != blob_uuid:
                picked[name].append(row)
                last_picked[name] = blob_uuid
            elif len(extra[name]) < sample:
                extra[name].append(row)
        if not complete or expected_offset != size:
            report.incomplete_blobs += 1
    return ((picked["local"] + extra["local"])[:sample],
            (picked["telegram"] + extra["telegram"])[:sample])


def _read_local(root: Path, row: sqlite3.Row, budget: _ReadBudget) -> bytes:
    root = (root.expanduser() / "blobs").resolve(strict=True)
    if not root.is_dir():
        raise OSError("分片目录不可访问")
    ref = row["blob_ref"]
    try:
        path = (root / ref[:2] / ref).resolve(strict=True)
        if root not in path.parents:
            raise StorageAccessError("分片路径不在指定目录")
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except FileNotFoundError:
        raise NotFoundError from None
    with os.fdopen(descriptor, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise StorageAccessError("分片不是普通文件")
        return budget.read(file, row["cipher_size"] + 1)


async def _read_telegram(db: sqlite3.Connection, kek: bytes, row: sqlite3.Row, budget: _ReadBudget) -> bytes:
    ref = TelegramRef.decode(row["blob_ref"])
    bot = db.execute("SELECT token_enc FROM telegram_bots WHERE id = ?", (ref.bot,)).fetchone()
    if bot is None:
        raise StorageAccessError("备份中缺少对应的存储 Bot")
    try:
        token = open_sealed(derive_subkey(kek, "telegram-bot-token"), bot["token_enc"],
                            f"telegram-bot:{ref.bot}").decode()
    except (IntegrityError, TypeError, UnicodeError):
        raise StorageAccessError("备份中的存储 Bot 凭据无法读取") from None
    if not BOT_TOKEN.fullmatch(token):
        raise StorageAccessError("备份中的存储 Bot 凭据无效")
    # 只连接既有客户端的 Telegram 官方端点，不使用备份里的 URL 或代理配置。
    with closing(_SampleTransport(row["cipher_size"], budget)) as transport:
        store = TelegramBlobStore(BotPool([PoolBot(ref.bot, TelegramClient(token, transport=transport), ref.chat)]))
        try:
            async with asyncio.timeout(20):
                return await store.get(row["blob_ref"])
        except (AttributeError, KeyError, TypeError, ValueError):
            raise StorageAccessError("Telegram 返回的分片响应无效") from None


def _verify_chunk(row: sqlite3.Row, kek: bytes, encrypted: bytes) -> None:
    _validate_chunk_layout(row)
    if (not encrypted or len(encrypted) != row["cipher_size"] or encrypted[0] != FORMAT_VERSION
            or encrypted[1:HEADER_SIZE] != row["salt"]
            or hashlib.sha256(encrypted).hexdigest() != row["cipher_sha256"]):
        raise IntegrityError("分片密文校验失败")
    uuid, frame_size, plain_size = row["uuid"], row["frame_size"], row["plain_size"]
    key = FileKey(unwrap_dek(kek, row["wrapped_dek"], uuid), BlobEngine._blob_key(uuid), frame_size)
    # 与现有深度巡检一致，空分片使用密文摘要校验。其余分片逐组验证全部帧，
    # 避免整片明文和分片密文同时驻留。每组至少覆盖一个完整帧。
    step = max(1, (1024**2) // frame_size) * frame_size
    for lo in range(0, plain_size, step):
        hi = min(lo + step, plain_size) - 1
        start, end, _, _ = cipher_range(frame_size, plain_size, lo, hi)
        decrypt_range(key, row["salt"], plain_size, encrypted[start:end], lo, hi)


async def _check_sample(group: StorageVerificationReport, row: sqlite3.Row, read: Callable[[], Awaitable[bytes]],
                        kek: bytes) -> None:
    try:
        encrypted = await read()
        _verify_chunk(row, kek, encrypted)
    except _BudgetExhausted:
        group.budget_limited = True
    except (NotFoundError, TelegramNotFoundError):
        group.missing += 1
    except (StorageAccessError, TelegramError, OSError, KeyError, sqlite3.Error, RuntimeError):
        group.unavailable += 1
    except (IntegrityError, TypeError, ValueError):
        group.corrupt += 1
    else:
        group.passed += 1


async def verify_backup(backup: str | Path, passphrase: str, data_dir: str | Path, *,
                        sample: int = 3, verify_telegram: bool = False) -> BackupVerificationReport:
    """从只读副本报告快照可用性以及本地和可选 Telegram 分片抽查结果。"""
    if type(sample) is not int or not 0 <= sample <= MAX_SAMPLE:
        raise ValueError(f"抽样数量必须在 0 到 {MAX_SAMPLE} 之间")
    budget = _ReadBudget()
    root = Path(data_dir)
    source = Path(backup).expanduser()
    if not source.is_file():
        raise ValueError("备份文件不存在或不是普通文件")
    with tempfile.TemporaryDirectory(prefix="tgdrive-verify-backup-") as workdir:
        working = Path(workdir) / "snapshot.db"
        EncryptedSnapshotStore.decrypt_to(source, working, passphrase)
        try:
            with closing(open_snapshot_database(working)) as db:
                version, kek = validate_snapshot_database(db, passphrase)
                report = BackupVerificationReport(version)
                local, telegram = _inspect_index(db, report, sample, verify_telegram)
                for local_row, telegram_row in zip_longest(local, telegram):
                    if local_row is not None:
                        await _check_sample(report.local, local_row,
                                            lambda: asyncio.to_thread(_read_local, root, local_row, budget), kek)
                    if telegram_row is not None:
                        await _check_sample(report.telegram, telegram_row,
                                            lambda: _read_telegram(db, kek, telegram_row, budget), kek)
                return report
        except sqlite3.Error:
            raise ValueError("备份中的数据库结构无法读取") from None
